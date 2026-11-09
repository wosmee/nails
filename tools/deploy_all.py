"""Build and deploy all NailMood public layers in a fixed order.

Before any deployment step the script runs test gates (python unittest and
worker vitest). A failed gate aborts the whole deploy; pass ``--skip-tests``
on the command line only for emergency deploys.
"""
from __future__ import annotations

import argparse
import os
import subprocess
from collections.abc import Callable
from pathlib import Path
from subprocess import CalledProcessError

CommandRunner = Callable[..., subprocess.CompletedProcess[str]]

GATE_OUTPUT_TAIL_LINES = 40

# wrangler зовём из node_modules проекта, а не через `npx wrangler`: npx ставит
# СВЕЖУЮ версию из сети на каждый прогон (наблюдали 4.159.0 при 4.156.0 в
# node_modules), и поведение Pages-деплоя молча зависит от сети и дня.
WRANGLER_ENTRY = Path("cloudflare-worker") / "node_modules" / "wrangler" / "bin" / "wrangler.js"

# Pages-деплой конфигурируется `web-catalog/wrangler.toml` (name +
# pages_build_output_dir) и `web-catalog/functions/` — catch-all прокси к API
# через service binding. Если wrangler запустить из другого каталога или
# передать каталог позиционным аргументом, статика уедет, а functions — нет:
# витрина теряет /catalog, /me, /img и падает молча (браузер видит 404).
PAGES_DIR = "web-catalog"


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


def _tail(text: str, limit: int = GATE_OUTPUT_TAIL_LINES) -> str:
    lines = [line for line in text.splitlines() if line.strip()]
    if len(lines) > limit:
        lines = lines[-limit:]
    return "\n".join(lines)


# Post-deploy live-проверки (§5 «Проверка результата»): каждый слой обязан
# ответить после деплоя. Адреса слоёв не хардкодим — читаем из env
# (NAILMOOD_API_URL / NAILMOOD_SITE_URL / NAILMOOD_ADMIN_URL, см. .env.example);
# слой без своей переменной пропускается с записью в outputs. pages.dev из
# среды мёртв (DPI) — витрину проверяем на workers-близнеце (NAILMOOD_SITE_URL).
POSTCHECKS = (
    ("API-воркер", "NAILMOOD_API_URL", "/catalog?kind=masters", 200),
    ("витрина-близнец", "NAILMOOD_SITE_URL", "/", 200),
    ("админка", "NAILMOOD_ADMIN_URL", "/", 200),
)


def _postcheck_deployed_layers(outputs: list[str]) -> None:
    import urllib.error
    import urllib.request

    failures = []
    checked = 0
    for layer, env_var, path, expected in POSTCHECKS:
        base = os.environ.get(env_var, "").rstrip("/")
        if not base:
            outputs.append(f"Post-check: слой {layer} пропущен (нет env {env_var})")
            continue
        url = f"{base}{path}"
        checked += 1
        request = urllib.request.Request(url, headers={"User-Agent": "nailmood-deploy-check/1.0"})
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                status = response.status
                response.read(1024)
        except urllib.error.HTTPError as error:
            status = error.code
        except OSError as error:
            failures.append(f"{layer}: {url} недоступен ({error})")
            continue
        if status != expected:
            failures.append(f"{layer}: {url} ответил {status}, ожидался {expected}")
    if failures:
        raise RuntimeError("Живая post-проверка деплоя не пройдена:\n" + "\n".join(failures))
    if not checked:
        outputs.append(
            "Post-check: ни один слой не проверен (нет NAILMOOD_*_URL в окружении) — "
            "деплой завершён без живой проверки"
        )
        return
    outputs.append(f"Post-check: {checked} слоя отвечают 200 OK")


def _run_gate(
    runner: CommandRunner,
    command: list[str],
    cwd: Path,
    gate: str,
) -> str:
    try:
        result = runner(command, cwd=cwd, capture_output=True, text=True, check=True)
    except CalledProcessError as error:
        output = "\n".join(part for part in (error.stdout or "", error.stderr or "") if part)
        tail = _tail(output)
        detail = f"\nХвост вывода:\n{tail}" if tail else ""
        raise RuntimeError(f"Гейт {gate} не пройден, деплой остановлен.{detail}") from error
    return result.stdout or ""


def deploy_all(
    root: Path,
    *,
    runner: CommandRunner = subprocess.run,
    skip_tests: bool = False,
) -> list[str]:
    """Run test gates, build the catalog and deploy API, Worker Assets, then Pages production."""
    root = Path(root)
    wrangler = ["node", str(root / WRANGLER_ENTRY)]
    python = root / ".venv311" / "Scripts" / "python.exe"
    web_catalog = root / PAGES_DIR
    outputs = []
    if not skip_tests:
        # С фазы 7 (06.11.2026) python-гейт убран: боты переехали на CF (webhook-воркер),
        # app/ и unittest-набор удаляются вместе с Python-контуром. Живой гейт проекта —
        # vitest + tsc воркера; витрина/админка покрыты vitest и проверками deploy_all.
        outputs.append(
            _run_gate(
                runner,
                ["node", "node_modules/vitest/vitest.mjs", "run"],
                root / "cloudflare-worker",
                "worker-тесты (vitest run)",
            )
        )
        # F2-031: tsc-гейт — SQL и типы не видит vitest; strict-чек JS через JSDoc-типы.
        outputs.append(
            _run_gate(
                runner,
                ["node", "node_modules/typescript/bin/tsc", "--noEmit"],
                root / "cloudflare-worker",
                "worker-типы (tsc --noEmit)",
            )
        )
    outputs.append(_run(runner, [str(python), "web-catalog/build_catalog.py"], root, "сборка каталога"))
    outputs.append(
        _run(
            runner,
            [*wrangler, "deploy", "--config", "wrangler.toml"],
            root / "cloudflare-worker",
            "cloudflare-worker",
        )
    )
    outputs.append(
        _run(
            runner,
            [*wrangler, "deploy", "--config", "wrangler-site.toml"],
            web_catalog,
            "Workers Assets",
        )
    )
    # Pages: без позиционного каталога и без --project-name — оба берутся из
    # web-catalog/wrangler.toml (`pages_build_output_dir`, `name`). functions/
    # подхватывается только при запуске из каталога проекта, поэтому cwd
    # обязателен: иначе статика уедет без API-прокси.
    outputs.append(
        _run(
            runner,
            [*wrangler, "pages", "deploy", "--branch", "main"],
            web_catalog,
            "Pages nailmood/main",
        )
    )
    # Живая проверка задеплоенного (§6: деплой без проверки — «ничего не
    # поменялось»). urlopen напрямую: в песочнице только stdlib, но HTTP до
    # workers.dev жив (в отличие от pages.dev — поэтому проверяем близнеца).
    _postcheck_deployed_layers(outputs)
    return outputs


def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--skip-tests",
        action="store_true",
        help="аварийный обход тестовых гейтов (только при горящем проде)",
    )
    args = parser.parse_args(argv)
    if args.skip_tests and os.environ.get("NAILMOOD_ALLOW_SKIP_TESTS") != "1":
        parser.error(
            "--skip-tests требует явного согласия: NAILMOOD_ALLOW_SKIP_TESTS=1 в окружении"
        )
    return args


if __name__ == "__main__":
    args = _parse_args()
    for output in deploy_all(Path(__file__).resolve().parents[1], skip_tests=args.skip_tests):
        if output.strip():
            print(output, end="" if output.endswith("\n") else "\n")
