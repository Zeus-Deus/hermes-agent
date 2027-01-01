"""Tests for the auxiliary-model configuration UI in ``hermes model``.

Covers the helper functions:
  - ``_save_aux_choice`` writes to config.yaml without touching main model config
  - ``_reset_aux_to_auto`` clears routing fields but preserves timeouts
  - ``_format_aux_current`` renders current task config for the menu
  - ``_AUX_TASKS`` stays in sync with ``DEFAULT_CONFIG["auxiliary"]``

These are pure-function tests — the interactive menu loops are not covered
here (they're stdin-driven curses prompts).
"""

from __future__ import annotations

import pytest

from hermes_cli.config import load_config
from hermes_cli.main_provider_setup import _DELEGATION_TASK_KEY, _delegation_cfg_as_task, _format_aux_current, _reset_aux_to_auto, _save_aux_choice

# ── Default config ──────────────────────────────────────────────────────────

# ── _format_aux_current ─────────────────────────────────────────────────────

# ── _save_aux_choice ────────────────────────────────────────────────────────

def test_save_aux_choice_persists_to_config_yaml(tmp_path, monkeypatch):
    """Saving a task writes provider/model/base_url/api_key to auxiliary.<task>."""
    from pathlib import Path
    monkeypatch.setenv("HERMES_HOME", str(tmp_path / ".hermes"))
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    (tmp_path / ".hermes").mkdir(exist_ok=True)

    _save_aux_choice(
        "vision", provider="openrouter", model="google/gemini-2.5-flash",
    )
    cfg = load_config()
    v = cfg["auxiliary"]["vision"]
    assert v["provider"] == "openrouter"
    assert v["model"] == "google/gemini-2.5-flash"
    assert v["base_url"] == ""
    assert v["api_key"] == ""

# ── _reset_aux_to_auto ──────────────────────────────────────────────────────

# ── Menu dispatch ───────────────────────────────────────────────────────────

# ── Delegation entry (top-level `delegation.*`, not `auxiliary.*`) ──────────

def _isolate_home(tmp_path, monkeypatch):
    from pathlib import Path

    monkeypatch.setenv("HERMES_HOME", str(tmp_path / ".hermes"))
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    (tmp_path / ".hermes").mkdir(exist_ok=True)

def test_save_delegation_writes_top_level_section(tmp_path, monkeypatch):
    """Delegation picks write to delegation.*, never auxiliary.delegation."""
    _isolate_home(tmp_path, monkeypatch)

    _save_aux_choice(
        _DELEGATION_TASK_KEY, provider="openrouter", model="google/gemini-3-flash",
    )
    cfg = load_config()
    d = cfg["delegation"]
    assert d["provider"] == "openrouter"
    assert d["model"] == "google/gemini-3-flash"
    assert d["base_url"] == ""
    assert d["api_key"] == ""
    aux = cfg.get("auxiliary", {})
    entry = aux.get("delegation", {}) if isinstance(aux, dict) else {}
    assert not (isinstance(entry, dict) and entry.get("provider")), (
        "delegation routing leaked into auxiliary.delegation"
    )

def test_save_delegation_auto_stores_empty_provider(tmp_path, monkeypatch):
    """'auto' (inherit parent) persists as empty strings — never the literal
    'auto', which delegate_tool would resolve as a provider name."""
    _isolate_home(tmp_path, monkeypatch)

    _save_aux_choice(_DELEGATION_TASK_KEY, provider="openrouter", model="m")
    _save_aux_choice(_DELEGATION_TASK_KEY, provider="auto", model="", base_url="", api_key="")
    cfg = load_config()
    d = cfg["delegation"]
    assert d["provider"] == ""
    assert d["model"] == ""
    assert d["base_url"] == ""
    assert d["api_key"] == ""

def test_reset_aux_clears_delegation_routing_preserves_settings(tmp_path, monkeypatch):
    """Reset-all clears delegation provider/model/base_url/api_key but leaves
    non-routing delegation settings (max_concurrent_children, etc.) alone."""
    from hermes_cli.config import load_config as _lc, save_config

    _isolate_home(tmp_path, monkeypatch)

    cfg = _lc()
    cfg.setdefault("delegation", {})
    cfg["delegation"].update(
        {"provider": "openrouter", "model": "x", "max_concurrent_children": 7}
    )
    save_config(cfg)

    n = _reset_aux_to_auto()
    assert n >= 1

    cfg = _lc()
    d = cfg["delegation"]
    assert d["provider"] == ""
    assert d["model"] == ""
    assert d["max_concurrent_children"] == 7

def test_delegation_cfg_as_task_projection():
    """Projection renders empty provider as auto via _format_aux_current."""
    assert _format_aux_current(_delegation_cfg_as_task({})) == "auto"
    shaped = _delegation_cfg_as_task(
        {"delegation": {"provider": "nous", "model": "Hermes-4.5"}}
    )
    assert _format_aux_current(shaped) == "nous · Hermes-4.5"
    # Non-dict delegation section must not crash
    assert _format_aux_current(_delegation_cfg_as_task({"delegation": "bogus"})) == "auto"


def test_auto_proactivity_keeps_effort_independent_of_the_profile_route(tmp_path, monkeypatch):
    from cron.discovery.routing import resolve_route
    from hermes_cli import inventory, main_provider_setup as picker
    from hermes_cli.config import save_config

    _isolate_home(tmp_path, monkeypatch)
    save_config({"model": {"provider": "custom", "default": "first", "base_url": "https://first.example/v1"}})
    _save_aux_choice("proactivity", provider="custom", model="old", base_url="https://old.example/v1",
                     reasoning_effort="high")
    monkeypatch.setattr(inventory, "build_aux_picker_rows", lambda **kw: [])
    monkeypatch.setattr(picker, "_prompt_provider_choice", lambda labels, default: 0)
    steps = iter(("Skip", "low", "Inherit"))

    def pick_effort(title, rows, default):
        wanted = next(steps)
        return next(i for i, label in enumerate(rows) if label.startswith(wanted))

    monkeypatch.setattr(picker, "_radiolist", pick_effort)
    picker._aux_select_for_task("proactivity")
    cfg = load_config()
    flag = cfg["auxiliary"]["proactivity"]
    assert flag["provider"] == "auto" and not flag["model"] and not flag["base_url"]
    assert flag["reasoning_effort"] == "high"
    picker._aux_select_for_task("proactivity")
    cfg = load_config()
    cfg["model"].update(default="later", base_url="https://later.example/v1")
    save_config(cfg)
    route = resolve_route(load_config())
    assert route and route.slot["model"] == "later" and route.slot["base_url"] == "https://later.example/v1"
    assert route.reasoning and route.reasoning["effort"] == "low"
    picker._aux_select_for_task("proactivity")
    assert not load_config()["auxiliary"]["proactivity"]["reasoning_effort"]


@pytest.mark.parametrize("direct", [True, False])
def test_proactivity_custom_urls_are_not_named_accounts(tmp_path, monkeypatch, direct):
    from cron.discovery.routing import resolve_route
    from hermes_cli import auth, inventory, main_provider_setup as picker, models_pricing
    from hermes_cli.config import save_config

    _isolate_home(tmp_path, monkeypatch)
    url = "https://profile.example/v1"
    save_config({"model": {"provider": "custom", "default": "reader", "base_url": url}})
    row = {"slug": "custom", "name": "Custom endpoint", "is_user_defined": True,
           "source": "model-config", "api_url": url, "models": ["reader"]}
    monkeypatch.setattr(inventory, "build_aux_picker_rows", lambda **kw: [row])
    monkeypatch.setattr(picker, "_prompt_provider_choice", lambda labels, default: 2 if direct else 1)
    monkeypatch.setattr(picker, "_prompt_aux_reasoning_effort", lambda *a: "low")
    monkeypatch.setattr(models_pricing, "get_pricing_for_provider", lambda _: {})
    monkeypatch.setattr(auth, "_prompt_model_selection", lambda choices, **kw: choices[0])
    endpoint = "https://direct.example/v1"
    answers = iter([endpoint, "reader", ""])
    monkeypatch.setattr(picker, "_ask", lambda *a, **kw: next(answers))

    picker._aux_select_for_task("proactivity")
    cfg = load_config()
    task = cfg["auxiliary"]["proactivity"]
    assert task["provider"] == "custom" and task["base_url"] == (endpoint if direct else "")
    route = resolve_route(cfg)
    assert route and route.slot["base_url"] == (endpoint if direct else url)


@pytest.mark.parametrize("direct", [True, False])
def test_an_empty_model_does_not_replace_a_working_proactivity_route(tmp_path, monkeypatch, capsys, direct):
    from hermes_cli import main_provider_setup as picker, models_pricing

    _isolate_home(tmp_path, monkeypatch)
    _save_aux_choice("proactivity", provider="auto", reasoning_effort="low")
    before = dict(load_config()["auxiliary"]["proactivity"])
    answers = iter(["https://gateway.example/v1", "", ""] if direct else [""])
    monkeypatch.setattr(picker, "_ask", lambda *a, **kw: next(answers))
    monkeypatch.setattr(picker, "_prompt_aux_reasoning_effort", lambda *a: "high")
    monkeypatch.setattr(models_pricing, "get_pricing_for_provider", lambda _: {})

    if direct:
        picker._aux_flow_custom_endpoint("proactivity", before)
    else:
        picker._aux_flow_provider_model("proactivity", "studio", [])

    assert load_config()["auxiliary"]["proactivity"] == before
    assert "model is required" in capsys.readouterr().out


def test_picker_provider_switch_drops_old_endpoint_credentials(tmp_path, monkeypatch):
    """Picking a new provider must not leave the old endpoint's key_env/api_mode behind: the aux
    resolver hands them to whatever provider the block now names (#141832)."""
    import hermes_yaml as yaml
    from agent.auxiliary_client import _resolve_task_provider_model
    _isolate_home(tmp_path, monkeypatch)
    monkeypatch.setenv("OLD_ENDPOINT_KEY", "sk-old-endpoint")
    (tmp_path / ".hermes" / "config.yaml").write_text(yaml.safe_dump({"auxiliary": {"vision": {
        "provider": "custom", "base_url": "https://api.openai.com/v1",
        "key_env": "OLD_ENDPOINT_KEY", "api_mode": "codex_responses"}}}))

    _save_aux_choice("vision", provider="anthropic", model="claude-haiku-4-5")

    assert _resolve_task_provider_model("vision") == ("anthropic", "claude-haiku-4-5", None, None, None)
