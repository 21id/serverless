import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { startHost, type HostedApp, type Runner } from "../src/index.ts";
import { previewToken } from "../src/preview.ts";
import { APP_A, APP_B, bundle, raw, tempDir } from "./helpers.ts";

const BOOT = join(import.meta.dir, "../../runner/src/boot.js");
const dir = tempDir();
const ids = [APP_A, APP_B, ...[3, 4, 5, 6].map((n) => `${n}`.repeat(8) + "-1111-4111-8111-111111111111")];
const hosted: HostedApp[] = ids.map((id, i) => ({
  id,
  slug: `app${i}`,
  status: "approved",
  hidden: false,
  listed: true,
  owner: `owner${i}`,
  domains: i === 0 ? ["custom.example", "app1.21app.uz", "deploy.21app.uz"] : [],
}));

const SERVER = `
const rpc = async (method, params, token = process.env.TWENTYONE_RPC_TOKEN) => {
  const r = await fetch(process.env.TWENTYONE_RPC_URL, { method: "POST", headers: { authorization: "Bearer " + token }, body: JSON.stringify({ method, params }) });
  return { status: r.status, ...(await r.json()) };
};
export default {
  async fetch(request, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/api/echo") return Response.json({ ctx, headers: Object.fromEntries(request.headers), body: await request.text() });
    if (url.pathname === "/api/rpc") { const { method, params, token } = await request.json(); return Response.json(await rpc(method, params, token)); }
    if (url.pathname === "/api/env") return Response.json(process.env);
    if (url.pathname === "/api/slow") { await Bun.sleep(Number(url.searchParams.get("ms"))); return new Response("done"); }
    if (url.pathname === "/api/huge") return new Response("x".repeat(6 * 1024 * 1024));
    if (url.pathname === "/api/cookie") return new Response("", { headers: [["set-cookie", "a=1; Domain=21app.uz"], ["set-cookie", "b=2; Path=/"], ["set-cookie", "__Host-c=3; Path=/; Secure"], ["set-cookie", "__Host-21id-preview=x; Path=/; Secure"]] });
    if (url.pathname === "/api/job") { console.log("job \\x1b[2J ran", request.headers.get("x-21id-schedule")); await rpc("kv.set", { key: "ran", value: (await rpc("kv.get", { key: "ran" })).result.value + 1 }); await Bun.sleep(400); return new Response("ok"); }
    return new Response("v1");
  },
};`;

const processes = new Map<string, Bun.Subprocess>();
const tokens = new Map<string, string>();
const starts: string[] = [];
const runner: Runner = {
  async start({ appId, env }) {
    const port = 20000 + Math.floor(Math.random() * 30000);
    const tmp = join(dir.path, "tmp", `${appId}-${starts.length}`);
    mkdirSync(tmp, { recursive: true });
    starts.push(appId);
    tokens.set(appId, env.TWENTYONE_RPC_TOKEN!);
    const { HTTP_PROXY, HTTPS_PROXY, ...rest } = env;
    processes.set(
      appId,
      Bun.spawn([process.execPath, BOOT], {
        env: { ...rest, TWENTYONE_RPC_URL: host.internalUrl + "/rpc", TWENTYONE_PORT: String(port), TMPDIR: tmp },
        stdio: ["ignore", "inherit", "inherit"],
      }),
    );
    return { address: `127.0.0.1:${port}` };
  },
  async stop(appId) {
    processes.get(appId)?.kill();
    processes.delete(appId);
  },
  async list() {
    return [];
  },
};

let clock = Date.parse("2026-01-01T00:00:00Z");
let quotaDown = false;
let host: Awaited<ReturnType<typeof startHost>>;
const calls: { path: string; body: any }[] = [];

beforeAll(async () => {
  host = await startHost({
    dataDir: join(dir.path, "data"),
    secretKey: Buffer.alloc(32, 7),
    runtimeToken: "runtime-token",
    internalToken: "internal-token",
    runner,
    requestsPerMinute: 1000,
    deploysPerMinute: 1000,
    minFreeBytes: 0,
    now: () => clock,
    listen: { public: 0, internal: 0, proxy: 0, hostname: "127.0.0.1" },
    webApp: {
      url: "http://web.test",
      async fetch(request) {
        if (request.headers.get("authorization") !== "Bearer runtime-token") return new Response(null, { status: 401 });
        const path = new URL(request.url).pathname.replace("/api/internal/mini", "");
        const body = request.method === "POST" ? await request.json() : null;
        calls.push({ path, body });
        if (path === "/apps") return Response.json({ items: hosted });
        if (path === "/quota") return new Response(null, { status: quotaDown ? 503 : 204 });
        if (path === "/authorize") {
          if (body.access_token === "stale") return Response.json({ code: "recent_sign_in_required", detail: "Sign in again" }, { status: 428 });
          if (body.access_token === "expired") return Response.json({ detail: { code: "invalid_token", message: "Sign in" } }, { status: 401 });
          return Response.json({ allowed: body.access_token === "owner-" + body.app_id || body.access_token === "admin", user_id: "u1" });
        }
        if (path === "/call") return Response.json({ code: "school21_limited", detail: "Limit", retry_after: 3, limit: "app" }, { status: 429 });
        return Response.json({ session: "21mini_x", app: body.app_id });
      },
    },
  });
});
afterAll(async () => {
  await host.stop();
  dir.remove();
});

const get = (name: string, path: string, init: RequestInit = {}) =>
  fetch(host.publicUrl + path, { redirect: "manual", ...init, headers: { host: name, ...init.headers } });
const api = (app: number, path: string, init?: RequestInit) => get(`app${app}.21app.uz`, path, init);
const rpc = async (app: number, method: string, params: unknown, token?: string) =>
  (await api(app, "/api/rpc", { method: "POST", body: JSON.stringify({ method, params, token }) })).json() as Promise<any>;
const manage = (appId: string, path: string, init: RequestInit = {}, token = "owner-" + appId) =>
  get("deploy.21app.uz", `/v1/apps/${appId}/${path}`, { ...init, headers: { authorization: `Bearer ${token}` } });
const deploy = (appId: string, archive: Uint8Array, token?: string) => manage(appId, "deployments", { method: "POST", body: archive as BodyInit }, token);

test("deploy needs a manager of that very app", async () => {
  expect((await deploy(APP_B, bundle(APP_B), "owner-" + APP_A)).status).toBe(403);
  expect((await deploy(APP_A, bundle(APP_A), "expired")).status).toBe(401);
  expect((await get("deploy.21app.uz", `/v1/apps/${APP_A}/logs`)).status).toBe(401);
  expect((await deploy(APP_A, bundle(APP_B))).status).toBe(422);
  expect((await deploy(APP_A, bundle(APP_A, SERVER, { schedules: [{ cron: "* * * * *", path: "/etc" }] }))).status).toBe(422);
  const ok = await deploy(APP_A, bundle(APP_A, SERVER));
  expect(ok.status).toBe(201);
  expect(await ok.json()).toMatchObject({ version: 1, url: "https://app0.21app.uz/" });
  for (let i = 1; i < 6; i++) expect((await deploy(ids[i]!, bundle(ids[i]!, SERVER), "admin")).status).toBe(201);
});

test("each operation asks for its own action, and a 428 reaches the CLI", async () => {
  const cases: [string, string, string][] = [
    ["POST", "deployments", "deploy"],
    ["POST", "rollback", "rollback"],
    ["GET", "deployments", "read"],
    ["GET", "logs", "read"],
    ["GET", "api-logs", "read"],
    ["GET", "usage", "read"],
    ["GET", "secrets", "secrets.read"],
    ["PUT", "secrets/KEY", "secrets.write"],
    ["DELETE", "secrets/KEY", "secrets.write"],
  ];
  for (const [method, path, action] of cases) {
    const response = await manage(APP_A, path, { method }, "stale");
    expect(calls.findLast((c) => c.path === "/authorize")!.body.action).toBe(action);
    expect(response.status).toBe(428);
    expect(await response.json()).toEqual({ error: { code: "recent_sign_in_required", message: "Sign in again" } });
  }
});

test("static files are chosen by Host; our names beat custom domains", async () => {
  for (const name of ["app0.21app.uz", "APP0.21app.uz:443", "custom.example"]) {
    expect(await (await get(name, "/")).text()).toBe(`<h1>${APP_A}</h1>`);
  }
  expect(await (await get("app1.21app.uz", "/")).text()).toBe(`<h1>${APP_B}</h1>`);
  for (const name of ["evil.example", "21app.uz", "app0.21app.uz.evil.example", "nobody.21app.uz"]) {
    expect((await get(name, "/")).status).toBe(404);
  }
  expect((await get("app0.21app.uz", "/_21id/ready")).status).toBe(404);
  for (const path of ["/..%2f..%2fstate.json", "/%2e%2e/server.js", "/..%5cserver.js", "/server.js", "/%00"]) {
    expect((await api(0, path)).status).toBe(404);
  }
  expect((await api(0, "/some/page", { headers: { accept: "text/html" } })).status).toBe(200);
  const ask = (domain: string) => fetch(`${host.publicUrl}/internal/ask?domain=${domain}`).then((r) => r.status);
  expect([await ask("app0.21app.uz"), await ask("custom.example"), await ask("x.21app.uz"), await ask("21id.uz")]).toEqual([200, 200, 404, 404]);
  expect((await fetch(`${host.publicUrl}/internal/refresh`, { method: "POST" })).status).toBe(401);
});

test("custom domains are listed only with the internal token", async () => {
  const domains = (token: string) => fetch(`${host.publicUrl}/internal/domains`, { headers: { authorization: `Bearer ${token}` } });
  expect((await domains("")).status).toBe(401);
  expect((await domains("runtime-token")).status).toBe(401);
  expect(await (await domains("internal-token")).json()).toEqual({ items: ["custom.example"] });
  expect((await fetch(`${host.publicUrl}/internal/traefik`)).status).toBe(404);
});

test("spoofed forwarding and platform headers never reach the app", async () => {
  const response = await api(0, "/api/echo", {
    method: "POST",
    body: "hi",
    headers: { "x-21id-schedule": "* * * * *", "x-forwarded-host": "app1.21app.uz", connection: "x-secret", "x-secret": "1", "proxy-authorization": "x" },
  });
  const seen = (await response.json()) as any;
  expect(seen.ctx).toEqual({ appId: APP_A });
  expect(seen.body).toBe("hi");
  expect(seen.headers["x-forwarded-host"]).toBe("app0.21app.uz");
  for (const name of ["x-21id-schedule", "x-secret", "proxy-authorization"]) expect(seen.headers[name]).toBeUndefined();
});

test("request smuggling is not passed on", async () => {
  const smuggled = "GET /api/job HTTP/1.1\r\nHost: app0.21app.uz\r\n\r\n";
  for (const head of [
    "Content-Length: 4\r\nTransfer-Encoding: chunked",
    "Content-Length: 4\r\nContent-Length: 60",
    "Transfer-Encoding: chunked, identity",
  ]) {
    const answer = await raw(host.publicUrl, `POST /api/echo HTTP/1.1\r\nHost: app0.21app.uz\r\n${head}\r\n\r\n0\r\n\r\n${smuggled}`);
    expect(answer).not.toContain('"url"');
    expect(answer.match(/^HTTP\/1\.1 200/gm)?.length ?? 0).toBe(0);
  }
});

test("size, time, and cookie limits on the app API", async () => {
  expect((await api(0, "/api/echo", { method: "POST", body: "x".repeat(1024 * 1024 + 1) })).status).toBe(413);
  expect((await api(0, "/api/huge")).status).toBe(502);
  expect((await api(0, "/api/cookie")).headers.getSetCookie()).toEqual(["__Host-c=3; Path=/; Secure"]);
  const echo = await api(0, "/api/echo", { method: "POST", headers: { cookie: "planted=1; __Host-c=3; __Host-21id-preview=t" } });
  expect(((await echo.json()) as any).headers.cookie).toBe("__Host-c=3");
});

test("a container reaches only its own app, with only its own token", async () => {
  await rpc(0, "kv.set", { key: "k", value: "A" });
  await rpc(1, "kv.set", { key: "k", value: "B" });
  expect((await rpc(0, "kv.get", { key: "k" })).result).toEqual({ value: "A" });
  // Parameters naming another app are ignored.
  expect((await rpc(1, "kv.get", { key: "k", appId: APP_A, app_id: APP_A })).result).toEqual({ value: "B" });
  expect((await rpc(0, "session", { launch_data: "d", app_id: APP_B })).result.app).toBe(APP_A);
  expect((await rpc(0, "kv.get", { key: "k" }, "wrong")).status).toBe(401);
  expect((await rpc(0, "kv.get", { key: "k" }, "")).status).toBe(401);
  for (const path of ["/rpc", "/bundle"]) {
    expect((await fetch(host.internalUrl + path, { method: path === "/rpc" ? "POST" : "GET" })).status).toBe(401);
  }
  const limited = await rpc(0, "call", { api: "school21", method: "profile", params: {}, session: "s", app_id: APP_B });
  expect(limited.error).toEqual({ code: "school21_limited", message: "Limit", retry_after: 3, limit: "app" });
  expect(calls.findLast((c) => c.path === "/call")!.body.app_id).toBe(APP_A);
  const stale = tokens.get(APP_B)!;
  expect((await manage(APP_B, "secrets/KEY", { method: "DELETE" })).status).toBe(404);
  expect((await manage(APP_B, "rollback", { method: "POST" })).status).toBe(404);
  await deploy(APP_B, bundle(APP_B, SERVER));
  expect((await rpc(0, "kv.get", { key: "k" }, stale)).status).toBe(401);
});

test("secrets reach the app's environment and are never read back", async () => {
  for (const name of ["TWENTYONE_RPC_URL", "HTTP_PROXY", "NODE_OPTIONS", "BUN_X", "lower", "PATH"]) {
    expect((await manage(APP_A, `secrets/${name}`, { method: "PUT", body: JSON.stringify({ value: "x" }) })).status).toBe(422);
  }
  expect((await manage(APP_A, "secrets/API_KEY", { method: "PUT", body: JSON.stringify({ value: "s3cr3t" }) })).status).toBe(204);
  expect(((await (await api(0, "/api/env")).json()) as any).API_KEY).toBe("s3cr3t");
  expect(((await (await api(1, "/api/env")).json()) as any).API_KEY).toBeUndefined();
  const listed = await (await manage(APP_A, "secrets")).text();
  expect(listed).toContain("API_KEY");
  expect(listed).not.toContain("s3cr3t");
  expect(await Bun.file(join(dir.path, "data", APP_A, "secrets.json")).text()).not.toContain("s3cr3t");
});

test("at most five containers run; busy ones are never evicted", async () => {
  for (let i = 0; i < 6; i++) expect((await api(i, "/api/x")).status).toBe(200);
  expect(processes.size).toBeLessThanOrEqual(5);
  const slow = [0, 1, 2, 3, 4].map((i) => api(i, "/api/slow?ms=1500"));
  await Bun.sleep(700);
  const sixth = await api(5, "/api/x");
  expect(sixth.status).toBe(503);
  expect(sixth.headers.get("retry-after")).toBe("5");
  expect((await Promise.all(slow)).map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
  expect((await api(5, "/api/x")).status).toBe(200);
  expect(processes.size).toBeLessThanOrEqual(5);
});

test("idle containers stop after five minutes", async () => {
  await api(0, "/api/x");
  clock += 4 * 60_000;
  await host.sweep();
  expect(processes.has(APP_A)).toBe(true);
  clock += 61_000;
  await host.sweep();
  expect(processes.size).toBe(0);
});

test("a schedule never overlaps itself and logs are escaped", async () => {
  await deploy(APP_A, bundle(APP_A, SERVER, { schedules: [{ cron: "*/1 * * * *", path: "/api/job" }] }));
  await rpc(0, "kv.set", { key: "ran", value: 0 });
  const first = host.tick(new Date(clock));
  await host.tick(new Date(clock + 60_000));
  await first;
  await host.tick(new Date(clock)); // same minute again
  expect((await rpc(0, "kv.get", { key: "ran" })).result.value).toBe(1);
  await Bun.sleep(300);
  const logs = (await (await manage(APP_A, "logs")).json()) as any;
  const line = logs.items.find((e: any) => e.message.startsWith("job"));
  expect(line.message).toBe("job \\x1b[2J ran */1 * * * *");
});

test("rollback returns the earlier code and twenty versions are kept", async () => {
  await deploy(APP_A, bundle(APP_A, SERVER));
  await deploy(APP_A, bundle(APP_A, SERVER.replace('"v1"', '"v2"')));
  expect(await (await api(0, "/api/x")).text()).toBe("v2");
  expect((await manage(APP_A, "rollback", { method: "POST" })).status).toBe(200);
  expect(await (await api(0, "/api/x")).text()).toBe("v1");
  for (let i = 0; i < 21; i++) await deploy(APP_A, bundle(APP_A, SERVER));
  const { items } = (await (await manage(APP_A, "deployments")).json()) as any;
  expect(items).toHaveLength(20);
  expect(items[0].active).toBe(true);
  expect((await manage(APP_A, "rollback", { method: "POST", body: JSON.stringify({ version: 1 }) })).status).toBe(404);
  expect(await (await manage(APP_A, "usage")).json()).toMatchObject({ versions: 20 });
});

test("web-app reads and rolls back with its own internal token only", async () => {
  const internal = (path: string, token = "internal-token", init: RequestInit = {}) =>
    fetch(`${host.publicUrl}/internal/apps/${APP_A}/${path}`, { ...init, headers: { authorization: `Bearer ${token}` } });
  expect((await internal("logs", "runtime-token")).status).toBe(401);
  expect((await internal("logs", "owner-" + APP_A)).status).toBe(401);
  expect((await internal("secrets")).status).toBe(404);
  expect(((await (await internal("logs?limit=1")).json()) as any).items).toHaveLength(1);
  const { items } = (await (await internal("deployments")).json()) as any;
  const target = items[1].version;
  const rolled = await internal("rollback", "internal-token", { method: "POST", body: JSON.stringify({ version: target }) });
  expect(await rolled.json()).toMatchObject({ version: target });
  expect(await (await internal("usage")).json()).toMatchObject({ versions: 20 });
});

test("requests during a restart wait, and an app that cannot start gives a retrying page", async () => {
  const gate = Promise.withResolvers<{ appId: string }[]>();
  let fail = false;
  const port = 20000 + Math.floor(Math.random() * 30000);
  const restarted = startHost({
    dataDir: join(dir.path, "data"),
    secretKey: Buffer.alloc(32, 7),
    runtimeToken: "runtime-token",
    portalOrigin: "https://portal.example",
    listen: { public: port, internal: 0, proxy: 0, hostname: "127.0.0.1" },
    runner: { start: async () => Promise.reject(new Error("docker is down")), stop: async () => {}, list: () => gate.promise },
    webApp: { url: "http://web.test", fetch: () => (fail ? new Response(null, { status: 502 }) : Response.json({ items: hosted })) },
  });
  await Bun.sleep(50);
  let answered = false;
  const early = fetch(`http://127.0.0.1:${port}/`, { headers: { host: "app1.21app.uz", accept: "text/html" } }).then((r) => ((answered = true), r));
  await Bun.sleep(100);
  expect(answered).toBe(false);
  gate.resolve([]);
  const page = await early;
  expect(page.status).toBe(200);
  expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'self' https://portal.example https://web.telegram.org");
  const other = await restarted;
  const broken = await fetch(`http://127.0.0.1:${port}/api/x`, { headers: { host: "app1.21app.uz", accept: "text/html" } });
  expect(broken.status).toBe(503);
  expect(await broken.text()).toContain('http-equiv="refresh"');
  expect(broken.headers.get("content-security-policy")).toContain("https://portal.example");
  await other.stop();
});

test("a suspended app disappears", async () => {
  hosted[0]!.status = "suspended";
  await host.refresh();
  expect((await api(0, "/")).status).toBe(404);
  expect((await get("custom.example", "/")).status).toBe(404);
  await Bun.sleep(100);
  expect(processes.has(APP_A)).toBe(false);
});

test("an owner reads the source and public files of a version, and nothing else", async () => {
  const app = ids[5]!;
  const old = (await (await deploy(app, bundle(app))).json()) as { version: number };
  const next = (await (await deploy(app, bundle(app, "export default {}", {}, [["source/src/a b.ts", "const a = 1;"]]))).json()) as { version: number };
  const at = (version: number, rest: string, token?: string) => manage(app, `deployments/${version}/${rest}`, {}, token);

  const { items } = (await (await manage(app, "deployments")).json()) as { items: { version: number; source: boolean }[] };
  expect(items.slice(0, 2).map((v) => [v.version, v.source])).toEqual([[next.version, true], [old.version, false]]);
  expect(await (await at(next.version, "files")).json()).toEqual({
    version: next.version,
    source: true,
    items: [
      { path: "public/index.html", size: `<h1>${app}</h1>`.length },
      { path: "source/src/a b.ts", size: 12 },
    ],
  });
  const read = await at(next.version, "files/source/src/a%20b.ts");
  expect(await read.text()).toBe("const a = 1;");
  expect(read.headers.get("content-type")).toBe("application/octet-stream");
  expect(read.headers.get("content-disposition")).toStartWith("attachment");
  expect((await at(old.version, "files/public/index.html")).status).toBe(200);
  const { readArchive } = await import("../src/tar.ts");
  const all = readArchive(new Uint8Array(await (await at(next.version, "archive")).arrayBuffer()));
  expect([...all.keys()]).toEqual(["public/index.html", "source/src/a b.ts"]);

  // Source is never served to visitors.
  expect((await get("app5.21app.uz", "/src/a%20b.ts")).status).toBe(404);
  expect((await get("app5.21app.uz", "/source/src/a%20b.ts")).status).toBe(404);

  // Only the manager of this very app.
  for (const rest of ["files", "files/source/src/a%20b.ts", "archive"])
    expect((await at(next.version, rest, "owner-" + APP_A)).status).toBe(403);
  expect((await manage(APP_A, `deployments/${next.version + 40}/files`)).status).toBe(404);

  const base = `/v1/apps/${app}/deployments/${next.version}/files/`;
  for (const path of [
    "server.js",
    "manifest.json",
    "source/../server.js",
    "source/%2e%2e/server.js",
    "source%2F..%2Fserver.js",
    "source/..%2F..%2F..%2Fstate.json",
    "source/%5C..%5Cserver.js",
    "public/%00",
    "public/%zz",
    "/etc/passwd",
    "source/src",
  ]) {
    const answer = await raw(host.publicUrl, `GET ${base}${path} HTTP/1.1\r\nHost: deploy.21app.uz\r\nAuthorization: Bearer owner-${app}\r\nConnection: close\r\n\r\n`);
    expect([path, answer.split("\r\n")[0]]).toEqual([path, "HTTP/1.1 404 Not Found"]);
  }
  expect((await manage(APP_A, `deployments/${next.version}/files/source/%zz`)).status).toBe(404);
});

test("only the docs studio's pages may read the deploy API from a browser", async () => {
  const ask = (origin: string, init: RequestInit = {}) =>
    get("deploy.21app.uz", `/v1/apps/${APP_A}/deployments`, { ...init, headers: { origin, ...init.headers } });
  const preflight = await ask("https://docs.21id.uz", { method: "OPTIONS" });
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get("access-control-allow-origin")).toBe("https://docs.21id.uz");
  expect(preflight.headers.get("access-control-allow-headers")).toContain("authorization");
  const refused = await ask("https://docs.21id.uz");
  expect([refused.status, refused.headers.get("access-control-allow-origin")]).toEqual([401, "https://docs.21id.uz"]);
  for (const origin of ["https://evil.example", "https://app0.21app.uz", "null"]) {
    const other = await ask(origin, { method: "OPTIONS" });
    expect(other.ok).toBe(false);
    expect(other.headers.get("access-control-allow-origin")).toBeNull();
  }
});

test("an unlisted app is served only to holders of its preview token, and runs no schedules", async () => {
  const app = hosted[2]!;
  await deploy(app.id, bundle(app.id, SERVER, { schedules: [{ cron: "*/1 * * * *", path: "/api/job" }] }));
  app.listed = false;
  await host.refresh();
  await host.sweep();
  const before = starts.length;
  clock += 60_000;
  await host.tick(new Date(clock));
  expect(starts.length).toBe(before);

  for (const path of ["/", "/api/x"]) expect((await api(2, path)).status).toBe(404);
  const expires = Math.floor(clock / 1000) + 3600;
  for (const bad of [previewToken("runtime-token", APP_B, expires), previewToken("other", app.id, expires), previewToken("runtime-token", app.id, expires - 7200)]) {
    expect((await api(2, `/?21id_preview=${bad}`)).status).toBe(404);
    expect((await api(2, "/", { headers: { cookie: `__Host-21id-preview=${bad}` } })).status).toBe(404);
  }
  const token = previewToken("runtime-token", app.id, expires);
  const entry = await api(2, `/?21id_preview=${token}&x=1`);
  expect([entry.status, entry.headers.get("location")]).toEqual([302, "/?x=1"]);
  const cookie = entry.headers.getSetCookie()[0]!;
  expect(cookie).toStartWith(`__Host-21id-preview=${token}; Path=/; Secure; HttpOnly; SameSite=None; Partitioned`);
  expect((await api(2, "/", { headers: { cookie: `__Host-21id-preview=${token}` } })).status).toBe(200);
  app.listed = true;
  await host.refresh();
});

test("only the trusted proxy may visit apps; others reach token routes alone", async () => {
  let peers = ["10.9.9.9"];
  const guarded = await startHost({
    dataDir: join(dir.path, "data"),
    secretKey: Buffer.alloc(32, 7),
    runtimeToken: "runtime-token",
    internalToken: "internal-token",
    runner: { start: async () => Promise.reject(new Error("unused")), stop: async () => {}, list: async () => [] },
    listen: { public: 0, internal: 0, proxy: 0, hostname: "127.0.0.1" },
    webApp: { url: "http://web.test", fetch: () => Response.json({ items: hosted }) },
    edgePeers: async () => peers,
  });
  const ask = async (path: string, name = "app1.21app.uz", token = "") =>
    (await fetch(guarded.publicUrl + path, { headers: { host: name, authorization: `Bearer ${token}`, "x-forwarded-for": "1.2.3.4" } })).status;
  expect(await ask("/")).toBe(404);
  expect(await ask("/internal/ask?domain=app1.21app.uz")).toBe(404);
  expect(await ask(`/v1/apps/${APP_B}/logs`, "deploy.21app.uz", "owner-" + APP_B)).toBe(404);
  expect(await ask("/internal/domains", "21id-host", "internal-token")).toBe(200);
  peers = ["127.0.0.1"];
  expect(await ask("/internal/ask?domain=app1.21app.uz")).toBe(200);
  await guarded.stop();
});

test("a container's calls are capped in number, size and rate", async () => {
  await deploy(APP_B, bundle(APP_B, SERVER));
  await api(1, "/api/x");
  const post = (path: string, body: string) =>
    fetch(host.internalUrl + path, { method: "POST", headers: { authorization: `Bearer ${tokens.get(APP_B)}` }, body });
  expect((await post("/rpc", JSON.stringify({ method: "kv.get", params: { key: "k".repeat(3 * 1024 * 1024) } }))).status).toBe(413);

  // Eight calls hold their bodies open; the ninth is refused before its body is read.
  const release: (() => void)[] = [];
  const open = Array.from({ length: 8 }, () => {
    const body = new ReadableStream<Uint8Array>({ start: (c) => void (release.push(() => (c.enqueue(new TextEncoder().encode("{}")), c.close())), c.enqueue(new TextEncoder().encode(" "))) });
    return fetch(host.internalUrl + "/rpc", { method: "POST", headers: { authorization: `Bearer ${tokens.get(APP_B)}` }, body });
  });
  await Bun.sleep(200);
  expect((await post("/rpc", "{}")).status).toBe(429);
  release.forEach((end) => end());
  expect((await Promise.all(open)).map((r) => r.status)).toEqual(Array(8).fill(400));

  const entries = Array.from({ length: 100 }, (_, i) => ({ message: `flood ${i}` }));
  for (let i = 0; i < 8; i++) await post("/log", JSON.stringify({ entries }));
  const logs = (await (await manage(APP_B, "logs")).json()) as { items: { message: string }[] };
  expect(logs.items.filter((e) => e.message.startsWith("flood")).length).toBe(600);

  let status = 0;
  for (let i = 0; i < 1300 && status !== 429; i++) status = (await post("/log", "{}")).status;
  expect(status).toBe(429);
  clock += 60_000;
  expect((await post("/log", "{}")).status).toBe(204);
});

test("deploys are limited by owner quota, free disk and one at a time", async () => {
  const options = {
    dataDir: join(dir.path, "quota"),
    secretKey: Buffer.alloc(32, 7),
    runtimeToken: "runtime-token",
    runner,
    listen: { public: 0, internal: 0, proxy: 0, hostname: "127.0.0.1" },
    webApp: {
      url: "http://web.test",
      fetch: (r: Request) => Response.json(r.url.endsWith("/apps") ? { items: hosted } : { allowed: true, user_id: "u" }),
    },
  };
  const publish = async (url: string) =>
    (await fetch(`${url}/v1/apps/${APP_A}/deployments`, { method: "POST", headers: { host: "deploy.21app.uz", authorization: "Bearer t" }, body: bundle(APP_A) as BodyInit })).status;
  const full = await startHost({ ...options, ownerBytes: 10, minFreeBytes: 0 });
  expect([await publish(full.publicUrl), await publish(full.publicUrl)]).toEqual([201, 413]);
  await full.stop();
  const lowDisk = await startHost({ ...options, minFreeBytes: Number.MAX_SAFE_INTEGER, deploysPerMinute: 1 });
  expect([await publish(lowDisk.publicUrl), await publish(lowDisk.publicUrl)]).toEqual([507, 429]);
  await lowDisk.stop();
});

test("21ID calls a device app and reads its files, with the internal token only", async () => {
  const id = "7".repeat(8) + "-1111-4111-8111-111111111111";
  hosted.push({ ...hosted[2]!, id, slug: "screens", owner: "screens", domains: [] });
  await get("deploy.21app.uz", "/internal/refresh", { method: "POST", headers: { authorization: "Bearer runtime-token" } });
  expect((await deploy(id, bundle(id, SERVER), "admin")).status).toBe(201);
  const call = (body: object, token = "internal-token") =>
    get("deploy.21app.uz", `/internal/apps/${id}/device`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  const sent = await call({ path: "/api/echo", method: "POST", headers: { "x-21id-device": "signed" }, body: '{"view":"home"}' });
  const echo = (await sent.json()) as any;
  expect(echo.body).toBe('{"view":"home"}');
  expect(echo.headers["x-21id-device"]).toBe("signed");
  expect(await (await call({ path: "/index.html", method: "GET" })).text()).toBe(`<h1>${id}</h1>`);
  expect((await call({ path: "/api/echo", method: "POST" }, "runtime-token")).status).toBe(401);
  for (const path of ["//elsewhere.example/x", "/api/../index.html", "http://elsewhere.example/"]) expect((await call({ path })).status).toBe(422);
  expect((await call({ path: "/api/slow?ms=6000", method: "GET" })).status).toBe(504);
  expect((await call({ path: "/api/echo", method: "POST", body: "x".repeat(64 * 1024) })).status).toBe(413);
}, 15_000);

/** Apps of their own, whatever the earlier tests did to the first six. */
async function addApps(prefix: string, digits: string[], extra: Partial<HostedApp> = {}) {
  const added = digits.map((digit) => ({ ...hosted[2]!, id: `${digit.repeat(8)}-1111-4111-8111-111111111111`, slug: prefix + digit, owner: prefix + digit, status: "approved" as const, hidden: false, listed: true, domains: [], ...extra }));
  hosted.push(...added);
  await get("deploy.21app.uz", "/internal/refresh", { method: "POST", headers: { authorization: "Bearer runtime-token" } });
  for (const { id } of added) expect((await deploy(id, bundle(id, SERVER), "admin")).status).toBe(201);
  return added.map((app) => ({ id: app.id, name: `${app.slug}.21app.uz` }));
}

test("requests held open are capped for each app and for all together", async () => {
  clock += 60_000;
  const apps = await addApps("load", ["a", "b", "c"]);
  const ask = (app: number, path: string) => get(apps[app]!.name, path);
  for (const i of [0, 1, 2]) expect((await ask(i, "/api/x")).status).toBe(200);
  const slow = (app: number) => Array.from({ length: 20 }, () => ask(app, "/api/slow?ms=1500"));
  const first = slow(0);
  await Bun.sleep(300);
  expect((await ask(0, "/api/x")).status).toBe(503);
  const second = slow(1);
  await Bun.sleep(300);
  const over = await ask(2, "/api/x");
  expect([over.status, over.headers.get("retry-after")]).toEqual([503, "1"]);
  expect((await Promise.all([...first, ...second])).every((r) => r.status === 200)).toBe(true);
  expect((await ask(2, "/api/x")).status).toBe(200);
}, 15_000);

test("one archive is prepared at a time", async () => {
  clock += 60_000;
  const [app] = await addApps("big", ["e"]);
  // Noise does not compress away, so preparing the download outlasts the arrival of the second request.
  const noise = Array.from({ length: 60_000 }, () => crypto.randomUUID()).join("");
  const version = ((await (await deploy(app!.id, bundle(app!.id, undefined, {}, [["public/noise.txt", noise]]), "admin")).json()) as any).version;
  const ask = () => manage(app!.id, `deployments/${version}/archive`, {}, "admin");
  const both = await Promise.all([ask(), ask()]);
  expect(both.map((r) => r.status).sort()).toEqual([200, 503]);
}, 15_000);

test("a nearly full database is reported to web-app once a day, and again if the report failed", async () => {
  clock += 60_000;
  const [full] = await addApps("full", ["d"], { limits: { db_mb: 5 } });
  const query = async (sql: string) =>
    (await get(full!.name, "/api/rpc", { method: "POST", body: JSON.stringify({ method: "db.query", params: { sql, params: [] } }) })).json() as Promise<any>;
  await query("CREATE TABLE t (b BLOB)");
  let last: any;
  // Enough for SQLite to move its log into the main file, which is what gets measured.
  for (let i = 0; i < 20 && !last?.error; i++) last = await query("INSERT INTO t VALUES (zeroblob(500000))");
  expect(last.error.code).toBe("quota_exceeded");
  await Bun.sleep(100);
  const reports = () => calls.filter((c) => c.path === "/quota" && c.body.app_id === full!.id);
  expect(reports().length).toBe(1);
  expect(reports()[0]!.body.limit_bytes).toBe(5 * 1024 * 1024);
  const logs = (await (await manage(full!.id, "logs", {}, "admin")).json()) as { items: { message: string }[] };
  expect(logs.items.some((e) => e.message.startsWith("quota_exceeded:"))).toBe(true);
  await host.checkQuotas();
  expect(reports().length).toBe(1);
  clock += 86_400_000;
  quotaDown = true;
  await host.checkQuotas();
  quotaDown = false;
  await host.checkQuotas();
  await host.checkQuotas();
  expect(reports().length).toBe(3);
});
