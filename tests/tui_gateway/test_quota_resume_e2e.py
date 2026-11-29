"""End-to-end: a provider quota wall arms a backend resume; nothing else does.

Exercises the real chain — classifier verdict -> turn result -> armed session
state -> poller dispatch — with the actual error payloads captured from Anthropic
and the ChatGPT/Codex backend, not hand-written approximations. The terminal
frame of the failed turn is the stock one: the resume adds nothing to it.

The gateway helpers are rebound onto ``tui_gateway.server``'s namespace at import
(method_ctx.bind_module), so they are patched and called *there*.
"""

from __future__ import annotations

import time
from typing import Any, Optional

import pytest

# Captured verbatim from a real ChatGPT/Codex 429 (request dump, account scrubbed).
CODEX_QUOTA_BODY = {
    "type": "usage_limit_reached",
    "message": "The usage limit has been reached",
    "plan_type": "prolite",
    "resets_at": 1788646607,
    "resets_in_seconds": 510651,
}
# Captured verbatim from Anthropic: an SSE error inside an HTTP 200 stream.
ANTHROPIC_OVERLOAD_BODY = {
    "type": "error",
    "error": {"details": None, "type": "overloaded_error", "message": "Overloaded"},
}


class _FakeError(Exception):
    """Provider SDK error shape that extract_api_error_context understands."""

    def __init__(self, body, message="", status_code=None):
        super().__init__(message or str(body))
        self.body = body
        self.status_code = status_code
        self.response = None


@pytest.fixture()
def server():
    import tui_gateway.server as server_mod

    return server_mod


def _session(**over) -> dict:
    import threading

    session = {"history_lock": threading.RLock(), "running": False}
    session.update(over)
    return session


# ── error context -> plan (real extractor, real payloads) ─────────────────────

def test_captured_codex_quota_payload_yields_a_deadline(monkeypatch):
    from agent.agent_runtime_helpers import extract_api_error_context
    from agent.quota_resume import SOURCE_PROVIDER_ERROR, plan_quota_resume

    # The extractor and planner must evaluate the captured absolute deadline at the same instant.
    now = 1788646607 - 3600
    monkeypatch.setattr(time, "time", lambda: now)
    ctx = extract_api_error_context(_FakeError(CODEX_QUOTA_BODY, status_code=429))
    assert ctx["reset_at"] == 1788646607

    plan = plan_quota_resume(
        failure_reason="rate_limit", error_context=ctx, provider="openai-codex",
        now=now, grace_seconds=0.0, allow_usage_api=False,
    )
    assert (plan.eligible, plan.source) == (True, SOURCE_PROVIDER_ERROR)
    assert plan.resume_at == 1788646607


def test_expired_codex_deadline_uses_relative_reset_beyond_resume_window(monkeypatch):
    from agent.agent_runtime_helpers import extract_api_error_context
    from agent.quota_resume import plan_quota_resume

    now = 1788646607 + 1
    monkeypatch.setattr(time, "time", lambda: now)
    ctx = extract_api_error_context(_FakeError(CODEX_QUOTA_BODY, status_code=429))
    assert ctx["reset_at"] == now + 510651
    plan = plan_quota_resume(
        failure_reason="rate_limit", error_context=ctx, provider="openai-codex",
        now=now, grace_seconds=0.0, allow_usage_api=False,
    )
    assert plan.resume_at == now + 510651
    assert not plan.eligible


def test_captured_anthropic_overload_payload_yields_no_plan():
    """The exact failure this feature must NOT fire on: capacity, not quota."""
    from agent.agent_runtime_helpers import extract_api_error_context
    from agent.quota_resume import plan_quota_resume

    ctx = extract_api_error_context(_FakeError(ANTHROPIC_OVERLOAD_BODY, status_code=200))
    assert "reset_at" not in ctx

    plan = plan_quota_resume(
        failure_reason="overloaded", error_context=ctx, provider="anthropic",
        allow_usage_api=False,
    )
    assert plan.eligible is False




# ── a failed turn arms a resume; its terminal frame stays the stock one ───────

PROMPT = "finish the interrupted task"
TOOL_CALL_ROW = {"role": "assistant", "content": "", "tool_calls": [
    {"id": "call-1", "type": "function", "function": {"name": "terminal", "arguments": "{}"}}]}
TOOL_RESULT_ROW = {"role": "tool", "tool_call_id": "call-1", "content": "done"}


def _agent(**over):
    from types import SimpleNamespace

    from agent.agent_runtime_helpers import extract_api_error_context

    fields = dict(
        provider="openai-codex", model="test-model", log_prefix="", _credential_pool=None,
        _flush_status_buffer=lambda: None, _summarize_api_error=lambda error: str(error),
        _emit_diagnostic_status=lambda text: None, _vprint=lambda *a, **k: None,
        _persist_session=lambda *a: None, _extract_api_error_context=extract_api_error_context,
        _persist_user_message_idx=0, context_compressor=SimpleNamespace(compression_count=0),
    )
    fields.update(over)
    return SimpleNamespace(**fields)


def _turn(result, agent, **over):
    from types import SimpleNamespace

    fields = dict(
        result=result, agent=agent, prompt_text=PROMPT,
        terminal_callback=None, receipt_committed=False, receipt_attempted=False,
        marker_key="", error_retained=False, error_detail="",
        history=[], history_version=0, compression_count=0,
    )
    fields.update(over)
    return SimpleNamespace(**fields)


def _usage_limit_turn(rows=(), *, reset_at=None, agent=None, **turn_over):
    """The terminal result the agent really returns for a ChatGPT/Codex usage limit."""
    from agent.agent_runtime_helpers import extract_api_error_context
    from agent.error_classifier import classify_api_error
    from agent.turn_recovery import max_retries_exhausted_result

    reset_at = time.time() + 1800 if reset_at is None else reset_at
    agent = agent or _agent()
    error = _FakeError({**CODEX_QUOTA_BODY, "resets_at": reset_at}, status_code=429)
    assert extract_api_error_context(error)["reset_at"] == reset_at
    classified = classify_api_error(error, provider="openai-codex", model="test-model")
    messages = [{"role": "user", "content": PROMPT}, *rows]
    result = max_retries_exhausted_result(
        agent, error, classified, attempts=3, is_rate_limited=True,
        error_msg=str(error).lower(), api_kwargs=None, api_messages=[], messages=messages,
        conversation_history=None, api_call_count=3, approx_tokens=0,
        provider=agent.provider, base_url="https://chatgpt.com/backend-api", model=agent.model,
    )
    return _turn(result, agent, **turn_over), reset_at


def _quiet(server, monkeypatch, enabled=True):
    monkeypatch.setattr(server, "_quota_resume_config", lambda: (enabled, 2))
    # Building the frame validates it: everything this feature emits is a stock event shape.
    monkeypatch.setattr(server, "_emit", lambda event, sid, payload=None: bool(server._event_frame(event, sid, payload)))


def test_usage_limit_arms_a_resume_and_leaves_the_terminal_frame_alone(server, monkeypatch):
    _quiet(server, monkeypatch)
    monkeypatch.setattr(server, "_get_usage", lambda agent: {})
    monkeypatch.setattr(server, "render_message", lambda text, cols: None)
    turn, reset_at = _usage_limit_turn()
    assert turn.result["failure_reason"] == "rate_limit"
    assert turn.result["failure_resets_at"] == pytest.approx(reset_at)
    assert "quota_resume" not in turn.result

    session = _session()
    payload, _, status = server._complete_turn_payload(session, turn, None, 80)
    assert status == "error"
    wire = server._event_frame("message.complete", "quota-test", payload)["params"]["payload"]
    assert not [key for key in wire if "quota" in key or "resume" in key or key == "failure_reason"]
    assert "_quota_resume_at" not in session  # building the frame arms nothing

    assert server._arm_quota_resume_after_turn("quota-test", session, turn) is True
    assert session["_quota_resume_prompt"] == PROMPT
    assert session["_quota_resume_at"] == pytest.approx(reset_at + 45)
    assert session["_quota_resume_meta"]["anchor"] == PROMPT
    assert session["_quota_resume_meta"]["route"] == ["test-model", "openai-codex"]


@pytest.mark.parametrize("rows", [
    [TOOL_CALL_ROW, TOOL_RESULT_ROW],
    [TOOL_CALL_ROW],
    [TOOL_RESULT_ROW],
    [TOOL_CALL_ROW, TOOL_RESULT_ROW, {"role": "assistant", "content": "half an answer"}],
], ids=["call-and-result", "call-only", "result-only", "tools-then-text"])
def test_a_turn_that_already_ran_tools_is_never_armed(server, monkeypatch, rows):
    """No unattended second run of side effects: such a turn keeps the manual Retry."""
    _quiet(server, monkeypatch)
    turn, _ = _usage_limit_turn(rows)
    session = _session()
    assert server._arm_quota_resume_after_turn("sid-1", session, turn) is False
    assert "_quota_resume_at" not in session


@pytest.mark.parametrize("agent_over, turn_over", [
    ({"_persist_user_message_idx": None}, {}),
    ({"_persist_user_message_idx": 5}, {}),
    ({"_persist_user_message_idx": True}, {}),
    ({}, {"compression_count": None}),
    ({}, {"compression_count": 3}),
], ids=["no-cursor", "cursor-out-of-range", "cursor-not-an-index", "no-compaction-count", "compacted-mid-turn"])
def test_a_turn_whose_rows_cannot_be_addressed_is_never_armed(server, monkeypatch, agent_over, turn_over):
    """Unknown is treated as "tools may have run"."""
    _quiet(server, monkeypatch)
    turn, _ = _usage_limit_turn(agent=_agent(**agent_over), **turn_over)
    session = _session()
    assert server._arm_quota_resume_after_turn("sid-1", session, turn) is False
    assert "_quota_resume_at" not in session


def test_cursor_on_another_row_is_never_armed(server, monkeypatch):
    _quiet(server, monkeypatch)
    turn, _ = _usage_limit_turn([{"role": "assistant", "content": "text"}], agent=_agent(_persist_user_message_idx=1))
    assert server._arm_quota_resume_after_turn("sid-1", _session(), turn) is False


@pytest.mark.parametrize("reason", ["overloaded", "billing", "upstream_rate_limit", "auth", "timeout", ""])
def test_only_a_usage_limit_is_armed(server, monkeypatch, reason):
    """A reset time on any other failure is not a promise that waiting helps."""
    import agent.quota_resume as quota_resume

    _quiet(server, monkeypatch)
    monkeypatch.setattr(quota_resume, "plan_quota_resume", lambda **kw: pytest.fail("looked up a deadline"))
    result = {"failed": True, "failure_reason": reason, "failure_resets_at": time.time() + 600,
              "messages": [{"role": "user", "content": PROMPT}]}
    session = _session()
    assert server._arm_quota_resume_after_turn("sid-1", session, _turn(result, _agent())) is False
    assert "_quota_resume_at" not in session


def test_a_usage_limit_without_a_reported_reset_is_not_armed(server, monkeypatch):
    _quiet(server, monkeypatch)
    result = {"failed": True, "failure_reason": "rate_limit", "messages": [{"role": "user", "content": PROMPT}]}
    session = _session()
    assert server._arm_quota_resume_after_turn("sid-1", session, _turn(result, _agent(provider="custom"))) is False
    assert "_quota_resume_at" not in session


def test_a_used_up_free_allowance_is_never_armed(server, monkeypatch):
    """Its soonest reset is no promise, whatever the credential pool reports."""
    from types import SimpleNamespace

    _quiet(server, monkeypatch)
    pool = SimpleNamespace(next_available_at=lambda: time.time() + 600)
    result = {"failed": True, "failure_reason": "rate_limit", "messages": [{"role": "user", "content": PROMPT}]}
    session = _session()
    assert server._arm_quota_resume_after_turn("sid-1", session, _turn(result, _agent(_credential_pool=pool))) is True
    result["free_tier"] = {"kind": "rate_limited", "message": ""}
    session = _session()
    assert server._arm_quota_resume_after_turn("sid-1", session, _turn(result, _agent(_credential_pool=pool))) is False
    assert "_quota_resume_at" not in session


def test_switched_off_arms_nothing_and_looks_nothing_up(server, monkeypatch):
    import agent.quota_resume as quota_resume

    _quiet(server, monkeypatch, enabled=False)
    monkeypatch.setattr(quota_resume, "plan_quota_resume", lambda **kw: pytest.fail("looked up a deadline"))
    turn, _ = _usage_limit_turn()
    session = _session()
    assert server._arm_quota_resume_after_turn("sid-1", session, turn) is False
    assert "_quota_resume_at" not in session


def test_arming_never_raises_on_a_broken_turn_record(server, monkeypatch):
    _quiet(server, monkeypatch)
    assert server._arm_quota_resume_after_turn("sid-1", _session(), object()) is False


# ── arming ────────────────────────────────────────────────────────────────────

def test_arm_stores_due_time_and_prompt(server, monkeypatch):
    _quiet(server, monkeypatch)
    session = _session()
    resume_at = time.time() + 600

    armed = server._arm_quota_resume(
        "sid-1", session,
        {"eligible": True, "resume_at": resume_at, "source": "provider_error", "provider": "anthropic"},
        "finish the migration",
    )
    assert armed is True
    assert session["_quota_resume_at"] == resume_at
    assert session["_quota_resume_prompt"] == "finish the migration"


@pytest.mark.parametrize(
    "plan, prompt, reason",
    [
        ({"eligible": False, "resume_at": time.time() + 600}, "p", "ineligible plan"),
        ({"eligible": True}, "p", "no resume_at"),
        ({"eligible": True, "resume_at": time.time() + 600}, "   ", "empty prompt"),
        ({"eligible": True, "resume_at": "later"}, "p", "non-numeric resume_at"),
        ({"eligible": True, "resume_at": True}, "p", "boolean resume_at"),
    ],
)
def test_arm_refuses_unusable_input(server, monkeypatch, plan, prompt, reason):
    _quiet(server, monkeypatch)
    session = _session()
    assert server._arm_quota_resume("sid-1", session, plan, prompt) is False, reason
    assert "_quota_resume_at" not in session


def test_arm_respects_disabled_config(server, monkeypatch):
    _quiet(server, monkeypatch, enabled=False)
    session = _session()
    assert server._arm_quota_resume(
        "sid-1", session, {"eligible": True, "resume_at": time.time() + 60}, "p") is False


def test_arm_refuses_hosted_room_session(server, monkeypatch):
    """Hosted rooms recover through their own durable lease machine."""
    _quiet(server, monkeypatch)
    session = _session(source="bot_room")
    assert server._arm_quota_resume(
        "sid-1", session, {"eligible": True, "resume_at": time.time() + 60}, "p") is False


def test_arm_stops_after_max_attempts(server, monkeypatch):
    _quiet(server, monkeypatch)
    session = _session(_quota_resume_attempt=2)
    assert server._arm_quota_resume(
        "sid-1", session, {"eligible": True, "resume_at": time.time() + 60}, "p") is False


# ── firing ────────────────────────────────────────────────────────────────────

def _capture_submit(server, monkeypatch) -> list:
    submitted: list = []
    _quiet(server, monkeypatch)
    monkeypatch.setattr(server, "_ensure_active_session_slot", lambda sid, s: None)
    monkeypatch.setattr(
        server, "_run_prompt_submit",
        lambda rid, sid, session, text, **kw: submitted.append({"text": text, **kw}))
    return submitted


def _due_session(prompt="p", **over) -> dict:
    """A session whose usage-limit turn (``prompt``) is due for its resume."""
    from types import SimpleNamespace

    session = _session(
        agent=SimpleNamespace(model="test-model", provider="anthropic"),
        history=[{"role": "user", "content": "earlier"}, {"role": "assistant", "content": "ok"},
                 {"role": "user", "content": prompt}],
        _quota_resume_at=time.time() - 1, _quota_resume_prompt=prompt,
        _quota_resume_meta={"provider": "anthropic", "anchor": prompt, "route": ["test-model", "anthropic"]},
    )
    session.update(over)
    return session


def test_fires_when_due_and_carries_the_original_prompt(server, monkeypatch):
    submitted = _capture_submit(server, monkeypatch)
    session = _due_session("rerun the failing suite")
    server._maybe_fire_quota_resume("sid-1", session)

    assert len(submitted) == 1
    assert "rerun the failing suite" in submitted[0]["text"]
    assert submitted[0]["display_kind"] == "auto_continue"
    # Pending state is consumed exactly once.
    assert "_quota_resume_at" not in session
    assert session["_quota_resume_attempt"] == 1


def test_does_not_fire_before_the_deadline(server, monkeypatch):
    submitted = _capture_submit(server, monkeypatch)
    session = _due_session("later", _quota_resume_at=time.time() + 600)
    server._maybe_fire_quota_resume("sid-1", session)
    assert submitted == []
    assert session["_quota_resume_at"]  # still armed


def test_running_session_cancels_the_pending_resume(server, monkeypatch):
    """A live turn means the user is driving; the stale resume is dropped."""
    submitted = _capture_submit(server, monkeypatch)
    session = _due_session(running=True)
    server._maybe_fire_quota_resume("sid-1", session)
    assert submitted == []
    assert "_quota_resume_at" not in session


def test_finalized_session_never_fires(server, monkeypatch):
    submitted = _capture_submit(server, monkeypatch)
    session = _due_session(_finalized=True)
    server._maybe_fire_quota_resume("sid-1", session)
    assert submitted == []


def test_foreign_owner_defers_and_releases(server, monkeypatch):
    """A sibling backend on the same HERMES_HOME owns the session — never double-write."""
    submitted = _capture_submit(server, monkeypatch)
    monkeypatch.setattr(server, "_ensure_active_session_slot", lambda sid, s: {"owner": "other"})
    session = _due_session()
    server._maybe_fire_quota_resume("sid-1", session)
    assert submitted == []
    assert session["running"] is False  # released, not wedged


def test_unarmed_session_is_a_no_op(server, monkeypatch):
    submitted = _capture_submit(server, monkeypatch)
    server._maybe_fire_quota_resume("sid-1", _session())
    assert submitted == []


def test_dispatch_failure_releases_the_turn(server, monkeypatch):
    _quiet(server, monkeypatch)
    monkeypatch.setattr(server, "_ensure_active_session_slot", lambda sid, s: None)

    def _boom(*a, **k):
        raise RuntimeError("submit exploded")

    monkeypatch.setattr(server, "_run_prompt_submit", _boom)
    session = _due_session()
    server._maybe_fire_quota_resume("sid-1", session)
    assert session["running"] is False  # not left claimed forever


# ── cancellation ──────────────────────────────────────────────────────────────

def _moved_on_cases():
    from types import SimpleNamespace

    prompt = {"role": "user", "content": "p"}
    return [
        ("a newer prompt", {"history": [prompt, {"role": "assistant", "content": "x"}, {"role": "user", "content": "q"}]}),
        ("a tool result since", {"history": [prompt, TOOL_RESULT_ROW]}),
        ("a tool call since", {"history": [prompt, TOOL_CALL_ROW]}),
        ("history undone", {"history": []}),
        ("no history", {"history": None}),
        ("model changed", {"agent": SimpleNamespace(model="other-model", provider="anthropic")}),
        ("provider changed", {"agent": SimpleNamespace(model="test-model", provider="openrouter")}),
        ("agent gone", {"agent": None}),
        ("model switch queued", {"pending_model_switch": {"raw": "other-model"}}),
        ("armed without a turn guard", {"_quota_resume_meta": {"provider": "anthropic"}}),
    ]


@pytest.mark.parametrize("why, over", _moved_on_cases(), ids=[case[0] for case in _moved_on_cases()])
def test_due_resume_is_dropped_when_the_session_moved_on(server, monkeypatch, why, over):
    submitted = _capture_submit(server, monkeypatch)
    session = _due_session(**over)
    server._maybe_fire_quota_resume("sid-1", session)
    assert submitted == [], why
    assert "_quota_resume_at" not in session  # dropped for good, never retried
    assert session["running"] is False
    assert "_quota_resume_attempt" not in session


def test_switched_off_while_waiting_drops_the_resume(server, monkeypatch):
    submitted = _capture_submit(server, monkeypatch)
    monkeypatch.setattr(server, "_quota_resume_config", lambda: (False, 2))
    session = _due_session()
    server._maybe_fire_quota_resume("sid-1", session)
    assert submitted == []
    assert "_quota_resume_at" not in session


def test_a_new_prompt_cancels_the_pending_resume(server):
    """Any admitted turn takes the session back, long before the deadline."""
    import contextlib
    import contextvars
    import logging
    import threading

    from tui_gateway import prompt_turn
    from tui_gateway.method_ctx import rebind
    from tui_gateway.session_lifecycle import _start_session_work

    agent = _agent(session_id="chat")
    session = _due_session(agent=agent, session_key="chat", running=True, _quota_resume_at=time.time() + 3600)
    noop = lambda *args, **kwargs: None
    submit = rebind(prompt_turn._run_prompt_submit, {
        "threading": threading, "time": time, "logger": logging.getLogger(__name__),
        "_start_session_work": _start_session_work,
        "_sessions_lock": threading.RLock(), "_sessions": {},
        "_admit_prompt_turn": lambda *args, **kwargs: ([], agent),
        "_session_profile_runtime_scope": lambda session: contextlib.nullcontext(),
        "_emit": noop, "bind_transport": noop, "reset_transport": noop,
        "_current_runtime_session_record": contextvars.ContextVar("quota_resume_turn"),
        "_TurnRun": prompt_turn._TurnRun,
        "_record_turn_marker": lambda *args, **kwargs: "marker",
        "_prepare_turn_input": lambda *args: None,
        "_release_turn_scopes": noop, "_post_turn_housekeeping": noop,
        "_clear_inflight_turn": noop, "_release_hosted_room_turn_slot": noop,
        "_retire_turn_marker": noop, "_emit_settled_session_info": noop,
        "_routing_provenance_db": lambda _session: contextlib.nullcontext(None),
        "_persistence_for": lambda _db: contextlib.nullcontext(None),
        "_reopen_routed_session_row": noop, "_ensure_session_db_row": noop,
        "_clear_quota_resume": server._clear_quota_resume,
    })
    assert submit(None, "live", session, "something else instead")
    session["_run_thread"].join(timeout=5)
    for key in ("_quota_resume_at", "_quota_resume_prompt", "_quota_resume_meta"):
        assert key not in session


def test_a_model_switch_cancels_the_pending_resume(server, monkeypatch):
    from types import SimpleNamespace

    result = SimpleNamespace(
        success=True, new_model="new/model", target_provider="nous", base_url="", api_key="key",
        api_mode="chat_completions", warning_message="", model_info=None, error_message="",
        runtime_capabilities=None)
    monkeypatch.setattr("hermes_cli.model_switch.switch_model", lambda **_kw: result)
    monkeypatch.setattr("hermes_cli.model_switch.persist_model_selection", lambda _r: None)
    monkeypatch.setattr("hermes_cli.model_cost_guard.expensive_model_warning", lambda *a, **k: None)
    for name in ("_restart_slash_worker", "_persist_live_session_runtime", "_persist_live_session_system_prompt",
                 "_append_model_switch_marker", "_emit_session_info", "_write_config_key"):
        monkeypatch.setattr(server, name, lambda *a, **k: None)
    agent = SimpleNamespace(
        model="test-model", provider="anthropic", base_url="", api_key="", api_mode="",
        reasoning_config=None, switch_model=lambda **_kw: None)
    session = _due_session(agent=agent, _quota_resume_at=time.time() + 3600)

    out = server._apply_model_switch("sid", session, "new/model --provider nous --session")

    assert out["value"] == "new/model"
    for key in ("_quota_resume_at", "_quota_resume_prompt", "_quota_resume_meta"):
        assert key not in session


def test_clear_removes_all_pending_state(server):
    session = _session(
        _quota_resume_at=1.0, _quota_resume_prompt="p", _quota_resume_meta={"provider": "x"})
    server._clear_quota_resume(session)
    for key in ("_quota_resume_at", "_quota_resume_prompt", "_quota_resume_meta"):
        assert key not in session
    server._clear_quota_resume(None)  # tolerated: callers clear on paths that must not raise


def test_config_defaults_expose_a_settings_toggle():
    """Desktop Settings renders booleans from DEFAULT_CONFIG; the toggle must exist."""
    from hermes_cli.config_defaults import DEFAULT_CONFIG

    cfg = DEFAULT_CONFIG["desktop"]["quota_resume"]
    assert cfg["enabled"] is True
    assert isinstance(cfg["max_attempts"], int)
