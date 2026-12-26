"""``messages_fts_chat``: a word index over what was said, so finding a chat does not rank every tool result.

Most rows and nearly all text of a long-lived store are tool output. ``messages_fts`` covers all of it, so a common
word ranks hundreds of thousands of rows to list twenty chats. This index holds only the text of user and assistant
messages.

Three triggers keep it current for every writer, and :func:`backfill_chat_index` walks existing history newest first
in short write transactions on the housekeeping tick. ``state_meta[COVERED_KEY]`` is the first row id the index
covers: the triggers act only on rows at or above it, because an FTS5 'delete' for a row the index never held
corrupts it. A search uses the index once the walk reached 0 and until then asks ``messages_fts`` the same question
(:func:`conversation_target`), so an unfinished walk costs speed, never results.

The index is derived. Whatever detaches or repairs the search indexes calls :func:`invalidate_chat_index`, and the
next tick starts over. The marker's name has no ``fts_`` prefix: those keys report a pending ``messages_fts`` rebuild.
"""

from __future__ import annotations

import contextlib
import sqlite3
import time
from typing import Any, Optional

from persistence.sqlite._schema_ddl import _drop_orphan_fts_shadow_tables
from persistence.sqlite.conversation._store.messages_sql import logger

CHAT_FTS_TABLE = "messages_fts_chat"
COVERED_KEY = "chat_search_covered_from"
CHAT_ROLES = ("user", "assistant")
_SOURCE_VIEW = "messages_fts_chat_src"
_TRIGGERS = ("messages_fts_chat_insert", "messages_fts_chat_delete", "messages_fts_chat_update")
_BACKFILL_CHUNK = 2000
_BACKFILL_STEP_S = 5.0


def _indexed_sql(row: str) -> str:
    return f"{row}.role IN ('user', 'assistant') AND length({row}.content) > 0"


def _covered_sql(row: str) -> str:
    return f"{row}.id >= (SELECT CAST(value AS INTEGER) FROM state_meta WHERE key = '{COVERED_KEY}')"


_INSERT_NEW = f"INSERT INTO {CHAT_FTS_TABLE}(rowid, content) SELECT new.id, new.content WHERE {_indexed_sql('new')};"
_DELETE_OLD = (f"INSERT INTO {CHAT_FTS_TABLE}({CHAT_FTS_TABLE}, rowid, content) "
               f"SELECT 'delete', old.id, old.content WHERE {_indexed_sql('old')};")
_CREATE_SQL = (
    f"CREATE VIEW {_SOURCE_VIEW} AS SELECT m.id, m.content FROM messages AS m WHERE {_indexed_sql('m')}",
    f"CREATE VIRTUAL TABLE {CHAT_FTS_TABLE} USING fts5(content, content='{_SOURCE_VIEW}', content_rowid='id')",
    f"CREATE TRIGGER {_TRIGGERS[0]} AFTER INSERT ON messages WHEN {_indexed_sql('new')} AND {_covered_sql('new')} "
    f"BEGIN {_INSERT_NEW} END",
    f"CREATE TRIGGER {_TRIGGERS[1]} AFTER DELETE ON messages WHEN {_indexed_sql('old')} AND {_covered_sql('old')} "
    f"BEGIN {_DELETE_OLD} END",
    f"CREATE TRIGGER {_TRIGGERS[2]} AFTER UPDATE OF content, role ON messages "
    f"WHEN (old.content IS NOT new.content OR old.role IS NOT new.role) AND {_covered_sql('old')} "
    f"BEGIN {_DELETE_OLD} {_INSERT_NEW} END",
)
_OBJECTS = (_SOURCE_VIEW, CHAT_FTS_TABLE, *_TRIGGERS)


def covered_from(conn) -> Optional[int]:
    """The first row id the index covers, 0 once it covers every row; None when there is no usable index."""
    names = ",".join("?" * len(_OBJECTS))
    if conn.execute(f"SELECT COUNT(*) FROM sqlite_master WHERE name IN ({names})", _OBJECTS).fetchone()[0] != len(_OBJECTS):
        return None  # a repair, possibly by an older release, removed part of it but not the marker
    row = conn.execute("SELECT value FROM state_meta WHERE key = ?", (COVERED_KEY,)).fetchone()
    return None if row is None else int(row[0])


def conversation_target(conn, match_query: str) -> tuple[str, str]:
    """``(index, MATCH text)`` answering *match_query* over message text alone. Without a complete chat index the
    base index answers, held to its content column; the caller's role filter leaves out the tool rows."""
    if covered_from(conn) == 0:
        return CHAT_FTS_TABLE, match_query
    return "messages_fts", f"{{content}} : ({match_query})"


def create_chat_index(conn) -> None:
    """A new index that covers only the rows written from now on (an empty store: all of them)."""
    invalidate_chat_index(conn)
    conn.execute(f"DROP TABLE IF EXISTS {CHAT_FTS_TABLE}")
    _drop_orphan_fts_shadow_tables(conn, (CHAT_FTS_TABLE,))
    conn.execute(f"DROP VIEW IF EXISTS {_SOURCE_VIEW}")
    for sql in _CREATE_SQL:
        conn.execute(sql)
    conn.execute("INSERT INTO state_meta(key, value) SELECT ?, CASE WHEN MAX(id) IS NULL THEN 0 ELSE MAX(id) + 1 END "
                 "FROM messages", (COVERED_KEY,))


def invalidate_chat_index(conn) -> None:
    """Stop writing to and reading from the index. Its table stays until the next build replaces it."""
    for trigger in _TRIGGERS:
        with contextlib.suppress(sqlite3.OperationalError):
            conn.execute(f"DROP TRIGGER IF EXISTS {trigger}")
    with contextlib.suppress(sqlite3.OperationalError):  # no state_meta table: no marker to forget
        conn.execute("DELETE FROM state_meta WHERE key = ?", (COVERED_KEY,))


def discard_chat_index(conn) -> None:
    """Remove the index with its table, for an offline repair that must leave no damaged index behind."""
    invalidate_chat_index(conn)
    with contextlib.suppress(sqlite3.OperationalError):  # SQLite without FTS5 cannot open the table to drop it
        conn.execute(f"DROP TABLE IF EXISTS {CHAT_FTS_TABLE}")


def settle_chat_index(conn, *, fts5: bool) -> None:
    """At open: a store without messages gets its index now. Triggers left without their table (a ``.recover``
    image) would fail every message write, so they go; the housekeeping tick builds a new index."""
    if covered_from(conn) is not None:
        return
    if fts5 and conn.execute("SELECT 1 FROM messages LIMIT 1").fetchone() is None:
        create_chat_index(conn)
    elif conn.execute(f"SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name IN ({','.join('?' * len(_TRIGGERS))})",
                      _TRIGGERS).fetchone() is not None:
        invalidate_chat_index(conn)


def backfill_chat_index(holder: Any, *, budget_s: float = _BACKFILL_STEP_S) -> None:
    """One step of the walk over existing history (a no-op once done); a busy store is retried on the next tick."""
    if holder.read_only or not holder._fts_enabled:
        return
    try:
        covered = holder._read_retrying_ioerr(covered_from)
        if covered is None:
            holder._execute_write(create_chat_index)
            covered = holder._read_retrying_ioerr(covered_from)
        deadline = time.monotonic() + budget_s
        while covered and time.monotonic() < deadline:
            low = max(0, covered - _BACKFILL_CHUNK)
            # Read the text first without a lock: the write below then finds its pages in the cache.
            holder._read_all(f"SELECT SUM(length(content)) FROM {_SOURCE_VIEW} WHERE id >= ? AND id < ?", (low, covered))
            covered = holder._execute_write(lambda conn, high=covered, low=low: _cover(conn, high, low))
    except Exception:  # health: allow BLE001 -- an optional speedup; a search asks messages_fts until the walk is done
        logger.debug("chat index backfill step skipped", exc_info=True)


def _cover(conn, high: int, low: int) -> Optional[int]:
    """Index rows ``[low, high)`` unless another process moved the marker meanwhile; returns where the marker is."""
    current = covered_from(conn)
    if current != high:
        return current
    conn.execute(f"INSERT INTO {CHAT_FTS_TABLE}(rowid, content) SELECT id, content FROM {_SOURCE_VIEW} "
                 "WHERE id >= ? AND id < ?", (low, high))
    conn.execute("UPDATE state_meta SET value = ? WHERE key = ?", (str(low), COVERED_KEY))
    return low
