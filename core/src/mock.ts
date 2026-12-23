// The simulator: wraps emulate's Google plugin (Apache-2.0, see THIRD_PARTY_NOTICES.md) without changing it.
// Our middleware runs before emulate's routes. It answers some requests itself, and for the rest it forwards
// an internal copy of the request straight to emulate (marked with INTERNAL) and reshapes the answer.

import {
  escapeHtml,
  matchesRedirectUri,
  type Context,
  type Hono,
  type Next,
  type ServicePlugin,
  type Store,
  type TokenMap,
  type AppEnv,
} from "@emulators/core";
import { googlePlugin, getGoogleStore, seedFromConfig } from "@emulators/google";
import { generateKeyPairSync, randomBytes, randomInt, type KeyObject } from "node:crypto";
import { compactVerify, decodeJwt } from "jose";
import { APPLIES, SCENARIOS, isScenario, type Phase, type RequestInfo, type ScenarioName } from "./scenarios.js";
import { KeyRing, atHash, selfSignedCert } from "./keys.js";
import { gsiClientScript } from "./gsi.js";
import { driveRoutes } from "./drive.js";
import { peopleRoutes } from "./people.js";
import { strictRoutes } from "./strict.js";
import { clientsOf, subFor, usersOf, type MockConfig, type MockServiceAccount, type MockUser } from "./seed.js";

type C = Context<AppEnv>;
const INTERNAL = "x-oauthbox-internal";
const GOOGLE_ISSUER = "https://accounts.google.com";
const BASIC_SCOPES = new Set([
  "openid",
  "email",
  "profile",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
]);
const DEFAULT_PICTURE = "https://lh3.googleusercontent.com/a/default-user=s96-c";
const g = (s: string) => `https://www.googleapis.com/auth/${s}`;
const GMAIL_READ = ["https://mail.google.com/", g("gmail.modify"), g("gmail.readonly"), g("gmail.metadata"), g("gmail.compose")];
const CAL_READ = [g("calendar"), g("calendar.readonly"), g("calendar.events"), g("calendar.events.readonly")];
const CAL_WRITE = [g("calendar"), g("calendar.events")];
// Scopes Google allows in the device flow (limited-input-device guide).
const DEVICE_SCOPES = new Set(["openid", "email", "profile", g("userinfo.email"), g("userinfo.profile"), g("drive.appdata"), g("drive.file"), g("youtube"), g("youtube.readonly")]);
const LEGACY_USERINFO = new Set(["/oauth2/v1/userinfo", "/oauth2/v2/userinfo", "/userinfo/v2/me"]);
// Implicit-flow response types Google supports (OIDC guide); "id_token token" is the same as "token id_token".
const IMPLICIT_TYPES = new Set(["token", "id_token", "id_token token"]);
const responseTypeOf = (p: Record<string, string>) => (p.response_type ?? "code").split(/\s+/).filter(Boolean).sort().join(" ");
const JWT_BEARER = "urn:ietf:params:oauth:grant-type:jwt-bearer";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const USERINFO = ["openid", "email", "profile", g("userinfo.email"), g("userinfo.profile")];

interface QueueEntry { name: ScenarioName; once: boolean; client_id?: string; user?: string; delay_ms?: number }
interface CodeMeta { email: string; clientId: string; bound?: ScenarioName; accessType: string; keepRefresh: boolean; nonce?: string }
interface TokenMeta { email: string; clientId: string; bound?: ScenarioName; accessType: string }
interface AccessRecord { email: string; scopes: string[]; expiresAt: number; refreshToken?: string }
interface RefreshRecord { email: string; scope: string; clientId: string }
interface PendingCode { created_at: number }
interface DeviceGrant { clientId: string; scopes: string[]; userCode: string; createdAt: number; lastPoll?: number; status: "pending" | "approved" | "denied"; email?: string }
interface ServiceAccount { email: string; clientId: string; keyId: string; projectId: string; privateKeyPem: string; publicKey: KeyObject; cert: string; delegation: boolean }
export interface LoggedRequest { at: string; method: string; path: string; query: Record<string, string>; status: number; scenario?: string }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function googleError(c: C, code: number, message: string, reason: string, status?: string, domain = "global", extra: Record<string, string> = {}) {
  return c.json({ error: { code, message, errors: [{ message, domain, reason, ...extra }], ...(status ? { status } : {}) } }, code as 400);
}
// Bodies as Google's Calendar error guide shows them (no "status" field):
// https://developers.google.com/workspace/calendar/api/guides/errors
const syncTokenGone = (c: C) =>
  googleError(c, 410, "Sync token is no longer valid, a full sync is required.", "fullSyncRequired", undefined, "calendar", { locationType: "parameter", location: "syncToken" });
const oauthError = (c: C, status: number, error: string, error_description: string) =>
  c.json({ error, error_description }, status as 400);


// emulate's token error texts, mapped to Google's.
const GOOGLE_TOKEN_ERRORS: Record<string, string> = {
  "The code is incorrect or expired.": "Bad Request",
  "PKCE verification failed.": "Invalid code verifier.",
  "The refresh token is invalid.": "Token has been expired or revoked.",
  "The client_id is incorrect.": "The OAuth client was not found.",
  "The client_secret is incorrect.": "Unauthorized",
};

const AUTHORIZE_ERRORS: Partial<Record<ScenarioName, [number, string]>> = {
  admin_policy_enforced: [400, "Your Google Workspace administrator has blocked access to this app."],
  org_internal: [403, "This app is restricted to users within its organization."],
  redirect_uri_mismatch: [400, "You can't sign in to this app because it doesn't comply with Google's OAuth 2.0 policy."],
  invalid_client: [401, "The OAuth client was not found."],
  deleted_client: [401, "The OAuth client was deleted."],
};

async function readParams(req: Request): Promise<Record<string, string>> {
  const url = new URL(req.url);
  const out: Record<string, string> = Object.fromEntries(url.searchParams);
  if (req.method === "GET" || req.method === "HEAD") return out;
  const text = await req.clone().text();
  if ((req.headers.get("content-type") ?? "").includes("application/json")) {
    try {
      for (const [k, v] of Object.entries(JSON.parse(text) ?? {})) out[k] = String(v);
    } catch { /* not JSON: treat as empty */ }
  } else {
    Object.assign(out, Object.fromEntries(new URLSearchParams(text)));
  }
  return out;
}

export class GoogleMock {
  readonly keys = new KeyRing();
  readonly requests: LoggedRequest[] = [];
  private app!: Hono<AppEnv>;
  private store!: Store;
  private tokenMap?: TokenMap;
  private baseline?: ReturnType<Store["snapshot"]>;
  private queue: QueueEntry[] = [];
  private codes = new Map<string, CodeMeta>();
  private tokens = new Map<string, TokenMeta>();
  private grants = new Map<string, Set<string>>();
  private emailAlias = new Map<string, string>();
  private userScenario = new Map<string, ScenarioName>();
  private clientScenario = new Map<string, ScenarioName>();
  private refreshOrder = new Map<string, string[]>();
  private calChanges: { seq: number; email: string; cal: string; id: string }[] = [];
  private seq = 0;
  private minSeq = 0;
  private scenarioUsed = new WeakMap<Request, string>();
  private devices = new Map<string, DeviceGrant>();
  private serviceAccounts = new Map<string, ServiceAccount>();
  private drive?: { reset(): void };
  private people?: ReturnType<typeof peopleRoutes>;

  constructor(readonly config: MockConfig, readonly baseUrl: string) {}

  get issuer() {
    return this.config.issuer === "self" ? this.baseUrl : GOOGLE_ISSUER;
  }
  private get gs() {
    return getGoogleStore(this.store);
  }
  /** emulate's token maps, created here when emulate has not made them yet, so tokens we mint land in them. */
  private dataMap<T>(key: string) {
    let m = this.store.getData(key) as Map<string, T> | undefined;
    if (!m) this.store.setData(key, (m = new Map<string, T>()));
    return m;
  }
  private accessTokens() {
    return this.dataMap<AccessRecord>("google.oauth.accessTokens");
  }
  private refreshTokens() {
    return this.dataMap<RefreshRecord>("google.oauth.refreshTokens");
  }
  private pendingCodes() {
    return this.dataMap<PendingCode & Record<string, unknown>>("google.oauth.pendingCodes");
  }

  // ---------- plugin ----------

  plugin(): ServicePlugin {
    return {
      name: "google",
      rateLimit: false, // emulate's shared limiter is GitHub-shaped; rate limits here come from scenarios
      formatError: (err, c, status) =>
        googleError(c, status, err instanceof Error ? err.message : "Internal error encountered.", status === 404 ? "notFound" : "backendError"),
      register: (app, store, webhooks, baseUrl, tokenMap, options) => {
        this.app = app;
        this.store = store;
        this.tokenMap = tokenMap;
        this.routes();
        googlePlugin.register(app, store, webhooks, baseUrl, tokenMap, options);
      },
    };
  }

  /** Seeds users, clients and mail/calendar data, then remembers this state for reset(). */
  seed() {
    this.addUsers(usersOf(this.config));
    const clients = clientsOf(this.config);
    for (const client of clients) if (client.scenario) this.clientScenario.set(client.client_id, client.scenario);
    seedFromConfig(this.store, this.baseUrl, {
      strict_scopes: true,
      oauth_clients: clients.map(({ scenario: _s, ...c }) => ({ ...c, name: c.name ?? c.client_id })),
      labels: this.config.labels,
      messages: this.config.messages,
      calendars: this.config.calendars,
      calendar_events: this.config.calendar_events,
      drive_items: this.config.drive_items,
    });
    for (const sa of this.config.service_accounts ?? []) this.addServiceAccount(sa);
    this.people?.seed(this.config.contacts ?? []);
    this.baseline = this.store.snapshot();
  }

  addUsers(users: MockUser[]) {
    seedFromConfig(this.store, this.baseUrl, { users: users.map(({ sub: _s, scenario: _c, ...u }) => u) });
    for (const u of users) {
      const rec = this.gs.users.findOneBy("email", u.email);
      if (rec) this.gs.users.update(rec.id, { uid: u.sub ?? subFor(u.email), picture: rec.picture ?? DEFAULT_PICTURE });
      if (u.scenario) this.userScenario.set(u.email, u.scenario);
    }
  }

  reset() {
    if (this.baseline) this.store.restore(this.baseline);
    this.store.setData("google.strict_scopes", true);
    this.queue = [];
    this.codes.clear();
    this.tokens.clear();
    this.grants.clear();
    this.emailAlias.clear();
    this.refreshOrder.clear();
    this.calChanges = [];
    this.minSeq = this.seq;
    this.requests.length = 0;
    this.devices.clear();
    this.drive?.reset();
    this.people?.reset();
    this.people?.seed(this.config.contacts ?? []);
    for (const sa of this.serviceAccounts.values()) this.addUsers([{ email: sa.email, name: sa.email, hd: "", sub: sa.clientId }]);
    this.userScenario.clear();
    for (const u of usersOf(this.config)) if (u.scenario) this.userScenario.set(u.email, u.scenario);
  }

  /** Moves the simulator's clock forward: tokens and codes age by `seconds`. */
  advanceTime(seconds: number) {
    const ms = seconds * 1000;
    for (const rec of this.accessTokens().values()) rec.expiresAt -= ms;
    for (const rec of this.pendingCodes().values()) rec.created_at -= ms;
    for (const d of this.devices.values()) {
      d.createdAt -= ms;
      if (d.lastPoll) d.lastPoll -= ms;
    }
  }

  /** Entry point for HTTP: runs the app and logs each request with the scenario it got. */
  fetch = async (req: Request) => {
    const res = await this.app.fetch(req);
    const url = new URL(req.url);
    if (!url.pathname.startsWith("/__mock")) {
      this.requests.push({
        at: new Date().toISOString(),
        method: req.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        status: res.status,
        scenario: this.scenarioUsed.get(req),
      });
      if (this.config.log) console.error(`${req.method} ${url.pathname}${url.search} -> ${res.status}${this.scenarioUsed.get(req) ? ` [${this.scenarioUsed.get(req)}]` : ""}`);
    }
    return res;
  };

  // ---------- scenario resolution ----------

  private findUser(hint: string | undefined) {
    if (!hint) return undefined;
    const h = hint.toLowerCase();
    return this.gs.users.all().find((u) => u.email.toLowerCase() === h || u.email.split("@")[0]!.toLowerCase() === h || u.uid === hint);
  }

  /** Most specific wins: per-request, then /__mock/scenario, then bound to a code or token, then client, then user. */
  private resolve(
    c: C,
    info: RequestInfo,
    ctx: { override?: string; bound?: ScenarioName; clientId?: string; email?: string },
  ): { name: ScenarioName; delayMs: number; fromBound?: boolean } | null {
    const pick = (name: ScenarioName, delayMs = 2000, fromBound = false) => {
      if (name === "success") return null;
      this.scenarioUsed.set(c.req.raw, name);
      return { name, delayMs, fromBound };
    };
    const header = c.req.header("x-mock-scenario") ?? ctx.override;
    if (isScenario(header) && APPLIES[header](info)) return pick(header);
    const i = this.queue.findIndex(
      (e) =>
        APPLIES[e.name](info) &&
        (!e.client_id || e.client_id === ctx.clientId) &&
        (!e.user || this.findUser(e.user)?.email === ctx.email),
    );
    if (i >= 0) {
      const e = this.queue[i]!;
      if (e.once) this.queue.splice(i, 1);
      return pick(e.name, e.delay_ms);
    }
    if (ctx.bound && APPLIES[ctx.bound](info)) return pick(ctx.bound, 2000, true);
    for (const name of [ctx.clientId && this.clientScenario.get(ctx.clientId), ctx.email && this.userScenario.get(ctx.email)]) {
      if (name && APPLIES[name](info)) return pick(name);
    }
    return null;
  }

  private info(c: C, phase: Phase): RequestInfo {
    const url = new URL(c.req.url);
    return { phase, method: c.req.method, path: url.pathname, query: url.searchParams };
  }

  // ---------- helpers ----------

  private internal(c: C, init: { url?: string; method?: string; body?: string; contentType?: string } = {}) {
    const headers = new Headers(c.req.raw.headers);
    headers.set(INTERNAL, "1");
    if (init.contentType) headers.set("content-type", init.contentType);
    const method = init.method ?? c.req.method;
    const body = init.body ?? (["GET", "HEAD"].includes(method) ? undefined : c.req.raw.clone().body);
    return this.app.fetch(new Request(init.url ?? c.req.url, { method, headers, body, duplex: "half" } as RequestInit));
  }

  private on(method: string, pattern: string, handler: (c: C, next: Next) => Promise<Response | void> | Response) {
    this.app.use(pattern, async (c, next) => (c.req.method === method && !c.req.header(INTERNAL) ? handler(c, next) : next()));
  }

  /** The access token, from the Authorization header or, as Google also accepts, an access_token query parameter. */
  private bearer(c: C) {
    return c.req.header("authorization")?.match(/^Bearer\s+(\S+)\s*$/i)?.[1] ?? c.req.query("access_token");
  }

  private authed(c: C, anyOf: string[]): { email: string; scopes: string[]; token: string } | Response {
    const token = this.bearer(c);
    const rec = token ? this.accessTokens().get(token) : undefined;
    if (!token || !rec || rec.expiresAt <= Date.now() || !this.gs.users.findOneBy("email", rec.email)) {
      // As the Gmail and Calendar error guides show it.
      return googleError(c, 401, "Invalid Credentials", "authError", "UNAUTHENTICATED", "global", { locationType: "header", location: "Authorization" });
    }
    if (anyOf.length && !anyOf.some((s) => rec.scopes.includes(s))) {
      return googleError(c, 403, "Request had insufficient authentication scopes.", "insufficientPermissions", "PERMISSION_DENIED");
    }
    return { email: rec.email, scopes: rec.scopes, token };
  }

  private shownEmail(email: string) {
    return this.emailAlias.get(email) ?? email;
  }

  private revokeGrant(email: string, clientId: string) {
    for (const [t, rec] of this.accessTokens()) {
      if (rec.email === email && this.tokens.get(t)?.clientId === clientId) {
        this.accessTokens().delete(t);
        this.tokenMap?.delete(t);
        this.tokens.delete(t);
      }
    }
    for (const [rt, rec] of this.refreshTokens()) {
      if (rec.email === email && rec.clientId === clientId) this.refreshTokens().delete(rt);
    }
    this.grants.delete(`${email}|${clientId}`);
    this.refreshOrder.delete(`${email}|${clientId}`);
  }

  /** The registered URI that `uri` matches, if any. Loopback URIs match on any port, as Google allows for desktop apps. */
  private registeredRedirect(uri: string, registered: string[]) {
    if (matchesRedirectUri(uri, registered)) return registered.find((r) => matchesRedirectUri(uri, [r]));
    let u: URL;
    try { u = new URL(uri); } catch { return undefined; }
    const loopback = (x: URL) => x.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(x.hostname);
    const path = (x: URL) => x.pathname.replace(/\/$/, "");
    return registered.find((r) => {
      try { const v = new URL(r); return loopback(u) && loopback(v) && u.hostname === v.hostname && path(u) === path(v); } catch { return false; }
    });
  }

  private errorPage(c: C, status: number, error: string, message: string) {
    return c.html(
      `<!doctype html><html><head><meta charset="utf-8"><title>Error ${status}: ${escapeHtml(error)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:560px;margin:64px auto;padding:0 16px;color:#202124}h1{font-size:22px;font-weight:500}code{background:#f1f3f4;padding:2px 6px;border-radius:4px}</style></head>
<body><main data-error="${escapeHtml(error)}"><h1>Access blocked: authorization error</h1><p>${escapeHtml(message)}</p>
<p>Error ${status}: <code>${escapeHtml(error)}</code></p></main></body></html>`,
      status as 400,
    );
  }

  private async idToken(o: {
    email: string; clientId: string; scopes: string[]; accessToken?: string; nonce?: string; scenario?: ScenarioName;
    extra?: Record<string, unknown>;
  }) {
    const user = this.gs.users.findOneBy("email", o.email)!;
    const now = Math.floor(Date.now() / 1000);
    const has = (...s: string[]) => s.some((x) => o.scopes.includes(x));
    const iat = o.scenario === "id_token_expired" ? now - 7200 : now;
    if (o.scenario === "key_rotation") await this.keys.rotate();
    const claims: Record<string, unknown> = {
      iss: this.issuer,
      azp: o.clientId,
      aud: o.scenario === "id_token_wrong_aud" ? "000000000000-someone-else.apps.googleusercontent.com" : o.clientId,
      sub: user.uid,
      ...(user.hd ? { hd: user.hd } : {}),
      ...(has("email", g("userinfo.email")) ? { email: this.shownEmail(user.email), email_verified: user.email_verified } : {}),
      ...(o.accessToken ? { at_hash: atHash(o.accessToken) } : {}),
      ...(o.nonce ? { nonce: o.scenario === "id_token_nonce_mismatch" ? "not-" + o.nonce : o.nonce } : {}),
      ...(has("profile", g("userinfo.profile"))
        ? { name: user.name, picture: user.picture ?? DEFAULT_PICTURE, given_name: user.given_name, family_name: user.family_name }
        : {}),
      iat,
      exp: iat + 3600,
      ...o.extra,
    };
    return this.keys.sign(claims, { badSignature: o.scenario === "id_token_bad_signature" });
  }

  /** Tokens for flows that do not go through emulate's code exchange (implicit, device, service accounts). */
  private mintTokens(email: string, clientId: string, scopes: string[], o: { refresh: boolean; bound?: ScenarioName }) {
    const user = this.gs.users.findOneBy("email", email)!;
    const at = "ya29." + randomBytes(20).toString("base64url");
    const rt = o.refresh ? "1//0" + randomBytes(24).toString("base64url") : undefined;
    this.accessTokens().set(at, { email, scopes, expiresAt: Date.now() + 3600_000, refreshToken: rt });
    this.tokenMap?.set(at, { login: email, id: user.id, scopes });
    if (rt) this.refreshTokens().set(rt, { email, scope: scopes.join(" "), clientId });
    this.tokens.set(at, { email, clientId, bound: o.bound, accessType: rt ? "offline" : "online" });
    return { at, rt };
  }

  /** emulate names tokens google_*; give them Google's ya29. / 1// shapes everywhere they are stored. */
  private renameTokens(at: string, rt?: string) {
    const ya29 = "ya29." + at.replace(/^google_/, "");
    const rec = this.accessTokens().get(at)!;
    this.accessTokens().delete(at);
    this.accessTokens().set(ya29, rec);
    const tm = this.tokenMap?.get(at);
    if (tm) { this.tokenMap!.delete(at); this.tokenMap!.set(ya29, tm); }
    let newRt: string | undefined;
    if (rt) {
      newRt = "1//0" + rt.replace(/^google_refresh_/, "");
      const r = this.refreshTokens().get(rt);
      if (r) { this.refreshTokens().delete(rt); this.refreshTokens().set(newRt, r); }
      rec.refreshToken = newRt;
    }
    return { at: ya29, rt: newRt };
  }

  // ---------- routes ----------

  private routes() {
    const { app } = this;

    // Control API.
    app.use("/__mock/*", (c) => this.control(c));

    // emulate's consent-form target is only for our internal calls.
    app.use("/o/oauth2/v2/auth/callback", (c, next) => (c.req.header(INTERNAL) ? next() : c.notFound()));

    this.on("GET", "/.well-known/openid-configuration", (c) =>
      c.json({
        issuer: this.issuer,
        authorization_endpoint: `${this.baseUrl}/o/oauth2/v2/auth`,
        token_endpoint: `${this.baseUrl}/token`,
        userinfo_endpoint: `${this.baseUrl}/v1/userinfo`,
        revocation_endpoint: `${this.baseUrl}/revoke`,
        jwks_uri: `${this.baseUrl}/oauth2/v3/certs`,
        response_types_supported: this.config.oauth21 ? ["code"] : ["code", "token", "id_token", "token id_token"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        scopes_supported: ["openid", "email", "profile"],
        token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
        claims_supported: ["aud", "email", "email_verified", "exp", "family_name", "given_name", "iat", "iss", "name", "picture", "sub"],
        code_challenge_methods_supported: this.config.oauth21 ? ["S256"] : ["plain", "S256"],
        device_authorization_endpoint: `${this.baseUrl}/device/code`,
        grant_types_supported: ["authorization_code", "refresh_token", DEVICE_GRANT, JWT_BEARER],
      }),
    );
    this.on("GET", "/oauth2/v3/certs", (c) => c.json(this.keys.jwks()));
    this.on("GET", "/oauth2/v1/certs", (c) => c.json(this.keys.pems()));

    this.on("GET", "/gsi/client", (c) => c.body(gsiClientScript(this.baseUrl), 200, { "Content-Type": "application/javascript; charset=utf-8" }));
    this.on("GET", "/gsi/accounts", (c) =>
      c.json({ accounts: this.gs.users.all().filter((u) => !this.serviceAccounts.has(u.email)).map((u) => ({ email: u.email, name: u.name, picture: u.picture })) }));
    this.on("POST", "/gsi/credential", (c) => this.gsiCredential(c));
    this.on("POST", "/gsi/token", (c) => this.gsiToken(c));
    this.on("POST", "/gsi/code", (c) => this.gsiCode(c));
    this.on("GET", "/o/oauth2/v2/auth", (c) => this.authorize(c));
    this.on("GET", "/o/oauth2/auth", (c) => this.authorize(c));
    this.on("POST", "/o/oauth2/v2/auth/approve", async (c) => {
      const form = await readParams(c.req.raw);
      const params = JSON.parse(form.request ?? "{}") as Record<string, string>;
      if (form.action === "deny") return this.approve(c, params, form.email ?? "", "consent_denied");
      return this.approve(c, params, form.email ?? "", form.scenario || undefined);
    });

    // Every token URL Google has published: oauth2.googleapis.com/token, accounts.google.com/o/oauth2/token,
    // www.googleapis.com/oauth2/v3/token and /oauth2/v4/token, and emulate's /oauth2/token.
    for (const p of ["/token", "/o/oauth2/token", "/oauth2/v3/token", "/oauth2/v4/token", "/oauth2/token"]) this.on("POST", p, (c) => this.token(c));
    for (const p of ["/device/code", "/o/oauth2/device/code"]) this.on("POST", p, (c) => this.deviceCode(c));
    this.on("GET", "/device", (c) => this.devicePage(c));
    this.on("POST", "/device", async (c) => {
      const f = await readParams(c.req.raw);
      const err = this.approveDevice(f.user_code ?? "", f.email ?? "", f.action === "deny");
      return this.devicePage(c, err ?? (f.action === "deny" ? "Access denied. You can close this page." : "You're all set. Return to your device."));
    });
    this.on("GET", "/robot/v1/metadata/x509/:email", (c) => {
      const sa = this.serviceAccounts.get(decodeURIComponent(c.req.param("email")));
      return sa ? c.json({ [sa.keyId]: sa.cert }) : googleError(c, 404, "Not Found", "notFound");
    });
    for (const p of ["/revoke", "/oauth2/revoke", "/o/oauth2/revoke"]) this.on("POST", p, (c) => this.revoke(c));
    for (const p of ["/oauth2/v1/tokeninfo", "/oauth2/v2/tokeninfo"]) {
      this.on("GET", p, (c) => this.tokeninfoV1(c));
      this.on("POST", p, (c) => this.tokeninfoV1(c));
    }
    for (const p of ["/tokeninfo", "/oauth2/v3/tokeninfo"]) {
      this.on("GET", p, (c) => this.tokeninfo(c));
      this.on("POST", p, (c) => this.tokeninfo(c));
    }

    // API scenarios run before every API handler, ours and emulate's.
    app.use("*", async (c, next) => {
      const path = new URL(c.req.url).pathname;
      if (c.req.header(INTERNAL) || !/^\/(upload\/)?(gmail|calendar|drive)\/|^\/v1\/(people|otherContacts)|^\/oauth2\/v[123]\/userinfo|^\/v1\/userinfo|^\/userinfo\/v2\/me/.test(path)) return next();
      // emulate reads only the Authorization header: move an access_token query parameter there.
      const queryToken = c.req.header("authorization") ? undefined : c.req.query("access_token");
      if (queryToken) {
        const headers = new Headers(c.req.raw.headers);
        headers.set("authorization", `Bearer ${queryToken}`);
        (c.req as { raw: Request }).raw = new Request(c.req.raw, { headers });
      }
      // Answer bad tokens here so every API gives the same 401 body (emulate's routes word it differently).
      // A resumable upload's session URI is its own credential: Google takes the chunks without a token.
      const open = /userinfo/.test(path) || (path.startsWith("/upload/drive/") && !!c.req.query("upload_id"));
      const guarded = (async () => (open || !(this.authed(c, []) instanceof Response) ? next() : this.authed(c, []))) as Next;
      return this.apiScenario(c, guarded);
    });

    // OIDC shape: /v1/userinfo (openidconnect.googleapis.com) and /oauth2/v3/userinfo.
    // Legacy shape: /oauth2/v1/userinfo, /oauth2/v2/userinfo and /userinfo/v2/me (the "oauth2" v2 API).
    for (const p of ["/oauth2/v1/userinfo", "/oauth2/v2/userinfo", "/userinfo/v2/me", "/oauth2/v3/userinfo", "/v1/userinfo"]) {
      this.on("GET", p, (c) => this.userinfo(c, p));
    }

    this.on("GET", "/gmail/v1/users/:userId/profile", (c) => {
      const a = this.authed(c, GMAIL_READ);
      if (a instanceof Response) return a;
      const messages = this.gs.messages.findBy("user_email", a.email);
      const ids = [...messages.map((m) => m.history_id), ...this.gs.history.findBy("user_email", a.email).map((h) => h.gmail_id)]
        .filter(Boolean)
        .map((x) => BigInt(x));
      return c.json({
        emailAddress: a.email,
        messagesTotal: messages.length,
        threadsTotal: new Set(messages.map((m) => m.thread_id)).size,
        historyId: String(ids.reduce((m, x) => (x > m ? x : m), 0n)),
      });
    });

    strictRoutes({
      on: (m, p, h) => this.on(m, p, h),
      gs: () => this.gs,
      googleError,
      scopes: (c) => this.accessTokens().get(this.bearer(c) ?? "")?.scopes ?? [],
      email: (c) => this.accessTokens().get(this.bearer(c) ?? "")?.email ?? "",
      deletedEvent: (email, cal, id) => this.calChanges.some((x) => x.email === email && x.cal === cal && x.id === id),
      eventEtag: (updated) => `"${Date.parse(updated)}000"`,
    });
    this.calendarRoutes();
    this.drive = driveRoutes({
      on: (m, p, h) => this.on(m, p, h), authed: (c, s) => this.authed(c, s), gs: () => this.gs, baseUrl: this.baseUrl, googleError,
    });
    this.people = peopleRoutes({ on: (m, p, h) => this.on(m, p, h), authed: (c, s) => this.authed(c, s), gs: () => this.gs });
    for (const p of ["/batch/gmail/v1", "/batch/calendar/v3", "/batch"]) this.on("POST", p, (c) => this.batch(c));
    for (const m of ["POST", "PUT"]) this.on(m, "/upload/gmail/*", (c) => this.gmailUpload(c));
  }

  /**
   * Gmail's upload URLs. emulate reads only a bare RFC 822 body there, and has no upload route for draft updates.
   * uploadType=multipart (multipart/related: JSON metadata, then the message) becomes the JSON body the API takes.
   */
  private async gmailUpload(c: C) {
    const url = new URL(c.req.url);
    const apiUrl = `${this.baseUrl}${url.pathname.replace(/^\/upload/, "")}${url.search}`;
    const boundary = c.req.header("content-type")?.match(/multipart\/related;.*boundary="?([^";]+)"?/i)?.[1];
    if (!boundary) return this.internal(c, { url: apiUrl });
    const parts = (await c.req.raw.clone().text())
      .split(`--${boundary}`).slice(1, -1)
      .map((p) => p.replace(/^\r?\n/, "").split(/\r?\n\r?\n/))
      .map(([head, ...body]) => ({ head: head ?? "", body: body.join("\r\n\r\n").replace(/\r?\n$/, "") }));
    const metaPart = parts.find((p) => /application\/json/i.test(p.head));
    const mail = parts.find((p) => p !== metaPart);
    let meta: Record<string, any> = {};
    try { meta = metaPart ? JSON.parse(metaPart.body) : {}; } catch { return googleError(c, 400, "Invalid JSON metadata.", "parseError"); }
    const raw = mail ? Buffer.from(mail.body, "utf8").toString("base64url") : undefined;
    const body = meta.message && typeof meta.message === "object" ? { ...meta, message: { ...meta.message, raw } } : { ...meta, raw };
    return this.internal(c, { url: apiUrl, body: JSON.stringify(body), contentType: "application/json" });
  }

  /** Google's HTTP batch: multipart/mixed of application/http requests in, the same shape out (at most 100 parts). */
  private async batch(c: C) {
    const boundary = c.req.header("content-type")?.match(/boundary="?([^";]+)"?/)?.[1];
    if (!boundary) return googleError(c, 400, "Batch requests need a multipart/mixed body with a boundary.", "badRequest");
    const text = await c.req.raw.clone().text();
    const parts = text.split(`--${boundary}`).slice(1).filter((p) => !p.startsWith("--")).map((p) => p.replace(/^\r?\n/, ""));
    if (parts.length > 100) return googleError(c, 400, "Too many requests in batch (max 100).", "badRequest");
    const out = `batch_${Math.random().toString(36).slice(2)}`;
    const responses = await Promise.all(
      parts.map(async (part) => {
        const [outer, ...rest] = part.split(/\r?\n\r?\n/);
        const contentId = outer!.match(/content-id:\s*<?([^>\r\n]+)>?/i)?.[1];
        const inner = rest.join("\r\n\r\n");
        const [head, ...bodyParts] = inner.split(/\r?\n\r?\n/);
        const [requestLine, ...headerLines] = head!.split(/\r?\n/);
        const [method, target] = requestLine!.trim().split(/\s+/);
        const headers = new Headers({ authorization: c.req.header("authorization") ?? "" });
        for (const line of headerLines) {
          const i = line.indexOf(":");
          if (i > 0) headers.set(line.slice(0, i).trim(), line.slice(i + 1).trim());
        }
        const body = bodyParts.join("\r\n\r\n").trim();
        const url = new URL(target ?? "/", this.baseUrl);
        const res = await this.fetch(new Request(`${this.baseUrl}${url.pathname}${url.search}`, {
          method, headers, body: ["GET", "HEAD", "DELETE"].includes(method ?? "") || !body ? undefined : body,
        }));
        return [
          `--${out}`,
          "Content-Type: application/http",
          ...(contentId ? [`Content-ID: <response-${contentId}>`] : []),
          "",
          `HTTP/1.1 ${res.status} ${res.statusText || "OK"}`,
          `Content-Type: ${res.headers.get("content-type") ?? "application/json; charset=UTF-8"}`,
          "",
          await res.text(),
        ].join("\r\n");
      }),
    );
    return c.body([...responses, `--${out}--`, ""].join("\r\n"), 200, { "Content-Type": `multipart/mixed; boundary=${out}` });
  }

  // ---------- authorize ----------

  private async authorize(c: C) {
    const p = Object.fromEntries(new URL(c.req.url).searchParams);
    if (!p.client_id) return this.errorPage(c, 400, "invalid_request", "Missing required parameter: client_id");
    if (!p.redirect_uri) return this.errorPage(c, 400, "invalid_request", "Missing required parameter: redirect_uri");
    const clients = this.gs.oauthClients.all();
    if (clients.length) {
      const client = clients.find((x) => x.client_id === p.client_id);
      if (!client) return this.errorPage(c, 401, "invalid_client", "The OAuth client was not found.");
      if (!this.registeredRedirect(p.redirect_uri, client.redirect_uris)) {
        return this.errorPage(c, 400, "redirect_uri_mismatch", AUTHORIZE_ERRORS.redirect_uri_mismatch![1]);
      }
    }
    const responseType = responseTypeOf(p);
    if (responseType !== "code" && (!IMPLICIT_TYPES.has(responseType) || this.config.oauth21)) {
      return this.errorPage(c, 400, "unsupported_response_type", `Unsupported response_type '${p.response_type}'.`);
    }
    if (responseType.includes("id_token") && !p.nonce) return this.errorPage(c, 400, "invalid_request", "Missing required parameter: nonce");
    if (this.config.oauth21 && !(p.code_challenge && p.code_challenge_method === "S256")) {
      // OAuth 2.1 (draft-ietf-oauth-v2-1, section 4.1.1): PKCE is required, and S256 is the method to use.
      const back = new URL(p.redirect_uri);
      back.searchParams.set("error", "invalid_request");
      back.searchParams.set("error_description", "code_challenge with code_challenge_method=S256 is required (OAuth 2.1 mode)");
      if (p.state) back.searchParams.set("state", p.state);
      return c.redirect(back.toString(), 302);
    }
    const hinted = this.findUser(p.login_hint);
    if (p.prompt === "none") {
      const back = new URL(p.redirect_uri);
      if (p.state) back.searchParams.set("state", p.state);
      if (!hinted) back.searchParams.set("error", "login_required");
      else if (!this.grants.has(`${hinted.email}|${p.client_id}`)) back.searchParams.set("error", "consent_required");
      else return this.approve(c, p, hinted.email, p.scenario);
      return c.redirect(back.toString(), 302);
    }
    if (this.config.auto_approve || (hinted && p.scenario)) {
      const user = hinted ?? this.gs.users.all()[0];
      if (!user) return this.errorPage(c, 400, "invalid_request", "No users are seeded.");
      return this.approve(c, p, user.email, p.scenario);
    }
    return this.consentPage(c, p, hinted?.email);
  }

  private consentPage(c: C, p: Record<string, string>, preselected?: string) {
    const request = escapeHtml(JSON.stringify(p));
    const scopes = (p.scope ?? "").split(/\s+/).filter(Boolean);
    const users = this.gs.users.all().filter((u) => (!preselected || u.email === preselected) && !this.serviceAccounts.has(u.email));
    const options = SCENARIOS.map((s) => `<option value="${s}"${s === (p.scenario ?? "success") ? " selected" : ""}>${s}</option>`).join("");
    const buttons = users
      .map(
        (u) => `<button name="email" value="${escapeHtml(u.email)}" data-email="${escapeHtml(u.email)}">
<strong>${escapeHtml(u.name)}</strong><span>${escapeHtml(u.email)}${u.hd ? " · Workspace" : ""}${u.email_verified ? "" : " · unverified"}</span></button>`,
      )
      .join("");
    return c.html(`<!doctype html><html><head><meta charset="utf-8"><title>Sign in - Google Accounts (simulated)</title>
<style>body{font-family:system-ui,sans-serif;background:#f0f4f9;margin:0}main{max-width:480px;margin:48px auto;background:#fff;border-radius:16px;padding:32px}
h1{font-size:24px;font-weight:400;margin:0 0 8px}p{color:#444}button[name=email]{display:flex;flex-direction:column;align-items:flex-start;width:100%;padding:12px 16px;margin:8px 0;border:1px solid #dadce0;border-radius:8px;background:#fff;cursor:pointer;font:inherit;text-align:left}
button[name=email]:hover{background:#f8fafd}button span{color:#5f6368;font-size:13px}label{display:block;margin:16px 0 4px;font-size:13px;color:#444}select{width:100%;padding:8px;font:inherit}
.deny{margin-top:16px;background:none;border:1px solid #dadce0;border-radius:20px;padding:8px 20px;cursor:pointer;font:inherit}ul{font-size:13px;color:#444;padding-left:20px}small{color:#5f6368}</style></head>
<body><main><h1>Choose an account</h1><p>to continue to <strong>${escapeHtml(p.client_id ?? "")}</strong></p>
${scopes.length ? `<ul>${scopes.map((s) => `<li>${escapeHtml(s)}</li>`).join("")}</ul>` : ""}
<form method="post" action="/o/oauth2/v2/auth/approve"><input type="hidden" name="request" value="${request}">
<label for="scenario">Scenario</label><select id="scenario" name="scenario">${options}</select>
${buttons}
<button class="deny" name="action" value="deny">Cancel (deny access)</button></form>
<p><small>Simulated Google sign-in. No real Google account is used.</small></p></main></body></html>`);
  }

  /** The user a sign-in ends up as, after the consent-step scenarios that switch users or change the email. */
  private consentUser<U extends { email: string; hd?: string | null; email_verified: boolean }>(s: ScenarioName | undefined, user: U): U {
    const others = this.gs.users.all().filter((u) => !this.serviceAccounts.has(u.email)) as unknown as U[];
    const swap =
      s === "success_workspace_user" ? others.find((u) => u.hd)
      : s === "unverified_email" ? others.find((u) => !u.email_verified)
      : s === "link_different_email" ? others.find((u) => u.email !== user.email)
      : undefined;
    const result = swap ?? user;
    if (s === "google_email_changed") {
      const [local, domain] = result.email.split("@");
      this.emailAlias.set(result.email, `${local}.new@${domain}`);
    }
    return result;
  }

  /** Records the grant for user and client; returns the scopes granted (after partial-consent scenarios). */
  private grant(s: ScenarioName | undefined, email: string, clientId: string, requested: string[], includeGranted: boolean) {
    const key = `${email}|${clientId}`;
    let granted = requested;
    if (s === "partial_scopes") granted = requested.filter((x) => BASIC_SCOPES.has(x));
    if (s === "scope_unticked") {
      const last = [...requested].reverse().find((x) => !BASIC_SCOPES.has(x));
      granted = requested.filter((x) => x !== last);
    }
    const previous = this.grants.get(key);
    if (previous && (includeGranted || s === "incremental_consent")) granted = [...new Set([...previous, ...granted])];
    this.grants.set(key, new Set([...(previous ?? []), ...granted]));
    return { granted, firstConsent: !previous };
  }

  // ---------- Google Identity Services: button, One Tap, token and code clients ----------

  /** Shared start of the /gsi/* calls: the client, the user picked in the chooser, and the consent scenario. */
  private async gsiStart(c: C) {
    const b = (await c.req.raw.clone().json().catch(() => ({}))) as Record<string, string>;
    const clientId = String(b.client_id ?? "");
    const clients = this.gs.oauthClients.all();
    if (clients.length && !clients.some((x) => x.client_id === clientId)) {
      return c.json({ error: "invalid_client", error_description: "The given client ID is not found." }, 400);
    }
    const picked = this.findUser(b.email);
    if (!picked) return c.json({ error: "invalid_request", error_description: `Unknown user '${b.email}'.` }, 400);
    const s = this.resolve(c, this.info(c, "authorize"), { override: b.scenario, clientId, email: picked.email })?.name;
    if (s === "consent_denied") return c.json({ error: "access_denied" }, 403);
    if (s && AUTHORIZE_ERRORS[s]) return c.json({ error: s, error_description: AUTHORIZE_ERRORS[s]![1] }, AUTHORIZE_ERRORS[s]![0] as 400);
    return { b, clientId, s, user: this.consentUser(s, picked) };
  }

  private async gsiCredential(c: C) {
    const start = await this.gsiStart(c);
    if (start instanceof Response) return start;
    const { b, clientId, user } = start;
    const s = this.resolve(c, this.info(c, "token"), { override: b.scenario, clientId, email: user.email })?.name;
    const now = Math.floor(Date.now() / 1000);
    const credential = await this.idToken({
      email: user.email, clientId, scopes: ["openid", "email", "profile"], nonce: b.nonce || undefined, scenario: s,
      extra: { nbf: now - 60, jti: randomBytes(20).toString("hex") },
    });
    return c.json({ credential, select_by: b.select_by === "user" ? "user" : "btn" });
  }

  private async gsiToken(c: C) {
    const start = await this.gsiStart(c);
    if (start instanceof Response) return start;
    const { b, clientId, s, user } = start;
    const { granted, firstConsent } = this.grant(s, user.email, clientId, String(b.scope ?? "").split(/\s+/).filter(Boolean), String(b.include_granted_scopes) !== "false");
    const t = this.mintTokens(user.email, clientId, granted, { refresh: false });
    return c.json({ access_token: t.at, token_type: "Bearer", expires_in: 3599, scope: granted.join(" "), authuser: "0", prompt: firstConsent ? "consent" : "none" });
  }

  /** Popup code flow: the code is exchanged at /token with redirect_uri=postmessage, as GIS documents. */
  private async gsiCode(c: C) {
    const start = await this.gsiStart(c);
    if (start instanceof Response) return start;
    const { b, clientId, s, user } = start;
    const { granted, firstConsent } = this.grant(s, user.email, clientId, String(b.scope ?? "").split(/\s+/).filter(Boolean), true);
    const code = randomBytes(20).toString("hex");
    this.pendingCodes().set(code, {
      email: user.email, scope: granted.join(" "), redirectUri: "postmessage", clientId,
      nonce: null, codeChallenge: null, codeChallengeMethod: null, created_at: Date.now(),
    });
    this.codes.set(code, { email: user.email, clientId, accessType: "offline", keepRefresh: firstConsent });
    return c.json({ code, scope: granted.join(" "), authuser: "0", prompt: firstConsent ? "consent" : "none" });
  }

  private async approve(c: C, p: Record<string, string>, emailIn: string, requested?: string) {
    let user = this.findUser(emailIn);
    if (!user) return this.errorPage(c, 400, "invalid_request", `Unknown user '${emailIn}'.`);
    const clientId = p.client_id ?? "";
    const info = this.info(c, "authorize");
    const s = this.resolve(c, info, { override: requested, clientId, email: user.email })?.name;
    const bound = isScenario(requested) && !APPLIES[requested](info) ? requested : undefined;
    const back = new URL(p.redirect_uri ?? "");
    const implicit = responseTypeOf(p) !== "code";
    const fail = (error: string) => {
      // The implicit flow answers in the URL fragment, the code flow in the query.
      const q = new URLSearchParams({ error, ...(p.state ? { state: p.state } : {}) });
      if (implicit) back.hash = q.toString();
      else q.forEach((v, k) => back.searchParams.set(k, v));
      return c.redirect(back.toString(), 302);
    };
    if (s && AUTHORIZE_ERRORS[s]) return this.errorPage(c, AUTHORIZE_ERRORS[s]![0], s, AUTHORIZE_ERRORS[s]![1]);
    if (s === "consent_denied") return fail("access_denied");
    user = this.consentUser(s, user);
    const { granted, firstConsent } = this.grant(s, user.email, clientId, (p.scope ?? "").split(/\s+/).filter(Boolean), p.include_granted_scopes === "true");
    const prompt = firstConsent || (p.prompt ?? "").includes("consent") ? "consent" : "none";

    if (implicit) {
      const types = new Set(responseTypeOf(p).split(" "));
      const frag = new URLSearchParams();
      let accessToken: string | undefined;
      if (types.has("token")) {
        accessToken = this.mintTokens(user.email, clientId, granted, { refresh: false, bound }).at;
        frag.set("access_token", accessToken);
        frag.set("token_type", "Bearer");
        frag.set("expires_in", "3599");
      }
      if (types.has("id_token")) {
        frag.set("id_token", await this.idToken({ email: user.email, clientId, scopes: granted, accessToken, nonce: p.nonce, scenario: bound }));
      }
      if (p.state) frag.set("state", p.state);
      frag.set("scope", granted.join(" "));
      frag.set("authuser", "0");
      frag.set("prompt", prompt);
      back.hash = frag.toString();
      return c.redirect(back.toString(), 302);
    }

    const form = new URLSearchParams({
      email: user.email,
      // emulate checks the exact URI; give it the registered one and redirect to the real one below.
      redirect_uri: this.registeredRedirect(p.redirect_uri ?? "", this.gs.oauthClients.findOneBy("client_id", clientId)?.redirect_uris ?? []) ?? p.redirect_uri ?? "",
      scope: granted.join(" "),
      state: p.state ?? "",
      client_id: clientId,
      nonce: p.nonce ?? "",
      code_challenge: p.code_challenge ?? "",
      code_challenge_method: p.code_challenge_method ?? "",
    });
    const res = await this.internal(c, {
      url: `${this.baseUrl}/o/oauth2/v2/auth/callback`,
      method: "POST",
      body: form.toString(),
      contentType: "application/x-www-form-urlencoded",
    });
    const location = res.headers.get("location");
    if (!location) return res;
    const code = new URL(location).searchParams.get("code")!;
    const url = new URL(p.redirect_uri ?? "");
    url.searchParams.set("code", code);
    if (p.state) url.searchParams.set("state", p.state);
    this.codes.set(code, {
      email: user.email,
      clientId,
      bound,
      accessType: p.access_type === "offline" ? "offline" : "online",
      keepRefresh: p.access_type === "offline" && (firstConsent || (p.prompt ?? "").includes("consent")),
      nonce: p.nonce || undefined,
    });
    url.searchParams.set("scope", granted.join(" "));
    url.searchParams.set("authuser", "0");
    url.searchParams.set("prompt", prompt);
    url.searchParams.set("iss", this.issuer);
    return c.redirect(url.toString(), 302);
  }

  // ---------- token ----------

  private async token(c: C) {
    const body = await readParams(c.req.raw);
    const basic = c.req.header("authorization")?.match(/^Basic\s+(\S+)/i)?.[1];
    if (basic) {
      const [id, secret] = Buffer.from(basic, "base64").toString().split(":").map(decodeURIComponent);
      body.client_id ??= id!;
      body.client_secret ??= secret ?? "";
    }
    if (body.grant_type === DEVICE_GRANT) return this.deviceToken(c, body);
    if (body.grant_type === JWT_BEARER) return this.jwtBearer(c, body);
    const refresh = body.grant_type === "refresh_token";
    const meta = refresh ? undefined : this.codes.get(body.code ?? "");
    const rtRec = refresh ? this.refreshTokens().get(body.refresh_token ?? "") : undefined;
    const clientId = body.client_id ?? "";
    const email = meta?.email ?? rtRec?.email;
    const info = this.info(c, refresh ? "refresh" : "token");
    const sc = this.resolve(c, info, { bound: meta?.bound, clientId, email });
    const s = sc?.name;
    if (sc?.fromBound && meta) meta.bound = undefined;

    if (s === "slow") await sleep(sc!.delayMs);
    if (s === "rate_limited") return oauthError(c, 429, "rate_limit_exceeded", "Rate Limit Exceeded");
    if (s === "server_error") return oauthError(c, 500, "internal_failure", "Backend Error");
    if (s === "invalid_client") return oauthError(c, 401, "invalid_client", "The OAuth client was not found.");
    if (s === "deleted_client") return oauthError(c, 401, "deleted_client", "The OAuth client was deleted.");
    if (s === "code_expired" || s === "code_reused") {
      this.pendingCodes().delete(body.code ?? "");
      this.codes.delete(body.code ?? "");
      return oauthError(c, 400, "invalid_grant", "Bad Request");
    }
    if (s === "pkce_mismatch") return oauthError(c, 400, "invalid_grant", "Invalid code verifier.");
    if ((s === "refresh_token_revoked" || s === "revoked_in_google_settings") && rtRec) {
      this.revokeGrant(rtRec.email, rtRec.clientId);
      return oauthError(c, 400, "invalid_grant", "Token has been expired or revoked.");
    }

    const res = await this.internal(c, {
      url: `${this.baseUrl}/oauth2/token`,
      method: "POST",
      body: new URLSearchParams(body).toString(),
      contentType: "application/x-www-form-urlencoded",
    });
    const json = (await res.json()) as Record<string, string | number | undefined>;
    if (res.status !== 200) {
      const d = String(json.error_description ?? "");
      return c.json({ ...json, error_description: GOOGLE_TOKEN_ERRORS[d] ?? d }, res.status as 400);
    }

    const scopes = String(json.scope ?? "").split(/\s+/).filter(Boolean);
    const userEmail = email ?? this.accessTokens().get(String(json.access_token))?.email ?? "";
    const names = this.renameTokens(String(json.access_token), json.refresh_token ? String(json.refresh_token) : undefined);
    const out: Record<string, unknown> = { access_token: names.at, expires_in: 3599 };
    const key = `${userEmail}|${clientId}`;

    if (!refresh) {
      this.codes.delete(String(body.code));
      const keep = meta?.keepRefresh && s !== "no_refresh_token";
      if (names.rt && keep) {
        out.refresh_token = names.rt;
        const order = this.refreshOrder.get(key) ?? [];
        // Google keeps a limited number of refresh tokens per user and client; the oldest stop working.
        const limit = s === "refresh_token_limit" ? 1 : 100;
        order.push(names.rt);
        while (order.length > limit) this.refreshTokens().delete(order.shift()!);
        this.refreshOrder.set(key, order);
      } else if (names.rt) {
        this.refreshTokens().delete(names.rt);
        this.accessTokens().get(names.at)!.refreshToken = undefined;
      }
    }
    const bound = meta?.bound; // a scenario picked on the consent page that acts on API calls
    this.tokens.set(names.at, { email: userEmail, clientId, bound, accessType: refresh ? "offline" : (meta?.accessType ?? "online") });

    out.scope = json.scope;
    out.token_type = "Bearer";
    if (scopes.includes("openid")) {
      out.id_token = await this.idToken({ email: userEmail, clientId, scopes, accessToken: names.at, nonce: refresh ? undefined : meta?.nonce, scenario: s });
    }
    return c.json(out, 200, { "Cache-Control": "no-cache, no-store, max-age=0, must-revalidate", Pragma: "no-cache" });
  }

  // ---------- device flow (limited-input-device guide) ----------

  /** 401 invalid_client when clients are seeded and this one is unknown, or (when checked) its secret is wrong. */
  private clientError(c: C, clientId: string, secret?: string) {
    const clients = this.gs.oauthClients.all();
    if (!clients.length) return undefined;
    const client = clients.find((x) => x.client_id === clientId);
    if (!client) return oauthError(c, 401, "invalid_client", "The OAuth client was not found.");
    if (secret !== undefined && secret !== client.client_secret) return oauthError(c, 401, "invalid_client", "Unauthorized");
    return undefined;
  }

  private async deviceCode(c: C) {
    const b = await readParams(c.req.raw);
    const bad = this.clientError(c, b.client_id ?? "");
    if (bad) return bad;
    const scopes = (b.scope ?? "").split(/\s+/).filter(Boolean);
    if (!scopes.length) return oauthError(c, 400, "invalid_request", "Missing required parameter: scope");
    if (scopes.some((x) => !DEVICE_SCOPES.has(x))) return oauthError(c, 400, "invalid_scope", "Invalid OAuth scope or ID token audience provided.");
    const letters = () => Array.from({ length: 4 }, () => "BCDFGHJKLMNPQRSTVWXZ"[randomInt(20)]).join("");
    const userCode = `${letters()}-${letters()}`;
    const deviceCode = "AH-1" + randomBytes(32).toString("base64url");
    this.devices.set(deviceCode, { clientId: b.client_id ?? "", scopes, userCode, createdAt: Date.now(), status: "pending" });
    return c.json({
      device_code: deviceCode,
      user_code: userCode,
      verification_url: `${this.baseUrl}/device`, // Google's field name is verification_url, not RFC 8628's verification_uri
      expires_in: 1800,
      interval: this.config.device_poll_interval ?? 5,
    });
  }

  /** The user's side: approve or deny the device showing `userCode`. Returns an error message, or undefined. */
  approveDevice(userCode: string, email: string, deny = false) {
    const d = [...this.devices.values()].find((x) => x.userCode === userCode.trim().toUpperCase() && x.status === "pending");
    if (!d) return "That code didn't work. Check the code and try again.";
    if (deny) {
      d.status = "denied";
      return undefined;
    }
    const user = this.findUser(email);
    if (!user) return `Unknown user '${email}'.`;
    d.status = "approved";
    d.email = user.email;
    return undefined;
  }

  private devicePage(c: C, message?: string) {
    const code = escapeHtml(c.req.query("user_code") ?? "");
    const users = this.gs.users.all().filter((u) => !this.serviceAccounts.has(u.email));
    return c.html(`<!doctype html><html><head><meta charset="utf-8"><title>Connect a device - Google Accounts (simulated)</title>
<style>body{font-family:system-ui,sans-serif;background:#f0f4f9;margin:0}main{max-width:480px;margin:48px auto;background:#fff;border-radius:16px;padding:32px}
input{font:inherit;font-size:20px;letter-spacing:2px;padding:8px;width:100%;box-sizing:border-box;text-transform:uppercase}button{display:block;width:100%;margin:8px 0;padding:10px;border:1px solid #dadce0;border-radius:8px;background:#fff;font:inherit;cursor:pointer;text-align:left}</style></head>
<body><main><h1>Connect a device</h1>${message ? `<p role="status">${escapeHtml(message)}</p>` : ""}
<form method="post" action="/device"><label for="user_code">Enter the code displayed on your device</label>
<input id="user_code" name="user_code" value="${code}" autocomplete="off">
${users.map((u) => `<button name="email" value="${escapeHtml(u.email)}">Continue as ${escapeHtml(u.name)} (${escapeHtml(u.email)})</button>`).join("")}
<button name="action" value="deny">Deny</button></form></main></body></html>`);
  }

  private deviceToken(c: C, b: Record<string, string>) {
    const bad = this.clientError(c, b.client_id ?? "", b.client_secret ?? "");
    if (bad) return bad;
    const d = this.devices.get(b.device_code ?? "");
    if (!d || d.clientId !== (b.client_id ?? "")) {
      return oauthError(c, 400, "invalid_grant", "The code parameter value is invalid, has already been claimed or cannot be parsed.");
    }
    const now = Date.now();
    if (now - d.createdAt > 1800_000) {
      this.devices.delete(b.device_code!);
      return oauthError(c, 400, "expired_token", "Expired device code"); // shortcut: Google does not document this body; from RFC 8628
    }
    const tooSoon = d.lastPoll !== undefined && now - d.lastPoll < (this.config.device_poll_interval ?? 5) * 1000;
    d.lastPoll = now;
    if (d.status === "denied") {
      this.devices.delete(b.device_code!);
      return oauthError(c, 403, "access_denied", "Forbidden");
    }
    if (tooSoon) return oauthError(c, 403, "slow_down", "Forbidden");
    if (d.status === "pending") return oauthError(c, 428, "authorization_pending", "Precondition Required");
    this.devices.delete(b.device_code!);
    return this.tokenResponse(d.email!, d.clientId, d.scopes, { refresh: true });
  }

  /** A token response for minted tokens: device flow always gets a refresh token. */
  private async tokenResponse(email: string, clientId: string, scopes: string[], o: { refresh: boolean }) {
    const t = this.mintTokens(email, clientId, scopes, o);
    return new Response(JSON.stringify({
      access_token: t.at,
      expires_in: 3599,
      ...(t.rt ? { refresh_token: t.rt } : {}),
      scope: scopes.join(" "),
      token_type: "Bearer",
      ...(scopes.includes("openid") ? { id_token: await this.idToken({ email, clientId, scopes, accessToken: t.at }) } : {}),
    }), { headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-cache, no-store, max-age=0, must-revalidate" } });
  }

  // ---------- service accounts (service-account guide) ----------

  /** Creates a service account and its RSA key; it also exists as a user, so it can own a calendar. */
  addServiceAccount(sa: MockServiceAccount) {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const rec: ServiceAccount = {
      email: sa.client_email,
      clientId: subFor(sa.client_email),
      keyId: randomBytes(20).toString("hex"),
      projectId: sa.project_id ?? sa.client_email.split("@")[1]?.split(".")[0] ?? "test-project",
      privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }) as string,
      publicKey,
      cert: selfSignedCert(publicKey, privateKey),
      delegation: sa.domain_wide_delegation === true,
    };
    this.serviceAccounts.set(rec.email, rec);
    this.addUsers([{ email: rec.email, name: rec.email, hd: "", sub: rec.clientId }]);
    return this.serviceAccountKey(rec.email)!;
  }

  /** The JSON key file, as the Cloud console downloads it, with URLs pointing at the simulator. */
  serviceAccountKey(email: string) {
    const sa = this.serviceAccounts.get(email);
    if (!sa) return undefined;
    return {
      type: "service_account",
      project_id: sa.projectId,
      private_key_id: sa.keyId,
      private_key: sa.privateKeyPem,
      client_email: sa.email,
      client_id: sa.clientId,
      auth_uri: `${this.baseUrl}/o/oauth2/auth`,
      token_uri: `${this.baseUrl}/token`,
      auth_provider_x509_cert_url: `${this.baseUrl}/oauth2/v1/certs`,
      client_x509_cert_url: `${this.baseUrl}/robot/v1/metadata/x509/${encodeURIComponent(sa.email)}`,
      universe_domain: "googleapis.com",
    };
  }

  private async jwtBearer(c: C, b: Record<string, string>) {
    const assertion = b.assertion ?? "";
    let claims: Record<string, unknown>;
    try {
      claims = decodeJwt(assertion);
    } catch {
      return oauthError(c, 400, "invalid_grant", "Invalid JWT Signature.");
    }
    const sa = this.serviceAccounts.get(String(claims.iss));
    try {
      if (!sa) throw new Error("unknown service account");
      await compactVerify(assertion, sa.publicKey);
    } catch {
      return oauthError(c, 400, "invalid_grant", "Invalid JWT Signature.");
    }
    const now = Date.now() / 1000;
    const iat = Number(claims.iat), exp = Number(claims.exp);
    if (!(exp > now && iat <= now + 300 && exp - iat <= 3600)) {
      return oauthError(c, 400, "invalid_grant",
        "Invalid JWT: Token must be a short-lived token (60 minutes) and in a reasonable timeframe. Check your iat and exp values in the JWT claim.");
    }
    const audiences = ["https://oauth2.googleapis.com/token", "https://www.googleapis.com/oauth2/v4/token", "https://accounts.google.com/o/oauth2/token"];
    const aud = String(claims.aud);
    if (!audiences.includes(aud) && !aud.startsWith(this.baseUrl)) return oauthError(c, 400, "invalid_grant", "Invalid JWT: Failed audience check.");
    if (typeof claims.target_audience === "string") {
      // An ID token for calling Cloud Run, IAP or Cloud Functions as this service account.
      const t = Math.floor(now);
      const idToken = await this.keys.sign({ iss: this.issuer, aud: claims.target_audience, azp: sa.clientId, sub: sa.clientId, email: sa.email, email_verified: true, iat: t, exp: t + 3600 });
      return c.json({ id_token: idToken });
    }
    const scopes = String(claims.scope ?? "").split(/\s+/).filter(Boolean);
    if (!scopes.length) return oauthError(c, 400, "invalid_scope", "Invalid OAuth scope or ID token audience provided.");
    let email = sa.email;
    if (claims.sub && claims.sub !== sa.email) {
      if (!sa.delegation) return oauthError(c, 401, "unauthorized_client", "Unauthorized client or scope in request.");
      const user = this.gs.users.findOneBy("email", String(claims.sub));
      if (!user) return oauthError(c, 400, "invalid_grant", "Invalid email or User ID");
      email = user.email;
    }
    const t = this.mintTokens(email, sa.clientId, scopes, { refresh: false });
    return c.json({ access_token: t.at, expires_in: 3599, scope: scopes.join(" "), token_type: "Bearer" });
  }

  private async revoke(c: C) {
    const token = (await readParams(c.req.raw)).token ?? "";
    const at = this.accessTokens().get(token);
    const rt = this.refreshTokens().get(token);
    if (!at && !rt) return oauthError(c, 400, "invalid_token", "Token expired or revoked");
    const email = at?.email ?? rt!.email;
    const clientId = rt?.clientId ?? this.tokens.get(token)?.clientId ?? "";
    this.revokeGrant(email, clientId);
    // An access token without our metadata (should not happen) is still removed.
    this.accessTokens().delete(token);
    return c.body(null, 200);
  }

  private async tokeninfo(c: C) {
    const p = await readParams(c.req.raw);
    const invalid = () => oauthError(c, 400, "invalid_token", "Invalid Value");
    if (p.id_token) {
      try {
        const { payload, protectedHeader } = await this.keys.verify(p.id_token);
        return c.json({
          ...Object.fromEntries(Object.entries(payload).map(([k, v]) => [k, String(v)])),
          alg: protectedHeader.alg,
          kid: protectedHeader.kid,
          typ: protectedHeader.typ,
        });
      } catch {
        return invalid();
      }
    }
    const token = p.access_token ?? this.bearer(c);
    const rec = token ? this.accessTokens().get(token) : undefined;
    if (!token || !rec || rec.expiresAt <= Date.now()) return invalid();
    const meta = this.tokens.get(token);
    const user = this.gs.users.findOneBy("email", rec.email)!;
    const exp = Math.floor(rec.expiresAt / 1000);
    const emailScope = rec.scopes.some((s) => s === "email" || s === g("userinfo.email"));
    return c.json({
      azp: meta?.clientId ?? "",
      aud: meta?.clientId ?? "",
      sub: user.uid,
      scope: rec.scopes.join(" "),
      exp: String(exp),
      expires_in: String(Math.max(0, exp - Math.floor(Date.now() / 1000))),
      ...(emailScope ? { email: this.shownEmail(user.email), email_verified: String(user.email_verified) } : {}),
      access_type: meta?.accessType ?? "online",
    });
  }

  /** Legacy v1 shape: issued_to / user_id / verified_email, numbers and booleans rather than strings. */
  private async tokeninfoV1(c: C) {
    const token = (await readParams(c.req.raw)).access_token;
    if (!token) return this.tokeninfo(c);
    const rec = this.accessTokens().get(token);
    if (!rec || rec.expiresAt <= Date.now()) return oauthError(c, 400, "invalid_token", "Invalid Value");
    const meta = this.tokens.get(token);
    const user = this.gs.users.findOneBy("email", rec.email)!;
    const emailScope = rec.scopes.some((s) => s === "email" || s === g("userinfo.email"));
    return c.json({
      issued_to: meta?.clientId ?? "",
      audience: meta?.clientId ?? "",
      user_id: user.uid,
      scope: rec.scopes.join(" "),
      expires_in: Math.max(0, Math.floor((rec.expiresAt - Date.now()) / 1000)),
      ...(emailScope ? { email: this.shownEmail(user.email), verified_email: user.email_verified } : {}),
      access_type: meta?.accessType ?? "online",
    });
  }

  private userinfo(c: C, path: string) {
    const a = this.authed(c, USERINFO);
    if (a instanceof Response) {
      return path === "/oauth2/v3/userinfo" && a.status === 401 ? oauthError(c, 401, "invalid_request", "Invalid Credentials") : a;
    }
    const u = this.gs.users.findOneBy("email", a.email)!;
    const email = a.scopes.some((s) => s === "email" || s === g("userinfo.email"));
    const profile = a.scopes.some((s) => s === "profile" || s === g("userinfo.profile"));
    const prof = profile ? { name: u.name, given_name: u.given_name, family_name: u.family_name, picture: u.picture ?? DEFAULT_PICTURE } : {};
    const hd = u.hd ? { hd: u.hd } : {};
    if (LEGACY_USERINFO.has(path) && !(this.config.emulate_compat && path === "/oauth2/v2/userinfo")) {
      // v2 is the legacy shape: id / verified_email instead of sub / email_verified.
      return c.json({ id: u.uid, ...(email ? { email: this.shownEmail(u.email), verified_email: u.email_verified } : {}), ...prof, ...hd });
    }
    return c.json({ sub: u.uid, ...prof, ...(email ? { email: this.shownEmail(u.email), email_verified: u.email_verified } : {}), ...hd });
  }

  // ---------- API scenarios ----------

  private async apiScenario(c: C, next: Next) {
    const token = this.bearer(c);
    const meta = token ? this.tokens.get(token) : undefined;
    // A service account has no mailbox: Gmail needs domain-wide delegation (a `sub` claim), as at Google.
    if (meta && this.serviceAccounts.has(meta.email) && /^\/(upload\/)?gmail\//.test(new URL(c.req.url).pathname)) {
      return googleError(c, 400, "Precondition check failed.", "failedPrecondition", "FAILED_PRECONDITION");
    }
    const sc = this.resolve(c, this.info(c, "api"), { bound: meta?.bound, clientId: meta?.clientId, email: meta?.email });
    if (!sc) return next();
    if (sc.fromBound && meta) meta.bound = undefined;
    switch (sc.name) {
      case "slow":
        await sleep(sc.delayMs);
        return next();
      case "access_token_expired": {
        const rec = token ? this.accessTokens().get(token) : undefined;
        if (rec) rec.expiresAt = Date.now() - 1;
        return next();
      }
      case "revoked_in_google_settings":
        if (meta) this.revokeGrant(meta.email, meta.clientId);
        return next();
      case "rate_limited":
      case "gmail_rate_limited":
      case "calendar_rate_limited":
        return googleError(c, 429, "Rate Limit Exceeded", "rateLimitExceeded", "RESOURCE_EXHAUSTED", "usageLimits");
      case "server_error":
        return googleError(c, 500, "Backend Error", "backendError", "INTERNAL");
      case "gmail_insufficient_scope":
        return googleError(c, 403, "Request had insufficient authentication scopes.", "insufficientPermissions", "PERMISSION_DENIED");
      case "gmail_message_not_found":
        return googleError(c, 404, "Requested entity was not found.", "notFound", "NOT_FOUND");
      case "calendar_sync_token_expired":
        return syncTokenGone(c);
      case "drive_rate_limited":
        return googleError(c, 403, "User Rate Limit Exceeded", "userRateLimitExceeded", undefined, "usageLimits");
      case "drive_storage_quota_exceeded":
        return googleError(c, 403, "The user's Drive storage quota has been exceeded.", "storageQuotaExceeded");
      case "drive_file_not_found": {
        const id = new URL(c.req.url).pathname.split("/").pop();
        return googleError(c, 404, `File not found: ${id}.`, "notFound", undefined, "global", { locationType: "parameter", location: "fileId" });
      }
      // The People API answers in google.rpc style, with status and ErrorInfo details.
      case "contacts_sync_token_expired":
        return c.json({ error: { code: 400, message: "Sync token is expired. Clear local cache and retry call without the sync token.", status: "FAILED_PRECONDITION",
          details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "EXPIRED_SYNC_TOKEN", domain: "people.googleapis.com" }] } }, 400);
      case "contacts_rate_limited":
        return c.json({ error: { code: 429, message: "Quota exceeded for quota metric 'Read requests' and limit 'Read requests per minute per user'.", status: "RESOURCE_EXHAUSTED",
          details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "RATE_LIMIT_EXCEEDED", domain: "googleapis.com" }] } }, 429);
      case "calendar_event_conflict":
        return googleError(c, 409, "The requested identifier already exists.", "duplicate");
      default:
        return next();
    }
  }

  // ---------- Calendar: sync tokens, get, patch, update ----------

  private calendarFor(email: string, id: string) {
    const cals = this.gs.calendars.findBy("user_email", email);
    return id === "primary" ? cals.find((x) => x.primary) ?? cals[0] : cals.find((x) => x.google_id === id);
  }

  private recordChange(email: string, cal: string, id: string) {
    this.calChanges.push({ seq: ++this.seq, email, cal, id });
  }

  private syncToken() {
    return Buffer.from(`s:${this.seq}`).toString("base64url");
  }

  // Adapted from emulate's formatCalendarEventResource (Apache-2.0), modified to add the fields Google returns.
  private formatEvent(e: ReturnType<GoogleMock["gs"]["calendarEvents"]["all"]>[number]) {
    const cal = this.calendarFor(e.user_email, e.calendar_google_id);
    const tz = cal?.time_zone ?? "UTC";
    const range = (dt: string | null, d: string | null) => (dt ? { dateTime: dt, timeZone: tz } : { date: d ?? undefined, timeZone: tz });
    return this.enrichEvent(
      {
        kind: "calendar#event",
        id: e.google_id,
        status: e.status,
        htmlLink: e.html_link ?? undefined,
        hangoutLink: e.hangout_link ?? undefined,
        summary: e.summary,
        description: e.description ?? undefined,
        location: e.location ?? undefined,
        created: e.created_at,
        updated: e.updated_at,
        start: range(e.start_date_time, e.start_date),
        end: range(e.end_date_time, e.end_date),
        attendees: e.attendees.length
          ? e.attendees.map((a) => ({
              email: a.email,
              displayName: a.display_name ?? undefined,
              responseStatus: a.response_status ?? "needsAction",
              organizer: a.organizer || undefined,
              self: a.self || undefined,
            }))
          : undefined,
        transparency: e.transparency ?? undefined,
      },
      e.user_email,
    );
  }

  /** Adds fields Google always returns that emulate leaves out; the etag changes when the event changes. */
  private enrichEvent(ev: Record<string, unknown>, email: string) {
    return {
      ...ev,
      etag: `"${Date.parse(String(ev.updated ?? new Date().toISOString()))}000"`,
      iCalUID: `${ev.id}@google.com`,
      sequence: ev.sequence ?? 0,
      creator: ev.creator ?? { email, self: true },
      organizer: ev.organizer ?? { email, self: true },
      reminders: ev.reminders ?? { useDefault: true },
      eventType: ev.eventType ?? "default",
    };
  }

  private calendarRoutes() {
    const events = "/calendar/v3/calendars/:calendarId/events";
    const one = `${events}/:eventId`;
    const findEvent = (email: string, calId: string, eventId: string) => {
      const cal = this.calendarFor(email, calId);
      return cal && this.gs.calendarEvents.findBy("user_email", email).find((e) => e.calendar_google_id === cal.google_id && e.google_id === eventId);
    };
    const notFound = (c: C) => googleError(c, 404, "Not Found", "notFound");

    this.on("GET", events, async (c) => {
      const a = this.authed(c, CAL_READ);
      if (a instanceof Response) return a;
      const cal = this.calendarFor(a.email, c.req.param("calendarId"));
      const header = { summary: cal?.summary, timeZone: cal?.time_zone ?? "UTC", accessRole: cal?.access_role ?? "owner", defaultReminders: [] };
      const syncToken = c.req.query("syncToken");
      if (syncToken) {
        const since = Number(Buffer.from(syncToken, "base64url").toString().replace(/^s:/, ""));
        if (!cal || !Number.isInteger(since) || since < this.minSeq || since > this.seq) {
          return syncTokenGone(c);
        }
        const ids = [...new Set(this.calChanges.filter((x) => x.seq > since && x.email === a.email && x.cal === cal.google_id).map((x) => x.id))];
        const items = ids.map((id) => {
          const e = findEvent(a.email, cal.google_id, id);
          return e ? this.formatEvent(e) : { kind: "calendar#event", etag: `"${Date.now()}000"`, id, status: "cancelled" };
        });
        return c.json({ kind: "calendar#events", etag: `"${this.seq}"`, ...header, updated: new Date().toISOString(), items, nextSyncToken: this.syncToken() });
      }
      const res = await this.internal(c);
      if (res.status !== 200) return res;
      const json = (await res.json()) as { items: Record<string, unknown>[]; nextPageToken?: string };
      return c.json({
        kind: "calendar#events",
        etag: `"${this.seq}"`,
        ...header,
        updated: new Date().toISOString(),
        items: json.items.map((ev) => this.enrichEvent(ev, a.email)),
        ...(json.nextPageToken ? { nextPageToken: json.nextPageToken } : { nextSyncToken: this.syncToken() }),
      });
    });

    this.on("POST", events, async (c) => {
      const res = await this.internal(c);
      if (res.status !== 200) return res;
      const ev = (await res.json()) as Record<string, unknown>;
      const email = this.accessTokens().get(this.bearer(c) ?? "")?.email ?? "";
      const cal = this.calendarFor(email, c.req.param("calendarId"));
      // emulate ignores a client-chosen id; Google keeps it (checked for format and uniqueness in strict.ts).
      const wanted = ((await c.req.raw.clone().json().catch(() => ({}))) as { id?: string }).id;
      if (wanted && cal) {
        const rec = this.gs.calendarEvents.findBy("user_email", email).find((e) => e.google_id === ev.id);
        if (rec) {
          const renamed = this.gs.calendarEvents.update(rec.id, { google_id: wanted, html_link: String(rec.html_link ?? "").replace(String(ev.id), wanted) })!;
          this.recordChange(email, cal.google_id, wanted);
          return c.json(this.formatEvent(renamed));
        }
      }
      if (cal) this.recordChange(email, cal.google_id, String(ev.id));
      return c.json(this.enrichEvent(ev, email));
    });

    // freebusy.query: calendars the user cannot see come back with an error entry, not as an HTTP error (reference).
    this.on("POST", "/calendar/v3/freeBusy", async (c) => {
      const res = await this.internal(c);
      if (res.status !== 200) return res;
      const json = (await res.json()) as { calendars: Record<string, unknown> };
      const b = (await c.req.raw.clone().json().catch(() => ({}))) as { items?: { id?: string }[] };
      for (const { id } of b.items ?? []) {
        if (id && !(id in json.calendars)) json.calendars[id] = { errors: [{ domain: "global", reason: "notFound" }], busy: [] };
      }
      return c.json(json);
    });

    this.on("DELETE", one, async (c) => {
      const res = await this.internal(c);
      const email = this.accessTokens().get(this.bearer(c) ?? "")?.email ?? "";
      const cal = this.calendarFor(email, c.req.param("calendarId"));
      if (res.status === 204 && cal) this.recordChange(email, cal.google_id, c.req.param("eventId"));
      return res.status === 404 ? googleError(c, 404, "Not Found", "notFound") : res; // the errors guide's 404 wording
    });

    this.on("GET", one, (c) => {
      const a = this.authed(c, CAL_READ);
      if (a instanceof Response) return a;
      const e = findEvent(a.email, c.req.param("calendarId"), c.req.param("eventId"));
      return e ? c.json(this.formatEvent(e)) : notFound(c);
    });

    const write = (replace: boolean) => async (c: C) => {
      const a = this.authed(c, CAL_WRITE);
      if (a instanceof Response) return a;
      const e = findEvent(a.email, c.req.param("calendarId"), c.req.param("eventId"));
      if (!e) return notFound(c);
      let b: Record<string, any>;
      try {
        b = (await c.req.raw.clone().json()) as Record<string, any>;
      } catch {
        return googleError(c, 400, "Parse Error", "parseError");
      }
      const has = (k: string) => replace || k in b;
      const patch: Record<string, unknown> = {};
      for (const k of ["summary", "description", "location", "status", "transparency"]) if (has(k)) patch[k] = b[k] ?? null;
      if (has("start")) { patch.start_date_time = b.start?.dateTime ?? null; patch.start_date = b.start?.date ?? null; }
      if (has("end")) { patch.end_date_time = b.end?.dateTime ?? null; patch.end_date = b.end?.date ?? null; }
      if (has("attendees")) {
        patch.attendees = (b.attendees ?? []).map((x: any) => ({
          email: x.email,
          display_name: x.displayName ?? null,
          response_status: x.responseStatus ?? null,
          organizer: x.organizer === true,
          self: x.email === a.email,
        }));
      }
      if (replace && !(b.start && b.end)) return googleError(c, 400, "Missing end time.", "required");
      const updated = this.gs.calendarEvents.update(e.id, patch)!;
      this.recordChange(a.email, updated.calendar_google_id, updated.google_id);
      return c.json(this.formatEvent(updated));
    };
    this.on("PATCH", one, write(false));
    this.on("PUT", one, write(true));
  }

  // ---------- control API ----------

  private async control(c: C) {
    const path = new URL(c.req.url).pathname.replace(/^\/__mock/, "");
    const m = c.req.method;
    const body = m === "POST" ? ((await c.req.raw.clone().json().catch(() => ({}))) as Record<string, any>) : {};
    if (m === "GET" && path === "/health") return c.json({ ok: true });
    if (m === "GET" && path === "/scenarios") return c.json({ scenarios: SCENARIOS });
    if (path === "/scenario" && m === "POST") {
      if (!isScenario(body.name)) return c.json({ error: `Unknown scenario '${body.name}'.`, scenarios: SCENARIOS }, 400);
      const entry: QueueEntry = { name: body.name, once: body.once === true, client_id: body.client_id, user: body.user, delay_ms: body.delay_ms };
      // A standing scenario replaces the previous standing one; one-shot scenarios queue up in order.
      if (!entry.once) this.queue = this.queue.filter((e) => e.once);
      this.queue.push(entry);
      return c.json({ queue: this.queue });
    }
    if (path === "/scenario" && m === "DELETE") {
      this.queue = [];
      return c.json({ queue: [] });
    }
    if (path === "/scenario" && m === "GET") return c.json({ queue: this.queue });
    if (path === "/requests" && m === "GET") return c.json({ requests: this.requests });
    if (path === "/requests" && m === "DELETE") {
      this.requests.length = 0;
      return c.json({ requests: [] });
    }
    if (path === "/reset" && m === "POST") {
      this.reset();
      return c.json({ ok: true });
    }
    if (path === "/users" && m === "GET") {
      return c.json({ users: this.gs.users.all().map((u) => ({ sub: u.uid, email: u.email, name: u.name, hd: u.hd, email_verified: u.email_verified })) });
    }
    if (path === "/users" && m === "POST") {
      const users = (Array.isArray(body.users) ? body.users : [body]) as MockUser[];
      if (!users.every((u) => typeof u?.email === "string")) return c.json({ error: "Each user needs an email." }, 400);
      this.addUsers(users);
      return c.json({ users: users.map((u) => ({ email: u.email, sub: this.gs.users.findOneBy("email", u.email)?.uid })) });
    }
    if (path === "/service-accounts" && m === "POST") {
      if (typeof body.client_email !== "string") return c.json({ error: "client_email is required." }, 400);
      return c.json(this.addServiceAccount(body as MockServiceAccount));
    }
    const saKey = path.match(/^\/service-accounts\/([^/]+)\/key$/);
    if (saKey && m === "GET") {
      const key = this.serviceAccountKey(decodeURIComponent(saKey[1]!));
      return key ? c.json(key) : c.json({ error: "Unknown service account." }, 404);
    }
    if (path === "/device" && m === "POST") {
      const err = this.approveDevice(String(body.user_code ?? ""), String(body.user ?? "alice"), body.deny === true);
      return err ? c.json({ error: err }, 400) : c.json({ ok: true });
    }
    if (path === "/time" && m === "POST") {
      const seconds = Number(body.advance_seconds);
      if (!Number.isFinite(seconds) || seconds < 0) return c.json({ error: "advance_seconds must be a number >= 0." }, 400);
      this.advanceTime(seconds);
      return c.json({ advanced_seconds: seconds });
    }
    if (path === "/keys/rotate" && m === "POST") {
      await this.keys.rotate();
      return c.json(this.keys.jwks());
    }
    return c.json({ error: `No control endpoint ${m} /__mock${path}` }, 404);
  }
}
