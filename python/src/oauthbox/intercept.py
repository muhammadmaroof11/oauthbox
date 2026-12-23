"""Send this process's HTTP requests for Google's hosts to the simulator.

For code that hard-codes Google's URLs (or checks that the discovery document's issuer matches the URL it came
from, as Authlib does). oauthbox serves Google's paths, so only the scheme, host and port change.
Covers requests, httpx (sync and async) and httplib2, which between them carry google-auth,
google-api-python-client, Authlib and most Python HTTP code.
"""
from __future__ import annotations

import contextlib
import re
from typing import Iterator
from urllib.parse import urlsplit, urlunsplit

GOOGLE_HOST = re.compile(r"(^|\.)googleapis\.com$|^accounts\.google\.com$")


def _reroute(url: str, base: str) -> str:
    parts = urlsplit(url)
    if not GOOGLE_HOST.search(parts.hostname or ""):
        return url
    target = urlsplit(base)
    return urlunsplit((target.scheme, target.netloc, parts.path, parts.query, parts.fragment))


@contextlib.contextmanager
def intercept(base: str) -> Iterator[None]:
    undo = []

    def patch(owner, name, wrap):
        real = getattr(owner, name)
        setattr(owner, name, wrap(real))
        undo.append(lambda: setattr(owner, name, real))

    try:
        import requests.adapters

        def send(real):
            def wrapper(self, request, *args, **kwargs):
                request.url = _reroute(request.url, base)
                return real(self, request, *args, **kwargs)
            return wrapper
        patch(requests.adapters.HTTPAdapter, "send", send)
    except ImportError:
        pass

    try:
        import httpx

        def fix(request):
            new = _reroute(str(request.url), base)
            if new != str(request.url):
                request.url = httpx.URL(new)
                request.headers["host"] = request.url.netloc.decode()

        def handle(real):
            def wrapper(self, request):
                fix(request)
                return real(self, request)
            return wrapper

        def handle_async(real):
            async def wrapper(self, request):
                fix(request)
                return await real(self, request)
            return wrapper
        patch(httpx.HTTPTransport, "handle_request", handle)
        patch(httpx.AsyncHTTPTransport, "handle_async_request", handle_async)
    except ImportError:
        pass

    try:
        import httplib2

        def http_request(real):
            def wrapper(self, uri, *args, **kwargs):
                return real(self, _reroute(uri, base), *args, **kwargs)
            return wrapper
        patch(httplib2.Http, "request", http_request)
    except ImportError:
        pass

    try:
        yield
    finally:
        for u in reversed(undo):
            u()
