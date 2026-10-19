"""Cloud-safety regression tests for the four-bot supervisor."""
from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import signal
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


SUPERVISOR_PATH = Path(__file__).resolve().parents[1] / "tools" / "start_four_bots.py"
spec = importlib.util.spec_from_file_location("start_four_bots", SUPERVISOR_PATH)
supervisor = importlib.util.module_from_spec(spec)
assert spec and spec.loader
spec.loader.exec_module(supervisor)

REQUIRED_ENV = {
    "TELEGRAM_BOT_TOKEN": "main-token",
    "MASTER_REVIEW_BOT_TOKEN": "master-token",
    "SUPPORT_REVIEW_BOT_TOKEN": "support-token",
    "RECEIPT_BOT_TOKEN": "receipt-token",
}


class ConfigurationTests(unittest.TestCase):
    def test_missing_required_variables_are_named_without_values(self):
        secret = "123456:very-secret-bot-token"
        env = {**REQUIRED_ENV, "TELEGRAM_BOT_TOKEN": secret}
        env.pop("RECEIPT_BOT_TOKEN")

        with self.assertRaisesRegex(SystemExit, "RECEIPT_BOT_TOKEN") as raised:
            supervisor.require_configuration(env)

        self.assertNotIn(secret, str(raised.exception))

    def test_configuration_accepts_render_environment_without_dotenv_file(self):
        with tempfile.TemporaryDirectory() as directory:
            with patch.object(supervisor, "ROOT", Path(directory)):
                supervisor.require_configuration(REQUIRED_ENV)

    def test_configuration_loads_local_dotenv_before_validating(self):
        with tempfile.TemporaryDirectory() as directory:
            dotenv_path = Path(directory) / ".env"
            dotenv_path.write_text("\n".join(f"{key}={value}" for key, value in REQUIRED_ENV.items()), encoding="utf-8")
            environment = {key: value for key, value in supervisor.os.environ.items() if key not in REQUIRED_ENV}
            with patch.object(supervisor, "ROOT", Path(directory)), patch.dict(supervisor.os.environ, environment, clear=True):
                supervisor.require_configuration()


class LogTests(unittest.TestCase):
    def test_structured_error_redacts_token_like_values(self):
        secret = "123456:very-secret-bot-token"
        out = io.StringIO()

        with contextlib.redirect_stdout(out):
            supervisor.log_event("child_exited", level="error", detail=f"request failed {secret}")

        event = json.loads(out.getvalue())
        self.assertEqual(event["event"], "child_exited")
        self.assertEqual(event["level"], "error")
        self.assertNotIn(secret, out.getvalue())
        self.assertIn("[REDACTED]", event["detail"])


class ChildOutputRedactionTests(unittest.TestCase):
    def test_child_output_lines_are_redacted_before_logging(self):
        secret = "123456:very-secret-bot-token"
        out = io.StringIO()

        with contextlib.redirect_stdout(out):
            supervisor.relay_child_output(
                "app.one",
                [f"Traceback: token {secret} rejected\n", "plain line\n", "\n"],
            )

        raw = out.getvalue()
        self.assertNotIn(secret, raw)
        events = [json.loads(line) for line in raw.splitlines()]
        self.assertEqual(len(events), 2)
        self.assertEqual(events[0]["event"], "child_output")
        self.assertEqual(events[0]["module"], "app.one")
        self.assertIn("[REDACTED]", events[0]["line"])
        self.assertEqual(events[1]["line"], "plain line")

    def test_start_bot_captures_child_pipes_for_redaction(self):
        captured: dict = {}

        def fake_popen(*args, **kwargs):
            captured.update(kwargs)
            return FakeProcess(*args, **kwargs)

        with patch.object(supervisor.subprocess, "Popen", side_effect=fake_popen), contextlib.redirect_stdout(io.StringIO()):
            supervisor.start_bot("app.one")

        self.assertIs(captured["stdout"], subprocess.PIPE)
        self.assertIs(captured["stderr"], subprocess.STDOUT)
        self.assertEqual(captured["encoding"], "utf-8")
        self.assertEqual(captured["errors"], "replace")


class FakeProcess:
    next_pid = 100

    def __init__(self, *_args, **_kwargs):
        self.pid = FakeProcess.next_pid
        FakeProcess.next_pid += 1
        self.returncode = None
        self.terminated = False

    def poll(self):
        return self.returncode

    def terminate(self):
        self.terminated = True
        self.returncode = -signal.SIGTERM

    def wait(self, timeout=None):
        return self.returncode

    def kill(self):
        self.returncode = -signal.SIGKILL


class SignalShutdownTests(unittest.TestCase):
    def test_sigterm_stops_every_child_and_returns_zero(self):
        created: list[FakeProcess] = []

        def fake_popen(*args, **kwargs):
            process = FakeProcess(*args, **kwargs)
            created.append(process)
            return process

        handlers = {}

        def fake_signal(signum, handler):
            handlers[signum] = handler

        class EventThatReceivesSigterm:
            def __init__(self):
                self.stopped = False
                self.wait_calls = 0

            def set(self):
                self.stopped = True

            def wait(self, _seconds=None):
                self.wait_calls += 1
                if self.wait_calls == 1:
                    handlers[signal.SIGTERM](signal.SIGTERM, None)
                return self.stopped

        with patch.object(supervisor, "require_configuration"), patch.object(
            supervisor.subprocess, "Popen", side_effect=fake_popen
        ), patch.object(supervisor.signal, "signal", side_effect=fake_signal), patch.object(
            supervisor.threading, "Event", EventThatReceivesSigterm
        ), patch.object(supervisor, "BOT_MODULES", ("app.one", "app.two")):
            self.assertEqual(supervisor.main(), 0)

        self.assertEqual(len(created), 2)
        self.assertTrue(all(process.terminated for process in created))


class RestartLimitTests(unittest.TestCase):
    def _run_main(self, *, clock_step: float, max_wait_calls: int, crashing: tuple[str, ...] = ("app.one",)):
        created: list[tuple[str, FakeProcess]] = []

        class CrashingProcess(FakeProcess):
            def __init__(self, *args, **kwargs):
                super().__init__(*args, **kwargs)
                self.returncode = 1

        def fake_popen(command, *args, **kwargs):
            module = command[2]
            process = CrashingProcess(command, *args, **kwargs) if module in crashing else FakeProcess(command, *args, **kwargs)
            created.append((module, process))
            return process

        clock = {"t": 1000.0}

        def fake_now():
            clock["t"] += clock_step
            return clock["t"]

        handlers = {}

        def fake_signal(signum, handler):
            handlers[signum] = handler

        class StoppingEvent:
            def __init__(self):
                self.stopped = False
                self.wait_calls = 0

            def set(self):
                self.stopped = True

            def wait(self, _seconds=None):
                self.wait_calls += 1
                if self.wait_calls >= max_wait_calls:
                    handlers[signal.SIGTERM](signal.SIGTERM, None)
                return self.stopped

        out = io.StringIO()
        with patch.object(supervisor, "require_configuration"), patch.object(
            supervisor, "_now", fake_now
        ), patch.object(supervisor.subprocess, "Popen", side_effect=fake_popen), patch.object(
            supervisor.signal, "signal", side_effect=fake_signal
        ), patch.object(supervisor.threading, "Event", StoppingEvent), patch.object(
            supervisor, "BOT_MODULES", ("app.one", "app.two")
        ), contextlib.redirect_stdout(out):
            exit_code = supervisor.main()

        events = [json.loads(line) for line in out.getvalue().splitlines() if line.strip()]
        return exit_code, created, events

    def test_fast_repeated_crashes_stop_restarting_that_bot_only(self):
        exit_code, created, events = self._run_main(clock_step=1.0, max_wait_calls=40)

        self.assertEqual(exit_code, 0)
        limits = [event for event in events if event["event"] == "child_restart_limit"]
        self.assertEqual(len(limits), 1)
        self.assertEqual(limits[0]["module"], "app.one")
        self.assertEqual(limits[0]["level"], "error")
        self.assertEqual(int(limits[0]["restarts"]), supervisor.RESTART_LIMIT)

        one_spawns = [process for module, process in created if module == "app.one"]
        self.assertEqual(len(one_spawns), supervisor.RESTART_LIMIT)

        two_spawns = [process for module, process in created if module == "app.two"]
        self.assertEqual(len(two_spawns), 1)
        self.assertTrue(two_spawns[0].terminated)

    def test_crashes_outside_window_reset_counter_and_restarts_continue(self):
        exit_code, created, events = self._run_main(clock_step=400.0, max_wait_calls=30)

        self.assertEqual(exit_code, 0)
        self.assertFalse(any(event["event"] == "child_restart_limit" for event in events))
        one_spawns = [process for module, process in created if module == "app.one"]
        self.assertGreater(len(one_spawns), supervisor.RESTART_LIMIT)


if __name__ == "__main__":
    unittest.main()
