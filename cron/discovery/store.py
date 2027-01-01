"""One short-lived lead and a bounded record of already considered articles per profile."""

from __future__ import annotations

import hashlib
import json
import math
from contextlib import contextmanager
from dataclasses import asdict, dataclass
from pathlib import Path
from urllib.parse import urlsplit

from cron.discovery.feeds import approved_sources
from cron.jobs import _fire_job_lock
from hermes_constants import get_hermes_home
from utils import atomic_json_write


class StateUnavailable(Exception):
    """An unreadable budget is not permission to start with a fresh one."""


def fingerprint(parts: object) -> str:
    return hashlib.sha256(json.dumps(parts, ensure_ascii=False, sort_keys=True).encode()).hexdigest()


def path() -> Path:
    return get_hermes_home() / "cron" / "discovery.json"


@contextmanager
def transaction():
    """Use cron's per-owner cross-process fence, not the global, fail-open jobs lock."""
    with _fire_job_lock("discovery:home") as acquired:
        if not acquired:
            raise StateUnavailable("Discovery state is busy")
        yield load()


@dataclass(frozen=True)
class Lead:
    handle: str
    url: str
    title: str
    quote: str
    published: float
    expires: float
    memory_index: int

    def preview(self) -> dict:
        return {"handle": self.handle, "publisher": urlsplit(self.url).hostname, "title": self.title,
                "quote": self.quote, "published": self.published, "expires": self.expires}


@dataclass(frozen=True)
class State:
    scope: str = ""
    claim: str = ""
    check_after: float = 0
    review_after: float = 0
    seen: tuple[str, ...] = ()
    lead: Lead | None = None

    def visible(self, scope: str, timestamp: float, sources: tuple[str, ...]) -> Lead | None:
        item = self.lead
        if not item or self.scope != scope or not item.published <= timestamp < item.expires:
            return None
        if not approved_sources([item.url]) or urlsplit(item.url).netloc not in {urlsplit(s).netloc for s in sources}:
            return None
        return item

    def save(self) -> None:
        atomic_json_write(path(), asdict(self), mode=0o600)


def _validate_time(value: float) -> None:
    if type(value) not in (int, float) or not math.isfinite(value) or value < 0:
        raise ValueError("Invalid discovery timestamp")


def _decode(data: dict) -> State:
    seen = data["seen"]
    if not isinstance(seen, list) or len(seen) > 128 or not all(isinstance(key, str) for key in seen):
        raise ValueError("Invalid discovery history")
    _validate_time(data["check_after"])
    _validate_time(data["review_after"])
    item = data["lead"]
    lead = Lead(**item) if item is not None else None
    if lead:
        _validate_time(lead.published)
        _validate_time(lead.expires)
        if type(lead.memory_index) is not int or lead.memory_index < 0:
            raise ValueError("Invalid discovery memory reference")
        if not all(isinstance(s, str) and s for s in (lead.handle, lead.url, lead.title, lead.quote)):
            raise ValueError("Incomplete discovery lead")
    return State(scope=data["scope"], claim=data["claim"], check_after=data["check_after"],
                 review_after=data["review_after"], seen=tuple(seen), lead=lead)


def load() -> State:
    try:
        return _decode(json.loads(path().read_text(encoding="utf-8-sig")))
    except FileNotFoundError:
        return State()
    except (OSError, KeyError, TypeError, ValueError, OverflowError, RecursionError) as exc:
        raise StateUnavailable("Cannot read discovery state") from exc
