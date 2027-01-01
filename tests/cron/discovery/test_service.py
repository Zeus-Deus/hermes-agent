"""Only a currently authorized, fresh publisher statement may reach this profile's Home."""

import json
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest

from agent.runtime_scope import bind_profile_scope
from cron.discovery import review, service, store
from cron.discovery.feeds import Article
from hermes_cli.config import load_config, save_config
from hermes_constants import get_hermes_home
from tools.memory_tool import get_memory_dir, load_on_disk_store, memory_tool


SOURCE = "https://museum.example/news.xml"
TOPIC = "I want a public venue for my paper models, but cannot ship the originals."
NOW = datetime(2026, 8, 15, 12, tzinfo=UTC)


def _note(text):
    result = memory_tool(action="add", target="memory", content=text, store=load_on_disk_store())
    assert json.loads(result)["success"]


def _configure(**cron):
    cfg = load_config()
    cfg["cron"].update(cron)
    cfg["model"] = {"provider": "custom", "default": "profile-model", "base_url": "https://main.example/v1"}
    cfg["agent"]["reasoning_effort"] = "medium"
    save_config(cfg)


@pytest.fixture
def observations(monkeypatch):
    reads, calls = [], []

    def fetch(url, now):
        reads.append(url)
        return [Article("https://museum.example/exhibition", "Display a replica",
                        "A single photograph is enough. Originals stay at home.", NOW)]

    def route(**kwargs):
        calls.append(kwargs)
        return SimpleNamespace(choices=[SimpleNamespace(finish_reason="stop", message=SimpleNamespace(
            content=json.dumps({"item": 1, "memory": 1, "quote": "Originals stay at home."})))])

    monkeypatch.setattr(service, "read_feed", fetch)
    monkeypatch.setattr(review, "call_llm", route)
    monkeypatch.setattr(service, "now", lambda: NOW)
    return reads, calls


def test_no_reads_or_spend_without_a_source_live_memory_and_permission(observations):
    _configure()
    assert service.check() is None
    _configure(discovery_feeds=[SOURCE])
    assert service.check() is None
    _note(TOPIC)
    for value in (False, "off", "not a decision"):
        _configure(proactive=value)
        assert service.check() is None
    _configure(proactive=True)
    cfg = load_config()
    cfg["memory"].update(memory_enabled=False, user_profile_enabled=False)
    save_config(cfg)
    assert service.check() is None
    assert observations == ([], [])


def test_unreadable_corrections_are_not_an_empty_profile(observations):
    _configure(discovery_feeds=[SOURCE])
    _note(TOPIC)
    # There may be a newer correction to the open need in this file.
    user = get_memory_dir() / "USER.md"
    user.write_bytes(b"\xff\xfe")
    assert service.check() is None
    assert observations == ([], []) and not store.path().exists()
    user.write_text("I can only take part remotely.", encoding="utf-8")
    assert service.check() is not None
    assert "only take part remotely" in observations[1][0]["messages"][1]["content"]


def test_disabled_notes_stay_private_even_with_an_invalid_limit(observations):
    _configure(discovery_feeds=[SOURCE])
    _note(TOPIC)
    (get_memory_dir() / "USER.md").write_text("My private context", encoding="utf-8")
    cfg = load_config()
    cfg["memory"].update(user_profile_enabled=False, user_char_limit="not a limit")
    save_config(cfg)
    assert service.check() is not None
    request, = observations[1]
    assert TOPIC in request["messages"][1]["content"]
    assert "private context" not in request["messages"][1]["content"]


def test_slow_review_survives_the_config_cache_settling_but_not_an_owner_change(observations, monkeypatch):
    from utils import files

    monkeypatch.setattr(files, "mtime_is_racy", lambda stamp: True)
    _configure(discovery_feeds=[SOURCE])
    _note(TOPIC)
    answer = review.call_llm

    def settle(**kwargs):
        monkeypatch.setattr(files, "mtime_is_racy", lambda stamp: False)
        return answer(**kwargs)

    monkeypatch.setattr(review, "call_llm", settle)
    lead = service.check()
    assert lead is not None and lead == service.current()
    _configure(proactive=False)
    _configure(proactive=True)
    assert service.current() is None
    assert not service.dismiss(lead.handle)


def test_paused_or_blocked_publisher_never_receives_a_request(observations):
    from agent import estop

    _configure(discovery_feeds=[SOURCE])
    _note(TOPIC)
    estop.engage()
    try:
        assert service.check() is None
    finally:
        estop.disengage()
    cfg = load_config()
    cfg["security"]["website_blocklist"] = {"enabled": True, "domains": ["museum.example"]}
    save_config(cfg)
    assert service.check() is None and observations == ([], [])


def test_incomplete_or_unavailable_config_cannot_reveal_or_forget_an_earlier_decision(observations, monkeypatch):
    from hermes_cli.config_backend import ConfigBackendUnavailable

    def offline(*args):
        raise ConfigBackendUnavailable("temporarily offline")

    _configure(discovery_feeds=[SOURCE])
    _note(TOPIC)
    lead = service.check()
    assert lead is not None
    with monkeypatch.context() as m:
        m.setattr(service, "load_config_readonly", offline)
        assert service.current() is None and service.check() is None
        assert not service.dismiss(lead.handle)
    assert service.current() == lead


def test_disabled_and_reenabled_does_not_repeat_a_dismissal_or_reset_the_budget(observations):
    _configure(discovery_feeds=[SOURCE])
    _note(TOPIC)
    lead = service.check()
    assert lead and service.dismiss(lead.handle)
    _configure(proactive=False)
    assert service.check() is None
    _configure(proactive=True)
    assert service.check() is None
    assert len(observations[0]) == len(observations[1]) == 1


def test_one_sourced_lead_no_tools_or_repetition_and_no_cross_profile_claim(observations, tmp_path):
    reads, calls = observations
    _configure(discovery_feeds=[SOURCE])
    _note(TOPIC)
    item = service.check()
    assert item is not None and item.quote == "Originals stay at home."
    assert service.check() == item
    assert reads == [SOURCE] and len(calls) == 1
    assert calls[0]["task"] == "proactivity" and not calls[0].get("tools") and not calls[0]["fallback"]
    assert calls[0]["model"] == "profile-model" and calls[0]["reasoning_config"]["effort"] == "medium"
    assert TOPIC not in (get_hermes_home() / "cron" / "discovery.json").read_text(encoding="utf-8-sig")
    other = tmp_path / "other"
    other.mkdir()
    with bind_profile_scope(other):
        _configure(discovery_feeds=[SOURCE])
        _note(TOPIC)
        assert service.current() is None
        assert not service.dismiss(item.handle)
    assert not service.dismiss("old-view")
    assert service.dismiss(item.handle)
    assert not service.dismiss(item.handle)
    assert service.check() is None and len(calls) == 1


def test_revocation_at_either_boundary_discards_the_response(observations, monkeypatch):
    reads, calls = observations
    _configure(discovery_feeds=[SOURCE])
    _note(TOPIC)
    original = service.read_feed

    def revoke(url, now):
        _configure(discovery_feeds=[])
        return original(url, now)

    monkeypatch.setattr(service, "read_feed", revoke)
    assert service.check() is None
    assert reads == [SOURCE] and not calls
    assert service.current() is None


def test_related_memory_is_not_copied_and_cannot_be_revealed_after_the_need_changes(observations):
    _configure(discovery_feeds=[SOURCE])
    _note(TOPIC)
    _note("I usually buy paper on Tuesdays.")
    item = service.check()
    assert item is not None
    assert service.related_memory(item.handle) == TOPIC
    assert service.related_memory("old") is None
    assert TOPIC not in str(item.preview()) and TOPIC not in store.path().read_text(encoding="utf-8-sig")
    _note("My work was accepted yesterday. I no longer need a venue.")
    assert service.related_memory(item.handle) is None and service.current() is None
    assert len(observations[0]) == len(observations[1]) == 1


@pytest.mark.parametrize("action", ["check", "source", "memory"])
def test_withdrawal_while_reading_cached_state_is_respected(observations, monkeypatch, action):
    _configure(discovery_feeds=[SOURCE])
    _note(TOPIC)
    item = service.check()
    assert item is not None
    original = store.load

    def withdraw():
        value = original()
        monkeypatch.setattr(store, "load", original)
        _configure(discovery_feeds=[])
        return value

    monkeypatch.setattr(store, "load", withdraw)
    read = {"check": service.check, "source": service.current, "memory": lambda: service.related_memory(item.handle)}
    assert read[action]() is None
    assert observations[0] == [SOURCE] and len(observations[1]) == 1


def test_restart_preserves_a_bom_prefixed_lead_and_its_budget(observations):
    _configure(discovery_feeds=[SOURCE])
    _note(TOPIC)
    item = service.check()
    assert item is not None
    before = store.load()
    store.path().write_bytes(b"\xef\xbb\xbf" + store.path().read_bytes())
    assert store.load() == before and service.current() == item
    assert service.dismiss(item.handle)
    assert service.check() is None and len(observations[1]) == 1


def test_incomplete_state_never_resets_the_review_budget_or_returns_a_stale_link(observations):
    _configure(discovery_feeds=[SOURCE])
    _note(TOPIC)
    item = service.check()
    assert item is not None
    data = json.loads(store.path().read_bytes())
    damaged = [b'{"seen":', b'{}', json.dumps({**data, "seen": None}).encode(),
               json.dumps({**data, "lead": {**data["lead"], "expires": "later"}}).encode()]
    for raw in damaged:
        store.path().write_bytes(raw)
        assert service.check() is service.current() is None
        assert not service.dismiss(item.handle) and store.path().read_bytes() == raw
    assert len(observations[0]) == len(observations[1]) == 1


def test_reviewer_cannot_invent_a_link_or_quote_and_missing_evidence_stays_quiet(observations, monkeypatch):
    _configure(discovery_feeds=[SOURCE])
    _note(TOPIC)
    examples = [{"item": 0}, {"item": 1, "memory": 1, "quote": "Imaginary fact"},
                {"item": True, "memory": 1, "quote": "Originals stay at home."},
                {"item": 1, "memory": 1, "quote": "Originals stay at home.", "url": "https://other.example"}]
    for example in examples:
        assert review.parse(json.dumps(example), [Article(SOURCE, "Title", "Originals stay at home.", NOW)], [TOPIC]) is None

    answer = review.call_llm

    def disallow(**kwargs):
        _configure(proactive=False)
        return answer(**kwargs)

    monkeypatch.setattr(review, "call_llm", disallow)
    assert service.check() is None
    assert len(observations[1]) == 1 and service.current() is None


def test_auxiliary_effort_pin_and_current_evidence_expire_together(observations, monkeypatch):
    _configure(discovery_feeds=[SOURCE])
    _note(TOPIC)
    cfg = load_config()
    cfg["auxiliary"]["proactivity"].update(provider="custom", model="other-model",
                                           base_url="https://reader.example/v1", reasoning_effort="low")
    save_config(cfg)
    item = service.check()
    assert item is not None
    call, = observations[1]
    assert call["model"] == "other-model" and call["reasoning_config"]["effort"] == "low"
    monkeypatch.setattr(service, "now", lambda: NOW + timedelta(hours=25))
    assert service.current() is None and not service.dismiss(item.handle)
    assert service.check() is None and len(observations[1]) == 1
