"""Shared database helpers."""

import sqlite3
from contextlib import contextmanager
from pathlib import Path


@contextmanager
def sqlite_connection(database_path: Path | str):
    """Open a row-producing SQLite connection and always close it."""
    connection = sqlite3.connect(str(database_path))
    connection.row_factory = sqlite3.Row
    try:
        connection.execute("PRAGMA busy_timeout = 30000")
        yield connection
    finally:
        connection.close()
