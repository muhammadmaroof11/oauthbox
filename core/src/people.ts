// Google People API v1 (Contacts): people/me, connections (with sync tokens), create, get, batchGet,
// update (etag checked), delete, search, and otherContacts (addresses seen in the user's Gmail).
// Shapes follow the People API v1 reference. emulate has no People API, so the contacts live here.

import { createHash, randomBytes } from "node:crypto";
import type { AppEnv, Context, Next } from "@emulators/core";
import type { GoogleStore } from "@emulators/google";

type C = Context<AppEnv>;
type Authed = { email: string; scopes: string[] } | Response;

export interface PeopleContext {
  on(method: string, pattern: string, handler: (c: C, next: Next) => Promise<Response | void> | Response): void;
  authed(c: C, anyOf: string[]): Authed;
  gs(): GoogleStore;
}

/** A contact as the seed file gives it. */
export interface MockContact {
  user_email: string;
  given_name?: string;
  family_name?: string;
  emails?: string[];
  phones?: string[];
  organization?: string;
}

const g = (s: string) => `https://www.googleapis.com/auth/${s}`;
const READ = [g("contacts"), g("contacts.readonly")];
const WRITE = [g("contacts")];
const PROFILE = ["openid", "profile", "email", g("userinfo.profile"), g("userinfo.email"), ...READ];
const OTHER = [g("contacts.other.readonly"), g("contacts")];
// Fields the API accepts in personFields / readMask / updatePersonFields.
const FIELDS = new Set(["addresses", "ageRanges", "biographies", "birthdays", "calendarUrls", "clientData", "coverPhotos", "emailAddresses", "events",
  "externalIds", "genders", "imClients", "interests", "locales", "locations", "memberships", "metadata", "miscKeywords", "names", "nicknames",
  "occupations", "organizations", "phoneNumbers", "photos", "relations", "sipAddresses", "skills", "urls", "userDefined"]);

interface Contact { id: string; email: string; etag: string; updated: string; data: Record<string, any[]> }

function rpcError(c: C, code: number, status: string, message: string, reason?: string) {
  return c.json({
    error: {
      code, message, status,
      ...(reason ? { details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason, domain: "people.googleapis.com" }] } : {}),
    },
  }, code as 400);
}

export function peopleRoutes(ctx: PeopleContext) {
  // Paths like /v1/people:createContact contain ":", which route patterns read as a parameter; match exactly instead.
  const on = (method: string, path: string, h: (c: C, next: Next) => Promise<Response | void> | Response) =>
    ctx.on(method, "/v1/*", (c, next) => (decodeURIComponent(new URL(c.req.url).pathname) === path ? h(c, next) : next()));
  const contacts = new Map<string, Contact>(); // resourceName -> contact
  const log: { seq: number; email: string; resourceName: string; deleted: boolean }[] = [];
  let seq = 1;
  let minSeq = 1;
  const touched = (c: Contact, deleted = false) => log.push({ seq: seq++, email: c.email, resourceName: `people/${c.id}`, deleted });
  const etagOf = (c: Contact) => "%" + createHash("sha1").update(JSON.stringify(c.data) + c.updated).digest("base64url").slice(0, 20);

  /** Missing or bad masks: 400 INVALID_ARGUMENT, as the reference says for personFields and readMask. */
  const mask = (c: C, name: string, value: string | undefined) => {
    if (!value) return rpcError(c, 400, "INVALID_ARGUMENT", `${name} mask is required. Please specify one or more valid paths. Valid paths are documented at https://developers.google.com/people/api/rest/v1/people/get.`);
    const fields = value.split(",").map((x) => x.trim().replace(/^person\./, "")).filter(Boolean);
    const bad = fields.find((f) => !FIELDS.has(f));
    if (bad) return rpcError(c, 400, "INVALID_ARGUMENT", `Invalid ${name} mask path: "${bad}". Valid paths are documented at https://developers.google.com/people/api/rest/v1/people/get.`);
    return new Set(fields);
  };

  /** Each list item gets metadata, with exactly one primary item per field. */
  const withMeta = (items: any[], source: { type: string; id: string }) =>
    items.map((it, i) => ({ ...it, metadata: { ...(i === 0 ? { primary: true } : {}), source } }));

  const render = (c: Contact, fields: Set<string>) => {
    const source = { type: "CONTACT", id: c.id };
    const out: Record<string, unknown> = { resourceName: `people/${c.id}`, etag: c.etag };
    for (const [k, v] of Object.entries(c.data)) if (fields.has(k) && v.length) out[k] = withMeta(v, source);
    if (fields.has("metadata")) out.metadata = { sources: [{ type: "CONTACT", id: c.id, etag: c.etag, updateTime: c.updated }], objectType: "PERSON" };
    return out;
  };

  /** Person fields from a request body: names get displayName, emails get a type, as Google fills them in. */
  const normalize = (body: Record<string, any>, only?: Set<string>) => {
    const data: Record<string, any[]> = {};
    for (const [k, v] of Object.entries(body)) {
      if (!FIELDS.has(k) || k === "metadata" || !Array.isArray(v) || (only && !only.has(k))) continue;
      data[k] = v.map(({ metadata: _m, ...item }) => {
        if (k === "names") {
          const displayName = [item.givenName, item.middleName, item.familyName].filter(Boolean).join(" ") || item.unstructuredName || "";
          return { ...item, displayName, displayNameLastFirst: [item.familyName, item.givenName].filter(Boolean).join(", ") || displayName, unstructuredName: item.unstructuredName ?? displayName };
        }
        return item;
      });
    }
    return data;
  };

  const save = (email: string, data: Record<string, any[]>, id = "c" + BigInt("0x" + randomBytes(8).toString("hex")).toString()) => {
    const c: Contact = { id, email, etag: "", updated: new Date().toISOString(), data };
    c.etag = etagOf(c);
    contacts.set(`people/${id}`, c);
    touched(c);
    return c;
  };
  const mine = (email: string) => [...contacts.values()].filter((c) => c.email === email);
  const syncToken = () => Buffer.from(`p:${seq}`).toString("base64url");
  const sinceToken = (t: string) => {
    const n = Number(Buffer.from(t, "base64url").toString().replace(/^p:/, ""));
    return Number.isInteger(n) && n >= minSeq && n <= seq ? n : undefined;
  };
  const expired = (c: C) => rpcError(c, 400, "FAILED_PRECONDITION", "Sync token is expired. Clear local cache and retry call without the sync token.", "EXPIRED_SYNC_TOKEN");

  // people/me: the signed-in user's profile.
  on("GET", "/v1/people/me", (c) => {
    const a = ctx.authed(c, PROFILE);
    if (a instanceof Response) return a;
    const fields = mask(c, "personFields", c.req.query("personFields"));
    if (fields instanceof Response) return fields;
    const u = ctx.gs().users.findOneBy("email", a.email)!;
    const source = { type: "PROFILE", id: u.uid };
    const out: Record<string, unknown> = { resourceName: `people/${u.uid}`, etag: "%" + createHash("sha1").update(u.email).digest("base64url").slice(0, 20) };
    if (fields.has("names")) out.names = withMeta([{ displayName: u.name, familyName: u.family_name, givenName: u.given_name, displayNameLastFirst: [u.family_name, u.given_name].filter(Boolean).join(", "), unstructuredName: u.name }], source);
    if (fields.has("emailAddresses")) out.emailAddresses = withMeta([{ value: u.email }], { type: "ACCOUNT", id: u.uid });
    if (fields.has("photos") && u.picture) out.photos = withMeta([{ url: u.picture, default: true }], source);
    if (fields.has("metadata")) out.metadata = { sources: [{ type: "PROFILE", id: u.uid }], objectType: "PERSON" };
    return c.json(out);
  });

  on("GET", "/v1/people/me/connections", (c) => {
    const a = ctx.authed(c, READ);
    if (a instanceof Response) return a;
    const fields = mask(c, "personFields", c.req.query("personFields"));
    if (fields instanceof Response) return fields;
    const st = c.req.query("syncToken");
    if (st) {
      const since = sinceToken(st);
      if (since === undefined) return expired(c);
      const names = [...new Set(log.filter((x) => x.seq >= since && x.email === a.email).map((x) => x.resourceName))];
      const connections = names.map((rn) => {
        const ct = contacts.get(rn);
        return ct ? render(ct, fields) : { resourceName: rn, etag: "%deleted", metadata: { deleted: true } };
      });
      return c.json({ connections, nextSyncToken: syncToken(), totalItems: connections.length });
    }
    const order = c.req.query("sortOrder") ?? "LAST_MODIFIED_ASCENDING";
    const nameOf = (ct: Contact, key: "givenName" | "familyName") => String(ct.data.names?.[0]?.[key] ?? "");
    const all = mine(a.email).sort((x, y) =>
      order === "FIRST_NAME_ASCENDING" ? nameOf(x, "givenName").localeCompare(nameOf(y, "givenName"))
      : order === "LAST_NAME_ASCENDING" ? nameOf(x, "familyName").localeCompare(nameOf(y, "familyName"))
      : order === "LAST_MODIFIED_DESCENDING" ? y.updated.localeCompare(x.updated)
      : x.updated.localeCompare(y.updated));
    const size = Math.min(Math.max(Number(c.req.query("pageSize") ?? 100) || 100, 1), 1000);
    const offset = Number(c.req.query("pageToken") ?? 0) || 0;
    const page = all.slice(offset, offset + size);
    const last = offset + size >= all.length;
    return c.json({
      connections: page.map((ct) => render(ct, fields)),
      ...(last ? {} : { nextPageToken: String(offset + size) }),
      ...(last && c.req.query("requestSyncToken") === "true" ? { nextSyncToken: syncToken() } : {}),
      totalPeople: all.length,
      totalItems: all.length,
    });
  });

  on("POST", "/v1/people:createContact", async (c) => {
    const a = ctx.authed(c, WRITE);
    if (a instanceof Response) return a;
    const body = (await c.req.raw.clone().json().catch(() => ({}))) as Record<string, any>;
    for (const single of ["names", "biographies", "birthdays", "genders"]) {
      if (Array.isArray(body[single]) && body[single].length > 1) return rpcError(c, 400, "INVALID_ARGUMENT", `Only one ${single} field is allowed.`);
    }
    const ct = save(a.email, normalize(body));
    const fields = c.req.query("personFields") ? mask(c, "personFields", c.req.query("personFields")) : new Set(FIELDS);
    if (fields instanceof Response) return fields;
    return c.json(render(ct, fields));
  });

  on("GET", "/v1/people:batchGet", (c) => {
    const a = ctx.authed(c, READ);
    if (a instanceof Response) return a;
    const fields = mask(c, "personFields", c.req.query("personFields"));
    if (fields instanceof Response) return fields;
    const names = c.req.queries("resourceNames") ?? [];
    if (!names.length || names.length > 200) return rpcError(c, 400, "INVALID_ARGUMENT", "resourceNames must have between 1 and 200 entries.");
    return c.json({
      responses: names.map((rn) => {
        const ct = contacts.get(rn);
        return ct && ct.email === a.email
          ? { httpStatusCode: 200, person: render(ct, fields), requestedResourceName: rn, status: {} }
          : { httpStatusCode: 404, requestedResourceName: rn, status: { code: 5, message: "Requested entity was not found." } };
      }),
    });
  });

  on("GET", "/v1/people:searchContacts", (c) => {
    const a = ctx.authed(c, READ);
    if (a instanceof Response) return a;
    const fields = mask(c, "readMask", c.req.query("readMask"));
    if (fields instanceof Response) return fields;
    const q = (c.req.query("query") ?? "").toLowerCase();
    if (!q) return c.json({}); // the warmup request Google asks clients to send first
    const size = Math.min(Math.max(Number(c.req.query("pageSize") ?? 10) || 10, 1), 30);
    // Prefix match on names, emails, phones and organizations, as the reference describes.
    const words = (ct: Contact) => [
      ...(ct.data.names ?? []).flatMap((n) => [n.givenName, n.familyName, n.displayName]),
      ...(ct.data.emailAddresses ?? []).map((e) => e.value),
      ...(ct.data.phoneNumbers ?? []).map((p) => String(p.value ?? "").replace(/\D/g, "")),
      ...(ct.data.organizations ?? []).map((o) => o.name),
    ].filter(Boolean).flatMap((w: string) => String(w).toLowerCase().split(/\s+/));
    const hits = mine(a.email).filter((ct) => words(ct).some((w) => w.startsWith(q)));
    return c.json(hits.length ? { results: hits.slice(0, size).map((ct) => ({ person: render(ct, fields) })) } : {});
  });

  on("GET", "/v1/otherContacts", (c) => {
    const a = ctx.authed(c, OTHER);
    if (a instanceof Response) return a;
    const fields = mask(c, "readMask", c.req.query("readMask"));
    if (fields instanceof Response) return fields;
    const known = new Set(mine(a.email).flatMap((ct) => (ct.data.emailAddresses ?? []).map((e) => String(e.value).toLowerCase())));
    const seen = new Map<string, string>();
    for (const m of ctx.gs().messages.findBy("user_email", a.email)) {
      for (const header of [m.from, m.to, m.cc]) {
        for (const part of String(header ?? "").split(",")) {
          const addr = part.match(/<([^>]+)>/)?.[1] ?? part.trim();
          const name = part.match(/^\s*"?([^"<]+?)"?\s*</)?.[1];
          if (addr.includes("@") && addr.toLowerCase() !== a.email && !known.has(addr.toLowerCase()) && !seen.has(addr)) seen.set(addr, name ?? "");
        }
      }
    }
    const otherContacts = [...seen].map(([addr, name]) => {
      const id = "c" + BigInt("0x" + createHash("sha1").update(a.email + addr).digest("hex").slice(0, 15)).toString();
      const source = { type: "OTHER_CONTACT", id };
      return {
        resourceName: `otherContacts/${id}`, etag: "%" + id.slice(-12),
        ...(fields.has("emailAddresses") ? { emailAddresses: withMeta([{ value: addr }], source) } : {}),
        ...(fields.has("names") && name ? { names: withMeta([{ displayName: name, unstructuredName: name }], source) } : {}),
      };
    });
    return c.json({ otherContacts, totalSize: otherContacts.length });
  });

  // people/{id}, people/{id}:updateContact, people/{id}:deleteContact
  const one = async (c: C, next: Next) => {
    const [rn, action] = decodeURIComponent(new URL(c.req.url).pathname.replace(/^\/v1\//, "")).split(":");
    if (!rn!.startsWith("people/c")) return next();
    const method = c.req.method;
    const a = ctx.authed(c, method === "GET" ? READ : WRITE);
    if (a instanceof Response) return a;
    const ct = contacts.get(rn!);
    if (!ct || ct.email !== a.email) return rpcError(c, 404, "NOT_FOUND", "Requested entity was not found.");
    if (method === "GET" && !action) {
      const fields = mask(c, "personFields", c.req.query("personFields"));
      return fields instanceof Response ? fields : c.json(render(ct, fields));
    }
    if (method === "DELETE" && action === "deleteContact") {
      contacts.delete(rn!);
      touched(ct, true);
      return c.json({});
    }
    if (method === "PATCH" && action === "updateContact") {
      const update = mask(c, "updatePersonFields", c.req.query("updatePersonFields"));
      if (update instanceof Response) return update;
      const body = (await c.req.raw.clone().json().catch(() => ({}))) as Record<string, any>;
      const sent = body.etag ?? body.metadata?.sources?.find((s: any) => s.type === "CONTACT")?.etag;
      if (!sent) return rpcError(c, 400, "INVALID_ARGUMENT", "Request must set person.etag or person.metadata.sources.etag for the source that is being updated.");
      if (sent !== ct.etag) {
        return rpcError(c, 400, "FAILED_PRECONDITION", "Request person.etag is different than the current person.etag. Clear local cache and get the latest person.", "failedPrecondition");
      }
      const replaced = normalize(Object.fromEntries([...update].map((f) => [f, body[f] ?? []])));
      ct.data = { ...ct.data, ...replaced };
      ct.updated = new Date().toISOString();
      ct.etag = etagOf(ct);
      touched(ct);
      const fields = c.req.query("personFields") ? mask(c, "personFields", c.req.query("personFields")) : new Set(FIELDS);
      return fields instanceof Response ? fields : c.json(render(ct, fields));
    }
    return next();
  };
  for (const m of ["GET", "PATCH", "DELETE"]) ctx.on(m, "/v1/people/*", one);

  return {
    seed(list: MockContact[]) {
      for (const x of list) {
        save(x.user_email, normalize({
          names: x.given_name || x.family_name ? [{ givenName: x.given_name, familyName: x.family_name }] : [],
          emailAddresses: (x.emails ?? []).map((value) => ({ value, type: "other" })),
          phoneNumbers: (x.phones ?? []).map((value) => ({ value, type: "mobile" })),
          organizations: x.organization ? [{ name: x.organization }] : [],
        }));
      }
    },
    /** Back to no contacts; sync tokens from before stop working. */
    reset() {
      contacts.clear();
      log.length = 0;
      minSeq = ++seq;
    },
  };
}
