"""Build and deploy all NailMood public layers in a fixed order."""
from __future__ import annotations

import os
import subprocess
from collections.abc import Callable
from pathlib import Path
from subprocess import CalledProcessError

CommandRunner = Callable[..., subprocess.CompletedProcess[str]]


def _run(
    runner: CommandRunner,
    command: list[str],
    cwd: Path,
    layer: str,
) -> str:
    try:
        result = runner(command, cwd=cwd, capture_output=True, text=True, check=True)
    except CalledProcessError as error:
        detail = " ".join(part for part in (error.stdout or "", error.stderr or "") if part).strip()
        raise RuntimeError(f"Деплой слоя {layer} завершился ошибкой: {detail or error}") from error
    return result.stdout or ""


def deploy_all(root: Path, *, runner: CommandRunner = subprocess.run) -> list[str]:
    """Build the catalog and deploy API, Worker Assets, then Pages production."""
    root = Path(root)
    npm = "npx.cmd" if os.name == "nt" else "npx"
    python = root / ".venv311" / "Scripts" / "python.exe"
    web_catalog = root / "web-catalog"
    outputs = []
    outputs.append(_run(runner, [str(python), "web-catalog/build_catalog.py"], root, "сборка каталога"))
    outputs.append(
        _run(
            runner,
            [npm, "wrangler", "deploy", "--config", "wrangler.toml"],
            root / "cloudflare-worker",
            "cloudflare-worker",
        )
    )
    outputs.append(
        _run(
            runner,
            [npm, "wrangler", "deploy", "--config", "wrangler-site.toml"],
            web_catalog,
            "Workers Assets",
        )
    )
    outputs.append(
        _run(
            runner,
            [npm, "wrangler", "pages", "deploy", "dist", "--project-name", "nailmood", "--branch", "main"],
            web_catalog,
            "Pages nailmood/main",
        )
    )
    return outputs


if __name__ == "__main__":
    for output in deploy_all(Path(__file__).resolve().parents[1]):
        if output.strip():
            print(output, end="" if output.endswith("\n") else "\n")