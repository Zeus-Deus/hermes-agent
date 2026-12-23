"""Building the older-page uid index on an existing history must not hold up saves while it reads that history.

``CREATE INDEX`` reads every row under the write lock. On a multi-gigabyte ``state.db`` that is mostly disk time, so
the rows are read first, without the lock, in slices another writer can commit between.
"""

import sqlite3

from hermes_constants import get_hermes_home
from persistence.sqlite._holder import StoreHolder
from persistence.sqlite.conversation._store import uid_projection
from persistence.sqlite.conversation._store.messages import append_message
from persistence.sqlite.conversation._store.sessions import create_session
from persistence.sqlite.conversation._store.uid_projection import UID_INDEX, ensure_uid_index, has_uid_index


def test_history_is_read_in_slices_that_let_saves_through_before_the_lock(monkeypatch):
    monkeypatch.setattr(uid_projection, "READ_AHEAD_ROWS", 3)
    path = get_hermes_home() / "state.db"
    db = StoreHolder(path)
    other = sqlite3.connect(path, timeout=0, isolation_level=None)  # refuses at once when the lock is held
    try:
        create_session(db, "s", "cli")
        for n in range(10):
            append_message(db, "s", role="user", content=f"m{n}")
        other.execute(f"DROP INDEX IF EXISTS {UID_INDEX}")
        read, write, events = db._read_retrying_ioerr, db._execute_write, []

        def spy_read(fn):
            result = read(fn)
            other.execute("UPDATE sessions SET title = 'saved' WHERE id = 's'")
            events.append("read")
            return result

        def spy_write(fn, *args, **kwargs):
            events.append("lock")
            return write(fn, *args, **kwargs)

        monkeypatch.setattr(db, "_read_retrying_ioerr", spy_read)
        monkeypatch.setattr(db, "_execute_write", spy_write)
        assert ensure_uid_index(db) is True
        # one look for the index, then every row in slices of three, and only then the lock
        assert events.count("lock") == 1 and events[-1] == "lock"
        assert events.count("read") >= 1 + 4
        assert has_uid_index(other)
        assert ensure_uid_index(db) is False
        assert events.count("lock") == 1
    finally:
        other.close()
        db.close()
