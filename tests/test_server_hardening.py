"""Sunucu sağlamlaştırma: kuyruk sınırları, tekrar oynatma, WS hız sınırı, süre sonu, WAL.

Canlı sunucu testleri oturum sunucusunu kullanır; kuyruk sınırı ve süre sonu
testleri sunucu modüllerini geçici bir veritabanıyla süreç içinde çalıştırır.
"""

import asyncio
import json
import time

import aiosqlite
import pytest
import requests

from conftest import recv_until, run


@pytest.fixture(scope="module")
def alice(make_user):
    return make_user("hard")


@pytest.fixture(scope="module")
def bob(make_user):
    return make_user("hardrcv")


# ── Kayıtsız alıcı ───────────────────────────────────────────────────────────

def test_unknown_recipient_rejected_over_rest(alice):
    payload = json.dumps({"type": "message", "recipient": "kimse_yok_xyz",
                          "encrypted_payload": "x"})
    assert alice.post("/api/send_ws_fallback", {"payload": payload}).status_code == 404


def test_unknown_recipient_rejected_over_ws(alice):
    async def go():
        ws = await alice.connect()
        try:
            await ws.send(json.dumps({"type": "message", "recipient": "kimse_yok_xyz",
                                      "encrypted_payload": "x"}))
            ack = await recv_until(ws, "delivery_ack")
            assert ack["status"] == "rejected_unknown_recipient"
        finally:
            await ws.close()
    run(go())


# ── Çevrimdışı çekme: sıra ve yalnızca okunanların silinmesi (S3) ─────────────

def test_fetch_returns_in_order_and_clears_only_fetched(alice, bob):
    for i in range(3):
        payload = json.dumps({"type": "message", "recipient": bob.name,
                              "encrypted_payload": f"m{i}"})
        assert alice.post("/api/send_ws_fallback", {"payload": payload}).status_code == 200

    r = bob.get(f"/api/fetch_messages/{bob.name}")
    assert r.status_code == 200
    got = [m["encrypted_payload"] for m in r.json()["messages"]]
    assert got == ["m0", "m1", "m2"]

    r = bob.get(f"/api/fetch_messages/{bob.name}")
    assert r.json()["count"] == 0


# ── İmzalı istek tekrar oynatma (S5) ─────────────────────────────────────────

def test_signed_request_cannot_be_replayed(alice):
    path = f"/api/fetch_messages/{alice.name}"
    headers = alice.auth_headers("GET", path)
    url = f"{alice.server.base}{path}"
    assert requests.get(url, headers=headers, timeout=5).status_code == 200
    second = requests.get(url, headers=headers, timeout=5)
    assert second.status_code == 401


# ── WebSocket hız sınırı ─────────────────────────────────────────────────────

def test_ws_flood_gets_rate_limited_but_connection_survives(alice):
    async def go():
        ws = await alice.connect()
        try:
            for _ in range(400):
                await ws.send(json.dumps({"type": "ping"}))
            err = await recv_until(ws, "error", timeout=10,
                                   match=lambda d: d.get("code") == "rate_limited")
            assert err["code"] == "rate_limited"
            await asyncio.sleep(1.5)  # kova dolsun
            await ws.send(json.dumps({"type": "ping"}))
            await recv_until(ws, "pong", timeout=10)
        finally:
            await ws.close()
    run(go())


# ── Süreç içi: geçici veritabanı ─────────────────────────────────────────────

@pytest.fixture
def temp_db(tmp_path, monkeypatch):
    import server.database as database
    path = str(tmp_path / "unit.db")
    monkeypatch.setattr(database, "DB_PATH", path)
    asyncio.run(database.init_database())
    return path


async def _add_user(db, name):
    await db.execute("INSERT INTO users (username, public_key) VALUES (?, 'pem')", (name,))


def test_database_uses_wal(temp_db):
    async def go():
        async with aiosqlite.connect(temp_db) as db:
            cur = await db.execute("PRAGMA journal_mode")
            return (await cur.fetchone())[0]
    assert run(go()).lower() == "wal"


def test_queue_limits_per_sender_and_recipient(temp_db, monkeypatch):
    import server.offline_queue as oq
    from server.database import db_session
    monkeypatch.setattr(oq, "OFFLINE_QUEUE_MAX_PER_SENDER", 2)
    monkeypatch.setattr(oq, "OFFLINE_QUEUE_MAX_PER_RECIPIENT", 3)

    async def go():
        async with db_session() as db:
            for n in ("a", "b", "c"):
                await _add_user(db, n)
            r = [await oq.queue_offline(db, "a", "c", "message") for _ in range(3)]
            assert r == [oq.STORED, oq.STORED, oq.QUEUE_REJECTED]   # gönderen başına 2
            assert await oq.queue_offline(db, "b", "c", "message") == oq.STORED
            # alıcı başına 3 doldu: başka gönderen de reddedilir
            assert await oq.queue_offline(db, "b", "c", "message") == oq.QUEUE_REJECTED
            assert await oq.queue_offline(db, "a", "yok", "message") == oq.UNKNOWN_RECIPIENT
            await db.commit()
    run(go())


def test_purge_expired_removes_old_rows_only(temp_db):
    from server.database import db_session, purge_expired

    async def go():
        async with db_session() as db:
            await _add_user(db, "r")
            old = int(time.time()) - 400 * 86400
            await db.execute(
                "INSERT INTO offline_msgs (sender, recipient, queued_at) VALUES ('s', 'r', ?)", (old,))
            await db.execute(
                "INSERT INTO offline_msgs (sender, recipient, queued_at) VALUES ('s', 'r', ?)",
                (int(time.time()),))
            await db.execute(
                """INSERT INTO file_store (uuid, sender, recipient, encrypted_data, original_name, timestamp)
                   VALUES ('eski', 's', 'r', 'x', 'a.txt', datetime('now', '-400 days'))""")
            await db.execute(
                """INSERT INTO file_store (uuid, sender, recipient, encrypted_data, original_name)
                   VALUES ('yeni', 's', 'r', 'x', 'b.txt')""")
            await db.commit()

        assert await purge_expired() == (1, 1)

        async with db_session() as db:
            cur = await db.execute("SELECT COUNT(*) FROM offline_msgs")
            assert (await cur.fetchone())[0] == 1
            cur = await db.execute("SELECT uuid FROM file_store")
            assert [r[0] for r in await cur.fetchall()] == ["yeni"]
    run(go())


# ── Kullanıcı adı / grup kimliği (M2) ────────────────────────────────────────

def test_username_with_group_prefix_rejected(server, keypair_pool):
    from conftest import register
    priv, pub = keypair_pool[0]
    assert register(server, "group_sahte", priv, pub).status_code == 400


def test_group_create_requires_registered_members_and_group_prefix(alice, bob):
    import uuid
    gid = f"group_{uuid.uuid4().hex[:12]}"
    r = alice.post("/api/groups", {"group_id": gid, "group_name": "x", "creator": alice.name,
                                   "members": [bob.name, "kimse_yok_xyz"]})
    assert r.status_code == 404
    r = alice.post("/api/groups", {"group_id": "benim_grubum", "group_name": "x",
                                   "creator": alice.name, "members": [bob.name]})
    assert r.status_code == 400
