"""The boot reads of ``state_meta`` go straight to the rows they are about.

The table also holds every admission result and a policy snapshot per local chat: hundreds of megabytes on a store in
daily use. A gateway launch waits on these reads, so none may walk the table, or parse every chat's receipt, to find
the few stored closes or handed-off chats (usually none).
"""

from __future__ import annotations

from contextlib import contextmanager
from typing import Any, Iterator

import pytest

from tests.persistence_sqlite.authority.test_binding_local import _handed_off, _lineage_seed, meta, seed
from tests.persistence_sqlite.authority.test_runtime_picks import build_seed

CLOSE = "gateway.viewer_close.v1:"


@contextmanager
def state_meta_plans(store: Any) -> Iterator[list[str]]:
    """How SQLite reaches ``state_meta`` in each statement the block runs, one plan line per access."""
    holder, seen, plans = store.holder(), [], []
    conns = [holder._conn]
    with holder._read_ctx() as reader:
        conns.append(reader)
    for conn in conns:
        conn.set_trace_callback(seen.append)
    try:
        yield plans
    finally:
        for conn in conns:
            conn.set_trace_callback(None)
    for sql in seen:
        if "state_meta" in sql and sql.lstrip().upper().startswith(("SELECT", "DELETE")):
            plans += [row[3] for row in holder._conn.execute("EXPLAIN QUERY PLAN " + sql)
                      if "state_meta" in row[3] or row[3].split()[1:2] in (["m"], ["c"], ["r"])]


def test_stored_closes_are_found_by_key(store):
    seed(store, meta(CLOSE + "a", "one"), meta("gateway.admission.result.v1:x", "big"), meta(CLOSE + "b", "two"))
    with state_meta_plans(store) as plans:
        assert store.runtime.viewer_closes() == [("a", "one"), ("b", "two")]
        store.runtime.forget_finished_viewer_closes(1)
    assert plans and not [line for line in plans if line.startswith("SCAN")], plans
    assert store.runtime.viewer_closes() == [("a", "one"), ("b", "two")]


def test_handed_off_receipts_are_looked_up_from_the_lanes_rows(store):
    _lineage_seed(store)
    build_seed(store, _handed_off)
    with state_meta_plans(store) as plans:
        moved = store.bindings.release_handed_off_receipts(epoch=1, lanes=frozenset({"telegram"}))
    assert [target for target, source in moved.values()] == ["child-1"]
    # an equality probe per lane row, never a range over every chat's receipt
    assert plans and not [line for line in plans if line.startswith("SCAN") or "key>?" in line], plans


@pytest.mark.parametrize("lanes", [frozenset(), frozenset({"discord"})])
def test_a_receipt_no_named_lane_holds_stays(store, lanes):
    _lineage_seed(store)
    build_seed(store, _handed_off)
    assert store.bindings.release_handed_off_receipts(epoch=1, lanes=lanes) == {}
