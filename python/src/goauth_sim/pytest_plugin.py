"""pytest fixture ``google``: one simulator per session, reset before each test.

Seed file: ``goauth_seed = google-mock.yaml`` in pytest.ini, or ``--goauth-seed``. Fixed port: ``goauth_port``.
"""
from __future__ import annotations

import pytest

from . import google_mock


def pytest_addoption(parser):
    parser.addoption("--goauth-seed", default=None, help="google-mock.yaml for the goauth-sim `google` fixture")
    parser.addini("goauth_seed", "google-mock.yaml for the goauth-sim `google` fixture", default=None)
    parser.addini("goauth_port", "fixed port for the `google` fixture (default: a free one)", default="0")


@pytest.fixture(scope="session")
def _goauth_server(request):
    seed = request.config.getoption("--goauth-seed") or request.config.getini("goauth_seed") or None
    with google_mock(seed=seed, port=int(request.config.getini("goauth_port"))) as mock:
        yield mock


@pytest.fixture
def google(_goauth_server):
    _goauth_server.reset()
    yield _goauth_server
