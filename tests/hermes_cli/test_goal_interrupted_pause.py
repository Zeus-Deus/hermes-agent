"""A goal whose turn died with its process stays recoverable.

Left ``active`` it is neither running nor resumable: nothing drives the loop and
no surface offers a resume for a goal that claims to be working. It is parked
instead as an ordinary pause with a recognisable reason, so every reader of the
goal row and every client already knows the state and its resume. Because nobody
chose that pause, resuming keeps the turns already spent and a user message
picks the goal back up, exactly as it would have while the goal was active.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

# The stored reason is wire: clients tell this pause apart by its "interrupted: " prefix.
INTERRUPTED = "interrupted: the app or its backend stopped before the turn could finish"


@pytest.fixture
def hermes_home(tmp_path, monkeypatch):
    """Isolated HERMES_HOME so SessionDB.state_meta writes stay in the temp dir."""
    home = tmp_path / ".hermes"
    home.mkdir()
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    monkeypatch.setenv("HERMES_HOME", str(home))

    from hermes_cli.goals import manager as goals

    goals._DB_CACHE.clear()
    yield home
    goals._DB_CACHE.clear()


def _manager(session_id, goal="ship the crash-resume feature"):
    from hermes_cli.goals import GoalManager

    mgr = GoalManager(session_id=session_id)
    mgr.set(goal)
    return mgr


def _stored_row(session_id):
    from hermes_cli.goals import manager as goals

    return json.loads(goals._get_session_db().state_meta.get(goals._meta_key(session_id)))


def test_interruption_parks_an_active_goal_as_an_ordinary_pause(hermes_home):
    from hermes_cli.goals import load_goal

    mgr = _manager("interrupt-parks")
    mgr.state.turns_used = 7
    mgr._save()

    assert mgr.mark_interrupted() is not None

    # The reload proves the durable row, not just the in-memory object.
    persisted = load_goal("interrupt-parks")
    assert (persisted.status, persisted.paused_reason) == ("paused", INTERRUPTED)
    assert persisted.turns_used == 7
    assert mgr.is_interrupted()
    assert "interrupted" in mgr.status_line()


def test_interrupted_row_stores_nothing_an_older_reader_does_not_know(hermes_home):
    """The interruption lives in existing fields with existing kinds of value: same keys
    as any other goal row, and a status every reader already handles."""
    plain = _manager("row-plain")
    plain.pause()
    parked = _manager("row-interrupted")
    parked.mark_interrupted()

    assert _stored_row("row-interrupted").keys() == _stored_row("row-plain").keys()
    assert _stored_row("row-interrupted")["status"] == "paused"
    assert isinstance(_stored_row("row-interrupted")["paused_reason"], str)


def test_resume_after_an_interruption_keeps_the_turns_already_spent(hermes_home):
    from hermes_cli.goal_command import dispatch_goal_command
    from hermes_cli.goals import load_goal

    mgr = _manager("interrupt-resume")
    mgr.state.turns_used = 7
    mgr.pause(reason=INTERRUPTED)

    result = dispatch_goal_command(mgr, "resume", authorize_gate=lambda: None)

    assert not result.error
    assert result.prompt == mgr.next_continuation_prompt()
    assert mgr.state.goal in result.output
    assert f"{mgr.state.max_turns - 7} more turns" in result.output
    persisted = load_goal("interrupt-resume")
    assert (persisted.status, persisted.paused_reason, persisted.turns_used) == ("active", None, 7)


def test_explicit_continue_after_interruption_starts_the_requested_round(hermes_home):
    from hermes_cli.goal_command import dispatch_goal_command

    mgr = _manager("interrupt-new-round")
    mgr.state.turns_used = 7
    previous_round = mgr.state.round
    mgr.mark_interrupted()
    result = dispatch_goal_command(mgr, "continue 12", authorize_gate=lambda: None)
    assert not result.error and result.prompt
    assert (mgr.state.max_turns, mgr.state.turns_used, mgr.state.round) == (12, 0, previous_round + 1)


def test_resume_of_a_deliberate_pause_keeps_remaining_budget(hermes_home):
    from hermes_cli.goals import load_goal

    mgr = _manager("deliberate-resume")
    mgr.state.turns_used = 7
    mgr.pause(reason="user-paused")

    mgr.resume()

    assert load_goal("deliberate-resume").turns_used == 7


def test_interrupted_goal_with_no_budget_left_resumes_with_a_fresh_one(hermes_home):
    from hermes_cli.goals import load_goal

    mgr = _manager("interrupt-exhausted")
    mgr.state.turns_used = mgr.state.max_turns
    mgr.mark_interrupted()

    mgr.resume()

    persisted = load_goal("interrupt-exhausted")
    assert (persisted.status, persisted.turns_used) == ("active", 0)


def test_user_message_picks_an_interrupted_goal_back_up(hermes_home):
    """While it was active the next user message carried the goal on; parking it must not
    turn that message into a plain prompt with no judge behind it."""
    from hermes_cli.goals import load_goal

    mgr = _manager("interrupt-user-input")
    mgr.state.turns_used = 5
    mgr.pause(reason=INTERRUPTED)

    assert mgr.resume_for_user_input() is True

    persisted = load_goal("interrupt-user-input")
    assert (persisted.status, persisted.paused_reason, persisted.turns_used) == ("active", None, 5)


def test_user_message_preserves_an_exhausted_interrupted_round(hermes_home):
    mgr = _manager("interrupt-user-input-exhausted")
    mgr.state.turns_used = mgr.state.max_turns
    before = (mgr.state.turns_used, mgr.state.round)
    mgr.mark_interrupted()

    assert mgr.resume_for_user_input() is True
    assert (mgr.state.turns_used, mgr.state.round) == before


@pytest.mark.parametrize("reason, verdict", [
    ("user-paused", None),
    ("judged unachievable: no such repository", "blocked"),
    ("waiting on you: sign in", "needs_user"),
])
def test_user_message_leaves_other_pauses_to_their_own_rules(hermes_home, reason, verdict):
    from hermes_cli.goals import load_goal

    mgr = _manager("other-pause")
    mgr.state.last_verdict = verdict
    mgr.pause(reason=reason)

    assert mgr.resume_for_user_input() is False
    assert mgr.judges_after_turn() is (verdict == "needs_user")
    assert load_goal("other-pause").paused_reason == reason


@pytest.mark.parametrize("prior", ["paused", "cleared", "done"])
def test_only_an_active_goal_can_be_interrupted(hermes_home, prior):
    from hermes_cli.goals import GoalManager, load_goal

    mgr = _manager(f"interrupt-{prior}")
    if prior == "paused":
        mgr.pause(reason="user-paused")
    elif prior == "cleared":
        mgr.clear()
        mgr = GoalManager(session_id=f"interrupt-{prior}")
    else:
        mgr.mark_done("finished")
    before = load_goal(f"interrupt-{prior}").to_json()

    assert mgr.mark_interrupted() is None
    assert load_goal(f"interrupt-{prior}").to_json() == before
    assert GoalManager(session_id="never-set").mark_interrupted() is None


def test_goal_parked_on_a_live_wait_is_not_interrupted(hermes_home):
    """A goal waiting on a timer was not mid-work; its barrier still owns the wake-up."""
    from hermes_cli.goals import load_goal

    mgr = _manager("interrupt-waiting")
    mgr.wait_for_seconds(600, reason="cooldown")

    assert mgr.mark_interrupted() is None

    persisted = load_goal("interrupt-waiting")
    assert persisted.status == "active"
    assert persisted.waiting_until > 0


def test_resumed_goal_keeps_contract_subgoals_and_gate_retry_state(hermes_home, monkeypatch):
    from dataclasses import replace

    from hermes_cli.goal_command import dispatch_goal_command
    from hermes_cli.goals import GoalContract, load_goal

    mgr = _manager("interrupt-contract")
    mgr.set_contract(GoalContract(outcome="Ship safely", verification="Tests pass"))
    mgr.add_subgoal("Keep upstream aliases")
    gate = mgr.add_gate("exit 5")
    gate.attempts = 2
    gate.max_retries = 4
    gate.last_exit_code = 5
    gate.last_output_tail = "Needs another repair"
    mgr.state.turns_used = 7
    mgr._save()
    before = load_goal(mgr.session_id)
    mgr.mark_interrupted()

    resumed_at = before.created_at + 60.0
    monkeypatch.setattr("time.time", lambda: resumed_at)
    result = dispatch_goal_command(mgr, "resume", authorize_gate=lambda: "not authorized")

    persisted = load_goal(mgr.session_id)
    assert result.prompt and "Tests pass" in result.prompt and "Keep upstream aliases" in result.prompt
    # A user resume invalidates old continuations but keeps the remaining budget and gate state.
    expected = replace(before, round=before.round + 1, resumed_at=resumed_at)
    assert persisted.to_json() == expected.to_json()


def test_resumed_goal_still_requires_real_quality_gates(hermes_home, monkeypatch, tmp_path):
    from hermes_cli.goal_command import dispatch_goal_command
    from hermes_cli.goals import load_goal

    monkeypatch.chdir(tmp_path)
    mgr = _manager("interrupt-gate-enforcement")
    mgr.add_gate("exit 5")
    mgr.state.turns_used = 7
    mgr.mark_interrupted()

    assert dispatch_goal_command(mgr, "resume", authorize_gate=lambda: None).prompt
    decision = mgr.evaluate_after_turn("I think it is done")

    persisted = load_goal(mgr.session_id)
    assert decision["verdict"] == "gate_failed"
    assert persisted.status == "active"
    assert persisted.turns_used == 8
    assert persisted.gates[0].attempts == 1
    assert persisted.gates[0].last_exit_code == 5
