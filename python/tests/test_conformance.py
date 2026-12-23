"""Run Google's own Python client libraries against the simulator."""
import re
from pathlib import Path

from google.auth.transport.requests import Request as GoogleRequest
import pytest
from google.oauth2 import id_token
from googleapiclient.errors import HttpError

from oauthbox import DEFAULT_CLIENT, SCENARIOS, Scenario

GMAIL = "https://www.googleapis.com/auth/gmail.modify"
CAL = "https://www.googleapis.com/auth/calendar"
SCOPES = ("openid", "email", "profile", GMAIL, CAL)


def test_scenario_names_match_the_core(google):
    ts = (Path(__file__).parents[2] / "core/src/scenarios.ts").read_text()
    names = re.findall(r'^\s+"([a-z0-9_]+)",\s*$', ts.split("] as const")[0], re.M)
    assert tuple(names) == SCENARIOS
    assert google._control("GET", "/scenarios")["scenarios"] == list(SCENARIOS)


def test_verify_oauth2_token_accepts_the_id_token(google):
    tokens = google.sign_in(scopes=SCOPES, nonce="n1")
    claims = id_token.verify_oauth2_token(tokens["id_token"], GoogleRequest(),
                                          DEFAULT_CLIENT["client_id"])
    assert claims["iss"] == "https://accounts.google.com"
    assert claims["email"] == "alice@gmail.com" and claims["email_verified"] is True
    assert re.fullmatch(r"\d{21}", claims["sub"])


@pytest.mark.parametrize("scenario,message", [
    (Scenario.ID_TOKEN_EXPIRED, "expired"),
    (Scenario.ID_TOKEN_WRONG_AUD, "audience"),
    (Scenario.ID_TOKEN_BAD_SIGNATURE, "signature"),
])
def test_verify_oauth2_token_rejects_bad_id_tokens(google, scenario, message):
    tokens = google.sign_in(scopes=SCOPES, scenario=scenario)
    with pytest.raises(ValueError, match=f"(?i){message}"):
        id_token.verify_oauth2_token(tokens["id_token"], GoogleRequest(),
                                     DEFAULT_CLIENT["client_id"])


def test_gmail_client_library(google):
    creds = google.credentials(google.sign_in(scopes=SCOPES))
    gmail = google.build("gmail", "v1", credentials=creds)
    assert gmail.users().getProfile(userId="me").execute()["emailAddress"] == "alice@gmail.com"
    labels = {l["id"] for l in gmail.users().labels().list(userId="me").execute()["labels"]}
    assert "INBOX" in labels

    google.next_scenario(Scenario.GMAIL_RATE_LIMITED)
    with pytest.raises(HttpError) as err:
        gmail.users().messages().list(userId="me").execute(num_retries=0)
    assert err.value.resp.status == 429
    assert err.value.error_details[0]["reason"] == "rateLimitExceeded"


def test_credentials_refresh_after_expiry(google):
    creds = google.credentials(google.sign_in(scopes=SCOPES))
    google.advance_time(3600)
    gmail = google.build("gmail", "v1", credentials=creds)
    old = creds.token
    # google-auth refreshes on 401 and retries once.
    assert gmail.users().getProfile(userId="me").execute()["emailAddress"] == "alice@gmail.com"
    assert creds.token != old and creds.token.startswith("ya29.")


def test_refresh_fails_after_revocation_in_google_settings(google):
    creds = google.credentials(google.sign_in(scopes=SCOPES))
    google.next_scenario(Scenario.REVOKED_IN_GOOGLE_SETTINGS)
    from google.auth.exceptions import RefreshError
    with pytest.raises(RefreshError, match="invalid_grant"):
        creds.refresh(GoogleRequest())


def test_calendar_client_library_sync(google):
    cal = google.build("calendar", "v3", credentials=google.credentials(google.sign_in(scopes=SCOPES)))
    first = cal.events().list(calendarId="primary").execute()
    ev = cal.events().insert(calendarId="primary", body={
        "summary": "Planning", "start": {"dateTime": "2027-02-01T10:00:00Z"}, "end": {"dateTime": "2027-02-01T11:00:00Z"},
    }).execute()
    cal.events().patch(calendarId="primary", eventId=ev["id"], body={"location": "Room 2"}).execute()
    delta = cal.events().list(calendarId="primary", syncToken=first["nextSyncToken"]).execute()
    assert [(e["summary"], e["location"]) for e in delta["items"]] == [("Planning", "Room 2")]

    google.next_scenario(Scenario.CALENDAR_SYNC_TOKEN_EXPIRED)
    with pytest.raises(HttpError) as err:
        cal.events().list(calendarId="primary", syncToken=delta["nextSyncToken"]).execute()
    assert err.value.resp.status == 410


def test_sign_in_scenarios_without_a_browser(google):
    assert google.authorize(scenario=Scenario.CONSENT_DENIED, scopes=SCOPES)["error"] == "access_denied"
    assert google.authorize(scenario=Scenario.ORG_INTERNAL, scopes=SCOPES) == {"error": "org_internal", "status": 403}
    assert "refresh_token" not in google.sign_in(scopes=SCOPES, scenario=Scenario.NO_REFRESH_TOKEN)
    assert google.sign_in(scopes=SCOPES, scenario=Scenario.PKCE_MISMATCH)["error"] == "invalid_grant"
    assert google.sign_in(user="admin", scopes=SCOPES).get("id_token")
    log = google.requests()
    assert any(r["scenario"] == "org_internal" for r in log)


def test_plain_build_is_pointed_at_the_simulator(google):
    from googleapiclient.discovery import build

    creds = google.credentials(google.sign_in(scopes=SCOPES))
    assert build("gmail", "v1", credentials=creds).users().getProfile(userId="me").execute()["emailAddress"]


def test_saved_user_credentials_refresh_against_the_simulator(google, tmp_path):
    from google.oauth2.credentials import Credentials

    path = tmp_path / "token.json"
    path.write_text(google.credentials(google.sign_in(scopes=SCOPES)).to_json())
    creds = Credentials.from_authorized_user_file(str(path))  # google-auth forces Google's token URL here
    creds.refresh(GoogleRequest())
    assert creds.token.startswith("ya29.")


def test_device_flow_with_requests(google):
    import requests

    code = requests.post(f"{google.url}/device/code", data={"client_id": "tv", "scope": "openid email"}).json()
    assert code["verification_url"].endswith("/device") and code["interval"] == 5
    google.approve_device(code["user_code"], user="bob")
    tokens = requests.post(f"{google.url}/token", data={
        "grant_type": "urn:ietf:params:oauth:grant-type:device_code", "device_code": code["device_code"],
        "client_id": "tv", "client_secret": "x"}).json()
    claims = id_token.verify_oauth2_token(tokens["id_token"], GoogleRequest(), "tv")
    assert claims["email"] == "bob@acme.test" and tokens["refresh_token"].startswith("1//")


def test_service_account_with_google_auth(google):
    from google.oauth2 import service_account

    info = google.add_service_account("robot@demo-project.iam.gserviceaccount.com", domain_wide_delegation=True)
    creds = service_account.Credentials.from_service_account_info(info, scopes=[CAL, GMAIL])
    cal = google.build("calendar", "v3", credentials=creds)
    assert "items" in cal.calendarList().list().execute()
    with pytest.raises(HttpError) as err:
        google.build("gmail", "v1", credentials=creds).users().getProfile(userId="me").execute()
    assert err.value.resp.status == 400  # no mailbox without delegation

    gmail = google.build("gmail", "v1", credentials=creds.with_subject("alice@gmail.com"))
    assert gmail.users().getProfile(userId="me").execute()["emailAddress"] == "alice@gmail.com"

    id_creds = service_account.IDTokenCredentials.from_service_account_info(info, target_audience="https://api.example.com")
    id_creds.refresh(GoogleRequest())
    claims = id_token.verify_token(id_creds.token, GoogleRequest(), "https://api.example.com", certs_url=f"{google.url}/oauth2/v1/certs")
    assert claims["email"] == info["client_email"]


def test_intercept_reroutes_hard_coded_google_urls(google):
    import httpx
    import requests
    import requests.adapters

    real_send = requests.adapters.HTTPAdapter.send
    tokens = google.sign_in(scopes=SCOPES)
    headers = {"Authorization": f"Bearer {tokens['access_token']}"}
    with google.intercept():
        assert requests.get("https://openidconnect.googleapis.com/v1/userinfo", headers=headers).json()["email"] == "alice@gmail.com"
        assert httpx.get("https://gmail.googleapis.com/gmail/v1/users/me/profile", headers=headers).json()["emailAddress"] == "alice@gmail.com"
        assert requests.get("https://accounts.google.com/.well-known/openid-configuration").json()["issuer"] == "https://accounts.google.com"
    assert requests.adapters.HTTPAdapter.send is real_send  # undone on exit


def test_gsi_credential_verifies_like_a_button_sign_in(google):
    credential = google.gsi_credential("bob", nonce="n2")
    claims = id_token.verify_oauth2_token(credential, GoogleRequest(), DEFAULT_CLIENT["client_id"])
    assert claims["email"] == "bob@acme.test" and claims["nonce"] == "n2" and "jti" in claims
    with pytest.raises(ValueError):
        id_token.verify_oauth2_token(google.gsi_credential(scenario=Scenario.ID_TOKEN_BAD_SIGNATURE), GoogleRequest(), DEFAULT_CLIENT["client_id"])


def test_drive_with_google_api_python_client(google):
    import io

    from googleapiclient.http import MediaIoBaseDownload, MediaIoBaseUpload

    creds = google.credentials(google.sign_in(scopes=("openid", "https://www.googleapis.com/auth/drive")))
    drive = google.build("drive", "v3", credentials=creds)
    folder = drive.files().create(body={"name": "Invoices", "mimeType": "application/vnd.google-apps.folder"}, fields="id").execute()
    data = b"x" * (600 * 1024)  # bigger than one 256 KiB chunk, so the resumable upload takes several PUTs
    media = MediaIoBaseUpload(io.BytesIO(data), mimetype="application/pdf", chunksize=256 * 1024, resumable=True)
    request = drive.files().create(body={"name": "march.pdf", "parents": [folder["id"]]}, media_body=media, fields="id,size")
    response = None
    while response is None:
        _, response = request.next_chunk()
    assert response["size"] == str(len(data))

    found = drive.files().list(q=f"'{folder['id']}' in parents and name contains 'march'", fields="files(id,name)").execute()
    assert [f["name"] for f in found["files"]] == ["march.pdf"]

    buf = io.BytesIO()
    downloader = MediaIoBaseDownload(buf, drive.files().get_media(fileId=response["id"]))
    done = False
    while not done:
        _, done = downloader.next_chunk()
    assert buf.getvalue() == data

    token = drive.changes().getStartPageToken().execute()["startPageToken"]
    drive.files().delete(fileId=response["id"]).execute()
    changes = drive.changes().list(pageToken=token).execute()
    assert changes["changes"][0]["removed"] is True


def test_contacts_with_google_api_python_client(google):
    creds = google.credentials(google.sign_in(scopes=("openid", "profile", "https://www.googleapis.com/auth/contacts")))
    people = google.build("people", "v1", credentials=creds)
    assert people.people().get(resourceName="people/me", personFields="names").execute()["names"][0]["displayName"] == "Alice Example"
    first = people.people().connections().list(resourceName="people/me", personFields="names", requestSyncToken=True).execute()
    created = people.people().createContact(body={"names": [{"givenName": "Katherine", "familyName": "Johnson"}]}).execute()
    delta = people.people().connections().list(resourceName="people/me", personFields="names", syncToken=first["nextSyncToken"]).execute()
    assert [p["resourceName"] for p in delta["connections"]] == [created["resourceName"]]
    google.next_scenario(Scenario.CONTACTS_SYNC_TOKEN_EXPIRED)
    with pytest.raises(HttpError) as err:
        people.people().connections().list(resourceName="people/me", personFields="names", syncToken=delta["nextSyncToken"]).execute()
    assert err.value.resp.status == 400 and "EXPIRED_SYNC_TOKEN" in err.value.content.decode()


def test_agent_instructions_ship_and_name_every_scenario():
    import subprocess
    import sys

    out = subprocess.run([sys.executable, "-m", "oauthbox", "agents"], capture_output=True, text=True, check=True).stdout
    assert out.startswith("# oauthbox: instructions for AI agents")
    missing = [s for s in SCENARIOS if f"`{s}`" not in out]
    assert not missing, missing
    for helper in ("next_scenario", "advance_time", "intercept", "approve_device", "add_service_account", "gsi_credential", "routeGoogle"):
        assert helper in out
