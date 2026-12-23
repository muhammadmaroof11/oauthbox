# oauthbox

Test "Sign in with Google", Gmail and Google Calendar code without a real Google account.

oauthbox is a local server that speaks Google's OAuth 2.0 / OpenID Connect, Gmail API and Calendar API,
with Google's paths and response shapes. You switch it into any of 42 scenarios (consent denied,
expired ID token, revoked refresh token, rate limit, sync token gone...) and see what your app does.

Not affiliated with or endorsed by Google. Built on [emulate](https://github.com/vercel-labs/emulate)'s
Google package (Apache-2.0), used unmodified as a library; see `NOTICE` and `THIRD_PARTY_NOTICES.md`.

**AI agents writing tests:** run `python -m oauthbox agents` or `npx oauthbox agents` for the full instructions
(every command, helper, scenario and seed key), or read [docs/AGENTS.md](docs/AGENTS.md). Both packages ship it.

- [Install](#install) · [Quickstart](#quickstart-python) · [pytest](#pytest) · [Django allauth](#django-allauth) · [Node and TypeScript](#node-and-typescript)
- [Flows and versions](#flows-and-versions) · [Scenarios](#scenarios) · [Seed file](#seed-file) · [Control API](#control-api) · [Endpoints](#endpoints)
- [How faithful is it?](#how-faithful-is-it) · [Development](#development)

## Install

```bash
pip install oauthbox            # Python 3.9+
```

The wheels for macOS, Linux (glibc and musl) and Windows on x86-64, and macOS and Linux on ARM, carry a
standalone server, so nothing else is needed (on Alpine, first run `apk add libstdc++ libgcc`). On any other platform pip installs the pure wheel, which
runs the same server with Node.js 20+.

You can also run the server on its own and point any language at it:

```bash
python -m oauthbox --port 4000 --seed google-mock.yaml
```

## Quickstart (Python)

```python
from oauthbox import google_mock, Scenario

with google_mock(seed="google-mock.yaml") as google:
    # Headless sign-in (authorization code + PKCE): no browser, no Google account.
    tokens = google.sign_in(user="alice", scopes=("openid", "email", "profile",
                                                  "https://www.googleapis.com/auth/gmail.readonly"))
    tokens["access_token"]   # "ya29...."
    tokens["id_token"]       # RS256 JWT, iss=https://accounts.google.com

    # Google's own client libraries, pointed at the simulator.
    gmail = google.build("gmail", "v1", credentials=google.credentials(tokens))
    gmail.users().getProfile(userId="me").execute()

    google.next_scenario(Scenario.GMAIL_RATE_LIMITED)   # the next Gmail call gets 429 rateLimitExceeded
    google.advance_time(3600)                           # every access token is now expired
```

While the `with` block runs, code in the same process that uses Google's libraries talks to the simulator
without changes:

- `googleapiclient.discovery.build()` calls without `client_options` go to the simulator.
- `google.oauth2.id_token.verify_oauth2_token()` fetches the simulator's keys.
- `Credentials.from_authorized_user_file()` refreshes against the simulator. google-auth otherwise forces Google's real token URL here.
- oauthlib accepts the simulator's plain-HTTP token URL (`OAUTHLIB_INSECURE_TRANSPORT=1`).

Turn these off with `google_mock(patch_google_auth=False, patch_googleapiclient=False)`.

For code that hard-codes Google's URLs, `with google.intercept():` (or `google_mock(intercept=True)`, or
`oauthbox_intercept = true` in pytest.ini) reroutes every requests, httpx and httplib2 call to `*.googleapis.com`
or `accounts.google.com` to the simulator. This also suits clients that check that the discovery document's
issuer matches the URL it came from, as Authlib does: keep Google's real discovery URL and intercept.

| Method | What it does |
|---|---|
| `sign_in(user, scopes, scenario, ...)` | Full code flow; returns the token response (or `{"error": ...}`) |
| `authorize(user, scenario, ...)` | Consent step only; returns the redirect's query (`code`, `state`, `scope`, or `error`) |
| `exchange_code(code, ...)` | Token endpoint |
| `authorization_url(...)` | URL of the consent page, for browser tests |
| `credentials(tokens)` | `google.oauth2.credentials.Credentials` that refresh against the simulator |
| `build(service, version, credentials)` | `googleapiclient` client for the simulator |
| `next_scenario(name, once=True, client_id=, user=, delay_ms=)` / `set_scenario(name)` / `clear_scenarios()` | Pick scenarios |
| `advance_time(seconds)` | Age every token and code |
| `add_user(email, **fields)`, `users()` | Manage fake users |
| `rotate_keys()`, `requests()`, `reset()` | New signing key; request log; back to the seeded state |

## pytest

Installing oauthbox adds a `google` fixture: one simulator per test session, reset before each test.

```ini
# pytest.ini
[pytest]
# both optional; a fixed port helps apps that read the URL from settings
oauthbox_seed = google-mock.yaml
oauthbox_port = 4999
```

```python
from oauthbox import Scenario

def test_login_rejects_an_expired_id_token(google, client):
    google.next_scenario(Scenario.ID_TOKEN_EXPIRED)
    ...  # run your login; assert the user is not signed in

def test_gmail_sync_survives_a_rate_limit(google):
    creds = google.credentials(google.sign_in(scopes=("openid", "https://www.googleapis.com/auth/gmail.readonly")))
    google.next_scenario(Scenario.GMAIL_RATE_LIMITED)
    ...  # call your sync code with creds; assert it retries or reports the error
```

## Django allauth

Point allauth's Google provider at the simulator in your test settings. Nothing else changes:

```python
SIM = "http://127.0.0.1:4999"          # oauthbox_port in pytest.ini
SOCIALACCOUNT_PROVIDERS = {
    "google": {
        "APPS": [{"client_id": "my-app.apps.googleusercontent.com", "secret": "GOCSPX-test"}],
        "SCOPE": ["openid", "email", "profile", "https://www.googleapis.com/auth/gmail.readonly"],
        "AUTH_PARAMS": {"access_type": "offline"},
        "OAUTH_PKCE_ENABLED": True,
        "AUTHORIZE_URL": f"{SIM}/o/oauth2/v2/auth",
        "ACCESS_TOKEN_URL": f"{SIM}/token",
        "IDENTITY_URL": f"{SIM}/oauth2/v2/userinfo",
        "CERTS_URL": f"{SIM}/oauth2/v1/certs",
    }
}
```

Then drive the login in a test. The browser step goes to the simulator, the callback goes back to Django:

```python
from urllib.parse import parse_qsl, urlencode, urlparse
import requests

def google_login(client, user="alice", scenario="success"):
    start = client.get("/accounts/google/login/")                      # with SOCIALACCOUNT_LOGIN_ON_GET = True
    at_google = requests.get(start["Location"] + "&" + urlencode({"login_hint": user, "scenario": scenario}),
                             allow_redirects=False)
    if at_google.status_code != 302:
        return at_google                                               # Google's own error page
    back = urlparse(at_google.headers["Location"])
    return client.get(back.path, dict(parse_qsl(back.query)))

def test_matching_email_links_to_the_existing_account(client, google, django_user_model): ...
```

A complete Django site with 22 allauth scenario tests, plus Google's own Gmail and Calendar quickstarts run
unmodified, lives in the companion testbed repository (`google-auth-lab-testbed`).

## Node and TypeScript

```bash
npm install --save-dev oauthbox      # Node 20+
npx oauthbox --port 4000             # or run the server on its own
```

In Vitest or Jest, `useGoogleMock()` starts one simulator per test file and resets it before each test:

```ts
import { beforeAll, afterAll, beforeEach, it, expect } from "vitest";
import { OAuth2Client } from "google-auth-library";
import { google as googleapis } from "googleapis";
import { useGoogleMock } from "oauthbox/testing";
import { DEFAULT_CLIENT, Scenario } from "oauthbox";

// Jest, or Vitest with globals: true, can leave out the second argument.
const google = useGoogleMock({ seed: "google-mock.yaml" }, { beforeAll, afterAll, beforeEach });

it("handles a Gmail rate limit", async () => {
  const tokens = await google.signIn({ user: "alice", scopes: ["openid", "email", "https://www.googleapis.com/auth/gmail.readonly"] });
  const auth = new OAuth2Client({ ...DEFAULT_CLIENT, endpoints: google.endpoints });   // token, certs, revoke URLs
  auth.setCredentials(tokens);
  const gmail = googleapis.gmail({ version: "v1", auth, rootUrl: google.rootUrl });

  await google.nextScenario(Scenario.GMAIL_RATE_LIMITED);
  await expect(gmail.users.messages.list({ userId: "me" }, { retry: false })).rejects.toMatchObject({ status: 429 });
});
```

Outside a test runner, `const google = await startGoogleMock({ port: 0, seed })` gives the same object; call
`google.stop()` when done. It has `url`, `endpoints`, `rootUrl`, `signIn()`, `nextScenario()`,
`setScenario()`, `clearScenarios()`, `advanceTime()`, `reset()`, `requests()`, `addUser()`,
`approveDevice()`, `addServiceAccount()`, `serviceAccountKey()`, `intercept()` and `routeGoogle()`.

By default nothing is patched in Node. Pass `endpoints` to `OAuth2Client` and `rootUrl` to each `googleapis`
service, or set it once with `googleapis.options({ rootUrl: google.rootUrl })`.

Some code can't be pointed anywhere. google-auth-library's service-account client always posts to Google's
real token URL, and some apps hard-code `googleapis.com`. For that code, `google.intercept()` (or
`useGoogleMock({ intercept: true })`) reroutes this process's requests for `*.googleapis.com` and
`accounts.google.com` to the simulator, in both `node:https` and `fetch`. Call the function it returns to undo it.
google-auth-library stops refreshing on a 401 once it knows the token's `expiry_date`, unless you set
`forceRefreshOnFailure: true`. So after `advanceTime()` your app sees the 401, as it would with Google.

## Flows and versions

| Flow | How apps use it | oauthbox |
|---|---|---|
| Authorization code (web server, installed and mobile apps), with or without PKCE | most sign-ins | Yes. Loopback redirect URIs match on any port |
| Implicit: `response_type=token`, `id_token`, `token id_token` | older browser apps | Yes. Answers in the URL fragment; `id_token` needs a `nonce` |
| Refresh token, incremental consent, `prompt=none`, revoke | long-lived access | Yes |
| Device (`/device/code`, then polling with `urn:ietf:params:oauth:grant-type:device_code`) | TVs, CLIs | Yes. Only the scopes Google allows for devices; approve on `/device` or with `approve_device()` |
| Service account JWT (`urn:ietf:params:oauth:grant-type:jwt-bearer`) | server-to-server | Yes. Key files from `add_service_account()`, domain-wide delegation with `sub`, ID tokens with `target_audience` |
| OAuth 2.1 rules (PKCE S256 required, no implicit) | stricter clients | With `oauth21: true` or `--oauth21`. Google itself follows OAuth 2.0 |
| "Sign in with Google" button and One Tap (Google Identity Services) | many websites | Yes. See below |

There is no OAuth 2.2. Apps differ in two ways: OAuth 2.0 versus the stricter 2.1 draft, and which of Google's
endpoint URLs they call. oauthbox answers all of these URLs, each with its own response fields:

| What | Paths | Shape |
|---|---|---|
| Token | `/token`, `/o/oauth2/token`, `/oauth2/v3/token`, `/oauth2/v4/token` | the same token response |
| Userinfo (OpenID Connect) | `/v1/userinfo`, `/oauth2/v3/userinfo` | `sub`, `email_verified` |
| Userinfo (legacy) | `/oauth2/v1/userinfo`, `/oauth2/v2/userinfo`, `/userinfo/v2/me` | `id`, `verified_email` |
| Tokeninfo | `/tokeninfo`, `/oauth2/v3/tokeninfo` | every value a string |
| Tokeninfo (legacy) | `/oauth2/v1/tokeninfo`, `/oauth2/v2/tokeninfo` | `issued_to`, `user_id`, numbers and booleans |
| Authorize | `/o/oauth2/v2/auth`, `/o/oauth2/auth` | the same |
| Revoke | `/revoke`, `/oauth2/revoke`, `/o/oauth2/revoke` | the same |
| Certs | `/oauth2/v3/certs` (JWKS), `/oauth2/v1/certs` (X.509 PEM), `/robot/v1/metadata/x509/{service account}` | |

Service accounts in Python:

```python
from google.oauth2 import service_account

info = google.add_service_account("robot@my-project.iam.gserviceaccount.com", domain_wide_delegation=True)
creds = service_account.Credentials.from_service_account_info(info, scopes=[GMAIL])   # token_uri is the simulator
gmail = google.build("gmail", "v1", credentials=creds.with_subject("alice@gmail.com"))
```

Device flow: `POST {url}/device/code` with `client_id` and `scope`, then `google.approve_device(user_code, user="bob")`
in place of the person typing the code, then poll `/token`. Set `device_poll_interval: 0` in the seed file to poll
without waiting in tests.

## Sign in with Google button and One Tap

Sites load `https://accounts.google.com/gsi/client`. oauthbox serves a stand-in at `/gsi/client` with the same
`google.accounts.id` and `google.accounts.oauth2` API. It covers:

- `initialize`, `renderButton` and `prompt` (One Tap)
- the `g_id_onload` / `g_id_signin` HTML attributes
- popup mode with a JavaScript callback, and redirect mode posting `credential` and `g_csrf_token` to `login_uri`
- the token client and the code client. Codes are exchanged at `/token` with `redirect_uri=postmessage`, as with Google.

Instead of Google's account chooser it shows an in-page dialog. The dialog has a "Continue as …" button per user
and a scenario dropdown.

In Playwright, serve Google's script URL from the simulator:

```ts
await google.routeGoogle(page);   // page or browser context
await page.goto(appUrl);
await page.getByRole("button", { name: "Sign in with Google" }).click();
await page.getByRole("dialog", { name: /Sign in with Google/ }).getByRole("button", { name: "Continue as Bob Member" }).click();
```

To test only the backend, ask for a credential directly and post it where the button would:

```python
credential = google.gsi_credential("bob", nonce="n1", scenario=Scenario.ID_TOKEN_EXPIRED)
client.cookies["g_csrf_token"] = "x"
client.post("/accounts/google/login/token/", {"credential": credential, "g_csrf_token": "x"})   # django-allauth's One Tap view
```

The credential is an ID token with the button's claims: `nonce`, `nbf` and `jti`, and no `at_hash`. The ID-token
scenarios and the consent scenarios apply to it.

## Scenarios

You can choose a scenario in five places. If more than one is set, the first in this list wins:

1. The request itself: an `X-Mock-Scenario` header, or `scenario=` on the authorize URL (the consent page's dropdown sets this too).
2. `POST /__mock/scenario` (`next_scenario` / `set_scenario`).
3. A scenario bound to a code or token. A scenario chosen at sign-in that acts later, such as `id_token_expired`, waits for the token exchange.
4. The client's `scenario` in the seed file.
5. The user's `scenario` in the seed file.

With none of these set, the scenario is `success`.

A queued scenario waits for a request it applies to, so a Gmail scenario is not used up by a token call.

| Scenario | Where it acts | What happens |
|---|---|---|
| **Sign-in** | | |
| `success` | everywhere | Normal behaviour |
| `success_workspace_user` | consent | Signs in as the first Workspace user (ID token has `hd`) |
| `unverified_email` | consent | Signs in as the first user with `email_verified: false` |
| `consent_denied` | consent | Redirect with `error=access_denied` |
| `partial_scopes` | consent | Only `openid email profile` are granted |
| `admin_policy_enforced` | consent | Google error page, `Error 400: admin_policy_enforced` |
| `org_internal` | consent | Google error page, `Error 403: org_internal` |
| `redirect_uri_mismatch` | consent | Google error page, `Error 400: redirect_uri_mismatch` |
| `invalid_client` | consent, token | Error page at consent; 401 `invalid_client` at the token endpoint |
| `deleted_client` | consent, token | As above with `deleted_client` |
| `code_reused` | token | 400 `invalid_grant` |
| `code_expired` | token | 400 `invalid_grant` |
| `pkce_mismatch` | token | 400 `invalid_grant` |
| `no_refresh_token` | token | Token response without `refresh_token` |
| `access_token_expired` | API | The access token expires just before the call: 401, then refresh works |
| `refresh_token_revoked` | refresh | Grant revoked; 400 `invalid_grant` "Token has been expired or revoked." |
| `id_token_bad_signature` | token, refresh | ID token signed by a key not in the JWKS (same `kid`) |
| `id_token_expired` | token, refresh | `exp` an hour in the past |
| `id_token_wrong_aud` | token, refresh | `aud` is another client |
| `id_token_nonce_mismatch` | token, refresh | `nonce` differs from the one sent |
| `key_rotation` | token, refresh | A new signing key; the JWKS keeps the previous one |
| `rate_limited` | token, API | 429 |
| `server_error` | token, API | 500 `backendError` |
| `slow` | everywhere | Waits `delay_ms` (default 2000) first |
| **Account linking** | | |
| `link_matching_email` | everywhere | Same as `success`; sign in with the user whose email your app already has |
| `link_different_email` | consent | Signs in as a different user than the one picked |
| `google_email_changed` | consent | Same `sub`, new email (`alice.new@gmail.com`) in the ID token, userinfo and tokeninfo |
| `incremental_consent` | consent | Merges earlier grants, as `include_granted_scopes=true` does |
| `scope_unticked` | consent | The user unticks the last non-basic scope |
| `revoked_in_google_settings` | refresh, API | The user removed the app at myaccount.google.com: all tokens for the user and client stop working |
| `refresh_token_limit` | token | Older refresh tokens for this user and client stop working (Google keeps 100) |
| **Gmail** | | |
| `gmail_insufficient_scope` | Gmail | 403 `insufficientPermissions` |
| `gmail_rate_limited` | Gmail | 429 `rateLimitExceeded` |
| `gmail_message_not_found` | Gmail message get | 404 `notFound` |
| **Calendar** | | |
| `calendar_sync_token_expired` | events list with `syncToken` | 410 `fullSyncRequired` |
| `calendar_event_conflict` | event insert | 409 `duplicate` |
| `calendar_rate_limited` | Calendar | 429 `rateLimitExceeded` |
| **Drive** | | |
| `drive_rate_limited` | Drive | 403 `userRateLimitExceeded` (domain `usageLimits`) |
| `drive_storage_quota_exceeded` | Drive create, upload, copy | 403 `storageQuotaExceeded` |
| `drive_file_not_found` | Drive calls on one file | 404 "File not found: {id}." |
| **Contacts** | | |
| `contacts_sync_token_expired` | People calls with `syncToken` | 400 `FAILED_PRECONDITION`, ErrorInfo reason `EXPIRED_SYNC_TOKEN` |
| `contacts_rate_limited` | People API | 429 `RESOURCE_EXHAUSTED` |

Behaviour that needs no scenario: codes are single-use and expire after 10 minutes, refresh tokens come only with
`access_type=offline` on first consent or `prompt=consent`, `include_granted_scopes=true` merges grants,
`prompt=none` returns `login_required` / `consent_required`, revoking any token revokes the whole grant, and
`advance_time()` expires tokens.

## Seed file

`google-mock.yaml` (or `.json`). Every key is optional.

```yaml
issuer: google          # or: self (iss = the simulator's URL, for generic OIDC clients)
auto_approve: false     # true: skip the consent page and sign in as login_hint, or the first user
builtin_users: true     # alice@gmail.com, admin@acme.test, bob@acme.test, unverified@example.com, kid@gmail.com
users:
  - email: carol@example.com
    name: Carol Tester
    sub: "112233445566778899001"   # otherwise derived from the email, stable across runs
    hd: example.com                # Workspace domain; "" for a consumer account
    email_verified: true
    scenario: success              # default scenario for this user
clients:                # leave out to accept any client_id, secret and redirect_uri
  - client_id: my-app.apps.googleusercontent.com
    client_secret: GOCSPX-test
    redirect_uris: [http://localhost:8000/callback]   # loopback URIs match on any port, as at Google
messages:               # emulate's format
  - user_email: carol@example.com
    from: boss@example.com
    subject: Hello
    body_text: Hi Carol
    label_ids: [INBOX, UNREAD]
calendar_events:
  - user_email: carol@example.com
    summary: Kickoff
    start_date_time: 2027-01-10T09:00:00Z
    end_date_time: 2027-01-10T09:30:00Z
```

`labels`, `calendars` and `drive_items` are accepted too, in emulate's format. Contacts use their own short form:

```yaml
contacts:
  - user_email: alice@gmail.com
    given_name: Grace
    family_name: Hopper
    emails: [grace@navy.test]
    phones: ["+1 555 0100"]
    organization: US Navy
``` emulate's own seed files work
unchanged: a top-level `google:` key and `oauth_clients` instead of `clients` are both read.

### Coming from emulate

The CLI also accepts emulate's command line, so an app that starts emulate can start oauthbox instead:

```bash
oauthbox start --service google --port 4002 --seed emulate.config.yaml --issuer self --emulate-compat
```

- `--issuer self` makes the ID token's `iss` the simulator's URL, as emulate does.
- `--emulate-compat` makes `/oauth2/v2/userinfo` answer with emulate's OIDC fields (`sub`, `email_verified`)
  instead of Google's legacy `id` and `verified_email`. Use it for code that was written against emulate.
- `--auto-approve` skips the consent page.
- `--log` prints one line per request (method, path, status, scenario) to stderr.

The same switches exist in the seed file as `issuer`, `emulate_compat` and `auto_approve`.

## Control API

All under `/__mock`, JSON in and out.

| Request | Effect |
|---|---|
| `POST /scenario {name, once?, client_id?, user?, delay_ms?}` | Queue a scenario (`once: false` keeps it until replaced) |
| `GET /scenario`, `DELETE /scenario` | Show or clear the queue |
| `GET /requests`, `DELETE /requests` | Request log, each entry with the scenario it got |
| `POST /reset` | Back to the seeded state |
| `GET /users`, `POST /users` | List users; add one (`{email, ...}`) or several (`{users: [...]}`) |
| `POST /time {advance_seconds}` | Age tokens and codes |
| `POST /keys/rotate` | New signing key |
| `POST /device {user_code, user?, deny?}` | Approve or deny a device |
| `POST /service-accounts {client_email, domain_wide_delegation?}`, `GET /service-accounts/{email}/key` | Create a service account; get its JSON key file |
| `GET /scenarios`, `GET /health` | Scenario names; liveness |

## Endpoints

Google's paths, one port.

| Path | Notes |
|---|---|
| `GET /.well-known/openid-configuration` | Google's keys; URLs point at the simulator |
| `GET /oauth2/v3/certs` | JWKS: current and previous key |
| `GET /oauth2/v1/certs` | kid to X.509 certificate PEM, as google-auth and allauth read it |
| `GET /o/oauth2/v2/auth` | Consent page with users, a scenario dropdown and Deny; or headless with `login_hint` + `scenario` |
| `POST /token` (and the older token paths above) | `ya29.` access tokens, `1//` refresh tokens, `expires_in` 3599; `client_secret_post` or `_basic`; authorization code, refresh, device and JWT-bearer grants |
| `GET /gsi/client`, `POST /gsi/credential`, `/gsi/token`, `/gsi/code` | Sign in with Google button, One Tap, GIS token and code clients |
| `POST /device/code` | Device flow: `device_code`, `user_code`, `verification_url`, `expires_in` 1800, `interval` |
| `GET /v1/userinfo`, `/oauth2/v3/userinfo` | OIDC shape |
| `GET /oauth2/v2/userinfo` | Legacy shape: `id`, `verified_email` |
| `GET/POST /tokeninfo` | ID token claims as strings, or access token info |
| `GET /oauth2/v1/tokeninfo` | Legacy access-token info (`issued_to`, `user_id`, `verified_email`) |
| `POST /batch/gmail/v1`, `/batch/calendar/v3`, `/batch` | Google's HTTP batch (multipart/mixed, up to 100 requests) |
| `POST/PUT /upload/gmail/v1/...` | Upload URLs, with `uploadType=media` or `multipart` (JSON metadata plus the RFC 822 message) |
| `POST /revoke` | Revokes the whole grant |
| `/gmail/v1/users/me/...` | profile, messages, threads, labels, drafts, history, settings |
| `/calendar/v3/...` | calendarList, events list (with `syncToken`), get, insert, patch, update, delete, freeBusy |
| `/v1/people/me`, `/v1/people/me/connections`, `/v1/people:createContact`, `:batchGet`, `:searchContacts`, `/v1/people/{id}` (`:updateContact`, `:deleteContact`), `/v1/otherContacts` | Contacts (People API): `personFields` / `readMask` required; sync tokens; etag-checked updates; other contacts are the user's Gmail correspondents |
| `/drive/v3/...`, `/upload/drive/v3/files` | files get, list, create, update, copy, delete, emptyTrash, export; media, multipart and resumable uploads; `fields`; about; changes; permissions |

## How faithful is it?

Checked against Google's documentation (December 2026):

- The discovery document keys, the ID token claims, and the authorization error codes.
- The refresh-token rules: offline access only, first consent, and a limit of 100 per account and client.
- Calendar error bodies: 410 `fullSyncRequired` (domain `calendar`, location `syncToken`), 409 `duplicate`, 429 / `rateLimitExceeded`, 500 `backendError`.
- The 401 `authError` "Invalid Credentials" body from the Gmail and Calendar guides.
- Revoke returns 200 on success and 400 on error.

Seen from real Google:

- `{"error": "invalid_client", "error_description": "The OAuth client was not found."}` for an unknown client.

Not documented by Google, so written from what client libraries and developers report. Treat these as best effort:

- The token endpoint's `invalid_grant` texts ("Bad Request", "Token has been expired or revoked.", "Invalid code verifier.").
- The 429 and 500 bodies at the token endpoint.
- Userinfo error bodies.
- The `status` field in Gmail error bodies.
- The look of Google's error pages.

Google's docs show an older ID token example with `"email_verified": "true"` as a string. Current tokens use a
boolean, and so does oauthbox.

Not in v1: push notifications (`watch`), Drive revisions, comments and shared drives, People contact groups and photos uploads.

The People API reference names the EXPIRED_SYNC_TOKEN reason but not the HTTP status; oauthbox answers 400
FAILED_PRECONDITION. Its error texts are best effort.

Drive follows the Drive v3 reference: default fields, the search terms, uploads, changes and the error guide's bodies.
Two exceptions. `drive.file` scope limits are not enforced: an app sees every file, not only the ones it created.
And `export` returns the stored content as it is.

The Sign in with Google stand-in follows Google's GIS JavaScript reference for the API and the credential's
claims. Its chooser looks nothing like Google's, and FedCM is not simulated.

The device-flow, service-account and implicit-flow fields and errors follow Google's guides for each flow. One
exception: Google does not document the body for an expired device code. oauthbox answers `expired_token`, as RFC 8628 does.

## Development

- `core/`: the TypeScript server, which wraps `@emulators/google`. Main file: `src/mock.ts`.
- `python/`: the pip package.
- `scripts/verify`: typecheck, core tests, the JS bundle, then the Python conformance tests with `google-auth` and `google-api-python-client`.
- `scripts/build-wheels`: six platform wheels with a Bun-compiled server, the pure wheel and the sdist, in `python/dist`.
- `.github/workflows/ci.yml`: tests, and each platform wheel tested on its own OS. `release.yml`: PyPI and npm on a `v*` tag. See `RELEASING.md`.
