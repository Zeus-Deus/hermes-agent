"""READY waits only for work somebody is owed.

Desktop shows its chat list once the gateway is READY. Two boot waits held READY on every start: the
settle pause before lifecycle sends, with nothing to send, and the turn-machinery warm-up (#99373), with
no turn to run. The sends still settle first, and no turn or inbound message runs on cold machinery.
"""
from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

import gateway.run as gateway_run
from gateway.platforms.base import MessageEvent, MessageType
from tests.gateway.restart_test_helpers import make_restart_runner, make_restart_source
from tests.waiting import async_wait_until


def _boot_runner(monkeypatch, *, claimed=(), restart_notice=False, planned_notice=False, db_error=None):
    runner, adapter = make_restart_runner()
    runner._startup_restore_in_progress = True
    runner._startup_restore_queue = []
    runner._startup_restore_tasks = []
    runner._session_db_init_error = db_error
    runner._start_post_connect_services = AsyncMock()
    runner._claim_pending_obligations = AsyncMock(return_value=list(claimed))
    runner._send_restart_notification = AsyncMock()
    runner._replay_pending_planned_restart_notification = AsyncMock()
    runner._redeliver_claimed_obligations = AsyncMock(return_value=0)
    runner._schedule_resume_pending_sessions = lambda platform=None: 0
    runner._send_session_db_warning_notifications = AsyncMock()
    monkeypatch.setattr(gateway_run, "_restart_notification_pending", lambda: restart_notice)
    monkeypatch.setattr(gateway_run, "_planned_restart_notification_pending", lambda: planned_notice)
    monkeypatch.setattr("gateway.shutdown_flush.recover_gateway_pending", lambda runner: 0)
    monkeypatch.setattr("gateway.run_runtime.recover_gateway_native_sessions", AsyncMock())
    monkeypatch.setattr("gateway.cron_store_notices.install_cron_store_notices", lambda *a: None)
    monkeypatch.setattr("hermes_cli.mem_trim.freeze_boot_heap", lambda **k: None)
    return runner, adapter


@pytest.mark.asyncio
@pytest.mark.parametrize("owed, pauses", [
    ({}, 0),
    ({"restart_notice": True}, 1),
    ({"planned_notice": True}, 1),
    ({"claimed": [{"obligation_id": "o-1"}]}, 1),
    ({"db_error": "database is locked"}, 1),
])
async def test_boot_pauses_for_fresh_adapters_only_before_a_send(monkeypatch, owed, pauses):
    runner, _adapter = _boot_runner(monkeypatch, **owed)
    order: list[str] = []
    real_sleep = asyncio.sleep

    async def recorded(secs, *args):
        if secs >= 0.5:
            order.append("pause")
            secs = 0
        await real_sleep(secs, *args)

    runner._send_restart_notification.side_effect = lambda: order.append("send")
    monkeypatch.setattr("gateway.run_startup.asyncio.sleep", recorded)

    await asyncio.wait_for(runner._start_finish_wiring(1), timeout=10)

    assert order == ["pause"] * pauses + ["send"]


@pytest.mark.asyncio
async def test_ready_does_not_wait_for_the_warmup_but_inbound_still_does(monkeypatch):
    runner, adapter = _boot_runner(monkeypatch)
    warm = asyncio.Event()
    runner._startup_warmup_task = asyncio.create_task(warm.wait())
    handled: list[str] = []

    async def handle(event):
        handled.append(event.text)

    adapter.handle_message = handle

    await asyncio.wait_for(runner._start_finish_wiring(0), timeout=10)

    early = MessageEvent(text="early-bird", message_type=MessageType.TEXT,
                         source=make_restart_source(chat_id="fresh-boot-chat"))
    assert await runner._handle_message(early) is None
    assert runner._startup_restore_queue == [early]
    assert handled == []

    warm.set()
    await async_wait_until(lambda: not runner._startup_restore_in_progress)
    assert handled == ["early-bird"]


@pytest.mark.asyncio
async def test_a_turn_claimed_before_the_warmup_ends_waits_for_it(monkeypatch):
    from gateway import session_ingress
    warm = asyncio.Event()
    runner, _adapter = make_restart_runner()
    runner._startup_warmup_task = asyncio.create_task(warm.wait())
    ran: list[str] = []

    async def claimed(authority, ref, row):
        ran.append(row["admission_id"])
        return "done"

    monkeypatch.setattr(session_ingress, "_execute_claimed", claimed)
    turn = asyncio.create_task(session_ingress.execute_admission(
        SimpleNamespace(runner=runner), SimpleNamespace(session_id="s-1"), {"admission_id": "a-1"}))
    for _ in range(5):
        await asyncio.sleep(0)
    assert ran == []

    warm.set()
    assert await asyncio.wait_for(turn, timeout=10) == "done"
    assert ran == ["a-1"]


@pytest.mark.asyncio
@pytest.mark.parametrize("verb, params", [
    ("background", {"text": "hi"}), ("btw", {"text": "hi"}), ("preview_restart", {"url": "http://127.0.0.1:1"})])
async def test_a_side_agent_waits_for_the_warmup_too(monkeypatch, verb, params):
    """/bg, /btw and the preview restart build an agent beside the FIFO, so they hold on their own."""
    from gateway import session_tui_side as side
    warm = asyncio.Event()
    runner, _adapter = make_restart_runner()
    runner._startup_warmup_task = asyncio.create_task(warm.wait())
    authority = SimpleNamespace(runner=runner, agent=lambda ref: None)
    spawned: list[str] = []
    monkeypatch.setattr(side, "_admit", lambda *a, **k: (SimpleNamespace(), SimpleNamespace(), "hi", "task-1"))
    monkeypatch.setattr(side, "_side_text", AsyncMock(return_value="hi"))
    monkeypatch.setattr(side, "_side_files", AsyncMock(return_value=[]))
    monkeypatch.setattr("gateway.session_local_recovery.transcript_target", lambda *a: "s-1")
    monkeypatch.setattr(side, "_spawn", lambda *a, **k: spawned.append(a[2]) or {"task_id": a[2]})

    call = asyncio.create_task(getattr(side, verb)(
        SimpleNamespace(authority=authority), SimpleNamespace(session_id="s-1"), params))
    for _ in range(5):
        await asyncio.sleep(0)
    assert spawned == []

    warm.set()
    assert (await asyncio.wait_for(call, timeout=10))["task_id"] == "task-1"


@pytest.mark.asyncio
@pytest.mark.parametrize("trigger", ["turn", "inbound", "hold over"])
async def test_a_held_back_warmup_starts_when_it_is_needed(monkeypatch, trigger):
    """A Desktop gateway keeps the warm-up off the CPU while the chat list loads, never past a need."""
    from gateway.session_runtime_workers import await_boot_warmup
    runner, adapter = _boot_runner(monkeypatch)
    adapter.handle_message = AsyncMock()
    runner._sdk_warmup_delay_secs = 0.05 if trigger == "hold over" else 60.0
    started: list[str] = []
    monkeypatch.setattr(gateway_run, "_warm_turn_machinery_sync", lambda: started.append("warm") or 1)
    monkeypatch.setattr("agent.turn_preload.finish_boot_warmup_after", AsyncMock())

    runner._start_startup_warmup()
    await asyncio.wait_for(runner._start_finish_wiring(0), timeout=10)
    if trigger != "hold over":
        assert started == []
    if trigger == "turn":
        await asyncio.wait_for(await_boot_warmup(runner), timeout=10)
        assert started == ["warm"]
    elif trigger == "inbound":
        await runner._handle_message(MessageEvent(
            text="early-bird", message_type=MessageType.TEXT, source=make_restart_source(chat_id="c-1")))

    await async_wait_until(lambda: not runner._startup_restore_in_progress)
    assert started == ["warm"]
    assert adapter.handle_message.await_count == (trigger == "inbound")
