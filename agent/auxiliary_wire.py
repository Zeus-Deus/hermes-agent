"""Message hygiene and wire controls at the resolved auxiliary client boundary."""

import logging

from openai import AsyncOpenAI, OpenAI

from agent.auxiliary_client import _extract_url_query_params
from agent.codex_responses_adapter import ResponsesRouteFlags
from agent.credential_pool.providers import _load_config_safe
from agent.message_sanitization import RC, reapply_reasoning_echo, reasoning_replay_route
from agent.reasoning_effort import clamp_effort
from agent.transports.chat_completions import ChatCompletionsTransport
from agent.transports.codex import _codex_efforts_for_route
from hermes_cli.fallback_config import get_fallback_chain
from hermes_cli.model_normalize import normalize_model_for_provider
from hermes_cli.route_identity import normalize_route_base_url
from hermes_cli.runtime_provider_custom import _get_named_custom_provider
from hermes_constants import parse_reasoning_effort

logger = logging.getLogger(__name__)


def responses_fields(kwargs: dict, model: str, host: str, route: ResponsesRouteFlags) -> dict:
    """Translate only the controls the chat profile selected, as on the main Responses wire."""
    body = kwargs.get("extra_body")
    extra = body if isinstance(body, dict) else {}
    fields = {}
    # ChatGPT's Codex backend rejects an output limit; other Responses routes honor it.
    limit = kwargs.get("max_completion_tokens", kwargs.get("max_tokens"))
    if limit is not None and not route.is_codex_backend:
        fields["max_output_tokens"] = limit
    tier = extra.get("service_tier")
    if isinstance(tier, str) and tier.strip() and not route.is_xai_responses:
        fields["service_tier"] = tier.strip()
    if isinstance(extra.get("provider"), dict):
        fields["extra_body"] = {"provider": dict(extra["provider"])}

    # A custom gateway projects reasoning_effort at the top level, not under extra_body.
    reasoning = extra.get("reasoning")
    if not isinstance(reasoning, dict):
        reasoning = parse_reasoning_effort(kwargs.get("reasoning_effort"))
    if reasoning is None:
        return fields
    supported = _codex_efforts_for_route(model, host, is_codex_backend=route.is_codex_backend)
    if supported and reasoning.get("enabled") is not False:
        effort = clamp_effort(reasoning.get("effort") or "medium", supported)
        fields["reasoning"] = {"effort": effort, "summary": "auto"}
        fields["include"] = ["reasoning.encrypted_content"]
    elif "none" in supported and not route.is_xai_responses:
        fields["reasoning"] = {"effort": "none"}
    return fields


def _endpoint(url: str, query) -> tuple:
    return normalize_route_base_url(url), dict(query or {})


def _entry_endpoint(entry: dict, config: dict) -> tuple | None:
    """``(URL, query parameters)`` of a ``model:`` or fallback entry; None when config names no URL for it."""
    try:
        url = entry.get("base_url") or (_get_named_custom_provider(
            str(entry.get("provider") or ""), config=config, resolve_credentials=False) or {}).get("base_url")
        return _endpoint(*_extract_url_query_params(str(url))) if url else None
    except Exception:  # health: allow BLE001 -- a malformed entry must not fail a request to another endpoint
        logger.debug("reasoning_echo: could not read the endpoint of a config entry", exc_info=True)
        return None


def _echo_opted_in(client, model: str | None) -> bool:
    """``reasoning_echo: true`` on the ``model:`` or fallback entry that names this client's endpoint.

    Matched by endpoint, so a task on another one inherits nothing from the main model. Of several entries on
    one endpoint, the one naming this model decides.
    """
    config = _load_config_safe() or {}
    main = config.get("model")
    entries = [*([main] if isinstance(main, dict) else []), *get_fallback_chain(config)]
    if not any(entry.get("reasoning_echo") for entry in entries):
        return False
    target = _endpoint(str(client.base_url), client.default_query)  # the client keeps the URL's query apart
    owners = [entry for entry in entries if _entry_endpoint(entry, config) == target]

    def names_model(entry: dict) -> bool:
        name = str(entry.get("default") or entry.get("model") or "")
        return model in (name, normalize_model_for_provider(name, str(entry.get("provider") or "")))

    exact = [entry for entry in owners if names_model(entry)]
    return any(entry.get("reasoning_echo") for entry in exact or owners)


def prepare_chat_messages(client, kwargs: dict, *, provider: str | None = None) -> dict:
    """Sanitize actual Chat Completions SDK requests, not native adapter replay.

    Auxiliary and MoA callers can retain a prepared request before the virtual
    transport sanitizes its copy. The resolved SDK client identifies the wire;
    native Messages/Responses adapters must retain their reasoning sidecars.
    """
    if not isinstance(client, (OpenAI, AsyncOpenAI)) or "messages" not in kwargs:
        return kwargs
    from agent.reasoning_carriers import shape_wire_carriers

    model, base_url = kwargs.get("model"), str(getattr(client, "base_url", "") or "")
    route = dict(model=model, base_url=base_url, provider=provider)
    shaped = shape_wire_carriers(kwargs["messages"], **route)
    replay = reasoning_replay_route("chat_completions", provider, model, base_url,
                                    echo_opt_in=_echo_opted_in(client, model))
    if replay.pad:
        # A must-echo route answers 400 to an assistant turn without reasoning_content; the main loop pads its own
        # turns. Pad copies (shaping hands back the caller's dicts for rows it did not change), before conversion
        # drops the ``reasoning`` text the field is filled from.
        shaped = [dict(m) if m.get("role") == "assistant" and not m.get(RC) else m for m in shaped]
        reapply_reasoning_echo([m for m in shaped if not m.get(RC)], replay.pad, replay.carriers)
    messages = ChatCompletionsTransport().convert_messages(shaped, **route)
    return {**kwargs, "messages": messages}


def relay_chat_metadata(metadata: dict) -> dict:
    """Relay metadata for an auxiliary attempt.

    Relay intercepts ``client.chat.completions.create``, so it decodes a chat-completions
    request even when the adapter speaks Responses or Messages to its provider.
    """
    return {**metadata, "api_mode": "chat_completions"}
