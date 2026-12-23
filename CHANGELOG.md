# Changelog

## 0.1.0 (unreleased, beta)

First release. A local simulator of Google sign-in, Gmail, Calendar, Drive and Contacts for tests.

- Sign-in: authorization code (with PKCE, loopback ports), refresh, implicit, device flow, service accounts
  (domain-wide delegation, target_audience ID tokens), Sign in with Google button and One Tap, OAuth 2.1 mode,
  every published token / userinfo / tokeninfo / revoke / certs path with its own response shape.
- APIs: Gmail (messages, threads, labels, drafts, history, settings, batch, upload URLs), Calendar (events with
  sync tokens, freeBusy), Drive v3 (search syntax, fields, media/multipart/resumable uploads, changes,
  permissions), People API (contacts, sync tokens, search, other contacts).
- Input checks and error bodies following Google's references; undocumented messages are best effort.
- 42 scenarios, a consent page with a scenario picker, a /__mock control API, a seed file.
- pip package: platform wheels with a standalone server, `google_mock()`, the `google` pytest fixture,
  helpers for google-auth and google-api-python-client, `intercept()`.
- npm package: `startGoogleMock()`, `useGoogleMock()` for Vitest and Jest, `intercept()`, `routeGoogle()` for Playwright.
- Instructions for AI agents: `oauthbox agents`.
- Built on emulate's Google package (Apache-2.0), used unmodified.
