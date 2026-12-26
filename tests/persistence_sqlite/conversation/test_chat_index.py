"""The chat index answers like the base index at any point of its life, and never outlives a repair unnoticed."""

import pytest

from persistence.sqlite._holder import StoreHolder
from persistence.sqlite._schema import _drop_fts_triggers
from persistence.sqlite.conversation._store import chat_index
from persistence.sqlite.conversation._store.search import search_messages


@pytest.fixture
def holder(tmp_path):
    with StoreHolder(tmp_path / "state.db") as db:
        db._execute_write(lambda conn: conn.execute("INSERT INTO sessions(id, source, started_at) VALUES ('s', 'cli', 1)"))
        yield db


def add(holder, role, content, **columns):
    names = ["session_id", "role", "content", "timestamp", *columns]
    return holder._execute_write(lambda conn: conn.execute(
        f"INSERT INTO messages({', '.join(names)}) VALUES ({', '.join('?' * len(names))})",
        ("s", role, content, 1.0, *columns.values())).lastrowid)


def write(holder, sql, *params):
    holder._execute_write(lambda conn: conn.execute(sql, params))


def found(holder, query):
    return {row["id"] for row in search_messages(holder, query, limit=100, conversation_text=True)}


def covered(holder):
    return holder._read_retrying_ioerr(chat_index.covered_from)


def check(holder):
    """FTS5 compares the index with the text it should hold; raises on any difference."""
    write(holder, "INSERT INTO messages_fts_chat(messages_fts_chat, rank) VALUES ('integrity-check', 1)")


def forget(holder):
    """An existing store from a release without the index."""
    holder._execute_write(chat_index.discard_chat_index)
    holder._execute_write(lambda conn: conn.execute(f"DROP VIEW IF EXISTS {chat_index._SOURCE_VIEW}"))


def test_index_follows_every_write(holder):
    assert covered(holder) == 0  # a new store needs no walk
    said, tool = add(holder, "user", "blue heron"), add(holder, "tool", "heron output", tool_name="heron")
    called = add(holder, "assistant", "done", tool_calls='[{"function": {"name": "heron"}}]')
    assert found(holder, "heron") == {said}
    write(holder, "UPDATE messages SET content = 'grey owl' WHERE id = ?", said)
    write(holder, "UPDATE messages SET role = 'assistant' WHERE id = ?", tool)
    assert (found(holder, "heron"), found(holder, "owl")) == ({tool}, {said})
    write(holder, "UPDATE messages SET role = 'tool' WHERE id = ?", tool)
    write(holder, "DELETE FROM messages WHERE id = ?", said)
    assert (found(holder, "heron"), found(holder, "owl"), found(holder, "done")) == (set(), set(), {called})
    check(holder)


def test_a_half_walked_store_finds_the_same_messages(holder, monkeypatch):
    forget(holder)
    rows = [add(holder, role, f"heron {n}", tool_name="heron" if role == "tool" else None)
            for n, role in enumerate(["user", "tool", "assistant"] * 10)]
    wanted = {row for n, row in enumerate(rows) if n % 3 != 1}
    assert covered(holder) is None and found(holder, "heron") == wanted

    monkeypatch.setattr(chat_index, "_BACKFILL_CHUNK", 7)
    ticks = iter(range(10_000))
    monkeypatch.setattr(chat_index.time, "monotonic", lambda: next(ticks))
    seen = []
    while covered(holder) != 0:
        chat_index.backfill_chat_index(holder, budget_s=2)  # one chunk a tick
        seen.append(covered(holder))
        # Rows on both sides of the walk change while it runs.
        write(holder, "UPDATE messages SET content = content || ' seen' WHERE id IN (?, ?)", rows[0], rows[-1])
        assert found(holder, "heron") == wanted
    assert len(seen) > 2 and seen == sorted(seen, reverse=True)
    write(holder, "DELETE FROM messages WHERE id = ?", rows[0])
    assert found(holder, "heron") == wanted - {rows[0]}
    check(holder)


def test_a_detached_index_is_not_read_and_is_built_again(holder):
    first = add(holder, "user", "heron")
    holder._execute_write(lambda conn: _drop_fts_triggers(conn.cursor()))
    missed = add(holder, "user", "heron again")  # no trigger saw this row
    assert covered(holder) is None
    chat_index.backfill_chat_index(holder)
    assert covered(holder) == 0 and found(holder, "heron") == {first, missed}
    check(holder)


def test_lost_table_does_not_block_message_writes(tmp_path):
    """``.recover`` and older repairs delete ``messages_fts%`` objects without knowing this index."""
    with StoreHolder(tmp_path / "state.db") as db:
        db._execute_write(lambda conn: conn.execute("INSERT INTO sessions(id, source, started_at) VALUES ('s', 'cli', 1)"))
        add(db, "user", "heron")
        write(db, "DROP TABLE messages_fts_chat")
    with StoreHolder(tmp_path / "state.db") as db:
        row = add(db, "user", "heron again")
        assert row in found(db, "heron")
        chat_index.backfill_chat_index(db)
        assert covered(db) == 0 and len(found(db, "heron")) == 2
