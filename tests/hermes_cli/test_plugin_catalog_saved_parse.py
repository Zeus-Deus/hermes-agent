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


def test_one_pass_checks_the_catalog_files_once_and_the_next_pass_sees_an_edit(tree, monkeypatch):
    """A gateway start asks for the catalog once per served profile. Checking its thousands of files again for
    each one, beside the start's other threads, took longer than the profiles' own work."""
    import asyncio

    checked: list[str] = []
    real = catalog._read_yaml
    monkeypatch.setattr(catalog, "_read_yaml", lambda path: checked.append(path.name) or real(path))

    async def profiles():
        with catalog.one_catalog_read():
            first = await asyncio.to_thread(catalog.load_catalog)
            first[0].description = "changed by its caller"
            first[0].capabilities.requires_env.append("CHANGED")
            first.clear()
            return await asyncio.to_thread(catalog.load_catalog)

    second = asyncio.run(profiles())
    assert checked == ["alpha.yaml", "beta.yaml"]
    assert [(e.name, e.description, e.capabilities.requires_env) for e in second] == [
        ("alpha", "one", []), ("beta", "one", [])]

    (tree / "beta.yaml").write_text(_entry("beta", "two, edited"), encoding="utf-8")
    assert [e.description for e in catalog.load_catalog()] == ["one", "two, edited"]


def test_a_task_started_in_the_pass_reads_the_catalog_again_after_it(tree):
    """A platform adapter connected during the pass runs for days in a copy of its context."""
    import asyncio

    async def gateway():
        ended = asyncio.Event()

        async def adapter():
            await ended.wait()
            return [e.description for e in catalog.load_catalog()]

        with catalog.one_catalog_read():
            catalog.load_catalog()
            task = asyncio.create_task(adapter())
        (tree / "beta.yaml").write_text(_entry("beta", "two, edited"), encoding="utf-8")
        ended.set()
        return await task

    assert asyncio.run(gateway()) == ["one", "two, edited"]
