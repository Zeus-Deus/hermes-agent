"""Automatic tier discovery must not repeatedly try an offline credential helper."""
import json
from types import SimpleNamespace

import httpx
import pytest
import hermes_yaml as yaml

from agent import command_token_source
from hermes_cli.inventory import _apply_capabilities
from hermes_cli.models import resolve_fast_mode_overrides


def test_automatic_catalog_failed_key_command_is_cooled_down(monkeypatch):
    url = "https://example.invalid/tenant/v1"
    model_ids = ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol"]
    cfg = {"providers": {"example": {"api": url, "transport": "codex_responses", "key_cmd": "test-speed-token"}}}
    mints = []

    def fail(command, _label):
        mints.append(command)
        raise command_token_source.CommandTokenError("offline test helper")

    def no_request(self, request):
        raise AssertionError("An unprepared credential must not make a catalog request")

    monkeypatch.setattr(command_token_source, "_mint", fail)
    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", no_request)
    rows = [{"slug": "example", "api_url": url, "models": model_ids}]
    _apply_capabilities(rows, metadata_config=cfg)
    assert mints == ["test-speed-token"]
    assert all(not caps["fast"] and not caps.get("ultrafast") for caps in rows[0]["capabilities"].values())


@pytest.mark.parametrize("ttl", [1, 5])
def test_saved_picker_does_not_reuse_an_expired_command_token(monkeypatch, ttl):
    url = "https://example.invalid/tenant/v1"
    cfg = {"providers": {"example": {"api": url, "transport": "codex_responses", "key_cmd": "test-expiring-token"}}}
    route = {"provider": "custom:example", "base_url": url, "config": cfg}
    clock = SimpleNamespace(now=0)
    mints, catalog_auth = [], []

    def mint(command, _label):
        mints.append(command)
        return f"test-key-{len(mints)}", ttl

    def respond(self, request):
        auth = request.headers["Authorization"]
        catalog_auth.append(auth)
        tiers = [{"id": "ultrafast"}] if auth == "Bearer test-key-1" else []
        return httpx.Response(200, json={"models": [{"slug": "gpt-6.2-sol", "service_tiers": tiers}]})

    monkeypatch.setattr(command_token_source.hermes_time, "deadline_clock", lambda: clock.now)
    monkeypatch.setattr(command_token_source, "_mint", mint)
    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", respond)
    assert resolve_fast_mode_overrides("gpt-6.2-sol", tier="ultrafast", **route) == {"service_tier": "ultrafast"}
    assert resolve_fast_mode_overrides("gpt-6.2-sol", tier="ultrafast", catalog_probe=False, **route) == {"service_tier": "ultrafast"}
    clock.now = ttl + 1
    assert resolve_fast_mode_overrides("gpt-6.2-sol", tier="ultrafast", catalog_probe=False, **route) is None
    assert len(mints) == 1
    assert resolve_fast_mode_overrides("gpt-6.2-sol", tier="ultrafast", **route) is None
    assert catalog_auth == ["Bearer test-key-1", "Bearer test-key-2"]


def test_malformed_key_command_does_not_abort_discovery(monkeypatch):
    url = "https://example.invalid/v1"
    cfg = {"providers": {"example": {"api": url, "transport": "responses", "key_cmd": "test\x00command"}}}

    def no_request(self, request):
        pytest.fail("Do not probe anonymously with a malformed credential helper")

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", no_request)
    assert resolve_fast_mode_overrides("gpt-6.2-sol", provider="custom:example", base_url=url, config=cfg) is None


@pytest.mark.parametrize("ttl_json", ["1e999", "NaN", "9" * 400])
def test_nonfinite_helper_ttl_never_creates_a_catalog_credential(monkeypatch, ttl_json):
    url = "https://example.invalid/v1"
    cfg = {"providers": {"example": {"api": url, "transport": "responses", "key_cmd": "test-nonfinite-ttl"}}}
    route = {"provider": "custom:example", "base_url": url, "config": cfg}
    minted = []

    def run(*args, **kwargs):
        minted.append(True)
        return SimpleNamespace(returncode=0, stdout='{"access_token":"test-key","expires_in":' + ttl_json + '}')

    def no_request(self, request):
        pytest.fail("A credential with a malformed lifetime must not probe")

    monkeypatch.setattr(command_token_source.subprocess, "run", run)
    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", no_request)
    assert resolve_fast_mode_overrides("gpt-6.2-sol", **route) is None
    assert resolve_fast_mode_overrides("gpt-6.2-sol", catalog_probe=False, **route) is None
    assert len(minted) == 1


@pytest.mark.parametrize("change", ["none", "rotate", "disable", "disable-during-probe", "static", "explicit"])
def test_stream_rechecks_catalog_before_sending_with_a_rotating_token(monkeypatch, change):
    from hermes_constants import get_hermes_home
    from run_agent import AIAgent

    url = "https://example.invalid/v1"
    model = "gpt-6.2-sol"
    command = "test-rotating-tier-token"
    cfg = {"providers": {"example": {"api": url, "transport": "responses", "key_cmd": command}}}
    (get_hermes_home() / "config.yaml").write_text(yaml.safe_dump(cfg))
    clock = SimpleNamespace(now=0)
    mints, wire = [], []

    def mint(cmd, _label):
        mints.append(cmd)
        return f"test-token-{len(mints)}", 120

    def respond(self, request):
        auth = request.headers["Authorization"]
        if request.method == "POST":
            wire.append((auth, json.loads(request.content).get("service_tier")))
            evt = {"type": "response.completed", "response": {"id": "resp_test", "object": "response",
                   "status": "completed", "model": model, "output": []}}
            return httpx.Response(200, text=f"data: {json.dumps(evt)}\n\n", headers={"Content-Type": "text/event-stream"})
        if change == "disable-during-probe" and auth == "Bearer test-token-2":
            disable_catalog()
        tiers = [{"id": "ultrafast"}] if auth == "Bearer test-token-1" or change == "disable-during-probe" else []
        return httpx.Response(200, json={"models": [{"slug": model, "context_window": 200000, "service_tiers": tiers}]})

    def disable_catalog(*, manual=False):
        entry = {**cfg["providers"]["example"], "capabilities": {"fast_mode": manual}}
        (get_hermes_home() / "config.yaml").write_text(yaml.safe_dump({"providers": {"example": entry}}))

    monkeypatch.setattr(command_token_source.hermes_time, "deadline_clock", lambda: clock.now)
    monkeypatch.setattr(command_token_source, "_mint", mint)
    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", respond)
    source = command_token_source.CommandTokenSource(command)
    if change == "explicit":
        disable_catalog()
    agent = AIAgent(model=model, provider="custom", requested_provider="custom:example", base_url=url,
                    api_mode="codex_responses", api_key=source, quiet_mode=True, skip_memory=True,
                    skip_context_files=True, enabled_toolsets=[],
                    service_tier=None if change == "explicit" else "ultrafast",
                    request_overrides={"extra_body": {"service_tier": "ultrafast"}} if change == "explicit" else None)
    try:
        request = agent._build_api_kwargs([{"role": "user", "content": "hello"}], [])
        if change != "explicit":
            assert request["service_tier"] == "ultrafast"
        if change not in ("none", "explicit"):
            clock.now = 61
        if change in ("disable", "static"):
            disable_catalog(manual=change == "static")
        if change == "disable-during-probe":
            request["extra_body"] = {**request.get("extra_body", {}), "service_tier": request.pop("service_tier")}
        agent._run_codex_stream(request)
        assert wire == [("Bearer test-token-1", "ultrafast") if change in ("none", "explicit") else ("Bearer test-token-2", None)]
    finally:
        agent.client.close()
