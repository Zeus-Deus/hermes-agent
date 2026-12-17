"""A session snapshot may report update availability but must never wait for it."""

from types import SimpleNamespace

from hermes_cli import banner
from tui_gateway import server


def test_session_info_reads_update_badge_without_waiting_on_the_probe(monkeypatch):
    waits = []
    pending = SimpleNamespace(wait=lambda timeout=None: waits.append(timeout))
    monkeypatch.setattr(banner, "_update_check_done", pending)
    monkeypatch.setattr(banner, "_update_result", None)

    assert server._session_info(None, {})["update_behind"] is None
    assert all(timeout == 0 for timeout in waits), waits

    monkeypatch.setattr(banner, "_update_result", 4)
    assert server._session_info(None, {})["update_behind"] == 4
