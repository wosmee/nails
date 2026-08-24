"""Roles and permissions for the Nails Telegram bot."""

import sqlite3
from contextlib import contextmanager
from pathlib import Path

ROLE_OWNER = "владелец"
ROLE_ADMIN = "администратор"
ROLE_MASTER = "мастер"
ROLE_SUBSCRIBER = "пользователь с подпиской"
ROLE_USER = "пользователь без подписки"

ROLES = (ROLE_OWNER, ROLE_ADMIN, ROLE_MASTER, ROLE_SUBSCRIBER, ROLE_USER)
MASTER_GESTURES = ("👍", "✌️", "👌", "🫰", "🤘")

PERMISSIONS = {
    ROLE_OWNER: {"manage_roles", "catalog_upload", "catalog_manage", "moderate_master_requests", "moderate_support"},
    ROLE_ADMIN: {"catalog_upload", "catalog_manage", "moderate_master_requests", "moderate_support"},
    ROLE_MASTER: {"catalog_upload"},
    ROLE_SUBSCRIBER: set(),
    ROLE_USER: set(),
}
DISCOUNT_ROLES = {ROLE_ADMIN, ROLE_MASTER}


class AccessControl:
    def __init__(self, database_path: Path | str, owner_id: int | None = None):
        self.database_path = str(database_path)
        self._initialize()
        if owner_id:
            self.bootstrap_owner(owner_id)

    @contextmanager
    def _connection(self):
        connection = sqlite3.connect(self.database_path)
        connection.row_factory = sqlite3.Row
        try:
            yield connection
        finally:
            connection.close()

    def _initialize(self):
        with self._connection() as connection:
            connection.execute("""CREATE TABLE IF NOT EXISTS user_roles (
                user_id INTEGER PRIMARY KEY,
                role TEXT NOT NULL,
                assigned_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                assigned_by INTEGER
            )""")
            connection.execute("""CREATE TABLE IF NOT EXISTS user_starts (
                user_id INTEGER PRIMARY KEY,
                username TEXT NOT NULL DEFAULT '',
                display_name TEXT NOT NULL DEFAULT '',
                started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            )""")
            connection.execute("""CREATE TABLE IF NOT EXISTS news_deliveries (
                user_id INTEGER PRIMARY KEY,
                delivered_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            )""")
            connection.execute("""CREATE TABLE IF NOT EXISTS user_menu_messages (
                user_id INTEGER PRIMARY KEY,
                chat_id INTEGER NOT NULL,
                message_id INTEGER NOT NULL,
                updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
            )""")
            connection.execute("""CREATE TABLE IF NOT EXISTS master_requests (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                username TEXT NOT NULL DEFAULT '',
                display_name TEXT NOT NULL DEFAULT '',
                video_file_id TEXT NOT NULL,
                gesture TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'ожидает',
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                reviewed_at TEXT,
                reviewed_by INTEGER
            )""")
            connection.execute("""CREATE TABLE IF NOT EXISTS support_requests (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                username TEXT NOT NULL DEFAULT '',
                display_name TEXT NOT NULL DEFAULT '',
                text TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'ожидает',
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
                reviewed_at TEXT,
                reviewed_by INTEGER,
                reply_text TEXT NOT NULL DEFAULT ''
            )""")
            master_columns = {row["name"] for row in connection.execute("PRAGMA table_info(master_requests)")}
            if "video_path" not in master_columns:
                connection.execute("ALTER TABLE master_requests ADD COLUMN video_path TEXT NOT NULL DEFAULT ''")
            support_columns = {row["name"] for row in connection.execute("PRAGMA table_info(support_requests)")}
            if "category" not in support_columns:
                connection.execute("ALTER TABLE support_requests ADD COLUMN category TEXT NOT NULL DEFAULT 'other'")
            if "taken_at" not in support_columns:
                connection.execute("ALTER TABLE support_requests ADD COLUMN taken_at TEXT")
            if "taken_by" not in support_columns:
                connection.execute("ALTER TABLE support_requests ADD COLUMN taken_by INTEGER")
            if "attachment_path" not in support_columns:
                connection.execute("ALTER TABLE support_requests ADD COLUMN attachment_path TEXT NOT NULL DEFAULT ''")
            connection.execute("UPDATE support_requests SET category = 'catalog' WHERE category = 'site'")
            connection.commit()

    def bootstrap_owner(self, owner_id: int):
        with self._connection() as connection:
            connection.execute(
                "INSERT OR IGNORE INTO user_roles (user_id, role, assigned_by) VALUES (?, ?, ?)",
                (owner_id, ROLE_OWNER, owner_id),
            )
            connection.commit()

    def role_for(self, user_id: int) -> str:
        with self._connection() as connection:
            row = connection.execute("SELECT role FROM user_roles WHERE user_id = ?", (user_id,)).fetchone()
        return row["role"] if row else ROLE_USER

    def record_first_start(self, user_id: int, username: str = "", display_name: str = "") -> bool:
        with self._connection() as connection:
            cursor = connection.execute(
                "INSERT OR IGNORE INTO user_starts (user_id, username, display_name) VALUES (?, ?, ?)",
                (user_id, username or "", display_name or ""),
            )
            connection.commit()
        return cursor.rowcount == 1

    def list_first_starts(self) -> list[dict]:
        with self._connection() as connection:
            return [dict(row) for row in connection.execute(
                "SELECT user_id, username, display_name, started_at FROM user_starts ORDER BY started_at DESC, user_id DESC"
            ).fetchall()]

    def news_recipients(self) -> list[int]:
        with self._connection() as connection:
            rows = connection.execute(
                """SELECT user_id FROM user_starts
                   WHERE user_id NOT IN (SELECT user_id FROM news_deliveries)
                   ORDER BY user_id"""
            ).fetchall()
        return [row["user_id"] for row in rows]

    def record_news_delivery(self, user_id: int) -> None:
        with self._connection() as connection:
            connection.execute("INSERT OR IGNORE INTO news_deliveries (user_id) VALUES (?)", (user_id,))
            connection.commit()

    def record_menu_message(self, user_id: int, chat_id: int, message_id: int) -> None:
        with self._connection() as connection:
            connection.execute(
                """INSERT INTO user_menu_messages (user_id, chat_id, message_id) VALUES (?, ?, ?)
                ON CONFLICT(user_id) DO UPDATE SET chat_id = excluded.chat_id, message_id = excluded.message_id,
                updated_at = CURRENT_TIMESTAMP""",
                (user_id, chat_id, message_id),
            )
            connection.commit()

    def menu_message_for(self, user_id: int) -> dict | None:
        with self._connection() as connection:
            row = connection.execute(
                "SELECT chat_id, message_id FROM user_menu_messages WHERE user_id = ?", (user_id,)
            ).fetchone()
        return dict(row) if row else None

    def clear_menu_message(self, user_id: int) -> None:
        with self._connection() as connection:
            connection.execute("DELETE FROM user_menu_messages WHERE user_id = ?", (user_id,))
            connection.commit()

    def has_permission(self, user_id: int, permission: str) -> bool:
        return permission in PERMISSIONS[self.role_for(user_id)]

    def has_discount(self, user_id: int) -> bool:
        return self.role_for(user_id) in DISCOUNT_ROLES

    def assign_role(self, user_id: int, role: str, assigned_by: int):
        if role not in ROLES:
            raise ValueError("Неизвестная роль")
        if role == ROLE_OWNER:
            raise ValueError("Роль владельца задаётся только настройкой бота")
        if not self.has_permission(assigned_by, "manage_roles"):
            raise PermissionError("Управлять ролями может только владелец")
        if self.role_for(user_id) == ROLE_OWNER:
            raise ValueError("Роль владельца нельзя изменить")
        with self._connection() as connection:
            connection.execute(
                """INSERT INTO user_roles (user_id, role, assigned_by) VALUES (?, ?, ?)
                ON CONFLICT(user_id) DO UPDATE SET role = excluded.role, assigned_at = CURRENT_TIMESTAMP, assigned_by = excluded.assigned_by""",
                (user_id, role, assigned_by),
            )
            connection.commit()

    def list_users_with_roles(self) -> list[dict]:
        """Return every known account with its active role and saved Telegram identity."""
        with self._connection() as connection:
            rows = connection.execute(
                """SELECT known_users.user_id,
                          COALESCE(user_roles.role, ?) AS role,
                          COALESCE(
                              NULLIF(user_starts.username, ''),
                              (SELECT username FROM support_requests
                               WHERE user_id = known_users.user_id AND username != ''
                               ORDER BY id DESC LIMIT 1),
                              (SELECT username FROM master_requests
                               WHERE user_id = known_users.user_id AND username != ''
                               ORDER BY id DESC LIMIT 1),
                              ''
                          ) AS username,
                          COALESCE(
                              NULLIF(user_starts.display_name, ''),
                              (SELECT display_name FROM support_requests
                               WHERE user_id = known_users.user_id AND display_name != ''
                               ORDER BY id DESC LIMIT 1),
                              (SELECT display_name FROM master_requests
                               WHERE user_id = known_users.user_id AND display_name != ''
                               ORDER BY id DESC LIMIT 1),
                              ''
                          ) AS display_name
                   FROM (
                       SELECT user_id FROM user_roles
                       UNION SELECT user_id FROM user_starts
                       UNION SELECT user_id FROM support_requests
                       UNION SELECT user_id FROM master_requests
                   ) AS known_users
                   LEFT JOIN user_roles ON user_roles.user_id = known_users.user_id
                   LEFT JOIN user_starts ON user_starts.user_id = known_users.user_id""", 
                (ROLE_USER,),
            ).fetchall()
        role_order = {role: index for index, role in enumerate(ROLES)}
        return sorted(
            (dict(row) for row in rows),
            key=lambda entry: (role_order[entry["role"]], entry["user_id"]),
        )

    def create_master_request(self, user_id: int, username: str, display_name: str, video_file_id: str, gesture: str, video_path: str = ""):
        if gesture not in MASTER_GESTURES:
            raise ValueError("Жест не подходит для проверки")
        with self._connection() as connection:
            pending = connection.execute(
                "SELECT id FROM master_requests WHERE user_id = ? AND status = 'ожидает'", (user_id,)
            ).fetchone()
            if pending:
                raise ValueError("Заявка уже ожидает проверки")
            cursor = connection.execute(
                """INSERT INTO master_requests (user_id, username, display_name, video_file_id, gesture, video_path)
                VALUES (?, ?, ?, ?, ?, ?)""",
                (user_id, username or "", display_name or "", video_file_id, gesture, video_path or ""),
            )
            connection.commit()
            return dict(connection.execute("SELECT * FROM master_requests WHERE id = ?", (cursor.lastrowid,)).fetchone())

    def pending_master_requests(self):
        with self._connection() as connection:
            return [dict(row) for row in connection.execute(
                "SELECT * FROM master_requests WHERE status = 'ожидает' ORDER BY created_at, id"
            ).fetchall()]

    def set_master_request_video_path(self, request_id: int, video_path: str):
        with self._connection() as connection:
            connection.execute("UPDATE master_requests SET video_path = ? WHERE id = ?", (video_path, request_id))
            connection.commit()

    def review_master_request(self, request_id: int, approved: bool, reviewed_by: int):
        if not self.has_permission(reviewed_by, "moderate_master_requests"):
            raise PermissionError("Проверять заявки мастеров могут только владелец или администратор")
        with self._connection() as connection:
            request = connection.execute("SELECT * FROM master_requests WHERE id = ?", (request_id,)).fetchone()
            if not request:
                raise ValueError("Заявка не найдена")
            if request["status"] != "ожидает":
                raise ValueError("Заявка уже рассмотрена")
            status = "одобрено" if approved else "отклонено"
            connection.execute(
                """UPDATE master_requests SET status = ?, reviewed_at = CURRENT_TIMESTAMP, reviewed_by = ? WHERE id = ?""",
                (status, reviewed_by, request_id),
            )
            if approved:
                connection.execute(
                    """INSERT INTO user_roles (user_id, role, assigned_by) VALUES (?, ?, ?)
                    ON CONFLICT(user_id) DO UPDATE SET role = excluded.role, assigned_at = CURRENT_TIMESTAMP, assigned_by = excluded.assigned_by""",
                    (request["user_id"], ROLE_MASTER, reviewed_by),
                )
            connection.commit()
            return dict(connection.execute("SELECT * FROM master_requests WHERE id = ?", (request_id,)).fetchone())

    def create_support_request(self, user_id: int, username: str, display_name: str, text: str, category: str = "other", attachment_path: str = ""):
        text = (text or "").strip()
        if not text:
            raise ValueError("Опиши проблему текстом")
        if category not in {"generation", "catalog", "payment", "other"}:
            raise ValueError("Неизвестная категория обращения")
        with self._connection() as connection:
            cursor = connection.execute(
                "INSERT INTO support_requests (user_id, username, display_name, text, category, attachment_path) VALUES (?, ?, ?, ?, ?, ?)",
                (user_id, username or "", display_name or "", text, category, attachment_path or ""),
            )
            connection.commit()
            return dict(connection.execute("SELECT * FROM support_requests WHERE id = ?", (cursor.lastrowid,)).fetchone())

    def pending_support_requests(self):
        with self._connection() as connection:
            return [dict(row) for row in connection.execute(
                "SELECT * FROM support_requests WHERE status IN ('ожидает', 'в работе') ORDER BY created_at, id"
            ).fetchall()]

    def take_support_request(self, request_id: int, reviewed_by: int):
        if not self.has_permission(reviewed_by, "moderate_support"):
            raise PermissionError("Рассматривать обращения могут только владелец или администратор")
        with self._connection() as connection:
            request = connection.execute("SELECT * FROM support_requests WHERE id = ?", (request_id,)).fetchone()
            if not request:
                raise ValueError("Обращение не найдено")
            if request["status"] == "закрыто":
                raise ValueError("Обращение уже закрыто")
            if request["status"] == "в работе":
                raise ValueError("Обращение уже взято в работу")
            connection.execute(
                "UPDATE support_requests SET status = 'в работе', taken_at = CURRENT_TIMESTAMP, taken_by = ? WHERE id = ?",
                (reviewed_by, request_id),
            )
            connection.commit()
            return dict(connection.execute("SELECT * FROM support_requests WHERE id = ?", (request_id,)).fetchone())

    def close_support_request(self, request_id: int, reply_text: str, reviewed_by: int):
        if not self.has_permission(reviewed_by, "moderate_support"):
            raise PermissionError("Рассматривать обращения могут только владелец или администратор")
        reply_text = (reply_text or "").strip()
        if not reply_text:
            raise ValueError("Нужен текст ответа")
        with self._connection() as connection:
            request = connection.execute("SELECT * FROM support_requests WHERE id = ?", (request_id,)).fetchone()
            if not request:
                raise ValueError("Обращение не найдено")
            if request["status"] == "закрыто":
                raise ValueError("Обращение уже обработано")
            if request["taken_by"] != reviewed_by:
                raise PermissionError("Ответить на обращение может только взявший его в работу модератор")
            connection.execute(
                """UPDATE support_requests
                   SET status = 'закрыто', reviewed_at = CURRENT_TIMESTAMP, reviewed_by = ?, reply_text = ?
                   WHERE id = ?""",
                (reviewed_by, reply_text, request_id),
            )
            connection.commit()
            return dict(connection.execute("SELECT * FROM support_requests WHERE id = ?", (request_id,)).fetchone())

    def user_ids_with_permission(self, permission: str) -> list[int]:
        allowed_roles = [role for role, permissions in PERMISSIONS.items() if permission in permissions]
        placeholders = ", ".join("?" for _ in allowed_roles)
        with self._connection() as connection:
            rows = connection.execute(
                f"SELECT user_id FROM user_roles WHERE role IN ({placeholders}) ORDER BY user_id", allowed_roles
            ).fetchall()
        return [row["user_id"] for row in rows]
