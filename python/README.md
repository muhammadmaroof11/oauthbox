# goauth-sim (Python)

Test Google sign-in, Gmail and Calendar code without a real Google account.
Not affiliated with Google.

```python
from goauth_sim import google_mock, Scenario

with google_mock(seed="google-mock.yaml") as google:
    tokens = google.sign_in(user="alice", scopes=("openid", "email", "profile"))
    gmail = google.build("gmail", "v1", credentials=google.credentials(tokens))
    google.next_scenario(Scenario.GMAIL_RATE_LIMITED)   # the next Gmail call gets a 429
```

With pytest, the `google` fixture starts one simulator per session and resets it before each test.

Needs Node.js 20+ on PATH for now. See the repository README for scenarios and the seed file.
