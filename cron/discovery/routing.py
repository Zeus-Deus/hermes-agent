"""Resolve a configured review route before fetching a publisher or reserving the daily budget."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from hermes_cli.auth import is_runtime_provider_routable
from hermes_cli.config import is_provider_enabled, split_model_config_default
from hermes_cli.model_assignment import is_explicit_custom_endpoint
from hermes_cli.providers import LLAMACPP_ALIASES, custom_provider_slug, provider_identity
from hermes_cli.route_identity import normalize_route_base_url
from hermes_cli.runtime_provider import frozen_runtime_config
from hermes_cli.runtime_provider_custom import _get_named_custom_provider, expand_direct_api_alias, startup_provider_identity
from hermes_constants import parse_reasoning_effort, resolve_reasoning_config


@dataclass(frozen=True)
class ReviewRoute:
    slot: dict[str, Any] = field(repr=False)
    reasoning: dict[str, Any] | None
    config: dict[str, Any] = field(repr=False)


def _profile_route(cfg: dict[str, Any]) -> dict[str, Any]:
    main = cfg.get("model")
    main = main if isinstance(main, dict) else {"default": main}
    model, provider = split_model_config_default(main.get("default") or main.get("model"))
    return {**main, "provider": main.get("provider") or provider, "model": model}


def _bind_destination(cfg: dict[str, Any], slot: dict[str, Any]) -> bool:
    """Bind names to one current account. A saved URL can constrain that pick, never replace it."""
    provider, model = slot["provider"], slot["model"]
    url = str(slot.get("base_url") or "").strip()
    providers = cfg.get("providers", {})
    if not isinstance(providers, dict) or not provider or provider in ("auto", "main"):
        return False
    if not is_provider_enabled(providers.get(provider)):
        return False
    if is_explicit_custom_endpoint(provider, url):
        return is_provider_enabled(providers.get(provider_identity(provider)))
    entry = _get_named_custom_provider(provider, config=cfg, resolve_credentials=False)
    if entry:
        slug = custom_provider_slug(entry["name"], entry.get("provider_key", ""))
        # A display label on another entry is not a replacement for a retired key.
        if slug != custom_provider_slug(provider) or not is_provider_enabled(providers.get(slug.removeprefix("custom:"))):
            return False
        destination = startup_provider_identity(slug, url or entry["base_url"], model)
        if not destination:
            return False
        slot.update(provider=slug, base_url=entry["base_url"], api_mode=slot.get("api_mode") or destination[-1])
        return True
    if provider.startswith("custom:"):
        return False
    expanded, endpoint = expand_direct_api_alias(provider, url)
    if expanded != provider:
        slot.update(provider=expanded, base_url=endpoint)
        return is_provider_enabled(providers.get(expanded))
    identity = provider_identity(provider)
    if not is_provider_enabled(providers.get(identity)):
        return False
    if identity == "custom":
        # A local alias needs its own server. Only a managed llama.cpp model can locate
        # one without a URL; the generic custom fallback can land on a different account.
        return bool(url) or provider in LLAMACPP_ALIASES
    if not url:
        return is_runtime_provider_routable(provider)
    return startup_provider_identity(provider, url, model) is not None


def resolve_route(cfg: dict[str, Any]) -> ReviewRoute | None:
    """Freeze this profile's selection, never an ambient chat's temporary provider."""
    aux = cfg.get("auxiliary")
    block = aux.get("proactivity", {}) if isinstance(aux, dict) else None
    if not isinstance(block, dict):
        return None
    main = _profile_route(cfg)
    provider = str(block.get("provider") or "auto").strip().lower()
    inherit = provider in ("auto", "main") and not block.get("base_url")
    if inherit:
        provider = str(main["provider"] or "").strip().lower()
    slot = dict(block)
    model = block.get("model") or (main["model"] if inherit else "")
    if not model:
        return None
    # The model picker can persist just the main custom model + a different effort.
    if inherit or (provider == "custom" == main["provider"] and not block.get("base_url")):
        for field in ("api_mode", "base_url", "api_key", "key_env", "api_key_env"):
            slot[field] = main.get(field) or ""
    elif (provider == "custom" == main["provider"] and model == main["model"] and not slot.get("api_mode")
          and normalize_route_base_url(slot.get("base_url")) == normalize_route_base_url(main.get("base_url"))):
        # The picker also saves an explicit endpoint for the very same catalog selection.
        slot["api_mode"] = main.get("api_mode") or ""
    if slot.get("base_url") and provider in ("", "auto"):
        provider = "custom"
    slot.update(provider=provider, model=model)
    with frozen_runtime_config(cfg):
        if not _bind_destination(cfg, slot):
            return None
    effort = block.get("reasoning_effort")
    reasoning = resolve_reasoning_config(cfg, model) if effort in (None, "") else parse_reasoning_effort(effort)
    return ReviewRoute(slot, reasoning, cfg)
