"""Re-evaluate permission and source identity at read, review, publication and click."""

from __future__ import annotations

import logging
import uuid
from dataclasses import dataclass, field, replace
from typing import Any

from agent import estop
from agent.auxiliary_client import AuxiliaryExplicitCancellation
from agent.auxiliary_task_config import single_auxiliary_attempt
from cron.discovery import review, store
from cron.discovery.feeds import FRESH_FOR, Article, approved_sources, read_feed
from cron.discovery.routing import resolve_route
from cron.discovery.store import Lead, fingerprint
from cron.suggestions import suggestion_policy
from hermes_cli import backend_retirement
from hermes_cli.config import FailedConfigRead, load_config_readonly
from hermes_cli.config_backend import ConfigBackendUnavailable
from hermes_cli.config_store import ConfigStore
from hermes_constants import hermes_home_key
from hermes_time import now
from tools.memory_tool import get_builtin_memory_store_flags
from tools.memory_tool_store import MemoryStore
from tools.website_policy import WebsitePolicyError, check_website_access

_log = logging.getLogger(__name__)
_DAY = 24 * 60 * 60


@dataclass(frozen=True)
class _Scope:
    sources: tuple[str, ...]
    key: str
    notes: tuple[str, ...] = field(repr=False)
    config: dict[str, Any] = field(repr=False, compare=False)


def _saved_notes(cfg: dict[str, Any]) -> tuple[str, ...]:
    # Read only enabled stores, from the same config snapshot that authorizes this pass.
    enabled, user_enabled = get_builtin_memory_store_flags(cfg)
    memory = MemoryStore(memory_enabled=enabled, user_profile_enabled=user_enabled)
    notes: list[str] = []
    for target in ("memory", "user"):
        if not memory.target_enabled(target):
            continue
        entries = memory.saved_entries(target, [])
        # A missing correction could turn a settled or excluded goal back into a suggestion.
        if entries is None or any(text.startswith("[BLOCKED:") for text in entries):
            return ()
        notes.extend(entries)
    return tuple(notes) if sum(map(len, notes)) <= 5000 else ()


def _scope() -> _Scope | None:
    owner = ConfigStore.active()
    # A parser cache key loses its extra digest after two seconds, even with no edit.
    version = owner.cas_version()
    cfg = load_config_readonly()
    if version is None or isinstance(cfg, FailedConfigRead) or suggestion_policy() != "on" or estop.is_engaged():
        return None
    cron = cfg.get("cron")
    sources = approved_sources(cron.get("discovery_feeds")) if isinstance(cron, dict) else ()
    if not sources:
        return None
    if any(check_website_access(source, owner.config_path) for source in sources):
        return None
    notes = _saved_notes(cfg)
    if not notes or version != owner.cas_version():
        return None
    key = fingerprint([hermes_home_key(), repr(version), sources, notes])
    return _Scope(sources, key, notes, cfg)


def _permitted(state: store.State, scope: _Scope) -> Lead | None:
    lead = state.visible(scope.key, now().timestamp(), scope.sources)
    return lead if lead and lead.memory_index < len(scope.notes) else None


def _visible() -> tuple[Lead, _Scope] | None:
    if not store.path().is_file():
        return None
    try:
        with store.transaction() as state:
            scope = _scope()
            if scope and (lead := _permitted(state, scope)):
                return lead, scope
    except (ConfigBackendUnavailable, WebsitePolicyError, store.StateUnavailable):
        return None
    return None


def current() -> Lead | None:
    visible = _visible()
    return visible[0] if visible else None


def related_memory(handle: str) -> str | None:
    """Reveal only on request, from the exact notes the model saw, not a second copy."""
    visible = _visible()
    if not visible or visible[0].handle != handle:
        return None
    lead, scope = visible
    return scope.notes[lead.memory_index]


def dismiss(handle: str) -> bool:
    if not store.path().is_file():
        return False
    try:
        with store.transaction() as state:
            scope = _scope()
            if not scope or not (lead := _permitted(state, scope)) or lead.handle != handle:
                return False
            replace(state, lead=None, claim="").save()
            return True
    except (ConfigBackendUnavailable, WebsitePolicyError, store.StateUnavailable):
        return False


def _fetch(scope: _Scope, seen: tuple[str, ...]) -> dict[str, Article]:
    fresh = {}
    for url in scope.sources:
        if _scope() != scope:
            return {}
        for article in read_feed(url, now()):
            key = fingerprint([article.url, article.title, article.text])
            if key not in seen:
                fresh[key] = article
    return fresh


def _publish(scope: _Scope, claim: str, selection: review.Choice | None) -> Lead | None:
    if not selection:
        return None
    with store.transaction() as state:
        if state.claim != claim or _scope() != scope:
            return None
        published = selection.article.published
        at = now()
        if not at - FRESH_FOR < published <= at:
            return None
        article = selection.article
        item = Lead(handle=uuid.uuid4().hex, url=article.url, title=article.title, quote=selection.quote,
                    published=published.timestamp(), expires=min(at.timestamp() + _DAY, (published + FRESH_FOR).timestamp()),
                    memory_index=selection.memory_index)
        replace(state, lead=item, claim="").save()
        return item


def check() -> Lead | None:
    """A check belongs to the backend doing the work, even if its window disconnects."""
    try:
        with backend_retirement.retirement.work() as admitted:
            return _check() if admitted else None
    except (ConfigBackendUnavailable, WebsitePolicyError, store.StateUnavailable):
        return None


def _check() -> Lead | None:
    """At most four polls and one relevance pass per day. No publisher/model I/O under the lock."""
    # Do not initialize a store on an unconfigured profile. The actual grant must be read
    # after acquiring the lock: removal can race a slow load or another window's check.
    if not store.path().is_file() and not _scope():
        return None
    claim = uuid.uuid4().hex
    with store.transaction() as state:
        scope = _scope()
        if not scope:
            if state.lead or state.claim:
                # Keep only budget and dedup hashes. Re-enabling is not a request for a repeat.
                replace(state, lead=None, claim="", scope="").save()
            return None
        stamp = now().timestamp()
        lead = _permitted(state, scope)
        if lead or stamp < max(state.check_after, state.review_after):
            if not lead and state.lead:
                replace(state, lead=None).save()
            return lead
        # A missing or retired assignment is not a read. Let the next visit after a repair
        # see the same articles without waiting a day for a budget that was never spent.
        route = resolve_route(scope.config)
        if route is None:
            return None
        replace(state, scope=scope.key, claim=claim, check_after=stamp + _DAY / 4, lead=None).save()
    fresh = _fetch(scope, state.seen)
    if not fresh:
        return None
    with store.transaction() as state:
        if state.claim != claim or _scope() != scope:
            return None
        # Reserve before dispatch: simultaneous windows and a crash cannot spend twice.
        replace(state, review_after=now().timestamp() + _DAY, seen=(*state.seen, *fresh)[-128:]).save()
    try:
        with single_auxiliary_attempt("proactivity", lambda: _scope() == scope):
            selection = review.select(route, scope.notes, tuple(fresh.values()), now())
    except AuxiliaryExplicitCancellation:
        return None
    except Exception as exc:  # health: allow BLE001 -- provider failures must not break Home or log private input
        _log.warning("Could not review feed updates (%s)", type(exc).__name__)
        return None
    return _publish(scope, claim, selection)
