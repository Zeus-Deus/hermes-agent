"""GET /api/sessions/search lists the chats where something was said before those where a tool printed it."""

import asyncio

import pytest

import hermes_cli.web_routers.sessions as _rt_sessions
import hermes_cli.web_server_sessions as _web_server_sessions
from persistence_assembly import open_persistence, profile_scope
from tests.fixtures.storage_seed import seed_messages, seed_session


@pytest.fixture
def home(tmp_path, monkeypatch):
    with open_persistence(profile_scope(home=tmp_path)) as db:
        for n in range(8):
            seed_session(db, f"printed_{n}", "cli", model="m")
            seed_messages(db, f"printed_{n}", {"role": "user", "content": "run it"},
                          {"role": "tool", "content": "heron heron heron", "tool_name": "terminal"})
        seed_session(db, "said", "cli", model="m")
        seed_messages(db, "said", {"role": "user", "content": "a long question about many things and also one heron " * 3})
        seed_session(db, "titled", "cli", model="m", title="Heron notes")
        seed_messages(db, "titled", {"role": "user", "content": "hello"})
        seed_session(db, "worker", "subagent", model="m")
        seed_messages(db, "worker", {"role": "assistant", "content": "heron"})
    monkeypatch.setattr(_web_server_sessions, "_session_db_path_for_profile", lambda profile: tmp_path / "state.db")
    return tmp_path


def search(**kw):
    return [row["session_id"] for row in asyncio.run(_rt_sessions.search_sessions(q="heron", **kw))["results"]]


def test_said_then_titled_then_printed(home):
    ids = search(limit=20)
    assert ids[:2] == ["said", "titled"]
    assert set(ids[2:]) == {f"printed_{n}" for n in range(8)}  # tool output is still findable
    assert search(limit=2) == ["said", "titled"]


def test_subagent_runs_follow_the_session_list(home):
    assert "worker" not in search(limit=20)
    assert search(limit=20, source="subagent") == ["worker"]
    (home / "config.yaml").write_text("sessions:\n  show_subagents: true\n")
    assert "worker" in search(limit=20)
