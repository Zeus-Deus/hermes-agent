"""Account-scoped speed and Daybreak metadata from the existing authenticated Codex catalogue.

Unknown discovery preserves the requested tier. Only an explicit advertised tier
list permits a downgrade; response echoes never drive selection or retries.
Daybreak is the opposite: it is requested only when the catalog explicitly lists it.
"""
from __future__ import annotations

import hashlib
import json
import logging
import threading
import time
from typing import Any, NamedTuple

logger = logging.getLogger(__name__)
# Token fingerprints include the origin; token refresh/account changes cannot reuse
# an old entitlement. No raw credentials or identities are retained in this cache.


class _CatalogRecord(NamedTuple):
    """One credential's parsed Codex catalog, published by ONE assignment so a reader never pairs a
    fresh timestamp with stale or missing fields. Index order (0 tiers, 1 fetched-at, 2 programs)
    is kept for callers that index the record positionally."""

    tiers: dict[str, frozenset[str]]  # speed tiers per model
    fetched_at: float
    programs: dict[str, frozenset[str]]  # ``available_access_programs.cyber`` per model
    reasoning_levels: dict[str, frozenset[str]]  # advertised ``supported_reasoning_levels`` per model
    # ``model_messages.persistent_instructions`` (``None`` = missing, use bundled text; ``""`` =
    # disabled) and validated ``persistent_turn_budget`` per model (Codex rust-v0.177.3 reads both).
    persistent_messages: dict[str, tuple[str | None, dict[str, Any] | None]]


_catalogs: dict[str, _CatalogRecord] = {}
_TTL = 3600
_MAX_CATALOGS = 128
DAYBREAK_PROGRAM = "daybreak_blue"
# ``providers.<name>.capabilities`` opt-in: this named ``codex_responses`` relay forwards ``access_programs``.
RELAY_CYBER_CAPABILITY = "cyber_access_programs"


def _advertised_tiers(entry: dict[str, Any]) -> frozenset[str] | None:
    tiers = entry.get("service_tiers")
    if isinstance(tiers, list):
        if any(not isinstance(item, dict) or not isinstance(item.get("id"), str) for item in tiers):
            return None
        if tiers:
            return frozenset(item["id"] for item in tiers)
    speeds = entry.get("additional_speed_tiers")
    if isinstance(speeds, list) and all(isinstance(item, str) for item in speeds):
        return frozenset({"fast": "priority"}.get(item, item) for item in speeds)
    return frozenset() if tiers == [] else None


# What a custom Responses endpoint publishes per model in its own Codex-shaped catalog: speed tiers,
# context windows and Persistent mode. In memory only, keyed by profile, endpoint and credential identity
# (a key_cmd's command, never its token), so the gates' frequent calls neither mint a token nor refetch:
# (expires_at, {slug: tiers}, {lowercased slug: (context_window, max_context_window)},
#  {lowercased slug: (persistent_instructions, persistent_turn_budget)}).
_RouteWindows = dict[str, tuple[int, int]]
_RoutePersistent = dict[str, tuple[str, dict[str, Any]]]
_route_catalogs: dict[str, tuple[float, dict[str, frozenset[str]], _RouteWindows, _RoutePersistent]] = {}
_route_lock = threading.Lock()
_ROUTE_NEGATIVE_TTL = 300
_KEY_CMD_SOURCES: dict[tuple[str, str], Any] = {}
# ``providers.<name>.capabilities.persistent_reasoning: false`` withholds Persistent mode on that endpoint.
RELAY_PERSISTENT_CAPABILITY = "persistent_reasoning"
# The longest turn budget an endpoint's catalog may publish: a deadline further away is no deadline, and
# a number no date can hold would fail every request that renders it.
_MAX_PERSISTENT_BUDGET_SECONDS = 366 * 86400


def clear_route_catalogs() -> None:
    with _route_lock:
        _route_catalogs.clear()


def _published_windows(entries: list[Any]) -> _RouteWindows:
    """Both context windows per slug, only where its row publishes both. A slug whose rows disagree
    publishes none: there is no telling which row the endpoint serves."""
    rows: dict[str, tuple[Any, Any]] = {}
    disagree = set()
    for entry in entries:
        if isinstance(entry, dict) and isinstance(entry.get("slug"), str):
            slug, pair = entry["slug"].strip().lower(), (entry.get("context_window"), entry.get("max_context_window"))
            if rows.setdefault(slug, pair) != pair:
                disagree.add(slug)
    return {slug: pair for slug, pair in rows.items()
            if slug not in disagree and all(type(window) is int and window > 0 for window in pair)}


def _published_persistent(entries: list[Any]) -> _RoutePersistent:
    """Each slug's Persistent texts (``_advertised_persistent_messages``), only where its row lists the
    ``persistent`` level with everything a Persistent turn renders: the instructions, and a budget with
    its own instructions, a positive ``budget_seconds`` of at most 366 days and a deadline template naming
    ``{{ deadline }}``. None for a slug whose rows disagree, as for windows."""
    rows: dict[str, Any] = {}
    disagree = set()
    for entry in entries:
        if isinstance(entry, dict) and isinstance(entry.get("slug"), str):
            slug = entry["slug"].strip().lower()
            instructions, budget = _advertised_persistent_messages(entry)
            usable = ("persistent" in (_advertised_reasoning_levels(entry) or ()) and bool((instructions or "").strip())
                      and budget is not None and bool(budget["instructions"].strip())
                      and 0 < budget["budget_seconds"] <= _MAX_PERSISTENT_BUDGET_SECONDS
                      and "{{ deadline }}" in budget["deadline_template"])
            spec = (instructions, budget) if usable else None
            if rows.setdefault(slug, spec) != spec:
                disagree.add(slug)
    return {slug: spec for slug, spec in rows.items() if slug not in disagree and spec is not None}


def _fetch_route_catalog(base: str, token: str, extra_headers: Any) -> tuple[
        dict[str, frozenset[str]], _RouteWindows, _RoutePersistent, bool]:
    """``(tiers per slug, windows per slug, Persistent per slug, answered)`` from the endpoint's ``/models``
    catalog; answered is False on failure, and for an answer that lists no model at all."""
    from agent import model_metadata_http
    from agent.model_metadata import fetch_codex_catalog_entries
    from hermes_cli.urllib_security import url_origin
    headers = {"authorization": f"Bearer {token}"} if token else {}
    headers.update({str(k).lower(): str(v) for k, v in (extra_headers or {}).items()})
    answered_from: list[str] = []

    def get(url: str) -> Any:
        response = model_metadata_http.get(url, headers=headers, timeout=(3, 5),
                                           verify=model_metadata_http.resolve_verify(base))
        answered_from.append(str(getattr(response, "url", "") or url))
        return response
    try:
        entries, status = fetch_codex_catalog_entries(get, base_url=base)
    except Exception as exc:
        logger.debug("Catalog probe of %s failed: %s", base, type(exc).__name__)
        return {}, {}, {}, False
    catalog = {}
    for entry in entries:
        if isinstance(entry, dict) and isinstance(entry.get("slug"), str):
            tiers = _advertised_tiers(entry)
            if tiers is not None:
                catalog[entry["slug"].strip()] = tiers
    # Persistent texts become developer instructions: only from the configured endpoint, never a redirect's.
    own = all(url_origin(url) == url_origin(base) for url in answered_from)
    return (catalog, _published_windows(entries), _published_persistent(entries) if own else {},
            status == 200 and bool(entries))


def _route_catalog(entry: dict[str, Any], *, fetch: bool = True) -> tuple[
        dict[str, frozenset[str]], _RouteWindows, _RoutePersistent]:
    """The endpoint's catalog, read with *entry*'s own credential and headers. ``fetch=False`` answers
    with the windows and Persistent texts memory holds (none when it holds none): no token is minted and
    nothing is asked."""
    from agent.command_token_source import build_command_token_provider, materialize_probe_api_key
    from hermes_constants import hermes_home_key
    base = str(entry["base_url"]).rstrip("/")
    name = str(entry.get("name") or "custom")
    home, command = hermes_home_key(), str(entry.get("key_cmd") or "").strip()
    token = ""
    if not command:
        from hermes_cli.runtime_provider_custom import _entry_credential, _rp
        token = _entry_credential(_rp(), entry, name)
        token = token if isinstance(token, str) else ""
    identity = json.dumps([home, base, f"cmd:{command}" if command else f"key:{token}",
                           entry.get("extra_headers") or {}], sort_keys=True, default=str)
    key = hashlib.sha256(identity.encode()).hexdigest()
    with _route_lock:
        cached = _route_catalogs.get(key)
        if cached and cached[0] > time.monotonic():
            return cached[1], cached[2], cached[3]
    if not fetch:
        return {}, (cached[2] if cached else {}), (cached[3] if cached else {})
    if command:  # One token source per profile and command, so its own cache spares re-minting.
        source = _KEY_CMD_SOURCES.setdefault((home, command), build_command_token_provider(command, name))
        token = materialize_probe_api_key(source)
    # A token command that failed leaves no credential: never probe its endpoint without one.
    tiers, windows, persistent, answered = (_fetch_route_catalog(base, token, entry.get("extra_headers"))
                                            if token or not command else ({}, {}, {}, False))
    lifetime = _TTL if answered else _ROUTE_NEGATIVE_TTL
    if not answered and cached:
        # A failed refresh is no newer evidence: a running ``-900k`` session keeps its window (a smaller
        # budget would compact it) and a Persistent chat its mode until a catalog that answers replaces
        # them. Tiers are never kept.
        windows, persistent = cached[2], cached[3]
    elif cached and any(slug not in persistent for slug in cached[3]):
        # An answer that no longer publishes Persistent for a model is taken, and asked again soon: an
        # endpoint that lists the level again minutes later is not held to this answer for the hour.
        lifetime = _ROUTE_NEGATIVE_TTL
    with _route_lock:
        latest = _route_catalogs.get(key)
        if not answered and latest is not None and latest is not cached and latest[0] > time.monotonic():
            # Another read of this catalog stored its answer while this one failed: that answer stands.
            return latest[1], latest[2], latest[3]
        if key not in _route_catalogs and len(_route_catalogs) >= _MAX_CATALOGS:
            del _route_catalogs[min(_route_catalogs, key=lambda k: _route_catalogs[k][0])]
        _route_catalogs[key] = (time.monotonic() + lifetime, tiers, windows, persistent)
    return tiers, windows, persistent


def custom_route_tiers(model: Any, *, provider: Any = None, base_url: Any = None,
                       config: dict[str, Any] | None = None) -> frozenset[str] | None:
    """The speed tiers the custom Responses endpoint behind this route advertises for *model* in its own
    catalog (``service_tiers`` / ``additional_speed_tiers``, as the Codex catalog publishes them), or None
    when the route does not default to its catalog (see ``custom_provider_speed_catalog_entry``), the
    catalog is unreachable, or it does not list the model. Never raises."""
    if not model or not (provider or base_url):
        return None
    try:
        from agent.model_metadata import strip_codex_context_variant_suffix
        from hermes_cli.config_providers import custom_provider_speed_catalog_entry
        entry = custom_provider_speed_catalog_entry(provider, base_url, config=config)
        if entry is None:
            return None
        catalog = _route_catalog(entry)[0]
        slug = strip_codex_context_variant_suffix(str(model)).strip()
        return catalog.get(slug, next((tiers for key, tiers in catalog.items() if key.lower() == slug.lower()), None))
    except Exception:
        logger.debug("custom endpoint speed catalog lookup failed", exc_info=True)
        return None


def _route_windows(provider: Any, base_url: Any, config: dict[str, Any] | None, ask: str) -> list[_RouteWindows]:
    """The windows each deciding entry's catalog publishes for the custom Responses endpoint behind this
    route (``custom_provider_window_entries``); none for any other route. *ask* says who may be asked:
    ``"all"`` when a ``-900k`` id is in use (a session's budget, ``/model``); ``"listed"`` for a list or
    label, which reads only the entry the route's speed tiers already come from; ``"none"`` for memory only."""
    from hermes_cli.config_providers import custom_provider_speed_catalog_entry, custom_provider_window_entries
    speed = custom_provider_speed_catalog_entry(provider, base_url, config=config) if ask == "listed" else None
    return [_route_catalog(entry, fetch=ask == "all" or (speed is not None and entry == speed))[1]
            for entry in custom_provider_window_entries(provider, base_url, config=config)]


def custom_route_persistent_entries(provider: Any, base_url: Any,
                                    config: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    """The entries whose own catalogs decide Persistent mode on the custom Responses endpoint behind this
    route (``custom_provider_window_entries``); none when one of them sets
    ``capabilities.persistent_reasoning: false``, for the subscription provider, or on any other route.
    Reads config only. Never raises."""
    try:
        from hermes_cli.config_providers import custom_provider_window_entries
        from hermes_cli.models import normalize_provider
        if not provider or normalize_provider(provider) == "openai-codex":
            return []
        # The generic ``custom`` runtime names no entry: every entry at the URL decides, even one keyed ``custom``.
        bare = str(provider).strip().lower() == "custom" and bool(base_url)
        entries = custom_provider_window_entries("" if bare else provider, base_url, config=config)
        withheld = any((e.get("capabilities") or {}).get(RELAY_PERSISTENT_CAPABILITY) is False for e in entries)
        return [] if withheld else entries
    except Exception:
        logger.debug("custom endpoint Persistent entry lookup failed", exc_info=True)
        return []


def custom_route_persistent(model: Any, *, provider: Any, base_url: Any, config: dict[str, Any] | None = None,
                            ask: str = "none") -> tuple[str, dict[str, Any]] | None:
    """``(persistent_instructions, persistent_turn_budget)`` the custom Responses endpoint behind this route
    publishes for GPT-6.3 Astra *model* (exact slug, only a ``-900k`` suffix stripped), or None. Persistent
    mode exists there only on this answer: every deciding entry (:func:`custom_route_persistent_entries`)
    must publish the same usable texts in its own catalog, read with its own credential. *ask* as for
    :func:`_route_windows`. Never raises."""
    try:
        from agent.model_metadata import strip_codex_context_variant_suffix
        from agent.reasoning_effort import is_gpt63_astra_model
        from hermes_cli.config_providers import custom_provider_speed_catalog_entry
        if not is_gpt63_astra_model(str(model or "")):
            return None
        entries = custom_route_persistent_entries(provider, base_url, config)
        if not entries:
            return None
        speed = custom_provider_speed_catalog_entry(provider, base_url, config=config) if ask == "listed" else None
        slug = strip_codex_context_variant_suffix(str(model)).lower()
        specs = [_route_catalog(e, fetch=ask == "all" or (speed is not None and e == speed))[2].get(slug)
                 for e in entries]
        return specs[0] if specs[0] is not None and all(spec == specs[0] for spec in specs) else None
    except Exception:
        logger.debug("custom endpoint Persistent lookup failed", exc_info=True)
        return None


def _extended_window(catalogs: list[_RouteWindows], model: Any) -> int | None:
    """The ``-900k`` budget every one of *catalogs* allows *model*: the smallest, None when one does not extend it."""
    from agent import model_metadata as metadata
    # The id exactly as the endpoint lists it: ``vendor/gpt-a`` is another model than the catalog's ``gpt-a``.
    slug = metadata.strip_codex_context_variant_suffix(str(model or "")).lower()
    budgets = [metadata.codex_extended_window(slug, *windows[slug]) if slug in windows else None for windows in catalogs]
    allowed = [budget for budget in budgets if budget]
    return min(allowed) if allowed and len(allowed) == len(budgets) else None


def custom_route_context_variants(models: list, *, provider: Any, base_url: Any, fetch: bool,
                                  config: dict[str, Any] | None = None) -> list:
    """*models* with ``<slug>-900k`` right after each base id the custom Responses endpoint's own catalog
    gives a larger window (both windows published, judged by ``codex_extended_window``), as the
    subscription's list carries them; unchanged for any other route. ``fetch=False`` offers only what a
    catalog already in memory publishes. Never raises."""
    from agent.model_metadata import CODEX_CONTEXT_VARIANT_SUFFIX
    try:
        from hermes_cli.models import normalize_provider
        # A row named as the subscription provider is labelled and budgeted as it (``extended_context_window``).
        ask = "listed" if fetch else "none"
        windows = [] if normalize_provider(provider) == "openai-codex" else _route_windows(provider, base_url, config, ask)
    except Exception:
        logger.debug("custom endpoint context-window lookup failed", exc_info=True)
        windows = []
    offered = {model + CODEX_CONTEXT_VARIANT_SUFFIX for model in models
               if windows and isinstance(model, str) and not model.lower().endswith(CODEX_CONTEXT_VARIANT_SUFFIX)
               and _extended_window(windows, model)}
    out: list = []
    placed: set = set()
    for model in models:
        if isinstance(model, str) and model in offered:
            continue  # a saved pick the list put first: it goes after its base, once
        out.append(model)
        variant = model + CODEX_CONTEXT_VARIANT_SUFFIX if isinstance(model, str) else None
        if variant in offered and variant not in placed:
            placed.add(variant)
            out.append(variant)
    return out


def _advertised_cyber_programs(entry: dict[str, Any]) -> frozenset[str] | None:
    programs = entry.get("available_access_programs")
    cyber = programs.get("cyber") if isinstance(programs, dict) else None
    if isinstance(cyber, list) and all(isinstance(item, str) for item in cyber):
        return frozenset(cyber)
    return None


def _advertised_reasoning_levels(entry: dict[str, Any]) -> frozenset[str] | None:
    """``supported_reasoning_levels`` effort slugs advertised by the Codex catalog, or None if absent/malformed."""
    levels = entry.get("supported_reasoning_levels")
    if not isinstance(levels, list):
        return None
    parsed: set[str] = set()
    for item in levels:
        if isinstance(item, dict) and isinstance(item.get("effort"), str) and item["effort"].strip():
            parsed.add(item["effort"].strip().lower())
        elif isinstance(item, str) and item.strip():
            parsed.add(item.strip().lower())
        else:
            return None
    return frozenset(parsed)


def _persistent_turn_budget(value: Any) -> dict[str, Any] | None:
    """``PersistentTurnBudget`` (instructions, deadline_template, budget_seconds, optional
    refresh_interval_seconds), or None when absent/malformed (a malformed budget sets no deadline)."""
    if not isinstance(value, dict):
        return None
    instructions, template, seconds = value.get("instructions"), value.get("deadline_template"), value.get("budget_seconds")
    if not isinstance(instructions, str) or not isinstance(template, str):
        return None
    if isinstance(seconds, bool) or not isinstance(seconds, int) or seconds < 0:
        return None
    refresh = value.get("refresh_interval_seconds")
    if isinstance(refresh, bool) or not isinstance(refresh, int) or refresh <= 0:
        refresh = None  # missing, null or zero keeps the deadline fixed
    return {"instructions": instructions, "deadline_template": template,
            "budget_seconds": seconds, "refresh_interval_seconds": refresh}


def _advertised_persistent_messages(entry: dict[str, Any]) -> tuple[str | None, dict[str, Any] | None]:
    messages = entry.get("model_messages")
    if not isinstance(messages, dict):
        return None, None
    instructions = messages.get("persistent_instructions")
    return (instructions if isinstance(instructions, str) else None,
            _persistent_turn_budget(messages.get("persistent_turn_budget")))


def remember_catalog(cache_key: str, entries: list[Any]) -> None:
    """Retain speed, access-program, and reasoning-level metadata, even when a model omits its context window."""
    models, programs, reasoning, persistent = {}, {}, {}, {}
    for entry in entries:
        if not isinstance(entry, dict) or not isinstance(entry.get("slug"), str):
            continue
        slug = entry["slug"].strip()
        tiers = _advertised_tiers(entry)
        if tiers is not None:
            models[slug] = tiers
        cyber = _advertised_cyber_programs(entry)
        if cyber is not None:
            programs[slug] = cyber
        levels = _advertised_reasoning_levels(entry)
        if levels is not None:
            reasoning[slug] = levels
        persistent[slug] = _advertised_persistent_messages(entry)
    if cache_key not in _catalogs and len(_catalogs) >= _MAX_CATALOGS:
        oldest = min(_catalogs, key=lambda key: _catalogs[key].fetched_at)
        del _catalogs[oldest]
    _catalogs[cache_key] = _CatalogRecord(models, time.time(), programs, reasoning, persistent)


def _fresh_catalog(access_token: str, base_url: str) -> _CatalogRecord | None:
    """This credential's catalog record once it is fresh, else None."""
    from agent import model_metadata as metadata
    key = metadata._codex_oauth_token_fingerprint(access_token, base_url)
    cached = _catalogs.get(key)
    if cached is None or time.time() - cached.fetched_at >= _TTL:
        # Uses the established route/auth guards, headers, positive and negative
        # TTLs. A failed refresh must never consume expired entitlement metadata.
        metadata._fetch_codex_oauth_context_lengths_with_source(access_token, base_url)
        cached = _catalogs.get(key)
    if cached is None or time.time() - cached.fetched_at >= _TTL:
        return None
    return cached


def _tiers_for_model(access_token: str, base_url: str, model: str) -> frozenset[str] | None:
    from agent import model_metadata as metadata
    cached = _fresh_catalog(access_token, base_url)
    return None if cached is None else cached.tiers.get(metadata.strip_codex_context_variant_suffix(model))


def _cyber_programs_for_model(access_token: str, base_url: str, model: str) -> frozenset[str] | None:
    from agent import model_metadata as metadata
    cached = _fresh_catalog(access_token, base_url)
    return None if cached is None else cached.programs.get(metadata.strip_codex_context_variant_suffix(model))


def _reasoning_levels_for_model(access_token: str, base_url: str, model: str) -> frozenset[str] | None:
    from agent import model_metadata as metadata
    cached = _fresh_catalog(access_token, base_url)
    return None if cached is None else cached.reasoning_levels.get(metadata.strip_codex_context_variant_suffix(model))


def persistent_messages_for_model(
    access_token: str, base_url: str, model: str,
) -> tuple[str | None, dict[str, Any] | None] | None:
    """``(persistent_instructions, persistent_turn_budget)`` from this credential's fresh Codex catalog,
    or None when the catalog is unread/stale or does not list the model."""
    from agent import model_metadata as metadata
    cached = _fresh_catalog(access_token, base_url)
    if cached is None:
        return None
    slug = metadata.strip_codex_context_variant_suffix(metadata._bare_codex_slug(str(model or "")))
    return cached.persistent_messages.get(slug)


def _account_catalog_token(access_token: Any) -> str | None:
    """The ChatGPT OAuth JWT that reads this account's Codex catalog, or None."""
    from hermes_cli.auth_constants import AuthError, _decode_jwt_claims
    # Only a ChatGPT OAuth JWT reads this catalog; a caller's pre-init key (an OpenAI API key on a
    # profile that also has one) is not this account's credential, so use the stored Codex login.
    token = access_token if isinstance(access_token, str) and _decode_jwt_claims(access_token) else None
    if not token:
        try:
            from hermes_cli.auth_codex import resolve_codex_runtime_credentials
            token = resolve_codex_runtime_credentials(read_only=True).get("api_key")
        except AuthError:  # no Codex login on this profile: unknown, never a refusal
            return None
    return token if isinstance(token, str) and token else None


def codex_account_offers_tier(
    model: Any, tier: str, *, base_url: Any = None, access_token: Any = None,
) -> bool | None:
    """Whether the signed-in ChatGPT account's Codex catalog lists ``tier`` for ``model``.

    ``None`` when unknown (no usable token, catalog unreachable, model absent) so callers never refuse
    on a failed lookup. ``access_token`` defaults to the profile's stored Codex OAuth token."""
    from agent.codex_headers import CODEX_AUX_BASE_URL, is_official_codex_base_url
    base = str(base_url or "").strip() or CODEX_AUX_BASE_URL
    if not is_official_codex_base_url(base):
        return None
    token = _account_catalog_token(access_token)
    if token is None:
        return None
    from agent.model_metadata import _bare_codex_slug
    supported = _tiers_for_model(token, base, _bare_codex_slug(str(model or "")))
    return None if supported is None else tier in supported


def codex_account_offers_persistent(
    model: Any, *, base_url: Any = None, access_token: Any = None,
) -> bool | None:
    """Whether the signed-in ChatGPT account's Codex catalog lists ``persistent`` in
    ``supported_reasoning_levels`` for ``model`` (``None`` when unknown/unreadable)."""
    from agent.codex_headers import CODEX_AUX_BASE_URL, is_official_codex_base_url
    base = str(base_url or "").strip() or CODEX_AUX_BASE_URL
    if not is_official_codex_base_url(base):
        return None
    token = _account_catalog_token(access_token)
    if token is None:
        return None
    from agent.model_metadata import _bare_codex_slug
    levels = _reasoning_levels_for_model(token, base, _bare_codex_slug(str(model or "")))
    return None if levels is None else "persistent" in levels


_PERSISTENT_ROUTE_PROVIDERS = frozenset({"", "custom", "openai", "openai-api", "openai-codex"})


def _named_route(provider: str, base_url: Any) -> tuple[str, Any, str | None] | None:
    """``(runtime provider, base_url, api_mode)`` a named ``providers:`` / ``custom_providers:`` entry
    (bare name or ``custom:<name>``) runs as: the ``custom`` runtime at the entry's endpoint and its
    declared or URL-detected transport. None when no entry matches. Reads no credential."""
    from hermes_cli import runtime_provider as rp
    from hermes_cli.runtime_provider_custom import _get_named_custom_provider

    entry = _get_named_custom_provider(provider, resolve_credentials=False)
    if not entry:
        return None
    url = str(entry.get("base_url") or base_url or "").strip()
    mode = entry.get("api_mode") or (rp._detect_api_mode_for_url(url) if url else None) or "chat_completions"
    return "custom", url, mode


def persistent_offered(
    model: Any, *, provider: Any = None, base_url: Any = None, access_token: Any = None,
    config: dict[str, Any] | None = None, listing: bool = False,
) -> bool:
    """Whether Persistent reasoning mode is offered for ``model`` on this route (and, on the
    ChatGPT/Codex subscription, not explicitly excluded by this account's Codex catalog). A named
    connection is judged as the runtime it resolves to, so a named official OpenAI Responses route
    offers it while a chat-completions entry never does. A custom Responses endpoint offers it only
    when its own catalog confirms it (:func:`custom_route_persistent`); ``config`` is a caller's config
    snapshot for that lookup and ``listing`` a picker or level list, which asks the endpoint only where
    its speed tiers are read anyway."""
    from urllib.parse import urlparse

    from agent.reasoning_effort import is_gpt63_astra_model, route_supports_persistent_reasoning
    from hermes_cli.models import normalize_provider

    if not is_gpt63_astra_model(str(model or "")):
        return False  # no named-provider config lookup for unrelated catalog rows
    normalized_provider = normalize_provider(provider) if provider else None
    api_mode = None
    if (normalized_provider or "") not in _PERSISTENT_ROUTE_PROVIDERS:
        try:
            named = _named_route(str(provider), base_url)
        except Exception:  # an unreadable config never offers it on an unknown route
            logger.debug("named route lookup failed for %s", provider, exc_info=True)
            named = None
        if named is None:
            return False
        normalized_provider, base_url, api_mode = named
    if not route_supports_persistent_reasoning(normalized_provider, str(model or ""), api_mode, base_url):
        return custom_route_persistent(model, provider=provider or "custom", base_url=base_url, config=config,
                                       ask="listed" if listing else "all") is not None
    on_codex_sub = normalized_provider == "openai-codex" or (
        (urlparse(str(base_url or "")).hostname or "").lower() == "chatgpt.com"
    )
    return not on_codex_sub or codex_account_offers_persistent(
        model, base_url=base_url, access_token=access_token,
    ) is not False


def _relay_route_entry(route_ids: tuple, base_url: Any, config: dict) -> dict | None:
    """The ``providers:`` entry the runtime resolver routes this route's provider id through, only when
    every id resolves to that same entry, it serves ``base_url``, and no other entry at that URL answers
    to the id (an alias collision is ambiguous, so None)."""
    from hermes_cli.config_providers import _normalize_custom_provider_entry, providers_dict_to_custom_providers
    from hermes_cli.providers import custom_provider_aliases, custom_provider_slug
    from hermes_cli.route_identity import normalize_route_base_url
    from hermes_cli.runtime_provider_custom import named_custom_provider_config_path
    # Bare ``custom`` labels every custom route; it names no entry.
    ids = {str(p).strip().lower().replace(" ", "-") for p in route_ids if str(p or "").strip().lower() not in ("", "custom")}
    paths = {named_custom_provider_config_path(route_id, config) for route_id in ids}
    url = normalize_route_base_url(base_url)
    if len(paths) != 1 or not url:
        return None
    (path,) = paths
    if not path or path[0] != "providers":  # a legacy ``custom_providers:`` entry never opts in
        return None
    legacy = config.get("custom_providers")
    entries = [e for e in [*providers_dict_to_custom_providers(config.get("providers")),
                           *(_normalize_custom_provider_entry(e) for e in (legacy if isinstance(legacy, list) else ()))]
               if e and normalize_route_base_url(e.get("base_url")) == url]
    claimed = [e for e in entries if ids & custom_provider_aliases(str(e.get("name") or ""), str(e.get("provider_key") or ""))]
    key = custom_provider_slug(str(path[1]))
    if len(claimed) != 1 or custom_provider_slug(str(claimed[0].get("provider_key") or "")) != key:
        return None
    return claimed[0]


def _relay_forwards_daybreak(route_ids: tuple, base_url: Any, config: Any = None) -> bool:
    """Whether the route's resolved ``providers:`` entry is a ``codex_responses`` relay that declares
    ``capabilities.cyber_access_programs: true``: it forwards ``access_programs`` unchanged. The
    declaration grants nothing; eligibility still comes from the official catalog. ``config`` None reads
    the current config, so a revoked opt-in holds; a config that can't be read never opts in."""
    from hermes_cli.config_read_errors import FailedConfigRead
    if config is None:
        from hermes_cli.config import load_config_readonly
        from hermes_cli.config_backend import ConfigBackendUnavailable
        try:
            config = load_config_readonly()
        except (ConfigBackendUnavailable, OSError):  # the backend's outage is a SystemExit: unknown, so omitted
            return False
    if not isinstance(config, dict) or isinstance(config, FailedConfigRead):  # defaults or last-known-good
        return False
    entry = _relay_route_entry(route_ids, base_url, config)
    return entry is not None and entry.get("api_mode") == "codex_responses" and (
        entry.get("capabilities") or {}).get(RELAY_CYBER_CAPABILITY) is True


def _oauth_pool_row(token: str) -> bool:
    """Whether ``token`` is a pooled ``openai-codex`` row the OAuth flow stored (refreshable), not an API key."""
    from hermes_cli.auth import read_credential_pool
    return any(isinstance(row, dict) and str(row.get("access_token") or "").strip() == token
               and row.get("auth_type") == "oauth" and row.get("refresh_token")
               for row in read_credential_pool("openai-codex") or ())


def _relay_catalog_token() -> str | None:
    """This profile's own ChatGPT OAuth login, read without refresh or writes: the token the OAuth flow
    stored (the Codex login itself, or a refreshable OAuth pool row), bound to the official Codex URL.
    The only credential that reads the catalog for a relay: never the relay's key, never an API-key row."""
    from agent.codex_headers import is_official_codex_base_url
    from hermes_cli.auth_codex import resolve_codex_runtime_credentials
    from hermes_cli.auth_constants import AuthError, _decode_jwt_claims
    from hermes_cli.config_backend import ConfigBackendUnavailable
    try:
        creds = resolve_codex_runtime_credentials(read_only=True)
        token = creds.get("api_key")
        if (not isinstance(token, str) or not _decode_jwt_claims(token)
                or not is_official_codex_base_url(str(creds.get("base_url") or ""))):
            return None
        source = creds.get("source")
        oauth = source == "hermes-auth-store" or (source == "credential_pool" and _oauth_pool_row(token))
    except (AuthError, OSError, ConfigBackendUnavailable):  # no login or an unreadable store: unknown, so omitted
        return None
    return token if oauth else None


def _relay_daybreak_models(models: Any, route_ids: tuple, base_url: Any, config: Any = None) -> set:
    """Of ``models`` on an opted-in relay, those the official Codex catalog, read with this profile's own
    Codex login, lists for ``daybreak_blue``. The lookup never goes to the relay or uses its key, and the
    login never goes to the relay. No login, or a catalog that can't be refreshed, lists none."""
    if not _relay_forwards_daybreak(route_ids, base_url, config):
        return set()
    token = _relay_catalog_token()
    if token is None:
        return set()
    from agent.codex_headers import CODEX_AUX_BASE_URL
    return {model for model in models
            if DAYBREAK_PROGRAM in (_cyber_programs_for_model(token, CODEX_AUX_BASE_URL, model) or ())}


def relay_daybreak_hint(config: Any = None) -> tuple[list[str], list[str]]:
    """For ``hermes doctor``: the ``providers:`` keys of ``codex_responses`` relays without the
    ``cyber_access_programs`` opt-in, and the models this profile's own Codex login lists for Daybreak.
    Both empty unless both are found. Hermes can't tell whether a relay is the owner's own, so this only
    names the opt-in; it never sets it. The catalog is read only when such a relay exists."""
    from hermes_cli.config_providers import providers_dict_to_custom_providers
    from hermes_cli.config_read_errors import FailedConfigRead
    if config is None:
        from hermes_cli.config import load_config_readonly
        from hermes_cli.config_backend import ConfigBackendUnavailable
        try:
            config = load_config_readonly()
        except (ConfigBackendUnavailable, OSError):
            return [], []
    if not isinstance(config, dict) or isinstance(config, FailedConfigRead):
        return [], []
    relays = sorted({str(e.get("provider_key")) for e in providers_dict_to_custom_providers(config.get("providers"))
                     if e and e.get("provider_key") and e.get("api_mode") == "codex_responses"
                     and (e.get("capabilities") or {}).get(RELAY_CYBER_CAPABILITY) is not True})
    if not relays:
        return [], []
    token = _relay_catalog_token()
    if token is None:
        return [], []
    from agent.codex_headers import CODEX_AUX_BASE_URL
    cached = _fresh_catalog(token, CODEX_AUX_BASE_URL)
    models = sorted(m for m, programs in (cached[2] if cached else {}).items() if DAYBREAK_PROGRAM in programs)
    return (relays, models) if models else ([], [])


def daybreak_models(models: Any, *, provider: Any = None, base_url: Any = None, config: Any = None,
                    relays: bool = True) -> set:
    """:func:`daybreak_offered` for a picker row's models; an opted-in relay (``provider`` its config key)
    resolves its route and the profile's Codex login once per row, unless ``relays`` is False. ``config``
    is the caller's config snapshot."""
    from agent.model_metadata import _bare_codex_slug
    from hermes_cli.models import normalize_provider
    if not provider or normalize_provider(provider) == "openai-codex":
        return {model for model in models if daybreak_offered(model, provider=provider, base_url=base_url)}
    if not relays:
        return set()
    slugs = {model: _bare_codex_slug(str(model or "")) for model in models}
    listed = _relay_daybreak_models(set(slugs.values()), (str(provider),), base_url, config)
    return {model for model, slug in slugs.items() if slug in listed}


def daybreak_offered(model: Any, *, provider: Any = None, base_url: Any = None, access_token: Any = None,
                     config: Any = None) -> bool:
    """Whether the Daybreak switch is offered for ``model``: the ChatGPT/Codex subscription route, and
    this account's own Codex catalog lists ``daybreak_blue`` for the model. Unknown is False, so the
    switch stays hidden rather than offering something the account may not have. An opted-in relay
    (:func:`daybreak_models`) reads the official catalog with the profile's Codex login instead;
    ``config`` is a caller's config snapshot (None reads config.yaml)."""
    from agent.codex_headers import CODEX_AUX_BASE_URL, is_official_codex_base_url
    from hermes_cli.models import normalize_provider
    if not provider:
        return False
    if normalize_provider(provider) != "openai-codex":
        return bool(daybreak_models((model,), provider=provider, base_url=base_url, config=config))
    base = str(base_url or "").strip() or CODEX_AUX_BASE_URL
    if not is_official_codex_base_url(base):
        return False
    token = _account_catalog_token(access_token)
    if token is None:
        return False
    from agent.model_metadata import _bare_codex_slug
    programs = _cyber_programs_for_model(token, base, _bare_codex_slug(str(model or "")))
    return bool(programs) and DAYBREAK_PROGRAM in programs


def apply_daybreak(agent: Any, overrides: dict[str, Any]) -> None:
    """Add ``access_programs.cyber: daybreak_blue`` when the user turned Daybreak on and this request's
    credential and model are listed for it. Checked per request, so a model switch, credential rotation
    or expired catalog never carries the program to a model or account without it. On an opted-in relay
    the profile's Codex login, not the relay's key, is the credential that must list the model."""
    from agent.codex_headers import is_official_codex_base_url
    base_url = str(getattr(agent, "base_url", "") or "")
    if getattr(agent, "daybreak", False) is not True or getattr(agent, "api_mode", None) != "codex_responses":
        return
    model = overrides.get("model", getattr(agent, "model", ""))
    provider = getattr(agent, "provider", None)
    if provider != "openai-codex":
        # A delegated child is never the owner's own chat on a relay, whatever its route says.
        if getattr(agent, "_delegate_depth", 0) or getattr(agent, "platform", None) == "subagent":
            return
        # A provider ``extra_body.model`` is merged into the body last, past the transport's own model
        # normalization, so the model actually sent is unknown here: never Daybreak.
        ids = (str(provider or ""), str(getattr(agent, "requested_provider", "") or ""))
        if "model" in (overrides.get("extra_body") or {}) or not _relay_daybreak_models((model,), ids, base_url):
            return
    else:
        token = getattr(agent, "api_key", None)
        if not is_official_codex_base_url(base_url) or not isinstance(token, str) or not token:
            return
        programs = _cyber_programs_for_model(token, base_url, model)
        if not programs or DAYBREAK_PROGRAM not in programs:
            return
    extra_body = dict(overrides.get("extra_body") or {})
    extra_body["access_programs"] = {**dict(extra_body.get("access_programs") or {}), "cyber": DAYBREAK_PROGRAM}
    overrides["extra_body"] = extra_body


def extended_context_window(model: Any, *, provider: Any = None, base_url: Any = None, access_token: Any = None,
                            config: dict[str, Any] | None = None, listing: bool = False) -> int | None:
    """The budget a ``-900k`` pick resolves to on this account (the picker's toggle label), or None when this
    account's catalog gives it no larger window than the base, or it is unread. The route is the subscription,
    or a custom Responses endpoint, whose own catalog (read with its entry's credential) then decides;
    ``config`` is a caller's config snapshot for that lookup (None reads config.yaml). ``listing`` is a
    picker's label: a custom endpoint is then asked only where its speed tiers are read anyway."""
    from agent.codex_headers import CODEX_AUX_BASE_URL, is_official_codex_base_url
    from agent import model_metadata as metadata
    from hermes_cli.models import normalize_provider
    if not provider or not str(model or "").lower().endswith(metadata.CODEX_CONTEXT_VARIANT_SUFFIX):
        return None
    if normalize_provider(provider) != "openai-codex":
        try:
            return _extended_window(_route_windows(provider, base_url, config, "listed" if listing else "all"), model)
        except Exception:
            logger.debug("custom endpoint context-window lookup failed", exc_info=True)
            return None
    base = str(base_url or "").strip() or CODEX_AUX_BASE_URL
    if not is_official_codex_base_url(base):
        return None
    token = _account_catalog_token(access_token)
    if token is None:
        return None
    # This account's own catalog entry only: a window above the base's is what the opt-in really buys here.
    ctx, source = metadata._resolve_codex_oauth_context_length_with_source(str(model), token, base)
    base_ctx, _ = metadata._resolve_codex_oauth_context_length_with_source(metadata.strip_codex_context_variant_suffix(str(model)), token, base)
    return ctx if source in {"live", "memory"} and ctx and base_ctx and ctx > base_ctx else None


def ultrafast_offered(model: Any, *, provider: Any = None, base_url: Any = None, access_token: Any = None,
                      config: dict[str, Any] | None = None) -> bool:
    """Whether ``/fast ultrafast`` (and the Ultrafast picker row) is offered on this route: the route
    gate plus, on the ChatGPT/Codex subscription, the account's own Codex catalog. That backend accepts
    ``service_tier: "ultrafast"`` from a plan without the entitlement and silently serves the default
    tier, so the catalog the official client reads is the authority. An unreadable catalog never
    blocks (request-time negotiation still clamps per credential)."""
    from urllib.parse import urlparse

    from hermes_cli.models import normalize_provider, resolve_fast_mode_overrides
    if resolve_fast_mode_overrides(model, provider=provider, base_url=base_url, tier="ultrafast", config=config) is None:
        return False
    on_codex_sub = (provider and normalize_provider(provider) == "openai-codex") or (
        (urlparse(str(base_url or "")).hostname or "").lower() == "chatgpt.com")
    return not on_codex_sub or codex_account_offers_tier(
        model, "ultrafast", base_url=base_url, access_token=access_token) is not False


def ultrafast_offered_for(cli: Any, model: Any) -> bool:
    """:func:`ultrafast_offered` on a CLI shell's resolved route (attributes absent before setup)."""
    return ultrafast_offered(model, provider=getattr(cli, "provider", None), base_url=getattr(cli, "base_url", None),
                             access_token=getattr(cli, "api_key", None))


def negotiate_request_tier(agent: Any, overrides: dict[str, Any]) -> None:
    """Resolve the current credential on each build without mutating user preference."""
    from agent.codex_headers import is_official_codex_base_url
    requested = overrides.get("service_tier")
    base_url = str(getattr(agent, "base_url", "") or "")
    if (requested not in {"ultrafast", "priority"}
            or getattr(agent, "api_mode", None) != "codex_responses"
            or getattr(agent, "provider", None) != "openai-codex"
            or not is_official_codex_base_url(base_url)):
        return
    token = getattr(agent, "api_key", None)
    if not isinstance(token, str) or not token:
        return
    model = overrides.get("model", getattr(agent, "model", ""))
    supported = _tiers_for_model(token, base_url, model)
    if supported is None:
        return
    candidates = ("ultrafast", "priority") if requested == "ultrafast" else ("priority",)
    effective = next((tier for tier in candidates if tier in supported), "default")
    if effective == "default":
        overrides.pop("service_tier", None)  # Codex represents Standard by omission.
    else:
        overrides["service_tier"] = effective
    if effective != requested:
        logger.debug("Codex service tier %s -> %s: not advertised for selected credential", requested, effective)
