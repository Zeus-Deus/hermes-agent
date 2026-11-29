"""``process.list`` rows of the gateway session authority stay inside the published contract."""
import sys
import threading
from types import SimpleNamespace

from gateway import session_ancillary


def _proc(**overrides):
    base = dict(id="p1", command="tail -f app.log", exited=False, exit_code=None, started_at=10.0,
                exited_at=0.0, completion_reason=None, output_buffer="line\n", watch_patterns=[])
    return SimpleNamespace(**(base | overrides))


def test_rows_carry_watch_patterns_only_when_set_and_only_declared_fields(monkeypatch):
    from tui_gateway.contracts.tools_commands import ProcessEntry
    procs = [_proc(id="watching", watch_patterns=["ERROR", "ready"]), _proc(id="plain")]
    registry = SimpleNamespace(_lock=threading.Lock())
    monkeypatch.setitem(sys.modules, "terminal_backends.process_registry", SimpleNamespace(process_registry=registry))
    monkeypatch.setattr(session_ancillary, "_ownership", lambda *_: (set(), set()))
    monkeypatch.setattr(session_ancillary, "_owned_locked", lambda *_: procs)

    watching, plain = session_ancillary.process_snapshot(None, None, None, [], set())

    assert watching["watch_patterns"] == ["ERROR", "ready"]
    assert "watch_patterns" not in plain  # an unset list is never sent, as in ``list_sessions`` rows
    for row in (watching, plain):
        assert set(row) <= set(ProcessEntry.model_fields), sorted(set(row) - set(ProcessEntry.model_fields))
        ProcessEntry.model_validate(row)
