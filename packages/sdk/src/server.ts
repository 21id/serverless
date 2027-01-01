/** Server side of a 21ID mini-app. Works on 21ID hosting; `verifyLaunch` works anywhere. */
import { sendUpload, type FileInfo, type FileUsage, type StartedUpload } from "./files.ts";
export type { FileInfo, FileUsage, StartedUpload };

const ISSUER = "https://app.21id.uz";
const KEYS_URL = `${ISSUER}/.well-known/21id-launch-keys.json`;
const KEYS_TTL = 300_000;
const KEYS_MIN_REFETCH = 30_000;
const SKEW = 30;
const SESSION_PREFIX = "21mini_";

export const SESSION_PATH = "/api/21id/session";

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface LaunchClaims {
  iss: string;
  aud: string;
  sub: string;
  nickname: string;
  campus?: string;
  wave?: string;
  iat: number;
  exp: number;
  jti: string;
  sandbox?: boolean;
  lang?: string;
  scopes: string[];
  [claim: string]: unknown;
}

export type LaunchErrorCode =
  | "malformed"
  | "bad_header"
  | "unknown_key"
  | "bad_signature"
  | "wrong_issuer"
  | "wrong_audience"
  | "expired"
  | "not_yet_valid"
  | "keys_unavailable";

export class LaunchError extends Error {
  constructor(readonly code: LaunchErrorCode) {
    super(`Launch data rejected: ${code}`);
    this.name = "LaunchError";
  }
}

export interface LaunchKey extends JsonWebKey {
  kid?: string;
}

export interface VerifyOptions {
  /** Your app id. Defaults to the one of the hosted app. */
  appId?: string;
  issuer?: string;
  keysUrl?: string;
  /** Use these public keys instead of fetching them. */
  keys?: LaunchKey[];
  /** Current time in seconds. */
  now?: number;
  fetch?: FetchLike;
}

const env = (name: string): string | undefined => globalThis.process?.env?.[name];

const keyCache = new Map<string, { keys: LaunchKey[]; at: number }>();

async function fetchKeys(url: string, fetcher: FetchLike, maxAge: number): Promise<LaunchKey[]> {
  const cached = keyCache.get(url);
  if (cached && Date.now() - cached.at < maxAge) return cached.keys;
  let keys: LaunchKey[];
  try {
    const response = await fetcher(url);
    if (!response.ok) throw new Error();
    keys = ((await response.json()) as { keys: LaunchKey[] }).keys;
    if (!Array.isArray(keys)) throw new Error();
  } catch {
    if (cached) return cached.keys;
    throw new LaunchError("keys_unavailable");
  }
  keyCache.set(url, { keys, at: Date.now() });
  return keys;
}

function decode(part: string): Uint8Array<ArrayBuffer> {
  const binary = atob(part.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

function decodeJson(part: string): any {
  return JSON.parse(new TextDecoder().decode(decode(part)));
}

/** Signature, type, issuer, audience and lifetime of a token signed by 21ID. */
async function verifySigned(data: string, type: string, options: VerifyOptions): Promise<any> {
  const appId = options.appId ?? env("TWENTYONE_APP_ID");
  if (!appId) throw new Error("Verifying needs `appId`");
  let header: any, claims: any, signature: Uint8Array<ArrayBuffer>, signed: Uint8Array<ArrayBuffer>;
  try {
    const parts = data.split(".");
    if (parts.length !== 3) throw new Error();
    header = decodeJson(parts[0]!);
    claims = decodeJson(parts[1]!);
    signature = decode(parts[2]!);
    signed = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  } catch {
    throw new LaunchError("malformed");
  }
  if (header?.alg !== "EdDSA" || header.typ !== type || typeof header.kid !== "string")
    throw new LaunchError("bad_header");

  const url = options.keysUrl ?? env("TWENTYONE_LAUNCH_KEYS_URL") ?? KEYS_URL;
  const fetcher = options.fetch ?? fetch;
  const find = (keys: LaunchKey[]) => keys.find((k) => k.kid === header.kid);
  let jwk = find(options.keys ?? (await fetchKeys(url, fetcher, KEYS_TTL)));
  // An unknown key id usually means the key was rotated.
  if (!jwk && !options.keys) jwk = find(await fetchKeys(url, fetcher, KEYS_MIN_REFETCH));
  if (!jwk) throw new LaunchError("unknown_key");

  const key = await crypto.subtle.importKey("jwk", { kty: "OKP", crv: "Ed25519", x: jwk.x }, { name: "Ed25519" }, false, [
    "verify",
  ]);
  if (!(await crypto.subtle.verify({ name: "Ed25519" }, key, signature, signed))) throw new LaunchError("bad_signature");

  const now = options.now ?? Date.now() / 1000;
  if (claims.iss !== (options.issuer ?? ISSUER)) throw new LaunchError("wrong_issuer");
  if (claims.aud !== appId) throw new LaunchError("wrong_audience");
  if (typeof claims.exp !== "number" || now >= claims.exp + SKEW) throw new LaunchError("expired");
  if (typeof claims.iat !== "number" || claims.iat > now + SKEW) throw new LaunchError("not_yet_valid");
  return claims;
}

/** Checks signature, issuer, audience and lifetime of launch data. Throws `LaunchError`. */
export const verifyLaunch = (data: string, options: VerifyOptions = {}): Promise<LaunchClaims> => verifySigned(data, "21id-launch+jwt", options);

/**
 * The screen a request comes from, or null when it does not come from one. Only 21ID can make the
 * header, for your app and for this very body: a browser, another app or a replay gets null.
 */
export async function device(request: Request, options: VerifyOptions = {}): Promise<Device | null> {
  const token = request.headers.get("x-21id-device");
  if (!token) return null;
  try {
    const claims = await verifySigned(token, "21id-device+jwt", options);
    const body = await request.clone().arrayBuffer();
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", body));
    const signed = decode(String(claims.body));
    return signed.length === digest.length && signed.every((byte, i) => byte === digest[i]) ? (claims.device as Device) : null;
  } catch (error) {
    if (error instanceof LaunchError && error.code !== "keys_unavailable") return null;
    throw error;
  }
}

export class RpcError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly retryAfter?: number,
    /** Which limit was reached, when there are several: `mail.invite` says "student", "address" or "app". */
    readonly limit?: string,
  ) {
    super(message);
    this.name = "RpcError";
  }
}

/** A 21ID data call that cannot be made: `unauthenticated` (401) means the visitor has not signed in. */
export class Api21Error extends RpcError {
  constructor(code: string, message: string, status: number, retryAfter?: number) {
    super(code, message, status, retryAfter);
    this.name = "Api21Error";
  }
}
const unauthenticated = () => Promise.reject(new Api21Error("unauthenticated", "Sign in first", 401));

async function rpc<T>(method: string, params: unknown): Promise<T> {
  const url = env("TWENTYONE_RPC_URL");
  const token = env("TWENTYONE_RPC_TOKEN");
  if (!url || !token) throw new Error("No 21ID runtime: run the app with `21id dev` or deploy it");
  const response = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ method, params }),
    // The runtime is on the internal network, never behind the egress proxy.
    proxy: "",
  } as RequestInit);
  const body = (await response.json().catch(() => null)) as
    | { result?: T; error?: { code: string; message: string; retry_after?: number; limit?: string } }
    | null;
  if (!body || body.error || !response.ok) {
    const error = body?.error;
    throw new RpcError(error?.code ?? "rpc_failed", error?.message ?? "Runtime call failed", response.status, error?.retry_after, error?.limit);
  }
  return body.result as T;
}

export type SqlValue = string | number | boolean | null | Uint8Array;
export type Row = Record<string, any>;
export interface QueryResult<T = Row> {
  rows: T[];
  changes: number;
  lastInsertRowid: number;
}
export interface Statement {
  sql: string;
  params?: SqlValue[];
}
export interface Migration {
  id: string;
  sql: string | string[];
}

const toWire = (value: SqlValue) => (value instanceof Uint8Array ? { $blob: Buffer.from(value).toString("base64") } : value);
const wire = (s: Statement) => ({ sql: s.sql, params: s.params?.map(toWire) });
function fromWire<T>(result: QueryResult<any>): QueryResult<T> {
  for (const row of result.rows)
    for (const key in row)
      if (typeof row[key]?.$blob === "string") row[key] = new Uint8Array(Buffer.from(row[key].$blob, "base64"));
  return result;
}

/** The app's own SQLite database. One statement per query, always with `?` parameters. */
export const db = {
  async query<T = Row>(sql: string, params?: SqlValue[]): Promise<QueryResult<T>> {
    return fromWire<T>(await rpc("db.query", wire({ sql, params })));
  },
  /** Runs all statements in one transaction. */
  async batch<T = Row>(statements: Statement[]): Promise<QueryResult<T>[]> {
    const { results } = await rpc<{ results: QueryResult[] }>("db.batch", { statements: statements.map(wire) });
    return results.map((r) => fromWire<T>(r));
  },
  /** Applies migrations that have not run yet, in order. */
  migrate: (migrations: Migration[]) => rpc<{ applied: string[] }>("db.migrate", { migrations }),
};

/** Key-value cache with optional time to live in seconds. */
export const kv = {
  get: async <T = unknown>(key: string): Promise<T | null> => (await rpc<{ value: T | null }>("kv.get", { key })).value,
  set: async (key: string, value: unknown, options: { ttl?: number } = {}): Promise<void> => {
    await rpc("kv.set", { key, value, ttl: options.ttl });
  },
  delete: async (key: string): Promise<void> => {
    await rpc("kv.delete", { key });
  },
  list: (options: { prefix?: string; limit?: number; after?: string } = {}) =>
    rpc<{ keys: string[]; cursor: string | null }>("kv.list", options),
};

/** `adm` is Administration, `sup` is Support. */
export type AccountType = "adm" | "sup";
export interface User {
  sub: string;
  nickname: string;
  campus?: string;
  wave?: string;
  /** Set for 21ID staff accounts, which have no School 21 data; absent or null for students. It grants no rights. */
  account_type?: AccountType | null;
  [claim: string]: unknown;
}
export interface Session {
  token: string;
  user: User;
  /** The 21ID screen this request comes from, when it does. */
  device?: Device;
}

/** A 21ID screen, as 21ID signed it. A `User-Agent` proves nothing; this does. */
export interface Device {
  id: string;
  kind: "panel-480" | "browser";
  name: string;
  campus: string | null;
  location: string | null;
  /** What an administrator set for your app on this screen, checked against your schema. */
  config: Record<string, unknown>;
}

export type Api21Method =
  | "me"
  | "contacts"
  | "communities"
  | "card"
  | "directory.search"
  | "messages.send"
  /** `moderated.*` need the admin-granted `messages:moderated` scope. */
  | "moderated.submit"
  | "moderated.mine"
  | "moderated.received"
  | "moderated.guess"
  | "moderated.wall"
  /** Also need the signed-in student to be a 21ID global administrator. */
  | "moderated.admin_list"
  | "moderated.admin_update"
  | "moderated.admin_delete"
  | "moderated.admin_decide"
  | "moderated.admin_image"
  | "moderated.admin_broadcast";
/** `logtime` needs `school:logtime:read`, `feedback` needs `school:feedback:read`, the rest `school:read`. */
export type School21OwnMethod = "profile" | "projects" | "points" | "xpHistory" | "skills" | "coalition" | "badges" | "logtime" | "feedback";
/** Need the admin-granted `school:students:read` scope. */
export type School21AllMethod =
  | "campuses"
  | "campusStudents"
  | "student"
  | "studentProjects"
  | "studentPoints"
  | "studentXpHistory"
  | "studentCoalition"
  | "projects.graph"
  | "project";

const call = <T>(api: "21id" | "school21" | "files" | "mail" | "screens", method: string, params: object, session: Session | null) =>
  rpc<T>("call", { api, method, params, session: session?.token ?? null });

/** Server-side `put` and `get` keep the whole file in memory. */
const SMALL_FILE = 5 * 1024 * 1024;
const filesCall = <T>(method: string, params: object) => call<T>("files", method, params, null);

/**
 * Private files of the app. Only your server can call this: decide yourself who may read or write,
 * then hand the browser a short signed address.
 */
export const files = {
  /** Reserves space and answers where to send the bytes. Pass `size` of the exact file. */
  upload: (path: string, options: { type: string; size: number; sha256?: string; maxAge?: number; userId?: string }) =>
    filesCall<StartedUpload>("upload", {
      path,
      type: options.type,
      size: options.size,
      ...(options.sha256 && { sha256: options.sha256 }),
      ...(options.maxAge && { max_age: options.maxAge }),
      ...(options.userId && { user_id: options.userId }),
    }),
  /** Checks the stored object and makes it visible under its path. */
  complete: (uploadId: string) => filesCall<FileInfo>("complete", { upload_id: uploadId }),
  /** A link for at most an hour. With `download` the browser saves the file instead of showing it. */
  link: (path: string, options: { expires?: number; download?: string | boolean } = {}) =>
    filesCall<{ url: string; expires_at: string }>("link", { path, ...options }),
  list: (prefix = "", cursor?: string) => filesCall<{ items: FileInfo[]; next: string | null }>("list", { prefix, ...(cursor && { cursor }) }),
  info: (path: string) => filesCall<FileInfo>("info", { path }),
  remove: (path: string) => filesCall<{ removed: string }>("remove", { path }),
  usage: () => filesCall<FileUsage>("usage", {}),
  /** Stores a small file (up to 5 MB) from the server. */
  async put(path: string, data: string | Uint8Array<ArrayBuffer> | ArrayBuffer | Blob, options: { type: string; userId?: string }): Promise<FileInfo> {
    const blob = new Blob([data]);
    if (blob.size > SMALL_FILE) throw new Error("files.put takes up to 5 MB; use files.upload and send from the browser");
    const started = await files.upload(path, { ...options, size: blob.size });
    await sendUpload(started, blob);
    return files.complete(started.upload_id);
  },
  /** Reads a small file (up to 5 MB) on the server; counts as a download. */
  async get(path: string): Promise<Uint8Array<ArrayBuffer>> {
    if ((await files.info(path)).size > SMALL_FILE) throw new Error("files.get takes up to 5 MB; give the browser files.link instead");
    const response = await fetch((await files.link(path)).url);
    if (!response.ok) throw new Error(`Download failed (${response.status})`);
    return new Uint8Array(await response.arrayBuffer());
  },
};

export interface MailInvite {
  /** An outside address, or a student by `sub` or nickname: their school address is never shown to you. */
  to: { email: string } | { user: string } | { nickname: string };
  /** Your id of the event: 1 to 100 of `A-Z a-z 0-9 . _ : -`. One calendar entry per event and person. */
  event: string;
  kind: "invited" | "changed" | "cancelled" | "reminder";
  /** 1 to 120 characters on one line. */
  title: string;
  /** ISO 8601 with an offset, which the mail shows. A `Date` or `Z` is shown in the time of the inviter's campus. */
  starts_at: string | Date;
  ends_at: string | Date;
  /** Up to 120 characters on one line. */
  place?: string;
  /** HTTPS, on your app's own address or verified domain. */
  url?: string;
  /** Without it, a student's own language, else English. */
  language?: "en" | "ru" | "uz" | "uz_new" | "tg";
}
export interface MailResult {
  /** `skipped`: nobody to write to, or the person does not want it. The reason is never told. */
  status: "sent" | "queued" | "skipped";
}

/**
 * Invitations by e-mail, written and sent by 21ID in the student's name. An administrator has to
 * allow it for your app. Only your server can call this.
 */
export const mail = {
  /**
   * `invited` needs the student's `session`; the other kinds work from a schedule for somebody
   * invited before. Repeating the last call sends nothing. Errors: `mail_not_allowed`,
   * `rate_limited` (see `limit`), `invalid_params`, `unauthenticated`, `mail_unavailable`.
   */
  invite: (invite: MailInvite, options: { session?: Session | null } = {}) => call<MailResult>("mail", "invite", invite, options.session ?? null),
};

/** 21ID screens, for people without an account. */
export const screens = {
  /**
   * Proves that somebody stands at a screen your device app is assigned to. Pass what they scanned
   * from its sign-in QR, or the code they typed. Works once, within 90 seconds, and signs nobody in:
   * whether a door opens is your decision. Errors: `code_expired`, `rate_limited`.
   */
  redeem: (text: string) =>
    // The QR also holds a sign-in code: only the guest code after the last dot leaves the app.
    call<{ screen: Device & { door: boolean } }>("screens", "redeem", { code: /^(?:.*#)?[\w-]{43}\.([^.#]+)$/.exec(text.trim())?.[1] ?? text.trim().slice(0, 512) }, null),
};

/**
 * `messages.send`. An `image` needs the admin-granted `messages:images` scope, and the template
 * text then has to fit a photo caption (`caption_too_long`).
 */
export interface MessageSend {
  template_id: string;
  recipient: string;
  values: Record<string, string>;
  idempotency_key: string;
  /** Base64 JPEG, PNG or WebP without a `data:` prefix, at most 700000 characters: see `imageBase64` in `@21id/app/client`. */
  image?: string;
}
export interface MessageSent {
  id: string;
  status: "accepted";
}

/** A student is named by nickname, a tribe and a wave by the names `directory.search` returns. */
/** `tree` is delivered to nobody: the approved message shows on `moderated.wall`. */
export type ModeratedAudience = { type: "user" | "tribe" | "wave"; value: string } | { type: "tree" };
export type ModeratedStatus = "pending" | "approved" | "rejected" | "sending" | "sent" | "failed" | "removed";
export interface ModeratedAuthor {
  nickname: string;
  photo_url: string | null;
}
/** `moderated.submit`: at most 5 a day per author. Errors: `audience_empty`, `idempotency_conflict`, `limit_per_sender`. */
export interface ModeratedSubmit {
  idempotency_key: string;
  audience: ModeratedAudience;
  /** 1 to 600 characters; 1 to 200 for the tree. */
  text: string;
  /** False keeps the author secret until a recipient guesses them. */
  signed: boolean;
  /** As `MessageSend.image`, without an extra scope: the moderator sees it before anyone receives it. */
  image?: string;
}
export interface ModeratedSubmitted {
  id: string;
  status: "pending";
}
export interface ModeratedMineItem {
  id: string;
  /** A moderator changed the text; say so where it is shown under the author's name. */
  edited?: true;
  audience: ModeratedAudience;
  text: string;
  signed: boolean;
  status: ModeratedStatus;
  reason?: string;
  created_at: string;
  decided_at?: string;
  recipients?: number;
  delivered?: number;
}
export interface ModeratedReceivedItem {
  id: string;
  /** A moderator changed the text; say so where it is shown under the author's name. */
  edited?: true;
  audience_type: Exclude<ModeratedAudience["type"], "tree">;
  text: string;
  received_at: string;
  signed: boolean;
  /** Only when signed, or already guessed by this student. */
  author?: ModeratedAuthor;
  guesses_left: number;
  /** The author's campus after one wrong guess, their wave after two. */
  hint?: string;
}
/** A message from the 21ID administration to everyone, in the reader's language. */
export interface ModeratedOfficialItem {
  id: string;
  audience_type: "all";
  from_name: string;
  official: true;
  text: string;
  received_at: string;
  signed: true;
  guesses_left: 0;
}
/** `moderated.received`: `official` comes with the first page only. */
export interface ModeratedReceivedPage extends ModeratedPage<ModeratedReceivedItem> {
  official?: ModeratedOfficialItem[];
}
/** `moderated.wall`: approved tree messages of this app. An unsigned one stays anonymous for good. */
export interface ModeratedWallItem {
  id: string;
  /** A moderator changed the text; say so where it is shown under the author's name. */
  edited?: true;
  text: string;
  signed: boolean;
  author?: ModeratedAuthor;
  approved_at: string;
}
/**
 * `moderated.admin_list` {status?, q?, after?}; `admin_update` {id, text, revision} answers the item,
 * `admin_delete` {id, revision} answers {ok: true}. `admin_decide` {id, decision, reason?, revision}
 * approves or rejects a pending item and answers it; `decision` is "approved" or "rejected".
 * Errors: `admin_required`, `busy` (approved or sending), `revision_changed`, `not_editable` (update
 * of a rejected, failed or removed item), `already_decided`.
 */
export interface ModeratedAdminItem {
  id: string;
  author: { nickname: string };
  audience: ModeratedAudience;
  /** Empty once removed. */
  text: string;
  signed: boolean;
  status: ModeratedStatus;
  edited: boolean;
  revision: number;
  created_at: string;
  sent_at?: string;
  /** Fetch it with `moderated.admin_image`. */
  has_image?: boolean;
}
/** `moderated.admin_image` {id}. */
export interface ModeratedAdminImage {
  image: string;
}
/**
 * `moderated.admin_broadcast`: an official card to everyone. It is `pending` until the platform's
 * moderator confirms it in Telegram; `moderated.admin_decide` answers `telegram_only` for it. A test
 * goes to the administrator alone, at once. Errors: `admin_required`, `already_sending`,
 * `already_sent` (the same card within 24 hours: pass `repeat`), `moderation_unavailable`,
 * `idempotency_conflict`, `invalid_params`.
 */
export interface ModeratedAdminBroadcast {
  idempotency_key: string;
  /** 1 to 40 characters on one line, always shown under the platform's "sent by the 21ID administration". */
  from_name: string;
  /** 1 to 850 characters each; English is the fallback. */
  texts: { en: string; ru?: string; uz?: string; uz_new?: string; tg?: string };
  image: string;
  /** True sends it to the administrator only. */
  test?: boolean;
  /** Send a card again that already went out in the last 24 hours. */
  repeat?: boolean;
}
export interface ModeratedAdminBroadcasted {
  id: string;
  /** "approved" only for a test. */
  status: "pending" | "approved";
  recipients_estimate: number;
}
/** `moderated.mine`, `moderated.received`, `moderated.wall` and `moderated.admin_list`: pass `next` back as `after`. */
export interface ModeratedPage<T> {
  items: T[];
  next: string | null;
}
/** `moderated.guess` {id, nickname}: recipients only, three guesses. */
export interface ModeratedGuess {
  correct: boolean;
  guesses_left: number;
  hint?: string;
  author?: ModeratedAuthor;
}

/** `xpHistory` and `studentXpHistory`. */
export interface XpHistory {
  expHistory: { expValue: number; accrualDateTime: string }[];
}
/** `projects.graph`. */
export interface ProjectGraph {
  nodes: {
    id: string;
    label: string;
    items: { id: string; code: string; handles: string[]; entityType: "PROJECT" | "COURSE"; entityId: number }[];
  }[];
  edges: { id: string; source: string; sourceHandle: string; target: string; targetHandle: string }[];
}
/**
 * `logtime` {from, to}: dates as YYYY-MM-DD, at most 53 weeks. One call reads one week, the one
 * holding `from`; call again with `from: next` until it is null. Cache the answers.
 */
export interface Logtime {
  /** Monday of the week. */
  week: string;
  /** School 21's average logtime for that week, in hours; null without data. */
  hours: number | null;
  next: string | null;
}
/** `feedback`: averages of what peers gave, without any reviewer. */
export interface Feedback {
  averageVerifierPunctuality: number | null;
  averageVerifierInterest: number | null;
  averageVerifierThoroughness: number | null;
  averageVerifierFriendliness: number | null;
}

const OWN_METHODS = new Set<string>(["profile", "projects", "points", "xpHistory", "skills", "coalition", "badges", "logtime", "feedback"] satisfies School21OwnMethod[]);

/** 21ID data of the signed-in student. A visitor (`null`) is refused as `unauthenticated`, without a call. */
export const api21 = <T = any>(method: Api21Method, session: Session | null, params: object = {}): Promise<T> =>
  session ? call<T>("21id", method, params, session) : unauthenticated();

/** School 21 data. Without a session only the all-students methods work. */
export function school21<T = any>(method: School21OwnMethod, session: Session | null, params?: object): Promise<T>;
export function school21<T = any>(method: School21AllMethod, session: Session | null, params?: object): Promise<T>;
export function school21<T = any>(method: string, session: Session | null, params: object = {}): Promise<T> {
  return !session && OWN_METHODS.has(method) ? unauthenticated() : call<T>("school21", method, params, session);
}

const bearer = (request: Request) => {
  const token = request.headers.get("authorization")?.replace(/^Bearer /, "");
  return token?.startsWith(SESSION_PREFIX) ? token : null;
};

const VISITOR = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The anonymous id `open().fetch` sends, per app and browser; null without one. The browser chooses
 * it: use it for drafts or counting, never as proof of anything.
 */
export function visitor(request: Request): string | null {
  const id = request.headers.get("x-21id-visitor");
  return id && VISITOR.test(id) ? id.toLowerCase() : null;
}

/** The signed-in student of a request, or null. Checked with 21ID, so revocation applies at once. */
export async function session(request: Request): Promise<Session | null> {
  const token = bearer(request);
  if (!token) return null;
  try {
    const user = await rpc<User>("call", { api: "21id", method: "me", params: {}, session: token });
    const screen = await device(request);
    return screen ? { token, user, device: screen } : { token, user };
  } catch (error) {
    if (error instanceof RpcError && ["invalid_session", "consent_required"].includes(error.code)) return null;
    throw error;
  }
}

/**
 * Sign-in route used by the client's `connect()`. Call it first in `fetch`;
 * it returns null for every other request.
 */
export async function handleSession(request: Request): Promise<Response | null> {
  if (new URL(request.url).pathname !== SESSION_PATH) return null;
  const headers = { "cache-control": "no-store" };
  if (request.method === "GET") return Response.json({ appId: env("TWENTYONE_APP_ID") }, { headers });
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const body = (await request.json().catch(() => null)) as { launch_data?: unknown; access_token?: unknown } | null;
  const params =
    typeof body?.launch_data === "string"
      ? { launch_data: body.launch_data }
      : typeof body?.access_token === "string"
        ? { access_token: body.access_token }
        : null;
  if (!params) return Response.json({ error: "launch_data or access_token required" }, { status: 400, headers });
  try {
    return Response.json(await rpc("session", params), { headers });
  } catch (error) {
    if (!(error instanceof RpcError)) throw error;
    return Response.json({ error: error.code }, { status: error.status >= 500 ? 502 : 401, headers });
  }
}

/** Secrets set with `21id secrets set`; they arrive as environment variables. */
export const secrets = {
  get: (name: string): string | undefined => env(name),
  require(name: string): string {
    const value = env(name);
    if (value === undefined) throw new Error(`Secret ${name} is not set: \`21id secrets set ${name}\``);
    return value;
  },
};

/** Shown by `21id logs`. Never log launch data or session tokens. */
export const log = {
  info: (...args: unknown[]) => console.log(...args),
  warn: (...args: unknown[]) => console.warn(...args),
  error: (...args: unknown[]) => console.error(...args),
};

export * from "./ai.ts";
