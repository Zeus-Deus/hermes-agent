"""The in-tree catalog is parsed once per change, not once per process: a start reuses the parse an earlier
process saved, and an entry file that changed since is read again."""

from __future__ import annotations

import json
import os

import pytest

import hermes_cli.plugin_catalog as catalog


def _entry(name: str, description: str, extra: str = "") -> str:
    return f"name: {name}\nrepo: https://example.invalid/{name}\nsha: {'a' * 40}\ndescription: {description}\n{extra}"


@pytest.fixture
def tree(tmp_path, monkeypatch):
    """An in-tree catalog whose files are old enough for a stat signature, in a fresh home."""
    import utils.files

    root = tmp_path / "plugin-catalog"
    root.mkdir()
    for name in ("alpha", "beta"):
        (root / f"{name}.yaml").write_text(_entry(name, "one"), encoding="utf-8")
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HERMES_HOME", str(home))
    monkeypatch.setattr(catalog, "get_catalog_dir", lambda: root)
    monkeypatch.setattr(utils.files, "mtime_is_racy", lambda _ns: False)
    return root


@pytest.fixture
def start(monkeypatch):
    """Load the catalog as a new process would; returns the entries and how many files it parsed."""
    parsed: list[str] = []
    real = catalog.yaml.safe_load
    monkeypatch.setattr(catalog.yaml, "safe_load", lambda text: parsed.append(text) or real(text))

    def run():
        parsed.clear()
        monkeypatch.setattr(catalog, "_YAML_CACHE", {})
        monkeypatch.setattr(catalog, "_parsed_cache_roots", set())
        return {e.name: e.description for e in catalog.load_catalog()}, len(parsed)

    return run


def test_the_next_start_parses_only_what_changed(tree, start):
    assert start() == ({"alpha": "one", "beta": "one"}, 2)
    assert start() == ({"alpha": "one", "beta": "one"}, 0)

    (tree / "beta.yaml").write_text(_entry("beta", "two, edited"), encoding="utf-8")
    (tree / "alpha.yaml").unlink()
    (tree / "gamma.yaml").write_text(_entry("gamma", "new"), encoding="utf-8")
    assert start() == ({"beta": "two, edited", "gamma": "new"}, 2)
    assert start() == ({"beta": "two, edited", "gamma": "new"}, 0)


@pytest.mark.parametrize("saved", ["", "[]", "{}", '{"version": 1, "root": 3, "files": 4}', '{"version": 1'])
def test_an_unusable_saved_parse_is_ignored_and_replaced(tree, start, saved):
    start()
    catalog._parsed_cache_path().write_text(saved, encoding="utf-8")
    assert start() == ({"alpha": "one", "beta": "one"}, 2)
    assert start()[1] == 0


def test_a_parse_saved_for_another_checkout_is_not_used(tree, start):
    start()
    path = catalog._parsed_cache_path()
    path.write_text(json.dumps({**json.loads(path.read_text(encoding="utf-8")), "root": os.sep + "elsewhere"}),
                    encoding="utf-8")
    assert start()[1] == 2


def test_a_value_json_cannot_hold_is_parsed_again_not_changed(tree, start):
    (tree / "beta.yaml").write_text(_entry("beta", "one", "reviewed: 2026-01-02\n"), encoding="utf-8")
    assert start()[1] == 2
    assert start() == ({"alpha": "one", "beta": "one"}, 1)
