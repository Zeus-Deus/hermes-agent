"""An explicit Settings check can find a feed without granting access to it."""

from __future__ import annotations

from html.parser import HTMLParser

from agent import estop
from cron.discovery.feeds import feed_root, public_address, read_public, same_site
from cron.suggestions import suggestion_policy
from hermes_cli import backend_retirement
from hermes_cli.config_backend import ConfigBackendUnavailable
from hermes_cli.config_store import ConfigStore
from tools.website_policy import WebsitePolicyError, check_website_access


class _AdvertisedFeed(HTMLParser):
    """Accept only the first same-site syndication link in the page head. Don't guess URLs."""

    def __init__(self, source: str) -> None:
        super().__init__()
        self.source = source
        self.in_head = False
        self.link = ""

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag in ("head", "body"):
            self.in_head = tag == "head"
        if not self.in_head or tag != "link" or self.link:
            return
        fields = dict(attrs)
        mime = (fields.get("type") or "").partition(";")[0].strip().lower()
        rel = (fields.get("rel") or "").lower().split()
        if "alternate" in rel and mime in ("application/rss+xml", "application/atom+xml"):
            self.link = same_site(self.source, fields.get("href") or "")

    def handle_endtag(self, tag: str) -> None:
        if tag == "head":
            self.in_head = False


def _find(source: str, owner: ConfigStore) -> str | None:
    version = owner.cas_version()

    def allowed() -> bool:
        return (version is not None and not estop.is_engaged() and suggestion_policy() == "on"
                and not check_website_access(source, owner.config_path) and version == owner.cas_version())

    if not allowed():
        return None
    body = read_public(source)
    if not body or not allowed():
        return None
    if feed_root(body) is not None:
        return source
    page = _AdvertisedFeed(source)
    page.feed(body[:131072].decode("utf-8", errors="replace"))
    if not page.link or page.link == source or not allowed():
        return None
    if feed_root(read_public(page.link)) is not None and allowed():
        return page.link
    return None


def find_feed(url: object) -> str | None:
    """No model, memory, or configuration write. The user confirms the result separately."""
    source = public_address(url)
    if not source:
        return None
    try:
        with backend_retirement.retirement.work() as admitted:
            return _find(source, ConfigStore.active()) if admitted else None
    except (ConfigBackendUnavailable, WebsitePolicyError):
        return None
