"""Unittest-гейт для tools/deploy_all.py: порядок слоёв, тестовые гейты, обход."""
from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from subprocess import CalledProcessError
from unittest.mock import Mock

from tools.deploy_all import PAGES_DIR, WRANGLER_ENTRY, deploy_all


def _wrangler(tmp_path: Path) -> list[str]:
    """Команда запуска wrangler: node + локальный entry из node_modules."""
    return ["node", str(tmp_path / WRANGLER_ENTRY)]


class DeployAllOrderTests(unittest.TestCase):
    def test_gates_run_before_build_and_all_layers_deploy_in_order(self):
        with tempfile.TemporaryDirectory() as directory:
            tmp_path = Path(directory)
            runner = Mock(side_effect=lambda *args, **kwargs: Mock(stdout="ok"))

            deploy_all(tmp_path, runner=runner)

            calls = [call.args[0] for call in runner.call_args_list]
            python = str(tmp_path / ".venv311" / "Scripts" / "python.exe")
            wrangler = _wrangler(tmp_path)
            expected = [
                ["node", "node_modules/vitest/vitest.mjs", "run"],
                ["node", "node_modules/typescript/bin/tsc", "--noEmit"],
                [python, "web-catalog/build_catalog.py"],
                [*wrangler, "deploy", "--config", "wrangler.toml"],
                [*wrangler, "deploy", "--config", "wrangler-site.toml"],
                [*wrangler, "pages", "deploy", "--branch", "main"],
            ]
            self.assertEqual(calls, expected)
            self.assertEqual(
                [call.kwargs["cwd"] for call in runner.call_args_list],
                [
                    tmp_path / "cloudflare-worker",
                    tmp_path / "cloudflare-worker",
                    tmp_path,
                    tmp_path / "cloudflare-worker",
                    tmp_path / PAGES_DIR,
                    tmp_path / PAGES_DIR,
                ],
            )

    def test_pages_deploy_reads_config_from_web_catalog(self):
        """Pages-слой обязан идти из web-catalog без позиционного каталога.

        Регрессия #70: старый вызов `pages deploy dist --project-name nailmood`
        из cloudflare-worker разворачивал статику БЕЗ `functions/` — прокси к
        API пропадал, витрина молча оставалась без /catalog, /me, /img.
        """
        with tempfile.TemporaryDirectory() as directory:
            tmp_path = Path(directory)
            runner = Mock(side_effect=lambda *args, **kwargs: Mock(stdout="ok"))

            deploy_all(tmp_path, runner=runner, skip_tests=True)

            pages_calls = [
                call for call in runner.call_args_list if "pages" in call.args[0]
            ]
            self.assertEqual(len(pages_calls), 1)
            pages_call = pages_calls[0]
            command = pages_call.args[0]
            self.assertEqual(command[-2:], ["--branch", "main"])
            self.assertNotIn("dist", command)
            self.assertNotIn("--project-name", command)
            self.assertEqual(pages_call.kwargs["cwd"], tmp_path / PAGES_DIR)

    def test_wrangler_runs_from_local_node_modules(self):
        """npx качает свежий wrangler из сети — версия деплоя не должна зависеть от дня."""
        with tempfile.TemporaryDirectory() as directory:
            tmp_path = Path(directory)
            runner = Mock(side_effect=lambda *args, **kwargs: Mock(stdout="ok"))

            deploy_all(tmp_path, runner=runner, skip_tests=True)

            for call in runner.call_args_list:
                command = call.args[0]
                if "wrangler" not in command:
                    continue
                self.assertEqual(command[0], "node")
                self.assertEqual(command[1], str(tmp_path / WRANGLER_ENTRY))
                self.assertNotIn("npx", command)
                self.assertNotIn("npx.cmd", command)

    def test_skip_tests_bypasses_gates_but_keeps_deploy_order(self):
        with tempfile.TemporaryDirectory() as directory:
            tmp_path = Path(directory)
            runner = Mock(side_effect=lambda *args, **kwargs: Mock(stdout="ok"))

            deploy_all(tmp_path, runner=runner, skip_tests=True)

            calls = [call.args[0] for call in runner.call_args_list]
            self.assertEqual(len(calls), 4)
            for command in calls:
                self.assertNotIn("unittest", command)
                self.assertNotIn("vitest.mjs", command)
            self.assertEqual(calls[0][-1], "web-catalog/build_catalog.py")

    def test_failed_deploy_layer_stops_remaining_layers(self):
        with tempfile.TemporaryDirectory() as directory:
            tmp_path = Path(directory)
            failure = CalledProcessError(1, ["wrangler"], output="out", stderr="err")
            runner = Mock(side_effect=[Mock(stdout="ok"), Mock(stdout="typed"), Mock(stdout="built"), failure])

            with self.assertRaises(RuntimeError) as raised:
                deploy_all(tmp_path, runner=runner)

            self.assertIn("cloudflare-worker", str(raised.exception))
            self.assertIn("err", str(raised.exception))
            self.assertEqual(runner.call_count, 4)


class GateFailureTests(unittest.TestCase):
    def test_failed_worker_gate_aborts_deploy_with_tail_of_output(self):
        with tempfile.TemporaryDirectory() as directory:
            tmp_path = Path(directory)
            long_output = "\n".join(f"строка {index}" for index in range(120))
            failure = CalledProcessError(
                1,
                ["node", "vitest"],
                output=long_output,
                stderr="FAILED (failures=2)",
            )
            runner = Mock(side_effect=[failure])

            with self.assertRaises(RuntimeError) as raised:
                deploy_all(tmp_path, runner=runner)

            message = str(raised.exception)
            self.assertIn("Гейт", message)
            self.assertIn("не пройден, деплой остановлен", message)
            self.assertIn("FAILED (failures=2)", message)
            self.assertIn("строка 119", message)
            self.assertNotIn("строка 0\n", message)
            self.assertEqual(runner.call_count, 1)

    def test_failed_types_gate_aborts_before_any_deploy(self):
        with tempfile.TemporaryDirectory() as directory:
            tmp_path = Path(directory)
            failure = CalledProcessError(1, ["node", "tsc"], output="", stderr="TS2322: bad type")
            runner = Mock(side_effect=[Mock(stdout="ok"), failure])

            with self.assertRaises(RuntimeError) as raised:
                deploy_all(tmp_path, runner=runner)

            self.assertIn("Гейт", str(raised.exception))
            self.assertIn("worker-типы", str(raised.exception))
            self.assertEqual(runner.call_count, 2)


if __name__ == "__main__":
    unittest.main()