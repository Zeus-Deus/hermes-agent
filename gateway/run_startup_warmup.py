"""The boot turn-machinery warm-up of GatewayRunner: when it starts, and who waits for it.

Split out of ``gateway/run_startup.py``; ``gateway.run`` internals are imported lazily (import cycle).
"""

from __future__ import annotations

import asyncio
import logging
import time
from contextlib import suppress
from contextvars import copy_context
from typing import TYPE_CHECKING, Any, Optional

from gateway.run_shutdown import _log_suppressed

# Log-record parity with the origin module.
logger = logging.getLogger("gateway.run")


class GatewayStartupWarmupMixin:
    """Starts, holds back and awaits the boot warm-up (#99373)."""

    _sdk_warmup_task: Optional[asyncio.Future] = None  # best-effort SDK warm-up, retained; the gate never awaits it
    _sdk_warmup_delay_secs = 0.0  # run_bootstrap.SDK_WARMUP_DELAY_SECS on a Desktop or service gateway
    _warmup_wanted: Optional[asyncio.Event] = None  # set = the held-back boot warm-up may start; None = never held

    if TYPE_CHECKING:
        config: Any
        _startup_warmup_task: Optional[asyncio.Future]
        _wait_bounded_or_release: Any
        _finish_startup_restore: Any

    def _start_startup_warmup(self) -> None:
        """Kick off the boot turn-machinery warm-up so it overlaps the network-bound platform
        connects; ``_finish_startup_restore`` awaits it (bounded)."""
        from gateway.run import _startup_warmup_timeout_secs
        if _startup_warmup_timeout_secs() <= 0:
            self._startup_warmup_task = None
            return
        # A Desktop or service gateway leaves the boot and the client's first reads the CPU: its warm-up
        # starts with the first turn or inbound message, else shortly after READY.
        self._warmup_wanted = asyncio.Event() if self._sdk_warmup_delay_secs > 0 else None
        self._startup_warmup_task = asyncio.ensure_future(self._warm_turn_prerequisites())

    def _want_startup_warmup(self) -> None:
        if self._warmup_wanted is not None:
            self._warmup_wanted.set()

    async def _finish_startup_restore_after_hold(self) -> None:
        """The restore gate when only the warm-up is left: give the client's first reads a head start."""
        if self._warmup_wanted is not None:
            with suppress(asyncio.TimeoutError):
                await asyncio.wait_for(self._warmup_wanted.wait(), self._sdk_warmup_delay_secs)
        await self._finish_startup_restore()

    async def _run_boot_probe_in_launch_scope(self, fn):
        """Run a boot probe on the default executor, under the LAUNCH profile's scope when multiplexing (the
        ``_discover_gateway_mcp_tools`` shape): probes read profile-scoped secrets, which fail closed unscoped.
        ``copy_context`` carries the contextvars across the hop. A SystemExit (remote config) skips the probe."""
        loop = asyncio.get_running_loop()
        try:
            if getattr(self.config, "multiplex_profiles", False):
                from gateway.run import _async_profile_runtime_scope
                from hermes_constants import get_hermes_home
                try:
                    async with _async_profile_runtime_scope(get_hermes_home()):
                        return await loop.run_in_executor(None, copy_context().run, fn)
                except Exception:  # as load_gateway_config_for_runner: no scope, so the probe runs unscoped
                    logger.debug("multiplex launch-scope entry failed for boot probe %s; running unscoped",
                                 getattr(fn, "__name__", fn), exc_info=True)
            return await loop.run_in_executor(None, copy_context().run, fn)
        except SystemExit as exc:  # a warm-up must never end the event loop
            logger.warning("Boot probe %s skipped: config read exited (%s)", getattr(fn, "__name__", fn), exc)

    async def _warm_turn_prerequisites(self) -> None:
        """Initialize turn machinery on an executor thread before the gate opens. Never raises: a
        failed warm-up degrades to lazy init and must not block startup."""
        from gateway.run import _warm_turn_machinery_sync
        if self._warmup_wanted is not None:
            await self._warmup_wanted.wait()
        with _log_suppressed(
            logging.WARNING, "Turn-machinery warm-up failed; first inbound turn will initialize lazily",
            exc_info=True,
        ):
            t0 = time.monotonic()
            tool_count = await self._run_boot_probe_in_launch_scope(_warm_turn_machinery_sync)
            logger.info(
                "Turn machinery warmed in %.1fs (%d tool schema(s) materialized)",
                time.monotonic() - t0, tool_count or 0,
            )
        # Best effort, after the required probes and outside the inbound gate (nothing awaits it): the
        # OpenAI SDK import + platform headers the first chat's request would otherwise pay (~2 s cold).
        from agent.turn_preload import finish_boot_warmup_after
        self._sdk_warmup_task = asyncio.ensure_future(
            finish_boot_warmup_after(self._sdk_warmup_delay_secs, self._run_boot_probe_in_launch_scope))

    async def _await_startup_warmup(self) -> None:
        """Bounded wait for the boot warm-up. On timeout the gate opens anyway (availability outranks
        prompt completeness for a WEDGED init); the warm-up continues and a late failure is logged."""
        from gateway.run import _startup_warmup_timeout_secs
        task = getattr(self, "_startup_warmup_task", None)
        if task is None or task.done():
            return
        self._want_startup_warmup()
        timeout = _startup_warmup_timeout_secs()
        if timeout <= 0:
            return
        await self._wait_bounded_or_release(
            {task}, timeout,
            "Turn-machinery warm-up still running after %.0fs; opening inbound gate anyway — the "
            "first turn may see lazily initialized machinery (#99373). Warm-up continues in the background.",
            "boot turn-machinery warm-up failed after gate release", level=logging.DEBUG,
        )
