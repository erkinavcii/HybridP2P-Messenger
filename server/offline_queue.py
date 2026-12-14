"""Çevrimdışı kuyruğa yazmanın tek yolu (S4).

Eskiden kuyruğa on ayrı yerden doğrudan INSERT yapılıyordu; alıcının var olup
olmadığına bakılmıyor, kuyruk sınırsız büyüyebiliyordu. Artık her yazma buradan
geçer:

- alıcı kayıtlı değilse yazılmaz,
- gönderen→alıcı başına ve alıcı başına kayıt sınırı aşılırsa yazılmaz,
- `queued_at` sunucu saatiyle doldurulur (süre sonu bu alana göre işler).

Çağıran `db.commit()` yapar.
"""

import json
import time

from server.config import OFFLINE_QUEUE_MAX_PER_RECIPIENT, OFFLINE_QUEUE_MAX_PER_SENDER

STORED = "stored_offline"
QUEUE_REJECTED = "rejected_queue_full"
UNKNOWN_RECIPIENT = "rejected_unknown_recipient"
QUEUE_REJECTIONS = (QUEUE_REJECTED, UNKNOWN_RECIPIENT)


async def queue_offline(db, sender: str, recipient: str, msg_type: str,
                        extra: dict | None = None, encrypted_payload: str = "",
                        timestamp: str | None = None) -> str:
    """Kaydı kuyruğa yazar. Dönüş: STORED, UNKNOWN_RECIPIENT ya da QUEUE_REJECTED."""
    if not recipient:
        return UNKNOWN_RECIPIENT
    cur = await db.execute("SELECT 1 FROM users WHERE username = ?", (recipient,))
    if not await cur.fetchone():
        print(f"[Queue] '{recipient}' kayıtlı değil; '{sender}' gönderdiği {msg_type} kuyruğa yazılmadı.")
        return UNKNOWN_RECIPIENT

    cur = await db.execute(
        "SELECT COUNT(*) AS n, SUM(sender = ?) AS from_sender FROM offline_msgs WHERE recipient = ?",
        (sender, recipient))
    row = await cur.fetchone()
    total = row["n"] or 0
    from_sender = row["from_sender"] or 0
    if total >= OFFLINE_QUEUE_MAX_PER_RECIPIENT or from_sender >= OFFLINE_QUEUE_MAX_PER_SENDER:
        print(f"[Queue] '{recipient}' kuyruğu dolu (toplam {total}, '{sender}' → {from_sender}); "
              f"{msg_type} reddedildi.")
        return QUEUE_REJECTED

    await db.execute(
        """INSERT INTO offline_msgs
           (sender, recipient, encrypted_payload, msg_type, extra_data, timestamp, queued_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)""",
        (sender, recipient, encrypted_payload or "", msg_type, json.dumps(extra or {}),
         timestamp or time.strftime("%Y-%m-%dT%H:%M:%S+00:00", time.gmtime()),
         int(time.time())))
    return STORED
