import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import type { GoogleSeedConfig, GoogleSeedUser } from "@emulators/google";
import type { ScenarioName } from "./scenarios.js";
import type { MockContact } from "./people.js";

export interface MockUser extends GoogleSeedUser {
  /** Google's 21-digit subject. Derived from the email when left out, so it is stable across restarts. */
  sub?: string;
  /** Scenario used for this user when nothing more specific is set. */
  scenario?: ScenarioName;
}

export interface MockClient {
  client_id: string;
  client_secret: string;
  redirect_uris: string[];
  name?: string;
  scenario?: ScenarioName;
}

export interface MockServiceAccount {
  client_email: string;
  project_id?: string;
  /** Allow domain-wide delegation: a JWT `sub` claim may name any seeded user. */
  domain_wide_delegation?: boolean;
}

export interface MockConfig {
  /**
   * OAuth 2.1 rules on top of Google's: PKCE with S256 is required for the code flow, and the implicit
   * flow is refused. Google itself follows OAuth 2.0 (PKCE optional, implicit allowed).
   */
  oauth21?: boolean;
  /** Service accounts; their JSON key files come from GET /__mock/service-accounts/{email}/key. */
  service_accounts?: MockServiceAccount[];
  /** Device flow: seconds a client must wait between polls (Google: 5). */
  device_poll_interval?: number;
  /** `google` (default): ID tokens say iss=https://accounts.google.com. `self`: iss is the simulator's own URL, for generic OIDC clients. */
  issuer?: "google" | "self";
  /** Skip the consent page: sign in as login_hint, or the first user. */
  auto_approve?: boolean;
  /**
   * Answer like emulate where it differs from Google, for apps written against emulate:
   * /oauth2/v2/userinfo returns the OIDC fields (sub, email_verified) instead of Google's legacy id / verified_email.
   */
  emulate_compat?: boolean;
  /** Print one line per request to stderr. */
  log?: boolean;
  /** Seed the five built-in users (default true). */
  builtin_users?: boolean;
  users?: MockUser[];
  /** When empty, any client_id, secret and redirect_uri is accepted. */
  clients?: MockClient[];
  /** emulate's name for `clients`, so emulate seed files work unchanged. */
  oauth_clients?: MockClient[];
  labels?: GoogleSeedConfig["labels"];
  messages?: GoogleSeedConfig["messages"];
  calendars?: GoogleSeedConfig["calendars"];
  calendar_events?: GoogleSeedConfig["calendar_events"];
  drive_items?: GoogleSeedConfig["drive_items"];
  /** Contacts (People API), per user. */
  contacts?: MockContact[];
}

export const BUILTIN_USERS: MockUser[] = [
  { email: "alice@gmail.com", name: "Alice Example", hd: "" },
  { email: "admin@acme.test", name: "Ada Admin", hd: "acme.test" },
  { email: "bob@acme.test", name: "Bob Member", hd: "acme.test" },
  { email: "unverified@example.com", name: "Una Verified", hd: "", email_verified: false },
  // shortcut: Family Link accounts are modelled as blocked by policy; give this user another scenario if your app is approved for kids.
  { email: "kid@gmail.com", name: "Kim Kid", hd: "", scenario: "admin_policy_enforced" },
];

export function subFor(email: string) {
  const digits = BigInt("0x" + createHash("sha256").update(email.toLowerCase()).digest("hex"))
    .toString()
    .slice(0, 20);
  return "1" + digits.padStart(20, "0");
}

export function loadConfig(path: string): MockConfig {
  const text = readFileSync(path, "utf8");
  const parsed = path.endsWith(".json") ? JSON.parse(text) : parseYaml(text);
  // Accept a top-level `google:` key too, as emulate's own seed files use one.
  return (parsed?.google ?? parsed ?? {}) as MockConfig;
}

export function usersOf(config: MockConfig): MockUser[] {
  const own = config.users ?? [];
  if (config.builtin_users === false) return own;
  const ownEmails = new Set(own.map((u) => u.email.toLowerCase()));
  return [...BUILTIN_USERS.filter((u) => !ownEmails.has(u.email)), ...own];
}

export const clientsOf = (config: MockConfig) => config.clients ?? config.oauth_clients ?? [];
