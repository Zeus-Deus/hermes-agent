"""``/mouse`` and ``/statusbar legend`` belong to the classic CLI; gateway clients keep their own.

The Ink TUI and the desktop run their own ``/mouse`` (tracking presets) and ``/statusbar``
(on/off/top/bottom), so ``commands.catalog`` and ``complete.slash`` must answer them as they did
before the classic CLI gained these words, while the classic CLI's own completer offers them.
"""
from prompt_toolkit.completion import CompleteEvent
from prompt_toolkit.document import Document

from tui_gateway import command_discovery


def _catalog(monkeypatch):
    from agent import skill_commands
    from hermes_cli import plugins
    monkeypatch.setattr(skill_commands, "scan_skill_commands", lambda: {})
    monkeypatch.setattr(plugins, "get_plugin_commands", lambda: {})
    return command_discovery.command_catalog(load_cfg=lambda: {})


def test_catalog_keeps_the_gateway_clients_mouse_and_statusbar(monkeypatch):
    catalog = _catalog(monkeypatch)
    pairs = dict(catalog["pairs"])
    tui_mouse = next(desc for name, desc, _ in command_discovery._TUI_EXTRA if name == "/mouse")
    assert pairs["/mouse"] == tui_mouse
    assert [name for name, _ in catalog["pairs"]].count("/mouse") == 1
    assert "legend" not in pairs["/statusbar"]
    assert "/mouse" not in catalog["sub"] and catalog["sub"]["/statusbar"] == ["battery", "indicator"]
    # The registry entry still tells the desktop it is a terminal-only command.
    assert catalog["commands"]["/mouse"]["desktop"] == "terminal"


def test_completions_never_offer_the_classic_only_words(monkeypatch):
    from agent import skill_bundles, skill_commands
    monkeypatch.setattr(skill_commands, "get_interactive_skill_commands", lambda: {})
    monkeypatch.setattr(skill_bundles, "get_skill_bundles", lambda: {})
    assert command_discovery.slash_completions("/mouse ")["items"] == []
    assert [i["text"] for i in command_discovery.slash_completions("/statusbar ")["items"]] == ["battery", "indicator"]
    assert command_discovery.slash_completions("/statusbar le")["items"] == []
    tui_mouse = next(meta for text, meta in command_discovery._SLASH_EXTRAS if text == "/mouse")
    mouse = [item for item in command_discovery.slash_completions("/mous")["items"] if item["text"] == "/mouse"]
    assert [item["meta"] for item in mouse] == [tui_mouse]
    assert any(item["text"] == "statusbar" or item["text"] == "/statusbar"
               for item in command_discovery.slash_completions("/statusb")["items"])


def test_classic_cli_completer_offers_them():
    from hermes_cli.commands_completion import SlashCommandCompleter
    completer = SlashCommandCompleter()

    def words(text):
        return [c.text for c in completer.get_completions(Document(text), CompleteEvent())]
    assert words("/statusbar ") == ["battery", "indicator", "legend"]
    assert words("/mouse ") == ["on", "off", "status"]
