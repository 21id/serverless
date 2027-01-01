import { watch, type FSWatcher } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { verifyLaunch } from "@21id/app/server";
import { has } from "@21id/host/compatibility";
import { AppStore } from "@21id/host/store";
import { serveWidget } from "@21id/host/widgets";
import { COMPILED } from "./assets.ts";
import { build } from "./build.ts";
import { CliError, type Context } from "./context.ts";
import type { Project } from "./project.ts";
import { fakeAi, serverOnly } from "./fake-ai.ts";
import { fakeFiles } from "./fake-files.ts";
import { fakeMail } from "./fake-mail.ts";
import { fakeCall, fakeRedeem, student } from "./fakes.ts";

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

/** What the build itself writes, and what never goes into it. */
const UNWATCHED = /^(\.21id|\.git|node_modules|dist|data)([/\\]|$)|^21id\.lock\.json$/;

/** Name, size and change time of every watched file. */
async function snapshot(dir: string, prefix = ""): Promise<string> {
  let seen = "";
  for (const entry of await readdir(join(dir, prefix), { withFileTypes: true }).catch(() => [])) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (UNWATCHED.test(path)) continue;
    if (entry.isDirectory()) seen += await snapshot(dir, path);
    else {
      const stat = await lstat(join(dir, path)).catch(() => null);
      if (stat) seen += `${path}\0${stat.size}\0${stat.mtimeMs}\n`;
    }
  }
  return seen;
}

/** `optional`: the project's compatibility date opens the app without sign-in. */
const shell = (appUrl: string, name: string, optional: boolean) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>21ID dev: ${name}</title>
<style>:root{color-scheme:light dark}html,body{margin:0;height:100%;font:14px system-ui}body{display:flex;flex-direction:column}
header{display:flex;gap:12px;align-items:center;padding:8px 12px;border-bottom:1px solid #8884}
header{flex-wrap:wrap}header button{font:inherit}iframe{flex:1;border:0;width:100%}pre{margin:0;padding:12px;color:light-dark(#8f1f33,#ffc1c9);white-space:pre-wrap}</style></head>
<body><header><button id="close" title="Close">(x)</button><strong>${name}</strong><span>local dev, fake student</span><label title="Opens without sign-in, as on the coming platform"><input type="checkbox" id="next"> New 21ID</label></header>
<pre id="error" hidden></pre>
<iframe id="app" src="${appUrl}" sandbox="allow-scripts allow-same-origin allow-forms allow-popups" allow="" referrerpolicy="no-referrer"></iframe>
<script>
const frame = document.getElementById("app"), origin = ${JSON.stringify(appUrl)};
// Two generations of the portal: today's sends launch data at once, the new one only when asked.
const next = document.getElementById("next"), agreed = "agreed:" + ${JSON.stringify(name)};
// The project's compatibility date decides, until the box is ticked the other way.
const byDate = ${optional}, choice = "next:" + ${JSON.stringify(name)};
next.checked = (localStorage.getItem(choice) ?? (byDate ? "1" : "0")) === "1";
const tellServer = () => fetch("/__dev/generation", { method: "POST", body: next.checked ? "new" : "old" });
tellServer();
next.onchange = async () => {
  next.checked === byDate ? localStorage.removeItem(choice) : localStorage.setItem(choice, next.checked ? "1" : "0");
  localStorage.removeItem(agreed);
  await tellServer();
  frame.src = origin;
};
const send = (message) => frame.contentWindow.postMessage(message, origin);
const launchData = async () => (await (await fetch("/__dev/launch")).json()).data;
addEventListener("message", async (event) => {
  if (event.source !== frame.contentWindow || event.origin !== origin) return;
  const { type, url, id, resume, reason } = event.data || {};
  if (type === "21id:ready" || type === "21id:refresh-launch") {
    const theme = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    const opening = next.checked ? { protocol: 2 } : { data: await launchData() };
    send({ type: "21id:launch", ...opening, theme, lang: "en", safeArea: { top: 0, right: 0, bottom: 0, left: 0 } });
  } else if (type === "21id:sign-in" && next.checked) {
    const known = localStorage.getItem(agreed) === "1";
    const words = typeof reason === "string" ? "\\n\\nThe app says: " + reason.slice(0, 120) : "";
    if (!known && (resume || !confirm("Sign in to this app with 21ID?" + words)))
      return send({ type: "21id:sign-in-declined", id, code: resume ? "consent_needed" : "declined" });
    localStorage.setItem(agreed, "1");
    send({ type: "21id:signed-in", id, data: await launchData() });
  } else if (type === "21id:close") frame.remove();
  else if (type === "21id:open-link" && /^(https:|http:\\/\\/127\\.0\\.0\\.1:)/.test(url) && confirm("Open " + url + "?")) open(url, "_blank", "noopener,noreferrer");
});
document.getElementById("close").onclick = () => frame.remove();
new EventSource("/__dev/events").onmessage = (event) => {
  const { error } = JSON.parse(event.data), box = document.getElementById("error");
  box.hidden = !error; box.textContent = error || "";
  if (!error) frame.src = origin;
};
</script></body></html>`;

/** The main screen in miniature: every widget in each size, with demo data or your server's. */
const widgetPage = (appUrl: string, widgets: { key: string; title: { en: string }; sizes: string[]; refresh_seconds: number; data?: string; demo: unknown }[]) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>21ID dev: widgets</title>
<style>:root{color-scheme:light dark}body{font:14px system-ui;margin:16px}main{display:grid;grid-template-columns:repeat(auto-fill,170px);grid-auto-rows:170px;gap:16px;margin-top:16px}
section{border:1px solid #8886;border-radius:16px;overflow:hidden;position:relative}.wide,.large{grid-column:span 2}.large{grid-row:span 2}iframe{border:0;width:100%;height:100%}
output{position:absolute;right:8px;bottom:4px;font-size:11px;opacity:.7}</style></head>
<body><a href="/">App</a> <label><input type="checkbox" id="live"> Data from my server</label> <label><input type="checkbox" id="dark"> Dark</label><main></main>
<script type="application/json" id="widgets">${JSON.stringify(widgets).replaceAll("<", "\\u003c")}</script>
<script>
const widgets = JSON.parse(document.getElementById("widgets").textContent), live = document.getElementById("live"), dark = document.getElementById("dark");
function show(widget, size) {
  const box = document.createElement("section"), frame = document.createElement("iframe"), status = document.createElement("output");
  box.className = size; frame.title = widget.title.en; frame.setAttribute("sandbox", "allow-scripts"); frame.setAttribute("allow", "");
  let port, timer;
  const load = async () => {
    if (!live.checked || !widget.data) return port.postMessage({ type: "21id:widget-data", data: widget.demo, at: new Date().toISOString() });
    const answer = await (await fetch("/__dev/widget-data?key=" + widget.key)).json();
    port.postMessage(answer.error ? { type: "21id:widget-error", code: answer.error } : { type: "21id:widget-data", ...answer });
    status.textContent = answer.error || new Date().toLocaleTimeString();
  };
  addEventListener("message", (event) => {
    if (event.source !== frame.contentWindow || event.origin !== "null") return;
    if (event.data?.type === "21id:widget-unsupported") status.textContent = "This browser cannot run widgets. Use a current Chrome, Edge, Firefox or Safari.";
    if (event.data?.type === "21id:widget-gone") { port?.close(); clearInterval(timer); status.textContent = "The widget left its page"; }
    if (event.data?.type !== "21id:widget-ready" || port) return;
    const channel = new MessageChannel(); port = channel.port1;
    port.onmessage = ({ data }) => { if (data?.type === "21id:widget-refresh") void load(); if (data?.type === "21id:widget-open") status.textContent = "open " + (data.path || "/"); };
    frame.contentWindow.postMessage({ type: "21id:widget-port" }, "*", [channel.port2]);
    port.postMessage({ type: "21id:widget-init", size, theme: dark.checked ? "dark" : "light", lang: "en", demo: !live.checked });
    void load();
    if (widget.refresh_seconds) timer = setInterval(load, widget.refresh_seconds * 1000);
  });
  frame.src = ${JSON.stringify(appUrl)} + "/_21id/widget/1/" + widget.key;
  box.append(frame, status); document.querySelector("main").append(box);
}
const all = () => { document.querySelector("main").replaceChildren(); for (const w of widgets) for (const size of w.sizes) show(w, size); };
live.onchange = dark.onchange = all; all();
new EventSource("/__dev/events").onmessage = () => location.reload();
</script></body></html>`;

/**
 * The hosted platform on your computer: a portal page that launches the app,
 * the app's static files and server, and a runtime with the real store and fake 21ID answers.
 */
export async function startDev(
  context: Context,
  project: Project,
  /** `watch`: false watches nothing; a function stands in for `fs.watch`. */
  options: { port: number; watch?: boolean | typeof watch },
): Promise<DevServer> {
  const { config, dir } = project;
  const appId = config.appId ?? DEV_APP_ID;
  const scopes = config.scopes ?? [];
  const store = new AppStore(join(dir, ".21id", "dev"), COMPILED ? { script: "__sql-process" } : {});
  const keys = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = { ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: "dev" };
  const rpcToken = token();
  const sessions = new Set<string>();
  const usedLaunches = new Set<string>();
  const listeners = new Set<ReadableStreamDefaultController>();
  const files = await fakeFiles(join(dir, ".21id", "dev", "files"));
  const mail = fakeMail((line) => context.err(line));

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
    // No sign-in here: files are for the app's server only.
    if (method === "call" && params.api === "files") return files.call(params.method, params.params ?? {});
    if (method === "call" && params.api === "screens" && params.method === "redeem") return fakeRedeem(params.params?.code);
    if (method === "call") {
      if (params.session !== null && !sessions.has(params.session)) throw new CliError("invalid_session", "Sign in again");
      if (params.api === "mail" && params.method === "invite") return mail(params.params ?? {}, params.session !== null);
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
      const ai = /^\/ai\/(chat\/completions|models)$/.exec(pathname)?.[1];
      if (ai) {
        const [own, session = ""] = (request.headers.get("authorization") ?? "").replace(/^Bearer /, "").split(".");
        if (own !== rpcToken) return serverOnly();
        return fakeAi(request, ai, sessions.has(session), scopes.includes("ai:use"));
      }
      if (pathname !== "/rpc" || request.headers.get("authorization") !== `Bearer ${rpcToken}`)
        return new Response(null, { status: 404 });
      try {
        const { method, params } = (await request.json()) as { method: string; params: any };
        return Response.json({ result: await rpc(method, params ?? {}) });
      } catch (error: any) {
        const status = typeof error?.status === "number" ? error.status : 400;
        return Response.json({ error: { code: error?.code ?? "failed", message: error?.message, retry_after: error?.retry_after, limit: error?.limit } }, { status });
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
    const runner = COMPILED ? ["__dev-runner"] : ["--no-env-file", "--no-install", join(import.meta.dir, "dev-runner.ts")];
    const next = Bun.spawn([process.execPath, ...runner, serverPath, appId], {
      cwd: join(dir, ".21id", "out"),
      env: {
        PATH: context.env.PATH,
        HOME: context.env.HOME,
        ...(await localSecrets(dir)),
        TWENTYONE_APP_ID: appId,
        TWENTYONE_RPC_URL: `${internalUrl}/rpc`,
        TWENTYONE_RPC_TOKEN: rpcToken,
        TWENTYONE_AI_URL: `${internalUrl}/ai`,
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
  /** The switch of the portal page. Today's platform drops every `x-21id-*` header of a browser. */
  const optional = has(config, "optional_sign_in");
  let newPortal = optional;
  const publicDir = join(dir, ".21id", "out", "public");

  const app = Bun.serve({
    hostname: "127.0.0.1",
    port: options.port ? options.port + 1 : 0,
    maxRequestBodySize: 1024 * 1024,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname.startsWith("/_21id/")) {
        return serveWidget(request, url.pathname, url.host, { ancestors: [portalUrl], version: () => join(dir, ".21id", "out") }, false);
      }
      if (url.pathname.startsWith("/api/")) {
        if (!childUrl) return new Response("The app server is not running", { status: 503 });
        const headers = new Headers(request.headers);
        for (const name of [...headers.keys()]) if (name.startsWith("x-21id-") && !(newPortal && name === "x-21id-visitor")) headers.delete(name);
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
      if (url.pathname === "/") return new Response(shell(appUrl, config.slug, optional), { headers: { "content-type": "text/html; charset=utf-8" } });
      if (url.pathname === "/widgets") return new Response(widgetPage(appUrl, (config.widgets ?? []) as any), { headers: { "content-type": "text/html; charset=utf-8" } });
      if (url.pathname === "/__dev/widget-data") {
        const widget = config.widgets?.find((w) => w.key === url.searchParams.get("key"));
        if (!widget?.data || !childUrl) return Response.json({ error: "widget_backend_failed" });
        const session = `21mini_${token()}`;
        sessions.add(session);
        try {
          const response = await fetch(childUrl + widget.data, { headers: { authorization: `Bearer ${session}`, "x-21id-widget": widget.key }, redirect: "manual", signal: AbortSignal.timeout(5000) });
          return Response.json(response.status === 200 ? { data: await response.json(), at: new Date().toISOString() } : { error: "widget_backend_failed" });
        } catch {
          return Response.json({ error: "widget_backend_failed" });
        } finally {
          sessions.delete(session);
        }
      }
      if (url.pathname === "/__dev/generation" && request.method === "POST") {
        newPortal = (await request.text()) === "new";
        return new Response(null, { status: 204 });
      }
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
  let built = "";
  /** `force` is false for watcher events, which also fire for changes made before it started (macOS). */
  const queue = (force: boolean) =>
    (building = building.then(async () => {
      try {
        const current = await snapshot(dir);
        if (!force && current === built) return;
        built = current;
        const result = await build(context, project);
        if (config.server) await startChild(join(result.dir, "server.js"));
        notify();
      } catch (error) {
        const message = error instanceof CliError && error.hint ? `${error.message}\n${error.hint}` : String((error as Error).message);
        context.err(`Build failed: ${message}`);
        notify(message);
      }
    }));
  const rebuild = () => queue(true);

  const closed = Promise.withResolvers<void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watcher: FSWatcher | undefined;
  let poll: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const look = () => {
    poll = setTimeout(async () => {
      await queue(false);
      if (!stopped) look();
    }, 500);
  };
  // Linux cannot watch a tree with a folder that may not be read. Comparing file times still works.
  const fallBack = (error: unknown) => {
    watcher?.close();
    watcher = undefined;
    if (poll || stopped) return;
    context.err(`Cannot watch every folder (${(error as Error).message}). Checking for changes twice a second instead.`);
    look();
  };
  if (options.watch !== false) {
    try {
      const start = typeof options.watch === "function" ? options.watch : watch;
      watcher = start(dir, { recursive: true }, (_, name) => {
        if (UNWATCHED.test(relative(dir, join(dir, String(name))))) return;
        clearTimeout(timer);
        timer = setTimeout(queue, 150, false);
      });
      watcher.on("error", fallBack);
    } catch (error) {
      fallBack(error);
    }
  }

  const stop = async () => {
    stopped = true;
    clearTimeout(timer);
    clearTimeout(poll);
    watcher?.close();
    await building;
    child?.kill();
    portal.stop(true);
    app.stop(true);
    internal.stop(true);
    files.stop();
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
