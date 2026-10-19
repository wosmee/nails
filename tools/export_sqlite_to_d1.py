"""Разовый экспорт локального SQLite (data/nails.db) в SQL-файлы для wrangler d1 execute --remote.

Фаза 1 миграции ботов на CF (docs/MIGRATION-PLAN-CF.md). Таблицы:
designs, master_requests, support_requests->bot_support_requests, user_roles
(нормализация M-02), user_starts, news_deliveries, user_menu_messages->
bot_menu_messages, favorites (маппинг telegram_id -> users.id).

Выход: tmp/export/NN_*.sql — чанки <= MAX_CHUNK байт, INSERT OR REPLACE
(идемпотентный повтор). Все значения экранируются удвоением одинарных кавычек.

Применение (из корня репо):
  .venv311\\Scripts\\python.exe tools\\export_sqlite_to_d1.py
  node tools\\verify_d1_export.mjs            # сухой прогон на node:sqlite
  wrangler d1 execute nailmood --remote --config cloudflare-worker\\wrangler.toml --file=tmp\\export\\NN_*.sql
"""
from __future__ import annotations

import io
import json
import sqlite3
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DB = ROOT / "data" / "nails.db"
OUT = ROOT / "tmp" / "export"
MAX_CHUNK = 80_000  # байт на файл, с запасом под лимит тела d1 execute

ROLE_MAP = {
    "владелец": "владелец",
    "администратор": "администратор",
    "мастер": "мастер",
    "пользователь с подпиской": "пользователь",
    "пользователь без подписки": "пользователь",
}


def q(value) -> str:
    if value is None:
        return "NULL"
    if isinstance(value, (int, float)):
        return str(value)
    text = str(value)
    return "'" + text.replace("'", "''") + "'"


def insert(table: str, columns: list[str], values: list) -> str:
    joined = ",".join(q(v) for v in values)
    return f"INSERT OR REPLACE INTO {table} ({','.join(columns)}) VALUES ({joined});"


class Chunker:
    def __init__(self):
        self.files: list[Path] = []
        self.buf: list[str] = []
        self.size = 0
        self.prefix = ""

    def start(self, prefix: str, header: str):
        self.flush()
        self.prefix = prefix
        self.buf = [f"-- {header}"]
        self.size = len(header) + 8

    def add(self, stmt: str):
        encoded = len(stmt.encode("utf-8")) + 1
        if self.size + encoded > MAX_CHUNK and len(self.buf) > 1:
            self.flush()
            self.buf = [f"-- {self.prefix} (continued)"]
            self.size = len(self.prefix) + 20
        self.buf.append(stmt)
        self.size += encoded

    def flush(self):
        if not self.buf:
            return
        index = len(self.files) + 1
        path = OUT / f"{index:02d}_{self.prefix}.sql"
        io.open(path, "w", encoding="utf-8", newline="\n").write("\n".join(self.buf) + "\n")
        self.files.append(path)
        self.buf = []
        self.size = 0


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    for old in OUT.glob("*.sql"):
        old.unlink()
    conn = sqlite3.connect(str(DB))
    conn.row_factory = sqlite3.Row
    chunker = Chunker()
    counts: dict[str, int] = {}

    # designs — все колонки как есть, id сохраняется
    columns = [r[1] for r in conn.execute("PRAGMA table_info(designs)")]
    chunker.start("designs", "designs: карточки каталога из data/nails.db")
    for row in conn.execute("SELECT * FROM designs ORDER BY id"):
        chunker.add(insert("designs", columns, [row[c] for c in columns]))
        counts["designs"] = counts.get("designs", 0) + 1

    # master_requests — как есть
    columns = [r[1] for r in conn.execute("PRAGMA table_info(master_requests)")]
    chunker.start("master_requests", "master_requests: заявки мастеров")
    for row in conn.execute("SELECT * FROM master_requests ORDER BY id"):
        chunker.add(insert("master_requests", columns, [row[c] for c in columns]))
        counts["master_requests"] = counts.get("master_requests", 0) + 1

    # support_requests -> bot_support_requests (в D1 уже есть website_support_requests)
    columns = [r[1] for r in conn.execute("PRAGMA table_info(support_requests)")]
    chunker.start("bot_support_requests", "support_requests -> bot_support_requests")
    for row in conn.execute("SELECT * FROM support_requests ORDER BY id"):
        chunker.add(insert("bot_support_requests", columns, [row[c] for c in columns]))
        counts["bot_support_requests"] = counts.get("bot_support_requests", 0) + 1

    # user_roles — нормализация M-02
    chunker.start("user_roles", "user_roles: нормализация M-02 (подписочные роли -> пользователь)")
    for row in conn.execute("SELECT user_id, role, assigned_at, assigned_by FROM user_roles ORDER BY user_id"):
        role = ROLE_MAP.get(row["role"])
        if role is None:
            raise SystemExit(f"Неизвестная роль {row['role']!r} у user_id={row['user_id']} — обновите ROLE_MAP")
        chunker.add(insert("user_roles", ["telegram_id", "role", "assigned_at", "assigned_by"],
                           [row["user_id"], role, row["assigned_at"], row["assigned_by"]]))
        counts["user_roles"] = counts.get("user_roles", 0) + 1

    # user_starts
    chunker.start("user_starts", "user_starts: кто нажимал /start")
    for row in conn.execute("SELECT * FROM user_starts ORDER BY user_id"):
        chunker.add(insert("user_starts", ["user_id", "username", "display_name", "started_at"],
                           [row["user_id"], row["username"], row["display_name"], row["started_at"]]))
        counts["user_starts"] = counts.get("user_starts", 0) + 1

    # news_deliveries
    chunker.start("news_deliveries", "news_deliveries: доставленные новости")
    for row in conn.execute("SELECT * FROM news_deliveries ORDER BY user_id"):
        chunker.add(insert("news_deliveries", ["user_id", "delivered_at"], [row["user_id"], row["delivered_at"]]))
        counts["news_deliveries"] = counts.get("news_deliveries", 0) + 1

    # user_menu_messages -> bot_menu_messages
    chunker.start("bot_menu_messages", "user_menu_messages -> bot_menu_messages")
    for row in conn.execute("SELECT * FROM user_menu_messages ORDER BY user_id"):
        chunker.add(insert("bot_menu_messages", ["user_id", "chat_id", "message_id", "updated_at"],
                           [row["user_id"], row["chat_id"], row["message_id"], row["updated_at"]]))
        counts["bot_menu_messages"] = counts.get("bot_menu_messages", 0) + 1

    # favorites: D1.favorites.user_id — TEXT-ссылка на users.id (UUID).
    # Гарантируем наличие users-строки для каждого telegram_id, затем маппим.
    chunker.start("favorites", "favorites: маппинг telegram_id -> users.id")
    fav_rows = list(conn.execute("SELECT user_id, design_id, created_at FROM favorites ORDER BY user_id, design_id"))
    for tg in sorted({r["user_id"] for r in fav_rows}):
        chunker.add(
            "INSERT OR IGNORE INTO users (id,telegram_id) VALUES (lower(hex(randomblob(16))), "
            f"{q(str(tg))});"
        )
    for row in fav_rows:
        chunker.add(
            "INSERT OR IGNORE INTO favorites (user_id,design_id,created_at) "
            f"SELECT id,{row['design_id']},{q(row['created_at'])} FROM users WHERE telegram_id={q(str(row['user_id']))};"
        )
        counts["favorites"] = counts.get("favorites", 0) + 1

    chunker.flush()
    report = {
        "files": [p.name for p in sorted(OUT.glob("*.sql"))],
        "counts": counts,
        "total_bytes": sum(p.stat().st_size for p in OUT.glob("*.sql")),
    }
    io.open(OUT / "report.json", "w", encoding="utf-8").write(json.dumps(report, ensure_ascii=False, indent=1))
    print("files:", len(report["files"]), "counts:", counts)


if __name__ == "__main__":
    main()
