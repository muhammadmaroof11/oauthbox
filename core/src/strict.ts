// Input checks for Gmail and Calendar, run before emulate's handlers, so bad requests fail the way Google's do.
// Each rule comes from the Gmail and Calendar v3 references or their error guides; the rule names its source.
// Messages Google documents are used word for word; the rest (marked "best effort") follow Google's usual wording.

import type { AppEnv, Context, Next } from "@emulators/core";
import type { GoogleStore } from "@emulators/google";

type C = Context<AppEnv>;
type ErrorFn = (c: C, code: number, message: string, reason: string, status?: string, domain?: string, extra?: Record<string, string>) => Response;

export interface StrictContext {
  on(method: string, pattern: string, handler: (c: C, next: Next) => Promise<Response | void> | Response): void;
  gs(): GoogleStore;
  googleError: ErrorFn;
  /** Scopes of the request's access token (already checked to be valid). */
  scopes(c: C): string[];
  /** Calendar ids of events deleted on a calendar (for 410 "Resource has been deleted"). */
  deletedEvent(email: string, calendarId: string, eventId: string): boolean;
  /** The etag the API shows for an event. */
  eventEtag(updatedAt: string): string;
  email(c: C): string;
}

const g = (s: string) => `https://www.googleapis.com/auth/${s}`;
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const EVENT_ID = /^[a-v0-9]{5,1024}$/;

const validZone = (tz: string) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

async function jsonBody(c: C): Promise<Record<string, any> | undefined> {
  try {
    const text = await c.req.raw.clone().text();
    return text ? (JSON.parse(text) as Record<string, any>) : {};
  } catch {
    return undefined;
  }
}

export function strictRoutes(ctx: StrictContext) {
  const { on, googleError } = ctx;
  const param = (c: C, message: string, location: string, reason = "invalid") =>
    googleError(c, 400, message, reason, undefined, "global", { locationType: "parameter", location });
  const required = (c: C, location: string) => param(c, "Required", location, "required");
  const intIn = (v: string | undefined, min: number, max: number) => v === undefined || (/^\d+$/.test(v) && Number(v) >= min && Number(v) <= max);

  // ---------------- Gmail ----------------
  const labelIds = (email: string) =>
    new Set(ctx.gs().labels.findBy("user_email", email).map((l) => l.gmail_id));

  // messages.list / threads.list: maxResults 1..500 (reference: "maximum allowed value for this field is 500").
  // q cannot be used with the gmail.metadata scope (reference). Message text is Gmail's, best effort.
  const listChecks = (c: C, next: Next) => {
    if (!intIn(c.req.query("maxResults"), 1, 500)) return param(c, "Invalid maxResults", "maxResults"); // best effort
    const scopes = ctx.scopes(c);
    const full = [g("gmail.readonly"), g("gmail.modify"), "https://mail.google.com/"];
    if (c.req.query("q") && scopes.includes(g("gmail.metadata")) && !scopes.some((s) => full.includes(s))) {
      return googleError(c, 403, "Metadata scope does not support 'q' parameter", "forbidden", "PERMISSION_DENIED"); // best effort
    }
    return next();
  };
  on("GET", "/gmail/v1/users/:userId/messages", listChecks);
  on("GET", "/gmail/v1/users/:userId/threads", listChecks);

  // messages.get / threads.get: format is one of the Format enum values.
  const formatCheck = (c: C, next: Next) => {
    const f = c.req.query("format");
    if (f && !["minimal", "full", "raw", "metadata"].includes(f.toLowerCase())) return param(c, `Invalid value '${f}' for format`, "format"); // best effort
    return next();
  };
  on("GET", "/gmail/v1/users/:userId/messages/:id", formatCheck);
  on("GET", "/gmail/v1/users/:userId/threads/:id", formatCheck);

  // modify: up to 100 label ids each way (reference); every id must name a label the user has.
  const labelCheck = async (c: C, next: Next, max = 100) => {
    const b = await jsonBody(c);
    if (b === undefined) return googleError(c, 400, "Invalid JSON payload received.", "parseError");
    const known = labelIds(ctx.email(c));
    for (const key of ["addLabelIds", "removeLabelIds"]) {
      const ids: unknown[] = Array.isArray(b[key]) ? b[key] : [];
      if (ids.length > max) return param(c, `Too many label ids in ${key} (max ${max})`, key); // best effort
      const bad = ids.find((id) => typeof id !== "string" || !known.has(id));
      if (bad !== undefined) return googleError(c, 400, `Invalid label: ${bad}`, "invalidArgument", "INVALID_ARGUMENT"); // best effort
    }
    return next();
  };
  on("POST", "/gmail/v1/users/:userId/messages/:id/modify", (c, next) => labelCheck(c, next));
  on("POST", "/gmail/v1/users/:userId/threads/:id/modify", (c, next) => labelCheck(c, next));

  // batchModify / batchDelete: ids required, at most 1000 (reference).
  const batchIds = (extra?: (c: C, next: Next) => Promise<Response | void>) => async (c: C, next: Next) => {
    const b = await jsonBody(c);
    if (b === undefined) return googleError(c, 400, "Invalid JSON payload received.", "parseError");
    if (!Array.isArray(b.ids) || !b.ids.length) return required(c, "ids");
    if (b.ids.length > 1000) return param(c, "Too many ids in request (max 1000)", "ids"); // best effort
    return extra ? extra(c, next) : next();
  };
  on("POST", "/gmail/v1/users/:userId/messages/batchModify", batchIds((c, next) => labelCheck(c, next)));
  on("POST", "/gmail/v1/users/:userId/messages/batchDelete", batchIds());

  // history.list: startHistoryId required; an invalid or out-of-date one "typically returns an HTTP 404" (reference).
  on("GET", "/gmail/v1/users/:userId/history", (c, next) => {
    const start = c.req.query("startHistoryId");
    if (!start) return required(c, "startHistoryId");
    if (!intIn(c.req.query("maxResults"), 1, 500)) return param(c, "Invalid maxResults", "maxResults");
    for (const t of c.req.queries("historyTypes") ?? []) {
      if (!["messageAdded", "messageDeleted", "labelAdded", "labelRemoved"].includes(t)) return param(c, `Invalid value '${t}' for historyTypes`, "historyTypes");
    }
    const email = ctx.email(c);
    const ids = [
      ...ctx.gs().messages.findBy("user_email", email).map((m) => m.history_id),
      ...ctx.gs().history.findBy("user_email", email).map((h) => h.gmail_id),
    ].filter(Boolean).map((x) => BigInt(x));
    const oldest = ids.reduce((m, x) => (x < m ? x : m), ids[0] ?? 0n);
    const newest = ids.reduce((m, x) => (x > m ? x : m), 0n);
    if (!/^\d+$/.test(start) || BigInt(start) > newest || (ids.length > 0 && BigInt(start) < oldest - 1n)) {
      return googleError(c, 404, "Requested entity was not found.", "notFound", "NOT_FOUND");
    }
    return next();
  });

  // labels.create / update / patch: name required on create, unique, enum values; system labels are read-only.
  const SYSTEM = new Set(["INBOX", "SPAM", "TRASH", "UNREAD", "STARRED", "IMPORTANT", "SENT", "DRAFT", "CHAT",
    "CATEGORY_PERSONAL", "CATEGORY_SOCIAL", "CATEGORY_PROMOTIONS", "CATEGORY_UPDATES", "CATEGORY_FORUMS"]);
  const labelBody = (creating: boolean) => async (c: C, next: Next) => {
    const b = await jsonBody(c);
    if (b === undefined) return googleError(c, 400, "Invalid JSON payload received.", "parseError");
    const id = c.req.param("id");
    if (id && SYSTEM.has(id)) return googleError(c, 400, "Invalid update request", "invalidArgument", "INVALID_ARGUMENT"); // best effort
    if (creating && !String(b.name ?? "").trim()) return googleError(c, 400, "Invalid label name", "invalidArgument", "INVALID_ARGUMENT"); // best effort
    if (b.labelListVisibility && !["labelShow", "labelShowIfUnread", "labelHide"].includes(b.labelListVisibility)) {
      return param(c, `Invalid value '${b.labelListVisibility}' for labelListVisibility`, "labelListVisibility");
    }
    if (b.messageListVisibility && !["show", "hide"].includes(b.messageListVisibility)) {
      return param(c, `Invalid value '${b.messageListVisibility}' for messageListVisibility`, "messageListVisibility");
    }
    if (b.name) {
      const name = String(b.name).trim().toLowerCase();
      const clash = SYSTEM.has(String(b.name).trim().toUpperCase()) ||
        ctx.gs().labels.findBy("user_email", ctx.email(c)).some((l) => l.name.toLowerCase() === name && l.gmail_id !== id);
      if (clash) return googleError(c, 409, "Label name exists or conflicts", "alreadyExists", "ALREADY_EXISTS"); // best effort
    }
    return next();
  };
  on("POST", "/gmail/v1/users/:userId/labels", labelBody(true));
  on("PUT", "/gmail/v1/users/:userId/labels/:id", labelBody(false));
  on("PATCH", "/gmail/v1/users/:userId/labels/:id", labelBody(false));
  on("DELETE", "/gmail/v1/users/:userId/labels/:id", (c, next) =>
    SYSTEM.has(c.req.param("id")) ? googleError(c, 400, "Invalid delete request", "invalidArgument", "INVALID_ARGUMENT") : next()); // best effort

  // messages.send / drafts.send: a message needs at least one recipient.
  const recipients = async (c: C, next: Next) => {
    const type = c.req.header("content-type") ?? "";
    let raw: string | undefined;
    let to = "";
    if (type.includes("json")) {
      const b = await jsonBody(c);
      if (b === undefined) return googleError(c, 400, "Invalid JSON payload received.", "parseError");
      const msg = b.message ?? b;
      raw = typeof msg.raw === "string" ? Buffer.from(msg.raw, "base64url").toString("utf8") : undefined;
      to = [msg.to, msg.cc, msg.bcc].filter(Boolean).join(",");
      if (!raw && !to && c.req.path.endsWith("/drafts/send") && (b.id || msg.id)) return next(); // sending a saved draft by id
    } else {
      raw = await c.req.raw.clone().text();
    }
    if (raw !== undefined) {
      const head = raw.split(/\r?\n\r?\n/)[0] ?? "";
      to = (head.match(/^(to|cc|bcc):.*$/gim) ?? []).join(",");
    }
    if (!/@/.test(to)) return googleError(c, 400, "Recipient address required", "invalidArgument", "INVALID_ARGUMENT"); // best effort
    return next();
  };
  on("POST", "/gmail/v1/users/:userId/messages/send", recipients);
  on("POST", "/upload/gmail/v1/users/:userId/messages/send", recipients);

  // ---------------- Calendar ----------------
  const events = "/calendar/v3/calendars/:calendarId/events";

  // events.list (reference): maxResults <= 2500; orderBy startTime|updated, startTime only with singleEvents;
  // timeMin/timeMax RFC 3339 with an offset, timeMax after timeMin; syncToken excludes some parameters.
  on("GET", events, (c, next) => {
    const q = (k: string) => c.req.query(k);
    if (!intIn(q("maxResults"), 1, 2500)) return param(c, "Invalid value for maxResults", "maxResults"); // best effort
    const orderBy = q("orderBy");
    if (orderBy && !["startTime", "updated"].includes(orderBy)) return param(c, `Invalid value '${orderBy}' for orderBy`, "orderBy");
    if (orderBy === "startTime" && q("singleEvents") !== "true") {
      return param(c, "The requested ordering is not available for the particular query.", "orderBy", "badRequest"); // best effort
    }
    for (const k of ["timeMin", "timeMax", "updatedMin"]) {
      const v = q(k);
      if (v !== undefined && !RFC3339.test(v)) return param(c, `Bad Request`, k, "badRequest"); // best effort
    }
    if (q("timeMin") && q("timeMax") && Date.parse(q("timeMax")!) <= Date.parse(q("timeMin")!)) {
      return param(c, "The specified time range is empty.", "timeMax", "timeRangeEmpty"); // errors guide, word for word
    }
    if (q("updatedMin") && Date.now() - Date.parse(q("updatedMin")!) > 28 * 86_400_000) {
      // shortcut: Google does not say how old is too old; 28 days, from what clients report.
      return googleError(c, 410, "The requested minimum modification time lies too far in the past.", "updatedMinTooLongAgo"); // errors guide
    }
    if (q("syncToken")) {
      const clash = ["iCalUID", "orderBy", "privateExtendedProperty", "q", "sharedExtendedProperty", "timeMin", "timeMax", "updatedMin"].find((k) => q(k) !== undefined);
      if (clash) return param(c, `The parameter ${clash} cannot be combined with syncToken.`, clash, "invalid"); // rule from the reference; text best effort
      if (q("showDeleted") === "false") return param(c, "showDeleted cannot be false with syncToken.", "showDeleted");
    }
    if (q("timeZone") && !validZone(q("timeZone")!)) return param(c, "Invalid time zone definition.", "timeZone"); // best effort
    return next();
  });

  /** An event body (insert, update, patch). `full`: start and end are required. */
  const eventBody = (b: Record<string, any>, full: boolean, c: C): Response | undefined => {
    for (const side of ["start", "end"] as const) {
      const t = b[side];
      if (t === undefined) {
        if (full) return googleError(c, 400, side === "start" ? "Missing start time." : "Missing end time.", "required"); // best effort
        continue;
      }
      if (!t || (t.date === undefined && t.dateTime === undefined)) return googleError(c, 400, side === "start" ? "Missing start time." : "Missing end time.", "required");
      if (t.date !== undefined && !DATE.test(t.date)) return googleError(c, 400, "Bad Request", "badRequest"); // best effort
      if (t.dateTime !== undefined) {
        const offset = /(Z|[+-]\d{2}:\d{2})$/i.test(t.dateTime);
        // Reference: "A time zone offset is required unless a time zone is explicitly specified in timeZone."
        if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(t.dateTime) || (!offset && !t.timeZone)) {
          return googleError(c, 400, `Missing time zone definition for ${side} time.`, "badRequest"); // best effort
        }
      }
      if (t.timeZone !== undefined && !validZone(t.timeZone)) return googleError(c, 400, `Invalid time zone definition for ${side} time.`, "invalid"); // best effort
    }
    if (b.start && b.end) {
      const s = b.start.dateTime ?? b.start.date, e = b.end.dateTime ?? b.end.date;
      if ((b.start.date === undefined) !== (b.end.date === undefined)) return googleError(c, 400, "Bad Request", "badRequest"); // all-day and timed mixed; best effort
      if (s && e && Date.parse(e) < Date.parse(s)) return googleError(c, 400, "The specified time range is empty.", "timeRangeEmpty"); // errors guide
    }
    const enums: [string, string[]][] = [
      ["status", ["confirmed", "tentative", "cancelled"]],
      ["visibility", ["default", "public", "private", "confidential"]],
      ["transparency", ["opaque", "transparent"]],
      ["eventType", ["birthday", "default", "focusTime", "outOfOffice", "workingLocation"]], // fromGmail cannot be created (reference)
    ];
    for (const [k, values] of enums) {
      if (b[k] !== undefined && !values.includes(b[k])) return param(c, `Invalid value '${b[k]}' for ${k}`, k);
    }
    if (b.id !== undefined && !EVENT_ID.test(String(b.id))) return googleError(c, 400, "Invalid resource id value.", "invalid"); // best effort
    if (Array.isArray(b.attendees) && b.attendees.some((a: any) => !a?.email)) return googleError(c, 400, "Missing attendee email.", "required"); // best effort
    const overrides = b.reminders?.overrides;
    if (Array.isArray(overrides)) {
      if (overrides.length > 5) return googleError(c, 400, "Too many reminders.", "invalid"); // reference: at most 5
      if (overrides.some((o: any) => !(Number.isInteger(o?.minutes) && o.minutes >= 0 && o.minutes <= 40320) || !["email", "popup"].includes(o?.method))) {
        return googleError(c, 400, "Invalid reminder.", "invalid"); // reference: minutes 0 to 40320
      }
    }
    if (Array.isArray(b.recurrence) && b.recurrence.some((r: string) => /^(DTSTART|DTEND)/i.test(r))) {
      return googleError(c, 400, "Invalid recurrence rule.", "invalid"); // reference: DTSTART and DTEND are not allowed
    }
    if (Array.isArray(b.recurrence) && b.recurrence.length && !(b.start?.timeZone)) {
      return googleError(c, 400, "Missing time zone definition for start time.", "badRequest"); // reference: recurring events need timeZone
    }
    return undefined;
  };
  const queryParams = (c: C) => {
    const su = c.req.query("sendUpdates");
    if (su && !["all", "externalOnly", "none"].includes(su)) return param(c, `Invalid value '${su}' for sendUpdates`, "sendUpdates");
    if (!intIn(c.req.query("conferenceDataVersion"), 0, 1)) return param(c, "Invalid conferenceDataVersion", "conferenceDataVersion"); // reference: 0 to 1
    return undefined;
  };
  const findEvent = (c: C) => {
    const email = ctx.email(c);
    const cals = ctx.gs().calendars.findBy("user_email", email);
    const id = c.req.param("calendarId");
    const cal = id === "primary" ? cals.find((x) => x.primary) ?? cals[0] : cals.find((x) => x.google_id === id);
    const ev = cal && ctx.gs().calendarEvents.findBy("user_email", email).find((e) => e.calendar_google_id === cal.google_id && e.google_id === c.req.param("eventId"));
    return { email, cal, ev };
  };

  on("POST", events, async (c, next) => {
    const b = await jsonBody(c);
    if (b === undefined) return googleError(c, 400, "Parse Error", "parseError");
    const bad = queryParams(c) ?? eventBody(b, true, c);
    if (bad) return bad;
    if (b.id) {
      const email = ctx.email(c);
      const taken = ctx.gs().calendarEvents.findBy("user_email", email).some((e) => e.google_id === b.id);
      if (taken) return googleError(c, 409, "The requested identifier already exists.", "duplicate"); // errors guide
    }
    return next();
  });

  const writeChecks = (full: boolean) => async (c: C, next: Next) => {
    const bad = queryParams(c);
    if (bad) return bad;
    const { email, cal, ev } = findEvent(c);
    if (!ev) {
      if (cal && ctx.deletedEvent(email, cal.google_id, c.req.param("eventId"))) {
        return googleError(c, 410, "Resource has been deleted", "deleted"); // errors guide
      }
      return next(); // the handler answers 404
    }
    // If-Match with a stale etag: 412 (errors guide).
    const match = c.req.header("if-match");
    if (match && match !== "*" && match !== ctx.eventEtag(ev.updated_at)) return googleError(c, 412, "Precondition Failed", "conditionNotMet");
    if (c.req.method !== "DELETE") {
      const b = await jsonBody(c);
      if (b === undefined) return googleError(c, 400, "Parse Error", "parseError");
      const problem = eventBody(b, full, c);
      if (problem) return problem;
      if (!full && (b.start || b.end)) {
        // Patching one side: the result must still be a non-empty range.
        const s = b.start?.dateTime ?? b.start?.date ?? ev.start_date_time ?? ev.start_date;
        const e = b.end?.dateTime ?? b.end?.date ?? ev.end_date_time ?? ev.end_date;
        if (s && e && Date.parse(e) < Date.parse(s)) return googleError(c, 400, "The specified time range is empty.", "timeRangeEmpty");
      }
    }
    return next();
  };
  on("PATCH", `${events}/:eventId`, writeChecks(false));
  on("PUT", `${events}/:eventId`, writeChecks(true));
  on("DELETE", `${events}/:eventId`, writeChecks(false));

  // freebusy.query (reference): timeMin and timeMax required; calendarExpansionMax <= 50, groupExpansionMax <= 100.
  on("POST", "/calendar/v3/freeBusy", async (c, next) => {
    const b = await jsonBody(c);
    if (b === undefined) return googleError(c, 400, "Parse Error", "parseError");
    for (const k of ["timeMin", "timeMax"]) {
      if (!b[k]) return googleError(c, 400, "Missing timeMin parameter.".replace("timeMin", k), "required"); // best effort
      if (!RFC3339.test(b[k])) return googleError(c, 400, "Bad Request", "badRequest");
    }
    if (Date.parse(b.timeMax) <= Date.parse(b.timeMin)) return googleError(c, 400, "The specified time range is empty.", "timeRangeEmpty");
    if (b.calendarExpansionMax !== undefined && !(Number.isInteger(b.calendarExpansionMax) && b.calendarExpansionMax >= 1 && b.calendarExpansionMax <= 50)) {
      return googleError(c, 400, "Invalid calendarExpansionMax", "invalid");
    }
    if (b.groupExpansionMax !== undefined && !(Number.isInteger(b.groupExpansionMax) && b.groupExpansionMax >= 1 && b.groupExpansionMax <= 100)) {
      return googleError(c, 400, "Invalid groupExpansionMax", "invalid");
    }
    return next();
  });
}
