"""K2 — grup anahtarı dağıtımı (group_key_dist) kimlik doğrulaması.

Üç bölüm:
  1. Sunucu: yalnızca gönderen VE alıcı grubun üyesiyse iletilir/kuyruğa yazılır;
     imza alanı canlı relay, offline kuyruk ve REST fallback'te aynen taşınır.
  2. Masaüstü alıcı: decide_group_key kuralı + receive_group_key uçtan uca
     (sahte store ile, Flet olmadan).
  3. Web: decideGroupKey / groupKeySigData Node.js ile çalıştırılır, Python ile
     aynı sonuçları verdiği doğrulanır.
"""

import asyncio
import base64
import json
import re
import shutil
import subprocess
import uuid

import pytest

from conftest import ROOT, recv_until, run
from crypto_utils import encrypt_message, sign_data
from desktop import ws_client
from desktop.ws_client import (
    GROUP_KEY_ACCEPT, GROUP_KEY_REJECT, decide_group_key, group_key_sig_data,
)


# ─────────────────────────── 1. Sunucu ───────────────────────────

@pytest.fixture(scope="module")
def trio(make_user):
    """alice (kurucu) + bob (üye) gruptadır; mallory değildir."""
    alice, bob, mallory = make_user("ga"), make_user("gb"), make_user("gm")
    group_id = f"group_{uuid.uuid4().hex[:12]}"
    r = alice.post("/api/groups", {"group_id": group_id, "group_name": "K2",
                                   "creator": alice.name, "members": [bob.name]})
    assert r.status_code == 200, r.text
    return alice, bob, mallory, group_id


def _frame(recipient, group_id, tag, sig="imza"):
    f = {"type": "group_key_dist", "recipient": recipient, "group_id": group_id,
         "encrypted_payload": tag}
    if sig is not None:
        f["signature"] = sig
    return f


def _tag():
    return f"gk-{uuid.uuid4().hex}"


def test_member_key_relayed_live_with_signature(trio):
    alice, bob, _, gid = trio
    tag = _tag()

    async def go():
        ws_a = await alice.connect()
        ws_b = await bob.connect()
        try:
            await ws_a.send(json.dumps(_frame(bob.name, gid, tag, "s-live")))
            return await recv_until(ws_b, "group_key_dist", match=lambda d: d["encrypted_payload"] == tag)
        finally:
            await ws_a.close(); await ws_b.close()
    got = run(go())
    assert got["sender"] == alice.name and got["group_id"] == gid
    assert got["signature"] == "s-live"


def test_key_ts_relayed_live_and_from_queue(trio):
    """gkd:v2 damgası (key_ts) canlı ve çevrimdışı kuyruktan aynen taşınmalı."""
    alice, bob, _, gid = trio
    live, queued = _tag(), _tag()

    async def go():
        ws_a = await alice.connect()
        ws_b = await bob.connect()
        try:
            f = _frame(bob.name, gid, live, "s")
            f["key_ts"] = 1700000000123
            await ws_a.send(json.dumps(f))
            got_live = await recv_until(ws_b, "group_key_dist",
                                        match=lambda d: d["encrypted_payload"] == live)
        finally:
            await ws_b.close()
        try:
            f = _frame(bob.name, gid, queued, "s")
            f["key_ts"] = 1700000000456
            await ws_a.send(json.dumps(f))
            await asyncio.sleep(0.5)  # bob çevrimdışı: kuyruğa yazılsın
        finally:
            await ws_a.close()
        ws_b = await bob.connect()
        try:
            got_q = await recv_until(ws_b, "group_key_dist",
                                     match=lambda d: d["encrypted_payload"] == queued)
        finally:
            await ws_b.close()
        return got_live, got_q
    got_live, got_q = run(go())
    assert got_live["key_ts"] == 1700000000123
    assert got_q["key_ts"] == 1700000000456


def test_old_client_without_signature_relayed_with_empty(trio):
    alice, bob, _, gid = trio
    tag = _tag()

    async def go():
        ws_a = await alice.connect()
        ws_b = await bob.connect()
        try:
            await ws_a.send(json.dumps(_frame(bob.name, gid, tag, sig=None)))
            return await recv_until(ws_b, "group_key_dist", match=lambda d: d["encrypted_payload"] == tag)
        finally:
            await ws_a.close(); await ws_b.close()
    assert run(go())["signature"] == ""


def test_non_member_sender_not_relayed_and_rejected(trio):
    _, bob, mallory, gid = trio
    tag = _tag()

    async def go():
        ws_m = await mallory.connect()
        ws_b = await bob.connect()
        try:
            await ws_m.send(json.dumps(_frame(bob.name, gid, tag)))
            ack = await recv_until(ws_m, "delivery_ack")
            with pytest.raises(asyncio.TimeoutError):
                await recv_until(ws_b, "group_key_dist", timeout=1.0,
                                 match=lambda d: d["encrypted_payload"] == tag)
            return ack
        finally:
            await ws_m.close(); await ws_b.close()
    ack = run(go())
    assert ack["status"] == "rejected_not_group_member" and ack["recipient"] == gid


def test_non_member_recipient_not_queued(trio):
    """Üye, grupta olmayan birine (çevrimdışı) anahtar gönderemez — kuyruğa da yazılmaz."""
    alice, _, mallory, gid = trio
    tag = _tag()

    async def go():
        ws_a = await alice.connect()
        try:
            await ws_a.send(json.dumps(_frame(mallory.name, gid, tag)))
            ack = await recv_until(ws_a, "delivery_ack")
        finally:
            await ws_a.close()
        ws_m = await mallory.connect()
        try:
            with pytest.raises(asyncio.TimeoutError):
                await recv_until(ws_m, "group_key_dist", timeout=1.0,
                                 match=lambda d: d["encrypted_payload"] == tag)
        finally:
            await ws_m.close()
        return ack
    assert run(go())["status"] == "rejected_not_group_member"


def test_offline_queue_keeps_signature(trio):
    alice, bob, _, gid = trio
    tag = _tag()

    async def go():
        ws_a = await alice.connect()
        try:
            await ws_a.send(json.dumps(_frame(bob.name, gid, tag, "s-offline")))
            await asyncio.sleep(0.4)
        finally:
            await ws_a.close()
        ws_b = await bob.connect()
        try:
            return await recv_until(ws_b, "group_key_dist", match=lambda d: d["encrypted_payload"] == tag)
        finally:
            await ws_b.close()
    got = run(go())
    assert got["sender"] == alice.name and got["signature"] == "s-offline" and got["group_id"] == gid


def test_rest_fallback_member_relayed(trio):
    alice, bob, _, gid = trio
    tag = _tag()
    raw = json.dumps(_frame(bob.name, gid, tag, "s-rest"))
    assert alice.post("/api/send_ws_fallback", {"payload": raw}).status_code == 200

    async def go():
        ws_b = await bob.connect()
        try:
            return await recv_until(ws_b, "group_key_dist", match=lambda d: d["encrypted_payload"] == tag)
        finally:
            await ws_b.close()
    got = run(go())
    assert got["sender"] == alice.name and got["signature"] == "s-rest"


def test_rest_fallback_non_member_rejected(trio):
    _, bob, mallory, gid = trio
    tag = _tag()
    raw = json.dumps(_frame(bob.name, gid, tag))
    assert mallory.post("/api/send_ws_fallback", {"payload": raw}).status_code == 403

    async def go():
        ws_b = await bob.connect()
        try:
            with pytest.raises(asyncio.TimeoutError):
                await recv_until(ws_b, "group_key_dist", timeout=1.0,
                                 match=lambda d: d["encrypted_payload"] == tag)
        finally:
            await ws_b.close()
    run(go())


def test_unknown_group_rejected(trio):
    alice, bob, _, _ = trio
    raw = json.dumps(_frame(bob.name, "group_yok_" + uuid.uuid4().hex[:6], _tag()))
    assert alice.post("/api/send_ws_fallback", {"payload": raw}).status_code == 403


# ─────────────────────────── 2. Masaüstü alıcı ───────────────────────────

# (has_existing_key, has_sig, sig_valid) → beklenen karar
DECISION_CASES = [
    ((False, False, False), GROUP_KEY_ACCEPT),   # ilk anahtar, imzasız (eski istemci)
    ((False, True, True), GROUP_KEY_ACCEPT),     # ilk anahtar, geçerli imza
    ((False, True, False), GROUP_KEY_REJECT),    # ilk anahtar, bozuk imza
    ((True, False, False), GROUP_KEY_REJECT),    # imzasız DEĞİŞTİRME
    ((True, True, False), GROUP_KEY_REJECT),     # bozuk imzalı değiştirme
    ((True, True, True), GROUP_KEY_ACCEPT),      # geçerli imzalı değiştirme
    # (… , key_ts, last_ts): saklı anahtarın damgası varsa (gkd:v2)
    ((True, True, True, 200, 100), GROUP_KEY_ACCEPT),   # daha yeni anahtar
    ((True, True, True, 100, 100), GROUP_KEY_REJECT),   # aynı damga: tekrar oynatma
    ((True, True, True, 50, 100), GROUP_KEY_REJECT),    # eski anahtar: tekrar oynatma
    ((True, True, True, None, 100), GROUP_KEY_REJECT),  # v1'e düşürme
    ((True, False, False, 200, 100), GROUP_KEY_REJECT), # imzasız
    ((True, True, True, 200, None), GROUP_KEY_ACCEPT),  # damgasız eski anahtardan v2'ye geçiş
    ((False, False, False, 200, None), GROUP_KEY_ACCEPT),  # ilk anahtar, damgalı
]


@pytest.mark.parametrize("args,expected", DECISION_CASES)
def test_decide_group_key(args, expected):
    assert decide_group_key(*args) == expected


def test_sig_data_format():
    assert group_key_sig_data("a", "b", "group_1", "P") == b"gkd:v1:a:b:group_1:P"
    assert group_key_sig_data("a", "b", "group_1", "P", 42) == b"gkd:v2:a:b:group_1:42:P"


_AUTO = object()


class _FakeStore:
    def __init__(self):
        self.keys, self.ts, self.events = {}, {}, []

    def get_group_key(self, gid):
        return bytes.fromhex(self.keys[gid]) if gid in self.keys else None

    def save_group_key(self, gid, key_hex, key_ts=_AUTO):
        self.keys[gid] = key_hex
        self.ts[gid] = (self.ts.get(gid) or 0) + 1 if key_ts is _AUTO else key_ts

    def get_group_key_ts(self, gid):
        return self.ts.get(gid)

    def get_chat_info(self, gid):
        return {"chat_id": gid, "is_group": 1}

    def save_system_event(self, partner, text):
        self.events.append((partner, text))


class _FakeApp(ws_client.WsClientMixin):
    def __init__(self, me, my_priv, contacts):
        self.state = {"username": me, "private_key": my_priv, "store": _FakeStore(),
                      "recipient": None}
        self.contacts = contacts  # kullanıcı adı → public key
        self.statuses = []
        self.synced = 0

    def _resolve_sender_public_key(self, sender):
        return self.contacts.get(sender)

    def log_status(self, msg):
        self.statuses.append(msg)

    def sync_user_groups_from_server(self):
        self.synced += 1

    def run_on_ui(self, fn, *args):
        pass

    def load_inbox_chats(self):
        pass


@pytest.fixture(scope="module")
def keys(keypair_pool):
    return {"alice": keypair_pool[0], "bob": keypair_pool[1], "eve": keypair_pool[2]}


def _signed(sender_priv, sender, recipient, gid, enc, key_ts=None):
    return base64.b64encode(sign_data(sender_priv, group_key_sig_data(sender, recipient, gid, enc,
                                                                      key_ts))).decode()


def _bob(keys):
    return _FakeApp("bob", keys["bob"][0], {"alice": keys["alice"][1], "eve": keys["eve"][1]})


GID = "group_k2test0001"


def test_desktop_unsigned_first_key_accepted(keys):
    app = _bob(keys)
    k = "11" * 32
    assert app.receive_group_key("alice", GID, encrypt_message(k, keys["bob"][1]), "") == "accepted"
    assert app.state["store"].keys[GID] == k and app.synced == 1
    assert app.state["store"].events == []  # ilk anahtar: bugünkü davranış, sistem mesajı yok


def test_desktop_unsigned_replacement_rejected(keys):
    app = _bob(keys)
    app.state["store"].keys[GID] = "11" * 32
    enc = encrypt_message("22" * 32, keys["bob"][1])
    assert app.receive_group_key("eve", GID, enc, "") == "rejected"
    assert app.state["store"].keys[GID] == "11" * 32
    assert app.state["store"].events and "UYARI" in app.state["store"].events[0][1]


def test_desktop_bad_signature_rejected(keys):
    app = _bob(keys)
    app.state["store"].keys[GID] = "11" * 32
    enc = encrypt_message("22" * 32, keys["bob"][1])
    # eve kendi anahtarıyla imzalayıp alice adına gönderir
    forged = _signed(keys["eve"][0], "alice", "bob", GID, enc)
    assert app.receive_group_key("alice", GID, enc, forged) == "rejected"
    assert app.state["store"].keys[GID] == "11" * 32
    assert any("imza" in s for s in app.statuses)


def test_desktop_bad_signature_first_key_rejected(keys):
    app = _bob(keys)
    enc = encrypt_message("22" * 32, keys["bob"][1])
    assert app.receive_group_key("alice", GID, enc, "AAAA") == "rejected"
    assert GID not in app.state["store"].keys


def test_desktop_signature_bound_to_recipient_and_group(keys):
    """Başka alıcıya / başka gruba atılmış imza yeniden kullanılamaz."""
    app = _bob(keys)
    app.state["store"].keys[GID] = "11" * 32
    enc = encrypt_message("22" * 32, keys["bob"][1])
    for sig in (_signed(keys["alice"][0], "alice", "carol", GID, enc),
                _signed(keys["alice"][0], "alice", "bob", "group_baska", enc)):
        assert app.receive_group_key("alice", GID, enc, sig) == "rejected"
    assert app.state["store"].keys[GID] == "11" * 32


def test_desktop_valid_signed_replacement_accepted(keys):
    app = _bob(keys)
    app.state["store"].keys[GID] = "11" * 32
    enc = encrypt_message("22" * 32, keys["bob"][1])
    # kurucu olmayan bir üye (eve) de yenileyebilir — bugünkü davranış
    sig = _signed(keys["eve"][0], "eve", "bob", GID, enc)
    assert app.receive_group_key("eve", GID, enc, sig) == "replaced"
    assert app.state["store"].keys[GID] == "22" * 32
    assert app.state["store"].events == [(GID, "🔑 'eve' grup anahtarını yeniledi.")]


def test_desktop_same_key_resent_is_noop(keys):
    app = _bob(keys)
    app.state["store"].keys[GID] = "11" * 32
    enc = encrypt_message("11" * 32, keys["bob"][1])
    assert app.receive_group_key("alice", GID, enc, "") == "unchanged"
    assert app.state["store"].events == []


def test_desktop_sender_signs_outgoing_frame(keys):
    app = _FakeApp("alice", keys["alice"][0], {})
    sent = []
    app.send_ws_message_with_fallback = sent.append
    app.send_group_key_to("bob", GID, "33" * 32, keys["bob"][1])
    f = sent[0]
    assert f["type"] == "group_key_dist" and f["recipient"] == "bob" and f["group_id"] == GID
    bob = _bob(keys)
    assert bob.receive_group_key("alice", GID, f["encrypted_payload"], f["signature"]) == "accepted"


def test_desktop_v2_newer_key_accepted_and_stamp_saved(keys):
    app = _bob(keys)
    app.state["store"].keys[GID], app.state["store"].ts[GID] = "11" * 32, 100
    enc = encrypt_message("22" * 32, keys["bob"][1])
    sig = _signed(keys["alice"][0], "alice", "bob", GID, enc, 200)
    assert app.receive_group_key("alice", GID, enc, sig, 200) == "replaced"
    assert app.state["store"].keys[GID] == "22" * 32 and app.state["store"].ts[GID] == 200


def test_desktop_v2_replay_of_older_key_rejected(keys):
    """Çıkarılan üyenin bildiği eski anahtarın (geçerli imzalı) tekrar oynatılması."""
    app = _bob(keys)
    app.state["store"].keys[GID], app.state["store"].ts[GID] = "22" * 32, 200
    old = encrypt_message("11" * 32, keys["bob"][1])
    sig = _signed(keys["alice"][0], "alice", "bob", GID, old, 100)
    assert app.receive_group_key("alice", GID, old, sig, 100) == "rejected"
    assert app.state["store"].keys[GID] == "22" * 32
    assert app.state["store"].events and "tekrar oynatma" in app.state["store"].events[0][1]


def test_desktop_v1_downgrade_rejected_after_v2(keys):
    app = _bob(keys)
    app.state["store"].keys[GID], app.state["store"].ts[GID] = "22" * 32, 200
    enc = encrypt_message("33" * 32, keys["bob"][1])
    sig = _signed(keys["alice"][0], "alice", "bob", GID, enc)  # v1 imza
    assert app.receive_group_key("alice", GID, enc, sig) == "rejected"
    assert app.state["store"].keys[GID] == "22" * 32


def test_desktop_key_ts_cannot_be_swapped(keys):
    """Damga imzalı: sunucu eski bir çerçevenin key_ts'ini büyütemez."""
    app = _bob(keys)
    app.state["store"].keys[GID], app.state["store"].ts[GID] = "22" * 32, 200
    old = encrypt_message("11" * 32, keys["bob"][1])
    sig = _signed(keys["alice"][0], "alice", "bob", GID, old, 100)
    assert app.receive_group_key("alice", GID, old, sig, 999) == "rejected"
    assert app.state["store"].keys[GID] == "22" * 32


def test_desktop_sender_sends_v2_with_store_stamp(keys):
    app = _FakeApp("alice", keys["alice"][0], {})
    app.state["store"].save_group_key(GID, "44" * 32, 555)
    sent = []
    app.send_ws_message_with_fallback = sent.append
    app.send_group_key_to("bob", GID, "44" * 32, keys["bob"][1])
    f = sent[0]
    assert f["key_ts"] == 555
    bob = _bob(keys)
    assert bob.receive_group_key("alice", GID, f["encrypted_payload"], f["signature"],
                                 f["key_ts"]) == "accepted"
    assert bob.state["store"].ts[GID] == 555


def test_message_store_stamps_local_keys(isolated_keys_dir):
    import message_store
    store = message_store.MessageStore("stamper")
    store.save_group_key(GID, "55" * 32)
    t1 = store.get_group_key_ts(GID)
    assert t1 and t1 > 1_600_000_000_000
    store.save_group_key(GID, "66" * 32)
    assert store.get_group_key_ts(GID) > t1          # her yerel anahtar daha yeni
    store.save_group_key(GID, "77" * 32, None)       # eski istemciden gelen damgasız anahtar
    assert store.get_group_key_ts(GID) is None


# ─────────────────────────── 3. Web (crypto.js / ws.js / app.js) ───────────────────────────

JS = ROOT / "static" / "js"


def _js_fn(path, name):
    src = (JS / path).read_text(encoding="utf-8")
    m = re.search(r"export function " + name + r"\(.*?\n\}", src, re.S)
    assert m, f"{name} bulunamadı ({path})"
    return m.group(0).replace("export ", "", 1)


@pytest.mark.skipif(shutil.which("node") is None, reason="Node.js yok")
def test_web_decision_and_sig_data_match_python():
    cases = [list(args) for args, _ in DECISION_CASES]
    sig_cases = [["alice", "bob", "group_1", "QUJD"], ["a_1", "b", "group_x", ""],
                 ["alice", "bob", "group_1", "QUJD", 1700000000123]]
    script = (_js_fn("ws.js", "decideGroupKey") + "\n" + _js_fn("crypto.js", "groupKeySigData") + "\n"
              "const cases = " + json.dumps(cases) + ";\n"
              "const sigCases = " + json.dumps(sig_cases) + ";\n"
              "console.log(JSON.stringify({\n"
              "  decisions: cases.map(c => decideGroupKey(...c)),\n"
              "  sigs: sigCases.map(c => new TextDecoder().decode(groupKeySigData(...c)))\n"
              "}));\n")
    out = subprocess.run(["node", "-e", script], capture_output=True, text=True,
                         encoding="utf-8", timeout=30)
    assert out.returncode == 0, out.stderr
    got = json.loads(out.stdout)
    assert got["decisions"] == [decide_group_key(*c) for c in cases]
    assert got["decisions"] == [exp for _, exp in DECISION_CASES]
    assert got["sigs"] == [group_key_sig_data(*c).decode("utf-8") for c in sig_cases]


def test_web_senders_sign_key_frames():
    app = (JS / "app.js").read_text(encoding="utf-8")
    # Ham (imzasız) group_key_dist çerçevesi kalmamalı; ikisi de imzalı yardımcıyı kullanır
    assert '"group_key_dist"' not in app
    assert app.count("sendGroupKeyTo(") == 2
    # Oluşturmada anahtar, grup sunucuda oluştuktan sonra gönderilir
    create = app[app.index('const path = "/api/groups"'):]
    assert create.index("resp.status === 200") < create.index("sendGroupKeyTo(")

    ws = (JS / "ws.js").read_text(encoding="utf-8")
    send = ws[ws.index("export async function sendGroupKeyTo"):]
    send = send[:send.index("\n}\n")]
    assert "groupKeySigData(state.username, recipient, groupId, enc, keyTs)" in send
    assert "frame.key_ts = keyTs" in send
    assert "signature" in send


def test_web_receiver_uses_decision():
    ws = (JS / "ws.js").read_text(encoding="utf-8")
    handler = ws[ws.index('data.type === "group_key_dist"'):]
    handler = handler[:handler.index("else if")]
    assert "receiveGroupKey(" in handler and "dbSet" not in handler
    recv = ws[ws.index("async function receiveGroupKey"):]
    recv = recv[:recv.index("\n}\n")]
    assert "groupKeySigData(sender, state.username, groupId, encPayload, keyTs)" in recv
    assert "decideGroupKey(!!existing, !!signature, sigValid, keyTs, lastTs)" in recv
    # İmza kontrolü ve karar, anahtar kaydedilmeden önce
    assert recv.index("verifyFrom(") < recv.index("decideGroupKey(") < recv.index('dbSet("group_keys"')
    assert "rotated the group key." in recv


def test_web_renders_persisted_system_messages_safely():
    ui = (JS / "ui.js").read_text(encoding="utf-8")
    render = ui[ui.index("export function renderMessages"):]
    block = render[render.index("if (m.system)"):]
    block = block[:block.index("return;")]
    assert "textContent" in block and "innerHTML" not in block


def test_sw_cache_bumped():
    sw = (ROOT / "static" / "sw.js").read_text(encoding="utf-8")
    assert "hybridp2p-shell-v4" not in sw
