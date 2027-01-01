"""Exercise the saved profile and optional task route via the real auxiliary client."""

import json
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest

from agent import auxiliary_client
from agent.auxiliary_client import scoped_runtime_main
from cron.discovery import review, service
from cron.discovery.feeds import Article
from hermes_cli.auth import write_credential_pool
from hermes_cli.config import load_config, save_config
from tests.fakes.fake_llm_provider import Error, FakeLLMServer, Text
from tests.fakes.providers.anthropic_messages import AnthropicMessagesServer
from tests.fakes.providers.openai_responses import FakeResponsesServer
from tools.memory_tool import load_on_disk_store, memory_tool


URL = "https://gallery.example/annual"
NEED = "I'd like to exhibit my paper city without shipping it."
QUOTE = "Send just a photo of your artwork."
REPLY = json.dumps({"item": 1, "memory": 1, "quote": QUOTE})


def test_a_literal_fragment_cannot_drop_the_publishers_condition():
    phrase = "send just a photo of your artwork"
    condition = f"Only returning members may {phrase}; all others must bring originals."
    article = Article(URL, "Membership terms", f"Applications open. {condition} Apply soon.", datetime.now(UTC))
    decision = json.dumps({"item": 1, "memory": 1, "quote": phrase})
    choice = review.parse(decision, [article], [NEED])
    assert choice and choice.quote == condition


@pytest.mark.parametrize("article", [
    "Do not send just a photo. Invitees can send just a photo.",
    "Only " + "invited " * 24 + "artists can send just a photo.",
])
def test_skip_a_quote_whose_context_is_ambiguous_or_does_not_fit(article):
    decision = json.dumps({"item": 1, "memory": 1, "quote": "send just a photo"})
    assert review.parse(decision, [Article(URL, "Terms", article, datetime.now(UTC))], [NEED]) is None


def _prepare(monkeypatch, main, **task):
    save_config({"model": {"provider": "custom", "default": "profile-model", "base_url": main.base_url},
                 "cron": {"discovery_feeds": [URL]}, "agent": {"reasoning_effort": "medium"},
                 "auxiliary": {"proactivity": task, "transient_retries": 0}})
    assert json.loads(memory_tool(action="add", target="memory", content=NEED, store=load_on_disk_store()))["success"]
    article = Article(URL, "Exhibit online", QUOTE, datetime.now(UTC))
    monkeypatch.setattr(service, "read_feed", lambda url, now: [article])


def test_automatic_review_is_bounded_and_uses_the_profile_model(monkeypatch):
    with FakeLLMServer(aux=[Text(REPLY)]) as main:
        _prepare(monkeypatch, main)
        lead = service.check()
        assert lead and lead.quote == QUOTE
        request, = main.aux_requests()
        assert request["model"] == "profile-model" and request["reasoning_effort"] == "medium"
        assert not request.get("tools") and request.get("max_tokens") == 1200


@pytest.mark.parametrize("pin", [False, True])
def test_review_inherits_the_profiles_responses_wire_and_budget(monkeypatch, pin):
    with FakeResponsesServer() as main:
        _prepare(monkeypatch, main, reasoning_effort="low")
        cfg = load_config()
        cfg["model"].update(default="gpt-5.4", api_mode="codex_responses")
        if pin:
            cfg["auxiliary"]["proactivity"].update(provider="custom", model="gpt-5.4", base_url=main.base_url + "/")
        save_config(cfg)

        # This server's tool-free reply is a title, not a selection. The review must stay quiet.
        assert service.check() is None
        record, = main.requests
        assert record["path"] == "/v1/responses" and not record["invalid"]
        body = record["body"]
        assert body["model"] == "gpt-5.4" and body["reasoning"]["effort"] == "low"
        assert not body.get("tools") and body["store"] is False
        assert NEED in json.dumps(body["input"]) and body.get("max_output_tokens") == 1200


def test_explicit_messages_wire_carries_effort_even_without_a_path_hint(monkeypatch):
    with AnthropicMessagesServer() as main:
        _prepare(monkeypatch, main, reasoning_effort="low")
        cfg = load_config()
        cfg["model"].update(default="claude-sonnet-4-6", api_mode="anthropic_messages",
                            base_url=main.base_url.removesuffix("/anthropic"), api_key=uuid4().hex)
        save_config(cfg)
        assert service.check() is None
        record, = main.requests
        assert record["path"].split("?")[0] == "/v1/messages" and not record["schema_errors"]
        body = record["body"]
        assert body.get("output_config", {}).get("effort") == "low"
        assert not body.get("tools") and body["max_tokens"] == 1200 and NEED in json.dumps(body["messages"])


def test_direct_openai_alias_keeps_the_saved_api_endpoint(monkeypatch):
    key = uuid4().hex
    with FakeLLMServer(aux=[Text(REPLY)], api_key=key) as main:
        _prepare(monkeypatch, main)
        cfg = load_config()
        cfg["model"].update(provider="openai", default="gpt-5.4", api_key=key)
        save_config(cfg)
        assert service.check() is not None
        request, = main.aux_requests()
        assert request["model"] == "gpt-5.4" and NEED in json.dumps(request["messages"])


@pytest.mark.parametrize("override", [{"api_mode": "chat_completions"}, {"model": "another-model"}])
def test_custom_wire_belongs_to_the_selected_model(monkeypatch, override):
    with FakeLLMServer(aux=[Text(REPLY)]) as main:
        _prepare(monkeypatch, main, provider="custom", model="profile-model", base_url=main.base_url)
        cfg = load_config()
        cfg["model"]["api_mode"] = "codex_responses"
        cfg["auxiliary"]["proactivity"].update(override)
        save_config(cfg)
        assert service.check() is not None
        record, = main.requests
        assert record["path"] == "/v1/chat/completions"


def test_withdrawal_while_waiting_for_a_model_slot_prevents_the_request(monkeypatch):
    acquire = auxiliary_client._acquire_sync_aux_semaphore

    def withdraw(task):
        permit = acquire(task)
        cfg = load_config()
        cfg["cron"]["discovery_feeds"] = []
        save_config(cfg)
        return permit

    with FakeLLMServer(aux=[Text(REPLY)]) as main:
        _prepare(monkeypatch, main, max_concurrency=1)
        monkeypatch.setattr(auxiliary_client, "_acquire_sync_aux_semaphore", withdraw)
        assert service.check() is None
        assert not load_config()["cron"]["discovery_feeds"]
        assert not main.requests


@pytest.mark.parametrize("error", [Error(503), Error(400, "Unsupported parameter: reasoning_effort")])
def test_one_home_review_cannot_resubmit_personal_notes_on_error(monkeypatch, error):
    with FakeLLMServer(aux=[error, Text(REPLY)]) as main:
        _prepare(monkeypatch, main)
        cfg = load_config()
        cfg["auxiliary"]["transient_retries"] = 2
        save_config(cfg)
        found = service.check()
        assert len(main.aux_requests()) == 1
        assert found is None and service.check() is None
        assert len(main.aux_requests()) == 1


def test_pinned_review_uses_only_the_chosen_model_and_effort(monkeypatch):
    with FakeLLMServer(aux=[Text(REPLY)]) as main, FakeLLMServer(aux=[Text(REPLY)]) as chosen:
        _prepare(monkeypatch, main, provider="custom", model="other-model", base_url=chosen.base_url,
                 reasoning_effort="low")
        lead = service.check()
        assert lead and lead.quote == QUOTE and not main.requests
        request, = chosen.aux_requests()
        assert request["model"] == "other-model" and request["reasoning_effort"] == "low"


def test_unavailable_task_account_never_sends_notes_to_the_main_model(monkeypatch):
    with FakeLLMServer(aux=[Text(REPLY)]) as main:
        _prepare(monkeypatch, main, provider="openrouter", model="missing/account")
        assert service.check() is None
        assert not main.requests


def test_effort_only_assignment_cannot_borrow_a_concurrent_chats_endpoint(monkeypatch):
    with FakeLLMServer(aux=[Text(REPLY)]) as main, FakeLLMServer(aux=[Text(REPLY)]) as chat:
        _prepare(monkeypatch, main, provider="custom", model="profile-model", reasoning_effort="low")
        with scoped_runtime_main({"provider": "custom", "base_url": chat.base_url,
                                  "model": "temporary", "api_key": uuid4().hex}):
            assert service.check() is not None
        assert not chat.requests
        request, = main.aux_requests()
        assert request["model"] == "profile-model" and request["reasoning_effort"] == "low"


def test_disabled_endpoint_cannot_receive_saved_context(monkeypatch):
    with FakeLLMServer(aux=[Text(REPLY)]) as main:
        _prepare(monkeypatch, main)
        cfg = load_config()
        cfg["providers"] = {"custom": {"enabled": False}}
        save_config(cfg)
        assert service.check() is None
        assert not main.requests


def test_fixing_an_incomplete_pin_can_review_the_first_article_immediately(monkeypatch):
    with FakeLLMServer(aux=[Text(REPLY)]) as main:
        _prepare(monkeypatch, main, provider="custom:missing", model="not-configured")
        reads = []
        fetch = service.read_feed
        monkeypatch.setattr(service, "read_feed", lambda url, now: reads.append(url) or fetch(url, now))
        assert service.check() is None
        assert not main.requests and not reads

        cfg = load_config()
        cfg["auxiliary"]["proactivity"].update(provider="auto", model="")
        save_config(cfg)
        assert service.check() is not None
        assert reads == [URL] and len(main.aux_requests()) == 1


@pytest.mark.parametrize("change", ["disabled", "moved", "removed"])
@pytest.mark.parametrize("provider", ["studio", "custom:studio"])
def test_stale_named_assignment_cannot_keep_sending_notes(monkeypatch, change, provider):
    with FakeLLMServer(aux=[Text(REPLY)]) as main, FakeLLMServer(aux=[Text(REPLY)]) as old:
        _prepare(monkeypatch, main, provider=provider, model="studio-small",
                 base_url=old.base_url, api_key=uuid4().hex)
        cfg = load_config()
        if change == "disabled":
            cfg["providers"] = {"studio": {"enabled": False, "base_url": old.base_url}}
        elif change == "moved":
            cfg["providers"] = {"studio": {"base_url": main.base_url}}
        save_config(cfg)
        assert service.check() is None
        assert not main.requests and not old.requests


def test_named_profile_default_reaches_only_that_accounts_current_endpoint(monkeypatch):
    with FakeLLMServer(aux=[Text(REPLY)]) as main:
        _prepare(monkeypatch, main)
        cfg = load_config()
        cfg["model"] = {"provider": "custom:studio", "default": "profile-model"}
        cfg["providers"] = {"studio": {"base_url": main.base_url}}
        save_config(cfg)
        lead = service.check()
        assert lead and lead.quote == QUOTE
        request, = main.aux_requests()
        assert request["model"] == "profile-model" and not request.get("tools")


@pytest.mark.parametrize("change", ["moved", "removed", "ambiguous", "headers"])
def test_named_pin_rechecks_the_current_account_before_each_review(monkeypatch, change):
    with FakeLLMServer(aux=[Text(REPLY), Text(REPLY)]) as first, FakeLLMServer(aux=[Text(REPLY)]) as second:
        _prepare(monkeypatch, second, provider="studio", model="reader")
        cfg = load_config()
        entry = {"base_url": first.base_url, "extra_headers": {"X-Workspace": "original"}}
        cfg["providers"] = {"studio": entry}
        save_config(cfg)
        assert service.check() is not None
        assert [r["headers"].get("x-workspace") for r in first.requests] == ["original"]
        assert not second.requests

        if change == "moved":
            entry["base_url"] = second.base_url
        elif change == "removed":
            cfg["providers"].clear()
        elif change == "ambiguous":
            cfg["providers"]["other"] = {"name": "Studio", "base_url": second.base_url}
        else:
            entry["extra_headers"]["X-Workspace"] = "updated"
        save_config(cfg)
        later = datetime.now(UTC) + timedelta(hours=25)
        reads = []

        def fresh(url, now):
            reads.append(url)
            return [Article(URL, "New exhibit", QUOTE, now)]

        monkeypatch.setattr(service, "now", lambda: later)
        monkeypatch.setattr(service, "read_feed", fresh)
        lead = service.check()
        if change == "headers":
            assert [r["headers"].get("x-workspace") for r in first.requests] == ["original", "updated"]
            assert lead and not second.requests
        else:
            assert len(first.requests) == 1
            if change == "moved":
                assert lead and len(second.requests) == 1
                assert second.requests[0]["headers"].get("x-workspace") == "original"
            else:
                assert lead is None and not reads and not second.requests


def _configure_builtin_codex(builtin):
    write_credential_pool("openai-codex", [{
        "id": uuid4().hex, "label": "other", "auth_type": "oauth", "source": "manual:device_code",
        "access_token": uuid4().hex, "priority": 0, "base_url": builtin.base_url,
    }])


def test_retired_cli_pick_cannot_turn_into_a_builtin_alias(monkeypatch):
    from hermes_cli import auth, main_provider_setup as picker, models, models_pricing
    from hermes_cli.providers import get_label

    with FakeResponsesServer() as builtin, FakeLLMServer(aux=[Text(REPLY)]) as named:
        _prepare(monkeypatch, named)
        _configure_builtin_codex(builtin)
        cfg = load_config()
        cfg["model"] = {"provider": "openai-codex", "default": "gpt-5.4"}
        cfg["providers"] = {"chatgpt": {"name": "Private gateway", "base_url": named.base_url,
                                        "models": ["gpt-5.4"], "discover_models": False}}
        save_config(cfg)

        def choose(label):
            def select(labels, default):
                return next(i for i, text in enumerate(labels) if text.startswith(label))

            monkeypatch.setattr(picker, "_prompt_provider_choice", select)
            picker._aux_select_for_task("proactivity")
            return load_config()

        monkeypatch.setattr(models, "cached_provider_model_ids", lambda *a, **kw: ["gpt-5.4"])
        monkeypatch.setattr(models_pricing, "get_pricing_for_provider", lambda _: {})
        monkeypatch.setattr(auth, "_prompt_model_selection", lambda choices, **kw: choices[0])
        monkeypatch.setattr(picker, "_prompt_aux_reasoning_effort", lambda *a: "low")
        cfg = choose("Private gateway")
        assert service.check() is not None
        assert len(named.requests) == 1 and not builtin.requests

        del cfg["providers"]["chatgpt"]
        save_config(cfg)
        assert auth.resolve_provider("chatgpt") == "openai-codex"
        later = datetime.now(UTC) + timedelta(hours=25)
        reads = []

        def fresh(url, now):
            reads.append(url)
            return [Article(URL, "New exhibit", QUOTE, now)]

        monkeypatch.setattr(service, "now", lambda: later)
        monkeypatch.setattr(service, "read_feed", fresh)
        assert service.check() is None
        assert (len(reads), len(named.requests), len(builtin.requests)) == (0, 1, 0)
        assert load_config()["auxiliary"]["proactivity"]["provider"] == "custom:chatgpt"

        # Only a new, explicit choice authorizes the other account, without losing the day's budget.
        cfg = choose(get_label("openai-codex"))
        assert cfg["auxiliary"]["proactivity"]["provider"] == "openai-codex"
        service.check()
        assert reads == [URL] and len(named.requests) == 1 and len(builtin.requests) == 1


@pytest.mark.parametrize("pin", [False, True])
def test_custom_codex_never_uses_the_builtin_login(monkeypatch, pin):
    key = uuid4().hex
    with FakeResponsesServer() as builtin, FakeLLMServer(aux=[Text(REPLY)], api_key=key) as named:
        _prepare(monkeypatch, named)
        _configure_builtin_codex(builtin)
        cfg = load_config()
        cfg["model"] = {"provider": "custom:codex", "default": "gpt-5.4"}
        cfg["providers"] = {"codex": {"base_url": named.base_url, "api_key": key,
                                      "extra_headers": {"X-Workspace": "chosen"}}}
        if pin:
            cfg["auxiliary"]["proactivity"].update(provider="custom:codex", model="gpt-5.4",
                                                   base_url=named.base_url, api_key=key)
        save_config(cfg)
        lead = service.check()
        assert not builtin.requests
        assert lead and lead.quote == QUOTE
        assert named.requests[0]["headers"].get("x-workspace") == "chosen"
        request, = named.aux_requests()
        assert request["model"] == "gpt-5.4" and NEED in json.dumps(request["messages"])


def test_another_accounts_display_name_cannot_revive_a_retired_pin(monkeypatch):
    with FakeLLMServer(aux=[Text(REPLY)]) as other:
        _prepare(monkeypatch, other, provider="custom:studio", model="reader")
        cfg = load_config()
        cfg["providers"] = {"other": {"name": "Studio", "base_url": other.base_url}}
        save_config(cfg)
        assert service.check() is None
        assert not other.requests


@pytest.mark.parametrize("provider", ["ollama", "vllm", "llama.cpp"])
def test_local_profile_keeps_its_explicit_server_without_a_separate_model_pick(monkeypatch, provider):
    with FakeLLMServer(aux=[Text(REPLY)]) as main, FakeLLMServer(aux=[Text(REPLY)]) as chat:
        _prepare(monkeypatch, main)
        cfg = load_config()
        cfg["model"].update(provider=provider, base_url=main.base_url.removesuffix("/v1"))
        save_config(cfg)

        with scoped_runtime_main({"provider": "custom", "model": "temporary", "base_url": chat.base_url}):
            lead = service.check()
        assert lead and lead.quote == QUOTE and not chat.requests
        request, = main.aux_requests()
        assert request["model"] == "profile-model" and NEED in json.dumps(request["messages"])


@pytest.mark.parametrize("provider", ["ollama", "vllm", "local"])
def test_unconfigured_local_review_cannot_use_an_unrelated_custom_main(monkeypatch, provider):
    with FakeLLMServer(aux=[Text(REPLY)]) as main:
        _prepare(monkeypatch, main, provider=provider, model="private-reader")
        assert service.check() is None
        assert not main.requests
