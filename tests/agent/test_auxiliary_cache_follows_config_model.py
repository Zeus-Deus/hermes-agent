"""A cached ``auto`` side-task client follows config.yaml's main model.

Work that runs outside a turn (the /goal judge, title generation) has no live main runtime, so
``auto`` resolves through config.yaml. A long-running gateway kept serving the client and model it
built first after the user changed ``model:``, until it was restarted.
"""

import json

import pytest

import agent.auxiliary_client as aux
from hermes_constants import get_hermes_home

BASE = {"provider": "custom", "default": "old-model", "base_url": "http://old.test/v1", "api_key": "key-old"}


def _configure(**changes) -> None:
    # JSON is valid YAML.
    (get_hermes_home() / "config.yaml").write_text(json.dumps({"model": {**BASE, **changes}}), encoding="utf-8")


def _judge_client():
    return aux._get_cached_client("auto", task="goal_judge")


@pytest.fixture(autouse=True)
def _clean_aux_state():
    aux.shutdown_cached_clients()
    aux.clear_runtime_main()
    yield
    aux.shutdown_cached_clients()
    aux.clear_runtime_main()


def test_auto_client_follows_a_changed_config_model():
    _configure()
    client, model = _judge_client()
    assert model == "old-model"
    assert _judge_client()[0] is client  # an unchanged config still reuses the client

    _configure(default="new-model")
    assert _judge_client()[1] == "new-model"


@pytest.mark.parametrize(("change", "attribute", "expected"), [
    ({"base_url": "http://new.test/v1"}, "base_url", "http://new.test/v1"),
    ({"api_key": "key-new"}, "api_key", "key-new"),
])
def test_auto_client_follows_a_changed_config_endpoint(change, attribute, expected):
    """The same model on another endpoint or key is another route too."""
    _configure()
    _judge_client()

    _configure(**change)
    assert str(getattr(_judge_client()[0], attribute)).rstrip("/") == expected


def test_live_runtime_is_not_rekeyed_by_a_config_change():
    """A turn's own model wins over config.yaml, so editing the default must not rebuild its client."""
    _configure()
    with aux.scoped_runtime_main({"provider": "custom", "model": "chat-model",
                                  "base_url": "http://chat.test/v1", "api_key": "key-chat"}):
        client, model = _judge_client()
        _configure(default="new-model", base_url="http://new.test/v1", api_key="key-new")
        assert _judge_client() == (client, model)
    assert model == "chat-model"
