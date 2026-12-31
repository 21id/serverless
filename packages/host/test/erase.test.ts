import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, symlinkSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { startHost, type HostedApp, type HostOptions, type Runner } from "../src/index.ts";
import { serveStore } from "../src/sql-server.ts";
import { remoteStore } from "../src/store-client.ts";
import { AppStore, type Store } from "../src/store.ts";
import { APP_A, APP_B, bundle, raw, tempDir } from "./helpers.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const hosted = (id: string, slug: string, domains: string[] = []): HostedApp => ({
  id, slug, status: "approved", hidden: false, listed: true, owner: slug, domains, pinned_deployments: [1], widget_deployments: [1],
});
const WIDGET = { key: "peers", title: { en: "Peers" }, description: { en: "Who" }, entry: "peers.html", sizes: ["small"], scopes: [], demo: { marker: "PERSONAL-demo" } };

/** Every file and folder below `root` whose path or content names the app or its data. */
function traces(root: string, ...needles: string[]): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, withFileTypes: true }).flatMap((entry) => {
    const path = join(entry.parentPath, entry.name);
    const text = path + (entry.isFile() ? readFileSync(path, "latin1") : "");
    return needles.some((needle) => text.includes(needle)) ? [path.slice(root.length + 1)] : [];
  });
}

async function setup(options: { dataDir?: string; store?: (data: string) => Store; stopFails?: () => boolean } = {}) {
  const temp = tempDir();
  const data = options.dataDir ?? join(temp.path, "data");
  const running = new Set<string>();
  const app = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
  const tokens = new Map<string, string>();
  const runner: Runner = {
    start: async ({ appId, env }) => (running.add(appId), tokens.set(appId, env.TWENTYONE_RPC_TOKEN!), { address: `127.0.0.1:${app.port}` }),
    stop: async (appId) => {
      if (options.stopFails?.()) throw new Error("docker is down");
      running.delete(appId);
    },
    list: async () => [...running].map((appId) => ({ appId })),
  };
  const apps = [hosted(APP_A, "erased-one", ["erased.example"]), hosted(APP_B, "kept-one")];
  const config: HostOptions = {
    dataDir: data,
    secretKey: Buffer.alloc(32, 7),
    runtimeToken: "runtime-token",
    internalToken: "internal-token",
    runner,
    store: options.store?.(data),
    deploysPerMinute: 1000,
    minFreeBytes: 0,
    listen: { public: 0, internal: 0, proxy: 0, hostname: "127.0.0.1" },
    webApp: {
      url: "http://web.test",
      async fetch(request) {
        const path = new URL(request.url).pathname.replace("/api/internal/mini", "");
        if (path === "/apps") return Response.json({ items: apps });
        if (path === "/widgets") return new Response(null, { status: 204 });
        return Response.json(path === "/authorize" ? { allowed: true, user_id: "PERSONAL-user" } : {});
      },
    },
  };
  let host = await startHost(config);
  const env = {
    data,
    running,
    tokens,
    get host() {
      return host;
    },
    restart: async () => {
      await host.stop();
      host = await startHost(config);
    },
    erase: (id: string = APP_A, token = "internal-token") =>
      fetch(`${host.publicUrl}/internal/apps/${id}`, { method: "DELETE", headers: { authorization: `Bearer ${token}` } }),
    deploy: (id: string = APP_A, body: BodyInit = archive(id) as BodyInit) =>
      fetch(`${host.publicUrl}/v1/apps/${id}/deployments`, { method: "POST", body, headers: { host: "deploy.21app.uz", authorization: "Bearer t" } }),
    manage: (path: string, init: RequestInit = {}, id = APP_A) =>
      fetch(`${host.publicUrl}/v1/apps/${id}/${path}`, { ...init, headers: { host: "deploy.21app.uz", authorization: "Bearer t" } }),
    visit: (name: string, path = "/") => fetch(host.publicUrl + path, { headers: { host: name } }),
    /** What a running container may call. */
    container: (id: string, path: string, body: unknown) =>
      fetch(host.internalUrl + path, { method: "POST", headers: { authorization: `Bearer ${tokens.get(id)}` }, body: JSON.stringify(body) }),
  };
  cleanups.push(async () => {
    await host.stop();
    app.stop(true);
    temp.remove();
  });
  return env;
}

const archive = (id: string) =>
  bundle(id, "// PERSONAL-server", { widgets: [WIDGET], schedules: [{ cron: "* * * * *", path: "/api/tick" }] }, [
    ["widgets/peers/peers.html", "<p>PERSONAL-widget</p>"],
    ["source/src/a.ts", "// PERSONAL-source"],
  ]);

/** An app with every kind of data: versions, a secret, a database, keys and logs, running. */
async function fill(env: Awaited<ReturnType<typeof setup>>, id: string) {
  expect((await env.deploy(id)).status).toBe(201);
  expect((await env.deploy(id)).status).toBe(201);
  expect((await env.manage("secrets/TOKEN", { method: "PUT", body: JSON.stringify({ value: "PERSONAL-secret" }) }, id)).status).toBe(204);
  const slug = id === APP_A ? "erased-one" : "kept-one";
  expect((await env.visit(`${slug}.21app.uz`, "/api/hello")).status).toBe(200);
  for (const [method, params] of [
    ["db.query", { sql: "CREATE TABLE IF NOT EXISTS t (v TEXT)" }],
    ["db.query", { sql: "INSERT INTO t VALUES (?)", params: ["PERSONAL-row"] }],
    ["kv.set", { key: "k", value: "PERSONAL-kv" }],
  ] as const) {
    expect((await env.container(id, "/rpc", { method, params })).status).toBe(200);
  }
  expect((await env.container(id, "/log", { entries: [{ level: "info", message: "PERSONAL-log" }] })).status).toBe(204);
}

describe("DELETE /internal/apps/{id}", () => {
  test("erases everything of one app, leaves the others and keeps only a tombstone", async () => {
    const env = await setup();
    await fill(env, APP_A);
    await fill(env, APP_B);
    const before = traces(join(env.data, APP_A), "PERSONAL").join();
    for (const kind of ["secrets.json", "db.sqlite", "kv.sqlite", "logs.jsonl", "server.js", "peers.html"]) expect(traces(join(env.data, APP_A), "").join()).toContain(kind);
    expect(before).not.toBe("");
    const otherFiles = traces(join(env.data, APP_B), "").sort();

    expect((await env.erase()).status).toBe(204);
    expect(env.running.has(APP_A)).toBe(false);
    expect(traces(env.data, APP_A, "erased-one")).toEqual([`_erased/${APP_A}`]);
    expect(Object.keys(JSON.parse(readFileSync(join(env.data, "_erased", APP_A), "utf8"))).sort()).toEqual(["at", "id"]);
    expect(traces(join(env.data, APP_B), "").sort()).toEqual(otherFiles);
    expect((await env.visit("kept-one.21app.uz", "/api/hello")).status).toBe(200);

    // web-app may still list it: the tombstone wins.
    await env.host.refresh();
    for (const name of ["erased-one.21app.uz", "erased.example"]) {
      expect((await env.visit(name)).status).toBe(404);
      expect((await env.visit(name, "/_21id/widget/1/peers")).status).toBe(404);
      expect((await env.visit("deploy.21app.uz", `/internal/ask?domain=${name}`)).status).toBe(404);
    }
    const domains = await fetch(`${env.host.publicUrl}/internal/domains`, { headers: { authorization: "Bearer internal-token" } });
    expect(await domains.json()).toEqual({ items: [] });
    expect((await env.container(APP_A, "/log", { entries: [{ message: "late" }] })).status).toBe(401);
    await env.host.tick(new Date());
    expect(env.running.has(APP_A)).toBe(false);
  });

  test("is idempotent, also for an app that never deployed, and survives a restart", async () => {
    const env = await setup();
    await fill(env, APP_A);
    expect((await env.erase()).status).toBe(204);
    const tombstone = readFileSync(join(env.data, "_erased", APP_A), "utf8");
    expect((await env.erase()).status).toBe(204);
    expect((await env.erase(APP_B)).status).toBe(204);
    await env.restart();
    expect((await env.erase()).status).toBe(204);
    expect(readFileSync(join(env.data, "_erased", APP_A), "utf8")).toBe(tombstone);
  });

  test("an old deploy token cannot bring the app back", async () => {
    const env = await setup();
    await fill(env, APP_A);
    await env.erase();
    for (const restart of [false, true]) {
      if (restart) await env.restart();
      for (const response of [
        await env.deploy(),
        await env.manage("secrets/TOKEN", { method: "PUT", body: JSON.stringify({ value: "x" }) }),
        await env.manage("rollback", { method: "POST", body: "{}" }),
        await env.manage("logs"),
      ]) {
        expect([response.status, ((await response.json()) as any).error.code]).toEqual([410, "app_erased"]);
      }
      expect(existsSync(join(env.data, APP_A))).toBe(false);
    }
  });

  test("a deploy that is still uploading when the erase runs publishes nothing", async () => {
    const env = await setup();
    await fill(env, APP_A);
    const rest = Promise.withResolvers<void>();
    const bytes = archive(APP_A);
    const body = new ReadableStream({
      async start(controller) {
        controller.enqueue(bytes.subarray(0, 100));
        await rest.promise;
        controller.enqueue(bytes.subarray(100));
        controller.close();
      },
    });
    const late = env.deploy(APP_A, body);
    await Bun.sleep(100);
    expect((await env.erase()).status).toBe(204);
    rest.resolve();
    expect((await late).status).toBe(410);
    expect(existsSync(join(env.data, APP_A))).toBe(false);
  });

  test.each(["the database", "the containers"])("a failure while erasing %s is reported, and the next call or start finishes", async (part) => {
    let broken = true;
    const env = await setup(
      part === "the database"
        ? {
            store: (data) => {
              const real = new AppStore(data);
              return { call: (...args) => real.call(...args), sizes: (id) => real.sizes(id), close: () => real.close(), erase: async (id) => (broken ? Promise.reject(new Error("sql is down")) : real.erase(id)) };
            },
          }
        : { stopFails: () => broken },
    );
    await fill(env, APP_A);
    const failed = await env.erase();
    expect([failed.status, ((await failed.json()) as any).error.code]).toEqual([500, "erase_failed"]);
    // Already closed to everyone, although data is left.
    expect((await env.visit("erased-one.21app.uz")).status).toBe(404);
    expect((await env.deploy()).status).toBe(410);
    expect(existsSync(join(env.data, APP_A))).toBe(true);

    broken = false;
    await env.restart();
    expect(traces(env.data, APP_A)).toEqual([`_erased/${APP_A}`]);
    expect((await env.erase()).status).toBe(204);
  });

  test("needs web-app's internal token and a real id", async () => {
    const env = await setup();
    await fill(env, APP_A);
    for (const token of ["", "runtime-token", "wrong"]) expect((await env.erase(APP_A, token)).status).toBe(401);
    for (const path of ["..%2F..", "..", "%2e%2e", "_erased", APP_A.replaceAll("-", "a"), "-".repeat(36), `${APP_A}%2F..`, `${APP_A}/..`]) {
      const answer = await raw(env.host.publicUrl, `DELETE /internal/apps/${path} HTTP/1.1\r\nhost: x\r\nauthorization: Bearer internal-token\r\nconnection: close\r\n\r\n`);
      expect(answer.split("\r\n")[0]).toMatch(/ (400|404|405) /);
    }
    expect(existsSync(join(env.data, APP_A, "db.sqlite"))).toBe(true);
    expect(existsSync(join(env.data, "_erased"))).toBe(false);
  });

  test("never follows a link out of the app's folder", async () => {
    const env = await setup();
    const outside = tempDir();
    cleanups.push(outside.remove);
    writeFileSync(join(outside.path, "precious"), "keep");
    await fill(env, APP_A);
    symlinkSync(outside.path, join(env.data, APP_A, "link"));
    rmSync(join(env.data, APP_B), { recursive: true, force: true });
    symlinkSync(outside.path, join(env.data, APP_B));
    expect((await env.erase(APP_A)).status).toBe(204);
    expect((await env.erase(APP_B)).status).toBe(204);
    expect(readdirSync(outside.path)).toEqual(["precious"]);
    expect(existsSync(join(env.data, APP_B))).toBe(false);
  });
});

test("the sql service erases its own copy and refuses late calls for it", async () => {
  const temp = tempDir();
  const store = new AppStore(join(temp.path, "db"));
  const socket = join(temp.path, "s.sock");
  const server = serveStore(socket, store);
  cleanups.push(() => (server.stop(true), store.close(), temp.remove()));
  const remote = remoteStore(socket);
  await remote.call(APP_A, "kv.set", { key: "k", value: "PERSONAL" });
  const running = remote.call(APP_A, "kv.set", { key: "j", value: "PERSONAL" }).catch(() => {});
  await remote.erase(APP_A);
  await running;
  await expect(remote.call(APP_A, "kv.set", { key: "k", value: "again" })).rejects.toMatchObject({ code: "app_erased" });
  expect(existsSync(join(temp.path, "db", APP_A))).toBe(false);
  await remote.erase(APP_A);
});
