# oauthbox: hand-off notes

Where the work stands on 2026-12-23, and how to pick it up on another machine.
For an AI assistant, `CLAUDE.md` holds the full project context and decisions; read it first.

## What it is

**oauthbox** is a local simulator of Google sign-in (OAuth 2.0 / OpenID Connect), Gmail, Calendar, Drive and
Contacts (People API). Apps can test every login and API scenario without a real Google account.

- Name chosen by Maroof. Licence: Apache-2.0. Version 0.1.0, beta, not published yet.
- Built on vercel-labs/emulate's Google package (Apache-2.0, used unmodified as a library). Its notices are in
  `NOTICE` and `THIRD_PARTY_NOTICES.md`.

## What is in the zip

| Folder | What | Git history |
|---|---|---|
| `google-auth-lab/` | The product: TypeScript core (`core/`), pip package (`python/`), CI and release workflows, docs | full history |
| `google-auth-lab-testbed/` | Our own tests against real apps: django-allauth, Authlib (Flask, FastAPI), Passport, Auth.js, the Sign in with Google button in Chromium, Google's quickstarts, Inbox Zero. Not for publishing | full history |

Left out because they are rebuilt: `node_modules/`, `.venv/`, build output (`dist/`, `python/src/oauthbox/_server/`),
cloned third-party apps (`google-auth-lab-testbed/vendor/`), and caches.

## Git rules (Maroof's)

- Commits carry the name "Maroof" and no email (repo-local `user.email` is empty). No Co-Authored-By trailers.
  The repos were local only: no remote has ever been added.
- Commit each finished piece separately, with its tests.
- On the new machine you will add your GitHub remote and push. Before the first push, set the email you want for
  new commits: `git config user.email you@example.com`. The existing commits keep the empty email.

## Set up on the new machine

Needs Node.js 20+ (24 recommended), Python 3.9+, and [uv](https://docs.astral.sh/uv/).

```bash
unzip oauthbox-handoff.zip && cd google-auth-lab
./scripts/verify          # installs core deps, typechecks, runs 78 core tests, builds the bundle, runs 19 Python tests
./scripts/build-wheels    # optional: the six platform wheels, the pure wheel and the sdist, in python/dist
```

Testbed (optional):

```bash
cd ../google-auth-lab-testbed
./setup.sh                # clones django-allauth and Google's python-samples at pinned commits, makes .venv
.venv/bin/pytest -q       # 48 tests
cd ../google-auth-lab/core && npm pack && cd ../../google-auth-lab-testbed/node-libs
npm i ../../google-auth-lab/core/oauthbox-0.1.0.tgz && npm install && npm test    # 16 tests (Passport, Auth.js, GIS in Chromium)
# Inbox Zero: see the testbed README; needs Docker (Postgres on 5433, Redis + serverless-redis-http on 8079), inboxzero/build.sh, inboxzero/run.sh
```

## Status

Done:

- **Flows:** every sign-in flow Google offers:
  - authorization code with PKCE, refresh, implicit, device, and service accounts with delegation
  - the Sign in with Google button and One Tap
  - an OAuth 2.1 strict mode, and every older endpoint URL
- **APIs:**
  - Gmail and Calendar: on emulate, plus strict input checks in `core/src/strict.ts`
  - Drive v3: `core/src/drive.ts`
  - People API: `core/src/people.ts`
- **Scenarios:** 42, a consent page, the `/__mock` control API, and a seed file.
- **Packages:** both packages ship `intercept()` for apps that hard-code Google URLs.
  - pip: platform wheels with a standalone server, `google_mock()`, and the `google` pytest fixture
  - npm: `startGoogleMock()`, `useGoogleMock()`, and `routeGoogle()` for Playwright
- **Agent instructions:** `docs/AGENTS.md`, printed by `python -m oauthbox agents` / `npx oauthbox agents`.
- **CI and release:** `.github/workflows/ci.yml` and `release.yml`, written and linted but never run (no remote yet).
- **Real apps:** tested against all the apps in the testbed. Library findings are in the testbed README.

## Next steps, in order

1. **Publish 0.1.0 (beta):**
   - Push `google-auth-lab` to GitHub and let CI run once. That first run is the only test the Windows, macOS arm64
     and Linux aarch64 wheels get; fix any failures.
   - Do the one-time setup in `RELEASING.md`:
     - the repository URL in `python/pyproject.toml` and `core/package.json`
     - trusted publishing on PyPI and npm (npm needs one manual `npm publish` from `core/` first)
     - the two GitHub environments
   - Tag `v0.1.0` and push the tag.
2. **Accuracy (roadmap step 4):** with a throwaway Google Cloud project, capture real responses and replace the
   "best effort" error texts (marked in `core/src/strict.ts`, `drive.ts`, `people.ts`, `mock.ts`, and in the README's
   "How faithful is it?").
3. **Later:** Gmail/Calendar push notifications (`watch`), Drive shared drives and revisions, People contact groups,
   a `--state` file so the simulator's data survives restarts (emulate has a file-persistence adapter for it),
   a Docker image, Flask/FastAPI example apps.
4. **Upstream reports worth filing:** django-allauth does not update the user's email when the Google email changes.
   Inbox Zero's Playwright helper sends an encrypted token, which emulate's lax auth hides.

## Where things are

- `core/src/mock.ts`: the server; wraps emulate, all OAuth flows, scenarios, control API, Calendar extras, GIS endpoints
- `core/src/{drive,people,strict,gsi,keys,intercept,scenarios,seed}.ts`; `core/test/` (vitest)
- `python/src/oauthbox/`: `__init__.py` (google_mock, helpers, patches), `intercept.py`, `pytest_plugin.py`, `scenarios.py`
- `README.md` (user docs), `docs/AGENTS.md` (for AI agents), `RELEASING.md`, `CHANGELOG.md`, `CLAUDE.md` (project context)
- Scenario names live in `core/src/scenarios.ts` and `python/src/oauthbox/scenarios.py`; a test keeps them equal.
