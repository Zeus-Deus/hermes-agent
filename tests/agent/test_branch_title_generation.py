"""A branch is titled from its first follow-up while storing only the title provenances the store already defines."""

import copy
import sqlite3
import threading
from contextvars import ContextVar
from pathlib import Path
from types import SimpleNamespace

import pytest

from agent import title_generator
from persistence.conversation.sessions import TitleSource
from persistence.sqlite._schema import _title_rank
from persistence.sqlite.admin import _lost_and_found
from persistence_assembly import open_persistence, profile_scope
from tests.fixtures.storage_seed import seed_session, seed_usage

# The closed set of ``sessions.title_source`` values, with the rank ``_title_rank`` gives each: a value outside it
# ranks 0, reads back as no provenance and fails the recovery shape rule, so the retitle must never store one.
RELEASE_TITLE_RANKS = {"derived": 0, "llm": 1, "user": 2}
PARENT_TITLE = "Fix sidebar labels"
FOLLOWUP = "Hide them instead, but keep connected labels visible."
GENERATED = "Hide disconnected sidebar labels"


def _assert_release_reads(home, db, expected: dict) -> None:
    """The cells on disk are exactly ``expected``, and the store's typed reads, ranking and recovery shape rule
    (none of which the branch retitle changes) take each one as the provenance it names."""
    with sqlite3.connect(Path(home).resolve() / "state.db") as conn:
        stored = dict(conn.execute("SELECT id, title_source FROM sessions").fetchall())
    assert stored == expected
    for session_id, value in stored.items():
        assert value in RELEASE_TITLE_RANKS
        assert _title_rank(value) == RELEASE_TITLE_RANKS[value]
        assert value in _lost_and_found._TITLE_SOURCES
        assert _lost_and_found._text_shape_holds("sessions", "title_source", value)
        assert db.sessions.get_title_source(session_id) is TitleSource(value)
        assert db.sessions.get(session_id).title_source is TitleSource(value)


def _seed_branch(home):
    """Parent and branch child as the branch writers leave them: marker, parent link, inherited derived title."""
    db = open_persistence(profile_scope(home=home))
    seed_session(db, "parent", "desktop", title=PARENT_TITLE)
    seed_session(db, "child", "desktop", parent_session_id="parent", model_config={"_branched_from": "parent"})
    inherited = db.sessions.next_title_in_lineage(PARENT_TITLE)
    assert db.sessions.set_auto_title("child", inherited, source=TitleSource.DERIVED)
    return db, inherited


def _branch_history() -> list[dict]:
    """Four real user turns: past the placeholder window, where a derived title is otherwise kept for good."""
    return [
        {"role": "system", "content": "DO NOT SEND SYSTEM PROMPTS"},
        {"role": "user", "content": "OLD CONTEXT " * 300},
        {"role": "assistant", "content": "Earlier explanation"},
        {"role": "user", "content": "Which sidebar entries have labels?"},
        {"role": "assistant", "content": "Every connected and disconnected entry."},
        {"role": "tool", "content": "DO NOT SEND TOOL OUTPUT"},
        {"role": "user", "content": "Fix the disconnected sidebar labels"},
        {"role": "assistant", "content": "We can hide disconnected labels or explain their state."},
        {"role": "user", "content": [{"type": "text", "text": FOLLOWUP}]},
    ]


def _title_response():
    return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content='{"title": "%s"}' % GENERATED))])


@pytest.mark.parametrize("outcome", ["generated", "manual_before", "manual_during", "failed", "disabled"])
def test_branch_title_first_followup_is_contextual_and_stable(tmp_path, monkeypatch, outcome):
    monkeypatch.setattr(title_generator, "_branch_retitle_claims", set(), raising=False)
    db, inherited = _seed_branch(tmp_path)
    # Waiting for the first follow-up is read from the row, so it survives a restart.
    db.close()
    db = open_persistence(profile_scope(home=tmp_path))
    _assert_release_reads(tmp_path, db, {"parent": "user", "child": "derived"})
    history = _branch_history()
    original = copy.deepcopy(history)
    requests, events, workers = [], [], []
    started, release = threading.Event(), threading.Event()
    owner = ContextVar("title_profile", default="wrong profile")
    owner.set("branch profile")
    worker_owners = []
    real_thread = threading.Thread

    def thread(**kwargs):
        worker = real_thread(**kwargs)
        if kwargs.get("name") == "auto-title":  # the patch is process-wide; the store starts threads too
            workers.append(worker)
        return worker

    def call_llm(**kwargs):
        requests.append(kwargs)
        worker_owners.append(owner.get())
        started.set()
        assert release.wait(10), "test did not release the title request"
        if outcome == "failed":
            raise RuntimeError("fixture provider unavailable")
        return _title_response()

    monkeypatch.setattr(title_generator.threading, "Thread", thread)
    monkeypatch.setattr(title_generator, "call_llm", call_llm)
    monkeypatch.setattr(title_generator, "_title_config", lambda: {"enabled": outcome != "disabled"})
    if outcome == "manual_before":
        db.sessions.set_title("child", "My chosen branch name")
    try:
        title_generator.maybe_auto_title(db, "child", FOLLOWUP, history,
                                         title_callback=lambda *event: events.append(event), persistence=db)
        if outcome in {"manual_before", "disabled"}:
            assert not workers
            assert db.sessions.get_title("child") == (
                "My chosen branch name" if outcome == "manual_before" else inherited)
            _assert_release_reads(tmp_path, db, {
                "parent": "user", "child": "user" if outcome == "manual_before" else "derived"})
            return
        assert started.wait(10), "branch did not start title generation"
        # The inherited title stays visible, stored as before, while the model is asked.
        assert db.sessions.get_title("child") == inherited
        _assert_release_reads(tmp_path, db, {"parent": "user", "child": "derived"})
        # A second submit while generation is blocked must not race a new title request.
        later = history + [{"role": "assistant", "content": "Okay"},
                           {"role": "user", "content": "Now test keyboard navigation"}]
        title_generator.maybe_auto_title(db, "child", "Now test keyboard navigation", later, persistence=db)
        assert len(workers) == 1
        if outcome == "manual_during":
            db.sessions.set_title("child", "My chosen branch name")
        release.set()
        workers[0].join(10)
        assert not workers[0].is_alive()
        expected = {"generated": GENERATED, "manual_during": "My chosen branch name", "failed": inherited}[outcome]
        assert db.sessions.get_title("child") == expected
        assert db.sessions.get_title("parent") == PARENT_TITLE
        assert history == original
        prompt = requests[0]["messages"]
        assert FOLLOWUP in prompt[-1]["content"]
        assert PARENT_TITLE in prompt[-1]["content"]
        assert "We can hide disconnected labels" in prompt[-1]["content"]
        assert "DO NOT SEND" not in str(prompt)
        assert len(prompt[-1]["content"]) <= 2 * title_generator.MAX_TITLE_INPUT_CHARS
        assert events == ([(expected, "llm")] if outcome == "generated" else [])
        assert worker_owners == ["branch profile"]
        _assert_release_reads(tmp_path, db, {"parent": "user", "child": {
            "generated": "llm", "manual_during": "user", "failed": "derived"}[outcome]})
        # The turn's model call is counted on the row; from then on the branch is an ordinary session, also
        # for a process that never saw the first follow-up.
        seed_usage(db, "child", api_call_count=1, input_tokens=12, output_tokens=3, model="test-model")
        monkeypatch.setattr(title_generator, "_branch_retitle_claims", set())
        assert title_generator._pending_branch_title(db, "child", persistence=db) is None
        title_generator.maybe_auto_title(db, "child", "Now test keyboard navigation", later, persistence=db)
        assert len(workers) == 1
        # Resume/compaction can reduce model history; that must not ask for a branch title again.
        title_generator.maybe_auto_title(db, "child", "Now test keyboard navigation", later[-1:], persistence=db)
        for worker in workers:
            worker.join(10)
        assert all("Branch background" not in request["messages"][-1]["content"] for request in requests[1:])
        if outcome != "failed":
            assert len(requests) == 1
        assert db.sessions.get_title("child") == expected
        if outcome == "failed":
            # A failed attempt leaves the placeholder the store's own upgrade path still replaces.
            assert db.sessions.set_auto_title("child", "Later model title", source=TitleSource.LLM)
            assert not db.sessions.set_auto_title("child", "Late instant title", source=TitleSource.DERIVED)
            _assert_release_reads(tmp_path, db, {"parent": "user", "child": "llm"})
    finally:
        release.set()
        for worker in workers:
            worker.join(10)
        db.close()


def test_only_a_fresh_branch_row_waits_for_its_first_followup(tmp_path):
    db, inherited = _seed_branch(tmp_path)
    try:
        assert title_generator._pending_branch_title(db, "child", persistence=db) == inherited
        # The parent, an ordinary session with a placeholder title, and a compression continuation that
        # carries the branch marker under its own parent are not waiting branches.
        seed_session(db, "plain", "desktop")
        db.sessions.set_auto_title("plain", "Instant placeholder", source=TitleSource.DERIVED)
        seed_session(db, "continuation", "desktop", parent_session_id="child",
                     model_config={"_branched_from": "parent"})
        db.sessions.set_auto_title("continuation", "Carried placeholder", source=TitleSource.DERIVED)
        for session_id in ("parent", "plain", "continuation", "missing"):
            assert title_generator._pending_branch_title(db, session_id, persistence=db) is None
        # Any title above the placeholder ends the wait: the model's, or the user's.
        assert db.sessions.set_auto_title("child", "Model title", source=TitleSource.LLM)
        assert title_generator._pending_branch_title(db, "child", persistence=db) is None
        _assert_release_reads(tmp_path, db, {
            "parent": "user", "child": "llm", "plain": "derived", "continuation": "derived"})
    finally:
        db.close()


class _RowDictStore:
    """The row-dict surface a store without a writer handle gives the titler (``get_session`` is the stored row,
    automatic titles limited to ``derived`` and ``llm``)."""

    def __init__(self, db):
        self._db = db

    def get_session(self, session_id):
        record = self._db.sessions.get(session_id)
        return None if record is None else record.as_session_row()

    def get_session_title(self, session_id):
        return self._db.sessions.get_title(session_id)

    def get_session_title_source(self, session_id):
        source = self._db.sessions.get_title_source(session_id)
        return None if source is None else source.value

    def set_auto_title(self, session_id, title, *, source):
        if source not in ("derived", "llm"):
            raise ValueError(f"invalid automatic title source: {source!r}")
        return self._db.sessions.set_auto_title(session_id, title, source=TitleSource(source))

    def get_next_title_in_lineage(self, base_title):
        return self._db.sessions.next_title_in_lineage(base_title)

    def get_conversation_root(self, session_id):
        return session_id


def test_branch_title_through_a_row_dict_store(tmp_path, monkeypatch):
    monkeypatch.setattr(title_generator, "_branch_retitle_claims", set(), raising=False)
    db, inherited = _seed_branch(tmp_path)
    requests = []

    def call_llm(**kwargs):
        requests.append(kwargs)
        return _title_response()

    monkeypatch.setattr(title_generator, "call_llm", call_llm)
    monkeypatch.setattr(title_generator, "_title_config", lambda: {"enabled": True})
    try:
        store = _RowDictStore(db)
        assert title_generator._pending_branch_title(store, "child") == inherited
        worker = title_generator.maybe_auto_title(store, "child", FOLLOWUP, _branch_history())
        assert worker is not None
        worker.join(10)
        assert not worker.is_alive()
        assert len(requests) == 1
        assert f"Previous title: {inherited}" in requests[0]["messages"][-1]["content"]
        assert db.sessions.get_title("child") == GENERATED
        _assert_release_reads(tmp_path, db, {"parent": "user", "child": "llm"})
    finally:
        db.close()
