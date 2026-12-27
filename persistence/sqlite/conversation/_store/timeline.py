"""The session timeline and prompt pages, read in one snapshot."""


from __future__ import annotations
import re
from contextlib import contextmanager
from functools import partial
from itertools import takewhile
from session_rules.turns import (
    HOOK_WAKE_PREFIX, STEER_DISPLAY_KIND, _MERGED_SUMMARY_DELIMITER, describe_skill_invocation, flatten_message_text,
    project_compaction_message_for_display, steer_display_text, steer_marker_text, user_originated_turn_view,
)
from session_rules.user_provenance import EXTRA_RUNTIME_USER_PREFIXES
from persistence.sqlite.conversation._store.compaction_display import (
    display_copy_order_sql, legacy_copy_filter, not_a_later_copy_sql,
)
from persistence.sqlite.conversation._store.messages import (
    _decode_content, _decode_display_metadata, _dedupe_display_generations, _display_rows_from_conn, _display_set, _encode_content,
    _REMOVED_IDENTITY_COLUMNS, _resume_lineage_ids, _row_to_message_dict,
)
from persistence.sqlite.conversation._store.messages_sql import (
    _DISPLAY_ACTIVE_CLAUSE, _DISPLAY_INDEX_MISSING_SQL, DISPLAY_VISIBLE_SQL, _lineage_rows_sql,
)
from persistence.sqlite.conversation._store.rare_rows import ABSORBED, USER, rare_ids_query, rare_ids_sql
from persistence.sqlite.conversation._store.stored_reads import _transcript_cursor_slot
from persistence.sqlite.conversation._store.sql_common import _in_one_read, _placeholders
from persistence.sqlite.conversation._store.uid_projection import (
    UID_INDEX, has_uid_index, merged_row_ids_sql, shown_id_sql, slot_sql, uid_admit_sql, with_earliest_timestamps, with_timestamp,
)
from persistence.sqlite.conversation._store.tool_preview import (
    build_tool_preview_select, fetch_rows_by_ids_with_preview,
)


_SYNTHETIC_PROMPT = re.compile(
    r"^\s*(?:\[IMPORTANT: Background process |" + re.escape(HOOK_WAKE_PREFIX) + r"|\[ASYNC (?:DELEGATION )?(?:BATCH )?COMPLETE\b|"
    r"A background fan-out of \d+ subagent\(s\) you dispatched earlier has finished\.|"
    r"A background subagent you dispatched earlier has finished\.)",
    re.IGNORECASE,
)


# Unbracketed leading prefixes (case-insensitive) that may classify a plain-text user row as
# synthetic or stripped by ``session_rules.turns`` / ``_SYNTHETIC_PROMPT``. Any row matching
# these, opening with ``[`` or non-printable-ASCII (including ``_CONTENT_JSON_PREFIX`` and
# Unicode whitespace), carrying metadata/display_kind/summary flags, or containing the merged
# compaction delimiter falls back to ``_prompt_preview`` for exact eligibility.
_PLAIN_UNBRACKETED_PREFIXES = (
    "a background",
    "continue from the compressed",
    "you've reached the maximum",
    "your previous turn indicated",
    "you just executed tool calls",
    # The unbracketed runtime notices too (``Cronjob Response: ``): a bracketed one needs no entry,
    # since a row opening with ``[`` already fails the plain fast path.
) + tuple(prefix.lower().strip() for prefix in EXTRA_RUNTIME_USER_PREFIXES if not prefix.startswith("["))
_ASCII_WS_CHARS = " \t\n\r\x0b\x0c"
_SQL_WS = "char(9,10,11,12,13,32)"
_SQL_LEAD = f"LTRIM(m.content, {_SQL_WS})"


def _sql_not_plain_prefix(prefix: str) -> str:
    """Conservatively exclude rows whose first two whitespace-separated words match *prefix*."""
    words = prefix.split()
    w0 = words[0].replace("'", "''")
    after0 = f"SUBSTR({_SQL_LEAD}, {len(words[0]) + 1})"
    sep_code = f"UNICODE(SUBSTR({after0}, 1, 1))"
    sep_is_ws = f"({sep_code} <= 32 OR {sep_code} >= 127)"
    trimmed1 = f"LTRIM({after0}, {_SQL_WS})"
    w1 = words[1].replace("'", "''")
    w1_match = f"({trimmed1} LIKE '{w1}%' OR UNICODE(SUBSTR({trimmed1}, 1, 1)) >= 127)"
    return f"AND NOT ({_SQL_LEAD} LIKE '{w0}%' AND {sep_is_ws} AND {w1_match}) "


_PLAIN_ELIGIBLE_SQL = (
    "m.display_kind IS NULL "
    "AND COALESCE(m._compressed_summary, 0) = 0 "
    "AND m.display_metadata IS NULL "
    "AND typeof(m.content) = 'text' "
    "AND UNICODE(SUBSTR(m.content, 1, 1)) > 0 "
    f"AND UNICODE(SUBSTR({_SQL_LEAD}, 1, 1)) BETWEEN 33 AND 126 "
    f"AND SUBSTR({_SQL_LEAD}, 1, 1) <> '[' "
    + "".join(_sql_not_plain_prefix(p) for p in _PLAIN_UNBRACKETED_PREFIXES)
    + f"AND INSTR(m.content, '{_MERGED_SUMMARY_DELIMITER}') = 0"
)


def _is_plain_eligible_user_row(row) -> bool:
    """True only when ``_prompt_preview`` is guaranteed to return a non-empty string."""
    if row["display_kind"] is not None or row["_compressed_summary"] or row["display_metadata"] is not None:
        return False
    content = row["content"]
    if not isinstance(content, str) or not content or content[0] == "\x00":
        return False
    lead = content.lstrip(_ASCII_WS_CHARS)
    if not lead:
        return False
    first = ord(lead[0])
    if first < 33 or first > 126 or lead[0] == "[":
        return False
    folded = " ".join(lead.split(None, 5)[:5]).lower()
    if any(folded == p or folded.startswith(p + " ") for p in _PLAIN_UNBRACKETED_PREFIXES):
        return False
    return _MERGED_SUMMARY_DELIMITER not in content


def _steer_without_marker(content, display_kind) -> bool:
    """A steer row whose content holds the turn's prompt (#132165): its words are only in the ``api_content``
    sidecar, a payload these reads never load, so it is no prompt entry and never stands for one."""
    return display_kind == STEER_DISPLAY_KIND and steer_marker_text(
        flatten_message_text(_decode_content(content))) is None


def _prompt_text(content, display_kind, summary, display_metadata, api_content=None):
    """What the user wrote in a stored user row, ``""`` when it is no human prompt. ``api_content``: also read the
    words of a steer row that holds them only there."""
    message = project_compaction_message_for_display({
        "role": "user", "content": _decode_content(content),
        "display_kind": display_kind, "_compressed_summary": bool(summary),
        "display_metadata": _decode_display_metadata(display_metadata),  # names a re-stated request (#131104)
    })
    if message is None or user_originated_turn_view(message) is None:
        return ""
    content = message.get("content")
    if display_kind == STEER_DISPLAY_KIND:  # the user's words, not the marker wrapping them
        content = steer_display_text({"content": content, "api_content": api_content})
    if isinstance(content, list):
        content = " ".join(
            part if isinstance(part, str) else part.get("text", "")
            for part in content if isinstance(part, (str, dict)))
    if not isinstance(content, str) or not content.strip():
        return ""
    # At most 120 whitespace-separated tokens already exceed the 120-char cap (120 + 119 = 239 chars),
    # and the longest _SYNTHETIC_PROMPT prefix is 76 chars, so avoid splitting whole multi-KB prompts.
    parts = content.split(None, 120)
    if len(parts) > 120:
        parts.pop()
    if _SYNTHETIC_PROMPT.match(" ".join(parts)):
        return ""
    return content


def _prompt_preview(db, content, display_kind, summary, display_metadata):
    text = " ".join(_prompt_text(content, display_kind, summary, display_metadata).split())
    return text if len(text) <= 120 else text[:119].rstrip() + "…"


@contextmanager
def _snapshot(db):
    # The count and page must see the same compaction/rewind generation.
    with db._read_ctx() as conn:
        conn.execute("BEGIN")
        try:
            yield conn
        finally:
            if conn.in_transaction:
                conn.execute("ROLLBACK")


def _display_rows_sql(conn, session_id, *, users_only=False):
    """Return only representative ids and their stable first-row order, never bodies.

    Legacy stores cannot backfill on a GET. SQL groups their payload identities in
    SQLite; only user content crosses the Python boundary for carrier normalization.
    Current stores use the durable display index, including protected-tail copies.
    """
    filters = (" AND role = 'user'" if users_only else "") + DISPLAY_VISIBLE_SQL
    indexed = conn.execute(
        "SELECT 1 FROM messages WHERE session_id = ? AND (active = 1 OR compacted = 1) "
        f"{filters} AND (display_order IS NULL OR display_identity IS NULL) LIMIT 1",
        (session_id,),
    ).fetchone() is None
    # The timeline lists prompts: a steer row holding the turn's prompt is none and never stands for one (a row
    # stored before its sidecar was keyed shares the prompt's display slot; a group of such rows alone has no
    # representative, so it lists nothing).
    prompts = (
        f" AND ({{0}}display_kind IS NULL OR {{0}}display_kind <> '{STEER_DISPLAY_KIND}' "
        "OR NOT timeline_steer_without_marker({0}content, {0}display_kind))"
    ) if users_only else ""
    # One message per uid (uid_projection): only its first occurrence takes a slot, showing its live row.
    copies = legacy_copy_filter(conn, users_only=users_only)
    # The prompts are found through rare_rows: the session index would read every row of the chat for its role.
    of_session = f"m.id IN ({rare_ids_query(conn, ':sid', USER)[0]}) AND +m.session_id = :sid" if users_only else "m.session_id = :sid"
    admit = partial(uid_admit_sql, conn, sid=":sid", users_only=users_only, indexed=indexed)
    if indexed and copies:
        return f"""WITH display_slots AS (
            SELECT (SELECT candidate.id FROM messages candidate
                    WHERE candidate.session_id = :sid
                      AND candidate.display_order = m.display_order AND {slot_sql("candidate")} = {slot_sql("m")}
                      AND (candidate.active = 1 OR candidate.compacted = 1){DISPLAY_VISIBLE_SQL}{not_a_later_copy_sql('candidate', users_only=users_only)}{admit('candidate')}{prompts.format('candidate.')}
                    ORDER BY {display_copy_order_sql('candidate')} LIMIT 1) AS slot_id,
                   {slot_sql("m")} AS sort_id
            FROM messages m WHERE {of_session} AND (active = 1 OR compacted = 1){filters}{not_a_later_copy_sql('m', users_only=users_only)}{admit('m')}
            GROUP BY sort_id
        ), display_rows AS (SELECT {shown_id_sql('display_slots.slot_id', users_only=users_only)} AS row_id, sort_id FROM display_slots)"""
    # Pre-UID stores retain payload ranking and direct physical row ids.
    if copies:
        copies += admit("messages")
    shown = shown_id_sql("ranked.id", users_only=users_only, indexed=False) if copies else "ranked.id"
    tools = "" if users_only else ", tool_call_id, tool_calls, tool_name"
    return f"""WITH ranked AS (
        SELECT id, MIN(id) OVER identity AS sort_id,
               ROW_NUMBER() OVER (identity ORDER BY active DESC, id DESC) AS preference
        FROM messages WHERE {of_session.replace('m.', '')} AND (active = 1 OR compacted = 1){filters}{copies}{prompts.format('')}
        WINDOW identity AS (PARTITION BY {"id, " if copies else ""}role,
            CASE WHEN role = 'user' THEN timeline_identity_content(content, display_kind) ELSE content END,
            timestamp{tools})
    ), display_rows AS (SELECT {shown} AS row_id, sort_id FROM ranked WHERE preference = 1)"""


# What the shared display dedupe reads of a row: never reasoning or other payload columns. ``api_content`` only
# on a steer row, which is keyed on the words in that sidecar (#132165).
_DEDUPE_COLUMNS = ("id, session_id, role, content, timestamp, tool_call_id, tool_calls, tool_name, display_kind, "
                   "display_metadata, display_identity, display_order, active, compacted, message_uid, "
                   "absorbed_message_uids, _compressed_summary, "
                   f"CASE WHEN display_kind = '{STEER_DISPLAY_KIND}' THEN api_content END AS api_content")


def _lineage_display_rows(db, lineage, *, users_only=False):
    """A rotated lineage's display rows, deduped exactly as the /messages lineage read dedupes them, each with
    its message's first durable row id (the cursor no compaction or rotation moves). Per-segment
    ``display_order`` is not comparable across segments, so the single-segment SQL cannot serve a lineage."""
    first_ids = {}
    shown = (_in_one_read(db, partial(_lineage_user_rows, lineage)) if users_only
             else _display_set(db, _lineage_rows_sql(_DEDUPE_COLUMNS, lineage, _DISPLAY_ACTIVE_CLAUSE), lineage))
    rows = _dedupe_display_generations(db, shown, drop_removed=True, first_ids=first_ids)
    return [(row, first_ids.get(row["id"], row["id"])) for row in rows]


def _lineage_user_rows(lineage, conn):
    """The lineage's user rows, with the removed rows that can hide one: a removed user row, or one that absorbed it."""
    ids, params = rare_ids_sql(conn, lineage, USER, ABSORBED)
    of_lineage = f"FROM messages WHERE id IN ({ids}) AND +session_id IN ({_placeholders(lineage)})"
    users = conn.execute(f"SELECT {_DEDUPE_COLUMNS} {of_lineage}{_DISPLAY_ACTIVE_CLAUSE} AND role = 'user'",
                         (*params, *lineage)).fetchall()
    removed = conn.execute(f"SELECT {_REMOVED_IDENTITY_COLUMNS} {of_lineage} AND active = 0 AND compacted = 0",
                           (*params, *lineage)).fetchall()
    return sorted([*users, *removed], key=lambda row: row["id"])


def _row_preview(db, row):
    return _prompt_preview(db, row["content"], row["display_kind"], row["_compressed_summary"], row["display_metadata"])


OLDER, NEWER = "older", "newer"

# Jump reads tried while a rewrite keeps removing listed rows between the list and the payload read.
_STABLE_READS = 3


def _lineage_read(db, session_id, read):
    """``(read(lineage),)`` for a rotated compression lineage, else None (a single segment reads in its own
    snapshot). With a pooled reader every statement shares ONE read snapshot. Without one (the web routes'
    read-only store) nothing can be pinned, since a nested read takes the store's lock again, so each read
    is its own: the display list is still one transaction, and the jump page checks its own rows."""
    if len(_resume_lineage_ids(db, session_id)) < 2:
        return None
    with db.transcript_read_snapshot():
        lineage = _resume_lineage_ids(db, session_id)
        return (read(lineage),) if len(lineage) > 1 else None


def _lineage_page(db, lineage, row_id, limit, tool_preview_chars=None, extra_whole_tool_names=frozenset(), side=None):
    """``(rows, offset, total)`` of the lineage display set from prompt *row_id*, or of the rows on one *side* of
    any row, else None. Offsets index the same list /messages pages with ``include_compacted``; full payloads are
    read for the page only.

    The page is good when the payload read finds every row the list selected. A rewrite committing in
    between can remove some: then the list is read again. An append only adds rows, so it never costs a
    retry; it can leave ``total`` short by the rows appended meanwhile, like any read racing a write. The
    last try keeps the found rows from the anchor up to the first missing one, so positions ``offset ..
    offset + returned - 1`` are exactly the rows returned (never a hole) and ``has_newer`` stays true for the
    rest; the anchor gone answers None."""
    shown, start, ids, full = [], 0, [], {}
    for _ in range(_STABLE_READS):
        shown = [row for row, _ in _lineage_display_rows(db, lineage)]
        at = next((i for i, row in enumerate(shown) if row["id"] == row_id), None)
        if at is None or (side is None and (shown[at]["role"] != "user" or not _row_preview(db, shown[at]))):
            return None
        start, stop = {None: (at, at + limit), NEWER: (at + 1, at + 1 + limit), OLDER: (max(0, at - limit), at)}[side]
        ids = [row["id"] for row in shown[start:stop]]
        with db._read_ctx() as conn:
            full = {row["id"]: row for row in (conn.execute(
                f"SELECT * FROM messages WHERE id IN ({_placeholders(ids)})", ids) if tool_preview_chars is None
                else fetch_rows_by_ids_with_preview(conn, ids, tool_preview_chars=tool_preview_chars,
                                                    extra_whole_tool_names=extra_whole_tool_names))}
        stamps = {row["id"]: row["timestamp"] for row in shown[start:stop]}
        if len(full) == len(ids):
            return [with_timestamp(full[i], stamps[i]) for i in ids], start, len(shown)
    if side == OLDER:  # the rows touching the anchor are the last ones
        run = list(takewhile(lambda i: i in full, reversed(ids)))[::-1]
        start += len(ids) - len(run)
    else:
        run = list(takewhile(lambda i: i in full, ids))
    return ([with_timestamp(full[i], stamps[i]) for i in run], start, len(shown)) if run else None


def _register_functions(db, conn):
    from session_rules.turns import split_user_originated_turn

    def identity_content(content, display_kind):
        handoff, live = split_user_originated_turn({
            "role": "user", "content": _decode_content(content), "display_kind": display_kind})
        return _encode_content(live.get("content")) if handoff is not None and live is not None else content

    conn.create_function("timeline_identity_content", 2, identity_content, deterministic=True)
    conn.create_function("timeline_steer_without_marker", 2, _steer_without_marker, deterministic=True)
    conn.create_function("timeline_preview", 4,
                         lambda content, kind, summary, metadata: _prompt_preview(db, content, kind, summary, metadata),
                         deterministic=True)


def get_session_messages_around(
    db, session_id, row_id, *, limit=120, tool_preview_chars=None, extra_whole_tool_names=frozenset(), counts=True,
):
    """Read at most *limit* display rows starting at an exact human prompt.

    Existence probes/counts contain ids only. Full payloads are fetched only for
    the selected bounded page, even when the anchor is deep in a transcript.
    """
    found = _lineage_read(db, session_id, lambda lineage: _lineage_page(
        db, lineage, row_id, limit, tool_preview_chars, extra_whole_tool_names))
    if found is not None:
        (page,) = found
        if page is None:
            return None
        rows, offset, total = page
        has_older, has_newer = offset > 0, offset + len(rows) < total
    else:
        found = _segment_prompt_page(db, session_id, row_id, limit, tool_preview_chars, extra_whole_tool_names, counts)
        if found is None:
            return None
        rows, offset, total, has_older, has_newer = found
    if not counts:  # one answer whichever read served it
        offset = total = None
    # The row the page starts at: *row_id*, or the copy that shows its message now (_carried_row_id).
    return _page_answer(db, rows, rows[0]["id"], limit, offset, total, has_older, has_newer)


def get_session_messages_beside(
    db, session_id, row_id, *, side, limit=500, tool_preview_chars=None, extra_whole_tool_names=frozenset(),
):
    """At most *limit* display rows directly before (``older``) or after (``newer``) the displayed row *row_id*, oldest
    first; None when that row is no longer shown. The page continues whatever ends at *row_id*, so a reader needs no
    offsets, and off a rotated lineage it costs what its rows cost."""
    found = _lineage_read(db, session_id, lambda lineage: _lineage_page(
        db, lineage, row_id, limit, tool_preview_chars, extra_whole_tool_names, side))
    if found is None:
        rows, more = _segment_page_beside(
            db, session_id, row_id, side, limit, tool_preview_chars, extra_whole_tool_names) or (None, False)
    else:
        rows, start, total = found[0] or (None, 0, 0)
        more = rows is not None and (start > 0 if side == OLDER else start + len(rows) < total)
    if rows is None:
        return None
    return _page_answer(db, rows, row_id, limit, None, None, side == NEWER or more, side == OLDER or more)


def _page_answer(db, rows, row_id, limit, offset, total, has_older, has_newer):
    messages = [_row_to_message_dict(db, row, warn_context="timeline jump", summary_flag=True) for row in rows]
    return {"messages": messages, "pagination": {
        "row_id": row_id, "limit": limit, "returned": len(messages), "order": "oldest", "offset": offset,
        "total": total, "has_older": has_older, "has_newer": has_newer,
    }}


def _slots_sql(conn, *, bounded):
    """FROM/WHERE of the rows of session ``?1`` that own a display slot, one per displayed message."""
    return (f"FROM messages INDEXED BY idx_messages_session_id WHERE session_id = ?1{_DISPLAY_ACTIVE_CLAUSE}"
            f"{DISPLAY_VISIBLE_SQL}{not_a_later_copy_sql('messages')}"
            f"{uid_admit_sql(conn, 'messages', bounded=bounded)} AND {slot_sql('messages')} = id")


def _seekable(conn, session_id):
    """Whether keyset paging shows exactly what :func:`_display_rows_sql` projects. A slot is paged through the row
    whose id it is, but a displayed row can hold a slot whose owner is hidden or keyed apart (a steer or summary
    carrier of a removed message), and only the full projection finds that one. Rows outside their own slot are few
    and the index alone names them, so asking costs far less than projecting."""
    if (not has_uid_index(conn) or merged_row_ids_sql(conn, "?1") is None
            or conn.execute(_DISPLAY_INDEX_MISSING_SQL, (session_id,)).fetchone()):
        return False

    def shown(alias):
        return (f"({alias}.active = 1 OR {alias}.compacted = 1){DISPLAY_VISIBLE_SQL.replace('display_metadata', alias + '.display_metadata')}"
                f"{not_a_later_copy_sql(alias)}{uid_admit_sql(conn, alias, bounded=True)}")
    return conn.execute(
        "SELECT 1 FROM messages AS m INDEXED BY idx_messages_display_page WHERE m.session_id = ?1 "
        "AND (m.display_order <> m.id OR m.id IN (SELECT link.display_order FROM messages AS link "
        "INDEXED BY idx_messages_display_page WHERE link.session_id = ?1 AND link.display_order > link.id "
        "AND (link.active = 1 OR link.compacted = 1))) "
        f"AND {shown('m')} AND NOT EXISTS (SELECT 1 FROM messages AS base WHERE base.id = {slot_sql('m')} "
        f"AND base.session_id = m.session_id AND base.display_order = m.display_order AND {slot_sql('base')} = base.id "
        f"AND {shown('base')}) LIMIT 1", (session_id,)).fetchone() is None


def _seek_prompt_page(conn, session_id, row_id, limit, tool_preview_chars, extra_whole_tool_names, counts):
    """The page from prompt *row_id* by keyset: it costs what its rows cost, however long the chat is.
    ``offset``/``total`` walk every slot, so they are read only for *counts*. None where only the full projection
    can answer."""
    slot = _transcript_cursor_slot(conn, session_id, row_id, bounded=True) if _seekable(conn, session_id) else None
    if slot is None:
        return None
    rows = _display_rows_from_conn(conn, session_id, limit=limit + 1, after=slot - 1, bounded=True,
                                   tool_preview_chars=tool_preview_chars, extra_whole_tool_names=extra_whole_tool_names)
    if not rows or rows[0]["id"] != row_id:
        return None
    older = conn.execute(f"SELECT 1 {_slots_sql(conn, bounded=True)} AND id < ?2 ORDER BY id DESC LIMIT 1",
                         (session_id, slot)).fetchone() is not None
    offset = total = None
    if counts:
        total, offset = conn.execute(f"SELECT COUNT(*), COALESCE(SUM(id < ?2), 0) {_slots_sql(conn, bounded=False)}",
                                     (session_id, slot)).fetchone()
    return rows[:limit], offset, total, older, len(rows) > limit


def _carried_row_id(conn, session_id, row_id):
    """The row that shows *row_id*'s message now. Compaction stores a carried prompt again under its uid and retires
    the row a client may still hold; a rewound prompt has no visible copy and stays unknown."""
    if not has_uid_index(conn):
        return row_id
    copy = conn.execute(
        f"SELECT m.id FROM messages AS o JOIN messages AS m INDEXED BY {UID_INDEX} ON m.session_id = o.session_id "
        "AND m.message_uid IS NOT NULL AND m.message_uid = o.message_uid WHERE o.id = ? AND o.session_id = ? "
        "AND o.message_uid != '' AND o.active = 0 AND o.compacted = 0 AND (m.active = 1 OR m.compacted = 1) "
        "ORDER BY m.active DESC, m.id LIMIT 1", (row_id, session_id)).fetchone()
    return row_id if copy is None else copy[0]


def _segment_prompt_page(db, session_id, row_id, limit, tool_preview_chars, extra_whole_tool_names, counts=True):
    with _snapshot(db) as conn:
        _register_functions(db, conn)
        row_id = _carried_row_id(conn, session_id, row_id)
        anchor = conn.execute(
            "SELECT content, display_kind, _compressed_summary, display_metadata FROM messages "
            "WHERE session_id = ? AND id = ? AND role = 'user' AND (active = 1 OR compacted = 1)",
            (session_id, row_id),
        ).fetchone()
        if anchor is None or not _prompt_preview(db, *anchor):
            return None
        page = _seek_prompt_page(conn, session_id, row_id, limit, tool_preview_chars, extra_whole_tool_names, counts)
        if page is not None:
            return page
        sql = _display_rows_sql(conn, session_id)
        params = {"sid": session_id, "row_id": row_id, "limit": limit}
        selected = conn.execute(sql + """
            SELECT sort_id FROM display_rows WHERE row_id = :row_id
        """, params).fetchone()
        if selected is None:
            return None
        params["start"] = selected["sort_id"]
        tally = conn.execute(sql + """
            SELECT COUNT(*) AS total, COALESCE(SUM(sort_id < :start), 0) AS offset FROM display_rows
        """, params).fetchone()
        rows = _projected_rows(conn, sql, "sort_id >= :start ORDER BY sort_id", params,
                               tool_preview_chars, extra_whole_tool_names)
    offset, total = tally["offset"], tally["total"]
    return rows, offset, total, offset > 0, offset + len(rows) < total


def _projected_rows(conn, sql, chosen, params, tool_preview_chars, extra_whole_tool_names):
    """Full rows of at most ``:limit`` *chosen* entries of the display projection *sql*, oldest first."""
    if tool_preview_chars is not None:
        cols_sql, preview_params = build_tool_preview_select(
            conn, "m", limit=tool_preview_chars, extra_whole_tool_names=extra_whole_tool_names, named=True)
        params = {**params, **dict(preview_params)}
    else:
        cols_sql = "m.*"
    rows = conn.execute(sql + f"""
        SELECT {cols_sql} FROM (SELECT row_id, sort_id FROM display_rows WHERE {chosen} LIMIT :limit) AS page
        JOIN messages m ON m.id = page.row_id ORDER BY page.sort_id
    """, params).fetchall()
    return with_earliest_timestamps(conn, params["sid"], rows) if legacy_copy_filter(conn) else rows


def _seek_rows_beside(conn, session_id, row_id, side, limit, tool_preview_chars, extra_whole_tool_names):
    """The rows beside *row_id* by keyset, or None where only the full projection can answer."""
    if not _seekable(conn, session_id):
        return None
    slot = conn.execute(f"SELECT {slot_sql('m')} FROM messages AS m WHERE m.id = ? AND m.session_id = ? "
                        "AND (m.active = 1 OR m.compacted = 1)", (row_id, session_id)).fetchone()
    # A copy that is not shown can name a place no displayed message has: paging on from it would skip or repeat rows.
    if slot is None or conn.execute(f"SELECT 1 {_slots_sql(conn, bounded=True)} AND id = ?2",
                                    (session_id, slot[0])).fetchone() is None:
        return None
    return _display_rows_from_conn(conn, session_id, limit=limit, after=slot[0], latest=side == OLDER, bounded=True,
                                   tool_preview_chars=tool_preview_chars, extra_whole_tool_names=extra_whole_tool_names)


def _segment_page_beside(db, session_id, row_id, side, limit, tool_preview_chars, extra_whole_tool_names):
    """``(rows, whether more follow on that side)``, or None when *row_id* is not shown."""
    with _snapshot(db) as conn:
        _register_functions(db, conn)
        row_id = _carried_row_id(conn, session_id, row_id)
        rows = _seek_rows_beside(conn, session_id, row_id, side, limit + 1, tool_preview_chars, extra_whole_tool_names)
        if rows is None:
            sql = _display_rows_sql(conn, session_id)
            params = {"sid": session_id, "row_id": row_id, "limit": limit + 1}
            anchor = conn.execute(sql + " SELECT sort_id FROM display_rows WHERE row_id = :row_id", params).fetchone()
            if anchor is None:
                return None
            chosen = {OLDER: "sort_id < :start ORDER BY sort_id DESC", NEWER: "sort_id > :start ORDER BY sort_id"}[side]
            rows = _projected_rows(conn, sql, chosen, {**params, "start": anchor["sort_id"]},
                                   tool_preview_chars, extra_whole_tool_names)
    return (rows[-limit:] if side == OLDER else rows[:limit]), len(rows) > limit


def _lineage_timeline(db, lineage, *, limit, after_row_id):
    """Count eligible prompts across *lineage* and compute previews only for the returned page."""
    previews: dict[int, str] = {}
    eligible = []
    for row, first_id in _lineage_display_rows(db, lineage, users_only=True):
        if _is_plain_eligible_user_row(row):
            eligible.append((row, first_id))
            continue
        preview = _row_preview(db, row)
        if preview:
            previews[row["id"]] = preview
            eligible.append((row, first_id))
    total = len(eligible)
    if not after_row_id:
        start = 0
    else:
        start = next((i + 1 for i, (_row, first_id) in enumerate(eligible) if first_id == after_row_id), 0)
    window = eligible[start:start + limit + 1]
    has_more = len(window) > limit
    page = [
        {"row_id": row["id"], "sort_id": first_id, "timestamp": row["timestamp"],
         "preview": previews.get(row["id"]) or _row_preview(db, row)}
        for row, first_id in window[:limit]
    ]
    return page, has_more, total


def get_session_timeline(db, session_id, *, limit=500, after_row_id=0):
    """Chronological prompts across the compression lineage /messages shows. Cursor is the first physical
    row id of a logical turn."""
    found = _lineage_read(db, session_id, lambda lineage: _lineage_timeline(
        db, lineage, limit=limit, after_row_id=after_row_id))
    if found is not None:
        ((page, has_more, total),) = found  # one display-set read: a whole list
    else:
        page, has_more, total = _segment_timeline(db, session_id, limit=limit, after_row_id=after_row_id)
    return {
        "entries": [{"row_id": row["row_id"], "preview": row["preview"], "timestamp": row["timestamp"]}
                    for row in page],
        "pagination": {"limit": limit, "after_row_id": after_row_id, "returned": len(page),
                       "total": total, "has_more": has_more,
                       "next_cursor": page[-1]["sort_id"] if has_more else None},
    }


def get_later_prompts(db, session_id, message_id, *, limit):
    """The next *limit* prompts sent after *message_id*'s message, as row dicts holding the user's words. Order and
    position come from each message's first stored row, which a compaction that stores it again does not move."""
    copies = (f"FROM messages AS c INDEXED BY {UID_INDEX} WHERE c.session_id = o.session_id "
              "AND c.message_uid IS NOT NULL AND c.message_uid = o.message_uid AND o.message_uid != ''")
    found = []
    with _snapshot(db) as conn:
        # Without the index every copy lookup would scan the session.
        after = has_uid_index(conn) and conn.execute(
            f"SELECT COALESCE((SELECT MIN(c.id) {copies}), o.id) FROM messages AS o WHERE o.id = ? AND o.session_id = ?",
            (message_id, session_id)).fetchone()
        if not after:
            return found
        rows = conn.execute(
            f"SELECT m.* FROM ({rare_ids_query(conn, ':sid', USER)[0]}) AS prompt JOIN messages AS o ON o.id = prompt.id "
            f"JOIN messages AS m ON m.id = COALESCE((SELECT MAX(c.id) {copies}), o.id) "
            "WHERE prompt.id > :after AND o.session_id = :sid AND o.role = 'user' AND (m.active = 1 OR m.compacted = 1) "
            f"AND NOT EXISTS (SELECT 1 {copies} AND c.id < o.id) ORDER BY prompt.id", {"sid": session_id, "after": after[0]})
        for row in rows:  # read one at a time: a long chat stops at the limit
            if text := _prompt_text(row["content"], row["display_kind"], row["_compressed_summary"], row["display_metadata"], row["api_content"]):
                found.append(_row_to_message_dict(db, row, warn_context="later prompts", summary_flag=True)
                             | {"content": describe_skill_invocation(text, separator=" ") or text})
                if len(found) == limit:
                    break
    return found


def _segment_timeline(db, session_id, *, limit, after_row_id):
    with _snapshot(db) as conn:
        _register_functions(db, conn)
        sql = _display_rows_sql(conn, session_id, users_only=True) + f""",
            eligible AS MATERIALIZED (
                SELECT row_id, sort_id FROM display_rows
                JOIN messages m ON m.id = row_id
                WHERE ({_PLAIN_ELIGIBLE_SQL})
                   OR timeline_preview(m.content, m.display_kind, m._compressed_summary, m.display_metadata) <> ''
            )
        """
        params = {"sid": session_id, "after": after_row_id, "limit": limit + 1}
        rows = conn.execute(sql + """
            SELECT row_id, sort_id, (SELECT COUNT(*) FROM eligible) AS total
            FROM eligible WHERE sort_id > :after ORDER BY sort_id LIMIT :limit
        """, params).fetchall()
        total = rows[0]["total"] if rows else conn.execute(
            sql + "SELECT COUNT(*) FROM eligible", params).fetchone()[0]
        has_more = len(rows) > limit
        page_rows = rows[:limit]
        if not page_rows:
            return [], has_more, total
        ids = [row["row_id"] for row in page_rows]
        full = {
            row["id"]: row for row in conn.execute(
                "SELECT id, timestamp, content, display_kind, _compressed_summary, display_metadata "
                f"FROM messages WHERE id IN ({_placeholders(ids)})", ids,
            ).fetchall()
        }
        page = []
        for entry in page_rows:
            msg = full[entry["row_id"]]
            page.append({
                "row_id": entry["row_id"], "sort_id": entry["sort_id"], "timestamp": msg["timestamp"],
                "preview": _prompt_preview(db, msg["content"], msg["display_kind"],
                                           msg["_compressed_summary"], msg["display_metadata"]),
            })
        if legacy_copy_filter(conn, users_only=True):
            page = _at_earliest_timestamps(conn, session_id, page)
    return page, has_more, total


def _at_earliest_timestamps(conn, session_id, entries):
    """Timeline *entries* (``row_id``, ``timestamp`` ...) at their message's earliest timestamp (uid_projection)."""
    if not entries:
        return entries
    ids = [entry["row_id"] for entry in entries]
    shown = {row["id"]: row for row in with_earliest_timestamps(conn, session_id, conn.execute(
        "SELECT id, timestamp, active, compacted, message_uid, _compressed_summary, display_metadata, content "
        f"FROM messages WHERE id IN ({_placeholders(ids)})", ids).fetchall(), users_only=True)}
    return [dict(entry) | {"timestamp": shown[entry["row_id"]]["timestamp"]} if entry["row_id"] in shown else entry
            for entry in entries]
