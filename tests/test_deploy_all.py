from pathlib import Path
from subprocess import CalledProcessError
from unittest.mock import Mock

from tools.deploy_all import deploy_all


def test_deploy_all_builds_and_publishes_all_three_layers_in_order(tmp_path: Path):
    runner = Mock(side_effect=lambda *args, **kwargs: Mock(stdout="ok"))

    deploy_all(tmp_path, runner=runner)

    calls = [call.args[0] for call in runner.call_args_list]
    assert calls == [
        [str(tmp_path / ".venv311" / "Scripts" / "python.exe"), "web-catalog/build_catalog.py"],
        ["npx.cmd", "wrangler", "deploy", "--config", "wrangler.toml"],
        ["npx.cmd", "wrangler", "deploy", "--config", "wrangler-site.toml"],
        [
            "npx.cmd",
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
    assert [call.kwargs["cwd"] for call in runner.call_args_list] == [
        tmp_path,
        tmp_path / "cloudflare-worker",
        tmp_path / "web-catalog",
        tmp_path / "web-catalog",
    ]


def test_deploy_all_stops_after_failed_layer(tmp_path: Path):
    failure = CalledProcessError(1, ["wrangler"], output="out", stderr="err")
    runner = Mock(side_effect=[Mock(stdout="built"), failure])

    try:
        deploy_all(tmp_path, runner=runner)
    except RuntimeError as error:
        assert "cloudflare-worker" in str(error)
        assert "err" in str(error)
    else:
        raise AssertionError("deploy_all must report a failed layer")

    assert runner.call_count == 2