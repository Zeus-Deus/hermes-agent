"""The TUI/Desktop ``model.speed_options`` RPC answers like the shared gateway's, in the caller's profile."""
from pathlib import Path
from types import SimpleNamespace

from tui_gateway import server


def test_speed_options_rejects_a_missing_provider_or_model():
    for params in ({}, {"provider": "example"}, {"provider": " ", "model": "m"}, {"provider": "p", "model": 3}):
        response = server._methods["model.speed_options"](1, params)
        assert response["error"]["code"] == 4001, params


def test_speed_options_reads_the_requested_profile_and_lends_only_the_session_agent(monkeypatch, tmp_path):
    profile_home = tmp_path / "profiles" / "fred-work"
    profile_home.mkdir(parents=True)
    monkeypatch.setattr(server, "_profile_home", lambda name: profile_home if name == "fred-work" else None)
    agent = SimpleNamespace(model="gpt-6.2-sol", _client_kwargs={"default_headers": {"X-Tenant": "t"}})
    monkeypatch.setitem(server._sessions, "speed-sid", {"agent": agent})
    seen = []

    def flags(provider, model, **kwargs):
        from hermes_constants import get_hermes_home
        seen.append((Path(get_hermes_home()), provider, model, kwargs))
        return {"fast": True, "ultrafast": False}

    monkeypatch.setattr("gateway.session_config.speed_tier_flags", flags)
    bare = server._methods["model.speed_options"](1, {"profile": "fred-work", "provider": "example", "model": "m"})
    live = server._methods["model.speed_options"](2, {"provider": "example", "model": "m", "session_id": "speed-sid"})

    assert bare["result"] == live["result"] == {"fast": True, "ultrafast": False}
    assert seen[0][:3] == (profile_home, "example", "m")
    assert seen[0][3] == {"runtime": None, "live_model": None, "headers": None}
    assert seen[1][3] == {"runtime": agent, "live_model": "gpt-6.2-sol", "headers": {"X-Tenant": "t"}}


def test_speed_options_is_empty_for_a_provider_without_a_catalog(monkeypatch):
    monkeypatch.setattr("hermes_cli.config.load_config_readonly", lambda: {"model": {"provider": "openrouter"}})
    response = server._methods["model.speed_options"](1, {"provider": "openrouter", "model": "any"})
    assert response["result"] == {}
