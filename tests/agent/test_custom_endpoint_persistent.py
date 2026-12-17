"""Persistent reasoning on a custom Responses endpoint that offers it in its own catalog.

A ``providers:`` entry with ``transport: codex_responses`` whose ``/models`` catalog lists the
``persistent`` level for GPT-6.3 Astra, with ``model_messages.persistent_instructions`` and a usable
``persistent_turn_budget``, is a Persistent route: the level is offered and accepted there, and a
Persistent turn goes out as it does on the Codex subscription (``reasoning.effort = "disabled"`` plus
the catalog's developer items, kept in the durable turn ledger). The endpoint's catalog is the only
evidence: read with the entry's own credential, never guessed, and never read for a chat that does not
ask for the level.
"""
import copy
from pathlib import Path
from types import SimpleNamespace

import pytest

import agent.model_metadata as mm
from agent import codex_persistent_turn as cpt
from agent import codex_service_tiers as tiers

RELAY = "https://relay.example/v1"
CODEX = "https://chatgpt.com/backend-api/codex"
ASTRA = "gpt-6.3-astra"
MODE = "## Overview\n\nYou are now in persistent mode for this session.\n\nKeep going."
BUDGET = {
    "instructions": "# Instructions\n\nBe extremely persistent. You will be given a deadline.",
    "deadline_template": "The task deadline is {{ deadline }}.",
    "budget_seconds": 86400,
    "refresh_interval_seconds": 43200,
}
LEVELS = [{"effort": e, "description": e} for e in ("low", "medium", "high", "xhigh", "max", "ultra", "persistent")]
T0 = 1_700_000_000.0


def _row(slug=ASTRA, *, levels=None, mode=MODE, **budget):
    return {"slug": slug, "context_window": 272_000, "max_context_window": 872_000,
            "supported_reasoning_levels": LEVELS if levels is None else levels,
            "model_messages": {"persistent_instructions": mode, "persistent_turn_budget": {**BUDGET, **budget}}}


def _catalog(*rows):
    return {"models": list(rows or (_row(), _row("gpt-6.2-sol")))}


class _Response:
    def __init__(self, status_code, body, url=None):
        self.status_code, self._body = status_code, body
        if url is not None:
            self.url = url

    def json(self):
        return self._body


@pytest.fixture(autouse=True)
def _fresh_catalogs(monkeypatch):
    def clear():
        tiers.clear_route_catalogs()
        tiers._KEY_CMD_SOURCES.clear()

    monkeypatch.setattr(mm, "_codex_oauth_context_cache", {})
    monkeypatch.setattr(mm, "_codex_oauth_max_context_cache", {})
    clear()
    yield clear
    clear()


@pytest.fixture
def write_config(tmp_path, monkeypatch):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    monkeypatch.setattr("agent.models_dev.fetch_models_dev", dict)
    monkeypatch.setattr("hermes_cli.providers.HERMES_OVERLAYS", {})

    def _write(text: str) -> None:
        (tmp_path / "config.yaml").write_text(text, encoding="utf-8")

    return _write


@pytest.fixture
def relay(monkeypatch):
    """Serve the endpoint's Codex-shaped catalog (per bearer key when ``by_key`` names it) and record reads."""
    state = SimpleNamespace(calls=[], body=_catalog(), by_key={}, status=200, error=None, answered_from=None,
                            while_reading=None)

    def fake_get(url, *, headers=None, **_kwargs):
        sent = {str(k).lower(): v for k, v in (headers or {}).items()}
        state.calls.append((url, sent))
        if state.while_reading is not None:  # something that happens while this read is under way, once
            hook, state.while_reading = state.while_reading, None
            hook()
        if state.error is not None:
            raise state.error
        base, _, query = url.partition("/models?")
        if not query.startswith("client_version=") or base != RELAY:
            return _Response(404, {})
        return _Response(state.status, state.by_key.get(sent.get("authorization"), state.body), state.answered_from)

    monkeypatch.setattr("agent.model_metadata_http.get", fake_get)
    state.reads = lambda: [headers.get("authorization") for url, headers in state.calls
                           if "/models?client_version=" in url]
    return state


def _entry(key="relay", *, cred="    api_key: sk-relay\n", transport="codex_responses", extra=""):
    block = (f"  {key}:\n    api: {RELAY}\n{cred}    discover_models: false\n"
             f"    models: [{ASTRA}, {ASTRA}-900k, gpt-6.2-sol]\n")
    if transport:
        block += f"    transport: {transport}\n"
    return block + extra


def _config(*entries, provider="relay"):
    return f"model:\n  default: {ASTRA}\n  provider: {provider}\nproviders:\n" + "".join(entries or (_entry(),))


def _available(model=ASTRA, provider="relay", base_url=RELAY, api_mode="codex_responses"):
    from hermes_cli.reasoning_persistent import persistent_available
    return persistent_available(provider, model, base_url, api_mode)


def _rejection(model=ASTRA, provider="relay"):
    from hermes_cli.reasoning_persistent import persistent_rejection
    return persistent_rejection("persistent", provider, model, RELAY, "codex_responses")


def _build(effort="persistent", *, model=ASTRA, provider="custom", base_url=RELAY, messages=None, **params):
    """What the transport alone builds when handed this level. ``max`` below is its clamp of a bare
    ``persistent`` on an endpoint that does not offer it, not what a chat is sent there: the agent asks
    for the chat's ordinary effort instead (``request_reasoning``; section 7 builds the real request)."""
    from agent.transports.codex import ResponsesApiTransport
    return ResponsesApiTransport().build_kwargs(
        model, messages or [{"role": "user", "content": "hi"}], provider=provider, base_url=base_url,
        is_codex_backend=provider == "openai-codex", reasoning_config={"enabled": True, "effort": effort}, **params)


def _agent(**overrides):
    return SimpleNamespace(**{"provider": "custom", "api_mode": "codex_responses", "api_key": "sk-relay",
                              "base_url": RELAY, "model": ASTRA, **overrides})


def _dev_texts(kwargs):
    """The Persistent developer texts of a request, in order (the system prompt's own item is not one)."""
    texts = [i["content"][0]["text"] for i in kwargs["input"] if isinstance(i, dict) and i.get("role") == "developer"
             and isinstance(i.get("content"), list)]
    return [text for text in texts if cpt._generated_text(text)]


# ---- 1. offered = the endpoint's catalog -----------------------------------------------------------


def test_offered_when_the_endpoint_catalog_lists_it(write_config, relay):
    """The named entry, its ``custom:`` form, the bare ``custom`` runtime and the ``-900k`` alias all
    answer from the endpoint's catalog; another model on the same endpoint never does."""
    from agent.reasoning_effort import effort_display_label, offered_effort_levels, route_supported_efforts
    write_config(_config())

    for provider in ("relay", "custom:relay", "custom"):
        assert _available(provider=provider), provider
        assert _rejection(provider=provider) is None
    assert _available(f"{ASTRA}-900k")
    assert tiers.custom_route_persistent(f"{ASTRA}-900k", provider="custom", base_url=RELAY) == (MODE, BUDGET)
    assert "persistent" in offered_effort_levels("custom", ASTRA, RELAY, "codex_responses")
    assert "persistent" in route_supported_efforts("custom", ASTRA, "codex_responses", RELAY)
    assert effort_display_label("persistent", "custom", ASTRA, "codex_responses", RELAY) == "persistent"
    # The model gate stays GPT-6.3 Astra by name, whatever a row publishes.
    assert not _available("gpt-6.2-sol") and "GPT-6.3 Astra" in _rejection("gpt-6.2-sol")
    # A chat-completions request to the same URL never carries the level.
    assert "persistent" not in route_supported_efforts("custom", ASTRA, "chat_completions", RELAY)


@pytest.mark.parametrize("body", [
    _catalog(_row("gpt-6.2-sol")),                                                  # the model is not in the catalog
    _catalog(_row(levels=LEVELS[:6])),                                              # the level is not listed
    _catalog(_row(mode=None)),
    _catalog(_row(mode="   ")),
    _catalog(_row(instructions="  ")),
    _catalog(_row(budget_seconds="86400")),                                         # malformed budget
    _catalog(_row(budget_seconds=0)),
    _catalog(_row(budget_seconds=366 * 86400 + 1)),                                 # no deadline a year and more away
    _catalog(_row(budget_seconds=10 ** 13)),                                        # nor one no date can hold
    _catalog(_row(deadline_template="The task has a deadline.")),
    _catalog({**_row(), "model_messages": {"persistent_instructions": MODE}}),      # no budget at all
    _catalog(_row(), _row(mode="Another text.")),                                   # two rows disagree
])
def test_not_offered_unless_the_catalog_confirms_every_part(write_config, relay, body):
    write_config(_config())
    relay.body = body

    assert not _available() and not _available(provider="custom")
    refusal = _rejection()
    assert "not offered" in refusal and "OpenAI or ChatGPT" not in refusal and ASTRA in refusal
    # The transport takes neither Persistent shape there. Handed the bare level it clamps to max; a chat's
    # own request does not hand it over: it asks for the chat's ordinary effort (section 7 sends one).
    wire = _build()
    assert wire["reasoning"]["effort"] == "max" and "experimental" not in wire["reasoning"]
    assert not any(tool.get("type") == "clock" for tool in wire.get("tools") or ())
    config, set_aside = cpt.request_reasoning(_agent(reasoning_config=dict(PERSISTENT)))
    assert set_aside is False and (config or {}).get("effort") != "persistent"


def test_declared_levels_do_not_hide_persistent_where_the_endpoint_offers_it(write_config, relay):
    """An entry that declares the model's levels itself still sends Persistent when its catalog offers
    it: the route's level set, the label and the session's wire effort say so, and the declared levels
    keep clamping every other level."""
    from agent.reasoning_effort import effort_display_label, route_effort, route_supported_efforts, session_effort_wire
    declared = (f"  relay:\n    api: {RELAY}\n    api_key: sk-relay\n    discover_models: false\n"
                f"    transport: codex_responses\n    models:\n      {ASTRA}:\n        reasoning_efforts: [low, high]\n")
    write_config(_config(declared))
    route = ("custom", ASTRA, "codex_responses", RELAY)
    assert "persistent" not in route_supported_efforts(*route) and relay.reads() == []  # nothing read, nothing claimed

    assert _available() and _build()["reasoning"]["effort"] == "disabled"
    assert route_supported_efforts(*route) == ("none", "low", "high", "persistent")
    assert effort_display_label("persistent", *route) == "persistent"
    assert session_effort_wire("persistent", *route) == "persistent"
    assert route_effort("medium", *route) == "low" and _build("medium")["reasoning"]["effort"] == "low"
    assert "persistent" not in route_supported_efforts("custom", ASTRA, "chat_completions", RELAY)

    relay.body = _catalog(_row(levels=LEVELS[:6]))
    tiers.clear_route_catalogs()
    assert not _available() and route_supported_efforts(*route) == ("none", "low", "high")


def test_the_longest_budget_still_renders_its_deadline(write_config, relay):
    write_config(_config())
    relay.body = _catalog(_row(budget_seconds=366 * 86400))
    assert _available()
    sent = cpt.apply_codex_persistent_turn(_build(), _agent(), now=T0)
    assert cpt.format_deadline(T0 + 366 * 86400) in _dev_texts(sent)[-1]


def test_not_offered_while_the_catalog_was_never_read(write_config, relay):
    """Unreachable at the first use: refused, nothing sent as Persistent, and no bundled text. (``max`` is
    the transport's clamp of the bare level; the chat's own request asks for its ordinary effort.)"""
    write_config(_config())
    relay.status = 503

    assert not _available() and "not offered" in _rejection()
    assert _build()["reasoning"]["effort"] == "max"
    # Even a request that carries the Persistent effort gets no texts the endpoint did not publish.
    forced = {"model": ASTRA, "input": [{"role": "user", "content": "hi"}], "reasoning": {"effort": "disabled"}}
    assert _dev_texts(cpt.apply_codex_persistent_turn(forced, _agent(), now=T0)) == []


@pytest.mark.parametrize("stored", [(None, None), ("", None), (None, BUDGET), ("   ", BUDGET)])
def test_a_stored_catalog_without_instructions_never_brings_the_bundled_text(write_config, relay, stored):
    """A chat can carry a remembered catalog that holds no instruction text (it ran on a route whose
    catalog was unread, or published none). On this endpoint that is no text at all, never the bundled one."""
    write_config(_config())
    relay.status = 503
    agent = _agent(session_id="s1")
    setattr(agent, cpt.STATE_ATTR, cpt.PersistentTurnState(session_id="s1", catalog=stored))
    forced = {"model": ASTRA, "input": [{"role": "user", "content": "hi"}], "reasoning": {"effort": "disabled"}}
    sent = cpt.apply_codex_persistent_turn(forced, agent, now=T0)
    assert _dev_texts(sent) == [] and cpt.BUNDLED_PERSISTENT_INSTRUCTIONS[:20] not in str(sent["input"])


def test_opt_in_capability_and_shared_url_rules(write_config, relay):
    write_config(_config(_entry(transport="")))  # not declared as a Responses endpoint: never asked
    assert not _available() and relay.reads() == []
    assert "OpenAI or ChatGPT" in _rejection()  # no endpoint here that could offer it

    write_config(_config(_entry(extra="    capabilities:\n      persistent_reasoning: false\n")))
    tiers.clear_route_catalogs()
    assert not _available() and not _available(provider="custom") and relay.reads() == []
    assert _build()["reasoning"]["effort"] == "max" and relay.reads() == []

    # Two entries share the URL: a running chat does not say which one it is, so both must agree.
    write_config(_config(_entry(), _entry("second", cred="    api_key: sk-second\n")))
    tiers.clear_route_catalogs()
    relay.by_key["Bearer sk-second"] = _catalog(_row(mode="Another account's text."))
    assert _available(provider="relay") and not _available(provider="custom")
    assert _build()["reasoning"]["effort"] == "max"
    relay.by_key.clear()
    tiers.clear_route_catalogs()
    assert _available(provider="custom") and _build()["reasoning"]["effort"] == "disabled"


def test_texts_come_only_from_the_configured_endpoint(write_config, relay):
    """A catalog answered by another origin (a redirect) never supplies developer instructions."""
    write_config(_config())
    relay.answered_from = f"{RELAY}/models?client_version=1"
    assert _available()
    tiers.clear_route_catalogs()
    relay.answered_from = "https://elsewhere.example/v1/models?client_version=1"
    assert not _available() and _build()["reasoning"]["effort"] == "max"


def test_last_good_catalog_keeps_a_persistent_chat(write_config, relay, monkeypatch):
    """A refresh that fails is no newer evidence; one that answers without the level ends the offer (the
    transport, still handed the bare level, then clamps it to max; section 7 shows what the chat is sent)."""
    write_config(_config())
    assert _build()["reasoning"]["effort"] == "disabled"

    clock = SimpleNamespace(now=tiers.time.monotonic())
    monkeypatch.setattr(tiers, "time", SimpleNamespace(monotonic=lambda: clock.now, time=tiers.time.time))
    clock.now += tiers._TTL + 1
    relay.status = 503
    assert _build()["reasoning"]["effort"] == "disabled" and _available()

    clock.now += tiers._TTL + 1
    relay.status, relay.body = 200, _catalog(_row(levels=LEVELS[:6]))
    assert _build()["reasoning"]["effort"] == "max" and not _available()


def test_an_empty_model_list_is_not_an_answer(write_config, relay, catalog_clock):
    """HTTP 200 with no models says nothing about the endpoint: a chat keeps the last catalog that did
    answer, a first read offers nothing, and either way the endpoint is asked again after the short wait."""
    write_config(_config())
    assert _build()["reasoning"]["effort"] == "disabled"
    catalog_clock.now += tiers._TTL + 1
    relay.body = {"models": []}
    assert _build()["reasoning"]["effort"] == "disabled" and _available()

    tiers.clear_route_catalogs()
    assert not _available()
    relay.body = _catalog()
    assert not _available()  # remembered for the short wait, not asked on every call
    catalog_clock.now += tiers._ROUTE_NEGATIVE_TTL + 1
    assert _available()


def test_an_answer_that_drops_the_level_is_checked_again_soon(write_config, relay, catalog_clock):
    """A refresh that no longer publishes the level ends the offer, but is held for the short wait only:
    an endpoint that lists it again a few minutes later is not ignored for an hour."""
    write_config(_config())
    assert _available()
    catalog_clock.now += tiers._TTL + 1
    relay.body = _catalog(_row(levels=LEVELS[:6]))
    assert not _available()
    relay.body = _catalog()
    reads = len(relay.reads())
    catalog_clock.now += tiers._ROUTE_NEGATIVE_TTL - 5
    assert not _available() and len(relay.reads()) == reads
    catalog_clock.now += 10
    assert _available() and len(relay.reads()) == reads + 1
    # An answer that still publishes it is held for the full lifetime.
    catalog_clock.now += tiers._TTL - 5
    assert _available() and len(relay.reads()) == reads + 1


def test_a_failed_read_does_not_replace_an_answer_stored_meanwhile(write_config, relay):
    """Two cold reads at once: the one that fails ends after the one that answered, and must leave it."""
    write_config(_config())

    def another_read_answers():
        assert _available()
        relay.status = 503  # the read that was already under way fails

    relay.while_reading = another_read_answers
    assert _available()  # the caller of the failed read gets the stored answer too
    relay.status, reads = 200, len(relay.reads())
    assert _available() and _build()["reasoning"]["effort"] == "disabled" and len(relay.reads()) == reads


# ---- 2. the entry's own credential -----------------------------------------------------------------


def test_key_cmd_entry_reads_its_catalog_with_its_own_token(write_config, relay, monkeypatch):
    """A ``key_cmd`` entry hands the agent a token source, not a key string: the catalog is still read,
    with the command's token, and the turn gets the catalog's texts and budget."""
    from agent import command_token_source

    mints = []
    monkeypatch.setattr(command_token_source, "_mint", lambda command, label: mints.append(command) or ("tok-1", 3600.0))
    write_config(_config(_entry(cred="    key_cmd: print-token --relay\n")))

    assert _available()
    wire = _build()
    assert wire["reasoning"]["effort"] == "disabled"
    sent = cpt.apply_codex_persistent_turn(wire, _agent(api_key=lambda: "tok-1"), now=T0)
    mode, budget = _dev_texts(sent)
    assert mode == f"<persistent_mode>\n{MODE}\n</persistent_mode>"
    assert budget == (f"<developer_instructions>{BUDGET['instructions']}</developer_instructions>\n\n"
                      f"The task deadline is {cpt.format_deadline(T0 + 86400)}.")
    assert mints == ["print-token --relay"] and relay.reads() == ["Bearer tok-1"]
    assert all("tok-1" not in key for key in tiers._route_catalogs)


# ---- 3. the wire ------------------------------------------------------------------------------------


def test_relay_turn_is_sent_as_the_subscription_sends_it(write_config, relay, monkeypatch):
    """Same conversation, same catalog: the relay request carries the subscription's reasoning block
    and developer items, never the public API's ``experimental.persistent`` / hosted ``clock`` shape."""
    write_config(_config())
    monkeypatch.setattr(tiers, "persistent_messages_for_model", lambda token, base, model: (MODE, BUDGET))
    tools = [{"type": "function", "function": {"name": "clock", "description": "d", "parameters": {"type": "object", "properties": {}}}}]
    history = [{"role": "user", "content": "first"}]

    def turn(provider, base_url, agent, messages):
        wire = _build(model=f"{ASTRA}-900k", provider=provider, base_url=base_url, messages=copy.deepcopy(messages),
                      tools=tools, session_id="s1")
        return cpt.apply_codex_persistent_turn(wire, agent, now=T0)

    relay_agent = _agent(model=f"{ASTRA}-900k")
    codex_agent = _agent(provider="openai-codex", base_url=CODEX, api_key="tok", model=f"{ASTRA}-900k")
    sent, official = turn("custom", RELAY, relay_agent, history), turn("openai-codex", CODEX, codex_agent, history)

    assert sent["model"] == ASTRA and sent["reasoning"] == {"effort": "disabled", "summary": "auto"}
    assert "experimental" not in sent["reasoning"] and not any(t.get("type") == "clock" for t in sent["tools"])
    assert [i.get("role") for i in sent["input"]][-3:] == ["developer", "developer", "user"]
    assert len(_dev_texts(sent)) == 2
    for key in ("model", "reasoning", "include", "store"):
        assert sent[key] == official[key], key
    # The same developer items at the same positions (the two routes encode a user message differently).
    items = lambda wire: [(n, i) for n, i in enumerate(wire["input"]) if i.get("role") == "developer"]
    assert items(sent) == items(official)

    # The next turn extends the request (prompt cache), and switching off retires the mode once.
    history += [{"role": "assistant", "content": "done"}, {"role": "user", "content": "second"}]
    again = turn("custom", RELAY, relay_agent, history)
    assert again["input"][:len(sent["input"])] == sent["input"] and len(_dev_texts(again)) == 3
    off = cpt.apply_codex_persistent_turn(
        _build("high", model=f"{ASTRA}-900k", messages=copy.deepcopy(history), session_id="s1"), relay_agent, now=T0 + 60)
    assert off["reasoning"]["effort"] == "high"
    assert _dev_texts(off)[-2:] == [cpt.REMOVAL_NOTICE, cpt.BUDGET_REMOVAL_NOTICE]
    assert off["input"][:len(again["input"]) - 1] == again["input"][:-1]


# ---- 4. the model list --------------------------------------------------------------------------------


def _payload():
    from hermes_cli.inventory import build_models_payload, load_picker_context
    return build_models_payload(load_picker_context(), capabilities=True, for_picker=True,
                                probe_current_custom_provider=True, probe_custom_providers=False)


def _capabilities(payload, slug="relay"):
    return next(row for row in payload["providers"] if row["slug"] == slug)["capabilities"]


def test_model_list_marks_exactly_the_rows_that_offer_it(write_config, relay):
    write_config(_config())
    caps = _capabilities(_payload())
    assert caps[ASTRA]["persistent_reasoning"] is True and caps[f"{ASTRA}-900k"]["persistent_reasoning"] is True
    assert "persistent_reasoning" not in caps["gpt-6.2-sol"]
    assert len(relay.reads()) == 1  # the read the row's speed tiers make anyway

    relay.body = _catalog(_row(levels=LEVELS[:6]))
    tiers.clear_route_catalogs()
    caps = _capabilities(_payload())
    assert "persistent_reasoning" not in caps[ASTRA] and "persistent_reasoning" not in caps[f"{ASTRA}-900k"]


def test_model_list_never_asks_an_endpoint_on_persistent_alone(write_config, relay):
    """A row whose speed tiers are not read from its catalog is answered from memory: no request."""
    write_config(_config(_entry(extra="    capabilities:\n      fast_mode: false\n")))
    assert "persistent_reasoning" not in _capabilities(_payload())[ASTRA] and relay.reads() == []
    assert _available() and len(relay.reads()) == 1  # an explicit ask reads it
    assert _capabilities(_payload())[ASTRA]["persistent_reasoning"] is True and len(relay.reads()) == 1


# ---- 5. the terminal CLI ----------------------------------------------------------------------------


def test_cli_reasoning_reports_what_a_relay_chat_sends(write_config, relay):
    """Once a chat has run, the CLI knows its route as the bare ``custom`` runtime plus the URL: the
    status line still names the level that is sent, and a refusal says what the endpoint lacks."""
    from unittest.mock import patch

    from hermes_cli.cli_commands_mixin import CLICommandsMixin
    write_config(_config())
    stub = SimpleNamespace(reasoning_config={"enabled": True, "effort": "persistent"}, show_reasoning=False,
                           provider="custom", model=ASTRA, base_url=RELAY,
                           agent=SimpleNamespace(api_mode="codex_responses"))

    def typed(command):
        with patch("cli._cprint") as cprint:
            CLICommandsMixin._handle_reasoning_command(stub, command)
        return " ".join(str(call.args[0]) for call in cprint.call_args_list)

    shown = typed("/reasoning")
    assert "persistent" in shown and "sends" not in shown

    relay.body = _catalog(_row(levels=LEVELS[:6]))
    tiers.clear_route_catalogs()
    stub.reasoning_config = {"enabled": True, "effort": "high"}
    refused = typed("/reasoning persistent")
    assert "not offered" in refused and stub.reasoning_config == {"enabled": True, "effort": "high"}


# ---- 6. ordinary paths -----------------------------------------------------------------------------


def test_no_catalog_read_for_a_chat_that_never_asks_for_it(write_config, relay):
    from agent.reasoning_effort import effort_display_label, route_supported_efforts, session_effort_wire
    write_config(_config())

    wire = _build("high")
    assert wire["reasoning"]["effort"] == "high"
    cpt.apply_codex_persistent_turn(wire, _agent(), now=T0)
    assert _dev_texts(wire) == []
    route_supported_efforts("custom", ASTRA, "codex_responses", RELAY)
    assert session_effort_wire("high", "custom", ASTRA, "codex_responses", RELAY) == "high"
    assert effort_display_label("persistent", "relay", ASTRA, "codex_responses", RELAY).startswith("persistent (sends")
    assert relay.calls == []
    # The first request that asks for the level is the one that reads the catalog, once.
    assert _build()["reasoning"]["effort"] == "disabled" and _build()["reasoning"]["effort"] == "disabled"
    assert relay.reads() == ["Bearer sk-relay"]


def test_first_request_of_a_process_asks_the_endpoint(write_config, relay, _fresh_catalogs):
    """A process that has not read the endpoint's catalog yet (a restarted gateway, a chat whose stored
    level is Persistent) still sends that chat's own turn Persistent: the request asks the endpoint once.
    A side request asks nothing, and an endpoint that does not list the level gets the ordinary effort."""
    write_config(_config())
    persistent = {"enabled": True, "effort": "persistent"}
    agent = _agent(reasoning_config=dict(persistent))

    assert relay.reads() == []
    assert cpt.request_reasoning(agent) == (persistent, False)
    assert len(relay.reads()) == 1
    assert cpt.request_reasoning(agent) == (persistent, False) and len(relay.reads()) == 1  # from memory

    _fresh_catalogs()
    relay.calls.clear()
    child = _agent(reasoning_config=dict(persistent), _delegate_depth=1)
    config, set_aside = cpt.request_reasoning(child)
    assert set_aside is True and (config or {}).get("effort") != "persistent" and relay.reads() == []

    # The chat's own turn is not set aside there: it leaves the mode on its ledger (see section 7).
    relay.body = _catalog(_row(levels=LEVELS[:-1]))
    config, set_aside = cpt.request_reasoning(agent)
    assert set_aside is False and (config or {}).get("effort") != "persistent" and len(relay.reads()) == 1


# ---- 7. a running chat: the request, the transport and the ledger decide together --------------------

PERSISTENT = {"enabled": True, "effort": "persistent"}
SYSTEM = {"role": "system", "content": "sys"}


@pytest.fixture
def chat(write_config, relay, tmp_path):
    """A chat on the endpoint with Persistent selected and ``high`` as the profile's effort: ``chat()`` is
    the agent a process builds for it (the real one, on the session's durable store)."""
    from persistence_assembly import open_persistence, profile_scope
    from run_agent import AIAgent
    write_config(_config() + "agent:\n  reasoning_effort: high\n")
    built = []
    with open_persistence(profile_scope(home=tmp_path)) as db:
        def build():
            agent = AIAgent(provider="custom", base_url=RELAY, api_key="sk-relay", api_mode="codex_responses",
                            model=ASTRA, session_id="chat", quiet_mode=True, platform="cli", skip_memory=True,
                            reasoning_config=dict(PERSISTENT))
            agent._session_db = db
            built.append(agent)
            return agent
        yield build
        for agent in built:
            agent.close()


@pytest.fixture
def catalog_clock(monkeypatch):
    """The clock the catalog cache reads: ``catalog_clock.now += seconds`` ages what memory holds."""
    clock = SimpleNamespace(now=tiers.time.monotonic())
    monkeypatch.setattr(tiers, "time", SimpleNamespace(monotonic=lambda: clock.now, time=tiers.time.time))
    return clock


def _request(agent, *texts):
    """The request the agent builds for a conversation of these user messages, each one answered."""
    from agent.chat_completion_helpers import _build_api_kwargs_for_mode
    messages = [dict(SYSTEM)]
    for text in texts:
        messages += [{"role": "user", "content": text}, {"role": "assistant", "content": f"reply to {text}"}]
    return _build_api_kwargs_for_mode(agent, messages[:-1])


def test_a_stale_catalog_never_sends_the_strongest_level(chat, relay, catalog_clock):
    """Past the catalog's lifetime memory still lists the level while the transport reads the endpoint
    again. The request decides on that same fresh answer: an endpoint that no longer lists the level is
    sent the chat's ordinary effort, not ``max``."""
    agent = chat()
    assert _request(agent, "one")["reasoning"]["effort"] == "disabled"

    catalog_clock.now += tiers._TTL + 1
    relay.body = _catalog(_row(levels=LEVELS[:6]))
    reads = len(relay.reads())
    sent = _request(agent, "one", "two")
    assert sent["reasoning"]["effort"] == "high" and "experimental" not in sent["reasoning"]
    assert agent._wire_reasoning_config == {"enabled": True, "effort": "high"}
    assert len(relay.reads()) == reads + 1  # one refresh serves both decisions
    assert agent.reasoning_config == PERSISTENT  # the selection stays


MODE_ITEM = f"<persistent_mode>\n{MODE}\n</persistent_mode>"
NOTICES = [cpt.REMOVAL_NOTICE, cpt.BUDGET_REMOVAL_NOTICE]


def _unconfirmed_warnings(caplog):
    return [r for r in caplog.records if r.levelname == "WARNING" and "does not confirm" in r.getMessage()]


def test_an_endpoint_that_stops_listing_the_level_retires_the_mode_on_the_same_prefix(
        chat, relay, catalog_clock, caplog):
    """The chat's own turn on an endpoint that no longer lists the level is not set aside: it leaves
    Persistent as a level change does. What was sent is replayed, the two removal notices are added
    once, and when the endpoint lists the level again the chat is Persistent again, each request
    extending the one before."""
    agent = chat()
    first = _request(agent, "one")
    assert first["reasoning"]["effort"] == "disabled" and _dev_texts(first)[0] == MODE_ITEM

    catalog_clock.now += tiers._TTL + 1
    relay.body = _catalog(_row(levels=LEVELS[:6]))
    with caplog.at_level("WARNING", logger="agent.codex_persistent_turn"):
        second = _request(agent, "one", "two")
        third = _request(agent, "one", "two", "three")
    assert second["reasoning"]["effort"] == third["reasoning"]["effort"] == "high"
    assert agent._persistent_set_aside is False
    assert second["input"][:len(first["input"])] == first["input"]
    assert _dev_texts(second) == _dev_texts(first) + NOTICES
    assert [i.get("role") for i in second["input"]][-3:] == ["developer", "developer", "user"]
    assert third["input"][:len(second["input"])] == second["input"] and _dev_texts(third) == _dev_texts(second)
    assert len(_unconfirmed_warnings(caplog)) == 1  # said once, not per request

    catalog_clock.now += tiers._TTL + 1
    relay.body = _catalog()
    fourth = _request(agent, "one", "two", "three", "four")
    assert fourth["reasoning"]["effort"] == "disabled"
    assert fourth["input"][:len(third["input"])] == third["input"]
    assert _dev_texts(fourth)[:-2] == _dev_texts(third) and _dev_texts(fourth)[-2] == MODE_ITEM
    assert _dev_texts(fourth)[-1].startswith("<developer_instructions>")
    fifth = _request(agent, "one", "two", "three", "four", "five")
    assert fifth["reasoning"]["effort"] == "disabled" and fifth["input"][:len(fourth["input"])] == fourth["input"]


def test_a_restart_while_the_catalog_is_down_keeps_the_prefix(chat, relay, catalog_clock, _fresh_catalogs):
    """A new process that cannot read the catalog has no evidence for the level: the chat is sent its
    ordinary effort on the stored ledger, and is Persistent again once the catalog answers."""
    first = _request(chat(), "one")
    assert first["reasoning"]["effort"] == "disabled"

    _fresh_catalogs()  # a restarted process holds no catalog
    relay.status = 503
    restarted = chat()
    second = _request(restarted, "one", "two")
    assert second["reasoning"]["effort"] == "high" and restarted._persistent_set_aside is False
    assert second["input"][:len(first["input"])] == first["input"]
    assert _dev_texts(second) == _dev_texts(first) + NOTICES

    relay.status = 200
    catalog_clock.now += tiers._ROUTE_NEGATIVE_TTL + 1
    third = _request(restarted, "one", "two", "three")
    assert third["reasoning"]["effort"] == "disabled"
    assert third["input"][:len(second["input"])] == second["input"]
    assert _dev_texts(third)[:-2] == _dev_texts(second) and _dev_texts(third)[-2] == MODE_ITEM
