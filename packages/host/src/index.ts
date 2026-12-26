import { join } from "node:path";
import { errorResponse, RpcError } from "./errors.ts";
import { blockList, startEgress, type EgressOptions } from "./egress.ts";
import { bearer, forwardHeaders, readJsonBody, readLimited } from "./http.ts";
import { Releases } from "./releases.ts";
import { DOCS_ORIGIN, PORTAL_ORIGIN, retryPage, serveStatic, staticHeaders } from "./static.ts";
import { AppStore } from "./store.ts";
import { Supervisor, type Runner } from "./supervisor.ts";
import { ARCHIVE_LIMITS } from "./tar.ts";
import { webAppClient, type HostedApp, type WebApp } from "./webapp.ts";

export type { Runner } from "./supervisor.ts";
export type { HostedApp, WebApp } from "./webapp.ts";

const API_BODY = 1024 * 1024;
const API_RESPONSE = 5 * 1024 * 1024;
const RPC_BODY = 2 * 1024 * 1024;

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
  /** Where containers reach the internal and proxy listeners. */
  containerHost?: string;
  listen?: { public?: number; internal?: number; proxy?: number; hostname?: string };
  maxRunning?: number;
  idleMs?: number;
  apiTimeoutMs?: number;
  dbTimeoutMs?: number;
  requestsPerMinute?: number;
  egress?: Pick<EgressOptions, "resolve" | "dial" | "connectionsPerMinute" | "bytesPerMinute">;
  egressBlock?: string[];
  now?: () => number;
}

export async function startHost(options: HostOptions) {
  const appsDomain = options.appsDomain ?? "21app.uz";
  const deployHost = options.deployHost ?? `deploy.${appsDomain}`;
  const containerHost = options.containerHost ?? "host.internal";
  const hostname = options.listen?.hostname ?? "0.0.0.0";
  const now = options.now ?? Date.now;
  const docsOrigin = options.docsOrigin ?? DOCS_ORIGIN;
  const pageHeaders = staticHeaders(options.portalOrigin ?? PORTAL_ORIGIN);
  const web = webAppClient(options.webApp, options.runtimeToken);
  const releases = new Releases(options.dataDir, options.secretKey);
  const store = new AppStore(options.dataDir, { timeoutMs: options.dbTimeoutMs });
  const ports = { internal: 0, proxy: 0 };

  const supervisor = new Supervisor({
    runner: options.runner,
    maxRunning: options.maxRunning,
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
    const items = await web.apps();
    const nextApps = new Map(items.map((a) => [a.id, a]));
    const nextNames = new Map<string, string>();
    for (const app of items) {
      for (const domain of app.domains) nextNames.set(domain.toLowerCase(), app.id);
    }
    // Our own names are assigned last so a custom domain can never shadow them.
    for (const app of items) nextNames.set(`${app.slug}.${appsDomain}`, app.id);
    nextNames.delete(deployHost);
    for (const [id, app] of apps) {
      const next = nextApps.get(id);
      if (app.status !== "suspended" && (!next || next.status === "suspended")) void supervisor.stop(id);
    }
    apps = nextApps;
    names = nextNames;
    loaded = true;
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

  function lookup(host: string): HostedApp | undefined {
    const app = apps.get(names.get(host) ?? "");
    return app && app.status !== "suspended" ? app : undefined;
  }

  // Calls from the edge to an app's own server.
  const rates = new Map<string, { minute: number; count: number }>();
  const active = new Map<string, number>();
  const requests = new Map<string, { day: number; count: number }>();

  async function invoke(appId: string, path: string, init: { method: string; headers: Headers; body?: Uint8Array<ArrayBuffer> }, timeoutMs: number) {
    const dir = releases.activeDir(appId);
    if (!dir || !(await Bun.file(join(dir, "server.js")).exists())) throw new RpcError(404, "not_found", "This app has no server");
    return supervisor.with(appId, async (address) => {
      let response: Response;
      let body: Uint8Array<ArrayBuffer>;
      try {
        response = await fetch(`http://${address}${path}`, {
          method: init.method,
          headers: init.headers,
          body: init.method === "GET" || init.method === "HEAD" ? undefined : init.body,
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
          proxy: "",
          decompress: false,
        });
        body = await readLimited(response, API_RESPONSE);
      } catch (error) {
        if (error instanceof RpcError) throw new RpcError(502, "response_too_large", "The app answered with too much data");
        if ((error as Error).name === "TimeoutError") throw new RpcError(504, "timeout", "The app did not answer in time");
        throw new RpcError(502, "app_failed", "The app failed to answer");
      }
      const headers = forwardHeaders(response.headers);
      // A cookie for the parent domain would reach every other app.
      const cookies = headers.getSetCookie().filter((c) => !/;\s*domain\s*=/i.test(c));
      headers.delete("set-cookie");
      for (const cookie of cookies) headers.append("set-cookie", cookie);
      headers.set("x-content-type-options", "nosniff");
      const empty = response.status === 204 || response.status === 304 || init.method === "HEAD";
      return new Response(empty ? null : body, { status: response.status, headers });
    });
  }

  function allow(who: string, limit: number): boolean {
    const minute = Math.floor(now() / 60_000);
    let rate = rates.get(who);
    if (rate?.minute !== minute) {
      if (rates.size > 10_000) rates.clear();
      rates.set(who, (rate = { minute, count: 0 }));
    }
    return ++rate.count <= limit;
  }

  async function api(app: HostedApp, host: string, request: Request, url: URL, ip: string): Promise<Response> {
    // Caddy appends the address it saw, so the last entry cannot be forged.
    const client = request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() || ip;
    const limit = options.requestsPerMinute ?? 60;
    // A bearer value is chosen by the caller, so the address has a wider cap of its own.
    const session = request.headers.get("authorization");
    if (!allow(`${app.id} ${session ?? client}`, limit) || (session && !allow(`${app.id} ip ${client}`, limit * 10))) {
      throw new RpcError(429, "rate_limited", "Too many requests", { retry_after: 60 });
    }
    if ((active.get(app.id) ?? 0) >= 20) throw new RpcError(503, "busy", "The app is busy", { retry_after: 1 });
    active.set(app.id, (active.get(app.id) ?? 0) + 1);
    try {
      const body = await readLimited(request, API_BODY);
      const headers = forwardHeaders(request.headers);
      headers.set("host", host);
      headers.set("x-forwarded-host", host);
      headers.set("x-forwarded-proto", "https");
      headers.set("x-forwarded-for", client);
      const day = Math.floor(now() / 86_400_000);
      const used = requests.get(app.id);
      requests.set(app.id, { day, count: used?.day === day ? used.count + 1 : 1 });
      return await invoke(app.id, url.pathname + url.search, { method: request.method, headers, body }, options.apiTimeoutMs ?? 10_000);
    } finally {
      active.set(app.id, active.get(app.id)! - 1);
    }
  }

  // What an owner reads or undoes: shared by the CLI's deploy API and web-app's internal calls.
  async function inspect(appId: string, resource: "deployments" | "rollback" | "logs" | "usage", request: Request, url: URL): Promise<Response> {
    if (resource === "deployments") {
      const state = releases.state(appId);
      return Response.json({ items: state.versions.map((v) => ({ ...v, source: v.source === true, active: v.version === state.active })).reverse() });
    }
    if (resource === "rollback") {
      const { version } = await readJsonBody(request, 1024);
      if (version !== undefined && !Number.isInteger(version)) throw new RpcError(422, "invalid_params", "version must be a number");
      const active = releases.rollback(appId, version as number | undefined);
      await supervisor.stop(appId);
      return Response.json({ version: active });
    }
    if (resource === "logs") {
      const limit = Math.min(Math.max(Math.trunc(Number(url.searchParams.get("limit"))) || 1000, 1), 1000);
      return Response.json({ items: releases.logs(appId, Number(url.searchParams.get("after")) || 0, limit) });
    }
    const used = requests.get(appId);
    return Response.json({
      running: supervisor.isRunning(appId),
      ...store.sizes(appId),
      static_bytes: staticBytes(releases.activeDir(appId)),
      versions: releases.state(appId).versions.length,
      requests_today: used?.day === Math.floor(now() / 86_400_000) ? used.count : 0,
    });
  }

  /** The deploy API, readable by the docs studio's pages and no other website. */
  async function deployApi(request: Request, url: URL): Promise<Response> {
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
      : await deploy(request, url).catch(errorResponse);
    response.headers.set("vary", "Origin");
    if (allowed) {
      response.headers.set("access-control-allow-origin", docsOrigin);
      response.headers.set("access-control-expose-headers", "content-disposition, retry-after");
    }
    return response;
  }

  /** File listing, one file or everything of a kept version. Always an attachment: it is user content. */
  function versionFiles(appId: string, version: number, rest: string): Response {
    const attachment = (body: BodyInit, type: string, name: string) =>
      new Response(body, {
        headers: {
          "content-type": type,
          "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
        },
      });
    if (rest === "archive") return attachment(releases.download(appId, version), "application/gzip", `version-${version}.tar.gz`);
    if (rest === "files") return Response.json(releases.files(appId, version));
    let path: string;
    try {
      path = decodeURIComponent(rest.slice("files/".length));
    } catch {
      throw new RpcError(404, "not_found", "No such file");
    }
    return attachment(Bun.file(releases.file(appId, version, path)), "application/octet-stream", path.slice(path.lastIndexOf("/") + 1));
  }

  // Deploy API for the CLI and the docs studio.
  async function deploy(request: Request, url: URL): Promise<Response> {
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

    if (files) return versionFiles(appId, Number(files[2]), files[3]!);

    if (resource === "deployments" && method === "POST") {
      const version = releases.deploy(appId, await readLimited(request, ARCHIVE_LIMITS.archive), grant.user_id);
      await supervisor.stop(appId);
      await refresh().catch(() => {});
      const slug = apps.get(appId)?.slug;
      return Response.json(
        { version: version.version, created_at: version.created_at, size: version.size, active: true, url: slug ? `https://${slug}.${appsDomain}/` : null },
        { status: 201 },
      );
    }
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

  async function edge(request: Request, ip: string): Promise<Response> {
    const url = new URL(request.url);
    const host = (request.headers.get("host") ?? "").toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
    if (url.pathname.startsWith("/internal/")) {
      if (url.pathname === "/internal/ask" && request.method === "GET") {
        await started();
        const domain = url.searchParams.get("domain")?.toLowerCase() ?? "";
        return new Response(null, { status: domain === deployHost || lookup(domain) ? 200 : 404 });
      }
      if (url.pathname === "/internal/refresh" && request.method === "POST") {
        if (bearer(request) !== options.runtimeToken) throw new RpcError(401, "invalid_token", "Runtime token required");
        await refresh();
        return new Response(null, { status: 204 });
      }
      if (url.pathname === "/internal/traefik" && request.method === "GET") return Response.json(traefikConfig([...names.keys()], appsDomain));
      const owner = /^\/internal\/apps\/([0-9a-f-]{36})\/(deployments|rollback|logs|usage)$/.exec(url.pathname);
      if (owner) {
        if (!options.internalToken || bearer(request) !== options.internalToken) {
          throw new RpcError(401, "invalid_token", "Internal token required");
        }
        const [, appId = "", resource] = owner;
        if (request.method !== (resource === "rollback" ? "POST" : "GET")) throw new RpcError(405, "method_not_allowed", "Method not allowed");
        if (!apps.has(appId)) throw new RpcError(404, "not_found", "Unknown application");
        return inspect(appId, resource as Parameters<typeof inspect>[1], request, url);
      }
      throw new RpcError(404, "not_found", "Not found");
    }
    if (host === deployHost) {
      await booted;
      return deployApi(request, url);
    }
    const page = request.method === "GET" && (request.headers.get("accept")?.includes("text/html") ?? false);
    if (!(await started())) {
      if (page) return retryPage(pageHeaders);
      throw new RpcError(503, "starting", "The service is starting", { retry_after: 2 });
    }
    const app = lookup(host);
    if (!app || url.pathname === "/_21id" || url.pathname.startsWith("/_21id/")) return new Response("Not found", { status: 404 });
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
    const appId = supervisor.appOf(bearer(request));
    if (!appId) throw new RpcError(401, "invalid_token", "Unknown container token");
    const { pathname } = new URL(request.url);
    if (pathname === "/bundle" && request.method === "GET") {
      const dir = releases.activeDir(appId);
      if (!dir) throw new RpcError(404, "not_found", "Nothing is deployed");
      return new Response(Bun.file(join(dir, "server.js")));
    }
    if (request.method !== "POST") throw new RpcError(404, "not_found", "Not found");
    const body = await readJsonBody(request, RPC_BODY);
    if (pathname === "/log") {
      const entries = Array.isArray(body.entries) ? body.entries.slice(0, 100) : [];
      for (const entry of entries as { level?: unknown; message?: unknown }[]) {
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
      result = await store.call(appId, method, p);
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
  const internalServer = serve(options.listen?.internal ?? 80, RPC_BODY + 1, (request) => internal(request));
  ports.internal = internalServer.port!;
  const egress = await startEgress(
    {
      ...options.egress,
      blocked: blockList(options.egressBlock ?? []),
      authenticate: (token) => supervisor.appOf(token),
      log: (appId, host, allowed) => releases.log(appId, "egress", `${allowed ? "" : "blocked "}${host}`),
    },
    { port: options.listen?.proxy ?? 3128, hostname },
  );
  ports.proxy = egress.port;

  // Schedules: one run at a time per entry, 60 s each.
  const fired = new Map<string, number>();
  const busy = new Set<string>();
  async function tick(date = new Date(now())) {
    const minute = Math.floor(date.getTime() / 60_000);
    const runs: Promise<void>[] = [];
    for (const app of apps.values()) {
      if (app.status === "suspended") continue;
      releases.schedules(app.id).forEach((schedule, index) => {
        const key = `${app.id} ${index}`;
        if (!schedule.match.matches(date) || fired.get(key) === minute || busy.has(key)) return;
        fired.set(key, minute);
        busy.add(key);
        const headers = new Headers({ host: `${app.slug}.${appsDomain}`, "x-21id-schedule": schedule.cron });
        runs.push(
          invoke(app.id, schedule.path, { method: "POST", headers }, 60_000)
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
  release();
  await started();
  const timers = [
    setInterval(() => refresh().catch(warn("app list refresh")), 30_000),
    setInterval(() => supervisor.sweep().catch(warn("idle sweep")), 15_000),
    setInterval(() => tick().catch(warn("schedules")), 10_000),
  ];

  return {
    publicUrl: `http://127.0.0.1:${publicServer.port}`,
    internalUrl: `http://127.0.0.1:${internalServer.port}`,
    proxyUrl: `http://127.0.0.1:${egress.port}`,
    refresh,
    tick,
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

/** TLS passthrough for verified custom domains only, so no other route on the proxy can be taken over. */
function traefikConfig(names: string[], appsDomain: string) {
  const custom = names.filter((n) => /^[a-z0-9.-]+$/.test(n) && n !== appsDomain && !n.endsWith(`.${appsDomain}`)).sort();
  if (!custom.length) return {};
  return {
    tcp: {
      routers: {
        "21id-custom-domains": {
          entryPoints: ["websecure"],
          rule: custom.map((n) => `HostSNI(\`${n}\`)`).join(" || "),
          service: "21id-caddy@file",
          tls: { passthrough: true },
        },
      },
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
