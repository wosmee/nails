"""Unittest-гейт для tools/deploy_all.py: порядок слоёв, тестовые гейты, обход."""
from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from subprocess import CalledProcessError
from unittest.mock import Mock

from tools.deploy_all import deploy_all


class DeployAllOrderTests(unittest.TestCase):
    def test_gates_run_before_build_and_all_layers_deploy_in_order(self):
        with tempfile.TemporaryDirectory() as directory:
            tmp_path = Path(directory)
            runner = Mock(side_effect=lambda *args, **kwargs: Mock(stdout="ok"))

            deploy_all(tmp_path, runner=runner)

            calls = [call.args[0] for call in runner.call_args_list]
            python = str(tmp_path / ".venv311" / "Scripts" / "python.exe")
            expected = [
                [python, "-m", "unittest", "discover", "-s", "tests"],
                ["node", "node_modules/vitest/vitest.mjs", "run"],
                ["node", "node_modules/typescript/bin/tsc", "--noEmit"],
                [python, "web-catalog/build_catalog.py"],
                ["npx", "wrangler", "deploy", "--config", "wrangler.toml"],
                ["npx", "wrangler", "deploy", "--config", "wrangler-site.toml"],
                [
                    "npx",
                    "wrangler",
                    "pages",
                    "deploy",
                    "dist",
                    "--project-name",
                    "nailmood",
                    "--branch",
                    "main",
                ],
            ]
            if os.name == "nt":
                expected[4][0] = "npx.cmd"
                expected[5][0] = "npx.cmd"
                expected[6][0] = "npx.cmd"
            self.assertEqual(calls, expected)
            self.assertEqual(
                [call.kwargs["cwd"] for call in runner.call_args_list],
                [
                    tmp_path,
                    tmp_path / "cloudflare-worker",
                    tmp_path / "cloudflare-worker",
                    tmp_path,
                    tmp_path / "cloudflare-worker",
                    tmp_path / "web-catalog",
                    tmp_path / "web-catalog",
                ],
            )

    def test_skip_tests_bypasses_both_gates_but_keeps_deploy_order(self):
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
            runner = Mock(side_effect=[Mock(stdout="ok"), Mock(stdout="ok"), Mock(stdout="typed"), Mock(stdout="built"), failure])

            with self.assertRaises(RuntimeError) as raised:
                deploy_all(tmp_path, runner=runner)

            self.assertIn("cloudflare-worker", str(raised.exception))
            self.assertIn("err", str(raised.exception))
            self.assertEqual(runner.call_count, 5)


class GateFailureTests(unittest.TestCase):
    def test_failed_python_gate_aborts_deploy_with_tail_of_output(self):
        with tempfile.TemporaryDirectory() as directory:
            tmp_path = Path(directory)
            long_output = "\n".join(f"строка {index}" for index in range(120))
            failure = CalledProcessError(
                1,
                ["python", "-m", "unittest"],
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

    def test_failed_worker_gate_aborts_before_any_deploy(self):
        with tempfile.TemporaryDirectory() as directory:
            tmp_path = Path(directory)
            failure = CalledProcessError(1, ["node", "vitest"], output="", stderr="1 failed")
            runner = Mock(side_effect=[Mock(stdout="ok"), failure])

            with self.assertRaises(RuntimeError) as raised:
                deploy_all(tmp_path, runner=runner)

            self.assertIn("Гейт", str(raised.exception))
            self.assertIn("worker-тесты", str(raised.exception))
            self.assertEqual(runner.call_count, 2)


if __name__ == "__main__":
    unittest.main()
