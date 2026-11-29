"""Wait out a subscription quota window, then finish the turn it killed.

A quota wall is the one failure that comes with a promise: the provider says when
it lifts. Everywhere else the honest answer is "retry and see", but here the
session can simply sleep until the window reopens and pick the work back up —
which is what Claude Code's own "continue automatically at usage limit" does.

Scheduling lives in the backend, not the renderer, because the backend owns the
session: it already arbitrates turn ownership across the Desktop app, the TUI and
the dashboard, and it survives a window reload. A renderer timer would fire twice
when two windows have the same session open, and not at all after a refresh.

The deadline itself is resolved by ``agent.quota_resume`` and is always
provider-reported — this module only decides *when to act on it* and *whether
acting is still wanted*. Nothing is added to any event: a client sees the failed
turn exactly as before, then an ordinary automatic turn when the window reopens.

Two rules keep an unattended resume from doing anything twice or talking over the
user. Only a turn that stopped before its first tool call is resumed; one that
already ran tools keeps the manual Retry. And the resume is dropped unless the
session is still where that turn left it, on the same model and ending with the
same prompt: a new prompt, a model switch (applied or queued), an undo or another
turn all cancel it.

Bodies are rebound onto server.py's globals at install time (method_ctx.bind_module),
so they reference server.py globals bare.
"""

from __future__ import annotations

from .method_ctx import bind_module

# Poll cadence for due resumes. Coarse on purpose: the deadline is minutes-to-hours
# away, and the grace period in agent.quota_resume already absorbs clock skew, so
# a few seconds of slop costs nothing.
_QUOTA_RESUME_POLL_SECONDS = 15.0

_QUOTA_RESUME_ENABLED_DEFAULT = True
# One re-arm covers the common "provider moved the goalposts" case (the window
# reopened later than first advertised) without letting a mis-reported deadline
# loop a session forever.
_QUOTA_RESUME_MAX_ATTEMPTS_DEFAULT = 2

_QUOTA_RESUME_NOTE_PREFIX = "[Resumed after a provider usage limit"


def _quota_resume_config() -> tuple[bool, int]:
    """``(enabled, max_attempts)`` from config.yaml (``desktop.quota_resume``)."""
    desktop = _load_cfg().get("desktop")
    cfg = desktop.get("quota_resume") if isinstance(desktop, dict) else None
    if not isinstance(cfg, dict):
        cfg = {}
    return (
        is_truthy_value(cfg.get("enabled"), default=_QUOTA_RESUME_ENABLED_DEFAULT),
        _coerce_int_config_value(
            cfg.get("max_attempts"), _QUOTA_RESUME_MAX_ATTEMPTS_DEFAULT, min_value=0
        ),
    )


def _quota_resume_note(prompt: str) -> str:
    """Continuation note for the resumed turn.

    Carries the original request because the failed turn produced no assistant
    message to continue from.
    """
    return (
        f"{_QUOTA_RESUME_NOTE_PREFIX} — the provider's quota window has reset and "
        "the interrupted request is being retried automatically. Some of the work may "
        "already be complete; check the current state before redoing anything, then "
        "finish the task. The interrupted request was:]\n\n"
        f"{prompt}"
    )


def _clear_quota_resume(session: dict) -> None:
    """Drop any pending resume (the user took the turn back, or it fired). Never raises."""
    if isinstance(session, dict):
        for key in ("_quota_resume_at", "_quota_resume_prompt", "_quota_resume_meta"):
            session.pop(key, None)


def _quota_resume_route(agent: Any) -> list[str]:
    """Model and provider the session's agent is on."""
    return [str(getattr(agent, "model", "") or ""), str(getattr(agent, "provider", "") or "")]


def _quota_resume_turn_guard(st) -> dict | None:
    """What a resume of this failed turn must still find at fire time, or None when the
    turn's rows do not prove that no tool ran.

    The agent's user-row cursor addresses the turn, no compaction rebuilt the
    transcript while it ran, and no row after the prompt is a tool call or a tool
    result. Anything else is unknown and returns None: that turn is never resumed.
    """
    result, agent = st.result, st.agent
    messages = result.get("messages") if isinstance(result, dict) else None
    start = getattr(agent, "_persist_user_message_idx", None)
    compressions = getattr(getattr(agent, "context_compressor", None), "compression_count", None)
    if (not isinstance(messages, list) or type(start) is not int or not 0 <= start < len(messages)
            or type(st.compression_count) is not int or st.compression_count != compressions):
        return None
    anchor, rest = messages[start], messages[start + 1:]
    if not isinstance(anchor, dict) or anchor.get("role") != "user":
        return None
    if any(not isinstance(row, dict) or row.get("role") == "tool" or row.get("tool_calls") for row in rest):
        return None
    return {"anchor": anchor.get("content"), "route": _quota_resume_route(agent)}


def _quota_resume_still_wanted(session: dict, meta: Any) -> bool:
    """The session is where the stopped turn left it: no model switch applied or queued,
    its prompt is the newest user row and nothing after it is a tool call or a tool result."""
    if not isinstance(meta, dict) or "anchor" not in meta:
        return False
    if session.get("pending_model_switch") or meta.get("route") != _quota_resume_route(session.get("agent")):
        return False
    with session["history_lock"]:
        history = list(session.get("history") or [])
    for row in reversed(history):
        if not isinstance(row, dict) or row.get("role") == "tool" or row.get("tool_calls"):
            return False
        if row.get("role") == "user":
            return row.get("content") == meta["anchor"]
    return False


def _quota_resume_allowed(sid: str, session: dict, prompt: Any) -> bool:
    """The checks that need no provider lookup: feature on, a session this resume may
    drive, a prompt to resubmit, attempts left."""
    enabled, max_attempts = _quota_resume_config()
    if not enabled:
        return False
    # Hosted-room turns recover through their own durable lease state machine;
    # a generic resume would bypass its execution generation and duplicate work.
    if session.get("source") == "bot_room":
        return False
    if not isinstance(prompt, str) or not prompt.strip():
        return False
    if int(session.get("_quota_resume_attempt", 0) or 0) >= max_attempts:
        logger.info("quota-resume: attempts exhausted for %s; leaving manual retry", sid)
        return False
    return True


def _arm_quota_resume(sid: str, session: dict, plan: dict, prompt: str, guard: dict | None = None) -> bool:
    """Record a due-time for a failed turn whose provider named a reset.

    Returns True when a resume was armed. Refuses an ineligible plan, a disabled
    feature, an empty prompt (nothing to resubmit) and a session that has already
    used its attempts. ``guard`` is ``_quota_resume_turn_guard``'s answer; a resume
    armed without one never fires.
    """
    if not isinstance(plan, dict) or not plan.get("eligible"):
        return False
    resume_at = plan.get("resume_at")
    if isinstance(resume_at, bool) or not isinstance(resume_at, (int, float)):
        return False
    if not _quota_resume_allowed(sid, session, prompt):
        return False
    session["_quota_resume_at"] = float(resume_at)
    session["_quota_resume_prompt"] = prompt
    session["_quota_resume_meta"] = {
        "source": plan.get("source", ""),
        "provider": plan.get("provider", ""),
        "resume_at": float(resume_at),
        **(guard if isinstance(guard, dict) else {}),
    }
    logger.info(
        "quota-resume armed for %s in %.0fs (source=%s provider=%s)",
        sid, max(0.0, float(resume_at) - time.time()),
        plan.get("source", ""), plan.get("provider", ""),
    )
    _emit("status.update", sid, {
        "kind": "process",
        "text": _quota_resume_status_text(float(resume_at), plan.get("provider", "")),
    })
    return True


def _arm_quota_resume_after_turn(sid: str, session: dict, st) -> bool:
    """Run once a failed turn's terminal frame is out: arm a resume when the failure is a
    usage limit whose reset the provider reported and the turn had not run a tool yet.

    The deadline comes from the failure fields the turn result already carries
    (``failure_reason``, ``failure_resets_at``), then the credential pool, then the
    provider's usage API. Never raises: it decorates a turn that has already failed.
    """
    try:
        from agent.quota_resume import RESUMABLE_FAILURE_REASONS, plan_quota_resume

        result = st.result
        reason = str(result.get("failure_reason") or "") if isinstance(result, dict) else ""
        if reason not in RESUMABLE_FAILURE_REASONS or not _quota_resume_allowed(sid, session, st.prompt_text):
            return False
        free_tier = result.get("free_tier")
        if isinstance(free_tier, dict) and free_tier.get("kind") == "rate_limited":
            return False  # a used-up free allowance is several limits at once: its soonest reset is no promise
        guard = _quota_resume_turn_guard(st)
        if guard is None:
            logger.info("quota-resume: the turn of %s had already run tools; leaving manual retry", sid)
            return False
        agent = st.agent
        plan = plan_quota_resume(
            failure_reason=reason,
            error_context={"reset_at": result.get("failure_resets_at")},
            provider=getattr(agent, "provider", ""),
            credential_pool=getattr(agent, "_credential_pool", None),
        )
        return _arm_quota_resume(sid, session, plan.to_dict(), st.prompt_text, guard)
    except Exception:
        logger.debug("quota-resume arming failed", exc_info=True)
        return False


def _quota_resume_status_text(resume_at: float, provider: str) -> str:
    """Human-readable 'waiting until…' line for the status stack."""
    delta = max(0, int(resume_at - time.time()))
    hours, minutes = divmod(delta // 60, 60)
    when = f"{hours}h {minutes}m" if hours else f"{minutes}m"
    label = f"{provider} " if provider else ""
    return f"{label}usage limit reached — resuming automatically in {when}"


def _maybe_fire_quota_resume(sid: str, session: dict) -> None:
    """Fire a due quota resume for an idle session (per-session poller).

    Claims the session under ``history_lock`` exactly as the /loop tick and
    crash auto-continue do, so a racing user prompt always wins. Ownership is
    re-checked against the shared HERMES_HOME before dispatch: a sibling backend
    may be mid-turn on the same session.
    """
    resume_at = session.get("_quota_resume_at")
    if not isinstance(resume_at, (int, float)) or time.time() < float(resume_at):
        return
    # A live turn or a Stop after the failure means the user is driving again.
    if session.get("running") or session.get("_finalized") or session.get("_turn_cancel_requested"):
        _clear_quota_resume(session)
        return
    prompt = str(session.get("_quota_resume_prompt") or "")
    meta = session.get("_quota_resume_meta") or {}
    # Switched off since it was armed: the pending resume goes too.
    if not prompt.strip() or not _quota_resume_config()[0]:
        _clear_quota_resume(session)
        return
    if not _notif_claim_turn(session):
        return  # busy — stays due, next poll retries
    claim = session.get("_notif_turn_claim")
    # Past this point the resume either dispatches or is abandoned; never left pending.
    _clear_quota_resume(session)
    if not _quota_resume_still_wanted(session, meta):
        logger.info("quota-resume for %s dropped: the session moved on since the limit", sid)
        _notif_release_turn(session)
        return
    if _ensure_active_session_slot(sid, session) is not None:
        logger.info("quota-resume for %s refused: session has another live owner", sid)
        _notif_release_turn(session)
        return
    session["_quota_resume_attempt"] = int(session.get("_quota_resume_attempt", 0) or 0) + 1
    rid = f"__quota_resume__{int(time.time() * 1000)}"
    try:
        _emit("status.update", sid, {
            "kind": "process",
            "text": f"Usage limit reset{' on ' + meta['provider'] if meta.get('provider') else ''} — resuming…",
        })
        _emit("message.start", sid)
        _run_prompt_submit(
            rid, sid, session, _quota_resume_note(prompt), display_kind="auto_continue"
        )
    except Exception as exc:
        _notif_log_failure("quota-resume dispatch failed", exc)
        # A refusing admission already released ``running`` (a user prompt may own it since): release only our claim.
        _notif_release_claim(session, claim)


def register(server) -> None:
    bind_module(globals(), server)
