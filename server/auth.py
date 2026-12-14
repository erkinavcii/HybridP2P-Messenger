import base64
import hashlib
import time
from datetime import datetime, timezone
from fastapi import Request, HTTPException
from crypto_utils import verify_signature, pem_string_to_public_key
from server.database import db_session

# İmzalı istek en fazla bu kadar saniye geçerli (zaman damgası penceresi).
SIGNATURE_WINDOW_SECONDS = 300

# Tekrar oynatma koruması (S5): kabul edilen imzalar pencere süresince hatırlanır,
# aynı imzayla gelen ikinci istek reddedilir. RSA-PSS rastgele tuzlu olduğu için
# aynı isteği iki kez imzalayan dürüst bir istemci her seferinde farklı imza üretir.
# Bellekte tutulur: tek süreçli sunucu için yeterli; birden çok işçi (worker)
# çalıştırılırsa her işçinin kendi kaydı olur.
_seen_signatures: dict[str, float] = {}
_last_prune = 0.0


def _remember_signature(sig_bytes: bytes) -> bool:
    """İmza daha önce görülmediyse kaydeder ve True döner; görüldüyse False."""
    global _last_prune
    now = time.monotonic()
    if now - _last_prune > 60:
        for k in [k for k, exp in _seen_signatures.items() if exp < now]:
            del _seen_signatures[k]
        _last_prune = now
    key = hashlib.sha256(sig_bytes).hexdigest()
    exp = _seen_signatures.get(key)
    if exp is not None and exp >= now:
        return False
    # Saat kayması payı için pencerenin iki katı kadar hatırla
    _seen_signatures[key] = now + 2 * SIGNATURE_WINDOW_SECONDS
    return True

async def verify_request_signature(request: Request, username: str, timestamp: str, signature: str):
    """İstek başlıklarındaki imzayı doğrular."""
    try:
        req_dt = datetime.fromisoformat(timestamp.replace("Z", "+00:00"))
        if req_dt.tzinfo is None:
            req_dt = req_dt.replace(tzinfo=timezone.utc)
        now = datetime.now(timezone.utc)
        if abs((now - req_dt).total_seconds()) > SIGNATURE_WINDOW_SECONDS:
            raise HTTPException(status_code=401, detail="Zaman aşımı veya geçersiz timestamp.")
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(status_code=400, detail="Geçersiz timestamp formatı.")

    async with db_session() as db:
        cursor = await db.execute("SELECT public_key FROM users WHERE username = ?", (username,))
        row = await cursor.fetchone()
        if not row:
            raise HTTPException(status_code=401, detail="Kullanıcı bulunamadı.")
        pub_key_pem = row["public_key"]

    try:
        pub_key = pem_string_to_public_key(pub_key_pem)
        sig_bytes = base64.b64decode(signature)
        body_hash = hashlib.sha256(await request.body()).hexdigest()
        data_to_verify = "\n".join([
            username,
            timestamp,
            request.method.upper(),
            request.url.path,
            body_hash,
        ]).encode("utf-8")
        if not verify_signature(pub_key, sig_bytes, data_to_verify):
            raise HTTPException(status_code=401, detail="Geçersiz imza.")
        if not _remember_signature(sig_bytes):
            raise HTTPException(status_code=401, detail="Bu istek daha önce kullanıldı (tekrar oynatma).")
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=401, detail=f"Kimlik doğrulama hatası: {e}")
