"""Auxiliary model defaults and their shared picker semantics."""

from hermes_constants import parse_reasoning_effort

# These slots follow the saved profile on auto, without selecting a different provider.
AUX_AUTO_USES_MAIN = frozenset({"proactivity"})


def aux_effort_word(task_cfg: dict) -> str:
    """Use the runtime's spelling for disabled reasoning, including YAML false."""
    raw = task_cfg.get("reasoning_effort") if isinstance(task_cfg, dict) else None
    parsed = parse_reasoning_effort(raw)
    if parsed is None:
        return str(raw or "").strip().lower()
    return parsed.get("effort", "none")


def _aux(timeout, *, reasoning_effort=True, **extra):
    """Standard auxiliary-task model block (see DEFAULT_CONFIG["auxiliary"]).

    reasoning_effort=False omits that key (MoA blocks configure depth per slot);
    ``extra`` keys are appended after the standard ones.
    """
    d = {"provider": "auto", "model": "", "base_url": "", "api_key": "", "timeout": timeout, "extra_body": {}}
    if reasoning_effort:
        d["reasoning_effort"] = ""
    d.update(extra)
    return d
