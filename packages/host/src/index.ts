import { mkdirSync, statfsSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import { DEFAULT_DATE, has } from "./compatibility.ts";
import { errorResponse, RpcError } from "./errors.ts";
import { blockList, startEgress, type EgressOptions } from "./egress.ts";
import { bearer, forwardHeaders, readJsonBody, readLimited, sameSecret, visitorId } from "./http.ts";
import { addressKey, concurrency, gate, rateLimiter } from "./limits.ts";
import { PREVIEW_COOKIE, PREVIEW_PARAM, previewExpiry } from "./preview.ts";
import { erasedError, Releases } from "./releases.ts";
import { DOCS_ORIGIN, passOn, PORTAL_ORIGIN, retryPage, serveStatic, staticHeaders, TELEGRAM_ORIGINS } from "./static.ts";
import { LIMITS } from "./sql.ts";
import { AppStore, type Store } from "./store.ts";
import { Supervisor, type Runner } from "./supervisor.ts";
import { ARCHIVE_LIMITS } from "./tar.ts";
import { webAppClient, type HostedApp, type WebApp } from "./webapp.ts";
import { isDataPath, serveWidget, WIDGET_DATA_BYTES } from "./widgets.ts";

export type { Runner } from "./supervisor.ts";
export type { HostedApp, WebApp } from "./webapp.ts";

const API_BODY = 1024 * 1024;
const API_RESPONSE = 5 * 1024 * 1024;
const RPC_BODY = 2 * 1024 * 1024;
/** Images are at most 5 MB, which base64 makes a third longer. */
const AI_BODY = 8 * 1024 * 1024;
/** A streamed answer, counted from the start of the request. */
const STREAM_MS = 120_000;

export interface HostOptions {
  dataDir: string;
  /** 32 bytes, encrypts app secrets. */
  secretKey: Buffer;
  runtimeToken: string;
  /** For web-app's server to read and roll back an owner's app; without it those routes are closed. */
  internalToken?: string;
  webApp: WebApp;
  runner: Runner;
  appsDomain?: string;
  /** The only web origin, besides Telegram, that may frame apps. */
  portalOrigin?: string;
  /** The only web origin whose pages may call the deploy API (the docs studio). */
  docsOrigin?: string;
  deployHost?: string;
  /** Short name of our own app that answers on the apps domain itself. */
  directorySlug?: string;
  /** Where containers reach the internal and proxy listeners. */
  containerHost?: string;
  listen?: { public?: number; internal?: number; proxy?: number; hostname?: string };
  maxRunning?: number;
  idleMs?: number;
  apiTimeoutMs?: number;
  /** The whole time a text/event-stream answer may take. */
  streamTimeoutMs?: number;
  widgetTimeoutMs?: number;
  /** Extra certificate authority for external backends; tests only. */
  externalCa?: string;
  dbTimeoutMs?: number;
  requestsPerMinute?: number;
  rpcPerMinute?: number;
  deploysPerMinute?: number;
  /** Disk all apps of one owner may use. */
  ownerBytes?: number;
  /** Deploys are refused when the data volume has less than this free. */
  minFreeBytes?: number;
  /** The databases; by default processes of this host (development and tests). */
  store?: Store;
  /**
   * Addresses of the trusted reverse proxy. Set in production: only these may visit apps,
   * anyone else reaches the token-protected routes alone.
   */
  edgePeers?: () => Promise<string[]>;
  egress?: Pick<EgressOptions, "resolve" | "dial" | "connectionsPerMinute" | "bytesPerMinute">;
  egressBlock?: string[];
  /** Networks (CIDR) where a whole campus shares a few addresses: limits per address are stretched there. */
  campusNetworks?: string[];
  campusIpMultiplier?: number;
  now?: () => number;
}

export async function startHost(options: HostOptions) {
  const appsDomain = options.appsDomain ?? "21app.uz";
  const deployHost = options.deployHost ?? `deploy.${appsDomain}`;
  const containerHost = options.containerHost ?? "host.internal";
  const hostname = options.listen?.hostname ?? "0.0.0.0";
  const now = options.now ?? Date.now;
  const docsOrigin = options.docsOrigin ?? DOCS_ORIGIN;
  // The portal itself also runs inside Telegram, and every page above the frame is checked.
  const widgetAncestors = [
    options.portalOrigin ?? PORTAL_ORIGIN,
    `https://${appsDomain}`,
    ...TELEGRAM_ORIGINS,
  ];
  const pageHeaders = staticHeaders(options.portalOrigin ?? PORTAL_ORIGIN);
  const web = webAppClient(options.webApp, options.runtimeToken);
  const releases = new Releases(options.dataDir, options.secretKey);
  const store = options.store ?? new AppStore(options.dataDir, { timeoutMs: options.dbTimeoutMs });
  mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
  const ports = { internal: 0, proxy: 0 };

  const supervisor = new Supervisor({
    runner: options.runner,
    maxRunning: options.maxRunning,
    // Ordered by id, so the same apps keep their places when there are more than fit.
    reserved: () => [...apps.values()].filter((a) => a.listed && a.limits?.reserved).map((a) => a.id).sort(),
    idleMs: options.idleMs,
    now,
    env(appId, token) {
      const at = (port: number) => (port === 80 ? containerHost : `${containerHost}:${port}`);
      const proxy = `http://app:${token}@${containerHost}:${ports.proxy}`;
      return {
        ...releases.secrets(appId),
        TWENTYONE_APP_ID: appId,
        TWENTYONE_RPC_URL: `http://${at(ports.internal)}/rpc`,
        TWENTYONE_RPC_TOKEN: token,
        TWENTYONE_AI_URL: `http://${at(ports.internal)}/ai`,
        HTTP_PROXY: proxy,
        HTTPS_PROXY: proxy,
        NO_PROXY: containerHost,
      };
    },
  });

  // Application list from web-app.
  let apps = new Map<string, HostedApp>();
  let names = new Map<string, string>();
  let loaded = false;
  async function refresh() {
    // web-app may still list an erased app: the tombstone wins.
    const items = (await web.apps()).filter((a) => !releases.erased(a.id));
    const nextApps = new Map(items.map((a) => [a.id, a]));
    const nextNames = new Map<string, string>();
    for (const app of items) {
      for (const domain of app.domains) nextNames.set(domain.toLowerCase(), app.id);
    }
    // Our own names are assigned last so a custom domain can never shadow them.
    for (const app of items) nextNames.set(`${app.slug}.${appsDomain}`, app.id);
    nextNames.delete(deployHost);
    const directory = options.directorySlug && nextNames.get(`${options.directorySlug}.${appsDomain}`);
    // Never from a custom domain: only our configuration gives the apex away.
    if (directory) nextNames.set(appsDomain, directory);
    else nextNames.delete(appsDomain);
    for (const [id, app] of apps) {
      const next = nextApps.get(id);
      if (app.status !== "suspended" && (!next || next.status === "suspended")) void supervisor.stop(id);
    }
    apps = nextApps;
    names = nextNames;
    loaded = true;
    await Promise.all(items.map(report));
  }

  /** Tells web-app which release is live. Repeated by every refresh until it knows, so a lost message heals. */
  async function report(app: HostedApp) {
    // Absent: an older web-app that knows nothing of releases.
    if (app.release === undefined) return;
    const live = releases.active(app.id);
    if (!live) return;
    const { version, compatibility_date = DEFAULT_DATE, compatibility_flags = [] } = live;
    const known = app.release;
    if (known?.version === version && known.compatibility_date === compatibility_date && known.compatibility_flags?.join() === compatibility_flags.join()) return;
    const release = { version, compatibility_date, compatibility_flags };
    await web.release({ app_id: app.id, ...release }).then(() => void (app.release = release), warn(`release of ${app.id}`));
  }

  // Requests arriving during a restart wait: first for old containers to be removed, then for the app list.
  const warn = (what: string) => (error: unknown) => console.error(`${what} failed:`, (error as Error).message);
  let booted: Promise<unknown> | undefined;
  let loading: Promise<unknown> | undefined;
  async function started(): Promise<boolean> {
    await booted;
    if (!loaded) await (loading ??= refresh().catch(warn("app list refresh")).finally(() => (loading = undefined)));
    return loaded;
  }

  const tenant = (app: HostedApp) => ({ owner: app.owner, listed: app.listed, containers: app.limits?.containers });
  const dbLimit = (app: HostedApp | undefined) => (app?.limits?.db_mb ? app.limits.db_mb * 1024 * 1024 : LIMITS.dbBytes);

  const campus = blockList(options.campusNetworks ?? [], "CAMPUS_NETWORKS");
  /** How many times a limit per address is stretched for this one. */
  const scale = (address: string) =>
    isIP(address) && campus.check(address, isIP(address) === 6 ? "ipv6" : "ipv4") ? (options.campusIpMultiplier ?? 10) : 1;

  // Owners are warned once a day at most per app; web-app decides whether to message them.
  const warned = new Map<string, number>();
  async function checkQuota(app: HostedApp) {
    const day = Math.floor(now() / 86_400_000);
    if (warned.get(app.id) === day || releases.erased(app.id)) return;
    const { db_bytes, db_used_bytes = db_bytes } = await store.sizes(app.id);
    const limit = dbLimit(app);
    if (db_used_bytes < limit * 0.8) return;
    warned.set(app.id, day);
    releases.log(app.id, "warn", `quota_warning: the database is ${Math.round((db_used_bytes / limit) * 100)}% full (${Math.round(limit / 1024 / 1024)} MB)`);
    await web.quota({ app_id: app.id, used_bytes: db_used_bytes, limit_bytes: limit }).catch((error) => {
      warned.delete(app.id);
      throw error;
    });
  }
  const checkQuotas = async () => {
    for (const app of apps.values()) await checkQuota(app).catch(warn(`quota check of ${app.id}`));
  };

  function lookup(host: string): HostedApp | undefined {
    const app = apps.get(names.get(host) ?? "");
    return app && app.status !== "suspended" ? app : undefined;
  }

  // Calls from the edge to an app's own server.
  const allow = rateLimiter(now);
  const hold = concurrency();
  const requests = new Map<string, { day: number; count: number }>();

  interface Init {
    method: string;
    headers: Headers;
    body?: Uint8Array<ArrayBuffer>;
  }

  /** `stream` asks for the places of a long answer; without it every answer is read whole first. */
  async function invoke(app: HostedApp, path: string, init: Init, timeoutMs: number, stream?: () => () => void, version?: number) {
    // `version`: the one a screen was approved for; it runs beside the live one when they differ.
    const older = version !== undefined && version !== releases.state(app.id).active ? version : undefined;
    const dir = older === undefined ? releases.activeDir(app.id) : releases.versionDir(app.id, older);
    if (!dir || !(await Bun.file(join(dir, "server.js")).exists())) throw new RpcError(404, "not_found", "This app has no server");
    // Checked with nothing awaited before the container is asked for: an erase cannot slip in between.
    if (releases.erased(app.id)) throw new RpcError(404, "not_found", "Unknown application");
    const { address, release } = await supervisor.hold(older === undefined ? app.id : `${app.id}.${older}`, tenant(app));
    const began = Date.now();
    const abort = new AbortController();
    const late = (ms: number, then = () => {}) => setTimeout(() => (abort.abort(new DOMException("Too late", "TimeoutError")), then()), ms);
    let timer = late(timeoutMs);
    let live = false;
    try {
      let response: Response;
      let body: Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array>;
      try {
        response = await fetch(`http://${address}${path}`, {
          method: init.method,
          headers: init.headers,
          body: init.method === "GET" || init.method === "HEAD" ? undefined : init.body,
          redirect: "manual",
          signal: abort.signal,
          proxy: "",
          decompress: false,
        });
        if (stream && response.ok && response.body && init.method !== "HEAD" && /^text\/event-stream\b/i.test(response.headers.get("content-type") ?? "")) {
          const leave = stream();
          live = true;
          clearTimeout(timer);
          const end = () => {
            clearTimeout(timer);
            abort.abort();
            leave();
            release();
          };
          timer = late(Math.max((options.streamTimeoutMs ?? STREAM_MS) - (Date.now() - began), 0), end);
          body = passOn(response.body, API_RESPONSE, end);
        } else body = await readLimited(response, API_RESPONSE);
      } catch (error) {
        if (error instanceof RpcError) throw error.code === "too_large" ? new RpcError(502, "response_too_large", "The app answered with too much data") : error;
        if ((error as Error).name === "TimeoutError") throw new RpcError(504, "timeout", "The app did not answer in time");
        throw new RpcError(502, "app_failed", "The app failed to answer");
      }
      const headers = forwardHeaders(response.headers);
      // Apps share the site 21app.uz: only host-bound cookies cannot be planted by a neighbour.
      const cookies = headers.getSetCookie().filter((c) => c.startsWith("__Host-") && !c.startsWith(PREVIEW_COOKIE));
      headers.delete("set-cookie");
      for (const cookie of cookies) headers.append("set-cookie", cookie);
      headers.set("x-content-type-options", "nosniff");
      const empty = response.status === 204 || response.status === 304 || init.method === "HEAD";
      return new Response(empty ? null : body, { status: response.status, headers });
    } finally {
      if (!live) {
        clearTimeout(timer);
        abort.abort();
        release();
      }
    }
  }

  async function api(app: HostedApp, host: string, request: Request, url: URL, ip: string): Promise<Response> {
    // Caddy appends the address it saw, so the last entry cannot be forged.
    const client = request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() || ip;
    const limit = options.requestsPerMinute ?? 60;
    // A bearer value is chosen by the caller, so the address is checked first, with a wider cap.
    const session = request.headers.get("authorization");
    const address = `${app.id} ip ${addressKey(client)}`;
    const wide = limit * scale(client);
    if (!allow(address, session ? wide * 10 : wide) || (session && !allow(`${app.id} ${Bun.hash(session)}`, limit))) {
      throw new RpcError(429, "rate_limited", "Too many requests", { retry_after: 60 });
    }
    // Bodies and answers are buffered, so the total is capped as well as each app.
    const busy = new RpcError(503, "busy", "The app is busy", { retry_after: 1 });
    const own = hold(`api ${app.id}`, 20);
    if (!own) throw busy;
    const total = hold("api", 40);
    if (!total) {
      own();
      throw busy;
    }
    try {
      const body = await readLimited(request, API_BODY);
      const headers = forwardHeaders(request.headers);
      const live = releases.active(app.id);
      const visitor = has(live, "optional_sign_in") && visitorId(request.headers);
      if (visitor) headers.set("x-21id-visitor", visitor);
      // Neither the preview token nor a cookie a neighbour app could have set reaches the app.
      const cookies = (headers.get("cookie") ?? "")
        .split(/;\s*/)
        .filter((c) => c.startsWith("__Host-") && !c.startsWith(PREVIEW_COOKIE));
      if (cookies.length) headers.set("cookie", cookies.join("; "));
      else headers.delete("cookie");
      headers.set("host", host);
      headers.set("x-forwarded-host", host);
      headers.set("x-forwarded-proto", "https");
      headers.set("x-forwarded-for", client);
      const day = Math.floor(now() / 86_400_000);
      const used = requests.get(app.id);
      requests.set(app.id, { day, count: used?.day === day ? used.count + 1 : 1 });
      // Long answers have places of their own, so they never take those of ordinary calls.
      // Per address as well, so that one visitor cannot take every place of an app.
      const stream = () => {
        const theirs = hold(`stream ${app.id} ${addressKey(client)}`, Math.min(3 * scale(client), 10));
        const mine = theirs && hold(`stream ${app.id}`, 10);
        const all = mine && hold("stream", 40);
        if (all) return () => (theirs(), mine(), all());
        mine?.();
        theirs?.();
        throw busy;
      };
      const path = url.pathname + url.search;
      return await invoke(app, path, { method: request.method, headers, body }, options.apiTimeoutMs ?? 10_000, has(live, "streaming_answers") ? stream : undefined);
    } finally {
      own();
      total();
    }
  }

  // One-time proxy passwords of calls to external backends, so the egress guard counts them for the app.
  const callers = new Map<string, string>();

  /** Data of one widget from the app's own server, with what web-app allows it and nothing else. */
  async function widgetData(app: HostedApp, body: Record<string, unknown>): Promise<unknown> {
    const { key, path, authorization, lang } = body;
    if (!isDataPath(path) || typeof key !== "string" || typeof authorization !== "string" || typeof lang !== "string") {
      throw new RpcError(422, "invalid_params", "Send key, path, authorization and lang");
    }
    const busy = new RpcError(503, "busy", "The app is busy", { retry_after: 2 });
    const own = hold(`widget ${app.id}`, 4);
    if (!own) throw busy;
    const total = hold("widget", 12);
    if (!total) {
      own();
      throw busy;
    }
    const failed = new RpcError(502, "widget_backend_failed", "The widget's server did not answer with data");
    const headers = new Headers({ accept: "application/json", "accept-language": lang, authorization, "x-21id-widget": key });
    const timeout = options.widgetTimeoutMs ?? 5_000;
    try {
      const response = app.external
        ? await external(app, path, headers, timeout)
        : await (headers.set("host", `${app.slug}.${appsDomain}`), invoke(app, path, { method: "GET", headers }, timeout));
      if (response.status !== 200) throw failed;
      const text = Buffer.from(await readLimited(response, WIDGET_DATA_BYTES)).toString("utf8");
      return JSON.parse(text);
    } catch (error) {
      if ((error as Error).name === "TimeoutError" || (error instanceof RpcError && error.code === "timeout")) {
        throw new RpcError(504, "widget_backend_timeout", "The widget's server did not answer in time");
      }
      if (error instanceof RpcError && error.code === "busy") throw error;
      throw failed;
    } finally {
      own();
      total();
    }
  }

  /** An app that runs elsewhere, reached through our own egress proxy: it refuses private addresses. */
  async function external(app: HostedApp, path: string, headers: Headers, timeout: number): Promise<Response> {
    const origin = URL.canParse(app.external!) ? new URL(app.external!) : undefined;
    if (!origin || origin.protocol !== "https:" || origin.port || origin.username || origin.password) {
      throw new RpcError(502, "widget_backend_failed", "The app has no usable address");
    }
    const token = crypto.randomUUID();
    callers.set(token, app.id);
    try {
      return await fetch(new URL(path, origin), {
        headers,
        redirect: "manual",
        keepalive: false,
        signal: AbortSignal.timeout(timeout),
        proxy: `http://app:${token}@127.0.0.1:${ports.proxy}`,
        ...(options.externalCa && { tls: { ca: options.externalCa } }),
      });
    } finally {
      callers.delete(token);
    }
  }

  const erasing = new Map<string, Promise<void>>();
  /**
   * Removes all data of an app, leaving a tombstone. Closes the app first, so that nothing can
   * write while files go. Safe to repeat: what a failure or a crash left is removed next time.
   */
  function erase(appId: string): Promise<void> {
    let running = erasing.get(appId);
    if (!running) erasing.set(appId, (running = wipe(appId).finally(() => erasing.delete(appId))));
    return running;
  }
  async function wipe(appId: string): Promise<void> {
    try {
      if (!releases.bury(appId)) return;
      // No more visitors, custom domains, schedules or widgets.
      apps.delete(appId);
      for (const [name, id] of names) if (id === appId) names.delete(name);
      requests.delete(appId);
      await supervisor.stop(appId);
      // The supervisor only logs a failed stop; here it must not pass for success.
      await options.runner.stop(appId);
      for (const other of await options.runner.list()) if (other.appId.startsWith(`${appId}.`)) await options.runner.stop(other.appId);
      await store.erase(appId);
      releases.remove(appId);
      releases.erasedFully(appId);
    } catch (error) {
      console.error(`erase of ${appId} failed:`, (error as Error).message);
      throw new RpcError(500, "erase_failed", "Not everything could be erased yet; repeat the request");
    }
  }

  // What an owner reads or undoes: shared by the CLI's deploy API and web-app's internal calls.
  async function inspect(appId: string, resource: "deployments" | "rollback" | "logs" | "usage", request: Request, url: URL): Promise<Response> {
    if (resource === "deployments") {
      const state = releases.state(appId);
      const ids = [...new Set(state.versions.map((v) => v.by))];
      // Without web-app the list still opens, with ids only.
      const names: Record<string, string> = ids.length ? await web.people(appId, ids).catch(() => ({})) : {};
      return Response.json({
        items: state.versions
          .map((v) => ({
            ...v,
            compatibility_date: v.compatibility_date ?? DEFAULT_DATE,
            compatibility_flags: v.compatibility_flags ?? [],
            by_name: names[v.by] ?? null,
            source: v.source === true,
            active: v.version === state.active,
          }))
          .reverse(),
      });
    }
    if (resource === "rollback") {
      const { version } = await readJsonBody(request, 1024);
      if (version !== undefined && !Number.isInteger(version)) throw new RpcError(422, "invalid_params", "version must be a number");
      const active = releases.rollback(appId, version as number | undefined);
      await supervisor.stop(appId);
      const app = apps.get(appId);
      if (app) await report(app);
      const { compatibility_date = DEFAULT_DATE } = releases.active(appId) ?? {};
      return Response.json({ version: active, compatibility_date });
    }
    if (resource === "logs") {
      const limit = Math.min(Math.max(Math.trunc(Number(url.searchParams.get("limit"))) || 1000, 1), 1000);
      return Response.json({ items: releases.logs(appId, Number(url.searchParams.get("after")) || 0, limit) });
    }
    const used = requests.get(appId);
    return Response.json({
      running: supervisor.isRunning(appId),
      ...(await store.sizes(appId)),
      db_limit_bytes: dbLimit(apps.get(appId)),
      static_bytes: staticBytes(releases.activeDir(appId)),
      versions: releases.state(appId).versions.length,
      requests_today: used?.day === Math.floor(now() / 86_400_000) ? used.count : 0,
    });
  }

  /** The deploy API, readable by the docs studio's pages and no other website. */
  async function deployApi(request: Request, url: URL, client: string): Promise<Response> {
    const allowed = request.headers.get("origin") === docsOrigin;
    const preflight = request.method === "OPTIONS" && allowed;
    const response = preflight
      ? new Response(null, {
          status: 204,
          headers: {
            "access-control-allow-methods": "GET, POST, PUT, DELETE",
            "access-control-allow-headers": "authorization, content-type",
            "access-control-max-age": "600",
          },
        })
      : await guardedDeploy(request, url, client).catch(errorResponse);
    response.headers.set("vary", "Origin");
    if (allowed) {
      response.headers.set("access-control-allow-origin", docsOrigin);
      response.headers.set("access-control-expose-headers", "content-disposition, retry-after");
    }
    return response;
  }

  /** File listing, one file or everything of a kept version. Always an attachment: it is user content. */
  async function versionFiles(appId: string, version: number, rest: string, client: string): Promise<Response> {
    const attachment = (body: BodyInit, type: string, name: string) =>
      new Response(body, {
        headers: {
          "content-type": type,
          "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
        },
      });
    if (rest === "archive") {
      // A whole version is read and compressed: one at a time, a few a minute.
      if (!allow(`archive ${addressKey(client)}`, 6 * scale(client))) {
        throw new RpcError(429, "rate_limited", "Too many downloads", { retry_after: 60 });
      }
      const done = hold("archive", 1);
      if (!done) throw new RpcError(503, "busy", "Another download is being prepared, try again", { retry_after: 2 });
      try {
        return attachment(await releases.download(appId, version), "application/gzip", `version-${version}.tar.gz`);
      } finally {
        done();
      }
    }
    if (rest === "files") return Response.json(releases.files(appId, version));
    let path: string;
    try {
      path = decodeURIComponent(rest.slice("files/".length));
    } catch {
      throw new RpcError(404, "not_found", "No such file");
    }
    return attachment(Bun.file(releases.file(appId, version, path)), "application/octet-stream", path.slice(path.lastIndexOf("/") + 1));
  }

  /** Limits apply before web-app is asked anything, so unsigned requests cost little. */
  async function guardedDeploy(request: Request, url: URL, client: string): Promise<Response> {
    if (!allow(`deploy ip ${addressKey(client)}`, (options.requestsPerMinute ?? 120) * scale(client))) {
      throw new RpcError(429, "rate_limited", "Too many requests", { retry_after: 60 });
    }
    if (bearer(request).length > 4096) throw new RpcError(401, "invalid_token", "Sign in with 21ID");
    const release = hold("deploy api", 16);
    if (!release) throw new RpcError(503, "busy", "The service is busy", { retry_after: 2 });
    try {
      return await deploy(request, url, client);
    } finally {
      release();
    }
  }

  /** One deploy of an app at a time and two overall: each holds its archive in memory. */
  async function publish(appId: string, request: Request, userId: string): Promise<Response> {
    const busy = new RpcError(429, "rate_limited", "A deploy is already running or there were too many", { retry_after: 30 });
    if (!allow(`publish ${appId}`, options.deploysPerMinute ?? 6)) throw busy;
    const own = hold(`publish ${appId}`, 1);
    if (!own) throw busy;
    const total = hold("publish", 2);
    try {
      if (!total) throw busy;
      const disk = statfsSync(options.dataDir);
      if (disk.bavail * disk.bsize < (options.minFreeBytes ?? 1024 ** 3)) {
        throw new RpcError(507, "storage_full", "The server is low on disk space; deploys are paused");
      }
      const owner = apps.get(appId)?.owner;
      let used = 0;
      for (const app of apps.values()) {
        if (app.id !== appId && app.owner !== owner) continue;
        const { db_bytes, kv_bytes } = await store.sizes(app.id);
        used += releases.diskBytes(app.id) + db_bytes + kv_bytes;
      }
      const allowed = options.ownerBytes ?? 500 * 1024 * 1024;
      // Old versions of this app make room before a deploy is refused; the list is fresh, so pins are known.
      if (used > allowed && (await refresh().then(() => apps.has(appId), () => false))) {
        const before = releases.diskBytes(appId);
        releases.makeRoom(appId, used - allowed, apps.get(appId)?.pinned_deployments ?? []);
        used -= before - releases.diskBytes(appId);
      }
      if (used > allowed) {
        throw new RpcError(413, "quota_exceeded", "Your applications use all the disk space allowed to one owner");
      }
      const archive = await readLimited(request, ARCHIVE_LIMITS.archive);
      if (releases.erased(appId)) throw erasedError();
      // Asked right before versions are removed: a widget approved a second ago is pinned too.
      const known = await refresh().then(() => apps.get(appId), () => undefined);
      const external = Boolean((known ?? apps.get(appId))?.external);
      const { version, widgets } = releases.deploy(appId, archive, userId, { pinned: known && (known.pinned_deployments ?? []), external });
      await supervisor.stop(appId);
      const unregistered = await web.widgets({ app_id: appId, deployment: version.version, widgets }).then(
        () => undefined,
        (error: Error) => error.message,
      );
      await refresh().catch(() => {});
      const slug = apps.get(appId)?.slug;
      return Response.json(
        { version: version.version, created_at: version.created_at, size: version.size, active: true, compatibility_date: version.compatibility_date, url: slug && !external ? `https://${slug}.${appsDomain}/` : null, widgets: widgets.map((w) => w.key), ...(widgets.length && unregistered && { widgets_error: unregistered }) },
        { status: 201 },
      );
    } finally {
      own();
      total?.();
    }
  }

  // Deploy API for the CLI and the docs studio.
  async function deploy(request: Request, url: URL, client: string): Promise<Response> {
    const files = /^\/v1\/apps\/([0-9a-f-]{36})\/deployments\/([1-9]\d{0,8})\/(archive|files(?:\/.+)?)$/.exec(url.pathname);
    const match = files
      ? ["", files[1]!, "files"]
      : /^\/v1\/apps\/([0-9a-f-]{36})\/(deployments|rollback|logs|api-logs|secrets|usage)(?:\/([^/]+))?$/.exec(url.pathname);
    if (!match) throw new RpcError(404, "not_found", "Not found");
    const [, appId = "", resource, name] = match;
    const method = request.method;
    // web-app decides per action who may do it and when a recent sign-in is needed.
    const action =
      resource === "secrets"
        ? method === "GET"
          ? "secrets.read"
          : "secrets.write"
        : resource === "rollback"
          ? "rollback"
          : resource === "deployments" && method === "POST"
            ? "deploy"
            : "read";
    const allowedMethods = name ? (resource === "secrets" ? ["PUT", "DELETE"] : []) : resource === "deployments" ? ["GET", "POST"] : resource === "rollback" ? ["POST"] : ["GET"];
    if (!allowedMethods.includes(method)) throw new RpcError(405, "method_not_allowed", "Method not allowed");
    const token = bearer(request);
    if (!token) throw new RpcError(401, "invalid_token", "Sign in with 21ID");
    const grant = await web.authorize(token, appId, action);
    if (grant.allowed !== true) throw new RpcError(403, "forbidden", "You cannot manage this application");
    if (releases.erased(appId)) throw erasedError();

    if (files) return versionFiles(appId, Number(files[2]), files[3]!, client);

    if (resource === "deployments" && method === "POST") return publish(appId, request, grant.user_id);
    if (resource === "deployments" || resource === "rollback" || resource === "logs" || resource === "usage") {
      return inspect(appId, resource, request, url);
    }
    if (resource === "api-logs") return Response.json(await web.apiLogs(appId));
    if (!name) return Response.json({ items: releases.secretNames(appId) });
    if (method === "PUT") releases.setSecret(appId, name, (await readJsonBody(request, 16_384)).value);
    else releases.deleteSecret(appId, name);
    await supervisor.stop(appId);
    return new Response(null, { status: 204 });
  }

  /** 5 seconds; a view is small, a picture at most 2 MB. Other paths than /api/ are the app's static files. */
  async function deviceCall(app: HostedApp, input: Record<string, unknown>): Promise<Response> {
    const path = typeof input.path === "string" ? input.path : "";
    const post = input.method === "POST";
    const url = new URL(path, "http://app.invalid");
    // Only a plain path of this app, never another host or a step outside it.
    if (!path.startsWith("/") || path.startsWith("//") || url.pathname + url.search !== path) throw new RpcError(422, "invalid_params", "Not a path of the app");
    const headers = new Headers(input.headers as Record<string, string>);
    const version = input.version ?? undefined;
    if (version !== undefined && !(Number.isInteger(version) && (version as number) > 0)) throw new RpcError(422, "invalid_params", "version must be a number");
    let response: Response;
    if (url.pathname.startsWith("/api/")) {
      response = await invoke(app, path, { method: post ? "POST" : "GET", headers, body: post ? new TextEncoder().encode(String(input.body ?? "")) : undefined } as Init, 5000, undefined, version as number | undefined);
    } else {
      const dir = version === undefined ? releases.activeDir(app.id) : releases.versionDir(app.id, version as number);
      if (post || !dir) throw new RpcError(404, "not_found", "No such file");
      response = await serveStatic(dir, new Request(url), url.pathname, pageHeaders);
    }
    const body = await readLimited(response, 2 * 1024 * 1024);
    return new Response(body, { status: response.status });
  }

  /** Routes of web-app and our own jobs; each needs its token. */
  async function privileged(request: Request, url: URL): Promise<Response | undefined> {
    const token = bearer(request);
    const requireToken = (expected: string | undefined, name: string) => {
      if (!expected || !sameSecret(token, expected)) throw new RpcError(401, "invalid_token", `${name} token required`);
    };
    if (url.pathname === "/internal/refresh" && request.method === "POST") {
      requireToken(options.runtimeToken, "Runtime");
      await refresh();
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/internal/domains" && request.method === "GET") {
      requireToken(options.internalToken, "Internal");
      await started();
      return Response.json({ items: [...names.keys()].filter((n) => n !== appsDomain && !n.endsWith(`.${appsDomain}`)) });
    }
    // The full shape of an id: anything else is not a path below the data folder.
    const whole = /^\/internal\/apps\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(url.pathname);
    if (whole && request.method === "DELETE") {
      requireToken(options.internalToken, "Internal");
      await booted;
      await erase(whole[1]!);
      return new Response(null, { status: 204 });
    }
    const widget = /^\/internal\/apps\/([0-9a-f-]{36})\/widget$/.exec(url.pathname);
    if (widget && request.method === "POST") {
      requireToken(options.internalToken, "Internal");
      await started();
      const app = apps.get(widget[1]!);
      if (!app || app.status === "suspended") throw new RpcError(404, "not_found", "Unknown application");
      return Response.json({ data: await widgetData(app, await readJsonBody(request, 16_384)) });
    }
    // 21ID calls a device app, or fetches its pictures, for a screen.
    const device = /^\/internal\/apps\/([0-9a-f-]{36})\/device$/.exec(url.pathname);
    if (device && request.method === "POST") {
      requireToken(options.internalToken, "Internal");
      await started();
      const app = apps.get(device[1]!);
      if (!app || app.status === "suspended") throw new RpcError(404, "not_found", "Unknown application");
      return deviceCall(app, await readJsonBody(request, 64 * 1024));
    }
    const owner = /^\/internal\/apps\/([0-9a-f-]{36})\/(deployments|rollback|logs|usage)$/.exec(url.pathname);
    if (!owner) return;
    requireToken(options.internalToken, "Internal");
    const [, appId = "", resource] = owner;
    if (request.method !== (resource === "rollback" ? "POST" : "GET")) throw new RpcError(405, "method_not_allowed", "Method not allowed");
    if (!apps.has(appId)) throw new RpcError(404, "not_found", "Unknown application");
    return inspect(appId, resource as Parameters<typeof inspect>[1], request, url);
  }

  /**
   * An app that is not listed is served only with a preview token from web-app: taken from
   * the launch address once, then kept in a cookie of this app alone.
   */
  function preview(app: HostedApp, request: Request, url: URL): Response | undefined {
    const offered = request.method === "GET" ? url.searchParams.get(PREVIEW_PARAM) : null;
    if (offered !== null) {
      const expires = previewExpiry(options.runtimeToken, app.id, offered, now());
      if (!expires) return new Response("Not found", { status: 404 });
      url.searchParams.delete(PREVIEW_PARAM);
      return new Response(null, {
        status: 302,
        headers: {
          location: url.pathname.replace(/^\/+/, "/") + url.search,
          // Partitioned: the app usually runs in the portal's frame, a third-party context.
          "set-cookie": `${PREVIEW_COOKIE}=${offered}; Path=/; Secure; HttpOnly; SameSite=None; Partitioned; Max-Age=${expires - Math.floor(now() / 1000)}`,
          "cache-control": "no-store",
        },
      });
    }
    const kept = (request.headers.get("cookie") ?? "").split(/;\s*/).find((c) => c.startsWith(`${PREVIEW_COOKIE}=`));
    if (!kept || !previewExpiry(options.runtimeToken, app.id, kept.slice(PREVIEW_COOKIE.length + 1), now())) {
      return new Response("Not found", { status: 404 });
    }
  }

  async function edge(request: Request, ip: string): Promise<Response> {
    const url = new URL(request.url);
    const host = (request.headers.get("host") ?? "").toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
    const fromProxy = !options.edgePeers || (await options.edgePeers()).includes(ip.replace(/^::ffff:/, ""));
    if (url.pathname.startsWith("/internal/")) {
      if (fromProxy && url.pathname === "/internal/ask" && request.method === "GET") {
        await started();
        const domain = url.searchParams.get("domain")?.toLowerCase() ?? "";
        return new Response(null, { status: domain === deployHost || lookup(domain) ? 200 : 404 });
      }
      return (await privileged(request, url)) ?? new Response("Not found", { status: 404 });
    }
    // App containers and other containers on our networks must come through the proxy too.
    if (!fromProxy) return new Response("Not found", { status: 404 });
    if (host === deployHost) {
      await booted;
      const client = request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() || ip;
      return deployApi(request, url, client);
    }
    const page = request.method === "GET" && (request.headers.get("accept")?.includes("text/html") ?? false);
    if (!(await started())) {
      if (page) return retryPage(pageHeaders);
      throw new RpcError(503, "starting", "The service is starting", { retry_after: 2 });
    }
    const app = lookup(host);
    if (!app) return new Response("Not found", { status: 404 });
    if (url.pathname === "/_21id" || url.pathname.startsWith("/_21id/")) {
      return serveWidget(request, url.pathname, (request.headers.get("host") ?? "").toLowerCase(), {
        ancestors: widgetAncestors,
        version(version, token) {
          const allowed = token
            ? Boolean(previewExpiry(options.runtimeToken, `${app.id}|widget`, token, now()))
            : app.widget_deployments?.includes(version);
          return allowed ? releases.versionDir(app.id, version) : null;
        },
      });
    }
    if (app.external) return new Response("Not found", { status: 404 });
    if (!app.listed) {
      const refused = preview(app, request, url);
      if (refused) return refused;
    }
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      try {
        return await api(app, host, request, url, ip);
      } catch (error) {
        // A page opened while the container is starting or busy retries by itself.
        if (page && error instanceof RpcError && error.status >= 502) return retryPage(pageHeaders);
        throw error;
      }
    }
    const dir = releases.activeDir(app.id);
    return dir ? serveStatic(dir, request, url.pathname, pageHeaders) : new Response("Nothing is deployed yet", { status: 404 });
  }

  // What containers may call. The app is always the one the token was issued to.
  async function internal(request: Request): Promise<Response> {
    const path = /^\/ai\/(chat\/completions|models)$/.exec(new URL(request.url).pathname)?.[1];
    if (path) return ai(request, path);
    const appId = supervisor.appOf(bearer(request));
    if (!appId) throw new RpcError(401, "invalid_token", "Unknown container token");
    // Checked before the body is read, so a flood costs no memory.
    const tooMany = new RpcError(429, "rate_limited", "Too many calls from this app", { retry_after: 1 });
    if (!allow(`rpc ${appId}`, options.rpcPerMinute ?? 1200)) throw tooMany;
    const release = hold(`rpc ${appId}`, 8);
    if (!release) throw tooMany;
    try {
      return await serveContainer(appId, request);
    } finally {
      release();
    }
  }

  /**
   * The AI API for app servers, which cannot reach our public address. The key is the container's
   * own token and the student's session, so a session alone opens nothing here. web-app gets the
   * app from us, over the authenticated channel of the host; it decides the rest.
   */
  async function ai(request: Request, path: string): Promise<Response> {
    const [, token = "", session = ""] = /^([\w-]+)\.([\w-]+)$/.exec(bearer(request)) ?? [];
    const appId = supervisor.appOf(token);
    if (!appId) throw new RpcError(401, "invalid_token", "Use the apiKey of ai(me)");
    if (request.method !== (path === "models" ? "GET" : "POST")) throw new RpcError(405, "method_not_allowed", "Method not allowed");
    const tooMany = new RpcError(429, "rate_limited", "Too many calls from this app", { retry_after: 1 });
    if (!allow(`rpc ${appId}`, options.rpcPerMinute ?? 1200)) throw tooMany;
    const own = hold(`ai ${appId}`, 8);
    const total = own && hold("ai", 24);
    if (!total) {
      own?.();
      throw tooMany;
    }
    const abort = new AbortController();
    const timer = setTimeout(() => end(), (options.streamTimeoutMs ?? STREAM_MS) + 5_000);
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      abort.abort();
      own();
      total();
    };
    request.signal.addEventListener("abort", end);
    try {
      const body = request.method === "POST" ? await readLimited(request, AI_BODY) : undefined;
      const answer = await web.ai(path, appId, session, request.headers.get("21id-version"), body, abort.signal);
      const headers = new Headers({ "cache-control": "no-store" });
      for (const name of ["content-type", "retry-after", "21id-version"]) {
        const value = answer.headers.get(name);
        if (value) headers.set(name, value);
      }
      if (!answer.body) end();
      return new Response(answer.body && passOn(answer.body, API_RESPONSE, end), { status: answer.status, headers });
    } catch (error) {
      end();
      if (error instanceof RpcError) throw error;
      throw new RpcError(503, "ai_unavailable", "AI is unavailable", { retry_after: 10 });
    }
  }

  async function serveContainer(appId: string, request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/bundle" && request.method === "GET") {
      const version = supervisor.versionOf(bearer(request));
      const dir = version === undefined ? releases.activeDir(appId) : releases.versionDir(appId, version);
      if (!dir) throw new RpcError(404, "not_found", "Nothing is deployed");
      return new Response(Bun.file(join(dir, "server.js")));
    }
    if (request.method !== "POST") throw new RpcError(404, "not_found", "Not found");
    const body = await readJsonBody(request, RPC_BODY);
    if (pathname === "/log") {
      const entries = Array.isArray(body.entries) ? body.entries.slice(0, 100) : [];
      for (const entry of entries as { level?: unknown; message?: unknown }[]) {
        // Every line is a synchronous write on the thread that serves all apps.
        if (!allow(`log ${appId}`, 600)) break;
        releases.log(appId, String(entry?.level ?? "info"), String(entry?.message ?? ""));
      }
      return new Response(null, { status: 204 });
    }
    if (pathname !== "/rpc") throw new RpcError(404, "not_found", "Not found");
    const { method, params = {} } = body;
    if (typeof method !== "string" || typeof params !== "object" || params === null || Array.isArray(params)) {
      throw new RpcError(400, "invalid_params", "Send method and params");
    }
    const p = params as Record<string, unknown>;
    let result: unknown;
    if (method === "session") {
      const text = (v: unknown) => (typeof v === "string" ? v : undefined);
      result = await web.session({ app_id: appId, launch_data: text(p.launch_data), access_token: text(p.access_token) });
    } else if (method === "call") {
      result = await web.call({
        app_id: appId,
        session: typeof p.session === "string" ? p.session : null,
        api: String(p.api),
        method: String(p.method),
        params: p.params ?? {},
      });
    } else {
      // The body was read after the token was checked: the app may have been erased meanwhile.
      if (releases.erased(appId)) throw erasedError();
      const app = apps.get(appId);
      try {
        result = await store.call(appId, method, p, dbLimit(app));
      } catch (error) {
        if (error instanceof RpcError && error.code === "quota_exceeded") {
          // The developer reads it in the app's log; one line a minute is enough.
          if (allow(`quota ${appId}`, 1)) releases.log(appId, "error", `quota_exceeded: ${error.message} (${method})`);
          if (app) void checkQuota(app).catch(warn(`quota check of ${appId}`));
        }
        throw error;
      }
    }
    return Response.json({ result });
  }

  const serve = (port: number, limit: number, handler: (request: Request, ip: string) => Promise<Response>) =>
    Bun.serve({
      port,
      hostname,
      maxRequestBodySize: limit,
      idleTimeout: 90,
      fetch: (request, server) => handler(request, server.requestIP(request)?.address ?? "").catch(errorResponse),
    });

  let release!: () => void;
  booted = new Promise<void>((resolve) => (release = resolve));
  const publicServer = serve(options.listen?.public ?? 8080, ARCHIVE_LIMITS.archive + 1, edge);
  const internalServer = serve(options.listen?.internal ?? 80, AI_BODY + 1, (request) => internal(request));
  ports.internal = internalServer.port!;
  const egress = await startEgress(
    {
      ...options.egress,
      blocked: blockList(options.egressBlock ?? []),
      authenticate: (token) => supervisor.appOf(token) ?? callers.get(token),
      log: (appId, host, allowed) => releases.log(appId, "egress", `${allowed ? "" : "blocked "}${host}`),
    },
    { port: options.listen?.proxy ?? 3128, hostname },
  );
  ports.proxy = egress.port;

  // Schedules: one run at a time per entry, 60 s each.
  const fired = new Map<string, number>();
  const busy = new Set<string>();
  // Schedules of all apps hold at most two containers, leaving the rest for visitors.
  const scheduled = gate(Math.min(2, options.maxRunning ?? 5));
  async function tick(date = new Date(now())) {
    const minute = Math.floor(date.getTime() / 60_000);
    const runs: Promise<void>[] = [];
    for (const app of apps.values()) {
      // Only reviewed, visible apps run unattended.
      if (app.status === "suspended" || !app.listed) continue;
      releases.schedules(app.id).forEach((schedule, index) => {
        const key = `${app.id} ${index}`;
        if (!schedule.match.matches(date) || fired.get(key) === minute || busy.has(key)) return;
        fired.set(key, minute);
        busy.add(key);
        const headers = new Headers({ host: `${app.slug}.${appsDomain}`, "x-21id-schedule": schedule.cron });
        runs.push(
          scheduled(() => invoke(app, schedule.path, { method: "POST", headers }, 60_000))
            .then((response) => {
              if (!response.ok) releases.log(app.id, "error", `schedule ${schedule.path} answered ${response.status}`);
            })
            .catch((error) => releases.log(app.id, "error", `schedule ${schedule.path}: ${error.message}`))
            .finally(() => busy.delete(key)),
        );
      });
    }
    await Promise.all(runs);
  }

  await supervisor.reset().catch(warn("runner reset"));
  // Erases cut short by a crash, also retried below in case the databases or Docker were not ready.
  const finishErasing = async () => {
    for (const appId of releases.unfinished()) await erase(appId).catch(() => {});
  };
  await finishErasing();
  release();
  await started();
  const timers = [
    setInterval(() => refresh().catch(warn("app list refresh")), 30_000),
    setInterval(() => supervisor.sweep().catch(warn("idle sweep")), 15_000),
    setInterval(() => tick().catch(warn("schedules")), 10_000),
    setInterval(() => finishErasing(), 60_000),
    setInterval(() => void checkQuotas(), 10 * 60_000),
  ];

  return {
    publicUrl: `http://127.0.0.1:${publicServer.port}`,
    internalUrl: `http://127.0.0.1:${internalServer.port}`,
    proxyUrl: `http://127.0.0.1:${egress.port}`,
    refresh,
    tick,
    checkQuotas,
    sweep: () => supervisor.sweep(),
    async stop() {
      timers.forEach(clearInterval);
      publicServer.stop(true);
      await Promise.all([...apps.keys()].map((id) => supervisor.stop(id)));
      internalServer.stop(true);
      egress.stop();
      store.close();
    },
  };
}

function staticBytes(versionDir: string | null): number {
  if (!versionDir) return 0;
  let total = 0;
  for (const name of new Bun.Glob("**/*").scanSync({ cwd: join(versionDir), dot: true })) {
    if (name.startsWith("public/")) total += Bun.file(join(versionDir, name)).size;
  }
  return total;
}
