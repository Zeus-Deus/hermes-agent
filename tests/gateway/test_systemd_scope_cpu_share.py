"""Commands and background jobs yield the CPU to the gateway and the app; a chat's own turn does not."""

import shutil
from types import SimpleNamespace

import pytest

from gateway import systemd_scope

# What systemd gives every unit that sets nothing: the gateway service and the desktop app.
_DEFAULT_CPU_WEIGHT = 100


def _cpu_weight(argv: list[str]) -> int:
    options = argv[:argv.index("--")]
    values = [options[i + 1] for i, token in enumerate(options) if token == "--property"]
    return next((int(v.split("=", 1)[1]) for v in values if v.startswith("CPUWeight=")), _DEFAULT_CPU_WEIGHT)


@pytest.fixture
def supervised_gateway(monkeypatch):
    real_which = shutil.which
    monkeypatch.setattr(shutil, "which", lambda name, *a, **k: (
        "/usr/bin/systemd-run" if name == "systemd-run" else real_which(name, *a, **k)))
    monkeypatch.setenv("INVOCATION_ID", "x")
    monkeypatch.setattr(systemd_scope, "_is_supervised_gateway_process", lambda: True)
    monkeypatch.setattr(systemd_scope, "_systemd_run_user_scope_available", lambda: True)


@pytest.mark.platforms("linux")
def test_commands_and_jobs_yield_the_cpu(supervised_gateway):
    foreground = systemd_scope._build_systemd_scope_argv(["true"], unit_suffix="a", prefix="hermes-fg", memory_max=False)
    background = systemd_scope._build_systemd_scope_argv(["true"], unit_suffix="b")
    job = systemd_scope.restart_safe_gateway_child_argv(
        ["true"], unit_suffix="c", require_restart_safe_scope=True)
    assert job.mode == "scoped"
    for argv in (foreground, background, job.argv):
        assert 1 <= _cpu_weight(argv) < _DEFAULT_CPU_WEIGHT


@pytest.mark.platforms("linux")
def test_the_worker_running_a_chat_turn_keeps_its_share(supervised_gateway, monkeypatch):
    """Someone is waiting for that turn, so it must not queue behind the commands it competes with."""
    from gateway import session_detached_workers, session_managed_worker

    monkeypatch.setattr(session_detached_workers, "detach_enabled", lambda policy: True)
    monkeypatch.setattr(session_managed_worker, "_worker_env", lambda authority: {})
    argv, _env, detachable = session_managed_worker._worker_launch(
        SimpleNamespace(), {"admission_id": "0123456789abcdef"}, SimpleNamespace())
    assert detachable and "systemd-run" in argv[0]
    assert _cpu_weight(argv) >= _DEFAULT_CPU_WEIGHT
