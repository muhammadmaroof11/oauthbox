// Google Drive v3 on emulate's drive item store (google.drive_items). emulate has only list, get, create and a
// metadata update; these handlers replace its routes and add what apps use: Google's search syntax, the
// `fields` parameter, content updates, media/multipart/resumable uploads, copy, delete, trash, about,
// the changes feed and permissions. Shapes follow the Drive v3 reference and its error guide.

import { randomBytes } from "node:crypto";
import type { AppEnv, Context, Next } from "@emulators/core";
import type { GoogleStore } from "@emulators/google";

type C = Context<AppEnv>;
type Authed = { email: string; scopes: string[] } | Response;
type ErrorFn = (c: C, code: number, message: string, reason: string, status?: string, domain?: string, extra?: Record<string, string>) => Response;

export interface DriveContext {
  on(method: string, pattern: string, handler: (c: C, next: Next) => Promise<Response | void> | Response): void;
  authed(c: C, anyOf: string[]): Authed;
  gs(): GoogleStore;
  baseUrl: string;
  googleError: ErrorFn;
}

const g = (s: string) => `https://www.googleapis.com/auth/${s}`;
const READ = ["drive", "drive.readonly", "drive.file", "drive.metadata", "drive.metadata.readonly", "drive.appdata"].map(g);
const CONTENT = ["drive", "drive.readonly", "drive.file", "drive.appdata"].map(g);
const WRITE = ["drive", "drive.file", "drive.appdata"].map(g);
const FOLDER = "application/vnd.google-apps.folder";
const QUOTA = 15 * 1024 ** 3;

interface Item {
  id: number; google_id: string; user_email: string; name: string; mime_type: string; parent_google_ids: string[];
  size: number | null; trashed: boolean; data: string | null; created_at: string; updated_at: string;
  starred?: boolean; description?: string | null; permissions?: Permission[]; app_properties?: Record<string, string>; properties?: Record<string, string>;
}
interface Permission { kind: "drive#permission"; id: string; type: string; role: string; emailAddress?: string; domain?: string; allowFileDiscovery?: boolean }
interface Upload { email: string; meta: Record<string, any>; fileId?: string; total?: number; chunks: Buffer[]; received: number; fields?: string }

/** Picks fields like Google's `fields` parameter: "id,name", "files(id,name),nextPageToken", "*". */
export function selectFields(value: any, spec: string): any {
  if (!spec || spec.trim() === "*") return value;
  if (Array.isArray(value)) return value.map((v) => selectFields(v, spec));
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  let depth = 0, start = 0;
  const parts: string[] = [];
  for (let i = 0; i <= spec.length; i++) {
    const ch = spec[i];
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if ((ch === "," && depth === 0) || i === spec.length) {
      parts.push(spec.slice(start, i).trim());
      start = i + 1;
    }
  }
  for (const part of parts.filter(Boolean)) {
    const m = part.match(/^([\w.]+)(?:\((.*)\))?$/);
    if (!m) continue;
    const [first, ...rest] = m[1]!.split("/").join(".").split(".");
    if (!(first! in value)) continue;
    const sub = rest.length ? rest.join(".") : m[2];
    out[first!] = sub ? selectFields(value[first!], sub) : value[first!];
  }
  return out;
}

/** Google's Drive search syntax for one user's files; throws on what it cannot parse. */
export function driveQuery(q: string): (f: Item) => boolean {
  const src = q.trim();
  if (!src) return () => true;
  let pos = 0;
  const ws = () => { while (/\s/.test(src[pos] ?? "")) pos++; };
  const peekWord = () => { ws(); return src.slice(pos).match(/^[A-Za-z]+/)?.[0]?.toLowerCase(); };
  const str = () => {
    ws();
    if (src[pos] !== "'") throw new Error("expected a quoted value");
    let s = "";
    for (pos++; pos < src.length && src[pos] !== "'"; pos++) s += src[pos] === "\\" ? src[++pos] : src[pos];
    pos++;
    return s;
  };
  const term = (): ((f: Item) => boolean) => {
    ws();
    if (peekWord() === "not") { pos += 3; const t = term(); return (f) => !t(f); }
    if (src[pos] === "(") { pos++; const e = or(); ws(); if (src[pos++] !== ")") throw new Error("expected )"); return e; }
    if (src[pos] === "'") {
      const v = str(); ws();
      const field = src.slice(pos).match(/^in\s+(parents|owners|writers|readers)/i);
      if (!field) throw new Error("expected 'in parents'");
      pos += field[0].length;
      const which = field[1]!.toLowerCase();
      if (which === "parents") return (f) => f.parent_google_ids.includes(v);
      if (which === "owners") return (f) => f.user_email === v || v === "me";
      return (f) => (f.permissions ?? []).some((p) => p.emailAddress === v && (which === "readers" || p.role === "writer"));
    }
    const m = src.slice(pos).match(/^(\w+)\s*(contains|!=|<=|>=|=|<|>|has)\s*/i);
    if (!m) throw new Error(`cannot parse '${src.slice(pos, pos + 20)}'`);
    pos += m[0].length;
    const [, field, op] = [m[0], m[1]!, m[2]!.toLowerCase()];
    if (field === "trashed" || field === "starred" || field === "sharedWithMe") {
      const word = peekWord();
      if (word !== "true" && word !== "false") throw new Error("expected true or false");
      pos = src.indexOf(word, pos) + word.length;
      const want = word === "true";
      const get = (f: Item) => (field === "trashed" ? !!f.trashed : field === "starred" ? !!f.starred : false);
      return op === "!=" ? (f) => get(f) !== want : (f) => get(f) === want;
    }
    if (field === "properties" || field === "appProperties") {
      ws();
      const kv = src.slice(pos).match(/^\{\s*key\s*=\s*'([^']*)'\s+and\s+value\s*=\s*'([^']*)'\s*\}/);
      if (!kv) throw new Error("expected { key='k' and value='v' }");
      pos += kv[0].length;
      const bag = field === "properties" ? "properties" : "app_properties";
      return (f) => (f[bag] ?? {})[kv[1]!] === kv[2];
    }
    const v = str();
    const text = (f: Item) =>
      field === "name" ? f.name
      : field === "mimeType" ? f.mime_type
      : field === "fullText" ? `${f.name} ${f.description ?? ""} ${f.data && /^text\//.test(f.mime_type) ? Buffer.from(f.data, "base64url").toString() : ""}`
      : field === "modifiedTime" ? f.updated_at
      : field === "createdTime" ? f.created_at
      : undefined;
    if (!["name", "mimeType", "fullText", "modifiedTime", "createdTime"].includes(field)) throw new Error(`unsupported field '${field}'`);
    if (op === "contains") return (f) => text(f)!.toLowerCase().includes(v.toLowerCase());
    const isTime = field.endsWith("Time");
    const cmp = (f: Item) => (isTime ? Date.parse(text(f)!) - Date.parse(v) : text(f)!.localeCompare(v) === 0 ? 0 : 1);
    if (op === "=") return (f) => cmp(f) === 0;
    if (op === "!=") return (f) => cmp(f) !== 0;
    if (!isTime) throw new Error(`'${op}' needs a time field`);
    return op === "<" ? (f) => cmp(f) < 0 : op === "<=" ? (f) => cmp(f) <= 0 : op === ">" ? (f) => cmp(f) > 0 : (f) => cmp(f) >= 0;
  };
  const and = () => {
    let left = term();
    while (peekWord() === "and") { pos += 3; const r = term(); const l = left; left = (f) => l(f) && r(f); }
    return left;
  };
  const or = () => {
    let left = and();
    while (peekWord() === "or") { pos += 2; const r = and(); const l = left; left = (f) => l(f) || r(f); }
    return left;
  };
  const result = or();
  ws();
  if (pos < src.length) throw new Error(`unexpected '${src.slice(pos)}'`);
  return result;
}

export function driveRoutes(ctx: DriveContext) {
  const { on, baseUrl, googleError } = ctx;
  const items = () => ctx.gs().driveItems as unknown as {
    findBy(f: string, v: unknown): Item[]; insert(d: Partial<Item>): Item; update(id: number, d: Partial<Item>): Item; delete(id: number): boolean;
  };
  const uploads = new Map<string, Upload>();
  const changes: { seq: number; email: string; fileId: string; removed: boolean; time: string }[] = [];
  let seq = 1;
  const changed = (email: string, fileId: string, removed = false) => changes.push({ seq: seq++, email, fileId, removed, time: new Date().toISOString() });

  const notFound = (c: C, id: string) => googleError(c, 404, `File not found: ${id}.`, "notFound", undefined, "global", { locationType: "parameter", location: "fileId" });
  const invalid = (c: C, message: string, location: string) => googleError(c, 400, message, "invalid", undefined, "global", { locationType: "parameter", location });
  const find = (email: string, id: string) => items().findBy("user_email", email).find((f) => f.google_id === id);

  const format = (f: Item) => ({
    kind: "drive#file",
    id: f.google_id,
    name: f.name,
    mimeType: f.mime_type,
    description: f.description ?? undefined,
    starred: !!f.starred,
    trashed: !!f.trashed,
    parents: f.parent_google_ids,
    properties: f.properties,
    appProperties: f.app_properties,
    webViewLink: f.mime_type === FOLDER ? `https://drive.google.com/drive/folders/${f.google_id}` : `https://drive.google.com/file/d/${f.google_id}/view?usp=drivesdk`,
    createdTime: f.created_at,
    modifiedTime: f.updated_at,
    size: f.mime_type === FOLDER ? undefined : String(f.size ?? 0),
    owners: [{ kind: "drive#user", emailAddress: f.user_email, me: true }],
    permissions: f.permissions,
    ownedByMe: true,
    capabilities: { canEdit: true, canDownload: f.mime_type !== FOLDER, canTrash: true, canDelete: true },
  });
  const DEFAULT_FILE = "kind,id,name,mimeType";
  const fileOut = (c: C, f: Item, fields = c.req.query("fields")) => c.json(selectFields(format(f), fields ?? DEFAULT_FILE));

  /** Metadata from a request body (files.create / update / copy). */
  const meta = (b: Record<string, any>) => ({
    ...(typeof b.name === "string" ? { name: b.name } : {}),
    ...(typeof b.mimeType === "string" ? { mime_type: b.mimeType } : {}),
    ...(typeof b.description === "string" ? { description: b.description } : {}),
    ...(typeof b.starred === "boolean" ? { starred: b.starred } : {}),
    ...(typeof b.trashed === "boolean" ? { trashed: b.trashed } : {}),
    ...(b.properties ? { properties: b.properties } : {}),
    ...(b.appProperties ? { app_properties: b.appProperties } : {}),
  });

  const usage = (email: string) => items().findBy("user_email", email).reduce((n, f) => n + (f.size ?? 0), 0);
  const create = (email: string, b: Record<string, any>, media?: { body: Buffer; type?: string }) => {
    const id = typeof b.id === "string" ? b.id : randomBytes(16).toString("base64url").replace(/[-_]/g, "x");
    const f = items().insert({
      google_id: id, user_email: email, name: b.name ?? "Untitled", mime_type: b.mimeType ?? media?.type ?? "application/octet-stream",
      parent_google_ids: Array.isArray(b.parents) && b.parents.length ? b.parents : ["root"],
      size: media ? media.body.length : null, trashed: false, data: media ? media.body.toString("base64url") : null,
      ...meta(b),
    } as Partial<Item>);
    changed(email, f.google_id);
    return f;
  };
  const setContent = (f: Item, b: Record<string, any>, media?: { body: Buffer; type?: string }) => {
    const updated = items().update(f.id, {
      ...meta(b),
      ...(media ? { data: media.body.toString("base64url"), size: media.body.length, ...(media.type && !b.mimeType ? { mime_type: media.type } : {}) } : {}),
    });
    changed(f.user_email, f.google_id);
    return updated;
  };

  /** The body of an upload request: uploadType=media (raw), multipart (multipart/related), or plain JSON metadata. */
  const readUpload = async (c: C): Promise<{ b: Record<string, any>; media?: { body: Buffer; type?: string } }> => {
    const type = c.req.header("content-type") ?? "";
    const raw = Buffer.from(await c.req.raw.clone().arrayBuffer());
    const boundary = type.match(/multipart\/related;.*boundary="?([^";]+)"?/i)?.[1];
    if (boundary) {
      const parts = raw.toString("latin1").split(`--${boundary}`).slice(1, -1).map((p) => p.replace(/^\r?\n/, ""));
      let b: Record<string, any> = {};
      let media: { body: Buffer; type?: string } | undefined;
      for (const p of parts) {
        const i = p.search(/\r?\n\r?\n/);
        const head = p.slice(0, i);
        const body = p.slice(i).replace(/^\r?\n\r?\n/, "").replace(/\r?\n$/, "");
        if (/application\/json/i.test(head) && !Object.keys(b).length) b = JSON.parse(Buffer.from(body, "latin1").toString("utf8") || "{}");
        else media = { body: Buffer.from(body, "latin1"), type: head.match(/content-type:\s*([^\r\n;]+)/i)?.[1] };
      }
      return { b, media };
    }
    if (c.req.query("uploadType") === "media" || (raw.length && !type.includes("json"))) return { b: {}, media: { body: raw, type: type.split(";")[0] || undefined } };
    return { b: raw.length ? JSON.parse(raw.toString("utf8")) : {} };
  };

  const quotaCheck = (c: C, email: string, adding: number) =>
    usage(email) + adding > QUOTA ? googleError(c, 403, "The user's Drive storage quota has been exceeded.", "storageQuotaExceeded") : undefined;

  // ----- files -----

  on("GET", "/drive/v3/files", (c) => {
    const a = ctx.authed(c, READ);
    if (a instanceof Response) return a;
    let match: (f: Item) => boolean;
    try {
      match = driveQuery(c.req.query("q") ?? "");
    } catch (e) {
      return invalid(c, `Invalid Value: ${(e as Error).message}`, "q");
    }
    let files = items().findBy("user_email", a.email).filter(match);
    const order = c.req.query("orderBy") ?? "";
    files.sort((x, y) => (order.includes("name") ? x.name.localeCompare(y.name) : order.includes("modifiedTime") ? y.updated_at.localeCompare(x.updated_at) : x.created_at.localeCompare(y.created_at)));
    if (order.includes("desc") && order.includes("name")) files.reverse();
    const size = Math.min(Math.max(Number(c.req.query("pageSize") ?? 100) || 100, 1), 1000);
    const offset = Number(c.req.query("pageToken") ?? 0) || 0;
    const page = files.slice(offset, offset + size);
    const body = {
      kind: "drive#fileList",
      incompleteSearch: false,
      files: page.map(format),
      ...(offset + size < files.length ? { nextPageToken: String(offset + size) } : {}),
    };
    return c.json(selectFields(body, c.req.query("fields") ?? `kind,incompleteSearch,nextPageToken,files(${DEFAULT_FILE})`));
  });

  on("GET", "/drive/v3/files/:fileId", (c) => {
    const want = c.req.query("alt") === "media";
    const a = ctx.authed(c, want ? CONTENT : READ);
    if (a instanceof Response) return a;
    const f = find(a.email, c.req.param("fileId"));
    if (!f) return notFound(c, c.req.param("fileId"));
    if (!want) return fileOut(c, f);
    if (f.mime_type.startsWith("application/vnd.google-apps.")) {
      return googleError(c, 403, "Only files with binary content can be downloaded. Use Export with Docs Editors files.", "fileNotDownloadable", undefined, "global", { locationType: "parameter", location: "alt" });
    }
    return c.body(f.data ? Buffer.from(f.data, "base64url") : Buffer.alloc(0), 200, { "Content-Type": f.mime_type });
  });

  on("GET", "/drive/v3/files/:fileId/export", (c) => {
    const a = ctx.authed(c, CONTENT);
    if (a instanceof Response) return a;
    const f = find(a.email, c.req.param("fileId"));
    if (!f) return notFound(c, c.req.param("fileId"));
    if (!f.mime_type.startsWith("application/vnd.google-apps.")) {
      return googleError(c, 403, "Export only supports Docs Editors files.", "fileNotExportable");
    }
    // shortcut: the stored content is returned as is, whatever mimeType is asked for; good enough for download paths.
    return c.body(f.data ? Buffer.from(f.data, "base64url") : Buffer.alloc(0), 200, { "Content-Type": c.req.query("mimeType") ?? "text/plain" });
  });

  const createHandler = async (c: C) => {
    const a = ctx.authed(c, WRITE);
    if (a instanceof Response) return a;
    if (c.req.query("uploadType") === "resumable") return startResumable(c, a.email);
    const { b, media } = await readUpload(c);
    const over = quotaCheck(c, a.email, media?.body.length ?? 0);
    if (over) return over;
    return fileOut(c, create(a.email, b, media));
  };
  on("POST", "/drive/v3/files", createHandler);
  on("POST", "/upload/drive/v3/files", createHandler);

  const updateHandler = async (c: C) => {
    const a = ctx.authed(c, WRITE);
    if (a instanceof Response) return a;
    const f = find(a.email, c.req.param("fileId"));
    if (!f) return notFound(c, c.req.param("fileId"));
    if (c.req.query("uploadType") === "resumable") return startResumable(c, a.email, f.google_id);
    const { b, media } = new URL(c.req.url).pathname.startsWith("/upload/") ? await readUpload(c) : { b: (await c.req.raw.clone().json().catch(() => ({}))) as Record<string, any>, media: undefined };
    const add = (c.req.query("addParents") ?? "").split(",").filter(Boolean);
    const remove = (c.req.query("removeParents") ?? "").split(",").filter(Boolean);
    let updated = setContent(f, b, media);
    if (add.length || remove.length) {
      const parents = [...new Set([...updated.parent_google_ids.filter((p) => !remove.includes(p)), ...add])];
      updated = items().update(f.id, { parent_google_ids: parents.length ? parents : ["root"] });
    }
    return fileOut(c, updated);
  };
  on("PATCH", "/drive/v3/files/:fileId", updateHandler);
  on("PATCH", "/upload/drive/v3/files/:fileId", updateHandler);

  on("DELETE", "/drive/v3/files/trash", (c) => {
    const a = ctx.authed(c, WRITE);
    if (a instanceof Response) return a;
    for (const f of items().findBy("user_email", a.email).filter((x) => x.trashed)) {
      items().delete(f.id);
      changed(a.email, f.google_id, true);
    }
    return c.body(null, 204);
  });

  on("DELETE", "/drive/v3/files/:fileId", (c) => {
    const a = ctx.authed(c, WRITE);
    if (a instanceof Response) return a;
    const f = find(a.email, c.req.param("fileId"));
    if (!f) return notFound(c, c.req.param("fileId"));
    // Deleting a folder deletes what is in it, as in Drive.
    const doomed = [f.google_id];
    for (let i = 0; i < doomed.length; i++) {
      for (const child of items().findBy("user_email", a.email).filter((x) => x.parent_google_ids.includes(doomed[i]!))) doomed.push(child.google_id);
    }
    for (const id of doomed) {
      const x = find(a.email, id);
      if (x) items().delete(x.id);
      changed(a.email, id, true);
    }
    return c.body(null, 204);
  });

  on("POST", "/drive/v3/files/:fileId/copy", async (c) => {
    const a = ctx.authed(c, WRITE);
    if (a instanceof Response) return a;
    const f = find(a.email, c.req.param("fileId"));
    if (!f) return notFound(c, c.req.param("fileId"));
    if (f.mime_type === FOLDER) return googleError(c, 403, "This file cannot be copied by the user.", "cannotCopyFile");
    const b = (await c.req.raw.clone().json().catch(() => ({}))) as Record<string, any>;
    const over = quotaCheck(c, a.email, f.size ?? 0);
    if (over) return over;
    const copy = create(a.email, { name: `Copy of ${f.name}`, mimeType: f.mime_type, parents: f.parent_google_ids, ...b }, f.data ? { body: Buffer.from(f.data, "base64url") } : undefined);
    return fileOut(c, copy);
  });

  on("GET", "/drive/v3/about", (c) => {
    const a = ctx.authed(c, READ);
    if (a instanceof Response) return a;
    const fields = c.req.query("fields");
    if (!fields) return invalid(c, "The 'fields' parameter is required for this method.", "fields");
    const used = usage(a.email);
    const trash = items().findBy("user_email", a.email).filter((f) => f.trashed).reduce((n, f) => n + (f.size ?? 0), 0);
    const user = ctx.gs().users.findOneBy("email", a.email);
    return c.json(selectFields({
      kind: "drive#about",
      user: { kind: "drive#user", displayName: user?.name, emailAddress: a.email, me: true, photoLink: user?.picture ?? undefined },
      storageQuota: { limit: String(QUOTA), usage: String(used), usageInDrive: String(used), usageInDriveTrash: String(trash) },
      maxUploadSize: "5242880000000",
      appInstalled: false,
    }, fields));
  });

  // ----- resumable uploads -----

  async function startResumable(c: C, email: string, fileId?: string) {
    const b = (await c.req.raw.clone().json().catch(() => ({}))) as Record<string, any>;
    const total = c.req.header("x-upload-content-length");
    if (total && quotaCheck(c, email, Number(total))) return quotaCheck(c, email, Number(total))!;
    const id = randomBytes(24).toString("base64url");
    uploads.set(id, { email, meta: { ...b, ...(c.req.header("x-upload-content-type") && !b.mimeType ? { mimeType: c.req.header("x-upload-content-type") } : {}) }, fileId, total: total ? Number(total) : undefined, chunks: [], received: 0, fields: c.req.query("fields") });
    const path = fileId ? `/upload/drive/v3/files/${fileId}` : "/upload/drive/v3/files";
    return c.body(null, 200, { Location: `${baseUrl}${path}?uploadType=resumable&upload_id=${id}`, "X-GUploader-UploadID": id });
  }

  const putChunk = async (c: C) => {
    const id = c.req.query("upload_id");
    const up = id ? uploads.get(id) : undefined;
    if (!up) return googleError(c, 404, "Not Found", "notFound");
    const range = c.req.header("content-range"); // "bytes 0-524287/2000000" or "bytes */2000000"
    const m = range?.match(/bytes\s+(\d+)-(\d+)\/(\d+|\*)|bytes\s+\*\/(\d+)/);
    const chunk = Buffer.from(await c.req.raw.clone().arrayBuffer());
    if (m?.[1] !== undefined) {
      if (Number(m[1]) !== up.received) return c.body(null, 308, up.received ? { Range: `bytes=0-${up.received - 1}` } : {});
      up.chunks.push(chunk);
      up.received += chunk.length;
      if (m[3] !== "*") up.total = Number(m[3]);
    } else if (m?.[4] !== undefined) {
      up.total = Number(m[4]); // status query
    } else {
      up.chunks.push(chunk); // the whole file in one PUT
      up.received += chunk.length;
      up.total = up.received;
    }
    if (up.total === undefined || up.received < up.total) {
      return c.body(null, 308, up.received ? { Range: `bytes=0-${up.received - 1}` } : {});
    }
    uploads.delete(id!);
    const media = { body: Buffer.concat(up.chunks), type: up.meta.mimeType };
    const existing = up.fileId ? find(up.email, up.fileId) : undefined;
    const f = existing ? setContent(existing, up.meta, media) : create(up.email, up.meta, media);
    return fileOut(c, f, up.fields); // the session keeps the fields asked for when it started
  };
  on("PUT", "/upload/drive/v3/files", putChunk);
  on("PUT", "/upload/drive/v3/files/:fileId", putChunk);

  // ----- changes -----

  on("GET", "/drive/v3/changes/startPageToken", (c) => {
    const a = ctx.authed(c, READ);
    if (a instanceof Response) return a;
    return c.json({ kind: "drive#startPageToken", startPageToken: String(seq) });
  });

  on("GET", "/drive/v3/changes", (c) => {
    const a = ctx.authed(c, READ);
    if (a instanceof Response) return a;
    const token = Number(c.req.query("pageToken"));
    if (!Number.isInteger(token) || token < 1 || token > seq) return invalid(c, "Invalid Value", "pageToken");
    const size = Math.min(Math.max(Number(c.req.query("pageSize") ?? 100) || 100, 1), 1000);
    const mine = changes.filter((x) => x.seq >= token && x.email === a.email);
    const page = mine.slice(0, size);
    const nextSeq = page.length === size && mine.length > size ? mine[size]!.seq : undefined;
    const body = {
      kind: "drive#changeList",
      changes: page.map((x) => {
        const f = x.removed ? undefined : find(a.email, x.fileId);
        return { kind: "drive#change", changeType: "file", time: x.time, removed: !f, fileId: x.fileId, ...(f ? { file: format(f) } : {}) };
      }),
      ...(nextSeq ? { nextPageToken: String(nextSeq) } : { newStartPageToken: String(seq) }),
    };
    return c.json(selectFields(body, c.req.query("fields") ?? `kind,nextPageToken,newStartPageToken,changes(kind,changeType,time,removed,fileId,file(${DEFAULT_FILE}))`));
  });

  // ----- permissions -----

  const permissionOut = (c: C, p: Permission) => c.json(selectFields(p, c.req.query("fields") ?? "kind,id,type,role"));
  on("POST", "/drive/v3/files/:fileId/permissions", async (c) => {
    const a = ctx.authed(c, WRITE);
    if (a instanceof Response) return a;
    const f = find(a.email, c.req.param("fileId"));
    if (!f) return notFound(c, c.req.param("fileId"));
    const b = (await c.req.raw.clone().json().catch(() => ({}))) as Record<string, any>;
    if (!["user", "group", "domain", "anyone"].includes(b.type)) return invalid(c, "Invalid permission type specified", "permission.type");
    if (!["owner", "organizer", "fileOrganizer", "writer", "commenter", "reader"].includes(b.role)) return invalid(c, "Invalid permission role specified", "permission.role");
    if ((b.type === "user" || b.type === "group") && !b.emailAddress) return invalid(c, "The permission emailAddress field is required for this type.", "permission.emailAddress");
    const p: Permission = {
      kind: "drive#permission",
      id: b.type === "anyone" ? "anyoneWithLink" : randomBytes(9).toString("hex"),
      type: b.type, role: b.role,
      ...(b.emailAddress ? { emailAddress: b.emailAddress } : {}),
      ...(b.domain ? { domain: b.domain } : {}),
      ...(b.allowFileDiscovery !== undefined ? { allowFileDiscovery: !!b.allowFileDiscovery } : {}),
    };
    items().update(f.id, { permissions: [...(f.permissions ?? []), p] });
    changed(a.email, f.google_id);
    return permissionOut(c, p);
  });
  on("GET", "/drive/v3/files/:fileId/permissions", (c) => {
    const a = ctx.authed(c, READ);
    if (a instanceof Response) return a;
    const f = find(a.email, c.req.param("fileId"));
    if (!f) return notFound(c, c.req.param("fileId"));
    const owner: Permission = { kind: "drive#permission", id: "owner", type: "user", role: "owner", emailAddress: a.email };
    return c.json(selectFields({ kind: "drive#permissionList", permissions: [owner, ...(f.permissions ?? [])] }, c.req.query("fields") ?? "kind,permissions(kind,id,type,role)"));
  });
  on("DELETE", "/drive/v3/files/:fileId/permissions/:permissionId", (c) => {
    const a = ctx.authed(c, WRITE);
    if (a instanceof Response) return a;
    const f = find(a.email, c.req.param("fileId"));
    if (!f) return notFound(c, c.req.param("fileId"));
    const rest = (f.permissions ?? []).filter((p) => p.id !== c.req.param("permissionId"));
    if (rest.length === (f.permissions ?? []).length) return googleError(c, 404, `Permission not found: ${c.req.param("permissionId")}.`, "notFound");
    items().update(f.id, { permissions: rest });
    changed(a.email, f.google_id);
    return c.body(null, 204);
  });

  return { reset: () => { uploads.clear(); changes.length = 0; } };
}
