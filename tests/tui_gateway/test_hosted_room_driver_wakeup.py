"""Hosted-room follow-ups must not turn a single wakeup into a loop (#136619)."""

import threading
from contextlib import nullcontext
from unittest.mock import Mock

import pytest

from tui_gateway.hosted_room_driver import HostedRoomBinding, HostedRoomRuntime


A = HostedRoomBinding(room_id="room-a", gateway_id="gateway-a", authority_epoch=1)
B = HostedRoomBinding(room_id="room-b", gateway_id="gateway-a", authority_epoch=1)


@pytest.fixture
def runtime(monkeypatch):
    driver = HostedRoomRuntime(
        store=Mock(), placement="profile", rooms=[A, B],
        rpc=Mock(), turn_lock=lambda _profile: nullcontext(),
    )
    monkeypatch.setattr(driver, "_process_room", lambda binding: None)
    return driver


def test_external_wakeup_marks_live_rooms_for_follow_up(runtime):
    runtime._room_threads[B.room_id] = threading.current_thread()
    runtime.wakeup()
    assert runtime._wake.is_set()
    assert runtime._rooms_needing_reschedule == {B.room_id}


def test_staggered_room_exits_exhaust_one_external_wakeup(runtime):
    # Drive a fixed interleaving: the supervisor refills A's slot before B exits,
    # then B's slot before A's follow-up exits. No sleeps or CPU thresholds.
    slot = threading.current_thread()
    runtime._room_threads.update({A.room_id: slot, B.room_id: slot})
    runtime.wakeup()
    for room in (A, B):
        runtime._wake.clear()
        runtime._run_room_once(room)
        assert runtime._wake.is_set()  # The originally marked pass requests a revisit.
        runtime._room_threads[room.room_id] = slot

    for room in (A, B):
        runtime._wake.clear()
        runtime._run_room_once(room)
        assert not runtime._wake.is_set()  # Neither follow-up gets to start another cycle.
    assert not runtime._rooms_needing_reschedule
