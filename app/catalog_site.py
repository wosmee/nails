"""Rebuild and publish the static public NailMood catalog."""
from __future__ import annotations

import subprocess
import os
from collections.abc import Callable
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PYTHON = ROOT / ".venv311" / "Scripts" / "python.exe"
WEB_CATALOG = ROOT / "web-catalog"
CommandRunner = Callable[..., subprocess.CompletedProcess[str]]


def publish_catalog(root: Path = ROOT, *, runner: CommandRunner = subprocess.run) -> str:
    """Generate the catalog from SQLite and deploy the resulting Worker Assets."""
    root = Path(root)
    python = root / ".venv311" / "Scripts" / "python.exe"
    web_catalog = root / "web-catalog"
    runner(
        [str(python), "web-catalog/build_catalog.py"],
        cwd=root,
        capture_output=True,
        text=True,
        check=True,
    )
    deployed = runner(
        ["npx.cmd" if os.name == "nt" else "npx", "wrangler", "deploy", "--config", "wrangler-site.toml"],
        cwd=web_catalog,
        capture_output=True,
        text=True,
        check=True,
    )
    return deployed.stdout
