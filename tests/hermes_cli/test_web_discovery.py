"""Home cannot read or dismiss a finding under another profile or an old grant."""

import json
from types import SimpleNamespace

import pytest
from starlette.testclient import TestClient

from agent.runtime_scope import bind_profile_scope
from agent.secret_scope import current_secret_scope_home
from cron.discovery import review, service, sites
from cron.discovery.feeds import Article
from cron.discovery.routing import resolve_route
from hermes_cli.config import load_config, save_config
from hermes_cli.web_server import _SESSION_HEADER_NAME, _SESSION_TOKEN, app
from hermes_constants import get_hermes_home
from tools.memory_tool import load_on_disk_store, memory_tool


@pytest.mark.parametrize("disabled", [False, "disabled", "false"])
def test_auxiliary_picker_reports_the_disabled_effort_the_reviewer_will_use(disabled):
    save_config({
        "model": {"provider": "custom", "default": "profile-first", "base_url": "https://first.example/v1"},
        "auxiliary": {"proactivity": {"reasoning_effort": disabled}},
    })
    client = TestClient(app)
    client.headers[_SESSION_HEADER_NAME] = _SESSION_TOKEN
    tasks = client.get("/api/model/auxiliary").json()["tasks"]
    route = resolve_route(load_config())
    assert route and route.reasoning == {"enabled": False}
    assert next(row for row in tasks if row["task"] == "proactivity")["reasoning_effort"] == "none"


@pytest.mark.parametrize("provider", ["custom", "auto"])
def test_effort_override_keeps_following_the_profiles_model(provider):
    url = "https://first.example/v1"
    save_config({
        "model": {"provider": "custom", "default": "profile-first", "base_url": url},
        "auxiliary": {
            "proactivity": {"provider": provider, "model": "pinned", "base_url": url},
            "approval": {"provider": "custom", "model": "untouched"},
        },
    })
    client = TestClient(app)
    client.headers[_SESSION_HEADER_NAME] = _SESSION_TOKEN
    tasks = client.get("/api/model/auxiliary").json()["tasks"]
    changed = client.post("/api/model/set", json={
        "scope": "auxiliary", "task": "proactivity", "provider": provider, "model": "pinned", "reasoning_effort": "low",
    })
    assert changed.status_code == 200 and changed.json()["ok"]
    pinned = resolve_route(load_config())
    assert pinned and pinned.slot["model"] == "pinned" and pinned.slot["base_url"] == url
    response = client.post("/api/model/set", json={
        "scope": "auxiliary", "task": "proactivity", "provider": "auto", "model": "",
    })
    assert response.status_code == 200 and response.json()["ok"]
    cfg = load_config()
    assert cfg["auxiliary"]["approval"]["model"] == "untouched"
    assert not cfg["auxiliary"]["proactivity"].get("base_url")
    cfg["model"].update(default="profile-later", base_url="https://later.example/v1")
    save_config(cfg)
    effective = resolve_route(load_config())
    assert effective is not None
    assert effective.slot["model"] == "profile-later"
    assert effective.slot["base_url"] == cfg["model"]["base_url"]
    assert effective.reasoning and effective.reasoning["effort"] == "low"
    assert next(row for row in tasks if row["task"] == "proactivity").get("auto_uses_main")


@pytest.mark.parametrize("task", ["__reset__", "", "proactivity"])
def test_review_assignment_requires_an_unambiguous_owner(monkeypatch, tmp_path, task):
    root = tmp_path / ".hermes"
    other = root / "profiles" / "current"
    other.mkdir(parents=True)
    monkeypatch.setattr(type(tmp_path), "home", lambda: tmp_path)
    monkeypatch.setenv("HERMES_HOME", str(root))
    pin = {"provider": "custom", "model": "pinned", "base_url": "https://reader.example/v1", "reasoning_effort": "low"}
    save_config({"auxiliary": {"proactivity": pin}})
    with bind_profile_scope(other):
        save_config({"auxiliary": {"proactivity": {**pin, "model": "other"}}})
    client = TestClient(app)
    client.headers[_SESSION_HEADER_NAME] = _SESSION_TOKEN
    assert client.post("/api/cron/discovery/check?profile=current").status_code == 200
    body = {"scope": "auxiliary", "task": task, "provider": "auto", "model": ""}
    api = "/api/model/set"
    before = [(home / "config.yaml").read_bytes() for home in (root, other)]
    for query, extra in [("?profile=current", {}), ("", {"profile": " Current "}), ("", {}),
                         ("?profile=current", {"profile": "default"})]:
        refused = client.post(api + query, json={**body, **extra})
        assert [(home / "config.yaml").read_bytes() for home in (root, other)] == before
        assert refused.status_code == 400

    # Unrelated single-slot writes retain their existing current-profile semantics.
    assert client.post(api + "?profile=current", json={**body, "task": "vision"}).json()["ok"]
    assert load_config()["auxiliary"]["proactivity"]["model"] == "pinned"
    assert client.post(api + "?profile=default", json=body).json()["ok"]
    assert not load_config()["auxiliary"]["proactivity"]["model"]
    assert (other / "config.yaml").read_bytes() == before[1]


@pytest.mark.parametrize("key, include_url", [("chatgpt", False), ("openai", True)])
def test_removing_a_named_review_provider_does_not_select_its_builtin_namesake(key, include_url):
    endpoint = "https://studio.example/v1"
    save_config({"providers": {key: {"name": "Art studio", "base_url": endpoint}}})
    client = TestClient(app)
    client.headers[_SESSION_HEADER_NAME] = _SESSION_TOKEN
    result = client.post("/api/model/set", json={
        "scope": "auxiliary", "task": "proactivity", "provider": key, "model": "small",
        "base_url": endpoint if include_url else "", "confirm_expensive_model": True,
    })
    assert result.status_code == 200 and result.json()["ok"]
    cfg = load_config()
    selected = resolve_route(cfg)
    assert selected and selected.slot["provider"] == f"custom:{key}" and selected.slot["base_url"] == endpoint
    del cfg["providers"][key]
    save_config(cfg)
    assert resolve_route(load_config()) is None


@pytest.mark.parametrize("same_account", [False, True])
def test_review_credentials_follow_the_account_not_the_picker_spelling(same_account):
    endpoint = "https://studio.example/v1"
    previous = {"provider": "chatgpt", "model": "small", "key_env": "STUDIO_ACCESS", "api_mode": "codex_responses"}
    if same_account:
        previous.update(provider="custom:chatgpt", base_url=endpoint)
    save_config({"providers": {"chatgpt": {"name": "Art studio", "base_url": endpoint}},
                 "auxiliary": {"proactivity": previous}})
    client = TestClient(app)
    client.headers[_SESSION_HEADER_NAME] = _SESSION_TOKEN
    result = client.post("/api/model/set", json={
        "scope": "auxiliary", "task": "proactivity", "provider": "chatgpt", "model": "small",
        "reasoning_effort": "low", "confirm_expensive_model": True,
    })
    assert result.status_code == 200 and result.json()["ok"]
    saved = load_config()["auxiliary"]["proactivity"]
    assert saved["provider"] == "custom:chatgpt" and saved["reasoning_effort"] == "low"
    if same_account:
        assert saved["base_url"] == endpoint and saved["key_env"] == "STUDIO_ACCESS"
        assert saved["api_mode"] == "codex_responses"
    else:
        assert not saved.get("key_env") and not saved.get("api_mode")


@pytest.mark.parametrize("name", ["second", "current"])
def test_scoped_home_and_revoked_click(monkeypatch, tmp_path, name):
    root = tmp_path / ".hermes"
    other = root / "profiles" / name
    other.mkdir(parents=True)
    monkeypatch.setattr(type(tmp_path), "home", lambda: tmp_path)
    monkeypatch.setenv("HERMES_HOME", str(root))
    client = TestClient(app)
    client.headers[_SESSION_HEADER_NAME] = _SESSION_TOKEN
    url = "https://museum.example/entries"
    quote = "One scanned image is enough to take part."
    entered = []

    def fake_feed(source, at):
        entered.append((source, get_hermes_home()))
        return [Article(url, "Show a replica", quote, at)]

    def select(**kwargs):
        assert get_hermes_home() == other
        assert current_secret_scope_home() == str(other)
        msg = SimpleNamespace(content=json.dumps({"item": 1, "memory": 1, "quote": quote}))
        return SimpleNamespace(choices=[SimpleNamespace(finish_reason="stop", message=msg)])

    monkeypatch.setattr(sites, "read_public", lambda source: b"<rss><channel/></rss>")
    monkeypatch.setattr(service, "read_feed", fake_feed)
    monkeypatch.setattr(review, "call_llm", select)
    save_config({"cron": {"proactive": False}})
    with bind_profile_scope(other):
        save_config({"model": {"provider": "custom", "default": "fixture", "base_url": "https://main.example/v1"},
                     "cron": {"discovery_feeds": [url]}})
        assert json.loads(memory_tool(action="add", target="user", content="I need a public show for a sketch.",
                                      store=load_on_disk_store()))["success"]

    api = "/api/cron/discovery"
    assert client.post(f"{api}/check?profile=default").json() == {"lead": None}
    result = client.post(f"{api}/check?profile={name}")
    assert result.status_code == 200
    lead = result.json()["lead"]
    assert lead is not None
    assert lead["quote"] == quote and "url" not in lead and "sketch" not in result.text
    assert entered == [(url, other)]
    assert client.post(f"{api}/feed?profile={name}", json={"url": url}).json() == {"feed": url}
    ref = f"{api}/{lead['handle']}"
    assert client.post(f"{ref}/dismiss?profile=default").status_code == 409
    assert client.get(f"{ref}/source?profile={name}").json() == {"url": url}
    assert client.get(f"{ref}/memory?profile=default").status_code == 409
    why = client.get(f"{ref}/memory?profile={name}")
    assert why.headers["cache-control"] == "no-store"
    assert why.json() == {"memory": "I need a public show for a sketch."}
    with bind_profile_scope(other):
        save_config({"cron": {"proactive": False}})
    assert client.get(f"{ref}/source?profile={name}").status_code == 409
    assert client.get(f"{ref}/memory?profile={name}").status_code == 409
    assert client.post(f"{ref}/dismiss?profile={name}").status_code == 409
    assert client.post(f"{api}/check?profile={name}").json() == {"lead": None}
    assert client.post(f"{api}/check?profile=unknown").status_code == 404
    assert len(entered) == 1


def test_discovery_never_falls_back_to_the_launch_owner(monkeypatch, tmp_path):
    root = tmp_path / ".hermes"
    root.mkdir()
    monkeypatch.setattr(type(tmp_path), "home", lambda: tmp_path)
    monkeypatch.setenv("HERMES_HOME", str(root))
    save_config({"cron": {"proactive": False}})
    client = TestClient(app)
    client.headers[_SESSION_HEADER_NAME] = _SESSION_TOKEN
    api = "/api/cron/discovery"
    assert client.post(f"{api}/check").json() == {"lead": None}
    second = root / "profiles" / "second"
    second.mkdir(parents=True)
    with bind_profile_scope(second):
        save_config({"cron": {"proactive": False}})
    assert client.post(f"{api}/check?profile=second").status_code == 200
    # Other dashboard routes still accept 'current' as the ambient profile.
    assert client.get("/api/config?profile=current").status_code == 200
    routes = [("POST", "feed", {}), ("POST", "check", None), ("GET", "item/source", None),
              ("GET", "item/memory", None), ("POST", "item/dismiss", None)]
    for query, expected in [("", 400), ("?profile=current", 404)]:
        statuses = {path: client.request(method, f"{api}/{path}{query}", json=body).status_code
                    for method, path, body in routes}
        assert set(statuses.values()) == {expected}, statuses
