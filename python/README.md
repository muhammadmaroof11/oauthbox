# oauthbox (Python)

Test "Sign in with Google", Gmail and Calendar code without a real Google account.
Not affiliated with Google.

```python
from oauthbox import google_mock, Scenario

with google_mock(seed="google-mock.yaml") as google:
    tokens = google.sign_in(user="alice", scopes=("openid", "email", "profile"))
    gmail = google.build("gmail", "v1", credentials=google.credentials(tokens))
    google.next_scenario(Scenario.GMAIL_RATE_LIMITED)   # the next Gmail call gets a 429
```

With pytest, the `google` fixture starts one simulator per session and resets it before each test.
`python -m oauthbox --port 4000` runs the server on its own.

Platform wheels include a standalone server. Elsewhere the pure wheel needs Node.js 20+.
The full guide covers all 37 scenarios, the seed file and a Django allauth example: see the repository README.
