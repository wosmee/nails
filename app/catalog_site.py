"""Rebuild and publish the static public NailMood catalog."""
from __future__ import annotations

import subprocess
import os
from collections.abc import Callable
from pathlib import Path
from subprocess import CalledProcessError

ROOT = Path(__file__).resolve().parents[1]
PYTHON = ROOT / ".venv311" / "Scripts" / "python.exe"
WEB_CATALOG = ROOT / "web-catalog"
CommandRunner = Callable[..., subprocess.CompletedProcess[str]]


def publish_catalog(root: Path = ROOT, *, runner: CommandRunner = subprocess.run, deploy_attempts: int = 2) -> str:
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
    command = ["npx.cmd" if os.name == "nt" else "npx", "wrangler", "deploy", "--config", "wrangler-site.toml"]
    last_error: CalledProcessError | None = None
    for _ in range(max(1, deploy_attempts)):
        try:
            deployed = runner(
                command,
                cwd=web_catalog,
                capture_output=True,
                text=True,
                check=True,
            )
        except CalledProcessError as error:
            last_error = error
            continue
        return deployed.stdout
    detail = " ".join(part for part in (last_error.stdout or "", last_error.stderr or "") if part).strip()
    raise RuntimeError(f"Cloudflare Pages не обновился после {deploy_attempts} попыток: {last_error}; вывод: {detail}") from last_error
