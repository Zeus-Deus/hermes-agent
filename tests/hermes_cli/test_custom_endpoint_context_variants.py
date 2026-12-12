"""A custom Responses endpoint offers the large-context ``-900k`` pick its own catalog publishes.

A ``providers:`` entry with ``transport: codex_responses`` serves a Codex-shaped ``/models`` catalog.
For each model whose row publishes ``max_context_window`` above ``context_window``, that provider's
model list carries ``<slug>-900k`` right after the base id (as the ChatGPT/Codex subscription list
does), the variant's budget is ``min(900K, max_context_window)``, and ``/model`` accepts it. The
catalog is the endpoint's own, read with the entry's own credential and headers, and kept in memory
only. Where it cannot be read, nothing changes.
"""

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import httpx
import pytest

import agent.model_metadata as mm

RELAY = "https://relay.example/v1"
OTHER = "https://other-relay.example/v1"
MODELS = ["gpt-a", "gpt-b", "gpt-c", "gpt-d"]

# No slug here is on Hermes' offline allowlist: only the endpoint's catalog can extend them.
CATALOG = {"models": [
    {"slug": "gpt-a", "context_window": 272_000, "max_context_window": 872_000},
    {"slug": "gpt-b", "context_window": 272_000, "max_context_window": 1_050_000},  # above the 900K cap
    {"slug": "gpt-c", "context_window": 272_000, "max_context_window": 272_000},    # no larger window
    {"slug": "gpt-d", "context_window": 272_000},                                   # one window only
]}


class _Response:
    def __init__(self, status_code, body):
        self.status_code, self._body = status_code, body

    def json(self):
        return self._body


@pytest.fixture(autouse=True)
def _fresh_catalogs(monkeypatch):
    from agent import codex_service_tiers

    def clear():
        codex_service_tiers.clear_route_catalogs()
        codex_service_tiers._KEY_CMD_SOURCES.clear()

    monkeypatch.setattr(mm, "_codex_oauth_context_cache", {})
    monkeypatch.setattr(mm, "_codex_oauth_max_context_cache", {})
    clear()
    yield clear
    clear()


@pytest.fixture
def write_config(tmp_path, monkeypatch):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    # Only the configured endpoints appear in the picker: no ambient providers, no models.dev read.
    monkeypatch.setattr("agent.models_dev.fetch_models_dev", dict)
    monkeypatch.setattr("hermes_cli.providers.HERMES_OVERLAYS", {})

    def _write(text: str) -> None:
        (tmp_path / "config.yaml").write_text(text, encoding="utf-8")

    return _write


@pytest.fixture
def relay(monkeypatch):
    """Serve each endpoint's Codex-shaped catalog (or raise ``error``) and record every request."""
    state = SimpleNamespace(calls=[], bodies={RELAY: CATALOG}, status=200, error=None)

    def fake_get(url, *, headers=None, **_kwargs):
        state.calls.append((url, {str(k).lower(): v for k, v in (headers or {}).items()}))
        if state.error is not None:
            raise state.error
        base, _, query = url.partition("/models?")
        if not query.startswith("client_version=") or base not in state.bodies:
            return _Response(404, {})
        return _Response(state.status, state.bodies[base])

    monkeypatch.setattr("agent.model_metadata_http.get", fake_get)
    state.catalog_reads = lambda: [(url.partition("/models?")[0], headers) for url, headers in state.calls
                                   if "/models?client_version=" in url]
    return state


def _entry(key="relay", url=RELAY, *, cred="    api_key: sk-relay\n", transport="codex_responses", extra=""):
    block = f"  {key}:\n    api: {url}\n{cred}    discover_models: false\n    models: [{', '.join(MODELS)}]\n"
    if transport:
        block += f"    transport: {transport}\n"
    return block + extra


def _config(*entries, model="gpt-a", provider="relay"):
    return f"model:\n  default: {model}\n  provider: {provider}\nproviders:\n" + "".join(entries)


def _payload(**flags):
    """The picker payload as the CLI ``/model`` builds it (``model.options`` decorates the same rows)."""
    from hermes_cli.inventory import build_models_payload, load_picker_context

    flags.setdefault("probe_custom_providers", False)
    return build_models_payload(load_picker_context(), capabilities=True, for_picker=True,
                                probe_current_custom_provider=True, **flags)


def _no_probe_models(slug="relay"):
    """A list built without leave to reach custom endpoints, as the messaging pickers build it."""
    from hermes_cli.inventory import load_picker_context
    from hermes_cli.model_switch_providers import list_picker_providers

    ctx = load_picker_context()
    rows = list_picker_providers(
        current_provider=ctx.current_provider, current_base_url=ctx.current_base_url,
        current_model=ctx.current_model, user_providers=ctx.user_providers,
        custom_providers=ctx.custom_providers, probe_custom_providers=False, probe_current_custom_provider=False)
    return _row({"providers": rows}, slug)["models"]


def _row(payload, slug="relay"):
    return next(row for row in payload["providers"] if row["slug"] == slug)


def _budget(model, *, provider="custom", base_url=RELAY, api_key="sk-relay"):
    return mm.get_model_context_length(model, base_url=base_url, api_key=api_key, provider=provider)


def _validate(model, provider="custom:relay", base_url=RELAY):
    from hermes_cli.models_validate import validate_requested_model

    return validate_requested_model(model, provider, api_key="sk-relay", base_url=base_url,
                                    api_mode="codex_responses")


@pytest.fixture
def no_plain_listing(monkeypatch):
    """The endpoint answers only the Codex catalog: the plain ``/models`` probe finds no listing."""
    monkeypatch.setattr("hermes_cli.models.probe_api_models", lambda *_a, **_k: {
        "models": None, "probed_url": RELAY + "/models", "resolved_base_url": RELAY,
        "suggested_base_url": None, "used_fallback": False})


# ---- 1. offer ---------------------------------------------------------------------------------


def test_model_list_offers_the_variant_right_after_each_base_the_catalog_extends(write_config, relay):
    write_config(_config(_entry()))

    row = _row(_payload())

    assert row["models"] == ["gpt-a", "gpt-a-900k", "gpt-b", "gpt-b-900k", "gpt-c", "gpt-d"]
    assert row["total_models"] == 6
    caps = row["capabilities"]
    # The budget label clients read: min(900K, the catalog's maximum).
    assert caps["gpt-a-900k"]["context_window"] == 872_000
    assert caps["gpt-b-900k"]["context_window"] == 900_000
    for base in MODELS:
        assert "context_window" not in caps[base], base
    assert relay.catalog_reads() == [(RELAY, {"authorization": "Bearer sk-relay"})]  # one read for all of it


def test_list_asks_only_an_endpoint_whose_speed_tiers_it_reads_anyway(write_config, relay):
    """With ``capabilities.fast_mode`` set the catalog is not read for speed tiers, so no list asks it
    for windows either, a refreshed one included. Using the variant reads it; the lists then offer it."""
    write_config(_config(_entry(extra="    capabilities:\n      fast_mode: false\n")))

    assert _row(_payload(probe_custom_providers=True))["models"] == MODELS
    assert relay.catalog_reads() == []

    assert _budget("gpt-a-900k") == 872_000
    row = _row(_payload())
    assert row["models"][:2] == ["gpt-a", "gpt-a-900k"]
    assert row["capabilities"]["gpt-a-900k"]["context_window"] == 872_000
    assert len(relay.catalog_reads()) == 2  # the entry's read, and the session key's own (the cap)


def test_provider_list_without_capabilities_asks_no_catalog(write_config, relay):
    """The bare provider list (alias lookups, prewarm, messaging pickers) may probe endpoints for
    their model listing; it never adds a catalog read of its own."""
    from hermes_cli.inventory import load_picker_context
    from hermes_cli.model_switch_providers import list_picker_providers

    write_config(_config(_entry()))
    ctx = load_picker_context()
    rows = list_picker_providers(
        current_provider=ctx.current_provider, current_base_url=ctx.current_base_url,
        current_model=ctx.current_model, user_providers=ctx.user_providers,
        custom_providers=ctx.custom_providers, probe_custom_providers=True, probe_current_custom_provider=True)

    assert _row({"providers": rows})["models"] == MODELS
    assert relay.catalog_reads() == []


@pytest.mark.parametrize("transport", [None, "chat_completions", "anthropic_messages"])
def test_only_a_responses_endpoint_is_asked(write_config, relay, transport):
    write_config(_config(_entry(transport=transport)))

    assert _row(_payload())["models"] == MODELS
    assert relay.catalog_reads() == []


def test_row_under_a_native_provider_name_is_not_offered_what_it_cannot_honour(write_config, relay):
    """A ``providers: openai-codex:`` entry on its own URL is labelled, budgeted and validated as the
    subscription provider, which never reads that endpoint's catalog: its row offers no variant."""
    from agent.codex_service_tiers import custom_route_context_variants

    relay.bodies[OTHER] = CATALOG
    write_config(_config(_entry(), _entry("openai-codex", OTHER)))

    rows = [row for row in _payload()["providers"] if row.get("api_url") == OTHER]
    assert [row["models"] for row in rows] == [MODELS]
    # A base listed twice gets its variant once.
    def variants(models):
        return custom_route_context_variants(models, provider="relay", base_url=RELAY, fetch=True)

    assert variants(["gpt-a", "gpt-c", "gpt-a"]) == ["gpt-a", "gpt-a-900k", "gpt-c", "gpt-a"]
    assert variants(["gpt-a", "gpt-a-900k", "gpt-c"]) == ["gpt-a", "gpt-a-900k", "gpt-c"]  # a second pass adds nothing


# ---- 2. budget --------------------------------------------------------------------------------


def test_session_on_the_variant_gets_the_catalog_budget(write_config, relay):
    write_config(_config(_entry()))

    assert _budget("gpt-a-900k") == 872_000
    assert _budget("gpt-b-900k") == 900_000  # never above the verified 900K cap
    # Same answer through every label the runtime uses for this endpoint.
    for provider in ("custom:relay", "relay"):
        assert _budget("gpt-a-900k", provider=provider) == 872_000, provider
    assert relay.catalog_reads() == [(RELAY, {"authorization": "Bearer sk-relay"})] * 2  # the entry's read, and the session key's own (the cap)


def test_budget_never_exceeds_the_catalog_maximum(write_config, relay):
    """An allowlisted base the catalog does not extend stays at the catalog's maximum, as before."""
    relay.bodies[RELAY] = {"models": [
        {"slug": "gpt-6.2-sol", "context_window": 272_000, "max_context_window": 272_000},
        {"slug": "gpt-a", "context_window": 272_000, "max_context_window": 400_000},
    ]}
    write_config(_config(_entry()))

    assert _budget("gpt-6.2-sol-900k") == 272_000
    assert _budget("gpt-a-900k") == 400_000


def test_session_that_does_not_name_its_entry_gets_no_more_than_every_entry_at_the_url_allows(
        write_config, relay, monkeypatch):
    """Two entries share one URL and their catalogs differ. A running session is a bare ``custom``
    route, which does not say which entry it is: its budget is one every entry's catalog allows."""
    import agent.model_metadata_http as http

    small = {"models": [{"slug": "gpt-a", "context_window": 272_000, "max_context_window": 400_000}]}
    shared = http.get

    def by_credential(url, *, headers=None, **kwargs):
        second = (headers or {}).get("authorization") == "Bearer sk-second" and "/models?client_version=" in url
        return _Response(200, small) if second else shared(url, headers=headers, **kwargs)

    monkeypatch.setattr(http, "get", by_credential)
    write_config(_config(_entry(), _entry("second", RELAY, cred="    api_key: sk-second\n")))

    assert _budget("gpt-a-900k", provider="custom:relay") == 872_000
    assert _budget("gpt-a-900k", provider="custom:second", api_key="sk-second") == 400_000
    for key in ("sk-relay", "sk-second"):
        assert _budget("gpt-a-900k", api_key=key) == 400_000
        # The second entry's catalog does not extend gpt-b at all.
        assert _budget("gpt-b-900k", api_key=key) == _budget("gpt-b", api_key=key) != 900_000


@pytest.mark.parametrize("failure", ["connect", "http-401", "openai-shape"])
def test_unreadable_catalog_resolves_as_before(write_config, relay, failure):
    write_config(_config(_entry()))
    if failure == "connect":
        relay.error = httpx.ConnectError("refused")
    elif failure == "http-401":
        relay.status = 401
    else:
        relay.bodies[RELAY] = {"object": "list", "data": [{"id": "gpt-a", "object": "model"}]}

    assert "gpt-a-900k" not in _row(_payload())["models"]
    # An allowlisted base keeps its offline answer; an unknown slug keeps the ordinary endpoint probes.
    assert _budget("gpt-6.2-sol-900k") == mm.CODEX_EXTENDED_CONTEXT_CAP
    assert _budget("gpt-a-900k") == mm._resolve_custom_endpoint_context_length("gpt-a-900k", RELAY, "sk-relay", "custom")
    reads = len(relay.catalog_reads())
    _row(_payload())
    assert len(relay.catalog_reads()) == reads  # remembered: the picker does not re-probe on every open


def test_offline_resolution_asks_nothing(write_config, relay):
    """The idle status meter resolves with the network and credentials off."""
    write_config(_config(_entry()))

    assert _budget("gpt-a-900k") == 872_000
    relay.calls.clear()
    with mm.model_metadata_http.offline():
        offline = _budget("gpt-a-900k")
    assert relay.calls == []
    assert offline == mm._catalog_or_fallback("gpt-a-900k", RELAY)  # the resolver's own offline answer


# ---- 3. base ids ------------------------------------------------------------------------------


def test_base_ids_resolve_as_before_and_read_no_catalog(write_config, relay):
    write_config(_config(_entry()))
    assert _budget("gpt-a-900k") == 872_000
    relay.calls.clear()

    # The larger window is used only when the variant is picked.
    assert _budget("gpt-a") == mm._resolve_custom_endpoint_context_length("gpt-a", RELAY, "sk-relay", "custom")
    assert _budget("gpt-6.2-sol") == mm._resolve_codex_oauth_context_length_with_source("gpt-6.2-sol")[0]
    assert relay.catalog_reads() == []


# ---- 4. validation ----------------------------------------------------------------------------


def test_model_command_accepts_an_offered_variant_and_refuses_the_rest_as_before(
        write_config, relay, no_plain_listing):
    write_config(_config(_entry()))

    # Not offered (no larger window, one window only, not in the catalog): the verdict any id this
    # endpoint cannot verify gets.
    for model in ("gpt-c-900k", "gpt-d-900k", "gpt-zz-900k"):
        assert _validate(model) == {**_validate("gpt-zz"), "message": _validate(model)["message"]}, model
        assert not _validate(model)["accepted"] and "was not saved" in _validate(model)["message"], model
    offered = _validate("gpt-a-900k")
    assert offered["accepted"] and offered["persist"] and offered["recognized"] and not offered["message"]
    assert _validate("gpt-a-900k", provider="custom")["accepted"]


def test_switching_to_the_variant_succeeds_through_the_model_command(write_config, relay, no_plain_listing):
    from hermes_cli.inventory import load_picker_context
    from hermes_cli.model_switch import switch_model

    write_config(_config(_entry()))
    ctx = load_picker_context()

    def switch(model):
        return switch_model(model, current_provider="relay", current_model="gpt-a", current_base_url=RELAY,
                            current_api_key="sk-relay", user_providers=ctx.user_providers,
                            custom_providers=ctx.custom_providers)

    assert not switch("gpt-c-900k").success
    result = switch("gpt-a-900k")
    assert result.success and result.new_model == "gpt-a-900k"


def test_saved_variant_pick_is_listed_in_place(write_config, relay):
    """A saved ``-900k`` pick is the row's own offered id, not an unknown model pinned to the front."""
    write_config(_config(_entry(), model="gpt-a-900k"))

    payload = _payload()

    assert payload["model"] == "gpt-a-900k"
    assert _row(payload)["models"] == ["gpt-a", "gpt-a-900k", "gpt-b", "gpt-b-900k", "gpt-c", "gpt-d"]


# ---- 5. no new setting ------------------------------------------------------------------------


def test_offer_needs_no_setting_and_fits_the_existing_wire_model(write_config, relay, tmp_path):
    from tui_gateway.contracts.config_free_tier_control import ModelCapabilities, ModelOptionProvider

    write_config(_config(_entry()))
    before = (tmp_path / "config.yaml").read_text(encoding="utf-8")

    row = _row(_payload())

    parsed = ModelOptionProvider.model_validate(row)  # the wire model clients already decode
    assert parsed.capabilities["gpt-a-900k"].context_window == 872_000
    for model, model_caps in row["capabilities"].items():
        assert set(model_caps) <= set(ModelCapabilities.model_fields), model
    assert (tmp_path / "config.yaml").read_text(encoding="utf-8") == before  # nothing was stored


# ---- 6. safety rules --------------------------------------------------------------------------


def test_each_catalog_is_read_with_its_own_entry_credential_and_headers(write_config, relay):
    relay.bodies[OTHER] = {"models": [{"slug": "gpt-a", "context_window": 272_000, "max_context_window": 500_000}]}
    write_config(_config(_entry(extra="    extra_headers:\n      X-Tenant: t1\n"),
                         _entry("other", OTHER, cred="    api_key: sk-other\n")))

    payload = _payload()  # a normal open: "other" is not the current endpoint

    assert _row(payload)["capabilities"]["gpt-a-900k"]["context_window"] == 872_000
    assert _row(payload, "other")["models"][:2] == ["gpt-a", "gpt-a-900k"]
    assert _row(payload, "other")["capabilities"]["gpt-a-900k"]["context_window"] == 500_000
    assert "gpt-b-900k" not in _row(payload, "other")["models"]
    # A session holding some other key: the entry's catalog decides, and the session key's own catalog
    # (here the same answer) may only lower it, as before this change.
    assert _budget("gpt-a-900k", base_url=OTHER, api_key="sk-session") == 500_000
    assert sorted(relay.catalog_reads(), key=repr) == [
        (OTHER, {"authorization": "Bearer sk-other"}),
        (OTHER, {"authorization": "Bearer sk-session"}),
        (RELAY, {"authorization": "Bearer sk-relay", "x-tenant": "t1"})]


def test_session_on_another_key_is_capped_by_that_keys_own_catalog(write_config, relay, monkeypatch):
    """A pooled or explicit key on another account: the entry's catalog allows 872K, the session key's
    own catalog stops at 400K. The session gets no more than its own account allows."""
    import agent.model_metadata_http as http

    small = {"models": [{"slug": "gpt-a", "context_window": 272_000, "max_context_window": 400_000}]}
    shared = http.get

    def by_credential(url, *, headers=None, **kwargs):
        sent = {str(name).lower(): value for name, value in (headers or {}).items()}
        pooled = sent.get("authorization") == "Bearer sk-pool" and "/models?client_version=" in url
        return _Response(200, small) if pooled else shared(url, headers=headers, **kwargs)

    monkeypatch.setattr(http, "get", by_credential)
    write_config(_config(_entry()))

    assert _budget("gpt-a-900k", provider="custom:relay") == 872_000
    assert _budget("gpt-a-900k", provider="custom:relay", api_key="sk-pool") == 400_000


def test_key_cmd_token_is_minted_once_and_never_for_a_list_that_may_not_probe(write_config, relay, monkeypatch):
    from agent import codex_service_tiers, command_token_source

    mints = []
    monkeypatch.setattr(command_token_source, "_mint", lambda command, label: mints.append(command) or ("tok-1", 3600.0))
    write_config(_config(_entry(cred="    key_cmd: print-token --relay\n")))

    # No leave to reach the endpoint: no token, no request, no offer.
    assert _no_probe_models() == MODELS
    assert mints == [] and relay.calls == []

    row = _row(_payload())
    assert row["models"][:2] == ["gpt-a", "gpt-a-900k"]
    assert row["capabilities"]["gpt-a-900k"]["context_window"] == 872_000
    assert _budget("gpt-a-900k", api_key="tok-1") == 872_000
    assert mints == ["print-token --relay"]
    assert relay.catalog_reads() == [(RELAY, {"authorization": "Bearer tok-1"})] * 2  # the entry's read, and the session key's own (the cap)
    assert all("tok-1" not in key for key in codex_service_tiers._route_catalogs)

    # What is already in memory is offered to the no-probe list too, still without a token.
    assert _no_probe_models()[:2] == ["gpt-a", "gpt-a-900k"]
    assert mints == ["print-token --relay"] and len(relay.catalog_reads()) == 2


def test_no_picker_open_asks_an_endpoint_whose_speed_tiers_are_not_read(write_config, relay, monkeypatch):
    """``fast_mode`` set, so its speed tiers are not read: a picker open, normal or refreshed, sends
    that endpoint nothing and mints no token."""
    from agent import command_token_source

    mints = []
    monkeypatch.setattr(command_token_source, "_mint", lambda command, label: mints.append(command) or ("tok-2", 3600.0))
    relay.bodies[OTHER] = CATALOG
    write_config(_config(_entry(), _entry("other", OTHER, cred="    key_cmd: print-token --other\n",
                                          extra="    capabilities:\n      fast_mode: true\n")))

    for flags in ({}, {"probe_custom_providers": True}):
        payload = _payload(**flags)
        assert _row(payload)["models"][:2] == ["gpt-a", "gpt-a-900k"]
        assert _row(payload, "other")["models"] == MODELS
    assert mints == [] and {base for base, _headers in relay.catalog_reads()} == {RELAY}


def test_normal_open_past_the_cache_lifetime_still_never_asks_that_endpoint(write_config, relay, monkeypatch):
    """Once a session on the variant has read it, the endpoint no list may ask keeps its variant and
    label from memory after the cache's lifetime: still no request and no token."""
    from agent import codex_service_tiers, command_token_source

    mints = []
    monkeypatch.setattr(command_token_source, "_mint", lambda command, label: mints.append(command) or ("tok-2", 60.0))
    relay.bodies[OTHER] = CATALOG
    write_config(_config(_entry(), _entry("other", OTHER, cred="    key_cmd: print-token --other\n",
                                          extra="    capabilities:\n      fast_mode: true\n")))
    assert _budget("gpt-a-900k", provider="custom:other", base_url=OTHER, api_key="tok-2") == 872_000
    assert mints == ["print-token --other"]

    clock = codex_service_tiers.time.monotonic()
    monkeypatch.setattr(codex_service_tiers.time, "monotonic", lambda: clock + 2 * codex_service_tiers._TTL)
    mints.clear()
    relay.calls.clear()
    row = _row(_payload(), "other")

    assert mints == [] and OTHER not in [base for base, _headers in relay.catalog_reads()]
    assert row["models"][:2] == ["gpt-a", "gpt-a-900k"]
    assert row["capabilities"]["gpt-a-900k"]["context_window"] == 872_000


def test_vendor_prefixed_id_is_not_taken_for_the_catalog_model_of_that_name(write_config, relay, no_plain_listing):
    """``vendor/gpt-a`` is another model than the catalog's ``gpt-a``: no variant, no larger budget."""
    write_config(_config(_entry().replace(", ".join(MODELS), "vendor/gpt-a, gpt-a")))

    assert _row(_payload())["models"] == ["vendor/gpt-a", "gpt-a", "gpt-a-900k"]
    assert _budget("gpt-a-900k") == 872_000
    assert _budget("vendor/gpt-a-900k") == _budget("vendor/gpt-a") != 872_000
    assert not _validate("vendor/gpt-a-900k")["accepted"]


def test_list_for_a_route_that_names_no_entry_asks_only_the_entry_its_speed_tiers_come_from(write_config, relay):
    """Two entries share the URL and the route names neither: a list or label reads the one catalog
    the speed tiers come from and takes the other from memory. Using the variant asks both."""
    from agent.codex_service_tiers import custom_route_context_variants, extended_context_window

    write_config(_config(_entry(), _entry("second", RELAY, cred="    api_key: sk-second\n")))

    def listed():
        return custom_route_context_variants(list(MODELS), provider="custom", base_url=RELAY, fetch=True)

    assert listed() == MODELS  # the second entry's catalog is unread, so nothing is offered yet
    assert extended_context_window("gpt-a-900k", provider="custom", base_url=RELAY, listing=True) is None
    assert relay.catalog_reads() == [(RELAY, {"authorization": "Bearer sk-relay"})]

    assert _budget("gpt-a-900k") == 872_000
    assert sorted(headers["authorization"] for _base, headers in relay.catalog_reads()) == [
        "Bearer sk-relay", "Bearer sk-relay", "Bearer sk-second"]  # both entries, and the session key's cap
    assert listed()[:2] == ["gpt-a", "gpt-a-900k"]


def test_failing_key_cmd_sends_no_unauthenticated_request(write_config, relay, monkeypatch):
    from agent import command_token_source

    def fail(command, label):
        raise command_token_source.CommandTokenError("helper failed")

    monkeypatch.setattr(command_token_source, "_mint", fail)
    write_config(_config(_entry(cred="    key_cmd: print-token\n")))

    assert _row(_payload())["models"] == MODELS
    assert not _validate("gpt-a-900k")["recognized"]
    assert relay.catalog_reads() == []


def test_unreadable_config_reads_no_catalog_and_offers_nothing(write_config, relay, _fresh_catalogs,
                                                              no_plain_listing):
    from hermes_cli.config import load_config_readonly
    from hermes_cli.config_read_errors import FailedConfigRead
    from hermes_cli.inventory import _apply_capabilities

    write_config(_config(_entry()))

    def rows():
        return [{"slug": "relay", "is_user_defined": True, "api_url": RELAY, "models": ["gpt-a", "gpt-a-900k"]}]

    readable = rows()
    _apply_capabilities(readable, metadata_config=load_config_readonly())
    assert readable[0]["capabilities"]["gpt-a-900k"]["context_window"] == 872_000

    _fresh_catalogs()
    relay.calls.clear()
    failed = FailedConfigRead(load_config_readonly(), error=OSError("EIO"))
    unreadable = rows()
    _apply_capabilities(unreadable, metadata_config=failed)
    assert "context_window" not in unreadable[0]["capabilities"]["gpt-a-900k"]
    with patch("hermes_cli.config.load_config_readonly", return_value=failed):
        assert _no_probe_models() == MODELS
        assert not _validate("gpt-a-900k")["accepted"]
        assert _budget("gpt-a-900k") != 872_000
    assert relay.catalog_reads() == []


def test_conflicting_duplicate_rows_offer_nothing_for_that_slug(write_config, relay, no_plain_listing):
    relay.bodies[RELAY] = {"models": [
        *CATALOG["models"],
        {"slug": "gpt-a", "context_window": 272_000, "max_context_window": 400_000},   # disagrees with the first
        {"slug": "gpt-b", "context_window": 272_000, "max_context_window": 1_050_000},  # an exact repeat
    ]}
    write_config(_config(_entry()))

    row = _row(_payload())

    assert row["models"] == ["gpt-a", "gpt-b", "gpt-b-900k", "gpt-c", "gpt-d"]
    assert _budget("gpt-b-900k") == 900_000
    assert _budget("gpt-a-900k") not in (872_000, 400_000)
    assert not _validate("gpt-a-900k")["accepted"]


def test_failed_refresh_keeps_the_window_a_running_session_was_given(write_config, relay, monkeypatch):
    """Past the cache's lifetime an endpoint that stops answering is no newer evidence: the session
    keeps its window (a smaller one would compact it) until a catalog that answers replaces it."""
    from agent import codex_service_tiers

    write_config(_config(_entry()))
    assert _budget("gpt-a-900k") == 872_000

    clock = codex_service_tiers.time.monotonic()
    monkeypatch.setattr(codex_service_tiers.time, "monotonic", lambda: clock + 2 * codex_service_tiers._TTL)
    relay.error = httpx.ConnectError("refused")
    assert _budget("gpt-a-900k") == 872_000
    assert len(relay.catalog_reads()) == 3  # the entry's read, the session key's cap, and it did ask again

    relay.error, relay.bodies[RELAY] = None, {"models": [CATALOG["models"][2]]}
    monkeypatch.setattr(codex_service_tiers.time, "monotonic", lambda: clock + 4 * codex_service_tiers._TTL)
    assert _budget("gpt-a-900k") != 872_000  # an answer that no longer extends it wins
