// Stable scenario names. The Python package mirrors this list (a test checks they match).

export const SCENARIOS = [
  // Sign-in
  "success",
  "success_workspace_user",
  "unverified_email",
  "consent_denied",
  "partial_scopes",
  "admin_policy_enforced",
  "org_internal",
  "redirect_uri_mismatch",
  "invalid_client",
  "deleted_client",
  "code_reused",
  "code_expired",
  "pkce_mismatch",
  "no_refresh_token",
  "access_token_expired",
  "refresh_token_revoked",
  "id_token_bad_signature",
  "id_token_expired",
  "id_token_wrong_aud",
  "id_token_nonce_mismatch",
  "key_rotation",
  "rate_limited",
  "server_error",
  "slow",
  // Account linking
  "link_matching_email",
  "link_different_email",
  "google_email_changed",
  "incremental_consent",
  "scope_unticked",
  "revoked_in_google_settings",
  "refresh_token_limit",
  // Gmail
  "gmail_insufficient_scope",
  "gmail_rate_limited",
  "gmail_message_not_found",
  // Calendar
  "calendar_sync_token_expired",
  "calendar_event_conflict",
  "calendar_rate_limited",
  // Drive
  "drive_rate_limited",
  "drive_storage_quota_exceeded",
  "drive_file_not_found",
  // Contacts (People API)
  "contacts_sync_token_expired",
  "contacts_rate_limited",
] as const;

export type ScenarioName = (typeof SCENARIOS)[number];

export const Scenario = Object.fromEntries(SCENARIOS.map((s) => [s.toUpperCase(), s])) as {
  readonly [K in ScenarioName as Uppercase<K>]: K;
};

/** Where a request is in the flow. `api` covers userinfo, Gmail and Calendar. */
export type Phase = "authorize" | "token" | "refresh" | "api";

export interface RequestInfo {
  phase: Phase;
  method: string;
  path: string;
  query: URLSearchParams;
}

const isGmail = (r: RequestInfo) => r.phase === "api" && /^\/(upload\/)?gmail\//.test(r.path);
const isDrive = (r: RequestInfo) => r.phase === "api" && /^\/(upload\/)?drive\//.test(r.path);
const isPeople = (r: RequestInfo) => r.phase === "api" && /^\/v1\/(people|otherContacts)/.test(r.path);
const isCalendar = (r: RequestInfo) => r.phase === "api" && r.path.startsWith("/calendar/");
const isEventsCollection = (r: RequestInfo) => /^\/calendar\/v3\/calendars\/[^/]+\/events$/.test(r.path);
const tokenish = (r: RequestInfo) => r.phase === "token" || r.phase === "refresh";
const at = (...phases: Phase[]) => (r: RequestInfo) => phases.includes(r.phase);

/** Which requests each scenario acts on. A queued scenario waits (and is not used up) until a request it applies to arrives. */
export const APPLIES: Record<ScenarioName, (r: RequestInfo) => boolean> = {
  success: () => true,
  link_matching_email: () => true,
  success_workspace_user: at("authorize"),
  unverified_email: at("authorize"),
  consent_denied: at("authorize"),
  partial_scopes: at("authorize"),
  scope_unticked: at("authorize"),
  incremental_consent: at("authorize"),
  link_different_email: at("authorize"),
  google_email_changed: at("authorize"),
  admin_policy_enforced: at("authorize"),
  org_internal: at("authorize"),
  redirect_uri_mismatch: at("authorize"),
  invalid_client: at("authorize", "token", "refresh"),
  deleted_client: at("authorize", "token", "refresh"),
  code_reused: at("token"),
  code_expired: at("token"),
  pkce_mismatch: at("token"),
  no_refresh_token: at("token"),
  refresh_token_limit: at("token"),
  id_token_bad_signature: tokenish,
  id_token_expired: tokenish,
  id_token_wrong_aud: tokenish,
  id_token_nonce_mismatch: tokenish,
  key_rotation: tokenish,
  refresh_token_revoked: at("refresh"),
  revoked_in_google_settings: at("refresh", "api"),
  access_token_expired: at("api"),
  rate_limited: (r) => r.phase !== "authorize",
  server_error: (r) => r.phase !== "authorize",
  slow: () => true,
  gmail_insufficient_scope: isGmail,
  gmail_rate_limited: isGmail,
  gmail_message_not_found: (r) =>
    isGmail(r) && r.method === "GET" && /\/messages\/[^/]+$/.test(r.path),
  calendar_sync_token_expired: (r) =>
    isCalendar(r) && r.method === "GET" && isEventsCollection(r) && r.query.has("syncToken"),
  calendar_event_conflict: (r) => isCalendar(r) && r.method === "POST" && isEventsCollection(r),
  calendar_rate_limited: isCalendar,
  drive_rate_limited: isDrive,
  drive_storage_quota_exceeded: (r) =>
    isDrive(r) && (r.method === "POST" || r.method === "PATCH") && (r.path.startsWith("/upload/") || /\/files$|\/copy$/.test(r.path)),
  contacts_sync_token_expired: (r) => isPeople(r) && r.query.has("syncToken"),
  contacts_rate_limited: isPeople,
  drive_file_not_found: (r) => isDrive(r) && /\/files\/[^/]+$/.test(r.path) && !r.path.endsWith("/trash"),
};

export function isScenario(name: unknown): name is ScenarioName {
  return typeof name === "string" && (SCENARIOS as readonly string[]).includes(name);
}
