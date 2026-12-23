"""pytest fixture ``google``: one simulator per session, reset before each test.

Seed file: ``oauthbox_seed = google-mock.yaml`` in pytest.ini, or ``--oauthbox-seed``. Fixed port: ``oauthbox_port``.
"""
from __future__ import annotations

import pytest

from . import google_mock


def pytest_addoption(parser):
    parser.addoption("--oauthbox-seed", default=None, help="google-mock.yaml for the oauthbox `google` fixture")
    parser.addini("oauthbox_seed", "google-mock.yaml for the oauthbox `google` fixture", default=None)
    parser.addini("oauthbox_port", "fixed port for the `google` fixture (default: a free one)", default="0")
    parser.addini("oauthbox_intercept", "reroute requests for Google hosts to the simulator (true/false)", default="false")


@pytest.fixture(scope="session")
def _oauthbox_server(request):
    seed = request.config.getoption("--oauthbox-seed") or request.config.getini("oauthbox_seed") or None
    intercept = request.config.getini("oauthbox_intercept").lower() in ("1", "true", "yes")
    with google_mock(seed=seed, port=int(request.config.getini("oauthbox_port")), intercept=intercept) as mock:
        yield mock


@pytest.fixture
def google(_oauthbox_server):
    _oauthbox_server.reset()
    yield _oauthbox_server
