"""Print a deterministic metadata-vocabulary report for the nails catalog."""
import json
import sqlite3
from collections import Counter
from pathlib import Path

DATABASE = Path(__file__).resolve().parents[1] / "data" / "nails.db"
FIELDS = ("shape", "length", "style", "colors", "decor", "technique", "design_types")
LIST_FIELDS = {"colors", "decor", "technique", "design_types"}

connection = sqlite3.connect(DATABASE)
connection.row_factory = sqlite3.Row
try:
    rows = connection.execute(f"SELECT {', '.join(FIELDS)} FROM designs ORDER BY id").fetchall()
finally:
    connection.close()

print(f"cards: {len(rows)}")
for field in FIELDS:
    values = (
        value
        for row in rows
        for value in (json.loads(row[field] or "[]") if field in LIST_FIELDS else [row[field]])
        if value
    )
    counts = Counter(values)
    print(f"\n{field} ({len(counts)} unique):")
    for value, count in counts.most_common():
        print(f"{count:3}  {value}")
