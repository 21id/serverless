import { watch } from "node:fs";
import { join, relative, sep } from "node:path";
import { verifyLaunch } from "@21id/app/server";
import { AppStore } from "@21id/host/store";
import { build } from "./build.ts";
import { CliError, type Context } from "./context.ts";
import type { Project } from "./project.ts";
import { fakeCall, student } from "./fakes.ts";

/** Local data is kept under one id, so linking the project later keeps it. */
const DEV_APP_ID = "00000000-0000-0000-0000-000000000000";
const b64 = (data: string | ArrayBuffer) => Buffer.from(data as string).toString("base64url");
const token = () => b64(crypto.getRandomValues(new Uint8Array(32)).buffer);

export interface DevServer {
  portalUrl: string;
  appUrl: string;
  /** Rebuilds now; `watch` calls it for you. */
  rebuild(): Promise<void>;
  closed: Promise<void>;
  stop(): Promise<void>;
}

/** Secrets for local runs come from `.env` in the project, never from your shell. */
async function localSecrets(dir: string): Promise<Record<string, string>> {
  const file = Bun.file(join(dir, ".env"));
  const values: Record<string, string> = {};
  if (!(await file.exists())) return values;
  for (const line of (await file.text()).split("\n")) {
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line.trim());
    if (match && !/^(TWENTYONE_|BUN_|NODE_)/.test(match[1]!)) values[match[1]!] = match[2]!.replace(/^(["'])(.*)\1$/, "$2");
  }
  return values;
}

const shell = (appUrl: string, name: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>21ID dev: ${name}</title>
<style>:root{color-scheme:light dark}html,body{margin:0;height:100%;font:14px system-ui}body{display:flex;flex-direction:column}
header{display:flex;gap:12px;align-items:center;padding:8px 12px;border-bottom:1px solid #8884}
header button{font:inherit}iframe{flex:1;border:0;width:100%}pre{margin:0;padding:12px;color:#c00;white-space:pre-wrap}</style></head>
<body><header><button id="close" title="Close">(x)</button><strong>${name}</strong><span>local dev, fake student</span></header>
<pre id="error" hidden></pre>
<iframe id="app" src="${appUrl}" sandbox="allow-scripts allow-same-origin allow-forms allow-popups" allow="" referrerpolicy="no-referrer"></iframe>
<script>
const frame = document.getElementById("app"), origin = ${JSON.stringify(appUrl)};
addEventListener("message", async (event) => {
  if (event.source !== frame.contentWindow || event.origin !== origin) return;
  const { type, url } = event.data || {};
  if (type === "21id:ready" || type === "21id:refresh-launch") {
    const { data } = await (await fetch("/__dev/launch")).json();
    const theme = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    frame.contentWindow.postMessage({ type: "21id:launch", data, theme, lang: "en", safeArea: { top: 0, right: 0, bottom: 0, left: 0 } }, origin);
  } else if (type === "21id:close") frame.remove();
  else if (type === "21id:open-link" && /^https:/.test(url) && confirm("Open " + url + "?")) open(url, "_blank", "noopener,noreferrer");
});
document.getElementById("close").onclick = () => frame.remove();
new EventSource("/__dev/events").onmessage = (event) => {
  const { error } = JSON.parse(event.data), box = document.getElementById("error");
  box.hidden = !error; box.textContent = error || "";
  if (!error) frame.src = origin;
};
</script></body></html>`;

/**
 * The hosted platform on your computer: a portal page that launches the app,
 * the app's static files and server, and a runtime with the real store and fake 21ID answers.
 */
export async function startDev(
  context: Context,
  project: Project,
  options: { port: number; watch?: boolean },
): Promise<DevServer> {
  const { config, dir } = project;
  const appId = config.appId ?? DEV_APP_ID;
  const scopes = config.scopes ?? [];
  const store = new AppStore(join(dir, ".21id", "dev"));
  const keys = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = { ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: "dev" };
  const rpcToken = token();
  const sessions = new Set<string>();
  const usedLaunches = new Set<string>();
  const listeners = new Set<ReadableStreamDefaultController>();

  async function launchData(): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: "https://app.21id.uz", aud: appId, ...student(scopes), iat: now, exp: now + 300, jti: token() };
    const body = [{ alg: "EdDSA", kid: "dev", typ: "21id-launch+jwt" }, claims].map((p) => b64(JSON.stringify(p))).join(".");
    const signature = await crypto.subtle.sign({ name: "Ed25519" }, keys.privateKey, new TextEncoder().encode(body));
    return `${body}.${b64(signature)}`;
  }

  async function rpc(method: string, params: any): Promise<unknown> {
    if (method.startsWith("db.") || method.startsWith("kv.")) return store.call(DEV_APP_ID, method, params);
    if (method === "session") {
      if (params.launch_data !== undefined) {
        const claims = await verifyLaunch(params.launch_data, { appId, keys: [jwk] });
        if (usedLaunches.has(claims.jti)) throw new CliError("launch_reused", "This launch data was already used");
        usedLaunches.add(claims.jti);
      } else if (!params.access_token) throw new CliError("invalid_request", "launch_data or access_token required");
      const session = `21mini_${token()}`;
      sessions.add(session);
      return { session, expires_at: Math.floor(Date.now() / 1000) + 43200, user: student(scopes) };
    }
    if (method === "call") {
      if (params.session !== null && !sessions.has(params.session)) throw new CliError("invalid_session", "Sign in again");
      return fakeCall(params.api, params.method, params.session !== null, scopes, params.params ?? {});
    }
    throw new CliError("unknown_method", `Unknown runtime method ${method}`);
  }

  const internal = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/keys") return Response.json({ keys: [jwk] });
      if (pathname !== "/rpc" || request.headers.get("authorization") !== `Bearer ${rpcToken}`)
        return new Response(null, { status: 404 });
      try {
        const { method, params } = (await request.json()) as { method: string; params: any };
        return Response.json({ result: await rpc(method, params ?? {}) });
      } catch (error: any) {
        const status = typeof error?.status === "number" ? error.status : 400;
        return Response.json({ error: { code: error?.code ?? "failed", message: error?.message } }, { status });
      }
    },
  });
  const internalUrl = `http://127.0.0.1:${internal.port}`;

  let child: ReturnType<typeof Bun.spawn> | undefined;
  let childUrl: string | undefined;

  async function startChild(serverPath: string): Promise<void> {
    child?.kill();
    childUrl = undefined;
    const ready = Promise.withResolvers<number>();
    const next = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "dev-runner.ts"), serverPath, appId], {
      cwd: join(dir, ".21id", "out"),
      env: {
        PATH: context.env.PATH,
        HOME: context.env.HOME,
        ...(await localSecrets(dir)),
        TWENTYONE_APP_ID: appId,
        TWENTYONE_RPC_URL: `${internalUrl}/rpc`,
        TWENTYONE_RPC_TOKEN: rpcToken,
        TWENTYONE_LAUNCH_KEYS_URL: `${internalUrl}/keys`,
      },
      stdout: "inherit",
      stderr: "inherit",
      ipc: (message: { port: number }) => ready.resolve(message.port),
    });
    child = next;
    next.exited.then((code) => ready.reject(new CliError("server_crashed", `The app server exited with ${code}`)));
    childUrl = `http://127.0.0.1:${await ready.promise}`;
  }

  let portalUrl = "";
  const publicDir = join(dir, ".21id", "out", "public");

  const app = Bun.serve({
    hostname: "127.0.0.1",
    port: options.port ? options.port + 1 : 0,
    maxRequestBodySize: 1024 * 1024,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname.startsWith("/api/")) {
        if (!childUrl) return new Response("The app server is not running", { status: 503 });
        const headers = new Headers(request.headers);
        for (const name of [...headers.keys()]) if (name.startsWith("x-21id-")) headers.delete(name);
        return fetch(new URL(url.pathname + url.search, childUrl), {
          method: request.method,
          headers,
          body: request.body,
          redirect: "manual",
        });
      }
      let path: string;
      try {
        path = decodeURIComponent(url.pathname);
      } catch {
        return new Response(null, { status: 400 });
      }
      const target = join(publicDir, path.endsWith("/") ? `${path}index.html` : path);
      if (!target.startsWith(publicDir + sep)) return new Response(null, { status: 404 });
      let file = Bun.file(target);
      if (!(await file.exists())) file = Bun.file(join(publicDir, "index.html"));
      if (!(await file.exists())) return new Response("Not found", { status: 404 });
      const headers = { "cache-control": "no-store" };
      if (!file.name!.endsWith(".html")) return new Response(file, { headers });
      // Tells the SDK to trust this local portal instead of 21ID.
      const meta = `<meta name="21id-dev-portal" content="${portalUrl}">`;
      const html = await file.text();
      const marked = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, `$&${meta}`) : meta + html;
      return new Response(marked, { headers: { ...headers, "content-type": "text/html; charset=utf-8" } });
    },
  });
  const appUrl = `http://127.0.0.1:${app.port}`;

  const portal = Bun.serve({
    hostname: "127.0.0.1",
    port: options.port,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url);
      // Refuse other host names: a website must not reach the dev portal by DNS rebinding.
      if (url.origin !== portalUrl) return new Response(null, { status: 403 });
      if (url.pathname === "/") return new Response(shell(appUrl, config.slug), { headers: { "content-type": "text/html; charset=utf-8" } });
      if (url.pathname === "/__dev/launch") return Response.json({ data: await launchData() });
      if (url.pathname === "/__dev/events") {
        let own: ReadableStreamDefaultController;
        return new Response(
          new ReadableStream({
            start: (controller) => {
              listeners.add((own = controller));
              // Sends the headers at once, so the page knows it is connected.
              controller.enqueue(": connected\n\n");
            },
            cancel: () => void listeners.delete(own),
          }),
          { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } },
        );
      }
      return new Response(null, { status: 404 });
    },
  });
  portalUrl = `http://localhost:${portal.port}`;

  const notify = (error?: string) => {
    for (const listener of listeners) listener.enqueue(`data: ${JSON.stringify({ error })}\n\n`);
  };

  let building = Promise.resolve();
  const rebuild = () =>
    (building = building.then(async () => {
      try {
        const result = await build(context, project);
        if (config.server) await startChild(join(result.dir, "server.js"));
        notify();
      } catch (error) {
        const message = error instanceof CliError && error.hint ? `${error.message}\n${error.hint}` : String((error as Error).message);
        context.err(`Build failed: ${message}`);
        notify(message);
      }
    }));

  const closed = Promise.withResolvers<void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const watcher =
    options.watch === false
      ? undefined
      : watch(dir, { recursive: true }, (_, name) => {
          const path = relative(dir, join(dir, String(name)));
          // Skip what the build itself writes.
          if (/^(\.21id|\.git|node_modules|dist|data)([/\\]|$)/.test(path) || path === "21id.lock.json") return;
          clearTimeout(timer);
          timer = setTimeout(rebuild, 150);
        });

  const stop = async () => {
    clearTimeout(timer);
    watcher?.close();
    await building;
    child?.kill();
    portal.stop(true);
    app.stop(true);
    internal.stop(true);
    store.close();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    closed.resolve();
  };
  const onSignal = () => void stop();
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  await rebuild();
  return { portalUrl, appUrl, rebuild, stop, closed: closed.promise };
}
