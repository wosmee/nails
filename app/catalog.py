import json
import logging
import random
import sqlite3
from contextlib import contextmanager
from pathlib import Path

LENGTHS = ("короткие", "средние", "длинные")

TAG_ALIASES = {
    "colors": {"черный": "чёрный", "серебряный": "серебристый", "золотистый": "золотой"},
    "decor": {"блестки": "блёстки", "глиттер": "блёстки", "глиттерное покрытие": "блёстки", "звезды": "звёзды", "бантик": "банты", "бантики": "банты", "объемные цветы": "объёмные цветы"},
    "technique": {"французский маникюр": "френч", "роспись": "ручная роспись", "художественная роспись": "ручная роспись", "рисунок кистью": "ручная роспись", "омбре": "градиент", "мраморная техника": "мраморная техника", "мраморный эффект": "мраморная техника", "хромирование": "втирка", "3d-лепка": "объёмная лепка", "3d-дизайн": "объёмная лепка", "3d-декор": "объёмная лепка"},
    "design_types": {"французский маникюр": "френч", "горох": "маникюр в горошек", "горошек": "маникюр в горошек", "дизайн в горошек": "маникюр в горошек", "абстракция": "абстрактный дизайн", "объемный дизайн": "объёмный дизайн", "3d-дизайн": "объёмный дизайн", "мраморный эффект": "мраморный дизайн", "мраморная техника": "мраморный дизайн"},
}


def normalize_metadata_tags(field: str, values) -> list[str]:
    aliases = TAG_ALIASES.get(field, {})
    result = []
    for value in values or []:
        if not isinstance(value, str):
            continue
        canonical = aliases.get(" ".join(value.casefold().split()), " ".join(value.casefold().split()))
        if canonical and canonical != "неизвестно" and canonical not in result:
            result.append(canonical)
    return result


def normalize_shape(value: str) -> str:
    normalized = " ".join((value or "").strip().casefold().split())
    return {
        "миндалевидная": "миндаль",
        "миндальная": "миндаль",
        "миндаль": "миндаль",
        "almond": "миндаль",
        "овальная": "овал",
        "овальное": "овал",
        "овал": "овал",
        "круглая": "круг",
        "круглые": "круг",
        "круг": "круг",
        "round": "круг",
        "балерина": "балерина",
        "гроб": "балерина",
        "coffin": "балерина",
        "ballerina": "балерина",
        "стилетто": "стилет",
        "стилет": "стилет",
        "stiletto": "стилет",
        "коготь": "когти",
        "когти": "когти",
        "claw": "когти",
        "claws": "когти",
        "квадратная": "квадрат",
        "квадрат": "квадрат",
        "square": "квадрат",
        "острый квадрат": "острый квадрат",
        "остроквадратная": "острый квадрат",
        "sharp square": "острый квадрат",
        "мягкий квадрат": "мягкий квадрат",
        "мягкоквадратная": "мягкий квадрат",
        "soft square": "мягкий квадрат",
        "squoval": "мягкий квадрат",
    }.get(normalized, normalized or "неизвестно")


def normalize_length(value: str) -> str:
    normalized = (value or "").strip().casefold()
    if normalized in {"короткая", "короткие", "короткий", "короткое", "short"}:
        return "короткие"
    if normalized in {"средняя", "средние", "средний", "среднее", "medium", "mid"}:
        return "средние"
    if normalized in {"длинная", "длинные", "длинный", "длинное", "long"}:
        return "длинные"
    return "неизвестно"

class Catalog:
    def __init__(self, database_path: Path | str):
        self.database_path = str(database_path)
        self._initialize()

    @contextmanager
    def _connection(self):
        connection = sqlite3.connect(self.database_path)
        connection.row_factory = sqlite3.Row
        try:
            connection.execute("PRAGMA busy_timeout = 30000")
            connection.execute("PRAGMA journal_mode = WAL")
            connection.execute("PRAGMA foreign_keys = ON")
            yield connection
        finally:
            connection.close()

    def _initialize(self):
        with self._connection() as connection:
            connection.execute("""CREATE TABLE IF NOT EXISTS designs (
                id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
                shape TEXT NOT NULL DEFAULT '', length TEXT NOT NULL DEFAULT '', colors TEXT NOT NULL DEFAULT '[]',
                style TEXT NOT NULL DEFAULT '', decor TEXT NOT NULL DEFAULT '[]', materials TEXT NOT NULL DEFAULT '[]', technique TEXT NOT NULL DEFAULT '[]',
                design_types TEXT NOT NULL DEFAULT '[]', image_path TEXT NOT NULL DEFAULT '', source_url TEXT NOT NULL DEFAULT '',
                source_type TEXT NOT NULL DEFAULT 'собственное фото', status TEXT NOT NULL DEFAULT 'черновик',
                ai_image_hash TEXT NOT NULL DEFAULT '', ai_analyzed_at TEXT NOT NULL DEFAULT '',
                ai_confidence TEXT NOT NULL DEFAULT '{}', ai_review_status TEXT NOT NULL DEFAULT '',
                creator_id INTEGER, creator_username TEXT NOT NULL DEFAULT '', catalog_kind TEXT NOT NULL DEFAULT 'общий',
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)""")
            connection.execute("""CREATE TABLE IF NOT EXISTS favorites (
                user_id INTEGER NOT NULL, design_id INTEGER NOT NULL REFERENCES designs(id) ON DELETE CASCADE,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (user_id, design_id))""")
            connection.execute("""CREATE TABLE IF NOT EXISTS metadata_audit (
                id INTEGER PRIMARY KEY AUTOINCREMENT, design_id INTEGER NOT NULL REFERENCES designs(id) ON DELETE CASCADE,
                editor_id INTEGER, reason TEXT NOT NULL DEFAULT '', before_json TEXT NOT NULL, after_json TEXT NOT NULL,
                created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)""")
            connection.execute("""CREATE TABLE IF NOT EXISTS catalog_ingest_log (
                source_id TEXT PRIMARY KEY, kind TEXT NOT NULL DEFAULT '', design_id INTEGER,
                added_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)""")
            columns = {row[1] for row in connection.execute("PRAGMA table_info(designs)")}
            for name, definition in (
                ("design_types", "TEXT NOT NULL DEFAULT ''"),
                ("materials", "TEXT NOT NULL DEFAULT '[]'"),
                ("ai_image_hash", "TEXT NOT NULL DEFAULT ''"),
                ("ai_analyzed_at", "TEXT NOT NULL DEFAULT ''"),
                ("ai_confidence", "TEXT NOT NULL DEFAULT '{}'"),
                ("ai_review_status", "TEXT NOT NULL DEFAULT ''"),
                ("creator_id", "INTEGER"),
                ("creator_username", "TEXT NOT NULL DEFAULT ''"),
                ("catalog_kind", "TEXT NOT NULL DEFAULT 'общий'"),
                ("image_fingerprint", "TEXT NOT NULL DEFAULT ''"),
            ):
                if name not in columns:
                    connection.execute(f"ALTER TABLE designs ADD COLUMN {name} {definition}")
            connection.execute("""UPDATE designs SET length = CASE
                WHEN lower(trim(length)) IN ('короткая', 'короткие', 'короткий', 'короткое') THEN 'короткие'
                WHEN lower(trim(length)) IN ('средняя', 'средние', 'средний', 'среднее') THEN 'средние'
                WHEN lower(trim(length)) IN ('длинная', 'длинные', 'длинный', 'длинное') THEN 'длинные'
                ELSE 'неизвестно' END""")
            connection.execute("""UPDATE designs SET shape = CASE lower(trim(shape))
                WHEN 'миндалевидная' THEN 'миндаль'
                WHEN 'миндальная' THEN 'миндаль'
                WHEN 'almond' THEN 'миндаль'
                WHEN 'квадратная' THEN 'квадрат'
                WHEN 'square' THEN 'квадрат'
                WHEN 'коготь' THEN 'когти'
                WHEN 'claw' THEN 'когти'
                WHEN 'claws' THEN 'когти'
                ELSE lower(trim(shape)) END""")
            # Одноразовая (идемпотентная) чистка сирот, оставшихся до включения PRAGMA foreign_keys.
            connection.execute("DELETE FROM favorites WHERE design_id NOT IN (SELECT id FROM designs)")
            connection.execute("DELETE FROM metadata_audit WHERE design_id NOT IN (SELECT id FROM designs)")
            connection.execute("CREATE INDEX IF NOT EXISTS idx_designs_catalog_status ON designs(catalog_kind, status, created_at DESC, id DESC)")
            connection.execute("CREATE INDEX IF NOT EXISTS idx_designs_image_path ON designs(image_path)")
            connection.execute("CREATE INDEX IF NOT EXISTS idx_designs_image_hash ON designs(ai_image_hash)")
            connection.execute("CREATE INDEX IF NOT EXISTS idx_designs_image_fingerprint ON designs(image_fingerprint)")
            connection.execute("CREATE INDEX IF NOT EXISTS idx_favorites_user_created ON favorites(user_id, created_at DESC, design_id DESC)")
            if not connection.execute("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_designs_image_path_unique'").fetchone():
                duplicates = connection.execute("SELECT image_path FROM designs GROUP BY image_path HAVING COUNT(*) > 1").fetchone()
                if duplicates is None:
                    connection.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_designs_image_path_unique ON designs(image_path)")
                else:
                    logging.warning("UNIQUE-индекс по designs.image_path не создан: найдены дубли (%s)", duplicates[0])
            connection.commit()

    def create_design(self, title, description, shape, length, colors, style, decor, technique, image_path, source_url="", source_type="собственное фото", status="черновик", design_types=None, materials=None, ai_image_hash="", ai_analyzed_at="", ai_confidence=None, ai_review_status="", creator_id=None, creator_username="", catalog_kind="общий", image_fingerprint=""):
        normalized_tags = {field: normalize_metadata_tags(field, values) for field, values in (("colors", colors), ("decor", decor), ("materials", materials or []), ("technique", technique), ("design_types", design_types or []))}
        with self._connection() as connection:
            cursor = connection.execute("""INSERT INTO designs
                (title,description,shape,length,colors,style,decor,materials,technique,design_types,image_path,source_url,source_type,status,ai_image_hash,ai_analyzed_at,ai_confidence,ai_review_status,creator_id,creator_username,catalog_kind,image_fingerprint)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""", (title, description, normalize_shape(shape), normalize_length(length), json.dumps(normalized_tags["colors"], ensure_ascii=False), style, json.dumps(normalized_tags["decor"], ensure_ascii=False), json.dumps(normalized_tags["materials"], ensure_ascii=False), json.dumps(normalized_tags["technique"], ensure_ascii=False), json.dumps(normalized_tags["design_types"], ensure_ascii=False), image_path, source_url, source_type, status, ai_image_hash, ai_analyzed_at, json.dumps(ai_confidence or {}, ensure_ascii=False), ai_review_status, creator_id, creator_username or "", catalog_kind, image_fingerprint))
            connection.commit()
            return cursor.lastrowid

    def update_design(self, design_id, changes, editor_id=None, reason=""):
        allowed = {"title", "description", "shape", "length", "colors", "style", "decor", "materials", "technique", "design_types", "image_path", "source_url", "source_type", "status", "ai_image_hash", "ai_analyzed_at", "ai_confidence", "ai_review_status", "creator_id", "creator_username", "catalog_kind", "image_fingerprint"}
        updates = {key: value for key, value in changes.items() if key in allowed}
        if "ai_confidence" in updates:
            updates["ai_confidence"] = json.dumps(updates["ai_confidence"] if isinstance(updates["ai_confidence"], dict) else {}, ensure_ascii=False)
        if "length" in updates:
            updates["length"] = normalize_length(updates["length"])
        if "shape" in updates:
            updates["shape"] = normalize_shape(updates["shape"])
        for key in ("colors", "decor", "materials", "technique", "design_types"):
            if key in updates:
                if isinstance(updates[key], str):
                    try:
                        updates[key] = json.loads(updates[key])
                    except json.JSONDecodeError:
                        updates[key] = []
                updates[key] = json.dumps(normalize_metadata_tags(key, updates[key]), ensure_ascii=False)
        if updates:
            with self._connection() as connection:
                before = connection.execute("SELECT * FROM designs WHERE id = ?", (design_id,)).fetchone()
                if before is None:
                    return
                connection.execute(f"UPDATE designs SET {', '.join(f'{key} = ?' for key in updates)} WHERE id = ?", (*updates.values(), design_id))
                if editor_id is not None:
                    after = connection.execute("SELECT * FROM designs WHERE id = ?", (design_id,)).fetchone()
                    connection.execute(
                        "INSERT INTO metadata_audit (design_id, editor_id, reason, before_json, after_json) VALUES (?, ?, ?, ?, ?)",
                        (design_id, editor_id, reason, json.dumps(dict(before), ensure_ascii=False), json.dumps(dict(after), ensure_ascii=False)),
                    )
                connection.commit()

    def delete_design(self, design_id: int):
        with self._connection() as connection:
            cursor = connection.execute("DELETE FROM designs WHERE id = ?", (design_id,))
            connection.commit()
            return cursor.rowcount == 1

    def publish_design(self, design_id: int):
        with self._connection() as connection:
            cursor = connection.execute("UPDATE designs SET status = 'опубликован' WHERE id = ?", (design_id,))
            connection.commit()
            if cursor.rowcount == 0:
                raise ValueError("Карточка не найдена")

    def normalize_existing_metadata(self):
        changed = 0
        with self._connection() as connection:
            rows = connection.execute("SELECT * FROM designs ORDER BY id").fetchall()
            for row in rows:
                updates = {
                    "shape": normalize_shape(row["shape"]),
                    "length": normalize_length(row["length"]),
                    **{field: json.dumps(normalize_metadata_tags(field, json.loads(row[field] or "[]")), ensure_ascii=False) for field in ("colors", "decor", "technique", "design_types")},
                }
                if any(updates[key] != row[key] for key in updates):
                    connection.execute(f"UPDATE designs SET {', '.join(f'{key} = ?' for key in updates)} WHERE id = ?", (*updates.values(), row["id"]))
                    changed += 1
            connection.commit()
        return changed

    def list_metadata_audit(self, design_id):
        with self._connection() as connection:
            return [dict(row) for row in connection.execute("SELECT * FROM metadata_audit WHERE design_id = ? ORDER BY id DESC", (design_id,))]

    def get_design(self, design_id):
        with self._connection() as connection:
            row = connection.execute("SELECT * FROM designs WHERE id = ?", (design_id,)).fetchone()
            return dict(row) if row else None

    def get_design_by_image_path(self, image_path):
        with self._connection() as connection:
            row = connection.execute("SELECT * FROM designs WHERE image_path = ?", (image_path,)).fetchone()
            return dict(row) if row else None

    def get_design_by_image_hash(self, image_hash):
        with self._connection() as connection:
            row = connection.execute("SELECT * FROM designs WHERE ai_image_hash = ? ORDER BY id LIMIT 1", (image_hash,)).fetchone()
            return dict(row) if row else None

    def has_image_path(self, image_path):
        return self.get_design_by_image_path(image_path) is not None

    def image_hash(self, image_path):
        return self.get_design_by_image_path(image_path)["ai_image_hash"]

    def image_index(self, catalog_kind=None):
        """Load image path/hash records once for a batch import."""
        query = "SELECT id, image_path, ai_image_hash, image_fingerprint FROM designs"
        parameters = ()
        if catalog_kind is not None:
            query += " WHERE catalog_kind = ?"
            parameters = (catalog_kind,)
        with self._connection() as connection:
            return {
                "paths": {row["image_path"]: {"id": row["id"], "ai_image_hash": row["ai_image_hash"]} for row in connection.execute(query, parameters)},
                "hashes": {row["ai_image_hash"]: {"id": row["id"], "image_path": row["image_path"]} for row in connection.execute(query, parameters) if row["ai_image_hash"]},
                "fingerprints": {row["image_fingerprint"]: {"id": row["id"], "image_path": row["image_path"]} for row in connection.execute(query, parameters) if row["image_fingerprint"]},
            }

    def fingerprint_index(self, catalog_kind=None):
        """{image_fingerprint: design_id} для перцептивного дедупа по всему каталогу."""
        query = "SELECT id, image_fingerprint FROM designs WHERE image_fingerprint != ''"
        parameters = ()
        if catalog_kind is not None:
            query += " AND catalog_kind = ?"
            parameters = (catalog_kind,)
        with self._connection() as connection:
            return {row["image_fingerprint"]: row["id"] for row in connection.execute(query, parameters)}

    def seen_source_ids(self, kind="pinterest"):
        """Множество source_id из журнала загрузок (память об увиденном)."""
        with self._connection() as connection:
            rows = connection.execute("SELECT source_id FROM catalog_ingest_log WHERE kind = ?", (kind,)).fetchall()
            return {row["source_id"] for row in rows}

    def mark_seen(self, source_id, kind="pinterest", design_id=None):
        """Записать в журнал увиденное; INSERT OR IGNORE — идемпотентно."""
        with self._connection() as connection:
            connection.execute(
                "INSERT OR IGNORE INTO catalog_ingest_log (source_id, kind, design_id) VALUES (?, ?, ?)",
                (source_id, kind, design_id),
            )
            connection.commit()

    def publish_master_draft(self, design_id: int, creator_id: int):
        with self._connection() as connection:
            row = connection.execute("SELECT creator_id, catalog_kind, status FROM designs WHERE id = ?", (design_id,)).fetchone()
            if not row or row["catalog_kind"] != "мастера" or row["status"] != "черновик":
                raise ValueError("Черновик мастера не найден")
            if row["creator_id"] != creator_id:
                raise PermissionError("Публиковать черновик может только его мастер")
            connection.execute("UPDATE designs SET status = 'опубликован' WHERE id = ?", (design_id,))
            connection.commit()

    def update_master_draft(self, design_id: int, creator_id: int, changes: dict):
        with self._connection() as connection:
            row = connection.execute("SELECT creator_id, catalog_kind, status FROM designs WHERE id = ?", (design_id,)).fetchone()
        if not row or row["catalog_kind"] != "мастера" or row["status"] != "черновик":
            raise ValueError("Черновик мастера не найден")
        if row["creator_id"] != creator_id:
            raise PermissionError("Редактировать черновик может только его мастер")
        self.update_design(design_id, changes)

    def publish_all_drafts(self):
        with self._connection() as connection:
            cursor = connection.execute("UPDATE designs SET status = 'опубликован' WHERE status = 'черновик'")
            connection.commit()
            return cursor.rowcount

    @staticmethod
    def _selected_values(value, *, normalizer=None):
        """Return unique selected values; a scalar is kept for compatibility."""
        values = value if isinstance(value, (list, tuple, set)) else [value]
        result = []
        for selected in values:
            if not selected:
                continue
            selected = normalizer(selected) if normalizer else selected
            if selected and selected not in result:
                result.append(selected)
        return result

    @classmethod
    def _metadata_match(cls, item, filters):
        scalar_filters = (("shape", filters.get("shape"), normalize_shape), ("length", filters.get("length"), None), ("style", filters.get("style"), None))
        list_filters = (("colors", filters.get("color")), ("decor", filters.get("decor")), ("materials", filters.get("material")), ("technique", filters.get("technique")), ("design_types", filters.get("design_type")))
        return (
            all(not (values := cls._selected_values(value, normalizer=normalizer)) or item[field] in values for field, value, normalizer in scalar_filters)
            and all(not (values := cls._selected_values(value)) or any(selected in json.loads(item[field]) for selected in values) for field, value in list_filters)
        )

    def _filtered_designs(self, status, filters, catalog_kind=None):
        clauses = ["status = ?"]
        parameters = [status]
        if catalog_kind is not None:
            clauses.append("catalog_kind = ?")
            parameters.append(catalog_kind)
        scalar_filters = (("shape", filters.get("shape"), normalize_shape), ("length", filters.get("length"), None), ("style", filters.get("style"), None))
        for field, value, normalizer in scalar_filters:
            values = self._selected_values(value, normalizer=normalizer)
            if values:
                clauses.append(f"{field} IN ({','.join('?' for _ in values)})")
                parameters.extend(values)
        list_filters = (("colors", filters.get("color")), ("decor", filters.get("decor")), ("materials", filters.get("material")), ("technique", filters.get("technique")), ("design_types", filters.get("design_type")))
        for field, value in list_filters:
            values = self._selected_values(value)
            if values:
                clauses.append(f"EXISTS (SELECT 1 FROM json_each(designs.{field}) WHERE json_each.value IN ({','.join('?' for _ in values)}))")
                parameters.extend(values)
        query = "SELECT * FROM designs WHERE " + " AND ".join(clauses) + " ORDER BY created_at DESC, id DESC"
        with self._connection() as connection:
            return [dict(row) for row in connection.execute(query, parameters).fetchall()]

    def list_designs(self, shape=None, length=None, color=None, style=None, decor=None, material=None, technique=None, design_type=None, status="опубликован", catalog_kind="общий"):
        filters = {"shape": shape, "length": length, "color": color, "style": style, "decor": decor, "material": material, "technique": technique, "design_type": design_type}
        return self._filtered_designs(status, filters, catalog_kind)

    def list_designs_page(self, page=0, page_size=1, random_seed=None, **filters):
        """Return one zero-based page, optionally in a repeatable random order."""
        page = max(0, int(page))
        page_size = max(1, min(10, int(page_size)))
        items = self.list_designs(status=filters.pop("status", "опубликован"), catalog_kind=filters.pop("catalog_kind", "общий"), **filters)
        if random_seed is not None:
            random.Random(random_seed).shuffle(items)
        return items[page * page_size:(page + 1) * page_size], len(items)

    def filter_options(self):
        """Read available independent filter values from published metadata."""
        options = {key: set() for key in ("shape", "length", "style", "colors", "decor", "materials", "technique", "design_types")}
        with self._connection() as connection:
            rows = connection.execute("SELECT * FROM designs WHERE status = 'опубликован'").fetchall()
        for row in rows:
            for key in ("shape", "style"):
                if row[key] and row[key] != "неизвестно": options[key].add(row[key])
            if row["length"] in LENGTHS:
                options["length"].add(row["length"])
            for key in ("colors", "decor", "materials", "technique", "design_types"):
                options[key].update(value for value in json.loads(row[key]) if value and value != "неизвестно")
        result = {key: sorted(values) for key, values in options.items()}
        # Длина — фиксированный фильтр, а не список значений из текущих карточек.
        result["length"] = list(LENGTHS)
        return result

    def is_favorite(self, user_id, design_id):
        with self._connection() as connection:
            return connection.execute("SELECT 1 FROM favorites WHERE user_id = ? AND design_id = ?", (user_id, design_id)).fetchone() is not None

    def toggle_favorite(self, user_id, design_id):
        with self._connection() as connection:
            existing = connection.execute("SELECT 1 FROM favorites WHERE user_id = ? AND design_id = ?", (user_id, design_id)).fetchone()
            if existing:
                connection.execute("DELETE FROM favorites WHERE user_id = ? AND design_id = ?", (user_id, design_id)); connection.commit(); return False
            connection.execute("INSERT INTO favorites (user_id, design_id) VALUES (?, ?)", (user_id, design_id)); connection.commit(); return True

    def list_favorites(self, user_id):
        with self._connection() as connection:
            return [dict(row) for row in connection.execute("""SELECT d.* FROM designs d JOIN favorites f ON f.design_id = d.id
                WHERE f.user_id = ? AND d.status = 'опубликован' ORDER BY f.created_at DESC, d.id DESC""", (user_id,)).fetchall()]

    def close(self):
        return None


__all__ = ["Catalog", "LENGTHS", "normalize_length", "normalize_shape"]
