# oauthbox: instructions for AI agents writing tests

You are testing an app that uses "Sign in with Google", Gmail, Calendar, Drive or Contacts (People API).
oauthbox is a local stand-in for Google: same paths, same response fields, Google's error bodies, and
42 switchable scenarios. No Google account, no network. Use it instead of mocking HTTP calls by hand.

Print this file any time: `python -m oauthbox agents` or `npx oauthbox agents`.

## 1. Pick how to start it

| Your test stack | Start oauthbox with |
|---|---|
| pytest | the `google` fixture (installed with the pip package): one server per session, reset before each test |
| Python, no pytest | `with google_mock(seed=...) as google:` |
| Vitest / Jest | `const google = useGoogleMock({ seed, intercept }, { beforeAll, afterAll, beforeEach })` from `oauthbox/testing` |
| Node, no runner | `const google = await startGoogleMock({ port: 0, seed })` … `await google.stop()` |
| Any language, Docker, Playwright web server | `python -m oauthbox --port 4000 --seed google-mock.yaml` or `npx oauthbox --port 4000 --seed ...` |

Install: `pip install oauthbox` (Python 3.9+; platform wheels need nothing else) or `npm i -D oauthbox` (Node 20+).

CLI flags: `--port N` (0 = free port), `--host H`, `--seed FILE`, `--issuer google|self`, `--auto-approve`,
`--emulate-compat`, `--oauth21`, `--log` (one line per request on stderr). The first stdout line is JSON:
`{"event":"listening","url":"http://127.0.0.1:4000"}`.

pytest.ini options: `oauthbox_seed = google-mock.yaml`, `oauthbox_port = 4999` (fixed URL for app settings),
`oauthbox_intercept = true`, and `--oauthbox-seed` on the command line.

## 2. Point the app at it

Decide from the app's code, in this order:

1. **The app reads Google URLs from settings or env** (allauth `SOCIALACCOUNT_PROVIDERS`, a `GOOGLE_BASE_URL`,
   an OIDC issuer URL): set them to `{url}/o/oauth2/v2/auth`, `{url}/token`, `{url}/v1/userinfo` (OIDC shape) or
   `{url}/oauth2/v2/userinfo` (legacy shape), `{url}/oauth2/v3/certs` (JWKS) or `{url}/oauth2/v1/certs` (X.509 PEM),
   `{url}/revoke`, discovery `{url}/.well-known/openid-configuration`, APIs at `{url}/`.
   A generic OIDC client that checks the issuer against its configured URL needs `issuer: self` (or `--issuer self`).
2. **The app hard-codes Google's URLs, or uses discovery from `https://accounts.google.com`** (Authlib, Auth.js,
   Passport, google-auth-library service accounts): keep the code as it is and intercept.
   - Python: `with google.intercept():`, or `google_mock(intercept=True)`, or `oauthbox_intercept = true`. Covers requests, httpx and httplib2.
   - Node: `const restore = google.intercept()`, or `useGoogleMock({ intercept: true })`. Covers node:https and fetch.
   - Browser (Playwright): `await google.routeGoogle(page)` serves `accounts.google.com` and `*.googleapis.com` from oauthbox.
3. **Google's own client libraries in the test process:**
   - Python: inside `google_mock()` these are patched for you: `googleapiclient.discovery.build()`,
     `google.oauth2.id_token.verify_oauth2_token()`, `Credentials.from_authorized_user_file()`, and oauthlib's HTTPS check.
     Or build clients explicitly: `google.build("gmail", "v1", credentials=google.credentials(tokens))`.
   - Node: `new OAuth2Client({ clientId, clientSecret, endpoints: google.endpoints })` and
     `googleapis.gmail({ version: "v1", auth, rootUrl: google.rootUrl })` (or `googleapis.options({ rootUrl })`).
4. **An app written against emulate** (vercel-labs/emulate): run `oauthbox start --service google --port P
   --seed emulate.config.yaml --issuer self --emulate-compat`. emulate seed files are read as they are.

## 3. Sign in without a browser

- Python: `tokens = google.sign_in(user="alice", scopes=(...), scenario="success")`. Returns the token response,
  or `{"error": ...}`. Also `authorize()` (consent step only, returns the redirect query), `exchange_code()`,
  `authorization_url()`.
- Node: `const tokens = await google.signIn({ user, scopes, scenario, clientId, clientSecret, redirectUri, nonce, params })`.
- Through the app's own login route: follow the app's redirect to oauthbox, then add `login_hint=<user>&scenario=<name>`
  to that authorize URL and GET it: the answer is a 302 back to the app's callback with `code` and `state`. Then GET
  the callback in the app's test client.
- With a real browser: the consent page lists users ("Continue" buttons with `data-email`), has a "Scenario" select
  and "Cancel (deny access)". Or set `auto_approve: true` in the seed.

Users: `alice` (alice@gmail.com, default), `admin` (admin@acme.test, Workspace, hd acme.test), `bob`
(bob@acme.test, Workspace), `unverified` (email_verified false), `kid` (blocked by policy). `login_hint` takes an
email, the part before @, or a `sub`. `sub` is 21 digits and stable for an email, so store it in app fixtures.

Default client: when the seed has no `clients`, any client_id, secret and redirect_uri is accepted. Python helpers
default to `test-client.apps.googleusercontent.com` / `GOCSPX-test-secret` / `http://localhost:8000/callback`.

## 4. Other flows

- **Refresh:** POST `/token` `grant_type=refresh_token`. Refresh tokens come only with `access_type=offline`, on
  first consent or with `prompt=consent`, exactly like Google. A second login without `prompt=consent` gets none.
- **Implicit:** `response_type=token`, `id_token` or `token id_token`; the answer is in the URL fragment; `id_token` needs `nonce`.
- **Device:** POST `/device/code` (`client_id`, `scope`; only openid/email/profile/drive.file/drive.appdata/youtube
  scopes), then `google.approve_device(user_code, user="bob")` / `await google.approveDevice(code, { user })`, then poll
  `/token` with `grant_type=urn:ietf:params:oauth:grant-type:device_code`. Seed `device_poll_interval: 0` to poll without waiting.
- **Service accounts:** `info = google.add_service_account(email, domain_wide_delegation=True)` (Node:
  `await google.addServiceAccount({ client_email, domain_wide_delegation })`) returns a JSON key file whose token_uri is
  oauthbox. Use it with `service_account.Credentials.from_service_account_info(info, scopes=...)`, `.with_subject(user)`
  for delegation, `IDTokenCredentials` with `target_audience`. Node's `JWT` client needs `google.intercept()`.
  Without delegation a service account can use Calendar but Gmail answers 400 failedPrecondition.
- **Sign in with Google button / One Tap:** pages load `https://accounts.google.com/gsi/client`; in Playwright call
  `google.routeGoogle(page)`, click "Sign in with Google", then in the dialog "Sign in with Google (simulated)" click
  "Continue as <name>" (a "Scenario" select is there too). Backend-only: `google.gsi_credential("bob", nonce=..., scenario=...)`
  gives the credential to POST to the app's `login_uri` with a matching `g_csrf_token` cookie and field.
- **OAuth 2.1 rules:** `oauth21: true` requires PKCE S256 and refuses the implicit flow.

## 5. Make Google misbehave: scenarios

Order of precedence: a request's `X-Mock-Scenario` header or `scenario=` on the authorize URL, then
`next_scenario()` / `set_scenario()`, then a scenario picked at sign-in that acts later (bound to that code or token),
then the client's, then the user's (seed file), then `success`. A queued scenario waits for a request it applies to.

- Python: `google.next_scenario(Scenario.GMAIL_RATE_LIMITED)` (once), `google.set_scenario(name)` (until cleared),
  `google.clear_scenarios()`; filters `client_id=`, `user=`, `delay_ms=` (for `slow`).
- Node: `await google.nextScenario(Scenario.GMAIL_RATE_LIMITED, { once, clientId, user, delayMs })`, `setScenario`, `clearScenarios`.
- Any language: `POST {url}/__mock/scenario {"name": "...", "once": true}`.

Constants: `Scenario.CONSENT_DENIED == "consent_denied"` etc., in both packages.

| Scenario | Acts on | Result |
|---|---|---|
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
| `link_matching_email` | everywhere | Same as `success`; sign in with the user whose email your app already has |
| `link_different_email` | consent | Signs in as a different user than the one picked |
| `google_email_changed` | consent | Same `sub`, new email (`alice.new@gmail.com`) in the ID token, userinfo and tokeninfo |
| `incremental_consent` | consent | Merges earlier grants, as `include_granted_scopes=true` does |
| `scope_unticked` | consent | The user unticks the last non-basic scope |
| `revoked_in_google_settings` | refresh, API | The user removed the app at myaccount.google.com: all tokens for the user and client stop working |
| `refresh_token_limit` | token | Older refresh tokens for this user and client stop working (Google keeps 100) |
| `gmail_insufficient_scope` | Gmail | 403 `insufficientPermissions` |
| `gmail_rate_limited` | Gmail | 429 `rateLimitExceeded` |
| `gmail_message_not_found` | Gmail message get | 404 `notFound` |
| `calendar_sync_token_expired` | events list with `syncToken` | 410 `fullSyncRequired` |
| `calendar_event_conflict` | event insert | 409 `duplicate` |
| `calendar_rate_limited` | Calendar | 429 `rateLimitExceeded` |
| `drive_rate_limited` | Drive | 403 `userRateLimitExceeded` (domain `usageLimits`) |
| `drive_storage_quota_exceeded` | Drive create, upload, copy | 403 `storageQuotaExceeded` |
| `drive_file_not_found` | Drive calls on one file | 404 "File not found: {id}." |
| `contacts_sync_token_expired` | People calls with `syncToken` | 400 `FAILED_PRECONDITION`, ErrorInfo reason `EXPIRED_SYNC_TOKEN` |
| `contacts_rate_limited` | People API | 429 `RESOURCE_EXHAUSTED` |

Time: `google.advance_time(3600)` / `await google.advanceTime(3600)` ages every token and code (access tokens then
answer 401; codes expire after 600 s; device codes after 1800 s). Keys: `google.rotate_keys()`.

## 6. Control API (any language)

All under `{url}/__mock`, JSON:
`POST /scenario {name, once?, client_id?, user?, delay_ms?}` · `GET|DELETE /scenario` · `GET|DELETE /requests`
(each request with its status and the scenario it got) · `POST /reset` · `GET /users` · `POST /users {email, ...}` or
`{users: [...]}` · `POST /time {advance_seconds}` · `POST /keys/rotate` · `POST /device {user_code, user?, deny?}` ·
`POST /service-accounts {client_email, domain_wide_delegation?}` · `GET /service-accounts/{email}/key` ·
`GET /scenarios` · `GET /health`.

Python equivalents: `next_scenario`, `set_scenario`, `clear_scenarios`, `requests()`, `reset()`, `users()`,
`add_user(email, **fields)`, `advance_time`, `rotate_keys`, `approve_device`, `add_service_account`,
`service_account_key`, `gsi_credential`. Node: `nextScenario`, `setScenario`, `clearScenarios`, `requests`, `reset`,
`addUser`, `advanceTime`, `approveDevice`, `addServiceAccount`, `serviceAccountKey`, `intercept`, `routeGoogle`, `signIn`.

## 7. Seed file (google-mock.yaml or .json; a top-level `google:` key is fine)

```yaml
issuer: google            # or self
auto_approve: false
builtin_users: true       # alice, admin, bob, unverified, kid
users: [{email, name, sub?, hd?, email_verified?, picture?, scenario?}]
clients: [{client_id, client_secret, redirect_uris: [...], scenario?}]   # also read as oauth_clients
service_accounts: [{client_email, project_id?, domain_wide_delegation?}]
contacts: [{user_email, given_name?, family_name?, emails?, phones?, organization?}]
labels: [...]; messages: [{user_email, from, to, subject, body_text, label_ids, ...}]
calendars: [...]; calendar_events: [{user_email, summary, start_date_time, end_date_time, ...}]
drive_items: [{user_email, name, mime_type, parent_ids?, data?}]
device_poll_interval: 5
oauth21: false
emulate_compat: false
log: false
```

Loopback redirect URIs (`http://localhost`, `127.0.0.1`) match on any port, as at Google.

## 8. What the APIs check (so your test data must be valid)

- Every API: a missing, unknown, expired or revoked token answers 401 "Invalid Credentials"; a token without a
  fitting scope answers 403 "Request had insufficient authentication scopes." Tokens go in `Authorization: Bearer`
  or `?access_token=`.
- Gmail: `maxResults` ≤ 500; `format` one of minimal/full/raw/metadata; label ids in modify must exist; batch ids ≤ 1000;
  `history.list` needs a known `startHistoryId` (else 404); label names unique and not system names; send needs a
  recipient; `q` is refused with only the gmail.metadata scope.
- Calendar: times in RFC 3339 with an offset (or a `timeZone`); IANA time zones; end not before start
  ("The specified time range is empty."); `orderBy=startTime` needs `singleEvents=true`; `syncToken` cannot be combined with
  q/timeMin/timeMax/orderBy/updatedMin; event ids are 5-1024 chars of a-v and 0-9; a reused id is 409; `If-Match` must
  match the event's etag (412); deleting twice is 410.
- Drive: `fields` picks the response fields (default `kind,id,name,mimeType`); `about` needs `fields`; `q` uses Drive's
  search syntax (bad syntax: 400 location q); resumable upload session URIs need no token.
- Contacts: `personFields` / `readMask` are required; `updateContact` needs `updatePersonFields` and the current etag.

## 9. Things that surprise people

- Refresh tokens are not sent on a repeat login without `prompt=consent`. Test that your app keeps the old one.
- Authlib refuses a discovery document served from another URL: use `intercept()` (or `issuer: self`).
- django-allauth and Auth.js do not verify the ID token signature on the code flow (OIDC allows it), so
  `id_token_bad_signature` is accepted there; One Tap credentials are verified.
- google-auth-library (Node) stops refreshing on a 401 once it knows `expiry_date`; after `advanceTime()` the app sees the 401.
- `google_email_changed` keeps `sub` and changes the email: match users on `sub`, not email.
- State is in memory: `reset()` (the pytest fixture does it before every test) returns to the seed.

## 10. A checklist for each test

1. Arrange: seed users/clients or `add_user()`; choose the scenario.
2. Act: run the app's real code path (login route, API call, sync job).
3. Assert on the app's behaviour (redirect, stored user, error shown, retry), not on oauthbox internals.
4. When something is unexpected, read `google.requests()` (method, path, status, scenario) or run with `--log`.
