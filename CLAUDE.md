# google-auth-lab: project context

A local simulator of Google sign-in (OAuth 2.0 / OpenID Connect), the Gmail API and the Calendar API. It answers with Google's real response shapes, so developers can test every login and API scenario without a real Google account. It ships first as a **pip package**, then as an npm package and a Docker image.

Design doc (full detail, tables, architecture diagram): https://claude.ai/artifact/3oMLZnXyEKW3qryhYTFKiU

## Decisions so far (owner: Maroof, 2026-12-21)

- **Build on vercel-labs/emulate.** We take its Google package as our base and add our improvements and fixes on top.
  - Repo: https://github.com/vercel-labs/emulate. npm: `@emulators/google` and `@emulators/core`, version 0.15.0 (published 2026-11-26).
  - Licence: Apache-2.0. So we must:
    - keep its LICENSE file and copyright notices
    - ship its `THIRD_PARTY_NOTICES.md`
    - add a notice in every file we change saying that it was modified
    - not use Vercel's name or logo in our package name or branding
  - Preferred approach: depend on `@emulators/google` as a library and extend it. Fork (keeping the notices) only if the extension points aren't enough. Check this first; see the first steps below.
- **Language:** TypeScript for the core. emulate is TypeScript on `jose` too.
- **Packaging priority:** pip first, then npm, then Docker.
- **v1 priorities:** Gmail, Calendar and account linking, on top of the core sign-in flows.
- **Not in v1:**
  - One Tap / Sign in with Google button flow (the "Continue as Alice" pop-up that sends an ID token straight to the backend). Listed as a later option.
  - Gmail/Calendar push notifications (`watch`). (Drive and Contacts were added on 2026-12-23.)

## Architecture

- **Core server (TypeScript):** one process on one port.
  - Google-shaped endpoints.
  - Scenario engine: picks the response for each request.
  - State and a controllable clock: single-use codes, token expiry, revocation that really invalidates tokens.
  - RS256 signing keys with rotation on demand.
- **Standalone binary:** the core compiled to one executable per platform (Bun `--compile` is the first choice), so Python users don't need Node.
- **pip package:**
  - Platform wheels that bundle the binary.
  - A Python client and a pytest fixture: `with google_mock(seed="google-mock.yaml") as google:`.
  - A helper `google.build("gmail", "v1")` that points `google-api-python-client` at the simulator through `client_options={"api_endpoint": ...}`.
- **npm package:** `startGoogleMock()` runs the core in-process. A CLI through `npx`.
- **Docker image:** for every other language.
- **Fixtures:** response JSON fixtures per endpoint and scenario, shared by all packages.
- **Conformance CI:** run the official Google client libraries against the simulator, in Node and in Python.

## Endpoints to mimic (same paths as Google, one port)

- **Discovery:** `GET /.well-known/openid-configuration`. Same keys as Google's live document; URLs rewritten to the simulator.
- **JWKS:** `GET /oauth2/v3/certs`.
- **Authorize:** `GET /o/oauth2/v2/auth`.
  - Shows a consent page, then redirects with `code`, `scope`, `state` and `iss`, or with `error=`.
- **Token:** `POST /token`.
  - Success: `access_token` (`ya29.`), `expires_in` 3599, `refresh_token` (`1//`), `scope`, `token_type` `Bearer`, `id_token`.
  - Errors: 400 `invalid_grant`, 401 `invalid_client`.
- **Userinfo:** `GET /v1/userinfo`.
- **Tokeninfo:** `GET /tokeninfo`. For an ID token, every claim value comes back as a string.
- **Revoke:** `POST /revoke`.
- **Gmail:** `/gmail/v1/users/me/...`, covering profile, messages, send, modify, labels, threads and history.
- **Calendar:** `/calendar/v3/...`, covering calendarList, events (with `syncToken`), insert, patch, delete and freeBusy.
- **API errors:** Google's shape, `{"error":{"code","message","errors":[{"reason","domain"}],"status"}}`.
- **ID token claims:** `iss` (`https://accounts.google.com`), `azp`, `aud`, `sub` (21-digit string), `at_hash`, `email`, `email_verified`, `hd` (Workspace users only), `name`, `picture`, `given_name`, `family_name`, `iat`, `exp` (`iat` + 3600), and `nonce` when one was sent.
- **Issuer:** keep `iss = https://accounts.google.com` by default, and have the SDK helpers point the Google libraries' certs URL at the simulator. Offer a strict mode that uses the simulator's own URL as `iss`, for generic OIDC clients.

**Verified vs unverified shapes.** Only the discovery document, the ID token claim list and the authorization error codes were checked against Google's pages. Everything else was written from memory. Capture real responses from a throwaway Google Cloud test project before freezing the fixtures.

## Scenarios (stable names, exported as constants by both SDKs)

- **Sign-in:**
  - `success`, `success_workspace_user`, `unverified_email`
  - `consent_denied`, `partial_scopes`
  - `admin_policy_enforced`, `org_internal`, `redirect_uri_mismatch`, `invalid_client`, `deleted_client`
  - `code_reused`, `code_expired`, `pkce_mismatch`, `no_refresh_token`
  - `access_token_expired`, `refresh_token_revoked`
  - `id_token_bad_signature`, `id_token_expired`, `id_token_wrong_aud`, `id_token_nonce_mismatch`
  - `key_rotation`, `rate_limited`, `server_error`, `slow`
- **Account linking:**
  - `link_matching_email`, `link_different_email`, `google_email_changed` (same `sub`, new email)
  - `incremental_consent` (`include_granted_scopes=true`), `scope_unticked`
  - `revoked_in_google_settings`, `refresh_token_limit`
- **Gmail:** `gmail_insufficient_scope`, `gmail_rate_limited` (429 `rateLimitExceeded`), `gmail_message_not_found`.
- **Calendar:** `calendar_sync_token_expired` (410 Gone), `calendar_event_conflict` (409), `calendar_rate_limited`.

## How developers pick a scenario and a fake user

When several of these are set, the most specific wins: a per-request override, then a per-client setting, then the seed file, then the default (`success` with user `alice`).

1. **Seed file** `google-mock.yaml`:
   - Users: `sub`, `email`, `name`, `picture`, `hd`, `email_verified`, a default scenario, and mailbox and calendar data.
   - Clients: `client_id`, `client_secret`, `redirect_uris`.
   - Five built-in users: personal Gmail, Workspace admin, Workspace member, unverified email, under-13.
2. **Consent page:** lists the seeded users, has a scenario dropdown and Allow and Deny buttons. Works for Playwright and Cypress tests.
3. **No browser:** pass `login_hint=` plus `scenario=` on the authorize URL, or set `auto_approve: true`.
4. **Control API under `/__mock`:**
   - `POST /__mock/scenario` (optionally `once`)
   - `GET /__mock/requests`
   - `POST /__mock/reset`
   - `POST /__mock/users`
   - a time-advance call
   - SDK wrappers: `nextScenario()` / `next_scenario()` and `advanceTime()`.

## Other prior art (for reference)

- chrisw-dev/golang-mock-oauth2-server: Go. One global error scenario for the whole server.
- axa-group/oauth2-mock-server: npm, generic OIDC, per-test event hooks.
- oidc-provider-mock: pip, generic OIDC, has a login form.
- navikt/mock-oauth2-server: JVM.
- passport-mock-googleoauth2: replaces the Passport strategy, so the real HTTP flow is never tested.

## Open questions

- Which Python frameworks to target first for the fixture and examples. Assumed Django (allauth), Flask and FastAPI, with Django first.
- Licence for our code. Apache-2.0 is the natural fit, since our base is Apache-2.0.
- Whether a hosted public instance is wanted later.

## Repository rules

- Git stays local on this machine: no remote, no push, no pull request. Commits carry the name "Maroof" and no email (repo-local `user.email` is empty). No Co-Authored-By or other email trailers. Maroof publishes from another machine.
- Run `./scripts/verify` before every commit: typecheck, core tests, bundle, Python conformance tests.

## Status (2026-12-21)

- **Extend, not fork: decided.** `core/src/mock.ts` wraps `@emulators/google` 0.15.0 unmodified. emulate's HTTP layer runs every matching middleware before the single matching route, and a middleware cannot read the downstream response. So our middleware either answers a request itself, or forwards an internal copy (header `x-oauthbox-internal`) straight to emulate and reshapes the answer.
- Done: every endpoint and every scenario listed above, the consent page, headless sign-in, the `/__mock` API, the 5 built-in users, the seed file, calendar sync tokens, and the pip package (`google_mock()`, `google` pytest fixture, `build()`, `credentials()`, `patch_google_auth()`). Tests: 23 in `core/test`, 10 conformance tests in `python/tests` with `google-auth` and `google-api-python-client`.
- **Name: `oauthbox`** (chosen by Maroof, 2026-12-21) for PyPI, npm, the import and the CLI. No "google" in names, for trademark reasons. Licence for our code: Apache-2.0 (recommended; Maroof has not objected). When no clients are seeded, any client_id is accepted.
- **Standalone binary: done (2026-12-22).** `core/build-bundle.mjs` writes the JS bundle to `python/src/oauthbox/_server/` (git ignores it); with `--binary <bun target>` it also compiles `_server/bin/oauthbox[.exe]` with Bun (a dev dependency in core). `scripts/build-wheels` makes six platform wheels (macOS x64/arm64, manylinux x64/aarch64, musllinux x64, win_amd64; 66 to 78 MB each, under PyPI's 100 MB limit), plus the pure wheel and sdist, which use Node. Python prefers the binary; `OAUTHBOX_NODE` forces Node. Tested without Node: macOS x64, manylinux x64 (python:3.12-slim) and musllinux x64 (python:3.12-alpine, needs `apk add libstdc++ libgcc`) wheels, all tests pass. Not yet run: Windows, macOS arm64, Linux aarch64. emulate's font reads are replaced at bundle time, so no font files ship.
- **Responses checked against Google's docs (2026-12-22):** see "How faithful is it?" in README.md for what is verified and what is best effort.

- **npm package and CI: done (2026-12-22).** `oauthbox` on npm is `core/`: `startGoogleMock()` returns control methods, `signIn()`, and `endpoints` / `rootUrl` for google-auth-library and googleapis; `oauthbox/testing` has `useGoogleMock()` for Vitest and Jest. `core/test/conformance.test.ts` runs google-auth-library and googleapis against it. `.github/workflows/ci.yml` tests every platform wheel on its own OS; `release.yml` publishes to PyPI and npm with trusted publishing on a `v*` tag (setup in RELEASING.md). Neither workflow has run yet: the repo has no remote. actionlint passes.

- **Tested against Inbox Zero (2026-12-23).** A Next.js app built against emulate; its own Playwright suite runs with oauthbox through `EMULATE_COMMAND` (see `../google-auth-lab-testbed/README.md`). 33 of 35 tests pass, against 34 with its own emulator. The one oauthbox-only failure is an Inbox Zero test-helper bug that emulate's lax auth hides. Added for it: emulate seed and CLI compatibility, `--issuer`, `--emulate-compat`, `--log`, Gmail batch, multipart upload URLs, v1 tokeninfo.

- **Flows and versions (2026-12-23):** implicit flow, device flow, service accounts (JWT bearer, delegation, target_audience ID tokens), OAuth 2.1 mode, every published token/userinfo/tokeninfo path with its own shape, and `intercept()` for Node libraries that hard-code Google hosts. Table in README "Flows and versions". Each piece is its own commit.
- **Login libraries (2026-12-23):** Authlib (Flask, FastAPI), Passport and Auth.js run against oauthbox in the testbed, with Google's real URLs, through `intercept()` (Python: requests/httpx/httplib2; Node: node:https and fetch). Table in the testbed README. Fixed for them: the access_token query parameter.
- **Sign in with Google button / One Tap (2026-12-23):** `core/src/gsi.ts` serves a stand-in GIS client at `/gsi/client`; `/gsi/credential`, `/gsi/token`, `/gsi/code`. `routeGoogle(page)` for Playwright, `gsi_credential()` in Python. Tested in Chromium (testbed `node-libs/gis.test.mjs`) and with allauth's One Tap view.
- **Drive v3 (2026-12-23):** `core/src/drive.ts` replaces emulate's Drive routes on the same store: search syntax, fields, uploads (media/multipart/resumable), copy, delete, trash, about, changes, permissions, 3 Drive scenarios (40 scenarios in all).
- **Contacts / People API v1 (2026-12-23):** `core/src/people.ts`, own store (emulate has none). 42 scenarios in all.
- **Roadmap Maroof approved (2026-12-23):** 1) flows and versions (done), 2) more login libraries (done): Auth.js, Passport, Authlib with FastAPI and Flask (no Spring, no Laravel), 3) Google services: the Sign in with Google button / One Tap (done), then Drive (done), then Contacts (done), 4) accuracy against real Google once Maroof provides a throwaway Cloud project. Usefulness first, launch later. Commit each piece separately with its tests.

## Next steps

0. Step 4 of the roadmap waits on Maroof: a throwaway Google Cloud project to capture real responses.
1. On Maroof's other machine: push to GitHub, watch the first CI run (Windows, macOS arm64 and Linux aarch64 wheels have never run), do the one-time setup in RELEASING.md, tag v0.1.0.
2. Capture real responses from a throwaway Google Cloud test project for the best-effort items in README.md.
3. Docker image; Flask and FastAPI examples. Later: Drive, People API, One Tap; report allauth's email-change behaviour upstream.
