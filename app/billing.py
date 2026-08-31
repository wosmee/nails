"""Generation entitlements, subscriptions and package accounting."""

from __future__ import annotations

import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path

PACKAGES = {
    "Пробный": {"generations": 2, "stars": 0, "master_stars": 0},
    "Старт": {"generations": 5, "stars": 35, "master_stars": 25},
    "Любитель": {"generations": 10, "stars": 50, "master_stars": 35},
}
SUBSCRIPTIONS = {
    "Start": {"daily_generations": 5, "stars": 149, "master_stars": 99},
    "Pro": {"daily_generations": 8, "stars": 199, "master_stars": 139},
    "Premium": {"daily_generations": 11, "stars": 259, "master_stars": 179},
}
ORDERS = {"subscription", "package"}


def _utc(value: datetime | None) -> datetime:
    value = value or datetime.now(timezone.utc)
    return value.astimezone(timezone.utc) if value.tzinfo else value.replace(tzinfo=timezone.utc)


def _iso(value: datetime) -> str:
    return _utc(value).isoformat()


class GenerationLedger:
    def __init__(self, database_path: Path | str):
        self.database_path = str(database_path)
        self._initialize()

    @contextmanager
    def _connection(self):
        connection = sqlite3.connect(self.database_path)
        connection.row_factory = sqlite3.Row
        # Транзакции ведём вручную (BEGIN IMMEDIATE) — отключаем авто-управление,
        # чтобы модуль не пытался делать свой BEGIN поверх нашего.
        connection.isolation_level = None
        # Ждущий таймаут: параллельные писатели ждут блокировки, а не падают с "database is locked".
        connection.execute("PRAGMA busy_timeout=30000")
        try:
            yield connection
        finally:
            connection.close()

    def _initialize(self):
        with self._connection() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS generation_packages (
                    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
                    name TEXT NOT NULL, remaining INTEGER NOT NULL, granted_at TEXT NOT NULL,
                    expires_at TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'purchase', active INTEGER NOT NULL DEFAULT 1
                );
                CREATE TABLE IF NOT EXISTS generation_subscriptions (
                    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
                    name TEXT NOT NULL, daily_generations INTEGER NOT NULL, stars INTEGER NOT NULL,
                    master_price INTEGER NOT NULL, started_at TEXT NOT NULL, expires_at TEXT NOT NULL,
                    refunded INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE IF NOT EXISTS generation_preferences (
                    user_id INTEGER PRIMARY KEY, consumption_order TEXT NOT NULL DEFAULT 'subscription'
                );
                CREATE TABLE IF NOT EXISTS generation_consumptions (
                    token TEXT PRIMARY KEY, user_id INTEGER NOT NULL, source TEXT NOT NULL,
                    source_id INTEGER NOT NULL, day TEXT NOT NULL, consumed_at TEXT NOT NULL,
                    refunded INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE IF NOT EXISTS billing_orders (
                    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
                    order_type TEXT NOT NULL, product_name TEXT NOT NULL,
                    stars INTEGER NOT NULL, payload TEXT NOT NULL UNIQUE,
                    status TEXT NOT NULL DEFAULT 'pending', telegram_payment_id TEXT,
                    created_at TEXT NOT NULL, completed_at TEXT
                );
            """)
            db.commit()

    def grant_package(self, user_id: int, name: str, now: datetime | None = None, generations: int | None = None, source: str = "purchase", db=None):
        if name not in PACKAGES:
            raise ValueError("Неизвестный пакет")
        started = _utc(now)
        amount = generations if generations is not None else PACKAGES[name]["generations"]
        if amount < 0:
            raise ValueError("Количество генераций не может быть отрицательным")
        own = db is None
        if own:
            db = sqlite3.connect(self.database_path)
            db.row_factory = sqlite3.Row
            db.isolation_level = None
            db.execute("PRAGMA busy_timeout=30000")
        try:
            cur = db.execute("INSERT INTO generation_packages (user_id,name,remaining,granted_at,expires_at,source) VALUES (?,?,?,?,?,?)", (user_id, name, amount, _iso(started), _iso(started + timedelta(hours=72)), source))
            if own:
                db.commit()
            return cur.lastrowid
        finally:
            if own:
                db.close()

    def grant_subscription(self, user_id: int, name: str, now: datetime | None = None, daily_generations: int | None = None, stars: int | None = None, master_price: int | None = None, db=None):
        if name not in SUBSCRIPTIONS:
            raise ValueError("Неизвестная подписка")
        started = _utc(now)
        plan = SUBSCRIPTIONS[name]
        own = db is None
        if own:
            db = sqlite3.connect(self.database_path)
            db.row_factory = sqlite3.Row
            db.isolation_level = None
            db.execute("PRAGMA busy_timeout=30000")
        try:
            cur = db.execute("INSERT INTO generation_subscriptions (user_id,name,daily_generations,stars,master_price,started_at,expires_at) VALUES (?,?,?,?,?,?,?)", (user_id, name, daily_generations or plan["daily_generations"], stars if stars is not None else plan["stars"], master_price if master_price is not None else plan["master_stars"], _iso(started), _iso(started + timedelta(days=30))))
            if own:
                db.commit()
            return cur.lastrowid
        finally:
            if own:
                db.close()

    def price(self, order_type: str, name: str, discounted: bool = False) -> int:
        catalog = PACKAGES if order_type == "package" else SUBSCRIPTIONS if order_type == "subscription" else None
        if not catalog or name not in catalog:
            raise ValueError("Неизвестный товар")
        return catalog[name]["master_stars" if discounted else "stars"]

    def create_order(self, user_id: int, order_type: str, name: str, discounted: bool = False):
        if order_type not in ORDERS:
            raise ValueError("Неизвестный тип заказа")
        stars = self.price(order_type, name, discounted)
        with self._connection() as db:
            db.execute("BEGIN IMMEDIATE")
            existing = db.execute(
                "SELECT * FROM billing_orders WHERE user_id=? AND order_type=? AND product_name=? AND stars=? AND status='pending' ORDER BY id DESC LIMIT 1",
                (user_id, order_type, name, stars),
            ).fetchone()
            if existing:
                db.commit()
                return dict(existing)
            payload = f"nails:{uuid.uuid4().hex}"
            cur = db.execute("INSERT INTO billing_orders (user_id,order_type,product_name,stars,payload,created_at) VALUES (?,?,?,?,?,?)", (user_id, order_type, name, stars, payload, _iso(None)))
            db.commit()
            return {"id": cur.lastrowid, "user_id": user_id, "order_type": order_type, "product_name": name, "stars": stars, "payload": payload, "status": "pending"}

    def complete_order(self, payload: str, telegram_payment_id: str, now: datetime | None = None):
        now = _utc(now)
        with self._connection() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT * FROM billing_orders WHERE payload=?", (payload,)).fetchone()
            if not row:
                db.rollback()
                raise ValueError("Заказ не найден")
            if row["status"] == "paid":
                db.rollback()
                return dict(row), False
            if row["status"] != "pending":
                db.rollback()
                raise ValueError("Заказ недоступен")
            # Атомарно забираем заказ: меняем статус только если он ещё 'pending'.
            # rowcount == 0 значит, что параллельный вызов уже завершил этот же платёж —
            # тогда начислять повторно нельзя.
            cur = db.execute(
                "UPDATE billing_orders SET status='paid', telegram_payment_id=?, completed_at=? WHERE id=? AND status='pending'",
                (telegram_payment_id, _iso(now), row["id"]),
            )
            if cur.rowcount == 0:
                db.rollback()
                fresh = db.execute("SELECT * FROM billing_orders WHERE id=?", (row["id"],)).fetchone()
                return dict(fresh), False
            # Начисление выполняется в той же транзакции: между чтением статуса и
            # выдачей пакета нет окна, в котором второй платёж мог бы проскочить.
            if row["order_type"] == "package":
                self.grant_package(row["user_id"], row["product_name"], now=now, source=f"payment:{payload}", db=db)
            else:
                self.grant_subscription(row["user_id"], row["product_name"], now=now, stars=row["stars"], db=db)
            db.commit()
            return dict(db.execute("SELECT * FROM billing_orders WHERE id=?", (row["id"],)).fetchone()), True

    def order_for_payload(self, payload: str):
        with self._connection() as db:
            row = db.execute("SELECT * FROM billing_orders WHERE payload=?", (payload,)).fetchone()
        return dict(row) if row else None

    def cancel_order(self, payload: str, user_id: int) -> bool:
        with self._connection() as db:
            result = db.execute(
                "UPDATE billing_orders SET status='cancelled' WHERE payload=? AND user_id=? AND status='pending'",
                (payload, user_id),
            )
            db.commit()
            return result.rowcount == 1

    def set_consumption_order(self, user_id: int, order: str):
        if order not in ORDERS:
            raise ValueError("Порядок должен быть subscription или package")
        with self._connection() as db:
            db.execute("INSERT INTO generation_preferences(user_id, consumption_order) VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET consumption_order=excluded.consumption_order", (user_id, order))
            db.commit()

    def _order(self, db, user_id):
        return "package"

    def _subscription(self, db, user_id, now):
        return db.execute("SELECT * FROM generation_subscriptions WHERE user_id=? AND refunded=0 AND started_at<=? AND expires_at>? ORDER BY id DESC LIMIT 1", (user_id, _iso(now), _iso(now))).fetchone()

    def _available_subscription(self, db, row, now):
        day = _utc(now).date().isoformat()
        used = db.execute("SELECT COUNT(*) AS n FROM generation_consumptions WHERE user_id=? AND source='subscription' AND source_id=? AND day=? AND refunded=0", (row["user_id"], row["id"], day)).fetchone()["n"]
        return max(0, row["daily_generations"] - used)

    def _available_package(self, db, user_id, now):
        return db.execute("SELECT * FROM generation_packages WHERE user_id=? AND active=1 AND remaining>0 AND expires_at>? ORDER BY expires_at,id LIMIT 1", (user_id, _iso(now))).fetchone()

    def available(self, user_id: int, now: datetime | None = None):
        now = _utc(now)
        with self._connection() as db:
            subscription = self._subscription(db, user_id, now)
            package = self._available_package(db, user_id, now)
            return (self._available_subscription(db, subscription, now) if subscription else 0) + (package["remaining"] if package else 0)

    def consume(self, user_id: int, now: datetime | None = None):
        now = _utc(now)
        with self._connection() as db:
            db.execute("BEGIN IMMEDIATE")
            recent = db.execute("SELECT consumed_at FROM generation_consumptions WHERE user_id=? AND refunded=0 ORDER BY consumed_at DESC LIMIT 1", (user_id,)).fetchone()
            if recent and now - _utc(datetime.fromisoformat(recent["consumed_at"])) < timedelta(seconds=1):
                db.rollback()
                raise ValueError("Повтори попытку через секунду")
            subscription = self._subscription(db, user_id, now)
            package = self._available_package(db, user_id, now)
            sources = [("subscription", subscription)] if self._order(db, user_id) == "subscription" else [("package", package)]
            sources += [("package", package)] if sources[0][0] == "subscription" else [("subscription", subscription)]
            # Чтение остатка и списание — в одной транзакции под пишущей блокировкой:
            # две одновременные генерации не могут списать один и тот же кредит,
            # остаток не уходит в минус.
            for source, row in sources:
                if not row or (source == "subscription" and self._available_subscription(db, row, now) <= 0):
                    continue
                token = uuid.uuid4().hex
                day = now.date().isoformat()
                db.execute("INSERT INTO generation_consumptions(token,user_id,source,source_id,day,consumed_at) VALUES (?,?,?,?,?,?)", (token, user_id, source, row["id"], day, _iso(now)))
                if source == "package":
                    db.execute("UPDATE generation_packages SET remaining=remaining-1, active=CASE WHEN remaining<=1 THEN 0 ELSE 1 END WHERE id=?", (row["id"],))
                db.commit()
                return token
            db.rollback()
            raise ValueError("Нет доступных генераций")

    def source_for(self, token: str):
        with self._connection() as db:
            row = db.execute("SELECT source FROM generation_consumptions WHERE token=?", (token,)).fetchone()
        if not row:
            raise ValueError("Списание не найдено")
        return row["source"]

    def has_claimed_trial(self, user_id: int) -> bool:
        with self._connection() as db:
            return bool(db.execute("SELECT 1 FROM generation_packages WHERE user_id=? AND name='Пробный' LIMIT 1", (user_id,)).fetchone())

    def ensure_trial(self, user_id: int, now: datetime | None = None):
        started = _utc(now)
        with self._connection() as db:
            db.execute("BEGIN IMMEDIATE")
            existing = db.execute("SELECT 1 FROM generation_packages WHERE user_id=? AND name='Пробный' LIMIT 1", (user_id,)).fetchone()
            if existing:
                db.rollback()
                return False
            db.execute(
                "INSERT INTO generation_packages (user_id,name,remaining,granted_at,expires_at,source) VALUES (?,?,?,?,?,?)",
                (user_id, "Пробный", PACKAGES["Пробный"]["generations"], _iso(started), _iso(started + timedelta(hours=72)), "trial"),
            )
            db.commit()
            return True

    def refund_consumption(self, token: str, now: datetime | None = None):
        with self._connection() as db:
            row = db.execute("SELECT * FROM generation_consumptions WHERE token=?", (token,)).fetchone()
            if not row or row["refunded"]:
                raise ValueError("Генерация уже возвращена или не найдена")
            db.execute("UPDATE generation_consumptions SET refunded=1 WHERE token=?", (token,))
            if row["source"] == "package":
                db.execute("UPDATE generation_packages SET remaining=remaining+1, active=1 WHERE id=?", (row["source_id"],))
            db.commit()

    def refund_subscription(self, user_id: int, now: datetime | None = None):
        now = _utc(now)
        with self._connection() as db:
            row = db.execute("SELECT * FROM generation_subscriptions WHERE user_id=? AND refunded=0 ORDER BY id DESC LIMIT 1", (user_id,)).fetchone()
            if not row or now >= _utc(datetime.fromisoformat(row["started_at"])) + timedelta(hours=24):
                raise ValueError("Возврат доступен только в первые 24 часа")
            used = db.execute("SELECT COUNT(*) AS n FROM generation_consumptions WHERE source='subscription' AND source_id=? AND refunded=0", (row["id"],)).fetchone()["n"]
            if used:
                raise ValueError("Нельзя вернуть подписку после использования генерации")
            db.execute("UPDATE generation_subscriptions SET refunded=1 WHERE id=?", (row["id"],))
            db.commit()
            return row["stars"] * 90 // 100
