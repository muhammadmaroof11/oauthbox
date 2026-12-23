import { createHash, randomBytes } from "node:crypto";
import { createServer as createNetServer } from "node:net";
import type { Server } from "node:http";
import { createServer, serve } from "@emulators/core";
import { GoogleMock } from "./mock.js";
import { interceptGoogle } from "./intercept.js";
import { loadConfig, type MockConfig } from "./seed.js";

import type { ScenarioName } from "./scenarios.js";
export { SCENARIOS, Scenario, type ScenarioName } from "./scenarios.js";
export type { MockConfig, MockUser, MockClient } from "./seed.js";
export { GoogleMock };

export interface StartOptions {
  /** 0 (default) picks a free port. */
  port?: number;
  host?: string;
  /** Path to google-mock.yaml / .json, or the config itself. */
  seed?: string | MockConfig;
}

export interface SignInOptions {
  user?: string;
  scopes?: string[];
  scenario?: ScenarioName;
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  accessType?: "online" | "offline";
  nonce?: string;
  /** Extra authorize parameters, e.g. { prompt: "consent" }. */
  params?: Record<string, string>;
}

export const DEFAULT_CLIENT = {
  clientId: "test-client.apps.googleusercontent.com",
  clientSecret: "GOCSPX-test-secret",
  redirectUri: "http://localhost:8000/callback",
};

export interface RunningMock {
  url: string;
  mock: GoogleMock;
  stop(): Promise<void>;
  /** For google-auth-library: `new OAuth2Client({ clientId, clientSecret, endpoints: google.endpoints })`. */
  endpoints: {
    oauth2AuthBaseUrl: string;
    oauth2TokenUrl: string;
    oauth2RevokeUrl: string;
    tokenInfoUrl: string;
    oauth2FederatedSignonPemCertsUrl: string;
    oauth2FederatedSignonJwkCertsUrl: string;
  };
  /** For googleapis: `google.gmail({ version: "v1", auth, rootUrl: google.rootUrl })`. */
  rootUrl: string;
  /** Use `name` for the next request it applies to (`once: false` keeps it). */
  nextScenario(name: ScenarioName, opts?: { once?: boolean; clientId?: string; user?: string; delayMs?: number }): Promise<void>;
  setScenario(name: ScenarioName, opts?: { clientId?: string; user?: string; delayMs?: number }): Promise<void>;
  clearScenarios(): Promise<void>;
  /** Age every token and code by `seconds`. */
  advanceTime(seconds: number): Promise<void>;
  /** Back to the seeded state. */
  reset(): Promise<void>;
  requests(): Promise<Array<{ method: string; path: string; status: number; scenario?: string }>>;
  addUser(user: { email: string } & Record<string, unknown>): Promise<{ email: string; sub: string }>;
  /**
   * Sends this process's requests for Google's hosts (googleapis.com, accounts.google.com) to the simulator,
   * for libraries that hard-code Google's URLs. Returns a function that undoes it.
   */
  intercept(): () => void;
  /**
   * For Playwright: serve the page's requests for accounts.google.com and *.googleapis.com from the simulator,
   * e.g. the "Sign in with Google" script https://accounts.google.com/gsi/client. Pass a Page or BrowserContext.
   */
  routeGoogle(target: { route(url: RegExp, handler: (route: any) => unknown): Promise<unknown> }): Promise<void>;
  /** Creates a service account; returns its JSON key file (token_uri points at the simulator). */
  addServiceAccount(sa: { client_email: string; project_id?: string; domain_wide_delegation?: boolean }): Promise<Record<string, string>>;
  /** The JSON key file of a seeded service account. */
  serviceAccountKey(email: string): Promise<Record<string, string>>;
  /** Device flow, the user's side: approve (or deny) the device showing `userCode`. */
  approveDevice(userCode: string, opts?: { user?: string; deny?: boolean }): Promise<void>;
  /** Authorization-code flow with PKCE, no browser. Returns the token response, or `{ error }`. */
  signIn(opts?: SignInOptions): Promise<Record<string, any>>;
}

function freePort(host: string) {
  return new Promise<number>((resolve, reject) => {
    const s = createNetServer();
    s.once("error", reject);
    s.listen(0, host, () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

/** Starts the simulator on its own port. */
export async function startGoogleMock(opts: StartOptions = {}): Promise<RunningMock> {
  const host = opts.host ?? "127.0.0.1";
  const port = opts.port || (await freePort(host));
  const config = typeof opts.seed === "string" ? loadConfig(opts.seed) : (opts.seed ?? {});
  const baseUrl = `http://${host}:${port}`;
  const mock = new GoogleMock(config, baseUrl);
  await mock.keys.init();
  const { store } = createServer(mock.plugin(), { port, baseUrl });
  void store;
  mock.seed();
  const server: Server = serve({ fetch: mock.fetch, port, hostname: host });
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  const control = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${baseUrl}/__mock${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`oauthbox ${method} /__mock${path}: ${res.status} ${await res.text()}`);
    return res.json() as Promise<any>;
  };
  const queue = (name: ScenarioName, once: boolean, o: { clientId?: string; user?: string; delayMs?: number } = {}) =>
    control("POST", "/scenario", { name, once, client_id: o.clientId, user: o.user, delay_ms: o.delayMs }).then(() => undefined);

  return {
    url: baseUrl,
    mock,
    stop: () => new Promise((resolve) => server.close(() => resolve())),
    endpoints: {
      oauth2AuthBaseUrl: `${baseUrl}/o/oauth2/v2/auth`,
      oauth2TokenUrl: `${baseUrl}/token`,
      oauth2RevokeUrl: `${baseUrl}/revoke`,
      tokenInfoUrl: `${baseUrl}/tokeninfo`,
      oauth2FederatedSignonPemCertsUrl: `${baseUrl}/oauth2/v1/certs`,
      oauth2FederatedSignonJwkCertsUrl: `${baseUrl}/oauth2/v3/certs`,
    },
    rootUrl: `${baseUrl}/`,
    nextScenario: (name, o = {}) => queue(name, o.once ?? true, o),
    setScenario: (name, o = {}) => queue(name, false, o),
    clearScenarios: () => control("DELETE", "/scenario").then(() => undefined),
    advanceTime: (seconds) => control("POST", "/time", { advance_seconds: seconds }).then(() => undefined),
    reset: () => control("POST", "/reset").then(() => undefined),
    requests: () => control("GET", "/requests").then((r) => r.requests),
    intercept: () => interceptGoogle(baseUrl),
    routeGoogle: async (target) => {
      // route.continue() cannot switch https to http, so fetch from the simulator and fulfill.
      await target.route(/^https:\/\/([a-z0-9-]+\.)*(googleapis\.com|accounts\.google\.com)\//, async (route) => {
        const req = route.request();
        const u = new URL(req.url());
        const res = await fetch(`${baseUrl}${u.pathname}${u.search}`, { method: req.method(), headers: req.headers(), body: req.postDataBuffer() ?? undefined });
        await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) });
      });
    },
    addServiceAccount: (sa) => control("POST", "/service-accounts", sa),
    serviceAccountKey: (email) => control("GET", `/service-accounts/${encodeURIComponent(email)}/key`),
    approveDevice: (userCode, o = {}) =>
      control("POST", "/device", { user_code: userCode, user: o.user ?? "alice", deny: o.deny === true }).then(() => undefined),
    addUser: (user) => control("POST", "/users", user).then((r) => r.users[0]),
    signIn: async (o = {}) => {
      const client = { ...DEFAULT_CLIENT, ...o };
      const verifier = randomBytes(32).toString("base64url");
      const q = new URLSearchParams({
        client_id: client.clientId,
        redirect_uri: client.redirectUri,
        response_type: "code",
        scope: (o.scopes ?? ["openid", "email", "profile"]).join(" "),
        login_hint: o.user ?? "alice",
        scenario: o.scenario ?? "success",
        access_type: o.accessType ?? "offline",
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
        ...(o.nonce ? { nonce: o.nonce } : {}),
        ...o.params,
      });
      const res = await fetch(`${baseUrl}/o/oauth2/v2/auth?${q}`, { redirect: "manual" });
      const location = res.headers.get("location");
      if (!location) return { error: (await res.text()).match(/data-error="([^"]+)"/)?.[1] ?? "unknown", status: res.status };
      const back = new URL(location).searchParams;
      const code = back.get("code");
      if (!code) return Object.fromEntries(back);
      const token = await fetch(`${baseUrl}/token`, {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "authorization_code", code, code_verifier: verifier,
          client_id: client.clientId, client_secret: client.clientSecret, redirect_uri: client.redirectUri,
        }),
      });
      return token.json() as Promise<Record<string, any>>;
    },
  };
}
