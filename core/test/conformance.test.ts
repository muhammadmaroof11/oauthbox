// Google's own Node libraries against the simulator, through the oauthbox/testing helper.
import { beforeAll, afterAll, beforeEach, describe, expect, it } from "vitest";
import { OAuth2Client } from "google-auth-library";
import { google as googleapis } from "googleapis";
import { useGoogleMock } from "../src/testing.js";
import { DEFAULT_CLIENT, Scenario } from "../src/index.js";

const google = useGoogleMock({}, { beforeAll, afterAll, beforeEach });
const SCOPES = ["openid", "email", "profile", "https://www.googleapis.com/auth/gmail.modify", "https://www.googleapis.com/auth/calendar"];

function client(tokens: Record<string, any>) {
  const c = new OAuth2Client({ clientId: DEFAULT_CLIENT.clientId, clientSecret: DEFAULT_CLIENT.clientSecret, endpoints: google.endpoints });
  c.setCredentials(tokens);
  return c;
}

describe("google-auth-library", () => {
  it("verifyIdToken accepts the ID token", async () => {
    const tokens = await google.signIn({ scopes: SCOPES, nonce: "n1" });
    const ticket = await client(tokens).verifyIdToken({ idToken: tokens.id_token, audience: DEFAULT_CLIENT.clientId });
    expect(ticket.getPayload()).toMatchObject({ iss: "https://accounts.google.com", email: "alice@gmail.com", nonce: "n1" });
  });

  it.each([Scenario.ID_TOKEN_EXPIRED, Scenario.ID_TOKEN_WRONG_AUD, Scenario.ID_TOKEN_BAD_SIGNATURE])("verifyIdToken rejects %s", async (scenario) => {
    const tokens = await google.signIn({ scopes: SCOPES, scenario });
    await expect(client(tokens).verifyIdToken({ idToken: tokens.id_token, audience: DEFAULT_CLIENT.clientId })).rejects.toThrow();
  });

  it("exchanges a code with getToken", async () => {
    const c = new OAuth2Client({ ...DEFAULT_CLIENT, endpoints: google.endpoints, redirectUri: DEFAULT_CLIENT.redirectUri });
    const url = c.generateAuthUrl({ access_type: "offline", scope: SCOPES, login_hint: "bob" });
    const back = new URL((await fetch(`${url}&scenario=success`, { redirect: "manual" })).headers.get("location")!);
    const { tokens } = await c.getToken(back.searchParams.get("code")!);
    expect(tokens.refresh_token).toMatch(/^1\/\//);
  });

  it("refreshes an expired token on a 401, and fails cleanly after revocation", async () => {
    const c = client(await google.signIn({ scopes: SCOPES }));
    const gmail = googleapis.gmail({ version: "v1", auth: c, rootUrl: google.rootUrl });
    await google.advanceTime(3600);
    expect((await gmail.users.getProfile({ userId: "me" })).data.emailAddress).toBe("alice@gmail.com");
    // Once it knows expiry_date, google-auth-library no longer refreshes on a 401 (unless forceRefreshOnFailure).
    await google.nextScenario(Scenario.REVOKED_IN_GOOGLE_SETTINGS);
    await expect(gmail.users.getProfile({ userId: "me" })).rejects.toMatchObject({ status: 401 });
    await expect(c.refreshAccessToken()).rejects.toThrow(/invalid_grant/);
  });
});

describe("googleapis", () => {
  it("Gmail: labels, and a rate limit surfaces as a 429", async () => {
    const gmail = googleapis.gmail({ version: "v1", auth: client(await google.signIn({ scopes: SCOPES })), rootUrl: google.rootUrl });
    expect((await gmail.users.labels.list({ userId: "me" })).data.labels!.map((l) => l.id)).toContain("INBOX");
    await google.nextScenario(Scenario.GMAIL_RATE_LIMITED);
    await expect(gmail.users.messages.list({ userId: "me" }, { retry: false })).rejects.toMatchObject({ status: 429 });
  });

  it("Calendar: incremental sync, then 410 on an expired sync token", async () => {
    const cal = googleapis.calendar({ version: "v3", auth: client(await google.signIn({ scopes: SCOPES })), rootUrl: google.rootUrl });
    const first = await cal.events.list({ calendarId: "primary" });
    await cal.events.insert({ calendarId: "primary", requestBody: { summary: "Demo", start: { dateTime: "2030-02-01T10:00:00Z" }, end: { dateTime: "2030-02-01T11:00:00Z" } } });
    const delta = await cal.events.list({ calendarId: "primary", syncToken: first.data.nextSyncToken! });
    expect(delta.data.items!.map((e) => e.summary)).toEqual(["Demo"]);
    await google.nextScenario(Scenario.CALENDAR_SYNC_TOKEN_EXPIRED);
    await expect(cal.events.list({ calendarId: "primary", syncToken: delta.data.nextSyncToken! })).rejects.toMatchObject({ status: 410 });
  });
});

describe("service accounts with google-auth-library", () => {
  it("gets a token, uses Calendar as itself, Gmail only through delegation, and ID tokens", async () => {
    const { JWT } = await import("google-auth-library");
    const key = await google.addServiceAccount({ client_email: "robot@demo-project.iam.gserviceaccount.com", domain_wide_delegation: true });
    // google-auth-library always posts service-account JWTs to Google's real token URL; intercept() reroutes Google hosts here.
    const restore = google.intercept();
    try {
      const scopes = ["https://www.googleapis.com/auth/calendar", "https://www.googleapis.com/auth/gmail.readonly"];
      const asItself = new JWT({ email: key.client_email, key: key.private_key, scopes });
      expect((await asItself.getAccessToken()).token).toMatch(/^ya29\./);
      const cal = googleapis.calendar({ version: "v3", auth: asItself }); // no rootUrl: intercept() covers it
      expect((await cal.calendarList.list()).status).toBe(200);
      const gmailAsItself = googleapis.gmail({ version: "v1", auth: asItself });
      await expect(gmailAsItself.users.getProfile({ userId: "me" })).rejects.toMatchObject({ status: 400 });

      const asAlice = new JWT({ email: key.client_email, key: key.private_key, scopes, subject: "alice@gmail.com" });
      const gmail = googleapis.gmail({ version: "v1", auth: asAlice });
      expect((await gmail.users.getProfile({ userId: "me" })).data.emailAddress).toBe("alice@gmail.com");

      const idToken = await asItself.fetchIdToken("https://my-service.run.app");
      const verified = await new OAuth2Client({ endpoints: google.endpoints }).verifyIdToken({ idToken, audience: "https://my-service.run.app" });
      expect(verified.getPayload()?.email).toBe(key.client_email);
    } finally {
      restore();
    }
  });

  it("refuses delegation when it is not enabled, and a JWT signed by another key", async () => {
    const { JWT } = await import("google-auth-library");
    const key = await google.addServiceAccount({ client_email: "plain@demo-project.iam.gserviceaccount.com" });
    const restore = google.intercept();
    try {
      const scopes = ["https://www.googleapis.com/auth/gmail.readonly"];
      await expect(new JWT({ email: key.client_email, key: key.private_key, scopes, subject: "alice@gmail.com" }).getAccessToken()).rejects.toThrow(/unauthorized_client/);
      const other = await google.addServiceAccount({ client_email: "other@demo-project.iam.gserviceaccount.com" });
      await expect(new JWT({ email: key.client_email, key: other.private_key, scopes }).getAccessToken()).rejects.toThrow(/Invalid JWT Signature/);
    } finally {
      restore();
    }
  });
});

describe("routeGoogle", () => {
  it("fulfils Playwright routes for Google hosts from the simulator", async () => {
    let pattern: RegExp | undefined, handler: ((route: any) => Promise<void>) | undefined;
    await google.routeGoogle({ route: async (p, h) => { pattern = p; handler = h; } });
    expect(pattern!.test("https://accounts.google.com/gsi/client")).toBe(true);
    expect(pattern!.test("https://gmail.googleapis.com/gmail/v1/users/me/profile")).toBe(true);
    expect(pattern!.test("https://example.com/")).toBe(false);
    let fulfilled: any;
    await handler!({
      request: () => ({ url: () => "https://accounts.google.com/gsi/client", method: () => "GET", headers: () => ({}), postDataBuffer: () => null }),
      fulfill: async (r: any) => { fulfilled = r; },
    });
    expect(fulfilled.status).toBe(200);
    expect(fulfilled.body.toString()).toContain("google.accounts");
  });
});

describe("googleapis Drive", () => {
  it("creates with media, lists with q, downloads, and follows changes", async () => {
    const { Readable } = await import("node:stream");
    const drive = googleapis.drive({ version: "v3", auth: client(await google.signIn({ scopes: ["openid", "https://www.googleapis.com/auth/drive"] })), rootUrl: google.rootUrl });
    const start = (await drive.changes.getStartPageToken()).data.startPageToken!;
    const created = await drive.files.create({ requestBody: { name: "photo.png" }, media: { mimeType: "image/png", body: Readable.from(Buffer.from("PNGDATA")) }, fields: "id,size" });
    expect(created.data.size).toBe("7");
    const list = await drive.files.list({ q: "name = 'photo.png' and trashed = false", fields: "files(id)" });
    expect(list.data.files).toEqual([{ id: created.data.id }]);
    const content = await drive.files.get({ fileId: created.data.id!, alt: "media" }, { responseType: "text" });
    expect(content.data).toBe("PNGDATA");
    const changes = await drive.changes.list({ pageToken: start });
    expect(changes.data.changes!.map((c) => c.fileId)).toContain(created.data.id);
    await expect(drive.files.get({ fileId: "missing" })).rejects.toMatchObject({ status: 404 });
  });
});

describe("googleapis People", () => {
  it("creates and searches contacts", async () => {
    const people = googleapis.people({ version: "v1", auth: client(await google.signIn({ scopes: ["openid", "https://www.googleapis.com/auth/contacts"] })), rootUrl: google.rootUrl });
    await people.people.createContact({ requestBody: { names: [{ givenName: "Margaret", familyName: "Hamilton" }], emailAddresses: [{ value: "mh@apollo.test" }] } });
    const found = await people.people.searchContacts({ query: "marg", readMask: "emailAddresses" });
    expect(found.data.results![0]!.person!.emailAddresses![0]!.value).toBe("mh@apollo.test");
    const conns = await people.people.connections.list({ resourceName: "people/me", personFields: "names" });
    expect(conns.data.totalItems).toBe(1);
  });
});
