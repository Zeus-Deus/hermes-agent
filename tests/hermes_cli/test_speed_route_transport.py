"""The advertised tier must have a wire representation on the selected route."""
from __future__ import annotations

import json

import httpx
import pytest

from hermes_cli.models import resolve_fast_mode_overrides

BASE = "https://speed-fixture.invalid/v1"
OPUS = "claude-opus-5-5"
FABLE = "claude-fable-5-2"
GPT = "gpt-6.1-sol"


def route(mode):
    return {"api": BASE, "transport": mode, "api_key": "fixture", "capabilities": {"fast_mode": True}}


@pytest.mark.parametrize("messages_first", [True, False])
def test_same_url_named_routes_only_show_speed_their_transport_can_encode(messages_first):
    from hermes_cli.inventory import _apply_capabilities

    entries = [("messages", route("anthropic_messages")), ("responses", route("codex_responses"))]
    cfg = {"providers": dict(entries if messages_first else reversed(entries))}
    rows = [{"slug": f"custom:{name}", "api_url": BASE, "models": [OPUS, FABLE, GPT]}
            for name in ("messages", "responses")]
    _apply_capabilities(rows, metadata_config=cfg)
    messages, responses = [row["capabilities"] for row in rows]
    assert messages[OPUS]["fast"] and messages[FABLE]["fast"]
    assert not messages[FABLE].get("ultrafast")
    assert not messages[GPT]["fast"] and not messages[GPT].get("ultrafast")
    assert not responses[OPUS]["fast"] and not responses[FABLE]["fast"]
    assert responses[GPT]["fast"] and responses[GPT].get("ultrafast")


def test_current_inventory_uses_runtime_transport_without_retyping_inactive_rows():
    from hermes_cli.inventory import ConfigContext, _apply_capabilities

    alt = "https://other-speed-fixture.invalid/v1"
    cfg = {"providers": {"active": route("anthropic_messages"),
                         "inactive": {**route("anthropic_messages"), "api": alt}}}
    ctx = ConfigContext("custom:active", OPUS, BASE, {}, [], current_api_mode="anthropic_messages")
    changed = ctx.with_overrides(current_provider="custom:inactive")
    assert (changed.current_api_mode, changed.current_base_url) == ("", "")
    live = ctx.with_overrides(current_api_mode="codex_responses")
    rows = [{"slug": "custom:active", "api_url": BASE, "models": [OPUS, FABLE], "is_current": True},
            {"slug": "custom:inactive", "api_url": alt, "models": [OPUS]}]
    _apply_capabilities(rows, metadata_config=cfg, current_api_mode=live.current_api_mode,
                        current_base_url=live.current_base_url, current_model=OPUS)
    assert rows[0]["capabilities"][OPUS]["fast"] is False
    assert rows[0]["capabilities"][FABLE]["fast"] is True
    assert rows[1]["capabilities"][OPUS]["fast"] is True


def test_equivalent_route_identity_keeps_legacy_messages_transport():
    from hermes_cli.inventory import ConfigContext

    ctx = ConfigContext("custom", OPUS, BASE, {}, [], current_api_mode="anthropic_messages")
    selected = ctx.with_overrides(current_provider="custom:messages", current_base_url=BASE + "/")
    assert selected.current_api_mode == "anthropic_messages"
    assert selected.with_overrides(current_model=FABLE).current_api_mode == ""
    assert selected.with_overrides(current_model=FABLE, current_api_mode="codex_responses").current_api_mode == "codex_responses"


def test_unknown_custom_name_cannot_borrow_a_same_url_opt_in():
    cfg = {"providers": {"messages": route("messages")}}
    assert resolve_fast_mode_overrides(OPUS, provider="custom:removed", base_url=BASE,
                                       api_mode="anthropic_messages", config=cfg) is None


@pytest.mark.parametrize("model", [OPUS, FABLE])
def test_claude_fast_only_on_messages_wire_even_if_account_status_is_unknown(model, tmp_path, monkeypatch):
    from agent.transports.anthropic import AnthropicTransport
    from anthropic import Anthropic

    cfg = {"providers": {"responses": route("codex_responses"), "messages": route("messages")}}
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    (tmp_path / "config.yaml").write_text(json.dumps(cfg), encoding="utf-8")
    assert resolve_fast_mode_overrides(model, provider="anthropic", config={}) == {"speed": "fast"}
    assert resolve_fast_mode_overrides(model, provider="anthropic", api_mode="chat_completions", config={}) is None
    assert resolve_fast_mode_overrides(model, provider="custom:messages", base_url=BASE,
                                       api_mode="codex_responses", config=cfg) is None

    calls = []

    def serve(request):
        calls.append((request.url.path, json.loads(request.content)))
        return httpx.Response(200, json={"id": "msg_fixture", "type": "message", "role": "assistant", "model": model,
                                         "content": [], "stop_reason": "end_turn", "stop_sequence": None,
                                         "usage": {"input_tokens": 1, "output_tokens": 1}})

    for provider, base_url in (("anthropic", "https://api.anthropic.com"), ("custom:messages", BASE),
                               ("custom:responses", BASE), ("custom:removed", BASE)):
        upstream = httpx.Client(transport=httpx.MockTransport(serve))
        with Anthropic(api_key="fixture", base_url=base_url.removesuffix("/v1"), http_client=upstream) as client:
            for enabled in (False, True):
                # Deliberately hand the adapter a stale Fast choice for the Responses alias:
                # the same host's compatible Messages entry must not authorize it.
                request = AnthropicTransport().build_kwargs(
                    model=model, messages=[{"role": "user", "content": "ping"}], base_url=base_url,
                    fast_mode=enabled, fast_mode_provider=provider)
                client.messages.create(**request)
    assert [path for path, _ in calls] == ["/v1/messages"] * 8
    assert [body.get("speed") for _, body in calls] == [None, "fast", None, "fast", None, None, None, None]
    assert all("service_tier" not in body for _, body in calls)
