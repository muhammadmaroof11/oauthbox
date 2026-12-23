import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createRemoteJWKSet, jwtVerify, decodeJwt } from "jose";
import { startGoogleMock, type RunningMock } from "../src/index.js";

let sim: RunningMock;
const CLIENT = { client_id: "app.apps.googleusercontent.com", client_secret: "GOCSPX-test", redirect_uris: ["http://localhost:3000/cb"] };
const GMAIL = "https://www.googleapis.com/auth/gmail.readonly";
const CAL = "https://www.googleapis.com/auth/calendar";

beforeAll(async () => {
  sim = await startGoogleMock({ seed: { clients: [CLIENT] } });
});
afterAll(() => sim.stop());
beforeEach(() => fetch(`${sim.url}/__mock/reset`, { method: "POST" }));

const post = (path: string, body: Record<string, string>, headers: Record<string, string> = {}) =>
  fetch(sim.url + path, { method: "POST", body: new URLSearchParams(body), headers });
const control = (path: string, body: unknown) =>
  fetch(`${sim.url}/__mock${path}`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });

async function authorize(o: { user?: string; scenario?: string; scope?: string; access_type?: string; nonce?: string; prompt?: string } = {}) {
  const q = new URLSearchParams({
    client_id: CLIENT.client_id,
    redirect_uri: CLIENT.redirect_uris[0]!,
    response_type: "code",
    scope: o.scope ?? `openid email profile ${GMAIL} ${CAL}`,
    state: "xyz",
    login_hint: o.user ?? "alice",
    scenario: o.scenario ?? "success",
    access_type: o.access_type ?? "offline",
    ...(o.nonce ? { nonce: o.nonce } : {}),
    ...(o.prompt ? { prompt: o.prompt } : {}),
  });
  const res = await fetch(`${sim.url}/o/oauth2/v2/auth?${q}`, { redirect: "manual" });
  return new URL(res.headers.get("location") ?? `${sim.url}/no-redirect?status=${res.status}`);
}

async function exchange(code: string) {
  const res = await post("/token", { grant_type: "authorization_code", code, redirect_uri: CLIENT.redirect_uris[0]!, client_id: CLIENT.client_id, client_secret: CLIENT.client_secret });
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

async function login(o: Parameters<typeof authorize>[0] = {}) {
  const back = await authorize(o);
  return (await exchange(back.searchParams.get("code")!)).json;
}

const api = (path: string, token: string, init: RequestInit = {}) =>
  fetch(sim.url + path, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init.headers ?? {}) } });

describe("sign-in", () => {
  it("serves a Google-shaped discovery document", async () => {
    const d = (await (await fetch(`${sim.url}/.well-known/openid-configuration`)).json()) as Record<string, any>;
    expect(d.issuer).toBe("https://accounts.google.com");
    expect(d.token_endpoint).toBe(`${sim.url}/token`);
    expect(d.jwks_uri).toBe(`${sim.url}/oauth2/v3/certs`);
  });

  it("issues Google-shaped tokens and a verifiable ID token", async () => {
    const back = await authorize({ nonce: "n-1" });
    expect(back.searchParams.get("state")).toBe("xyz");
    expect(back.searchParams.get("iss")).toBe("https://accounts.google.com");
    expect(back.searchParams.get("scope")).toContain("openid");
    const { status, json } = await exchange(back.searchParams.get("code")!);
    expect(status).toBe(200);
    expect(json.access_token).toMatch(/^ya29\./);
    expect(json.refresh_token).toMatch(/^1\/\//);
    expect(json.expires_in).toBe(3599);
    expect(json.token_type).toBe("Bearer");
    const { payload } = await jwtVerify(json.id_token, createRemoteJWKSet(new URL(`${sim.url}/oauth2/v3/certs`)), {
      issuer: "https://accounts.google.com",
      audience: CLIENT.client_id,
    });
    expect(payload.sub).toMatch(/^\d{21}$/);
    expect(payload).toMatchObject({ azp: CLIENT.client_id, email: "alice@gmail.com", email_verified: true, nonce: "n-1" });
    expect(payload.at_hash).toBeTypeOf("string");
    expect(payload.exp! - payload.iat!).toBe(3600);
  });

  it("rejects a reused code like Google", async () => {
    const code = (await authorize()).searchParams.get("code")!;
    expect((await exchange(code)).status).toBe(200);
    expect(await exchange(code)).toEqual({ status: 400, json: { error: "invalid_grant", error_description: "Bad Request" } });
  });

  it("returns no refresh token for online access or a repeat consent", async () => {
    expect((await login({ access_type: "online" })).refresh_token).toBeUndefined();
    await fetch(`${sim.url}/__mock/reset`, { method: "POST" });
    expect((await login()).refresh_token).toBeDefined();
    expect((await login()).refresh_token).toBeUndefined();
    expect((await login({ prompt: "consent" })).refresh_token).toBeDefined();
  });

  it("refreshes, and revoke really invalidates", async () => {
    const t = await login();
    const r = await post("/token", { grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: CLIENT.client_id, client_secret: CLIENT.client_secret });
    const fresh = (await r.json()) as Record<string, any>;
    expect(fresh.access_token).toMatch(/^ya29\./);
    expect(fresh.id_token).toBeDefined();
    expect((await post("/revoke", { token: t.refresh_token })).status).toBe(200);
    expect((await api("/v1/userinfo", fresh.access_token)).status).toBe(401);
    const again = await post("/token", { grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: CLIENT.client_id, client_secret: CLIENT.client_secret });
    expect(await again.json()).toEqual({ error: "invalid_grant", error_description: "Token has been expired or revoked." });
  });

  it("supports client_secret_basic", async () => {
    const code = (await authorize()).searchParams.get("code")!;
    const basic = Buffer.from(`${CLIENT.client_id}:${CLIENT.client_secret}`).toString("base64");
    const res = await post("/token", { grant_type: "authorization_code", code, redirect_uri: CLIENT.redirect_uris[0]! }, { authorization: `Basic ${basic}` });
    expect(res.status).toBe(200);
  });

  it("shows Google's error page for a redirect_uri mismatch", async () => {
    const q = new URLSearchParams({ client_id: CLIENT.client_id, redirect_uri: "http://evil.test/cb", response_type: "code", scope: "openid" });
    const res = await fetch(`${sim.url}/o/oauth2/v2/auth?${q}`);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('data-error="redirect_uri_mismatch"');
  });

  it("renders a consent page with users and the scenario list", async () => {
    const q = new URLSearchParams({ client_id: CLIENT.client_id, redirect_uri: CLIENT.redirect_uris[0]!, response_type: "code", scope: "openid email" });
    const html = await (await fetch(`${sim.url}/o/oauth2/v2/auth?${q}`)).text();
    expect(html).toContain('data-email="alice@gmail.com"');
    expect(html).toContain('<option value="id_token_expired">');
  });

  it("consent_denied redirects with access_denied", async () => {
    const back = await authorize({ scenario: "consent_denied" });
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("state")).toBe("xyz");
  });

  it("an ID token scenario picked at sign-in applies at the token exchange", async () => {
    const t = await login({ scenario: "id_token_expired" });
    const { exp } = decodeJwt(t.id_token);
    expect(exp!).toBeLessThan(Date.now() / 1000);
  });

  it("partial_scopes grants only the basic scopes", async () => {
    const back = await authorize({ scenario: "partial_scopes" });
    expect(back.searchParams.get("scope")).toBe("openid email profile");
  });

  it("tokeninfo returns every ID token claim as a string", async () => {
    const t = await login();
    const info = (await (await fetch(`${sim.url}/tokeninfo?id_token=${t.id_token}`)).json()) as Record<string, any>;
    expect(info.email_verified).toBe("true");
    expect(info.exp).toMatch(/^\d+$/);
  });

  it("advancing time expires access tokens", async () => {
    const t = await login();
    expect((await api("/gmail/v1/users/me/profile", t.access_token)).status).toBe(200);
    await control("/time", { advance_seconds: 3600 });
    expect((await api("/gmail/v1/users/me/profile", t.access_token)).status).toBe(401);
  });
});

describe("account linking", () => {
  it("google_email_changed keeps sub and changes the email", async () => {
    const a = decodeJwt((await login()).id_token);
    const b = decodeJwt((await login({ scenario: "google_email_changed", prompt: "consent" })).id_token);
    expect(b.sub).toBe(a.sub);
    expect(b.email).toBe("alice.new@gmail.com");
  });

  it("include_granted_scopes merges earlier grants", async () => {
    await login({ scope: `openid email ${GMAIL}` });
    const back = await authorize({ scope: `openid ${CAL}`, scenario: "incremental_consent" });
    expect(back.searchParams.get("scope")!.split(" ").sort()).toEqual(["email", "openid", CAL, GMAIL].sort());
  });

  it("revoked_in_google_settings kills the refresh token", async () => {
    const t = await login();
    await control("/scenario", { name: "revoked_in_google_settings", once: true });
    const r = await post("/token", { grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: CLIENT.client_id, client_secret: CLIENT.client_secret });
    expect(r.status).toBe(400);
  });
});

describe("Gmail", () => {
  it("returns the profile and a queued one-shot rate limit", async () => {
    const t = await login();
    await control("/scenario", { name: "gmail_rate_limited", once: true });
    const limited = await api("/gmail/v1/users/me/messages", t.access_token);
    expect(limited.status).toBe(429);
    expect(((await limited.json()) as any).error.errors[0].reason).toBe("rateLimitExceeded");
    const ok = await api("/gmail/v1/users/me/profile", t.access_token);
    expect(((await ok.json()) as any).emailAddress).toBe("alice@gmail.com");
  });

  it("a one-shot scenario waits for a request it applies to", async () => {
    const t = await login();
    await control("/scenario", { name: "gmail_message_not_found", once: true });
    expect((await api("/gmail/v1/users/me/messages", t.access_token)).status).toBe(200); // list: not affected
    expect((await api("/gmail/v1/users/me/messages/abc", t.access_token)).status).toBe(404);
  });

  it("checks scopes", async () => {
    const t = await login({ scope: "openid email" });
    expect((await api("/gmail/v1/users/me/profile", t.access_token)).status).toBe(403);
  });
});

describe("Calendar", () => {
  it("syncs incrementally with sync tokens, including deletions", async () => {
    const t = await login();
    const first = (await (await api("/calendar/v3/calendars/primary/events", t.access_token)).json()) as any;
    expect(first.nextSyncToken).toBeDefined();
    const created = (await (
      await api("/calendar/v3/calendars/primary/events", t.access_token, {
        method: "POST",
        body: JSON.stringify({ summary: "Standup", start: { dateTime: "2027-01-04T09:00:00Z" }, end: { dateTime: "2027-01-04T09:15:00Z" } }),
      })
    ).json()) as any;
    const patched = (await (
      await api(`/calendar/v3/calendars/primary/events/${created.id}`, t.access_token, { method: "PATCH", body: JSON.stringify({ summary: "Standup (moved)" }) })
    ).json()) as any;
    expect(patched.summary).toBe("Standup (moved)");
    expect(patched.start.dateTime).toBe("2027-01-04T09:00:00Z");
    const delta = (await (await api(`/calendar/v3/calendars/primary/events?syncToken=${first.nextSyncToken}`, t.access_token)).json()) as any;
    expect(delta.items.map((e: any) => e.summary)).toEqual(["Standup (moved)"]);
    await api(`/calendar/v3/calendars/primary/events/${created.id}`, t.access_token, { method: "DELETE" });
    const delta2 = (await (await api(`/calendar/v3/calendars/primary/events?syncToken=${delta.nextSyncToken}`, t.access_token)).json()) as any;
    expect(delta2.items).toEqual([expect.objectContaining({ id: created.id, status: "cancelled" })]);
  });

  it("a sync token from before a reset is gone (410)", async () => {
    const t = await login();
    const first = (await (await api("/calendar/v3/calendars/primary/events", t.access_token)).json()) as any;
    await control("/scenario", { name: "calendar_sync_token_expired", once: true });
    const res = await api(`/calendar/v3/calendars/primary/events?syncToken=${first.nextSyncToken}`, t.access_token);
    expect(res.status).toBe(410);
    expect(((await res.json()) as any).error.errors[0].reason).toBe("fullSyncRequired");
  });
});

describe("control API", () => {
  it("logs requests with the scenario they got", async () => {
    await login({ scenario: "consent_denied" }).catch(() => undefined);
    const { requests } = (await (await fetch(`${sim.url}/__mock/requests`)).json()) as any;
    expect(requests[0]).toMatchObject({ path: "/o/oauth2/v2/auth", status: 302, scenario: "consent_denied" });
  });

  it("rejects unknown scenarios", async () => {
    expect((await control("/scenario", { name: "nope" })).status).toBe(400);
  });
});

describe("certs", () => {
  it("serves /oauth2/v1/certs as X.509 certificates signed by the key, like Google", async () => {
    const { X509Certificate } = await import("node:crypto");
    const pems = (await (await fetch(`${sim.url}/oauth2/v1/certs`)).json()) as Record<string, string>;
    const jwks = (await (await fetch(`${sim.url}/oauth2/v3/certs`)).json()) as { keys: { kid: string }[] };
    expect(Object.keys(pems)).toEqual(jwks.keys.map((k) => k.kid));
    for (const pem of Object.values(pems)) {
      const cert = new X509Certificate(pem);
      expect(cert.verify(cert.publicKey)).toBe(true);
    }
  });
});

describe("desktop apps", () => {
  it("accepts any port on a registered loopback redirect URI", async () => {
    const desktop = await startGoogleMock({ seed: { clients: [{ client_id: "d", client_secret: "s", redirect_uris: ["http://localhost"] }] } });
    try {
      const q = new URLSearchParams({ client_id: "d", redirect_uri: "http://localhost:54321/", response_type: "code", scope: "openid", login_hint: "alice", scenario: "success", state: "st" });
      const back = new URL((await fetch(`${desktop.url}/o/oauth2/v2/auth?${q}`, { redirect: "manual" })).headers.get("location")!);
      expect(back.origin + back.pathname).toBe("http://localhost:54321/");
      expect(back.searchParams.get("state")).toBe("st");
      const t = await fetch(`${desktop.url}/token`, { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code: back.searchParams.get("code")!, client_id: "d", client_secret: "s", redirect_uri: "http://localhost:54321/" }) });
      expect(t.status).toBe(200);
      q.set("redirect_uri", "http://evil.test:54321/");
      expect((await fetch(`${desktop.url}/o/oauth2/v2/auth?${q}`)).status).toBe(400);
    } finally {
      await desktop.stop();
    }
  });
});

describe("error bodies", () => {
  it("answers a bad token on every API with the documented 401 body", async () => {
    for (const path of ["/gmail/v1/users/me/messages", "/calendar/v3/calendars/primary/events", "/gmail/v1/users/me/profile"]) {
      const res = await api(path, "ya29.nope");
      expect(res.status).toBe(401);
      expect(((await res.json()) as any).error.errors[0]).toEqual({
        message: "Invalid Credentials", domain: "global", reason: "authError", locationType: "header", location: "Authorization",
      });
    }
  });
});

describe("emulate compatibility", () => {
  it("reads emulate's seed keys (google:, oauth_clients) and serves v1 tokeninfo", async () => {
    const emu = await startGoogleMock({ seed: { oauth_clients: [{ client_id: "c1", client_secret: "s1", redirect_uris: ["http://app.test/cb"] }], issuer: "self" } as any });
    try {
      const bad = new URLSearchParams({ client_id: "nope", redirect_uri: "http://app.test/cb", response_type: "code", scope: "openid" });
      expect((await fetch(`${emu.url}/o/oauth2/v2/auth?${bad}`)).status).toBe(401);
      const t = await emu.signIn({ clientId: "c1", clientSecret: "s1", redirectUri: "http://app.test/cb", scopes: ["openid", "email"] });
      expect(decodeJwt(t.id_token).iss).toBe(emu.url);
      const info = (await (await fetch(`${emu.url}/oauth2/v1/tokeninfo?access_token=${t.access_token}`)).json()) as any;
      expect(info).toMatchObject({ issued_to: "c1", email: "alice@gmail.com", verified_email: true });
      expect(info.expires_in).toBeTypeOf("number");
    } finally {
      await emu.stop();
    }
  });
});

describe("batch", () => {
  it("answers a Gmail batch request part by part", async () => {
    const t = await login();
    const b = "xyz";
    const body = [
      `--${b}`, "Content-Type: application/http", "Content-ID: <one>", "", "GET /gmail/v1/users/me/profile", "", "",
      `--${b}`, "Content-Type: application/http", "Content-ID: <two>", "", "GET /gmail/v1/users/me/messages/nope", "", "",
      `--${b}--`, "",
    ].join("\r\n");
    const res = await fetch(`${sim.url}/batch/gmail/v1`, { method: "POST", body, headers: { authorization: `Bearer ${t.access_token}`, "content-type": `multipart/mixed; boundary=${b}` } });
    const text = await res.text();
    expect(res.headers.get("content-type")).toMatch(/^multipart\/mixed; boundary=batch_/);
    expect(text).toContain("Content-ID: <response-one>");
    expect(text).toContain("HTTP/1.1 200");
    expect(text).toContain('"emailAddress":"alice@gmail.com"');
    expect(text).toContain("HTTP/1.1 404");
  });
});

describe("Gmail upload URLs", () => {
  it("creates and updates a draft with uploadType=multipart", async () => {
    const t = await login({ scope: "openid email https://www.googleapis.com/auth/gmail.modify" });
    const b = "up";
    const mime = (subject: string) =>
      [`--${b}`, "Content-Type: application/json; charset=UTF-8", "", JSON.stringify({ message: {} }), `--${b}`, "Content-Type: message/rfc822", "",
       `To: bob@acme.test\r\nSubject: ${subject}\r\nContent-Type: text/plain\r\n\r\nHello`, `--${b}--`, ""].join("\r\n");
    const headers = { authorization: `Bearer ${t.access_token}`, "content-type": `multipart/related; boundary=${b}` };
    const created = await fetch(`${sim.url}/upload/gmail/v1/users/me/drafts?uploadType=multipart`, { method: "POST", headers, body: mime("First") });
    expect(created.status).toBe(200);
    const { id } = (await created.json()) as any;
    const updated = await fetch(`${sim.url}/upload/gmail/v1/users/me/drafts/${id}?uploadType=multipart`, { method: "PUT", headers, body: mime("Second") });
    expect(updated.status).toBe(200);
    const draft = (await (await api(`/gmail/v1/users/me/drafts/${id}`, t.access_token)).json()) as any;
    expect(draft.message.payload.headers).toContainEqual({ name: "Subject", value: "Second" });
  });
});

describe("endpoint versions", () => {
  it("accepts every published token URL", async () => {
    for (const path of ["/token", "/o/oauth2/token", "/oauth2/v3/token", "/oauth2/v4/token", "/oauth2/token"]) {
      const code = (await authorize()).searchParams.get("code")!;
      const res = await post(path, { grant_type: "authorization_code", code, redirect_uri: CLIENT.redirect_uris[0]!, client_id: CLIENT.client_id, client_secret: CLIENT.client_secret });
      expect([path, res.status]).toEqual([path, 200]);
    }
  });

  it("answers each userinfo version with its own fields", async () => {
    const t = await login();
    for (const path of ["/v1/userinfo", "/oauth2/v3/userinfo"]) {
      const u = (await (await api(path, t.access_token)).json()) as any;
      expect(u).toMatchObject({ sub: expect.any(String), email_verified: true });
      expect(u.id).toBeUndefined();
    }
    for (const path of ["/oauth2/v1/userinfo", "/oauth2/v2/userinfo", "/userinfo/v2/me"]) {
      const u = (await (await api(path, t.access_token)).json()) as any;
      expect(u).toMatchObject({ id: expect.any(String), verified_email: true, email: "alice@gmail.com" });
      expect(u.sub).toBeUndefined();
    }
  });

  it("answers legacy tokeninfo on v1 and v2, by GET or POST", async () => {
    const t = await login();
    const viaGet = (await (await fetch(`${sim.url}/oauth2/v1/tokeninfo?access_token=${t.access_token}`)).json()) as any;
    const viaPost = (await (await post("/oauth2/v2/tokeninfo", { access_token: t.access_token })).json()) as any;
    for (const info of [viaGet, viaPost]) expect(info).toMatchObject({ issued_to: CLIENT.client_id, user_id: expect.any(String), verified_email: true });
  });
});

describe("implicit flow", () => {
  const implicit = async (response_type: string, extra: Record<string, string> = {}) => {
    const q = new URLSearchParams({ client_id: CLIENT.client_id, redirect_uri: CLIENT.redirect_uris[0]!, response_type, scope: `openid email ${GMAIL}`,
      state: "s1", login_hint: "alice", scenario: "success", ...extra });
    const res = await fetch(`${sim.url}/o/oauth2/v2/auth?${q}`, { redirect: "manual" });
    const loc = res.headers.get("location");
    return { res, back: loc ? new URL(loc) : undefined, frag: new URLSearchParams(loc ? new URL(loc).hash.slice(1) : "") };
  };

  it("returns an access token in the fragment that the APIs accept", async () => {
    const { back, frag } = await implicit("token");
    expect(back!.search).toBe("");
    expect(frag.get("token_type")).toBe("Bearer");
    expect(frag.get("expires_in")).toBe("3599");
    expect(frag.get("state")).toBe("s1");
    expect((await api("/gmail/v1/users/me/profile", frag.get("access_token")!)).status).toBe(200);
  });

  it("returns an ID token with the nonce for id_token and token id_token, and needs a nonce", async () => {
    const both = await implicit("id_token token", { nonce: "n9" });
    const claims = decodeJwt(both.frag.get("id_token")!);
    expect(claims).toMatchObject({ nonce: "n9", aud: CLIENT.client_id });
    expect(claims.at_hash).toBeDefined();
    const idOnly = await implicit("id_token", { nonce: "n9" });
    expect(idOnly.frag.get("access_token")).toBeNull();
    expect(decodeJwt(idOnly.frag.get("id_token")!).at_hash).toBeUndefined();
    expect((await implicit("id_token")).res.status).toBe(400);
  });

  it("puts errors in the fragment", async () => {
    const { frag } = await implicit("token", { scenario: "consent_denied" });
    expect(frag.get("error")).toBe("access_denied");
    expect(frag.get("state")).toBe("s1");
  });
});

describe("device flow", () => {
  const devicePost = (base: string, path: string, body: Record<string, string>) => fetch(base + path, { method: "POST", body: new URLSearchParams(body) });

  it("issues a code, waits for approval, then returns tokens with a refresh token", async () => {
    const dev = await startGoogleMock({ seed: { device_poll_interval: 0 } });
    try {
      const code = (await (await devicePost(dev.url, "/device/code", { client_id: "tv", scope: "openid email" })).json()) as any;
      expect(code).toMatchObject({ verification_url: `${dev.url}/device`, expires_in: 1800, interval: 0, user_code: expect.stringMatching(/^[A-Z]{4}-[A-Z]{4}$/) });
      const poll = () => devicePost(dev.url, "/token", { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: code.device_code, client_id: "tv", client_secret: "x" });
      const pending = await poll();
      expect([pending.status, await pending.json()]).toEqual([428, { error: "authorization_pending", error_description: "Precondition Required" }]);
      await dev.approveDevice(code.user_code, { user: "bob" });
      const done = (await (await poll()).json()) as any;
      expect(done.refresh_token).toMatch(/^1\/\//);
      expect(decodeJwt(done.id_token).email).toBe("bob@acme.test");
      expect((await poll()).status).toBe(400); // single use
    } finally {
      await dev.stop();
    }
  });

  it("answers slow_down, access_denied, expired_token and restricted scopes", async () => {
    const code = (await (await devicePost(sim.url, "/device/code", { client_id: CLIENT.client_id, scope: "openid" })).json()) as any;
    const poll = () => devicePost(sim.url, "/token", { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: code.device_code, client_id: CLIENT.client_id, client_secret: CLIENT.client_secret });
    expect((await poll()).status).toBe(428);
    expect(await (await poll()).json()).toMatchObject({ error: "slow_down" });
    await control("/device", { user_code: code.user_code, deny: true });
    expect(await (await poll()).json()).toMatchObject({ error: "access_denied" });

    const late = (await (await devicePost(sim.url, "/device/code", { client_id: CLIENT.client_id, scope: "openid" })).json()) as any;
    await control("/time", { advance_seconds: 1801 });
    const expired = await devicePost(sim.url, "/token", { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: late.device_code, client_id: CLIENT.client_id, client_secret: CLIENT.client_secret });
    expect(await expired.json()).toMatchObject({ error: "expired_token" });

    expect((await devicePost(sim.url, "/device/code", { client_id: CLIENT.client_id, scope: GMAIL })).status).toBe(400);
    expect((await devicePost(sim.url, "/device/code", { client_id: "unknown", scope: "openid" })).status).toBe(401);
  });

  it("approves from the verification page", async () => {
    const code = (await (await devicePost(sim.url, "/device/code", { client_id: CLIENT.client_id, scope: "openid" })).json()) as any;
    const page = await (await fetch(`${sim.url}/device?user_code=${code.user_code}`)).text();
    expect(page).toContain(`value="${code.user_code}"`);
    const done = await (await devicePost(sim.url, "/device", { user_code: code.user_code, email: "alice@gmail.com" })).text();
    expect(done).toContain("all set");
  });
});

describe("OAuth 2.1 mode", () => {
  it("requires PKCE with S256 and refuses the implicit flow; Google mode allows both", async () => {
    const strict = await startGoogleMock({ seed: { oauth21: true } });
    try {
      const base = { client_id: "c", redirect_uri: "http://localhost:3000/cb", scope: "openid", login_hint: "alice", scenario: "success", state: "s" };
      const go = (url: string, q: Record<string, string>) => fetch(`${url}/o/oauth2/v2/auth?${new URLSearchParams(q)}`, { redirect: "manual" });
      const noPkce = new URL((await go(strict.url, { ...base, response_type: "code" })).headers.get("location")!);
      expect(noPkce.searchParams.get("error")).toBe("invalid_request");
      const plain = new URL((await go(strict.url, { ...base, response_type: "code", code_challenge: "abc", code_challenge_method: "plain" })).headers.get("location")!);
      expect(plain.searchParams.get("error")).toBe("invalid_request");
      expect((await go(strict.url, { ...base, response_type: "token" })).status).toBe(400);
      expect((await strict.signIn()).access_token).toMatch(/^ya29\./); // signIn uses S256
      const d = (await (await fetch(`${strict.url}/.well-known/openid-configuration`)).json()) as any;
      expect(d.code_challenge_methods_supported).toEqual(["S256"]);
      const google = { ...base, client_id: CLIENT.client_id, redirect_uri: CLIENT.redirect_uris[0]!, response_type: "code" };
      expect(new URL((await go(sim.url, google)).headers.get("location")!).searchParams.get("code")).toBeTruthy();
    } finally {
      await strict.stop();
    }
  });
});

describe("access_token query parameter", () => {
  it("is accepted like the Authorization header, on our routes and emulate's", async () => {
    const t = await login();
    expect(((await (await fetch(`${sim.url}/oauth2/v3/userinfo?access_token=${t.access_token}`)).json()) as any).email).toBe("alice@gmail.com");
    expect((await fetch(`${sim.url}/gmail/v1/users/me/labels?access_token=${t.access_token}`)).status).toBe(200);
    expect((await fetch(`${sim.url}/gmail/v1/users/me/labels?access_token=nope`)).status).toBe(401);
  });
});

describe("Google Identity Services", () => {
  const gsi = (path: string, body: Record<string, string>) =>
    fetch(`${sim.url}/gsi/${path}`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });

  it("serves a client script that knows the simulator's URL", async () => {
    const res = await fetch(`${sim.url}/gsi/client`);
    expect(res.headers.get("content-type")).toMatch(/javascript/);
    expect(await res.text()).toContain(JSON.stringify(sim.url));
  });

  it("issues a button credential: a verifiable ID token with nonce, nbf and jti", async () => {
    const r = (await (await gsi("credential", { client_id: CLIENT.client_id, email: "bob@acme.test", nonce: "n1", select_by: "btn" })).json()) as any;
    expect(r.select_by).toBe("btn");
    const { payload } = await jwtVerify(r.credential, createRemoteJWKSet(new URL(`${sim.url}/oauth2/v3/certs`)), { issuer: "https://accounts.google.com", audience: CLIENT.client_id });
    expect(payload).toMatchObject({ email: "bob@acme.test", hd: "acme.test", nonce: "n1", azp: CLIENT.client_id, nbf: expect.any(Number), jti: expect.any(String) });
    expect(payload.at_hash).toBeUndefined();
  });

  it("applies scenarios to the credential", async () => {
    const expired = (await (await gsi("credential", { client_id: CLIENT.client_id, email: "alice", scenario: "id_token_expired" })).json()) as any;
    expect(decodeJwt(expired.credential).exp!).toBeLessThan(Date.now() / 1000);
    expect((await gsi("credential", { client_id: CLIENT.client_id, email: "alice", scenario: "consent_denied" })).status).toBe(403);
    expect((await gsi("credential", { client_id: "unknown", email: "alice" })).status).toBe(400);
  });

  it("token client: an access token the APIs accept", async () => {
    const r = (await (await gsi("token", { client_id: CLIENT.client_id, email: "alice", scope: GMAIL })).json()) as any;
    expect(r).toMatchObject({ token_type: "Bearer", expires_in: 3599, scope: GMAIL });
    expect((await api("/gmail/v1/users/me/profile", r.access_token)).status).toBe(200);
  });

  it("code client: a code exchanged with redirect_uri=postmessage, with a refresh token on first consent", async () => {
    const { code } = (await (await gsi("code", { client_id: CLIENT.client_id, email: "alice", scope: `openid email ${CAL}` })).json()) as any;
    const t = await post("/token", { grant_type: "authorization_code", code, redirect_uri: "postmessage", client_id: CLIENT.client_id, client_secret: CLIENT.client_secret });
    const json = (await t.json()) as any;
    expect(json.refresh_token).toMatch(/^1\/\//);
    expect(decodeJwt(json.id_token).email).toBe("alice@gmail.com");
  });
});

describe("Drive", () => {
  const DRIVE = "https://www.googleapis.com/auth/drive";
  const drive = async () => (await login({ scope: `openid email ${DRIVE}` })).access_token as string;
  const j = (t: string, path: string, init: RequestInit = {}) => api(path, t, init).then(async (r) => ({ status: r.status, body: r.status === 204 ? null : ((await r.json()) as any), headers: r.headers }));
  const multipart = (meta: object, content: string, type = "text/plain") => {
    const b = "mp";
    return { body: [`--${b}`, "Content-Type: application/json; charset=UTF-8", "", JSON.stringify(meta), `--${b}`, `Content-Type: ${type}`, "", content, `--${b}--`, ""].join("\r\n"), type: `multipart/related; boundary=${b}` };
  };

  it("creates with a multipart upload, returns default or chosen fields, downloads content", async () => {
    const t = await drive();
    const m = multipart({ name: "notes.txt" }, "hello drive");
    const created = await j(t, "/upload/drive/v3/files?uploadType=multipart", { method: "POST", body: m.body, headers: { "content-type": m.type } });
    expect(created.body).toEqual({ kind: "drive#file", id: expect.any(String), name: "notes.txt", mimeType: "text/plain" });
    const full = await j(t, `/drive/v3/files/${created.body.id}?fields=id,size,parents,owners(emailAddress)`);
    expect(full.body).toEqual({ id: created.body.id, size: "11", parents: ["root"], owners: [{ emailAddress: "alice@gmail.com" }] });
    expect(await (await api(`/drive/v3/files/${created.body.id}?alt=media`, t)).text()).toBe("hello drive");
  });

  it("searches with Google's query syntax and pages results", async () => {
    const t = await drive();
    const folder = (await j(t, "/drive/v3/files", { method: "POST", body: JSON.stringify({ name: "Reports", mimeType: "application/vnd.google-apps.folder" }) })).body;
    for (const name of ["Q1 report", "Q2 report", "budget"]) {
      await j(t, "/drive/v3/files", { method: "POST", body: JSON.stringify({ name, parents: [folder.id], mimeType: "text/plain" }) });
    }
    const q = encodeURIComponent(`'${folder.id}' in parents and name contains 'report' and trashed = false and mimeType != 'application/vnd.google-apps.folder'`);
    const found = await j(t, `/drive/v3/files?q=${q}&orderBy=name&pageSize=1&fields=nextPageToken,files(name)`);
    expect(found.body).toEqual({ nextPageToken: "1", files: [{ name: "Q1 report" }] });
    const bad = await j(t, `/drive/v3/files?q=${encodeURIComponent("name ~ 'x'")}`);
    expect(bad.status).toBe(400);
    expect(bad.body.error.errors[0]).toMatchObject({ reason: "invalid", location: "q" });
  });

  it("updates content, copies, trashes, empties the trash, deletes folders with their contents", async () => {
    const t = await drive();
    const f = (await j(t, "/drive/v3/files", { method: "POST", body: JSON.stringify({ name: "a.txt", mimeType: "text/plain" }) })).body;
    await api(`/upload/drive/v3/files/${f.id}?uploadType=media`, t, { method: "PATCH", body: "v2", headers: { "content-type": "text/plain" } });
    expect(await (await api(`/drive/v3/files/${f.id}?alt=media`, t)).text()).toBe("v2");
    const copy = (await j(t, `/drive/v3/files/${f.id}/copy?fields=name`, { method: "POST", body: "{}" })).body;
    expect(copy.name).toBe("Copy of a.txt");
    await j(t, `/drive/v3/files/${f.id}`, { method: "PATCH", body: JSON.stringify({ trashed: true }) });
    expect((await j(t, `/drive/v3/files?q=${encodeURIComponent("trashed = true")}`)).body.files).toHaveLength(1);
    expect((await api("/drive/v3/files/trash", t, { method: "DELETE" })).status).toBe(204);
    const gone = await j(t, `/drive/v3/files/${f.id}`);
    expect(gone.status).toBe(404);
    expect(gone.body.error).toMatchObject({ code: 404, message: `File not found: ${f.id}.` });

    const dir = (await j(t, "/drive/v3/files", { method: "POST", body: JSON.stringify({ name: "d", mimeType: "application/vnd.google-apps.folder" }) })).body;
    const inner = (await j(t, "/drive/v3/files", { method: "POST", body: JSON.stringify({ name: "in", parents: [dir.id] }) })).body;
    expect((await api(`/drive/v3/files/${dir.id}`, t, { method: "DELETE" })).status).toBe(204);
    expect((await j(t, `/drive/v3/files/${inner.id}`)).status).toBe(404);
  });

  it("resumable upload in chunks, with 308 Resume Incomplete in between", async () => {
    const t = await drive();
    const start = await api("/upload/drive/v3/files?uploadType=resumable", t, { method: "POST", body: JSON.stringify({ name: "big.bin" }), headers: { "x-upload-content-type": "application/octet-stream", "x-upload-content-length": "10" } });
    expect(start.status).toBe(200);
    const session = start.headers.get("location")!;
    expect(session).toContain("upload_id=");
    const first = await fetch(session, { method: "PUT", body: "01234", headers: { "content-range": "bytes 0-4/10" } });
    expect([first.status, first.headers.get("range")]).toEqual([308, "bytes=0-4"]);
    const status = await fetch(session, { method: "PUT", headers: { "content-range": "bytes */10" } });
    expect(status.status).toBe(308);
    const last = await fetch(session, { method: "PUT", body: "56789", headers: { "content-range": "bytes 5-9/10" } });
    const file = (await last.json()) as any;
    expect(await (await api(`/drive/v3/files/${file.id}?alt=media`, t)).text()).toBe("0123456789");
  });

  it("changes feed: a start token, then creates, updates and removals", async () => {
    const t = await drive();
    const { startPageToken } = (await j(t, "/drive/v3/changes/startPageToken")).body;
    const f = (await j(t, "/drive/v3/files", { method: "POST", body: JSON.stringify({ name: "watched" }) })).body;
    await api(`/drive/v3/files/${f.id}`, t, { method: "DELETE" });
    const list = (await j(t, `/drive/v3/changes?pageToken=${startPageToken}`)).body;
    expect(list.kind).toBe("drive#changeList");
    expect(list.changes.map((c: any) => [c.fileId, c.removed])).toEqual([[f.id, true], [f.id, true]]);
    expect(Number(list.newStartPageToken)).toBeGreaterThan(Number(startPageToken));
    expect((await j(t, `/drive/v3/changes?pageToken=${list.newStartPageToken}`)).body.changes).toEqual([]);
  });

  it("shares files with permissions, and about needs fields", async () => {
    const t = await drive();
    const f = (await j(t, "/drive/v3/files", { method: "POST", body: JSON.stringify({ name: "shared" }) })).body;
    const p = (await j(t, `/drive/v3/files/${f.id}/permissions`, { method: "POST", body: JSON.stringify({ type: "user", role: "writer", emailAddress: "bob@acme.test" }) })).body;
    expect(p).toEqual({ kind: "drive#permission", id: expect.any(String), type: "user", role: "writer" });
    expect((await j(t, `/drive/v3/files/${f.id}/permissions`, { method: "POST", body: JSON.stringify({ type: "user", role: "boss", emailAddress: "x@y" }) })).status).toBe(400);
    const writers = await j(t, `/drive/v3/files?q=${encodeURIComponent("'bob@acme.test' in writers")}&fields=files(name)`);
    expect(writers.body.files).toEqual([{ name: "shared" }]);
    expect((await j(t, "/drive/v3/about")).status).toBe(400);
    const about = (await j(t, "/drive/v3/about?fields=user(emailAddress),storageQuota")).body;
    expect(about.user.emailAddress).toBe("alice@gmail.com");
    expect(about.storageQuota.limit).toBe(String(15 * 1024 ** 3));
  });

  it("checks Drive scopes", async () => {
    const t = (await login({ scope: "openid email" })).access_token;
    expect((await api("/drive/v3/files", t)).status).toBe(403);
  });
});

describe("Drive scenarios", () => {
  it("rate limit, storage quota on uploads only, and file not found", async () => {
    const t = (await login({ scope: "openid https://www.googleapis.com/auth/drive" })).access_token;
    await control("/scenario", { name: "drive_storage_quota_exceeded", once: true });
    expect((await api("/drive/v3/files", t)).status).toBe(200); // a list is not an upload: still queued
    const full = await api("/drive/v3/files", t, { method: "POST", body: JSON.stringify({ name: "x" }) });
    expect([full.status, ((await full.json()) as any).error.errors[0].reason]).toEqual([403, "storageQuotaExceeded"]);
    await control("/scenario", { name: "drive_rate_limited", once: true });
    expect(((await (await api("/drive/v3/files", t)).json()) as any).error.errors[0]).toMatchObject({ reason: "userRateLimitExceeded", domain: "usageLimits" });
    const f = (await (await api("/drive/v3/files", t, { method: "POST", body: JSON.stringify({ name: "y" }) })).json()) as any;
    await control("/scenario", { name: "drive_file_not_found", once: true });
    expect((await api(`/drive/v3/files/${f.id}`, t)).status).toBe(404);
    expect((await api(`/drive/v3/files/${f.id}`, t)).status).toBe(200);
  });
});

describe("People API (Contacts)", () => {
  const CONTACTS = "https://www.googleapis.com/auth/contacts";
  const j = (t: string, path: string, init: RequestInit = {}) => api(path, t, init).then(async (r) => ({ status: r.status, body: (await r.json()) as any }));

  it("people/me returns the signed-in profile", async () => {
    const t = (await login({ scope: "openid email profile" })).access_token;
    const me = (await j(t, "/v1/people/me?personFields=names,emailAddresses")).body;
    expect(me.resourceName).toMatch(/^people\/\d{21}$/);
    expect(me.names[0]).toMatchObject({ displayName: "Alice Example", metadata: { primary: true, source: { type: "PROFILE" } } });
    expect(me.emailAddresses[0].value).toBe("alice@gmail.com");
    const noMask = await j(t, "/v1/people/me");
    expect([noMask.status, noMask.body.error.status]).toEqual([400, "INVALID_ARGUMENT"]);
  });

  it("creates, reads, updates with etag checks, searches and deletes contacts", async () => {
    const t = (await login({ scope: `openid ${CONTACTS}` })).access_token;
    const created = (await j(t, "/v1/people:createContact", { method: "POST", body: JSON.stringify({ names: [{ givenName: "Grace", familyName: "Hopper" }], emailAddresses: [{ value: "grace@navy.test" }] }) })).body;
    expect(created).toMatchObject({ resourceName: expect.stringMatching(/^people\/c\d+$/), names: [{ displayName: "Grace Hopper" }] });
    const got = (await j(t, `/v1/${created.resourceName}?personFields=names,metadata`)).body;
    expect(got.metadata.sources[0]).toMatchObject({ type: "CONTACT", etag: created.etag });

    const stale = await j(t, `/v1/${created.resourceName}:updateContact?updatePersonFields=names`, { method: "PATCH", body: JSON.stringify({ etag: "%old", names: [{ givenName: "G" }] }) });
    expect([stale.status, stale.body.error.status]).toEqual([400, "FAILED_PRECONDITION"]);
    const updated = (await j(t, `/v1/${created.resourceName}:updateContact?updatePersonFields=phoneNumbers`, { method: "PATCH", body: JSON.stringify({ etag: created.etag, phoneNumbers: [{ value: "+1 555 0100" }] }) })).body;
    expect(updated.phoneNumbers[0].value).toBe("+1 555 0100");
    expect(updated.names[0].displayName).toBe("Grace Hopper"); // fields not in updatePersonFields stay
    expect(updated.etag).not.toBe(created.etag);

    expect((await j(t, "/v1/people:searchContacts?query=&readMask=names")).body).toEqual({}); // warmup
    const found = (await j(t, "/v1/people:searchContacts?query=hop&readMask=names,emailAddresses")).body;
    expect(found.results[0].person.emailAddresses[0].value).toBe("grace@navy.test");
    const batch = (await j(t, `/v1/people:batchGet?resourceNames=${created.resourceName}&resourceNames=people/c0&personFields=names`)).body;
    expect(batch.responses.map((r: any) => r.httpStatusCode)).toEqual([200, 404]);

    expect((await j(t, `/v1/${created.resourceName}:deleteContact`, { method: "DELETE" })).body).toEqual({});
    expect((await j(t, `/v1/${created.resourceName}?personFields=names`)).status).toBe(404);
  });

  it("lists connections with sync tokens, including deletions, and refuses old tokens", async () => {
    const t = (await login({ scope: `openid ${CONTACTS}` })).access_token;
    const first = (await j(t, "/v1/people/me/connections?personFields=names&requestSyncToken=true")).body;
    expect(first.nextSyncToken).toBeDefined();
    const c1 = (await j(t, "/v1/people:createContact", { method: "POST", body: JSON.stringify({ names: [{ givenName: "Ada" }] }) })).body;
    await j(t, `/v1/${c1.resourceName}:deleteContact`, { method: "DELETE" });
    const delta = (await j(t, `/v1/people/me/connections?personFields=names&syncToken=${first.nextSyncToken}`)).body;
    expect(delta.connections).toEqual([{ resourceName: c1.resourceName, etag: expect.any(String), metadata: { deleted: true } }]);
    await control("/reset", {});
    const t2 = (await login({ scope: `openid ${CONTACTS}` })).access_token;
    const old = await j(t2, `/v1/people/me/connections?personFields=names&syncToken=${delta.nextSyncToken}`);
    expect(old.body.error.details[0].reason).toBe("EXPIRED_SYNC_TOKEN");
  });

  it("otherContacts lists Gmail correspondents that are not contacts", async () => {
    const t = (await login({ scope: `openid https://www.googleapis.com/auth/contacts.other.readonly https://www.googleapis.com/auth/gmail.modify` })).access_token;
    await api("/gmail/v1/users/me/messages", t, { method: "POST", body: JSON.stringify({ from: "Linus <linus@kernel.test>", to: "alice@gmail.com", subject: "hi", body_text: "x" }) });
    const other = (await j(t, "/v1/otherContacts?readMask=names,emailAddresses")).body;
    expect(other.otherContacts).toContainEqual(expect.objectContaining({ emailAddresses: [expect.objectContaining({ value: "linus@kernel.test" })], names: [expect.objectContaining({ displayName: "Linus" })] }));
  });
});

describe("strict Gmail input", () => {
  const MODIFY = "https://www.googleapis.com/auth/gmail.modify";
  const j = (t: string, path: string, init: RequestInit = {}) => api(path, t, init).then(async (r) => ({ status: r.status, body: (await r.json().catch(() => null)) as any }));

  it("rejects page sizes over 500, unknown formats, and q with only the metadata scope", async () => {
    const t = (await login({ scope: `openid ${MODIFY}` })).access_token;
    expect((await j(t, "/gmail/v1/users/me/messages?maxResults=501")).status).toBe(400);
    expect((await j(t, "/gmail/v1/users/me/messages?maxResults=500")).status).toBe(200);
    expect((await j(t, "/gmail/v1/users/me/messages/x?format=pretty")).status).toBe(400);
    const meta = (await login({ scope: "openid https://www.googleapis.com/auth/gmail.metadata" })).access_token;
    expect((await j(meta, "/gmail/v1/users/me/messages?q=from:bob")).status).toBe(403);
  });

  it("checks label ids on modify, batch limits, and label names", async () => {
    const t = (await login({ scope: `openid ${MODIFY}` })).access_token;
    const msg = (await j(t, "/gmail/v1/users/me/messages", { method: "POST", body: JSON.stringify({ to: "alice@gmail.com", from: "x@y.test", subject: "s", body_text: "b" }) })).body;
    const bad = await j(t, `/gmail/v1/users/me/messages/${msg.id}/modify`, { method: "POST", body: JSON.stringify({ addLabelIds: ["Label_nope"] }) });
    expect([bad.status, bad.body.error.message]).toEqual([400, "Invalid label: Label_nope"]);
    expect((await j(t, `/gmail/v1/users/me/messages/${msg.id}/modify`, { method: "POST", body: JSON.stringify({ addLabelIds: ["STARRED"] }) })).status).toBe(200);
    expect((await j(t, "/gmail/v1/users/me/messages/batchModify", { method: "POST", body: JSON.stringify({ ids: [] }) })).body.error.errors[0].reason).toBe("required");
    expect((await j(t, "/gmail/v1/users/me/messages/batchDelete", { method: "POST", body: JSON.stringify({ ids: Array.from({ length: 1001 }, (_, i) => `m${i}`) }) })).status).toBe(400);
    expect((await j(t, "/gmail/v1/users/me/labels", { method: "POST", body: JSON.stringify({ name: "Work" }) })).status).toBe(200);
    expect((await j(t, "/gmail/v1/users/me/labels", { method: "POST", body: JSON.stringify({ name: "work" }) })).status).toBe(409);
    expect((await j(t, "/gmail/v1/users/me/labels", { method: "POST", body: JSON.stringify({ name: "Inbox" }) })).status).toBe(409);
    expect((await j(t, "/gmail/v1/users/me/labels", { method: "POST", body: JSON.stringify({ name: "X", labelListVisibility: "visible" }) })).status).toBe(400);
    expect((await j(t, "/gmail/v1/users/me/labels/INBOX", { method: "DELETE" })).status).toBe(400);
  });

  it("history needs a startHistoryId, and an unknown one is 404", async () => {
    const t = (await login({ scope: `openid ${MODIFY}` })).access_token;
    expect((await j(t, "/gmail/v1/users/me/history")).body.error.errors[0]).toMatchObject({ reason: "required", location: "startHistoryId" });
    expect((await j(t, "/gmail/v1/users/me/history?startHistoryId=99999999999999999999")).status).toBe(404);
    const { historyId } = (await j(t, "/gmail/v1/users/me/profile")).body;
    expect((await j(t, `/gmail/v1/users/me/history?startHistoryId=${historyId}`)).status).toBe(200);
  });

  it("send needs a recipient", async () => {
    const t = (await login({ scope: `openid ${MODIFY}` })).access_token;
    const noTo = Buffer.from("Subject: hi\r\n\r\nbody").toString("base64url");
    const res = await j(t, "/gmail/v1/users/me/messages/send", { method: "POST", body: JSON.stringify({ raw: noTo }) });
    expect([res.status, res.body.error.message]).toEqual([400, "Recipient address required"]);
    const ok = Buffer.from("To: bob@acme.test\r\nSubject: hi\r\n\r\nbody").toString("base64url");
    expect((await j(t, "/gmail/v1/users/me/messages/send", { method: "POST", body: JSON.stringify({ raw: ok }) })).status).toBe(200);
  });
});

describe("strict Calendar input", () => {
  const j = (t: string, path: string, init: RequestInit = {}) => api(path, t, init).then(async (r) => ({ status: r.status, body: (await r.json().catch(() => null)) as any, headers: r.headers }));
  const ev = (o: Record<string, unknown> = {}) => JSON.stringify({ summary: "x", start: { dateTime: "2030-01-01T10:00:00Z" }, end: { dateTime: "2030-01-01T11:00:00Z" }, ...o });

  it("events.list: maxResults, orderBy rules, RFC 3339 times, empty ranges, syncToken combinations", async () => {
    const t = (await login({ scope: `openid ${CAL}` })).access_token;
    const L = "/calendar/v3/calendars/primary/events";
    expect((await j(t, `${L}?maxResults=2501`)).status).toBe(400);
    expect((await j(t, `${L}?orderBy=startTime`)).body.error.message).toBe("The requested ordering is not available for the particular query.");
    expect((await j(t, `${L}?orderBy=startTime&singleEvents=true`)).status).toBe(200);
    expect((await j(t, `${L}?timeMin=2030-01-01T10:00:00`)).status).toBe(400); // no offset
    const empty = await j(t, `${L}?timeMin=2030-01-02T00:00:00Z&timeMax=2030-01-01T00:00:00Z`);
    expect(empty.body.error.errors[0]).toMatchObject({ reason: "timeRangeEmpty", message: "The specified time range is empty.", location: "timeMax" });
    const { nextSyncToken } = (await j(t, L)).body;
    expect((await j(t, `${L}?syncToken=${nextSyncToken}&q=x`)).status).toBe(400);
    expect((await j(t, `${L}?updatedMin=2020-01-01T00:00:00Z`)).status).toBe(410);
  });

  it("events.insert: times, time zones, enums, ids (format, uniqueness, kept), reminders", async () => {
    const t = (await login({ scope: `openid ${CAL}` })).access_token;
    const I = (body: string, q = "") => j(t, `/calendar/v3/calendars/primary/events${q}`, { method: "POST", body });
    expect((await I(JSON.stringify({ summary: "no times" }))).status).toBe(400);
    expect((await I(ev({ end: { dateTime: "2030-01-01T09:00:00Z" } }))).body.error.errors[0].reason).toBe("timeRangeEmpty");
    expect((await I(ev({ start: { dateTime: "2030-01-01T10:00:00" }, end: { dateTime: "2030-01-01T11:00:00" } }))).status).toBe(400); // no offset, no timeZone
    expect((await I(ev({ start: { dateTime: "2030-01-01T10:00:00", timeZone: "Europe/Paris" }, end: { dateTime: "2030-01-01T11:00:00", timeZone: "Europe/Paris" } }))).status).toBe(200);
    expect((await I(ev({ start: { dateTime: "2030-01-01T10:00:00", timeZone: "Mars/Olympus" }, end: { dateTime: "2030-01-01T11:00:00Z" } }))).status).toBe(400);
    expect((await I(ev({ status: "maybe" }))).status).toBe(400);
    expect((await I(ev(), "?sendUpdates=everyone")).status).toBe(400);
    expect((await I(ev({ id: "UPPER_case" }))).body.error.message).toBe("Invalid resource id value.");
    const kept = (await I(ev({ id: "standup0001" }))).body;
    expect(kept.id).toBe("standup0001");
    expect((await j(t, "/calendar/v3/calendars/primary/events/standup0001")).status).toBe(200);
    expect((await I(ev({ id: "standup0001" }))).body.error).toMatchObject({ code: 409, message: "The requested identifier already exists." });
    expect((await I(ev({ reminders: { useDefault: false, overrides: Array(6).fill({ method: "popup", minutes: 10 }) } }))).status).toBe(400);
  });

  it("updates: If-Match etags (412), empty ranges on patch, deleted events (410), and the 404 wording", async () => {
    const t = (await login({ scope: `openid ${CAL}` })).access_token;
    const e = (await j(t, "/calendar/v3/calendars/primary/events", { method: "POST", body: ev() })).body;
    const one = `/calendar/v3/calendars/primary/events/${e.id}`;
    expect((await j(t, one, { method: "PATCH", body: JSON.stringify({ summary: "y" }), headers: { "if-match": '"1"' } })).status).toBe(412);
    expect((await j(t, one, { method: "PATCH", body: JSON.stringify({ summary: "y" }), headers: { "if-match": e.etag } })).status).toBe(200);
    expect((await j(t, one, { method: "PATCH", body: JSON.stringify({ end: { dateTime: "2030-01-01T09:00:00Z" } }) })).body.error.errors[0].reason).toBe("timeRangeEmpty");
    expect((await api(one, t, { method: "DELETE" })).status).toBe(204);
    const again = await j(t, one, { method: "DELETE" });
    expect([again.status, again.body.error.message]).toEqual([410, "Resource has been deleted"]);
    const never = await j(t, "/calendar/v3/calendars/primary/events/neverexisted", { method: "DELETE" });
    expect([never.status, never.body.error.message]).toEqual([404, "Not Found"]);
  });

  it("freeBusy: required times, limits, and unknown calendars as error entries", async () => {
    const t = (await login({ scope: `openid ${CAL}` })).access_token;
    const F = (b: object) => j(t, "/calendar/v3/freeBusy", { method: "POST", body: JSON.stringify(b) });
    expect((await F({ items: [{ id: "primary" }] })).status).toBe(400);
    expect((await F({ timeMin: "2030-01-01T00:00:00Z", timeMax: "2030-01-02T00:00:00Z", calendarExpansionMax: 51 })).status).toBe(400);
    const res = await F({ timeMin: "2030-01-01T00:00:00Z", timeMax: "2030-01-02T00:00:00Z", items: [{ id: "primary" }, { id: "nobody@nowhere.test" }] });
    expect(res.body.calendars["nobody@nowhere.test"]).toEqual({ errors: [{ domain: "global", reason: "notFound" }], busy: [] });
    expect(res.body.calendars.primary.busy).toBeDefined();
  });
});
