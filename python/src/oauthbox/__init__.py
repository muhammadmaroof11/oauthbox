"""oauthbox: a local Google sign-in, Gmail and Calendar simulator for tests.

    from oauthbox import google_mock, Scenario

    with google_mock(seed="google-mock.yaml") as google:
        google.next_scenario(Scenario.GMAIL_RATE_LIMITED)
        ...
"""
from __future__ import annotations

import base64
import contextlib
import hashlib
import json
import os
import secrets
import shutil
import subprocess
import tempfile
import threading
from pathlib import Path
from typing import Any, Iterator, Optional, Union
from urllib.parse import parse_qs, urlencode, urlparse

import requests

from .scenarios import SCENARIOS, Scenario

__all__ = ["GoogleMock", "google_mock", "Scenario", "SCENARIOS", "DEFAULT_CLIENT"]

SERVER = Path(__file__).parent / "_server" / "server.mjs"
# Platform wheels carry a standalone executable; the sdist and the pure wheel fall back to Node + server.mjs.
BINARY = Path(__file__).parent / "_server" / "bin" / ("oauthbox.exe" if os.name == "nt" else "oauthbox")
DEFAULT_CLIENT = {
    "client_id": "test-client.apps.googleusercontent.com",
    "client_secret": "GOCSPX-test-secret",
    "redirect_uri": "http://localhost:8000/callback",
}


class GoogleMock:
    """A running simulator. Use :func:`google_mock` to start one."""

    def __init__(self, url: str, process: Optional[subprocess.Popen] = None):
        self.url = url.rstrip("/")
        self.process = process
        self.http = requests.Session()

    # ---- control API -------------------------------------------------
    def _control(self, method: str, path: str, body: Optional[dict] = None) -> Any:
        res = self.http.request(method, f"{self.url}/__mock{path}", json=body)
        res.raise_for_status()
        return res.json()

    def next_scenario(self, name: str, once: bool = True, *, client_id: Optional[str] = None,
                      user: Optional[str] = None, delay_ms: Optional[int] = None) -> None:
        """Queue a scenario. ``once=True`` uses it for the next request it applies to; ``once=False`` keeps it."""
        if name not in SCENARIOS:
            raise ValueError(f"Unknown scenario {name!r}")
        body = {"name": name, "once": once, "client_id": client_id, "user": user, "delay_ms": delay_ms}
        self._control("POST", "/scenario", {k: v for k, v in body.items() if v is not None})

    def set_scenario(self, name: str, **kw: Any) -> None:
        """Use ``name`` for every request it applies to, until reset or replaced."""
        self.next_scenario(name, once=False, **kw)

    def clear_scenarios(self) -> None:
        self._control("DELETE", "/scenario")

    def advance_time(self, seconds: float) -> None:
        """Age every token and code by ``seconds`` (e.g. 3600 expires access tokens)."""
        self._control("POST", "/time", {"advance_seconds": seconds})

    def requests(self) -> list:
        return self._control("GET", "/requests")["requests"]

    def reset(self) -> None:
        """Back to the seeded state: tokens, grants, scenarios and the request log are cleared."""
        self._control("POST", "/reset")

    def add_user(self, email: str, **fields: Any) -> dict:
        return self._control("POST", "/users", {"email": email, **fields})["users"][0]

    def users(self) -> list:
        return self._control("GET", "/users")["users"]

    def add_service_account(self, client_email: str, *, domain_wide_delegation: bool = False,
                            project_id: Optional[str] = None) -> dict:
        """Create a service account. Returns its JSON key file, whose token_uri points at the simulator."""
        body = {"client_email": client_email, "domain_wide_delegation": domain_wide_delegation}
        if project_id:
            body["project_id"] = project_id
        return self._control("POST", "/service-accounts", body)

    def service_account_key(self, client_email: str) -> dict:
        return self._control("GET", f"/service-accounts/{client_email}/key")

    def approve_device(self, user_code: str, user: str = "alice", deny: bool = False) -> None:
        """Device flow, the user's side: approve (or deny) the device showing ``user_code``."""
        self._control("POST", "/device", {"user_code": user_code, "user": user, "deny": deny})

    def rotate_keys(self) -> dict:
        return self._control("POST", "/keys/rotate")

    # ---- sign-in without a browser ------------------------------------
    def authorization_url(self, *, client_id: str = DEFAULT_CLIENT["client_id"],
                          redirect_uri: str = DEFAULT_CLIENT["redirect_uri"],
                          scopes: tuple = ("openid", "email", "profile"), **params: str) -> str:
        q = {"client_id": client_id, "redirect_uri": redirect_uri, "response_type": "code", "scope": " ".join(scopes)}
        q.update({k: v for k, v in params.items() if v is not None})
        return f"{self.url}/o/oauth2/v2/auth?{urlencode(q)}"

    def authorize(self, user: str = "alice", scenario: str = "success", **kw: Any) -> dict:
        """Run the consent step as ``user`` and return the redirect's query (code, state, scope, or error)."""
        res = self.http.get(self.authorization_url(login_hint=user, scenario=scenario, **kw), allow_redirects=False)
        if res.status_code != 302:
            return {"error": _page_error(res.text), "status": res.status_code}
        return {k: v[0] for k, v in parse_qs(urlparse(res.headers["location"]).query).items()}

    def exchange_code(self, code: str, *, client_id: str = DEFAULT_CLIENT["client_id"],
                      client_secret: str = DEFAULT_CLIENT["client_secret"],
                      redirect_uri: str = DEFAULT_CLIENT["redirect_uri"],
                      code_verifier: Optional[str] = None) -> dict:
        data = {"grant_type": "authorization_code", "code": code, "client_id": client_id,
                "client_secret": client_secret, "redirect_uri": redirect_uri}
        if code_verifier:
            data["code_verifier"] = code_verifier
        return self.http.post(f"{self.url}/token", data=data).json()

    def sign_in(self, user: str = "alice", scopes: tuple = ("openid", "email", "profile"),
                scenario: str = "success", *, client_id: str = DEFAULT_CLIENT["client_id"],
                client_secret: str = DEFAULT_CLIENT["client_secret"],
                redirect_uri: str = DEFAULT_CLIENT["redirect_uri"], access_type: str = "offline",
                nonce: Optional[str] = None, pkce: bool = True, **params: str) -> dict:
        """Full authorization-code flow (with PKCE) in one call. Returns the token response."""
        verifier = secrets.token_urlsafe(48) if pkce else None
        challenge = (base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
                     if verifier else None)
        back = self.authorize(user, scenario, client_id=client_id, redirect_uri=redirect_uri, scopes=scopes,
                              access_type=access_type, nonce=nonce, code_challenge=challenge,
                              code_challenge_method="S256" if challenge else None, **params)
        if "code" not in back:
            return back
        return self.exchange_code(back["code"], client_id=client_id, client_secret=client_secret,
                                  redirect_uri=redirect_uri, code_verifier=verifier)

    def gsi_credential(self, user: str = "alice", *, client_id: str = DEFAULT_CLIENT["client_id"],
                       nonce: Optional[str] = None, scenario: str = "success") -> str:
        """The ID token ("credential") the Sign in with Google button or One Tap hands to your page or login_uri."""
        body = {"client_id": client_id, "email": user, "scenario": scenario, **({"nonce": nonce} if nonce else {})}
        res = self.http.post(f"{self.url}/gsi/credential", json=body)
        res.raise_for_status()
        return res.json()["credential"]

    # ---- Google client libraries ---------------------------------------
    def credentials(self, tokens: dict, *, client_id: str = DEFAULT_CLIENT["client_id"],
                    client_secret: str = DEFAULT_CLIENT["client_secret"]):
        """``google.oauth2.credentials.Credentials`` that refresh against the simulator."""
        from google.oauth2.credentials import Credentials

        return Credentials(token=tokens.get("access_token"), refresh_token=tokens.get("refresh_token"),
                           id_token=tokens.get("id_token"), token_uri=f"{self.url}/token",
                           client_id=client_id, client_secret=client_secret,
                           scopes=tokens.get("scope", "").split() or None)

    def api_endpoint(self, service: str, version: str) -> str:
        from googleapiclient.discovery_cache import get_static_doc

        # api_endpoint replaces rootUrl + servicePath (e.g. "calendar/v3/"), so keep the service path.
        service_path = json.loads(get_static_doc(service, version) or "{}").get("servicePath", "")
        return f"{self.url}/{service_path}"

    def build(self, service: str, version: str, credentials: Any = None, **kw: Any):
        """``googleapiclient.discovery.build`` pointed at the simulator."""
        from googleapiclient.discovery import build

        return build(service, version, credentials=credentials, static_discovery=True,
                     client_options={"api_endpoint": self.api_endpoint(service, version)}, **kw)

    def intercept(self):
        """Context manager: requests for Google's hosts (googleapis.com, accounts.google.com) made with requests,
        httpx or httplib2 go to the simulator. For code that hard-codes Google's URLs."""
        from .intercept import intercept

        return intercept(self.url)

    @contextlib.contextmanager
    def patch_googleapiclient(self) -> Iterator[None]:
        """Make every ``googleapiclient.discovery.build()`` call without ``client_options`` use the simulator."""
        from googleapiclient import discovery

        real = discovery.build

        def build(service, version, *args, **kw):
            if not kw.get("client_options"):
                kw["client_options"] = {"api_endpoint": self.api_endpoint(service, version)}
                kw.setdefault("static_discovery", True)
            return real(service, version, *args, **kw)

        # Media uploads: googleapiclient swaps in the endpoint's host but keeps https; the simulator is http.
        real_fix = discovery._fix_up_media_path_base_url

        def fix_media_url(media_url, base_url):
            from urllib.parse import urlparse
            fixed, base = urlparse(real_fix(media_url, base_url)), urlparse(base_url)
            return fixed._replace(scheme=base.scheme).geturl() if base.netloc == fixed.netloc else fixed.geturl()

        discovery.build = build
        discovery._fix_up_media_path_base_url = fix_media_url
        try:
            yield
        finally:
            discovery.build = real
            discovery._fix_up_media_path_base_url = real_fix

    @contextlib.contextmanager
    def patch_google_auth(self) -> Iterator[None]:
        """Point google-auth's hard-coded Google URLs at the simulator: the certs ``verify_oauth2_token`` fetches,
        and the token endpoint that ``Credentials.from_authorized_user_info/_file`` always sets."""
        from google.oauth2 import credentials, id_token

        targets = [(id_token, "_GOOGLE_OAUTH2_CERTS_URL", f"{self.url}/oauth2/v1/certs"),
                   (credentials, "_GOOGLE_OAUTH2_TOKEN_ENDPOINT", f"{self.url}/token")]
        old = [(mod, name, getattr(mod, name)) for mod, name, _ in targets]
        for mod, name, value in targets:
            setattr(mod, name, value)
        try:
            yield
        finally:
            for mod, name, value in old:
                setattr(mod, name, value)


@contextlib.contextmanager
def _env(name: str, value: str) -> Iterator[None]:
    old = os.environ.get(name)
    os.environ[name] = value
    try:
        yield
    finally:
        if old is None:
            os.environ.pop(name, None)
        else:
            os.environ[name] = old


def _importable(module: str) -> bool:
    import importlib.util

    try:
        return importlib.util.find_spec(module) is not None
    except ModuleNotFoundError:
        return False


def _page_error(html: str) -> str:
    marker = 'data-error="'
    i = html.find(marker)
    return html[i + len(marker):html.find('"', i + len(marker))] if i >= 0 else "unknown"


def _server_command() -> list:
    if BINARY.exists() and not os.environ.get("OAUTHBOX_NODE"):
        return [str(BINARY)]
    node = os.environ.get("OAUTHBOX_NODE") or shutil.which("node")
    if not node:
        raise RuntimeError("This oauthbox install has no bundled server for your platform: install Node.js 20+ "
                           "(or set OAUTHBOX_NODE), or install a platform wheel.")
    return [node, str(SERVER)]


@contextlib.contextmanager
def google_mock(seed: Union[str, os.PathLike, dict, None] = None, *, port: int = 0,
                host: str = "127.0.0.1", patch_google_auth: bool = True,
                patch_googleapiclient: bool = True, intercept: bool = False,
                startup_timeout: float = 20.0) -> Iterator[GoogleMock]:
    """Start the simulator for the duration of the ``with`` block.

    ``seed`` is a path to google-mock.yaml / .json, or the config as a dict.
    While it runs, Google's client libraries in this process talk to the simulator (turn off with the patch_* flags).
    ``intercept=True`` also reroutes every requests/httpx/httplib2 call to a Google host.
    """
    tmp = None
    if isinstance(seed, dict):
        tmp = tempfile.NamedTemporaryFile("w", suffix=".json", delete=False)
        json.dump(seed, tmp)
        tmp.close()
        seed = tmp.name
    cmd = _server_command() + ["--port", str(port), "--host", host]
    if seed:
        cmd += ["--seed", str(seed)]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    try:
        url = _wait_for_url(proc, startup_timeout)
        mock = GoogleMock(url, proc)
        with contextlib.ExitStack() as patches:
            if patch_google_auth and _importable("google.oauth2.id_token"):
                patches.enter_context(mock.patch_google_auth())
            if patch_googleapiclient and _importable("googleapiclient.discovery"):
                patches.enter_context(mock.patch_googleapiclient())
            # shortcut: the simulator is plain HTTP, and oauthlib (google-auth-oauthlib, requests-oauthlib) refuses
            # HTTP token URLs unless this is set; serve HTTPS instead if a client ignores the variable.
            patches.enter_context(_env("OAUTHLIB_INSECURE_TRANSPORT", "1"))
            if intercept:
                patches.enter_context(mock.intercept())
            yield mock
    finally:
        proc.terminate()
        try:
            proc.wait(5)
        except subprocess.TimeoutExpired:
            proc.kill()
        if tmp:
            os.unlink(tmp.name)


def _wait_for_url(proc: subprocess.Popen, timeout: float) -> str:
    result: dict = {}

    def read() -> None:
        for line in proc.stdout:  # type: ignore[union-attr]
            if line.startswith("{"):
                result.update(json.loads(line))
                return

    t = threading.Thread(target=read, daemon=True)
    t.start()
    t.join(timeout)
    if "url" not in result:
        proc.kill()
        err = proc.stderr.read() if proc.stderr else ""  # type: ignore[union-attr]
        raise RuntimeError(f"oauthbox did not start: {err.strip() or 'timed out'}")
    # Drain stderr so the server never blocks on a full pipe.
    threading.Thread(target=lambda: proc.stderr and proc.stderr.read(), daemon=True).start()
    return result["url"]
