"""Compare live vision output with stored metadata without changing SQLite."""
from __future__ import annotations

import json
import sqlite3
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app.importer import IrrelevantImageError, VisionAnalyzer

DATABASE = ROOT / "data" / "nails.db"
REPORT = ROOT / "data" / "analysis_evaluation.json"
SAMPLE_IDS = (1, 4, 6, 8, 10, 17, 27, 45, 71, 95, 119)
FIELDS = ("title", "description", "shape", "length", "colors", "style", "decor", "technique", "design_types")

connection = sqlite3.connect(DATABASE)
connection.row_factory = sqlite3.Row
try:
    placeholders = ",".join("?" for _ in SAMPLE_IDS)
    source = {row["id"]: dict(row) for row in connection.execute(f"SELECT * FROM designs WHERE id IN ({placeholders})", SAMPLE_IDS)}
finally:
    connection.close()

analyzer = VisionAnalyzer()
report = []
for design_id in SAMPLE_IDS:
    stored = source[design_id]
    image = ROOT / stored["image_path"]
    if not image.is_file():
        report.append({"id": design_id, "image_path": stored["image_path"], "error": "missing local image"})
        continue
    parts = Path(stored["image_path"]).parts
    shape_hint, length_hint = (parts[1], parts[2]) if len(parts) >= 4 else ("неизвестно", "неизвестно")
    try:
        proposed = analyzer.analyze(image, shape_hint, length_hint)
    except IrrelevantImageError as error:
        report.append({"id": design_id, "image_path": stored["image_path"], "error": str(error)})
        continue
    previous = {field: json.loads(stored[field]) if field in {"colors", "decor", "technique", "design_types"} else stored[field] for field in FIELDS}
    candidate = {field: proposed[field] for field in FIELDS}
    changed = [field for field in FIELDS if previous[field] != candidate[field]]
    report.append({"id": design_id, "image_path": stored["image_path"], "changed_fields": changed, "stored": previous, "proposed": candidate})

REPORT.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
print(f"report: {REPORT}")
print(f"sampled: {len(report)}")
print(f"with_changes: {sum(bool(item.get('changed_fields')) for item in report)}")
print(f"errors: {sum('error' in item for item in report)}")
for item in report:
    print(f"{item['id']}: {', '.join(item.get('changed_fields', [])) or item.get('error', 'unchanged')}")
