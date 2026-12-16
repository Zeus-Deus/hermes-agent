"""Reasoning effort on the Codex auxiliary adapter's Responses request.

Aux callers speak Chat Completions, which carries effort in two shapes: OpenRouter-style
``extra_body.reasoning`` and the standard top-level ``reasoning_effort``. The ``custom`` profile
projects keyed ``providers:`` entries onto the top-level shape (strict gateways 400 on the nested
one, #75089), so a ``codex_responses`` custom provider reaches the adapter with only
``reasoning_effort`` set. Both shapes are the same request; the nested one wins.
"""

from typing import Any

from agent.reasoning_effort import EFFORT_LADDER


def extra_body_with_requested_reasoning(extra_body: Any, top_level_effort: Any) -> Any:
    """*extra_body* carrying the caller's reasoning request as ``extra_body.reasoning``.

    Returned unchanged when it already has a nested ``reasoning`` dict or when the top-level
    effort is absent or not a ladder level (Groq's ``default``): the server default then applies.
    """
    if isinstance(extra_body, dict) and isinstance(extra_body.get("reasoning"), dict):
        return extra_body
    effort = str(top_level_effort or "").strip().lower()
    if effort not in EFFORT_LADDER:
        return extra_body
    body = dict(extra_body) if isinstance(extra_body, dict) else {}
    body["reasoning"] = {"enabled": effort != "none", "effort": effort}
    return body
