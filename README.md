# goauth-sim

A local simulator of Google sign-in (OAuth 2.0 / OpenID Connect), the Gmail API and the Calendar API.
It answers with Google's response shapes, so you can test every login and API scenario without a real
Google account. Not affiliated with or endorsed by Google.

Built on [emulate](https://github.com/vercel-labs/emulate)'s Google package (Apache-2.0), used unmodified
as a library; see `NOTICE` and `THIRD_PARTY_NOTICES.md`.

## Layout

- `core/`: the TypeScript server (`startGoogleMock()`, CLI `goauth-sim`).
- `python/`: the pip package `goauth-sim` (`google_mock()`, pytest fixture `google`). It ships the core as one bundled JS file and runs it with Node 20+.
- `scripts/verify`: typecheck, core tests, bundle, Python conformance tests with `google-auth` and `google-api-python-client`.

## Quick start (Python)

```python
from goauth_sim import google_mock, Scenario

with google_mock(seed="google-mock.yaml") as google:
    tokens = google.sign_in(user="alice", scopes=("openid", "email", "profile",
                                                  "https://www.googleapis.com/auth/gmail.modify"))
    gmail = google.build("gmail", "v1", credentials=google.credentials(tokens))
    gmail.users().getProfile(userId="me").execute()

    google.next_scenario(Scenario.GMAIL_RATE_LIMITED)   # next Gmail call: 429 rateLimitExceeded
    google.advance_time(3600)                           # every access token is now expired
```

Inside the `with` block, `google.oauth2.id_token.verify_oauth2_token` fetches keys from the simulator.

## Endpoints (Google's paths, one port)

| Path | Notes |
|---|---|
| `GET /.well-known/openid-configuration` | `issuer` is `https://accounts.google.com` (set `issuer: self` for the simulator's URL) |
| `GET /oauth2/v3/certs`, `GET /oauth2/v1/certs` | JWKS, and the kid-to-PEM map `google-auth` reads. Two keys, rotation on demand |
| `GET /o/oauth2/v2/auth` | Consent page (users, scenario dropdown, deny), or headless with `login_hint` + `scenario` |
| `POST /token` (also `/oauth2/token`, `/oauth2/v4/token`) | `ya29.` access tokens, `1//` refresh tokens, `expires_in` 3599, `client_secret_basic` or `_post` |
| `GET /v1/userinfo`, `/oauth2/v3/userinfo`, `/oauth2/v2/userinfo` | OIDC shape; v2 uses the legacy `id` / `verified_email` |
| `GET/POST /tokeninfo` | ID token claims as strings, or access token info |
| `POST /revoke` | Revokes the whole grant: access and refresh tokens |
| `/gmail/v1/users/me/...` | profile, messages, threads, labels, drafts, history, settings |
| `/calendar/v3/...` | calendarList, events list (with `syncToken`), get, insert, patch, update, delete, freeBusy |

Refresh tokens behave like Google's: only with `access_type=offline`, and only on first consent or
`prompt=consent`. `include_granted_scopes=true` merges earlier grants. `prompt=none` works.

## Scenarios

Pick one, most specific first: header `X-Mock-Scenario` or `scenario=` on the authorize URL, then
`POST /__mock/scenario`, then a `scenario` on the client in the seed file, then on the user, then `success`.
A queued scenario waits until a request it applies to arrives (a Gmail scenario is not used up by a token call).

- Sign-in: `success`, `success_workspace_user`, `unverified_email`, `consent_denied`, `partial_scopes`,
  `admin_policy_enforced`, `org_internal`, `redirect_uri_mismatch`, `invalid_client`, `deleted_client`,
  `code_reused`, `code_expired`, `pkce_mismatch`, `no_refresh_token`, `access_token_expired`,
  `refresh_token_revoked`, `id_token_bad_signature`, `id_token_expired`, `id_token_wrong_aud`,
  `id_token_nonce_mismatch`, `key_rotation`, `rate_limited`, `server_error`, `slow`
- Account linking: `link_matching_email` (same as success), `link_different_email` (signs in as another user),
  `google_email_changed` (same `sub`, new email), `incremental_consent`, `scope_unticked`,
  `revoked_in_google_settings`, `refresh_token_limit`
- Gmail: `gmail_insufficient_scope`, `gmail_rate_limited`, `gmail_message_not_found`
- Calendar: `calendar_sync_token_expired` (410), `calendar_event_conflict` (409), `calendar_rate_limited`

## Seed file (`google-mock.yaml`)

```yaml
issuer: google          # or: self
auto_approve: false     # true: skip the consent page
builtin_users: true     # alice@gmail.com, admin@acme.test, bob@acme.test, unverified@example.com, kid@gmail.com
users:
  - email: carol@example.com
    name: Carol Tester
    sub: "112233445566778899001"   # optional, otherwise derived from the email
    scenario: success
clients:                # leave out to accept any client_id, secret and redirect_uri
  - client_id: my-app.apps.googleusercontent.com
    client_secret: GOCSPX-test
    redirect_uris: [http://localhost:8000/callback]
messages:               # emulate's format, see @emulators/google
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

## Control API (`/__mock`)

`POST /scenario {name, once, client_id?, user?, delay_ms?}` · `GET|DELETE /scenario` · `GET|DELETE /requests` ·
`POST /reset` · `GET|POST /users` · `POST /time {advance_seconds}` · `POST /keys/rotate` · `GET /scenarios` · `GET /health`

## Fixes on top of emulate

Google's issuer, `azp` and `at_hash` in ID tokens, 21-digit `sub`, `ya29.` / `1//` tokens, real refresh-token
rules, grant-wide revoke, `client_secret_basic`, `/token` `/revoke` `/tokeninfo` `/v1/userinfo` paths,
the v2 userinfo shape, Google's token error texts, Gmail profile, Calendar sync tokens / get / patch / update,
Google-shaped errors for unmatched routes, and no GitHub-style rate limiter.

## Not done yet

- Standalone binary and per-platform wheels (today the pip package needs Node on PATH), npm publish, Docker image.
- Captured real Google responses: error texts and some shapes are from memory (see CLAUDE.md).
- One Tap, Drive, People API, push notifications (`watch`) are out of v1.
