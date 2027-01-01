"""Read only the public feeds the owner named. Never follow an article, redirect or enclosure."""

from __future__ import annotations

import re
import time
from collections.abc import Iterator
from dataclasses import dataclass
from datetime import datetime, timedelta
from email.utils import parsedate_to_datetime
from html.parser import HTMLParser
from urllib.parse import urljoin, urlsplit, urlunsplit
from xml.etree.ElementTree import Element, ParseError

import httpx
from defusedxml.ElementTree import fromstring
from defusedxml.common import DefusedXmlException

from agent.redaction.url import url_carries_secret
from utils.url_safety import UrlVerdict, check_url, create_ssrf_safe_client

MAX_SOURCES = 3
MAX_BYTES = 1024 * 1024
FRESH_FOR = timedelta(days=7)
_SENTENCE_END = re.compile(r"[.!?؟।](?=\s|$)|[。！？]")


def _excerpt(text: str) -> str:
    # A cut in the middle of a sentence can turn a qualified offer into an unconditional one.
    if len(text) <= 600:
        return text
    stop = max((m.end() for m in _SENTENCE_END.finditer(text) if m.end() <= 600), default=0)
    return text[:stop]


@dataclass(frozen=True)
class Article:
    url: str
    title: str
    text: str
    published: datetime

    def passage(self, quote: str) -> str:
        """Restore surrounding text from the source, not a model's selective quotation."""
        offset = self.text.find(quote)
        if offset < 0 or self.text.rfind(quote) != offset:
            return ""
        start, stop = 0, len(self.text)
        for boundary in _SENTENCE_END.finditer(self.text):
            if boundary.end() <= offset:
                start = boundary.end()
            elif boundary.end() >= offset + len(quote):
                stop = boundary.end()
                break
        return self.text[start:stop].strip()


def public_address(value: object) -> str:
    """Plain public HTTPS URLs only. DNS and the connected IP are checked separately at read time."""
    if not isinstance(value, str) or len(value) > 1024 or re.search(r'[\s\\\x00-\x1f\x7f]', value):
        return ""
    try:
        u = urlsplit(value)
    except ValueError:
        return ""
    if u.scheme != "https" or u.query or not re.fullmatch(r"(?:[a-z0-9-]+\.)+[a-z]{2,63}", u.netloc.lower()):
        return ""
    if url_carries_secret(value):
        return ""
    return urlunsplit((u.scheme, u.netloc.lower(), u.path or "/", "", ""))


def approved_sources(value: object) -> tuple[str, ...]:
    if not isinstance(value, list) or not 1 <= len(value) <= MAX_SOURCES:
        return ()
    urls = dict.fromkeys(public_address(entry) for entry in value)
    return tuple(urls) if all(urls) else ()


def same_site(source: str, link: str) -> str:
    try:
        url = public_address(urljoin(source, link.strip()))
    except ValueError:
        return ""
    return url if urlsplit(url).netloc == urlsplit(source).netloc else ""


_HIDDEN = {"script", "style", "template", "noscript"}


class _Excerpt(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.parts: list[str] = []
        self.skipping: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag in _HIDDEN or "hidden" in dict(attrs):
            self.skipping.append(tag)

    def handle_endtag(self, tag: str) -> None:
        if self.skipping and self.skipping[-1] == tag:
            self.skipping.pop()

    def handle_data(self, data: str) -> None:
        if not self.skipping:
            self.parts.append(data)


def _plain(value: str) -> str:
    parser = _Excerpt()
    parser.feed(value)
    parser.close()
    text = re.sub(r"[\u200b-\u200f\u202a-\u202e\u2066-\u2069]", "", " ".join(parser.parts))
    return " ".join(text.split())


def _visible_text(element: Element, depth: int = 0) -> Iterator[str]:
    # Atom XHTML is already a tree. Flattening first would turn a script into ordinary text.
    if depth > 24 or element.tag.rsplit("}", 1)[-1].lower() in _HIDDEN or "hidden" in element.attrib:
        return
    if element.text:
        yield element.text
    for child in element:
        yield from _visible_text(child, depth + 1)
        if child.tail:
            yield child.tail


def _text(entry: Element, *tags: str) -> str:
    for tag in tags:
        element = entry.find(f"{{*}}{tag}")
        if element is not None:
            return _plain(" ".join(_visible_text(element))[:4096])
    return ""


def _published(text: str) -> datetime | None:
    # RSS dates can start with the day of the month when the weekday is omitted.
    for parse in (datetime.fromisoformat, parsedate_to_datetime):
        try:
            value = parse(text)
        except (TypeError, ValueError, OverflowError):
            continue
        return value if value.tzinfo else None
    return None


def _article(source: str, entry: Element, at: datetime) -> Article | None:
    published = _published(_text(entry, "published", "pubDate", "updated", "date"))
    if published is None or not at - FRESH_FOR < published <= at:
        return None
    href = next((node.get("href") or node.text for node in entry.findall("{*}link")
                 if node.get("rel", "alternate") == "alternate"), None)
    if not href:
        return None
    url = same_site(source, href)
    if not url:
        return None
    title = _text(entry, "title")
    text = _excerpt(_text(entry, "summary", "description", "content", "encoded"))
    if not title or not text:
        return None
    return Article(url, title[:140], text, published)


def feed_root(body: bytes) -> Element | None:
    """Recognize a feed even when it has no current entries. Never resolve external entities."""
    if not body or len(body) > MAX_BYTES:
        return None
    try:
        root = fromstring(body, forbid_dtd=True)
    except (DefusedXmlException, ParseError, LookupError, ValueError):
        return None
    if root.tag in {"feed", "{http://www.w3.org/2005/Atom}feed"}:
        return root
    if root.tag in {"rss", "{http://www.w3.org/1999/02/22-rdf-syntax-ns#}RDF"} and root.find("{*}channel") is not None:
        return root
    return None


def parse_feed(source: str, body: bytes, at: datetime) -> list[Article]:
    root = feed_root(body)
    if root is None:
        return []
    entries = root.findall("{*}entry") if root.tag.endswith("feed") else root.findall(".//{*}item")
    result: dict[str, Article] = {}
    for entry in entries[:60]:
        article = _article(source, entry, at)
        if article and (article.url not in result or result[article.url].published < article.published):
            result[article.url] = article
    return sorted(result.values(), key=lambda item: item.published, reverse=True)[:6]


def read_public(source: str) -> bytes:
    """Each origin gets a fresh, cookie-free client; do not let an ambient proxy resolve it."""
    if not source or public_address(source) != source or check_url(source, public_only=True) is not UrlVerdict.SAFE:
        return b""
    deadline = time.monotonic() + 8
    try:
        with create_ssrf_safe_client(public_only=True, trust_env=False, timeout=5, follow_redirects=False) as client:
            with client.stream("GET", source, headers={"Accept-Encoding": "identity"}) as response:
                if response.status_code != 200 or response.headers.get("content-encoding", "identity") != "identity":
                    return b""
                body = bytearray()
                for chunk in response.iter_raw():
                    if len(body) + len(chunk) > MAX_BYTES or time.monotonic() > deadline:
                        return b""
                    body.extend(chunk)
    except (httpx.HTTPError, OSError, ValueError):
        return b""
    return bytes(body)


def read_feed(source: str, at: datetime) -> list[Article]:
    return parse_feed(source, read_public(source), at)
