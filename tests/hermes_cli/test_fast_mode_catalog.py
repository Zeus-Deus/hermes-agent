"""Fast mode on a custom Responses endpoint follows the tiers its own ``/models`` catalog advertises.

A ``providers:`` entry with ``transport: codex_responses`` and no ``capabilities.fast_mode`` offers,
per model, exactly the ``service_tiers`` / ``additional_speed_tiers`` its Codex-shaped catalog lists.
``fast_mode: false`` turns that off, ``fast_mode: true`` keeps the static opt-in, and an unreachable or
silent catalog behaves like the release (no tier). The catalog is cached in memory only.
"""

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import httpx
import pytest

from hermes_cli.models import resolve_fast_mode_overrides

PROXY = "http://127.0.0.1:18090/v1"
HINT = "capabilities: {fast_mode: true}"

# The shape a Codex-compatible proxy publishes (fields as served by a live gateway).
CATALOG = {"models": [
    {"slug": "gpt-6.2-sol", "context_window": 272000,
     "service_tiers": [{"id": "priority", "name": "Fast"}, {"id": "ultrafast", "name": "Ultrafast"}],
     "additional_speed_tiers": ["fast", "ultrafast"]},
    {"slug": "gpt-6.1-sol", "service_tiers": [{"id": "priority", "name": "Fast"}], "additional_speed_tiers": ["fast"]},
    {"slug": "codex-auto-review", "service_tiers": [{"id": "priority", "name": "Fast"}],
     "additional_speed_tiers": ["fast"]},
    {"slug": "proxy-alias-fast", "additional_speed_tiers": ["fast"]},
    {"slug": "gpt-6-chat-thinking", "service_tiers": [], "additional_speed_tiers": []},
    {"slug": "claude-opus-5-5", "service_tiers": [], "additional_speed_tiers": []},
]}


class _Response:
    def __init__(self, status_code, body):
        self.status_code, self._body = status_code, body

    def json(self):
        return self._body


@pytest.fixture(autouse=True)
def _fresh_catalogs():
    from agent import codex_service_tiers

    def clear():
        getattr(codex_service_tiers, "clear_route_catalogs", lambda: None)()
        getattr(codex_service_tiers, "_KEY_CMD_SOURCES", {}).clear()

    clear()
    yield
    clear()


@pytest.fixture
def write_config(tmp_path, monkeypatch):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    monkeypatch.setattr(Path, "home", lambda: tmp_path)

    def _write(text: str) -> None:
        (tmp_path / "config.yaml").write_text(text, encoding="utf-8")

    return _write


@pytest.fixture
def proxy(monkeypatch):
    """Serve ``body`` (or raise ``error``) for catalog GETs and record each request."""
    state = SimpleNamespace(calls=[], body=CATALOG, status=200, error=None)

    def fake_get(url, *, headers=None, **_kwargs):
        state.calls.append((url, dict(headers or {})))
        if state.error is not None:
            raise state.error
        return _Response(state.status, state.body)

    monkeypatch.setattr("agent.model_metadata_http.get", fake_get)
    return state


def _entry(key="ai-proxy", url=PROXY, *, transport="codex_responses", fast_mode=None, cred="    api_key: sk-test\n",
           extra=""):
    block = f"  {key}:\n    api: {url}\n" + cred
    if transport:
        block += f"    transport: {transport}\n"
    if fast_mode is not None:
        block += f"    capabilities:\n      fast_mode: {fast_mode}\n"
    return block + extra


def _tiers(model, provider="custom:ai-proxy", base_url=PROXY):
    fast = resolve_fast_mode_overrides(model, provider=provider, base_url=base_url)
    ultra = resolve_fast_mode_overrides(model, provider=provider, base_url=base_url, tier="ultrafast")
    return (fast or {}).get("service_tier"), (ultra or {}).get("service_tier")


def test_advertised_tiers_are_offered_per_model_without_config(write_config, proxy):
    write_config("providers:\n" + _entry(extra="    extra_headers:\n      X-Tenant: t1\n"))

    assert _tiers("gpt-6.2-sol") == ("priority", "ultrafast")
    # The endpoint's list wins over Hermes' own: no Ultrafast where it is not advertised,
    assert _tiers("gpt-6.1-sol") == ("priority", None)
    # and Fast for models Hermes does not list (codex-named, proxy aliases).
    assert _tiers("codex-auto-review") == ("priority", None)
    assert _tiers("proxy-alias-fast") == ("priority", None)
    for model in ("gpt-6-chat-thinking", "claude-opus-5-5", "gpt-5.5", "unknown-model"):
        assert _tiers(model) == (None, None), model
    # Same answer through every label the runtime uses for this endpoint.
    assert resolve_fast_mode_overrides("gpt-6.2-sol", provider="custom", base_url=PROXY + "/") == {
        "service_tier": "priority"}
    assert resolve_fast_mode_overrides("gpt-6.2-sol", provider="custom:ai-proxy") == {"service_tier": "priority"}

    # One catalog read for all of it, with the entry's own credential and headers.
    assert len(proxy.calls) == 1
    url, headers = proxy.calls[0]
    assert url.startswith(PROXY + "/models?client_version=")
    assert headers == {"authorization": "Bearer sk-test", "x-tenant": "t1"}


def test_false_turns_the_catalog_off_and_true_keeps_the_static_opt_in(write_config, proxy):
    write_config("providers:\n" + _entry(fast_mode="false"))
    for model in ("gpt-6.2-sol", "gpt-6.1-sol", "codex-auto-review", "gpt-5.5"):
        assert _tiers(model) == (None, None), model

    write_config("providers:\n" + _entry(fast_mode="true"))
    assert _tiers("gpt-6.1-sol") == ("priority", "ultrafast")  # Hermes' own list, as before
    assert _tiers("codex-auto-review") == (None, None)
    assert proxy.calls == []


def test_alias_at_the_same_url_that_sets_the_flag_disables_the_catalog(write_config, proxy):
    write_config("providers:\n" + _entry() + _entry("ai-proxy-off", fast_mode="false"))

    for provider in ("custom", "custom:ai-proxy", "custom:ai-proxy-off"):
        assert _tiers("gpt-6.2-sol", provider=provider) == (None, None)
    assert proxy.calls == []


@pytest.mark.parametrize("failure", ["connect", "http-401", "openai-shape", "not-json"])
def test_unreachable_or_silent_catalog_behaves_like_the_release(write_config, proxy, failure):
    write_config("providers:\n" + _entry())
    if failure == "connect":
        proxy.error = httpx.ConnectError("refused")
    elif failure == "http-401":
        proxy.status = 401
    elif failure == "openai-shape":
        proxy.body = {"object": "list", "data": [{"id": "gpt-6.2-sol", "object": "model"}]}
    else:
        proxy.error = ValueError("not json")

    assert _tiers("gpt-6.2-sol") == (None, None)
    assert _tiers("gpt-5.5") == (None, None)
    calls = len(proxy.calls)
    assert _tiers("gpt-6.2-sol") == (None, None)
    assert len(proxy.calls) == calls  # remembered: the gate does not re-probe on every call


def test_unreadable_config_reads_no_catalog_and_offers_no_tier(write_config, proxy):
    from hermes_cli.config import load_config_readonly
    from hermes_cli.config_read_errors import FailedConfigRead
    from hermes_cli.inventory import _apply_capabilities

    write_config("providers:\n" + _entry())
    failed = FailedConfigRead(load_config_readonly(), error=OSError("EIO"))
    with patch("hermes_cli.config.load_config_readonly", return_value=failed):
        assert _tiers("gpt-6.2-sol") == (None, None)
    rows = [{"slug": "ai-proxy", "is_user_defined": True, "api_url": PROXY, "models": ["gpt-6.2-sol"]}]
    _apply_capabilities(rows, metadata_config=failed)
    assert rows[0]["capabilities"]["gpt-6.2-sol"]["fast"] is False and proxy.calls == []


@pytest.mark.parametrize("transport", [None, "chat_completions", "anthropic_messages"])
def test_only_a_responses_endpoint_reads_its_catalog(write_config, proxy, transport):
    write_config("providers:\n" + _entry(transport=transport))

    assert _tiers("gpt-6.2-sol") == (None, None)
    assert proxy.calls == []


@pytest.mark.parametrize("url,provider,model,expected", [
    ("https://api.openai.com/v1", "openai-api", "gpt-6.1-sol", ("priority", "ultrafast")),
    ("https://api.openai.com/v1", "custom:mine", "gpt-6.1-sol", (None, None)),
    ("https://chatgpt.com/backend-api/codex", "custom:mine", "codex-auto-review", (None, None)),
    ("https://eu.api.openai.com/v1", "custom:mine", "gpt-6.2-sol", (None, None)),
])
def test_custom_entry_never_reads_a_catalog_on_a_first_party_host(write_config, proxy, url, provider, model, expected):
    write_config("providers:\n" + _entry("mine", url))

    assert _tiers(model, provider=provider, base_url=url) == expected
    assert proxy.calls == []


def test_key_cmd_token_is_minted_once_and_never_used_as_cache_key(write_config, proxy, monkeypatch):
    from agent import codex_service_tiers, command_token_source

    mints = []
    monkeypatch.setattr(command_token_source, "_mint", lambda command, label: mints.append(command) or ("tok-1", 3600.0))
    write_config("providers:\n" + _entry(cred="    key_cmd: print-token --proxy\n"))

    for model in ("gpt-6.2-sol", "gpt-6.1-sol", "codex-auto-review", "gpt-5.5"):
        _tiers(model)

    assert _tiers("gpt-6.2-sol") == ("priority", "ultrafast")
    assert mints == ["print-token --proxy"]
    assert len(proxy.calls) == 1 and proxy.calls[0][1]["authorization"] == "Bearer tok-1"
    assert all("tok-1" not in key for key in codex_service_tiers._route_catalogs)


def test_failing_key_cmd_sends_no_unauthenticated_probe(write_config, proxy, monkeypatch):
    from agent import command_token_source

    def fail(command, label):
        raise command_token_source.CommandTokenError("helper failed")

    monkeypatch.setattr(command_token_source, "_mint", fail)
    write_config("providers:\n" + _entry(cred="    key_cmd: print-token\n"))

    assert _tiers("gpt-6.2-sol") == (None, None)
    assert proxy.calls == []


def test_model_picker_rows_carry_the_advertised_tiers_in_existing_fields(write_config, proxy):
    """``model.options`` rows: the same ``fast`` / ``ultrafast`` keys the Desktop and TUI already read."""
    from hermes_cli.inventory import _apply_capabilities

    write_config("providers:\n" + _entry())
    rows = [{"slug": "custom:ai-proxy", "api_url": PROXY,
             "models": ["gpt-6.2-sol", "gpt-6.1-sol", "codex-auto-review", "claude-opus-5-5", "gpt-5.5"]}]
    _apply_capabilities(rows)

    caps = rows[0]["capabilities"]
    assert caps["gpt-6.2-sol"]["fast"] is True and caps["gpt-6.2-sol"]["ultrafast"] is True
    assert caps["gpt-6.1-sol"]["fast"] is True and "ultrafast" not in caps["gpt-6.1-sol"]
    assert caps["codex-auto-review"]["fast"] is True and "ultrafast" not in caps["codex-auto-review"]
    for model in ("claude-opus-5-5", "gpt-5.5"):
        assert caps[model]["fast"] is False and "ultrafast" not in caps[model]
    for model_caps in caps.values():
        assert set(model_caps) <= {"fast", "reasoning", "ultrafast", "can_disable_reasoning"}
    assert len(proxy.calls) == 1


def _tui_set_fast(model, value):
    from tui_gateway import server

    agent = SimpleNamespace(reasoning_config=None, service_tier=None, request_overrides={}, model=model,
                            provider="custom", base_url=PROXY, api_key="sk-test", session_id="sess")
    session = {"session_key": "k1", "agent": agent}
    with patch.dict(server._sessions, {"s1": session}, clear=False), \
            patch.object(server, "_write_config_key"), \
            patch.object(server, "_persist_live_session_runtime"), patch.object(server, "_emit"), \
            patch.object(server, "_session_info", return_value={}):
        response = server._methods["config.set"]("rid-1", {"key": "fast", "session_id": "s1", "value": value})
    return response, agent


def test_tui_and_desktop_fast_toggle_follow_the_catalog(write_config, proxy):
    from tui_gateway import server

    write_config("providers:\n" + _entry())

    response, agent = _tui_set_fast("gpt-6.2-sol", "ultrafast")
    assert response["result"]["value"] == "ultrafast"
    assert agent.request_overrides == {"service_tier": "ultrafast"}

    response, agent = _tui_set_fast("gpt-6.1-sol", "ultrafast")
    assert response["error"]["code"] == 4002 and agent.service_tier is None

    live = SimpleNamespace(api_mode="codex_responses", base_url=PROXY)
    assert server._fast_tier_applies(live, "gpt-6.1-sol", "custom", route_known=True, tier="priority") is True
    assert server._fast_tier_applies(live, "gpt-6.1-sol", "custom", route_known=True, tier="ultrafast") is False


@pytest.mark.parametrize("tier", ["priority", "ultrafast"])
def test_advertised_tier_reaches_the_responses_request(write_config, proxy, tier):
    import agent.transports.codex  # noqa: F401  (registers the transport)
    from agent.transports import get_transport

    write_config("providers:\n" + _entry())
    overrides = resolve_fast_mode_overrides("gpt-6.2-sol", provider="custom", base_url=PROXY, tier=tier)

    kwargs = get_transport("codex_responses").build_kwargs(
        model="gpt-6.2-sol", messages=[{"role": "user", "content": "hi"}], tools=[], base_url=PROXY,
        request_overrides=overrides)
    assert kwargs["service_tier"] == tier


# ---- discoverability -------------------------------------------------------------------------


def test_hint_names_the_opt_in_only_where_it_would_help(write_config, proxy):
    from hermes_cli.config_providers import custom_fast_mode_hint

    write_config("providers:\n" + _entry() + _entry("claude-proxy", "http://127.0.0.1:18091/anthropic",
                                                    transport="anthropic_messages"))
    # Hermes lists gpt-5.5 as fast-capable, the catalog does not advertise it: say how to opt in.
    assert HINT in custom_fast_mode_hint("gpt-5.5", "custom", PROXY)
    assert HINT in custom_fast_mode_hint("claude-opus-5-5", "custom", "http://127.0.0.1:18091/anthropic")
    # Advertised already, not a listed model, or a flag on a transport that cannot carry the field: no hint.
    assert custom_fast_mode_hint("gpt-6.2-sol", "custom", PROXY) == ""
    assert custom_fast_mode_hint("my-local-model", "custom", PROXY) == ""
    assert custom_fast_mode_hint("claude-opus-5-5", "custom", PROXY) == ""
    # First-party routes never get it.
    assert custom_fast_mode_hint("gpt-5.5", "openrouter", "https://openrouter.ai/api/v1") == ""
    assert custom_fast_mode_hint("gpt-5.5", "openai-api", "https://api.openai.com/v1") == ""

    write_config("providers:\n" + _entry(fast_mode="false"))
    assert custom_fast_mode_hint("gpt-5.5", "custom", PROXY) == ""  # the user's explicit choice


def test_tui_refusal_carries_the_hint(write_config, proxy):
    write_config("providers:\n" + _entry())

    response, _agent = _tui_set_fast("gpt-5.5", "fast")
    assert response["error"]["code"] == 4002
    assert HINT in response["error"]["message"]


def test_cli_fast_prints_the_hint_when_the_endpoint_takes_no_tier(write_config, proxy):
    from hermes_cli import cli_commands_mixin
    from hermes_cli.cli_commands_mixin import CLICommandsMixin

    write_config("providers:\n" + _entry())
    printed = []
    for model, expect_hint in (("gpt-5.5", True), ("gpt-6.2-sol", False)):
        stub = SimpleNamespace(service_tier=None, provider="custom", base_url=PROXY, model=model, agent=None,
                               _fast_command_available=lambda: True)
        printed.clear()
        with patch.object(cli_commands_mixin, "_cp", side_effect=lambda *lines: printed.extend(lines)), \
                patch.object(cli_commands_mixin, "_retire_agent"):
            CLICommandsMixin._handle_fast_command(stub, "/fast fast")
        assert stub.service_tier == "priority"
        assert any(HINT in str(line) for line in printed) is expect_hint, model


@pytest.mark.asyncio
async def test_messaging_fast_refusal_carries_the_hint(write_config, proxy, monkeypatch, tmp_path):
    import gateway.run as gateway_run
    from tests.gateway.test_fast_command import _make_event, _make_runner, _tier_overrides

    write_config("providers:\n" + _entry())
    monkeypatch.setattr(gateway_run, "_hermes_home", tmp_path)
    monkeypatch.setattr(gateway_run, "_load_gateway_config", dict)
    for model, accepted in (("gpt-5.5", False), ("gpt-6.2-sol", True)):
        runner = _make_runner()
        event = _make_event("/fast fast")
        session_key = runner._session_key_for_source(event.source)
        runner._session_model_overrides[session_key] = {
            "model": model, "provider": "custom", "base_url": PROXY, "api_key": "sk-test"}
        monkeypatch.setattr(gateway_run, "_resolve_gateway_model", lambda config=None, m=model: m)

        response = await runner._handle_fast_command(event)

        assert (HINT in response) is not accepted, model
        assert (session_key in _tier_overrides(runner)) is accepted, model
