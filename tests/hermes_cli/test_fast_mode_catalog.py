"""A trusted Responses proxy advertises model speeds on its own authenticated catalog."""
import json
from types import SimpleNamespace

import httpx
import pytest
import hermes_yaml as yaml
from openai import OpenAI

from agent.fast_mode import effective_request_overrides
from agent.transports.codex import ResponsesApiTransport
from hermes_cli.inventory import _apply_capabilities
from hermes_cli.models import clear_provider_models_cache, model_supports_fast_mode, resolve_fast_mode_overrides
from hermes_constants import get_hermes_home

BASE = "https://proxy.example.com/tenant/v1"
BOTH = [{"id": "priority"}, {"id": "ultrafast"}]
ABSENT = object()  # Omits the key from the written entry.


def entry_for(**changes):
    entry = {"api": BASE, "name": "Example Endpoint", "api_key": "test-endpoint-key",
             "transport": "responses", "extra_headers": {"X-Tenant": "example"},
             "capabilities": {"fast_mode": "catalog"}, **changes}
    return {key: value for key, value in entry.items() if value is not ABSENT}


def configure(**changes):
    (get_hermes_home() / "config.yaml").write_text(yaml.safe_dump({"providers": {"example": entry_for(**changes)}}))


@pytest.fixture
def proxy(monkeypatch):
    catalog = [
        {"slug": "gpt-6.2-sol", "service_tiers": BOTH},
        {"slug": "gpt-6.2-astra", "service_tiers": BOTH[:1]},
        {"slug": "gpt-6.1-sol", "service_tiers": [], "additional_speed_tiers": ["fast", "ultrafast"]},
        {"slug": "future-model", "service_tiers": BOTH},
        {"slug": "claude-sonnet-4-6", "service_tiers": BOTH},
        {"slug": "grok-4.6", "service_tiers": BOTH},
        {"slug": "malformed", "service_tiers": {}, "additional_speed_tiers": ["fast"]},
    ]
    state = SimpleNamespace(catalog=catalog, status=200, probes=[], bodies=[])

    def respond(self, request):
        if request.method == "POST":
            assert str(request.url) == BASE + "/responses"
            state.bodies.append(json.loads(request.content))
            return httpx.Response(200, json={"id": "resp_test", "object": "response"})
        state.probes.append(request)
        if (request.headers.get("authorization") != "Bearer test-endpoint-key"
                or request.headers.get("X-Tenant") != "example"):
            return httpx.Response(401)
        if state.status == 307:
            return httpx.Response(307, headers={"location": "https://elsewhere.example/models"})
        return httpx.Response(state.status, json={"models": state.catalog})

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", respond)
    configure()
    return state


def test_picker_and_interactive_checks_follow_exact_advertised_models(proxy):
    models = [item["slug"] for item in proxy.catalog] + ["vendor/future-model", "gpt-5.5"]
    rows = [{"slug": "example", "api_url": BASE, "models": models}]
    _apply_capabilities(rows)
    for model in models:
        fast = model in {"gpt-6.2-sol", "gpt-6.2-astra", "future-model"}
        ultra = model in {"gpt-6.2-sol", "future-model"}
        caps = rows[0]["capabilities"][model]
        assert caps["fast"] is fast, model
        assert bool(caps.get("ultrafast")) is ultra, model
        assert model_supports_fast_mode(model, provider="custom", base_url=BASE) is fast
        overrides = resolve_fast_mode_overrides(model, provider="custom:example", tier="ultrafast")
        assert overrides == ({"service_tier": "ultrafast"} if ultra else None)
    assert len(proxy.probes) == 1
    assert str(proxy.probes[0].url).startswith(BASE + "/models?client_version=")


def test_unbound_runtime_headers_cannot_reuse_picker_catalog(proxy):
    route = {"provider": "custom:example", "base_url": BASE}
    assert resolve_fast_mode_overrides("future-model", tier="ultrafast", **route) == {"service_tier": "ultrafast"}
    with OpenAI(api_key="test-endpoint-key", base_url=BASE) as sdk:
        agent = SimpleNamespace(**route, api_mode="codex_responses", api_key=sdk.api_key,
                                model="future-model", client=sdk, request_overrides={"service_tier": "ultrafast"})
        kwargs = ResponsesApiTransport().build_kwargs(
            model=agent.model, messages=[{"role": "user", "content": "hello"}], tools=[], **route,
            request_overrides=effective_request_overrides(agent))
        sdk.responses.create(**kwargs)
    assert "service_tier" not in proxy.bodies[-1]


def test_responses_sdk_omits_unavailable_pinned_tier_and_preserves_other_options(proxy):
    agent = SimpleNamespace(provider="custom:example", base_url=BASE, api_mode="codex_responses",
                            api_key="test-endpoint-key", model="gpt-6.2-sol")
    messages = [{"role": "user", "content": "hello"}]
    with OpenAI(api_key=agent.api_key, base_url=BASE, default_headers={"X-Tenant": "example"}) as sdk:
        agent.client = sdk
        for model, preference, expected in [
            ("gpt-6.2-sol", "ultrafast", "ultrafast"), ("gpt-6.2-astra", "ultrafast", None),
            ("gpt-6.2-astra", "priority", "priority"), ("gpt-6.1-sol", "priority", None),
            ("future-model", None, None),
        ]:
            agent.request_overrides = {"model": model, "max_output_tokens": 37}
            if preference:
                agent.request_overrides["service_tier"] = preference
            kwargs = ResponsesApiTransport().build_kwargs(
                model=agent.model, messages=messages, tools=[], provider=agent.provider, base_url=BASE,
                request_overrides=effective_request_overrides(agent))
            sdk.responses.create(**kwargs)
            body = proxy.bodies[-1]
            assert body["model"] == model and body["max_output_tokens"] == 37
            assert body.get("service_tier") == expected
            assert ("service_tier" in body) == bool(expected)
            assert agent.request_overrides.get("service_tier") == preference


@pytest.mark.parametrize("status", [503, 307])
def test_failed_discovery_stays_normal_until_refresh(proxy, status):
    proxy.status = status
    route = {"provider": "custom", "base_url": BASE}
    assert resolve_fast_mode_overrides("gpt-6.2-sol", **route) is None
    count = len(proxy.probes)
    assert count and all(str(r.url).startswith(BASE + "/models?") for r in proxy.probes)
    proxy.status = 200
    assert resolve_fast_mode_overrides("gpt-6.2-sol", **route) is None
    assert len(proxy.probes) == count
    clear_provider_models_cache()
    assert resolve_fast_mode_overrides("gpt-6.2-sol", **route) == {"service_tier": "priority"}


def test_wrong_route_and_unrelated_models_never_probe(proxy):
    for provider, url, model in [
        ("custom:example", BASE + "/other", "gpt-6.2-sol"),
        ("another-provider", BASE, "gpt-6.2-sol"),
        ("custom:example", BASE, "anthropic/claude-opus-4-8"),
        ("custom:example", BASE, "x-ai/grok-4.6"),
    ]:
        assert resolve_fast_mode_overrides(model, provider=provider, base_url=url) is None
    configure(transport="chat_completions")
    assert resolve_fast_mode_overrides("gpt-6.2-sol", provider="custom", base_url=BASE) is None
    assert not proxy.probes


def test_named_catalog_uses_runtime_url_precedence(proxy):
    # The named runtime uses api before base_url. A conflicting compatibility field
    # must never receive the key, even when the picker supplies its URL explicitly.
    alternate = "https://other.example.com/v1"
    configure(base_url=alternate)
    route = {"provider": "custom:example"}
    assert resolve_fast_mode_overrides("future-model", base_url=alternate, **route) is None
    assert not proxy.probes
    assert resolve_fast_mode_overrides("future-model", **route) == {"service_tier": "priority"}
    assert str(proxy.probes[0].url).startswith(BASE + "/models?")


def test_headers_key_and_profile_scope_cached_results(proxy, tmp_path):
    from hermes_constants import reset_hermes_home_override, set_hermes_home_override

    route = {"provider": "custom:example-endpoint", "base_url": BASE}
    assert resolve_fast_mode_overrides("future-model", **route) == {"service_tier": "priority"}
    for changes in [{"extra_headers": {"X-Tenant": "different"}}, {"api_key": "different-key"}]:
        configure(**changes)
        assert resolve_fast_mode_overrides("future-model", **route) is None
    configure()
    assert resolve_fast_mode_overrides("future-model", **route) == {"service_tier": "priority"}
    second_home = tmp_path / "second"
    second_home.mkdir()
    token = set_hermes_home_override(second_home)
    try:
        configure()
        proxy.status = 401
        assert resolve_fast_mode_overrides("future-model", **route) is None
    finally:
        reset_hermes_home_override(token)
    assert resolve_fast_mode_overrides("future-model", **route) == {"service_tier": "priority"}


def test_failed_key_cmd_does_not_probe_anonymously(proxy, monkeypatch):
    from agent import command_token_source

    monkeypatch.setattr(command_token_source, "_mint", lambda *args: ("", None))
    configure(key_cmd="example-token-helper")
    assert resolve_fast_mode_overrides("future-model", provider="example", base_url=BASE) is None
    assert not proxy.probes


def test_catalog_key_cmd_and_request_share_the_runtime_token_source(proxy, monkeypatch):
    from agent import command_token_source

    minted = iter(["test-endpoint-key", "separate-token"])
    monkeypatch.setattr(command_token_source, "_mint", lambda *args: (next(minted), 3600))
    configure(key_cmd="example-token-helper")
    source = command_token_source.build_command_token_provider("example-token-helper", "example")
    agent = SimpleNamespace(provider="custom", requested_provider="example", base_url=BASE,
                            api_mode="codex_responses", api_key=source, model="future-model",
                            _client_kwargs={"default_headers": {"X-Tenant": "example"}},
                            request_overrides={"service_tier": "ultrafast"})
    assert source() == "test-endpoint-key"
    assert effective_request_overrides(agent) == {"service_tier": "ultrafast"}
    assert len(proxy.probes) == 1


def test_shared_url_uses_the_named_tenant_for_picker_and_cli_turn(proxy):
    from cli import HermesCLI
    from hermes_cli.runtime_provider import resolve_runtime_provider

    path = get_hermes_home() / "config.yaml"
    entry = yaml.safe_load(path.read_text())["providers"]["example"]
    path.write_text(yaml.safe_dump({"providers": {
        "a": {**entry, "name": "First", "extra_headers": {"X-Tenant": "other"}},
        "b": {**entry, "name": "Second"},
    }}))
    model = "future-model"
    assert resolve_fast_mode_overrides(model, provider="custom:a", base_url=BASE) is None
    runtime = resolve_runtime_provider(requested="custom:second", target_model=model)
    assert runtime["provider"] == "custom" and runtime["api_mode"] == "codex_responses"
    shell = SimpleNamespace(model=model, agent=None, service_tier="ultrafast", acp_command=None, acp_args=[],
                            **{k: runtime[k] for k in ("provider", "requested_provider", "base_url", "api_mode", "api_key")})
    assert HermesCLI._fast_command_available(shell)
    assert HermesCLI._resolve_turn_agent_config(shell, "hello")["request_overrides"] == {"service_tier": "ultrafast"}


@pytest.mark.parametrize("model_only", [False, True])
def test_lazy_session_rejects_ultrafast_for_priority_only_proxy_model(proxy, monkeypatch, model_only):
    from tui_gateway import server

    # The TUI server caches its process home; the pytest profile changes per case.
    monkeypatch.setattr(server, "_hermes_home", str(get_hermes_home()))
    model_route = {"provider": "example", "base_url": BASE}
    if model_only:
        config_path = get_hermes_home() / "config.yaml"
        config = yaml.safe_load(config_path.read_text())
        config["model"] = {"default": "gpt-6.2-sol", **model_route}
        config_path.write_text(yaml.safe_dump(config))
        model_route = {}
    session = {"agent": None, "model_override": {"model": "gpt-6.2-astra", **model_route}}
    monkeypatch.setitem(server._sessions, "draft", session)
    def select(mode):
        return server._methods["config.set"]("rid", {"key": "fast", "session_id": "draft", "value": mode})
    assert select("ultrafast").get("error")
    assert select("fast")["result"]["value"] == "fast"
    session["model_override"]["model"] = "future-model"
    assert select("ultrafast")["result"]["value"] == "ultrafast"


def test_deferred_agent_uses_catalog_preference_on_the_wire(proxy):
    from run_agent import AIAgent

    agent = AIAgent(model="future-model", provider="custom", requested_provider="custom:example", base_url=BASE,
                    api_mode="codex_responses", api_key="test-endpoint-key", quiet_mode=True, skip_memory=True,
                    skip_context_files=True, enabled_toolsets=[], service_tier="ultrafast")
    try:
        for preference, expected in [("ultrafast", "ultrafast"), (None, None)]:
            agent.service_tier = preference
            kwargs = agent._build_api_kwargs([{"role": "user", "content": "hello"}], [])
            agent.client.responses.create(**kwargs)
            assert proxy.bodies[-1].get("service_tier") == expected
    finally:
        agent.client.close()


def test_sdk_body_model_and_bound_client_url_determine_catalog_ceiling(proxy):
    agent = SimpleNamespace(provider="custom", base_url=BASE, api_mode="codex_responses",
                            model="future-model", api_key="test-endpoint-key",
                            _client_kwargs={"base_url": BASE, "default_headers": {"X-Tenant": "example"}},
                            request_overrides={"service_tier": "ultrafast", "extra_body": {"model": "gpt-6.2-astra"}})
    assert effective_request_overrides(agent) == {"extra_body": {"model": "gpt-6.2-astra"}}
    proxy.probes.clear()
    clear_provider_models_cache()
    agent._client_kwargs["base_url"] = "https://other.example/v1"
    agent.request_overrides = {"service_tier": "ultrafast"}
    assert effective_request_overrides(agent) == {}
    assert not proxy.probes


# ─── An omitted ``capabilities.fast_mode`` reads the catalog of a configured Responses endpoint ───

OFFERS = {"gpt-6.2-sol": (True, True), "gpt-6.2-astra": (True, False),
          "gpt-6.1-sol": (False, False), "gpt-5.5": (False, False)}  # both, one, empty, absent


@pytest.mark.parametrize("capabilities", [ABSENT, {}, {"fast_mode": "catalog"}], ids=["absent", "empty", "catalog"])
def test_omitted_flag_reads_the_same_catalog_as_explicit_catalog(proxy, capabilities):
    configure(capabilities=capabilities)
    rows = [{"slug": "example", "api_url": BASE, "models": list(OFFERS)}]
    _apply_capabilities(rows)
    for model, (fast, ultra) in OFFERS.items():
        caps = rows[0]["capabilities"][model]
        assert (caps["fast"], bool(caps.get("ultrafast"))) == (fast, ultra), model
        expected = {"service_tier": "ultrafast"} if ultra else None
        assert resolve_fast_mode_overrides(model, provider="custom:example", tier="ultrafast") == expected
    assert len(proxy.probes) == 1


def test_automatic_route_keeps_normal_tier_free_and_sends_only_a_selected_offer(proxy):
    configure(capabilities=ABSENT)
    agent = SimpleNamespace(provider="custom:example", base_url=BASE, api_mode="codex_responses",
                            api_key="test-endpoint-key", model="gpt-6.2-sol")
    with OpenAI(api_key=agent.api_key, base_url=BASE, default_headers={"X-Tenant": "example"}) as sdk:
        agent.client = sdk
        for model, preference, expected in [
            ("gpt-6.2-sol", None, None), ("gpt-6.2-sol", "ultrafast", "ultrafast"),
            ("gpt-6.2-astra", "priority", "priority"), ("gpt-6.2-astra", "ultrafast", None),
            ("gpt-6.1-sol", "priority", None), ("gpt-5.5", "priority", None),
        ]:
            agent.model = model
            agent.request_overrides = {"service_tier": preference} if preference else {}
            kwargs = ResponsesApiTransport().build_kwargs(
                model=model, messages=[{"role": "user", "content": "hello"}], tools=[], provider=agent.provider,
                base_url=BASE, request_overrides=effective_request_overrides(agent))
            sdk.responses.create(**kwargs)
            assert proxy.bodies[-1].get("service_tier") == expected, (model, preference)
            assert ("service_tier" in proxy.bodies[-1]) == bool(expected)


@pytest.mark.parametrize("value", [False, "false", "true", "yes", "Catalog", "catalog ", 1, None, [], {}])
def test_explicit_opt_out_or_malformed_mode_never_probes(proxy, value):
    configure(capabilities={"fast_mode": value})
    for route in [{"provider": "custom:example"}, {"provider": "custom", "base_url": BASE}]:
        assert resolve_fast_mode_overrides("gpt-6.2-sol", **route) is None
        assert resolve_fast_mode_overrides("gpt-6.2-sol", tier="ultrafast", **route) is None
    rows = [{"slug": "example", "api_url": BASE, "models": ["gpt-6.2-sol"]}]
    _apply_capabilities(rows)
    assert rows[0]["capabilities"]["gpt-6.2-sol"]["fast"] is False
    assert not proxy.probes


@pytest.mark.parametrize("capabilities", ["not-a-mapping", None])
def test_malformed_capabilities_block_is_an_opt_out(proxy, capabilities):
    configure(capabilities=capabilities)
    assert resolve_fast_mode_overrides("gpt-6.2-sol", provider="custom:example") is None
    assert not proxy.probes


def write_aliases(**aliases):
    (get_hermes_home() / "config.yaml").write_text(yaml.safe_dump({"providers": {
        key: entry_for(name=key.title(), **changes) for key, changes in aliases.items()}}))


@pytest.mark.parametrize("alias", [
    {"capabilities": {"fast_mode": False}}, {"capabilities": {"fast_mode": "bogus"}},
    {"capabilities": ABSENT, "discover_models": False}, {"capabilities": ABSENT, "transport": "chat_completions"},
], ids=["false", "malformed", "discovery-off", "chat-completions"])
def test_an_alias_that_does_not_opt_in_keeps_the_shared_url_normal(proxy, alias):
    write_aliases(example={"capabilities": ABSENT}, alias=alias)
    for provider in ("custom", "custom:example", "custom:alias"):
        assert resolve_fast_mode_overrides("gpt-6.2-sol", provider=provider, base_url=BASE) is None, provider
    assert not proxy.probes


def test_implicit_and_explicit_catalog_aliases_agree(proxy):
    write_aliases(example={"capabilities": ABSENT}, alias={})
    for provider in ("custom", "custom:example", "custom:alias"):
        assert resolve_fast_mode_overrides("gpt-6.2-sol", provider=provider, base_url=BASE) == {
            "service_tier": "priority"}, provider
    assert len(proxy.probes) == 1


@pytest.mark.parametrize("discover", [False, "false", "no"])
def test_discover_models_false_disables_only_the_automatic_catalog(proxy, discover):
    configure(capabilities=ABSENT, discover_models=discover)
    assert resolve_fast_mode_overrides("gpt-6.2-sol", provider="custom:example") is None
    assert not proxy.probes
    configure(discover_models=discover)  # An explicit catalog still wins.
    assert resolve_fast_mode_overrides("gpt-6.2-sol", provider="custom:example") == {"service_tier": "priority"}
    assert len(proxy.probes) == 1


def test_automatic_catalog_skips_non_responses_unconfigured_and_one_off_routes(proxy):
    configure(capabilities=ABSENT, transport="chat_completions")
    assert resolve_fast_mode_overrides("gpt-6.2-sol", provider="custom:example") is None
    assert resolve_fast_mode_overrides("gpt-6.2-sol", provider="custom", base_url=BASE) is None
    configure(capabilities=ABSENT)
    for route in [{"provider": "custom", "base_url": "https://unlisted.example.com/v1"},
                  {"provider": "custom"}, {"provider": "custom:example", "base_url": BASE + "/other"},
                  {"provider": "custom:example", "api_mode": "chat_completions"}]:
        assert resolve_fast_mode_overrides("gpt-6.2-sol", **route) is None, route
    assert not proxy.probes
    (get_hermes_home() / "config.yaml").write_text("{}")
    assert resolve_fast_mode_overrides("gpt-6.2-sol", provider="custom", base_url=BASE) is None
    assert not proxy.probes


@pytest.mark.parametrize("changes", [{"api_key": "wrong-key"}, {"extra_headers": {"X-Tenant": "other"}}])
def test_automatic_catalog_is_scoped_to_the_authenticated_route(proxy, changes):
    configure(capabilities=ABSENT, **changes)
    assert resolve_fast_mode_overrides("gpt-6.2-sol", provider="custom:example") is None
    count = len(proxy.probes)  # Rejected by the proxy; nothing is guessed from the model name.
    assert count and all(str(request.url).startswith(BASE + "/models?") for request in proxy.probes)
    assert resolve_fast_mode_overrides("gpt-6.2-astra", provider="custom:example") is None
    assert len(proxy.probes) == count


@pytest.mark.parametrize("status", [503, 307])
def test_unavailable_automatic_catalog_stays_normal_without_reprobing(proxy, status):
    configure(capabilities=ABSENT)
    proxy.status = status
    assert resolve_fast_mode_overrides("gpt-6.2-sol", provider="custom:example") is None
    count = len(proxy.probes)  # One discovery (with its own client-version retry) per route, not per model.
    assert count and all(str(request.url).startswith(BASE + "/models?") for request in proxy.probes)
    rows = [{"slug": "example", "api_url": BASE, "models": list(OFFERS)}]
    _apply_capabilities(rows)
    assert not any(caps["fast"] or caps.get("ultrafast") for caps in rows[0]["capabilities"].values())
    assert len(proxy.probes) == count


# ─── Picker opens: the active row discovers, a saved inactive row reads only cached offers ───

def count_mints(monkeypatch):
    from agent import command_token_source

    minted = []

    def mint(command, _label):
        minted.append(command)
        return "test-endpoint-key", 3600
    monkeypatch.setattr(command_token_source, "_mint", mint)
    return minted


@pytest.mark.parametrize("credential", [{"api_key": "test-endpoint-key"}, {"key_cmd": "example-token-helper"}],
                         ids=["api-key", "key-cmd"])
def test_saved_inactive_row_reuses_cached_offers_without_probing_or_minting(proxy, monkeypatch, credential):
    minted = count_mints(monkeypatch)
    configure(capabilities=ABSENT, **credential)
    rows = [{"slug": "example", "api_url": BASE, "models": ["gpt-6.2-sol", "gpt-6.2-astra"]}]
    _apply_capabilities(rows, catalog_probe=lambda row: False)
    assert rows[0]["capabilities"]["gpt-6.2-sol"]["fast"] is False
    assert not proxy.probes and not minted
    assert resolve_fast_mode_overrides("gpt-6.2-sol", provider="custom:example") == {"service_tier": "priority"}
    probes, mints = len(proxy.probes), len(minted)
    assert probes == 1
    _apply_capabilities(rows, catalog_probe=lambda row: False)
    caps = rows[0]["capabilities"]
    assert caps["gpt-6.2-sol"]["fast"] and caps["gpt-6.2-sol"].get("ultrafast")
    assert caps["gpt-6.2-astra"]["fast"] and not caps["gpt-6.2-astra"].get("ultrafast")
    assert (len(proxy.probes), len(minted)) == (probes, mints)


def test_cached_key_cmd_offers_stay_in_their_profile_and_command(proxy, monkeypatch, tmp_path):
    from hermes_constants import reset_hermes_home_override, set_hermes_home_override

    count_mints(monkeypatch)
    configure(capabilities=ABSENT, key_cmd="example-token-helper")
    assert resolve_fast_mode_overrides("gpt-6.2-sol", provider="custom:example") == {"service_tier": "priority"}

    def cache_only():
        return resolve_fast_mode_overrides("gpt-6.2-sol", provider="custom:example", catalog_probe=False)
    configure(capabilities=ABSENT, key_cmd="different-token-helper")
    assert cache_only() is None
    configure(capabilities=ABSENT, key_cmd="example-token-helper", extra_headers={"X-Tenant": "other"})
    assert cache_only() is None
    second_home = tmp_path / "second"
    second_home.mkdir()
    token = set_hermes_home_override(second_home)
    try:
        configure(capabilities=ABSENT, key_cmd="example-token-helper")
        assert cache_only() is None
    finally:
        reset_hermes_home_override(token)
    configure(capabilities=ABSENT, key_cmd="example-token-helper")
    assert cache_only() == {"service_tier": "priority"}
    assert len(proxy.probes) == 1


def test_explicit_catalog_rows_keep_probing_on_picker_open(proxy):
    rows = [{"slug": "example", "api_url": BASE, "models": ["gpt-6.2-sol"]}]
    _apply_capabilities(rows, catalog_probe=lambda row: False)
    assert rows[0]["capabilities"]["gpt-6.2-sol"]["fast"] is True
    assert len(proxy.probes) == 1


def test_picker_payload_discovers_the_active_key_cmd_row_only(proxy, monkeypatch):
    from hermes_cli import model_switch
    from hermes_cli.inventory import ConfigContext, build_models_payload

    minted = count_mints(monkeypatch)
    other = "https://other-proxy.example.com/v1"
    (get_hermes_home() / "config.yaml").write_text(yaml.safe_dump({"providers": {
        "example": entry_for(capabilities=ABSENT, key_cmd="example-token-helper"),
        "saved": entry_for(name="Saved", api=other, capabilities=ABSENT, key_cmd="saved-token-helper"),
    }}))
    monkeypatch.setattr(model_switch, "list_authenticated_providers", lambda **_: [
        {"slug": "example", "api_url": BASE, "models": ["gpt-6.2-sol"], "is_current": True},
        {"slug": "saved", "api_url": other, "models": ["gpt-6.2-sol"], "is_current": False},
    ])
    ctx = ConfigContext(current_provider="example", current_model="gpt-6.2-sol", current_base_url=BASE,
                        user_providers={}, custom_providers=[])
    payload = build_models_payload(ctx, capabilities=True, probe_custom_providers=False,
                                   probe_current_custom_provider=True)
    caps = {row["slug"]: row["capabilities"]["gpt-6.2-sol"] for row in payload["providers"]}
    assert caps["example"]["fast"] and caps["example"].get("ultrafast")
    assert caps["saved"]["fast"] is False
    assert minted == ["example-token-helper"]
    assert [str(request.url).split("?")[0] for request in proxy.probes] == [BASE + "/models"]
