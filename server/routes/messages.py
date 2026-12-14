import json
import uuid as uuid_lib
import hashlib
from datetime import datetime, timezone
from fastapi import APIRouter, Request, HTTPException, Header
from pydantic import BaseModel, Field
from server.config import MAX_FILE_SIZE, MAX_WS_MESSAGE_SIZE, FILE_STORE_MAX_BYTES_PER_SENDER
from server.database import db_session
from server.offline_queue import (queue_offline, QUEUE_REJECTED, QUEUE_REJECTIONS,
                                  UNKNOWN_RECIPIENT)
from server.auth import verify_request_signature
from server.websocket_manager import manager
from server.limiter import limiter

router = APIRouter()

class SendMessageRequest(BaseModel):
    """REST üzerinden mesaj gönderme isteği (çevrimdışı teslimat)."""
    sender: str
    recipient: str
    encrypted_payload: str = Field(max_length=MAX_WS_MESSAGE_SIZE)  # Base64 kodlu şifreli paket
    view_once: bool = False


class EphemeralToggleRequest(BaseModel):
    """Ephemeral mod toggle istegi."""
    sender: str
    recipient: str
    ephemeral: bool  # True -> gecici mod ac, False -> kapat


class FileUploadRequest(BaseModel):
    """Dosya yukleme istegi — sifrelenmis dosya verisi + metadata."""
    sender: str
    recipient: str
    encrypted_data: str  # Base64 kodlu sifrelenmis dosya
    original_name: str   # Orijinal dosya adi (ornek: foto.jpg)
    file_type: str       # 'image' | 'video' | 'document' | 'audio'


class WsFallbackRequest(BaseModel):
    """WebSocket kopukken tum paket tipleri icin REST fallback model."""
    # WS yoluyla aynı sınır — aksi halde WS sınırı bu yoldan atlatılabilirdi
    payload: str = Field(max_length=MAX_WS_MESSAGE_SIZE)


def _make_chat_id(user1: str, user2: str) -> str:
    """İki kullanıcı için çakışmasız ve tutarlı chat_id üretir.

    Kullanıcı adları yalnızca [a-z0-9_] alabildiği için ':' ayırıcısı alt çizgi
    içeren adlarda (ör. alice_1 ve bob_2) bölünme hatasını ve LIKE sızıntısını önler.
    """
    return ":".join(sorted([user1, user2]))


def _resolve_chat_partner(chat_id: str, username: str, known_users: set[str] | None = None) -> str | None:
    """Verilen chat_id gerçekten `username` kullanıcısına aitse karşı tarafı döndürür."""
    if ":" in chat_id:
        u1, u2 = chat_id.split(":", 1)
        if u1 == username:
            return u2
        if u2 == username:
            return u1
        return None
    # Eski '_' ayırıcılı kayıtlar: iki tarafın da geçerli kullanıcı adı olduğunu doğrula
    prefix = f"{username}_"
    suffix = f"_{username}"
    if chat_id.startswith(prefix):
        other = chat_id[len(prefix):]
        if other and username <= other and (known_users is None or other in known_users):
            return other
    if chat_id.endswith(suffix):
        other = chat_id[:-len(suffix)]
        if other and other <= username and (known_users is None or other in known_users):
            return other
    return None


DELIVERED = "delivered_online"
STORED = "stored_offline"


async def relay_or_queue(sender: str, recipient: str, frame: dict, msg_type: str,
                         encrypted_payload: str = "", extra: dict | None = None) -> str:
    """Çerçeveyi alıcıya canlı iletir; alıcı çevrimdışıysa VEYA canlı gönderim
    başarısız olursa (kayıtlı ama bağlantısı ölmüş) offline kuyruğa yazar.

    Dönüş: DELIVERED | STORED | UNKNOWN_RECIPIENT | QUEUE_REJECTED.
    Eskiden canlı gönderim hatası mesajın sessizce kaybolmasına yol açabiliyordu.
    """
    if manager.is_online(recipient) and await manager.send_to_user(recipient, frame):
        return DELIVERED
    async with db_session() as db:
        status = await queue_offline(db, sender, recipient, msg_type, extra, encrypted_payload,
                                     frame.get("timestamp") or datetime.now(timezone.utc).isoformat())
        await db.commit()
    return status


def _raise_if_rejected(status: str) -> None:
    """Kuyruk reddini REST yanıtına çevirir: alıcı yoksa 404, kuyruk doluysa 429."""
    if status == UNKNOWN_RECIPIENT:
        raise HTTPException(status_code=404, detail="Alıcı kayıtlı değil.")
    if status == QUEUE_REJECTED:
        raise HTTPException(status_code=429, detail="Alıcının bekleyen mesaj kuyruğu dolu.")


def build_file_message_frame(sender: str, message: dict) -> dict:
    """file_message çerçevesini üretir (WS ve REST fallback ortak yolu)."""
    sig = message.get("signature") or ""
    if not isinstance(sig, str):
        sig = ""
    return {
        "type":          "file_message",
        "sender":        sender,
        "file_uuid":     message.get("file_uuid", ""),
        "original_name": message.get("original_name", "dosya"),
        "file_type":     message.get("file_type", "document"),
        "view_once":     bool(message.get("view_once", False)),
        "signature":     sig,
        "timestamp":     message.get("timestamp") or datetime.now(timezone.utc).isoformat(),
    }


def build_message_frame(sender: str, message: dict) -> tuple[dict, dict]:
    """Birebir mesaj çerçevesi + kuyruk extra_data'sı (WS ve REST yolu ortak).

    msg_uid/uid_sig: düzenleme/silme için mesaja bağlı kararlı kimlik ve onu
    gönderene bağlayan imza. Sunucu doğrulamaz, aynen taşır; eski istemciler
    göndermez (boş string).
    """
    frame = {
        "type": "message",
        "sender": sender,
        "encrypted_payload": message.get("encrypted_payload", ""),
        "view_once": bool(message.get("view_once", False)),
        "signature": message.get("signature", ""),
        "msg_uid": message.get("msg_uid", ""),
        "uid_sig": message.get("uid_sig", ""),
        # Link önizleme: gönderenin ürettiği, alıcıya şifreli + imzalı (sunucu URL'yi görmez)
        "encrypted_preview": message.get("encrypted_preview", ""),
        "preview_sig": message.get("preview_sig", ""),
        "timestamp": message.get("timestamp") or datetime.now(timezone.utc).isoformat(),
    }
    extra = {k: frame[k] for k in ("view_once", "signature", "msg_uid", "uid_sig",
                                   "encrypted_preview", "preview_sig")}
    return frame, extra


INVALID_CHANGE = "rejected_invalid"


async def relay_message_change(sender: str, message: dict, msg_type: str) -> str:
    """message_edit / message_delete: imzalı, msg_uid ile hedeflenen değişiklik."""
    recipient = message.get("recipient", "")
    if not recipient or recipient == sender or not message.get("msg_uid"):
        return INVALID_CHANGE
    frame = {
        "type": msg_type,
        "sender": sender,
        "msg_uid": message.get("msg_uid", ""),
        "encrypted_payload": message.get("encrypted_payload", ""),
        "signature": message.get("signature", ""),
        "timestamp": message.get("timestamp") or datetime.now(timezone.utc).isoformat(),
    }
    return await relay_or_queue(sender, recipient, frame, msg_type, frame["encrypted_payload"],
                                {"msg_uid": frame["msg_uid"], "signature": frame["signature"]})


async def relay_avatar_update(sender: str, message: dict) -> bool:
    """E2EE profil fotoğrafı güncellemesini iletir (WS ve REST fallback ortak yolu).

    Sunucu fotoğrafı göremez: payload alıcının public key'iyle şifreli,
    imza istemcide doğrulanır. Alıcı çevrimdışıysa kuyruğa yazılır; aynı
    gönderen→alıcı için yalnızca EN SON avatar tutulur (eskiler silinir),
    böylece sık güncelleme kuyruğu şişiremez.
    """
    recipient = message.get("recipient", "")
    if not recipient or recipient == sender:
        return False
    frame = {
        "type": "avatar_update",
        "sender": sender,
        "encrypted_payload": message.get("encrypted_payload", ""),
        "signature": message.get("signature", ""),
        "timestamp": message.get("timestamp") or datetime.now(timezone.utc).isoformat(),
    }
    if manager.is_online(recipient) and await manager.send_to_user(recipient, frame):
        return True
    async with db_session() as db:
        await db.execute(
            "DELETE FROM offline_msgs WHERE sender = ? AND recipient = ? AND msg_type = 'avatar_update'",
            (sender, recipient))
        await queue_offline(db, sender, recipient, "avatar_update",
                            {"signature": frame["signature"]}, frame["encrypted_payload"],
                            frame["timestamp"])
        await db.commit()
    return False


GROUP_KEY_REJECTED = "rejected_not_group_member"


async def relay_group_key_dist(sender: str, message: dict) -> str:
    """Grup anahtarı dağıtımını iletir (WS ve REST fallback ortak yolu) — K2.

    Yalnızca gönderen VE alıcı group_id'nin üyesiyse iletilir; aksi halde
    hiçbir şey iletilmez/kuyruğa yazılmaz. Eskiden herhangi bir kayıtlı kullanıcı
    group_id'yi bilerek bir üyenin grup anahtarını değiştirebiliyordu.

    `signature` (gkd:v1 ya da key_ts içeren gkd:v2 verisi üzerinde RSA-PSS)
    sunucuda doğrulanmaz, aynen taşınır; eski istemciler göndermez → "".
    `key_ts` (pozitif tam sayı) varsa aynen taşınır.

    Dönüş: "delivered_online" | "stored_offline" | GROUP_KEY_REJECTED
    """
    recipient = message.get("recipient", "")
    group_id = message.get("group_id", "")
    if not recipient or not group_id or recipient == sender:
        return GROUP_KEY_REJECTED
    async with db_session() as db:
        cursor = await db.execute(
            """SELECT COUNT(DISTINCT username) AS n FROM group_members
               WHERE group_id = ? AND username IN (?, ?)""",
            (group_id, sender, recipient))
        row = await cursor.fetchone()
    if not row or row["n"] < 2:
        return GROUP_KEY_REJECTED

    signature = message.get("signature") or ""
    if not isinstance(signature, str):
        signature = ""
    frame = {
        "type": "group_key_dist",
        "sender": sender,
        "group_id": group_id,
        "encrypted_payload": message.get("encrypted_payload", ""),
        "signature": signature,
        "timestamp": message.get("timestamp") or datetime.now(timezone.utc).isoformat(),
    }
    extra = {"group_id": group_id, "signature": signature}
    # gkd:v2: anahtarın sürüm damgası imzaya dahil; alıcı eski anahtarın tekrar
    # oynatılmasını bununla reddeder. Eski istemciler göndermez (v1).
    key_ts = message.get("key_ts")
    if isinstance(key_ts, int) and not isinstance(key_ts, bool) and key_ts > 0:
        frame["key_ts"] = key_ts
        extra["key_ts"] = key_ts
    return await relay_or_queue(sender, recipient, frame, "group_key_dist",
                                frame["encrypted_payload"], extra)


@router.get("/api/chat_settings/{username}")
async def get_chat_settings(
    request: Request,
    username: str,
    x_username: str = Header(...),
    x_timestamp: str = Header(...),
    x_signature: str = Header(...)
):
    """
    Kullanıcının tüm chat ephemeral ayarlarını döndürür.
    """
    await verify_request_signature(request, x_username, x_timestamp, x_signature)
    if x_username != username:
        raise HTTPException(status_code=403, detail="Yetkisiz erisim.")
    async with db_session() as db:
        # Yeni ':' ve eski '_' ayırıcılı satırları çekip kesin kullanıcı eşleşmesiyle süz
        cursor = await db.execute(
            """SELECT chat_id, ephemeral, changed_by, changed_at
               FROM chat_settings
               WHERE chat_id LIKE ? OR chat_id LIKE ? OR chat_id LIKE ? OR chat_id LIKE ?""",
            (f"{username}:%", f"%:{username}", f"{username}_%", f"%_{username}")
        )
        rows = await cursor.fetchall()
        u_cursor = await db.execute("SELECT username FROM users")
        known_users = {u["username"] for u in await u_cursor.fetchall()}
        settings = []
        for r in rows:
            partner = _resolve_chat_partner(r["chat_id"], username, known_users)
            if partner is None:
                continue
            settings.append({
                "chat_id": r["chat_id"],
                "partner": partner,
                "ephemeral": bool(r["ephemeral"]),
                "changed_by": r["changed_by"],
                "changed_at": r["changed_at"],
            })
        return {"settings": settings}


@router.post("/api/ephemeral_toggle")
async def rest_ephemeral_toggle(
    request: Request,
    req: EphemeralToggleRequest,
    x_username: str = Header(...),
    x_timestamp: str = Header(...),
    x_signature: str = Header(...)
):
    """
    REST üzerinden ephemeral toggle (WebSocket bağlantısı yokken fallback).
    """
    await verify_request_signature(request, x_username, x_timestamp, x_signature)
    if x_username != req.sender:
        raise HTTPException(status_code=403, detail="Yetkisiz erisim.")
    chat_id = _make_chat_id(req.sender, req.recipient)
    ts = datetime.now(timezone.utc).isoformat()
    async with db_session() as db:
        # chat_settings güncelle
        await db.execute(
            """INSERT INTO chat_settings (chat_id, ephemeral, changed_by, changed_at)
               VALUES (?, ?, ?, ?)
               ON CONFLICT(chat_id) DO UPDATE SET
                   ephemeral=excluded.ephemeral,
                   changed_by=excluded.changed_by,
                   changed_at=excluded.changed_at""",
            (chat_id, 1 if req.ephemeral else 0, req.sender, ts)
        )
        await db.commit()

        toggle_msg = {
            "type": "ephemeral_toggle",
            "sender": req.sender,
            "ephemeral": req.ephemeral,
            "timestamp": ts,
        }

        # Alıcı online ise doğrudan WebSocket ile ilet
        if manager.is_online(req.recipient):
            await manager.send_to_user(req.recipient, toggle_msg)
        else:
            # Offline → kuyruğa ekle
            await queue_offline(db, req.sender, req.recipient, "ephemeral_toggle",
                                {"ephemeral": req.ephemeral}, timestamp=ts)
            await db.commit()

        return {"status": "ok", "ephemeral": req.ephemeral, "chat_id": chat_id}


@router.post("/api/upload_file")
@limiter.limit("20/minute")
async def upload_file(
    request: Request,
    req: FileUploadRequest,
    x_username: str = Header(...),
    x_timestamp: str = Header(...),
    x_signature: str = Header(...)
):
    """
    Sifrelenmis dosyayi alir, UUID ile veritabanina kaydeder.
    """
    await verify_request_signature(request, x_username, x_timestamp, x_signature)
    if x_username != req.sender:
        raise HTTPException(status_code=403, detail="Yetkisiz erisim.")
        
    estimated_size = (len(req.encrypted_data) * 3) // 4
    if estimated_size > MAX_FILE_SIZE:
        max_mb = MAX_FILE_SIZE / (1024 * 1024)
        raise HTTPException(
            status_code=413, 
            detail=f"Dosya boyutu çok büyük! Maksimum limit {max_mb:.1f} MB'tır."
        )

    file_uuid = str(uuid_lib.uuid4())
    async with db_session() as db:
        # Gönderen başına indirilmeyi bekleyen toplam boyut sınırı (S4)
        cursor = await db.execute(
            "SELECT COALESCE(SUM(LENGTH(encrypted_data)), 0) AS n FROM file_store WHERE sender = ?",
            (req.sender,))
        pending = ((await cursor.fetchone())["n"] * 3) // 4
        if pending + estimated_size > FILE_STORE_MAX_BYTES_PER_SENDER:
            raise HTTPException(
                status_code=507,
                detail="Henüz indirilmemiş dosyalarınız depolama sınırını dolduruyor. "
                       "Alıcılar indirdikçe ya da süreleri dolunca yer açılır.")
        cursor = await db.execute("SELECT 1 FROM users WHERE username = ?", (req.recipient,))
        if not await cursor.fetchone():
            raise HTTPException(status_code=404, detail=f"Alıcı '{req.recipient}' kayıtlı değil.")
        await db.execute(
            """INSERT INTO file_store
               (uuid, sender, recipient, encrypted_data, original_name, file_type)
               VALUES (?, ?, ?, ?, ?, ?)""",
            (file_uuid, req.sender, req.recipient,
             req.encrypted_data, req.original_name, req.file_type)
        )
        await db.commit()
        return {"uuid": file_uuid, "status": "uploaded"}


@router.get("/api/download_file/{file_uuid}")
async def download_file(
    request: Request,
    file_uuid: str,
    x_username: str = Header(...),
    x_timestamp: str = Header(...),
    x_signature: str = Header(...)
):
    """
    Sifrelenmis dosyayi verir ve veritabanindan siler (Zero-Knowledge).
    """
    await verify_request_signature(request, x_username, x_timestamp, x_signature)
    async with db_session() as db:
        cursor = await db.execute(
            "SELECT * FROM file_store WHERE uuid = ?", (file_uuid,)
        )
        row = await cursor.fetchone()
        if not row:
            raise HTTPException(
                status_code=404,
                detail="Dosya bulunamadi veya zaten indirildi."
            )
        if row["recipient"] != x_username:
            raise HTTPException(status_code=403, detail="Bu dosyayi indirme yetkiniz yok.")
        result = {
            "uuid":           row["uuid"],
            "sender":         row["sender"],
            "encrypted_data": row["encrypted_data"],
            "original_name":  row["original_name"],
            "file_type":      row["file_type"],
            "timestamp":      row["timestamp"],
        }
        # Zero-Knowledge: indirme sonrasi kalici sil
        await db.execute("DELETE FROM file_store WHERE uuid = ?", (file_uuid,))
        await db.commit()
        return result


@router.post("/api/send_offline")
@limiter.limit("60/minute")
async def send_offline_message(
    request: Request,
    req: SendMessageRequest,
    x_username: str = Header(...),
    x_timestamp: str = Header(...),
    x_signature: str = Header(...)
):
    """
    Alıcı çevrimdışıyken mesajı veritabanına kaydeder. Alıcı çevrimiçiyse anında iletir.
    """
    await verify_request_signature(request, x_username, x_timestamp, x_signature)
    if x_username != req.sender:
        raise HTTPException(status_code=403, detail="Yetkisiz erişim.")
        
    async with db_session() as db:
        cursor = await db.execute(
            "SELECT username FROM users WHERE username = ?",
            (req.recipient,)
        )
        recipient = await cursor.fetchone()
        if not recipient:
            raise HTTPException(
                status_code=404,
                detail=f"Alıcı '{req.recipient}' kayıtlı değil."
            )

    ts = datetime.now(timezone.utc).isoformat()
    if manager.is_online(req.recipient):
        await manager.send_to_user(req.recipient, {
            "type": "message",
            "sender": req.sender,
            "encrypted_payload": req.encrypted_payload,
            "view_once": req.view_once,
            "timestamp": ts,
        })
        print(f"[Server] Relayed offline message (REST -> WS) from '{req.sender}' to '{req.recipient}'")
        return {"status": "delivered", "message": "Mesaj alıcıya WebSocket üzerinden iletildi."}
    else:
        async with db_session() as db:
            status = await queue_offline(db, req.sender, req.recipient, "message",
                                         {"view_once": req.view_once}, req.encrypted_payload, ts)
            await db.commit()
        _raise_if_rejected(status)
        print(f"[Server] Stored offline message (REST) from '{req.sender}' to '{req.recipient}'")
        return {"status": "stored", "message": "Mesaj şifreli olarak saklandı."}


@router.post("/api/send_ws_fallback")
@limiter.limit("60/minute")
async def send_ws_fallback(
    request: Request,
    req: WsFallbackRequest,
    x_username: str = Header(...),
    x_timestamp: str = Header(...),
    x_signature: str = Header(...)
):
    """
    WebSocket bağlantısı yokken istemcinin tüm paket tiplerini iletebileceği REST fallback.
    """
    await verify_request_signature(request, x_username, x_timestamp, x_signature)
    
    try:
        message = json.loads(req.payload)
    except Exception:
        raise HTTPException(status_code=400, detail="Geçersiz JSON payload.")
        
    msg_type = message.get("type", "")
    message["sender"] = x_username
    ts = datetime.now(timezone.utc).isoformat()
    
    if msg_type == "message":
        frame, extra = build_message_frame(x_username, message)
        status = await relay_or_queue(x_username, message.get("recipient", ""), frame, "message",
                                      frame["encrypted_payload"], extra)
        _raise_if_rejected(status)

    elif msg_type == "file_message":
        recipient = message.get("recipient", "")
        file_msg = build_file_message_frame(x_username, message)
        status = await relay_or_queue(x_username, recipient, file_msg, "file_message", "", file_msg)
        _raise_if_rejected(status)
                
    elif msg_type == "ephemeral_toggle":
        recipient = message.get("recipient", "")
        ephemeral = bool(message.get("ephemeral", False))
        chat_id = _make_chat_id(x_username, recipient)
        timestamp = message.get("timestamp") or ts
        
        async with db_session() as db:
            await db.execute(
                """INSERT INTO chat_settings (chat_id, ephemeral, changed_by, changed_at)
                   VALUES (?, ?, ?, ?)
                   ON CONFLICT(chat_id) DO UPDATE SET
                       ephemeral=excluded.ephemeral,
                       changed_by=excluded.changed_by,
                       changed_at=excluded.changed_at""",
                (chat_id, 1 if ephemeral else 0, x_username, timestamp)
            )
            await db.commit()
            
            toggle_payload = {
                "type": "ephemeral_toggle",
                "sender": x_username,
                "ephemeral": ephemeral,
                "timestamp": timestamp,
            }
            
            if manager.is_online(recipient):
                await manager.send_to_user(recipient, toggle_payload)
            else:
                await queue_offline(db, x_username, recipient, "ephemeral_toggle",
                                    {"ephemeral": ephemeral}, timestamp=timestamp)
                await db.commit()
                
    elif msg_type == "group_key_dist":
        status = await relay_group_key_dist(x_username, message)
        if status == GROUP_KEY_REJECTED:
            raise HTTPException(status_code=403, detail="Gönderen ve alıcı bu grubun üyesi değil.")
        _raise_if_rejected(status)

    elif msg_type == "group_message":
        group_id = message.get("group_id", "")
        encrypted_payload = message.get("encrypted_payload", "")
        signature = message.get("signature", "")
        timestamp = message.get("timestamp") or ts
        
        async with db_session() as db:
            cursor = await db.execute(
                "SELECT username FROM group_members WHERE group_id = ? AND username = ?",
                (group_id, x_username)
            )
            sender_member = await cursor.fetchone()
            if not sender_member:
                raise HTTPException(status_code=403, detail="Grup üyesi değilsiniz.")
                
            cursor = await db.execute(
                "SELECT username FROM group_members WHERE group_id = ?", (group_id,)
            )
            members = await cursor.fetchall()
            
        group_msg_payload = {
            "type": "group_message",
            "sender": x_username,
            "group_id": group_id,
            "encrypted_payload": encrypted_payload,
            "signature": signature,
            "timestamp": timestamp,
        }
        
        async with db_session() as db:
            for m in members:
                recipient = m["username"]
                if recipient == x_username:
                    continue
                if manager.is_online(recipient):
                    await manager.send_to_user(recipient, group_msg_payload)
                else:
                    await queue_offline(db, x_username, recipient, "group_message",
                                        {"group_id": group_id, "signature": signature},
                                        encrypted_payload, timestamp)
            await db.commit()

    elif msg_type == "avatar_update":
        await relay_avatar_update(x_username, message)

    elif msg_type in ("message_edit", "message_delete"):
        await relay_message_change(x_username, message, msg_type)

    elif msg_type == "read_receipt":
        recipient = message.get("recipient", "")
        timestamp = message.get("timestamp", "")
        
        receipt_payload = {
            "type": "read_receipt",
            "sender": x_username,
            "timestamp": timestamp,
        }
        
        if manager.is_online(recipient):
            await manager.send_to_user(recipient, receipt_payload)
        else:
            async with db_session() as db:
                await queue_offline(db, x_username, recipient, "read_receipt",
                                    {"timestamp": timestamp}, timestamp=timestamp)
                await db.commit()
            
    return {"status": "ok", "delivered_or_stored": True}


@router.get("/api/fetch_messages/{username}")
async def fetch_offline_messages(
    request: Request,
    username: str,
    x_username: str = Header(...),
    x_timestamp: str = Header(...),
    x_signature: str = Header(...)
):
    """
    Kullanıcının bekleyen çevrimdışı mesajlarını döndürür ve
    veritabanından kalıcı olarak siler (Zero-Knowledge prensibi).
    """
    await verify_request_signature(request, x_username, x_timestamp, x_signature)
    if x_username != username:
        raise HTTPException(status_code=403, detail="Yetkisiz erişim.")
    async with db_session() as db:
        cursor = await db.execute(
            "SELECT id, sender, encrypted_payload, extra_data, timestamp FROM offline_msgs WHERE recipient = ? AND msg_type = 'message' ORDER BY id ASC",
            (username,)
        )
        rows = await cursor.fetchall()

        messages = []
        for r in rows:
            extra = json.loads(r["extra_data"] or "{}")
            messages.append({
                "id": r["id"],
                "sender": r["sender"],
                "encrypted_payload": r["encrypted_payload"],
                "view_once": extra.get("view_once", False),
                "signature": extra.get("signature", ""),
                "msg_uid": extra.get("msg_uid", ""),
                "uid_sig": extra.get("uid_sig", ""),
                "encrypted_preview": extra.get("encrypted_preview", ""),
                "preview_sig": extra.get("preview_sig", ""),
                "timestamp": r["timestamp"],
            })

        if messages:
            # Yalnızca okunan satırlar silinir (S3): okuma ile silme arasında gelen
            # mesaj eskiden bu toplu DELETE ile birlikte kayboluyordu.
            ids = [m["id"] for m in messages]
            placeholders = ",".join("?" * len(ids))
            await db.execute(
                f"DELETE FROM offline_msgs WHERE recipient = ? AND id IN ({placeholders})",
                (username, *ids)
            )
            await db.commit()

        return {"messages": messages, "count": len(messages)}
