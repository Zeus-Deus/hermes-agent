"""A Desktop request whose client stopped waiting is not a dashboard failure.

Desktop gives its opening reads a few seconds. On a starved host the backend reaches some of them only
after the app hung up; reading the body then raises ``ClientDisconnect`` inside the native grant check.
That used to count as an unhandled error, so ``/api/status`` called the dashboard degraded for minutes.
"""
from __future__ import annotations

import asyncio

import pytest

from hermes_cli import web_server
from tests.hermes_cli.native_gateway_client import native_desktop_client


@pytest.mark.parametrize("method, path", [("GET", "/api/health"), ("PATCH", "/api/sessions/some-chat")])
def test_a_client_that_hung_up_counts_as_no_error_and_reaches_no_route(monkeypatch, _isolate_hermes_home, method, path):
    monkeypatch.setattr(web_server, "DASHBOARD_HEALTH", web_server.DashboardHealth())
    app = native_desktop_client(monkeypatch).app
    monkeypatch.setattr(web_server.app.state, "bound_host", None, raising=False)
    sent: list[dict] = []
    scope = {"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": method, "path": path,
             "raw_path": path.encode(), "query_string": b"", "root_path": "", "scheme": "http",
             "headers": [(b"host", b"127.0.0.1"), (b"content-type", b"application/json")],
             "client": ("127.0.0.1", 50000), "server": ("127.0.0.1", 80), "state": {}}

    async def hung_up():
        return {"type": "http.disconnect"}

    async def send(message):
        sent.append(message)

    asyncio.run(app(scope, hung_up, send))
    assert [m["status"] for m in sent if m["type"] == "http.response.start"] == [499]
    assert web_server.DASHBOARD_HEALTH.snapshot()["status"] == "ok"
