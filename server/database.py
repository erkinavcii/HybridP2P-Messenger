import time

import aiosqlite
from contextlib import asynccontextmanager
from server.config import DB_PATH, OFFLINE_TTL_DAYS, FILE_TTL_DAYS

# Eşzamanlı yazmalarda "database is locked" yerine kısa süre beklenir (S8).
BUSY_TIMEOUT_MS = 5000

async def init_database():
    """
    Initializes the SQLite database and creates the required tables.
    Can be safely called every time the application starts.
    """
    async with aiosqlite.connect(DB_PATH) as db:
        # WAL: okuyucular yazarı beklemez, yük altında kilitlenme azalır (S8).
        # Bu ayar veritabanı dosyasında kalıcıdır; her açılışta tekrar vermek zararsız.
        await db.execute("PRAGMA journal_mode=WAL")
        await db.execute(f"PRAGMA busy_timeout={BUSY_TIMEOUT_MS}")

        # Kullanıcılar tablosu — public key'leri saklar
        await db.execute("""
            CREATE TABLE IF NOT EXISTS users (
                username    TEXT PRIMARY KEY,
                public_key  TEXT NOT NULL,
                created_at  TEXT NOT NULL DEFAULT (datetime('now'))
            )
        """)

        # Çevrimdışı mesajlar tablosu — şifreli payload'ları geçici saklar
        await db.execute("""
            CREATE TABLE IF NOT EXISTS offline_msgs (
                id                  INTEGER PRIMARY KEY AUTOINCREMENT,
                sender              TEXT NOT NULL,
                recipient           TEXT NOT NULL,
                encrypted_payload   TEXT NOT NULL DEFAULT '',
                msg_type            TEXT NOT NULL DEFAULT 'message',
                extra_data          TEXT NOT NULL DEFAULT '{}',
                timestamp           TEXT NOT NULL DEFAULT (datetime('now')),
                queued_at           INTEGER
            )
        """)
        # Eski veritabanları: sunucunun kendi koyduğu kuyruğa alınma zamanı (S4).
        # `timestamp` göndericinin beyanı olduğu için süre sonunda kullanılamaz.
        cursor = await db.execute("PRAGMA table_info(offline_msgs)")
        if "queued_at" not in {r[1] for r in await cursor.fetchall()}:
            await db.execute("ALTER TABLE offline_msgs ADD COLUMN queued_at INTEGER")
        # Bekleyen eski kayıtlar süre sonunu bugünden itibaren sayar
        await db.execute("UPDATE offline_msgs SET queued_at = ? WHERE queued_at IS NULL",
                         (int(time.time()),))
        await db.execute(
            "CREATE INDEX IF NOT EXISTS idx_offline_recipient ON offline_msgs (recipient, id)")

        # Chat ayarları — ephemeral mod durumunu saklar
        await db.execute("""
            CREATE TABLE IF NOT EXISTS chat_settings (
                chat_id     TEXT PRIMARY KEY,
                ephemeral   INTEGER NOT NULL DEFAULT 0,
                changed_by  TEXT,
                changed_at  TEXT
            )
        """)

        # Dosya depolama — sifrelenmis dosya blob'larini gecici saklar
        await db.execute("""
            CREATE TABLE IF NOT EXISTS file_store (
                uuid            TEXT PRIMARY KEY,
                sender          TEXT NOT NULL,
                recipient       TEXT NOT NULL,
                encrypted_data  TEXT NOT NULL,
                original_name   TEXT NOT NULL,
                file_type       TEXT NOT NULL DEFAULT 'document',
                timestamp       TEXT NOT NULL DEFAULT (datetime('now'))
            )
        """)

        # Gruplar tablosu — grup bilgilerini saklar
        await db.execute("""
            CREATE TABLE IF NOT EXISTS groups (
                group_id    TEXT PRIMARY KEY,
                group_name  TEXT NOT NULL,
                creator     TEXT NOT NULL,
                created_at  TEXT NOT NULL DEFAULT (datetime('now'))
            )
        """)

        # Grup üyeleri tablosu — grup üyeliklerini saklar
        await db.execute("""
            CREATE TABLE IF NOT EXISTS group_members (
                group_id    TEXT NOT NULL,
                username    TEXT NOT NULL,
                PRIMARY KEY (group_id, username),
                FOREIGN KEY (group_id) REFERENCES groups(group_id),
                FOREIGN KEY (username) REFERENCES users(username)
            )
        """)

        await db.commit()


@asynccontextmanager
async def db_session():
    """Asenkron veritabanı bağlantısı ve context manager sağlar."""
    db = await aiosqlite.connect(DB_PATH)
    db.row_factory = aiosqlite.Row  # Sütun ismiyle erişim için
    await db.execute(f"PRAGMA busy_timeout={BUSY_TIMEOUT_MS}")
    try:
        # sys.path ve importlar için absolute import desteği
        yield db
    finally:
        await db.close()


async def purge_expired() -> tuple[int, int]:
    """Süresi dolan kuyruk kayıtlarını ve indirilmeyen dosyaları siler (S4).

    Dönüş: (silinen kuyruk kaydı, silinen dosya) sayısı.
    """
    queue_cutoff = int(time.time() - OFFLINE_TTL_DAYS * 86400)
    async with db_session() as db:
        cur = await db.execute("DELETE FROM offline_msgs WHERE queued_at < ?", (queue_cutoff,))
        n_msgs = cur.rowcount or 0
        # file_store.timestamp sunucunun DEFAULT değeri (datetime('now'), UTC)
        cur = await db.execute(
            "DELETE FROM file_store WHERE timestamp < datetime('now', ?)",
            (f"-{FILE_TTL_DAYS} days",))
        n_files = cur.rowcount or 0
        await db.commit()
    return n_msgs, n_files
