"""An older page of a single-segment chat costs what its rows cost, not what the chat before it holds.

"Show earlier" reads ``before_cursor`` pages. That read sorted every row older than the cursor before
keeping one page, so on a 60k-row chat each page took about half a second.
"""

from contextlib import contextmanager

from persistence.conversation.messages import TranscriptView
from persistence.sqlite._holder import StoreHolder
from persistence.sqlite.conversation._store.messages import append_messages_batch
from persistence.sqlite.conversation._store.sessions import create_session
from persistence.sqlite.conversation._store.transcript_paging import get_messages_page

PAGE = 15


def _seed(db: StoreHolder, sid: str, rows: int) -> None:
    create_session(db, sid, source="desktop")
    append_messages_batch(db, sid, [
        {"role": "user" if i % 2 == 0 else "assistant", "content": f"m{i}", "timestamp": 1_780_000_000.0 + i}
        for i in range(rows)])


def _page(db: StoreHolder, sid: str, before_cursor=None):
    return get_messages_page(db, sid, view=TranscriptView.DISPLAY, limit=PAGE, latest=True, before_cursor=before_cursor)


def _older_page_steps(db: StoreHolder, sid: str) -> int:
    """SQLite VM instructions the second-newest page spends."""
    _rows, _more, cursor = _page(db, sid)
    assert cursor is not None
    steps = 0

    def tick() -> int:
        nonlocal steps
        steps += 1
        return 0

    borrow = db._read_ctx

    @contextmanager
    def counted_read(*, reopen: bool = True):
        with borrow(reopen=reopen) as conn:
            conn.set_progress_handler(tick, 1)
            try:
                yield conn
            finally:
                conn.set_progress_handler(None, 0)

    db._read_ctx = counted_read  # type: ignore[method-assign]
    try:
        rows, more, _cursor = _page(db, sid, cursor)
    finally:
        del db._read_ctx
    assert len(rows) == PAGE and more
    return steps


def test_older_page_cost_does_not_grow_with_the_chat(tmp_path):
    db = StoreHolder(tmp_path / "long.db")
    try:
        _seed(db, "short", 100)
        _seed(db, "long", 3000)
        assert _older_page_steps(db, "long") < 2 * _older_page_steps(db, "short")
    finally:
        db.close()
