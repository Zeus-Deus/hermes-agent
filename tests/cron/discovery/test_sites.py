"""Adding a public site is an explicit, read-only check, not a browsing session."""

import httpx
import pytest
from starlette.testclient import TestClient

from cron.discovery import store
from hermes_cli.config import load_config, save_config
from hermes_cli.web_server import _SESSION_HEADER_NAME, _SESSION_TOKEN, app


SITE = "https://museum.example/"
FEED = SITE + "events.xml"
PAGE = b'<html><head><link rel="alternate" type="application/atom+xml" href="/events.xml"></head></html>'
EMPTY = b'<feed xmlns="http://www.w3.org/2005/Atom"><title>Events</title></feed>'


@pytest.fixture
def probe(monkeypatch, public_dns):
    save_config({"cron": {"proactive": True}, "display": {"language": "en"}})
    pages = {SITE: PAGE, FEED: EMPTY}
    requested = []

    def reply(transport, request):
        requested.append(str(request.url))
        assert request.method == "GET" and "authorization" not in request.headers and "cookie" not in request.headers
        body = pages[str(request.url)]
        if callable(body):
            body = body()
        return httpx.Response(200, request=request, stream=httpx.ByteStream(body))

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", reply)
    client = TestClient(app)
    client.headers[_SESSION_HEADER_NAME] = _SESSION_TOKEN

    def inspect(url):
        result = client.post("/api/cron/discovery/feed?profile=default", json={"url": url})
        assert result.status_code == 200
        return result.json()["feed"]

    return inspect, pages, requested


def test_site_offers_a_confirmed_public_feed_without_changing_grants_or_charging_for_review(probe):
    inspect, pages, requested = probe
    assert inspect(SITE) == FEED and requested == [SITE, FEED]
    requested.clear()
    pages[FEED] = b'<rss version="2.0"><channel><title>Call for exhibits</title></channel></rss>'
    assert inspect(FEED) == FEED and requested == [FEED]
    assert not store.path().exists() and not load_config()["cron"]["discovery_feeds"]


def test_no_cross_site_redirect_body_link_guessing_or_private_grant(probe):
    inspect, pages, requested = probe
    for href in ("//other.example/events.xml", "/secret?code=private", "https://localhost/feed", "http://museum.example/"):
        pages[SITE] = PAGE.replace(b"/events.xml", href.encode())
        assert inspect(SITE) is None
    pages[SITE] = PAGE.replace(b"<head>", b"<body>")
    assert inspect(SITE) is None
    pages[SITE] = b"<article>Not a feed</article>"
    assert inspect(SITE) is None
    assert requested == [SITE] * 6
    requested.clear()
    assert inspect(SITE + "?private=1") is None and not requested
    pages[SITE] = PAGE
    pages[FEED] = PAGE
    assert inspect(SITE) is None and requested == [SITE, FEED]


def test_cancelled_permission_or_changed_policy_stops_before_the_second_request(probe):
    inspect, pages, requested = probe

    def revoke():
        cfg = load_config()
        cfg["cron"]["proactive"] = False
        save_config(cfg)
        return PAGE

    pages[SITE] = revoke
    assert inspect(SITE) is None and requested == [SITE]
    assert inspect(FEED) is None and requested == [SITE]
    save_config({"security": {"website_blocklist": {"enabled": True, "domains": ["museum.example"]}}})
    assert inspect(SITE) is None and requested == [SITE]
