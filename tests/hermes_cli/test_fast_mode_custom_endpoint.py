"""Fast mode on a custom endpoint that opts in with ``capabilities: {fast_mode: true}``.

Fast-mode params (``service_tier`` / Anthropic ``speed``) reach only the first-party endpoint that
bills for them. A ``providers:`` entry can declare that its proxy forwards them; nothing else may
receive them, and the model-family gate still applies. The flag is a YAML boolean: any other value
is read as no opt-in.
"""

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from hermes_cli.models import resolve_fast_mode_overrides

PROXY = "http://127.0.0.1:18080/v1"
OTHER = "http://127.0.0.1:18081/v1"
MESSAGES = "http://127.0.0.1:18082/anthropic"


@pytest.fixture(autouse=True)
def _no_speed_catalog(monkeypatch):
    """A Responses entry without the flag reads its endpoint's catalog: here it never answers
    (``test_fast_mode_catalog.py`` covers an endpoint that does)."""
    from agent import codex_service_tiers
    codex_service_tiers.clear_route_catalogs()
    monkeypatch.setattr(codex_service_tiers, "_fetch_route_catalog", lambda *args: ({}, False))
    yield
    codex_service_tiers.clear_route_catalogs()


@pytest.fixture
def write_config(tmp_path, monkeypatch):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    monkeypatch.setattr(Path, "home", lambda: tmp_path)

    def _write(text: str) -> None:
        (tmp_path / "config.yaml").write_text(text, encoding="utf-8")

    return _write


def _provider(key: str, url: str, fast_mode: str | None = None, *, name: str | None = None,
              transport: str | None = None, extra: str = "") -> str:
    block = f"  {key}:\n" + (f"    name: {name}\n" if name else "") + f"    api: {url}\n    api_key: sk-test\n"
    if transport:
        block += f"    transport: {transport}\n"
    if fast_mode is not None:
        block += f"    capabilities:\n      fast_mode: {fast_mode}\n"
    return block + extra


def test_opted_in_endpoint_gets_priority_and_ultrafast(write_config):
    write_config("providers:\n" + _provider("fast-proxy", PROXY, "true"))

    assert resolve_fast_mode_overrides("gpt-5.5", provider="custom:fast-proxy", base_url=PROXY) == {
        "service_tier": "priority"}
    assert resolve_fast_mode_overrides("gpt-5.5", provider="custom", base_url=PROXY + "/") == {
        "service_tier": "priority"}
    assert resolve_fast_mode_overrides("gpt-5.5", provider="fast-proxy", base_url=PROXY) == {
        "service_tier": "priority"}
    assert resolve_fast_mode_overrides(
        "gpt-6.1-sol", provider="custom:fast-proxy", base_url=PROXY, tier="ultrafast") == {
        "service_tier": "ultrafast"}


@pytest.mark.parametrize("transport", ["responses", "codex_responses", "chat_completions"])
def test_opted_in_openai_wire_endpoint_never_gets_the_anthropic_speed_field(write_config, transport):
    """``speed`` is a Messages body field: the Responses request builder refuses it as an unknown field."""
    write_config("providers:\n" + _provider("fast-proxy", PROXY, "true", transport=transport))

    assert resolve_fast_mode_overrides("gpt-5.5", provider="custom", base_url=PROXY) == {"service_tier": "priority"}
    assert resolve_fast_mode_overrides("claude-opus-5-5", provider="custom", base_url=PROXY) is None
    assert resolve_fast_mode_overrides("claude-opus-5-5", provider="custom:fast-proxy") is None


def test_opted_in_messages_endpoint_gets_speed_and_no_service_tier(write_config):
    write_config("providers:\n" + _provider("claude-proxy", MESSAGES, "true", transport="anthropic_messages"))

    assert resolve_fast_mode_overrides("claude-opus-5-5", provider="custom", base_url=MESSAGES) == {"speed": "fast"}
    assert resolve_fast_mode_overrides("claude-opus-5-5", provider="custom:claude-proxy") == {"speed": "fast"}
    assert resolve_fast_mode_overrides("claude-opus-5-5", provider="custom", base_url=MESSAGES, tier="ultrafast") is None
    assert resolve_fast_mode_overrides("gpt-5.5", provider="custom", base_url=MESSAGES) is None


@pytest.mark.parametrize("flag", [None, "false", '"true"', "catalog", "1", "[true]", "{policy: catalog}"])
def test_endpoint_without_boolean_opt_in_stays_gated(write_config, flag):
    """Only a YAML boolean ``true`` opts in to Hermes' list; anything else on this Responses endpoint
    leaves it to the endpoint's catalog, which says nothing here, so it stays gated."""
    write_config("providers:\n" + _provider("plain-proxy", PROXY, flag, transport="responses"))

    assert resolve_fast_mode_overrides("gpt-5.5", provider="custom:plain-proxy", base_url=PROXY) is None
    assert resolve_fast_mode_overrides("gpt-5.5", provider="custom:plain-proxy") is None
    assert resolve_fast_mode_overrides("gpt-6.1-sol", provider="custom", base_url=PROXY, tier="ultrafast") is None
    assert resolve_fast_mode_overrides("claude-opus-4-8", provider="custom", base_url=PROXY) is None


@pytest.mark.parametrize("config", [
    "providers: [not, a, mapping]\n",
    "providers:\n  broken: just-a-string\n  fast-proxy:\n    api: " + PROXY + "\n    capabilities: fast_mode\n",
    "custom_providers: nope\n",
], ids=["providers-list", "malformed-entries", "legacy-string"])
def test_malformed_provider_config_is_no_opt_in(write_config, config):
    write_config(config)

    assert resolve_fast_mode_overrides("gpt-5.5", provider="custom", base_url=PROXY) is None
    assert resolve_fast_mode_overrides("gpt-5.5", provider="custom:fast-proxy") is None


def test_legacy_custom_providers_entry_can_opt_in(write_config):
    write_config(
        "custom_providers:\n  - name: Fast Proxy\n    base_url: " + PROXY + "\n    api_key: sk-test\n"
        "    capabilities:\n      fast_mode: true\n")

    assert resolve_fast_mode_overrides("gpt-5.5", provider="custom", base_url=PROXY) == {"service_tier": "priority"}
    assert resolve_fast_mode_overrides("gpt-5.5", provider="custom", base_url=OTHER) is None


def test_opt_in_is_scoped_to_its_own_url(write_config):
    write_config("providers:\n" + _provider("fast-proxy", PROXY, "true"))

    # Naming the opted-in provider never carries its flag to a different endpoint.
    assert resolve_fast_mode_overrides("gpt-5.5", provider="custom:fast-proxy", base_url=OTHER) is None
    assert resolve_fast_mode_overrides("gpt-5.5", provider="openai", base_url=OTHER) is None


def test_disabled_entry_does_not_opt_in(write_config):
    write_config("providers:\n" + _provider("fast-proxy", PROXY, "true", extra="    enabled: false\n"))

    assert resolve_fast_mode_overrides("gpt-5.5", provider="custom", base_url=PROXY) is None


@pytest.mark.parametrize("url,model,provider", [
    ("https://eu.api.openai.com/v1", "gpt-6-sol", "openai-api"),  # EU Fast excludes GPT-6 Sol
    ("https://us.api.openai.com/v1", "gpt-6.1-sol", "custom:mine"),
    ("https://api.openai.com/v1", "gpt-6.1-sol", "custom:mine"),
    ("https://chatgpt.com/backend-api/codex", "gpt-6.1-sol", "custom:mine"),
    ("https://api.anthropic.com", "claude-opus-5-5", "custom:mine"),
    ("https://api.x.ai/v1", "grok-4.6", "custom:mine"),
])
def test_custom_entry_cannot_reopen_a_first_party_host(write_config, url, model, provider):
    """First-party hosts keep the release's own provider, model and region rules."""
    write_config("providers:\n" + _provider("mine", url, "true"))

    assert resolve_fast_mode_overrides(model, provider=provider, base_url=url) is None


def test_first_party_routes_are_unchanged_next_to_an_opted_in_endpoint(write_config):
    write_config("providers:\n" + _provider("fast-proxy", PROXY, "true"))

    assert resolve_fast_mode_overrides("gpt-6.1-sol", provider="openai-api", base_url="https://api.openai.com/v1") == {
        "service_tier": "priority"}
    assert resolve_fast_mode_overrides("claude-opus-5-5", provider="anthropic", base_url="https://api.anthropic.com") == {
        "speed": "fast"}
    assert resolve_fast_mode_overrides("gpt-6.1-sol", provider="openrouter", base_url="https://openrouter.ai/api/v1") is None
    assert resolve_fast_mode_overrides("gpt-6.1-sol", provider="openai-api", base_url="https://proxy.test/v1") is None


def test_family_gate_still_applies_on_opted_in_endpoint(write_config):
    write_config("providers:\n" + _provider("fast-proxy", PROXY, "true"))

    assert resolve_fast_mode_overrides("gpt-5.3-codex", provider="custom", base_url=PROXY) is None
    assert resolve_fast_mode_overrides("claude-sonnet-4-6", provider="custom", base_url=PROXY) is None
    assert resolve_fast_mode_overrides("my-local-model", provider="custom", base_url=PROXY) is None
    assert resolve_fast_mode_overrides("gpt-5.5", provider="custom", base_url=PROXY, tier="ultrafast") is None


@pytest.mark.parametrize("aliases", [
    # A second entry on the same URL without the flag keeps the endpoint gated for every label,
    _provider("fast-alias", PROXY, "true") + _provider("plain-alias", PROXY),
    # including one named "custom" (the generic runtime label must not select it),
    _provider("custom", PROXY, "true") + _provider("plain-alias", PROXY),
    # and one that list deduplication would otherwise hide behind a shared display name.
    _provider("fast-alias", PROXY, "true", name="Shared") + _provider("plain-alias", PROXY, name="Shared"),
], ids=["plain-alias", "entry-keyed-custom", "deduplicated-alias"])
def test_endpoint_shared_with_a_non_opted_entry_stays_gated(write_config, aliases):
    write_config("providers:\n" + aliases)

    for provider in ("custom", "custom:fast-alias", "custom:plain-alias", "custom:custom", None):
        assert resolve_fast_mode_overrides("gpt-5.5", provider=provider, base_url=PROXY) is None, provider


def test_named_provider_without_url_resolves_its_own_entry(write_config):
    from gateway.session_worker_construct import routing_agent_kwargs

    write_config("providers:\n" + _provider("fast-proxy", PROXY, "true") + _provider("plain-proxy", OTHER))

    assert resolve_fast_mode_overrides("gpt-5.5", provider="custom:fast-proxy") == {"service_tier": "priority"}
    assert resolve_fast_mode_overrides("gpt-5.5", provider="custom:plain-proxy") is None
    # A managed worker builds its static tier before the URL is resolved from the provider entry.
    worker = routing_agent_kwargs({"agent": {"service_tier": "fast"}}, "gpt-5.5", "custom:fast-proxy", None)
    assert worker["request_overrides"] == {"service_tier": "priority"}
    plain = routing_agent_kwargs({"agent": {"service_tier": "fast"}}, "gpt-5.5", "custom:plain-proxy", None)
    assert plain["request_overrides"] is None
    assert resolve_fast_mode_overrides("gpt-5.5", provider="custom") is None


def test_named_provider_without_url_follows_the_runtime_lookup(write_config):
    from gateway.session_worker_construct import routing_agent_kwargs

    # The runtime routes ``custom:proxy`` to the first entry whose display name matches (OTHER),
    # not to the later entry keyed ``proxy`` that opted in.
    write_config("providers:\n" + _provider("plain", OTHER, name="proxy") + _provider("proxy", PROXY, "true"))

    assert resolve_fast_mode_overrides("gpt-5.5", provider="custom:proxy") is None
    worker = routing_agent_kwargs({"agent": {"service_tier": "fast"}}, "gpt-5.5", "custom:proxy", None)
    assert worker["request_overrides"] is None


def test_model_picker_offers_fast_for_opted_in_endpoint_only(write_config):
    """The Desktop speed control reads these ``model.options`` row capabilities, as on first-party rows."""
    from hermes_cli.inventory import _apply_capabilities

    write_config("providers:\n" + _provider("fast-proxy", PROXY, "true") + _provider("plain-proxy", OTHER))
    rows = [
        {"slug": "custom:fast-proxy", "api_url": PROXY, "models": ["gpt-5.5", "gpt-6.1-sol", "my-local-model"]},
        {"slug": "custom:plain-proxy", "api_url": OTHER, "models": ["gpt-5.5", "gpt-6.1-sol"]},
    ]
    _apply_capabilities(rows)

    fast_caps, plain_caps = rows[0]["capabilities"], rows[1]["capabilities"]
    assert fast_caps["gpt-5.5"]["fast"] is True
    assert "ultrafast" not in fast_caps["gpt-5.5"]
    assert fast_caps["gpt-6.1-sol"]["fast"] is True
    assert fast_caps["gpt-6.1-sol"].get("ultrafast") is True
    assert fast_caps["my-local-model"]["fast"] is False
    assert plain_caps["gpt-5.5"]["fast"] is False
    assert plain_caps["gpt-6.1-sol"] == {"fast": False, "reasoning": plain_caps["gpt-6.1-sol"]["reasoning"]}
    # Nothing but the keys a first-party row already carries.
    assert set(fast_caps["gpt-6.1-sol"]) <= {"fast", "reasoning", "ultrafast", "can_disable_reasoning"}


def _tui_set_fast(value: str = "fast"):
    from tui_gateway import server

    agent = SimpleNamespace(reasoning_config=None, service_tier=None, request_overrides={"extra_body": {"k": "v"}},
                            model="gpt-5.5", provider="custom", base_url=PROXY, api_key="sk-test", session_id="sess")
    session = {"session_key": "k1", "agent": agent}
    with patch.dict(server._sessions, {"s1": session}, clear=False), \
            patch.object(server, "_write_config_key") as write_key, \
            patch.object(server, "_persist_live_session_runtime"), patch.object(server, "_emit"), \
            patch.object(server, "_session_info", return_value={}):
        response = server._methods["config.set"]("rid-1", {"key": "fast", "session_id": "s1", "value": value})
    write_key.assert_not_called()
    return response, agent, session


def test_session_info_reports_fast_on_opted_in_endpoint_only(write_config):
    """``session.info.fast`` asks the same gate, with and without a known base URL (pending switch)."""
    from tui_gateway import server

    write_config("providers:\n" + _provider("fast-proxy", PROXY, "true") + _provider("plain-proxy", OTHER))
    fast = SimpleNamespace(api_mode="codex_responses", base_url=PROXY)
    plain = SimpleNamespace(api_mode="codex_responses", base_url=OTHER)

    assert server._fast_tier_applies(fast, "gpt-5.5", "custom:fast-proxy", route_known=True, tier="priority") is True
    assert server._fast_tier_applies(fast, "gpt-6.1-sol", "custom:fast-proxy", route_known=True, tier="ultrafast") is True
    assert server._fast_tier_applies(plain, "gpt-5.5", "custom:fast-proxy", route_known=False, tier="priority") is True
    assert server._fast_tier_applies(plain, "gpt-5.5", "custom:plain-proxy", route_known=True, tier="priority") is False
    assert server._fast_tier_applies(fast, "gpt-5.5", "custom:plain-proxy", route_known=False, tier="priority") is False


def test_tui_fast_toggle_works_on_opted_in_endpoint(write_config):
    """The existing ``config.set fast`` call (Desktop, TUI) pins the same tier a first-party route gets."""
    write_config("providers:\n" + _provider("fast-proxy", PROXY, "true"))

    response, agent, session = _tui_set_fast()

    assert response["result"]["value"] == "fast"
    assert agent.service_tier == "priority"
    assert agent.request_overrides == {"extra_body": {"k": "v"}, "service_tier": "priority"}
    assert session["create_service_tier_override"] == "priority"


def test_tui_fast_toggle_stays_refused_without_opt_in(write_config):
    write_config("providers:\n" + _provider("plain-proxy", PROXY, "catalog"))

    response, agent, session = _tui_set_fast()

    assert response["error"]["code"] == 4002
    assert agent.service_tier is None
    assert agent.request_overrides == {"extra_body": {"k": "v"}}
    assert "create_service_tier_override" not in session


@pytest.mark.parametrize("tier,model", [("priority", "gpt-5.5"), ("ultrafast", "gpt-6.1-sol")])
def test_tier_reaches_the_request_built_for_the_opted_in_endpoint(write_config, tier, model):
    """The override is the one a first-party route gets, so the unchanged request builders send it."""
    import agent.transports.chat_completions  # noqa: F401  (registers the transport)
    import agent.transports.codex  # noqa: F401
    from agent.transports import get_transport

    write_config("providers:\n" + _provider("fast-proxy", PROXY, "true", transport="responses"))
    overrides = resolve_fast_mode_overrides(model, provider="custom", base_url=PROXY, tier=tier)
    assert overrides == {"service_tier": tier}

    for api_mode in ("codex_responses", "chat_completions"):
        kwargs = get_transport(api_mode).build_kwargs(
            model=model, messages=[{"role": "user", "content": "hi"}], tools=[], base_url=PROXY,
            request_overrides=overrides)
        assert kwargs["service_tier"] == tier, api_mode
        assert "speed" not in kwargs and "speed" not in (kwargs.get("extra_body") or {})


def _messages_kwargs(base_url):
    from agent.anthropic_adapter import build_anthropic_kwargs

    return build_anthropic_kwargs(
        model="claude-opus-4-8", messages=[{"role": "user", "content": [{"type": "text", "text": "hi"}]}],
        tools=None, max_tokens=None, reasoning_config=None, fast_mode=True, base_url=base_url)


def test_anthropic_wire_sends_speed_only_to_opted_in_messages_proxy(write_config):
    write_config(
        "providers:\n" + _provider("claude-proxy", MESSAGES, "true", transport="anthropic_messages")
        + _provider("fast-proxy", PROXY, "true") + _provider("plain-proxy", OTHER, transport="anthropic_messages"))

    opted = _messages_kwargs(MESSAGES)
    assert opted["extra_body"]["speed"] == "fast"
    assert "fast-mode" in opted["extra_headers"]["anthropic-beta"]

    # Opted in for ``service_tier`` only (no Messages transport declared), and not opted in at all.
    for base_url in (PROXY, OTHER):
        plain = _messages_kwargs(base_url)
        assert plain.get("extra_body", {}).get("speed") is None
        assert "extra_headers" not in plain
