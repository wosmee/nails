"""Import local nail photographs into the published catalog.

Run from the repository root:
    python -m app.import_photos
"""

from pathlib import Path

from app.catalog import Catalog
from app.importer import VisionAnalyzer, import_photos

ROOT = Path(__file__).resolve().parents[1]


def main() -> None:
    result = import_photos(Catalog(ROOT / "data" / "nails.db"), ROOT / "photos", analyzer=VisionAnalyzer())
    print(f"Новых карточек: {result.imported}; AI-размечено: {result.analyzed}; пропущено без изменений: {result.skipped}; удалено дублей: {result.duplicates}")


if __name__ == "__main__":
    main()
