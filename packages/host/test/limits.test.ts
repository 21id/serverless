// Regressions for the pre-launch security review: what one tenant must not be able to do.
import { afterAll, expect, test } from "bun:test";
import { join } from "node:path";
import { startEgress } from "../src/egress.ts";
import { addressKey, rateLimiter } from "../src/limits.ts";
import { previewToken } from "../src/preview.ts";
import { serveStore } from "../src/sql-server.ts";
import { remoteStore } from "../src/store-client.ts";
import { openDatabase } from "../src/sql.ts";
import { AppStore } from "../src/store.ts";
import { Supervisor } from "../src/supervisor.ts";
import { traefikConfig } from "../src/traefik-file.ts";
import { APP_A, APP_B, raw, tempDir } from "./helpers.ts";

const dir = tempDir();
afterAll(() => dir.remove());

const endless = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c) SELECT count(*) FROM c";
const sql = (store: { call: AppStore["call"] }, text: string, app = APP_A) => store.call(app, "db.query", { sql: text }) as Promise<any>;

function supervisor(maxRunning = 5, clock = { at: 0 }) {
  const gate = Promise.withResolvers<void>();
  const ready = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const instance = new Supervisor({
    runner: { start: async () => ({ address: `127.0.0.1:${ready.port}` }), stop: async () => {}, list: async () => [] },
    env: () => ({}),
    maxRunning,
    now: () => clock.at,
  });
  const hold = (app: string, owner: string, listed = true) => instance.with(app, { owner, listed }, () => gate.promise);
  return { instance, hold, clock, close: () => (gate.resolve(), ready.stop(true)) };
}

test("a readiness redirect is not followed", async () => {
  let reached = false;
  const internal = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => ((reached = true), new Response()) });
  const app = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.redirect(`http://127.0.0.1:${internal.port}/internal`, 302) });
  const instance = new Supervisor({
    runner: { start: async () => ({ address: `127.0.0.1:${app.port}` }), stop: async () => {}, list: async () => [] },
    env: () => ({}),
    readyMs: 300,
  });
  await expect(instance.with(APP_A, { owner: "o", listed: true }, async () => 1)).rejects.toMatchObject({ code: "app_failed" });
  expect(reached).toBe(false);
  app.stop(true);
  internal.stop(true);
});

test("one owner cannot hold every slot, and unlisted apps cannot take those of listed ones", async () => {
  const s = supervisor();
  const held = [s.hold("a1", "a"), s.hold("a2", "a")];
  await expect(s.hold("a3", "a")).rejects.toMatchObject({ code: "busy" });
  held.push(s.hold("d1", "d", false), s.hold("e1", "e", false));
  await expect(s.hold("d2", "d", false)).rejects.toMatchObject({ code: "busy" });
  await expect(s.hold("f1", "f", false)).rejects.toMatchObject({ code: "busy" });
  held.push(s.hold("b1", "b"));
  expect(s.instance.running).toBe(5);
  // A container busy without a pause for too long gives way.
  s.clock.at += 121_000;
  held.push(s.hold("c1", "c"));
  expect(s.instance.running).toBe(5);
  await Bun.sleep(100);
  s.close();
  await Promise.all(held);
});

test("a flood of new keys does not reset counted ones; IPv6 counts by /64", () => {
  const allow = rateLimiter(() => 0, 100);
  expect([allow("victim", 1), allow("victim", 1)]).toEqual([true, false]);
  for (let i = 0; i < 1000; i++) allow(`flood ${i}`, 1);
  expect(allow("victim", 1)).toBe(false);
  expect(addressKey("2a01:4f8:1:2:aaaa::1")).toBe(addressKey("2a01:4f8:1:2::ffff"));
  expect(addressKey("2a01:4f8:1:2::1")).not.toBe(addressKey("2a01:4f8:1:3::1"));
  expect(addressKey("::ffff:10.0.0.1")).not.toBe(addressKey("::ffff:10.0.0.2"));
});

test("one value cannot exhaust memory, and sorts stay in the process's memory rather than /tmp", async () => {
  const store = new AppStore(dir.path);
  for (const huge of ["SELECT length(randomblob(900000000))", "SELECT length(zeroblob(900000000))"]) {
    await expect(sql(store, huge)).rejects.toMatchObject({ code: "result_too_large" });
  }
  store.close();
  const db = openDatabase(join(dir.path, "temp.sqlite"));
  expect(db.prepare("PRAGMA temp_store").get()).toEqual({ temp_store: 2 } as never);
  db.close();
});

// The watchdog reads /proc.
test.skipIf(process.platform !== "linux")("a sort over the memory limit is killed", async () => {
  const store = new AppStore(dir.path, { maxRssBytes: 96 * 1024 * 1024, timeoutMs: 20_000 });
  const sort = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c LIMIT 200000) SELECT x FROM c ORDER BY hex(randomblob(2000))";
  await expect(sql(store, sort)).rejects.toMatchObject({ message: "The query used too much memory" });
  store.close();
}, 30_000);

test("an app's waiting database calls and query time are capped, without affecting others", async () => {
  const store = new AppStore(dir.path, { timeoutMs: 300, maxQueued: 2, msPerMinute: 250, now: () => 0 });
  const first = sql(store, endless);
  const second = sql(store, "SELECT 1");
  await expect(sql(store, "SELECT 1")).rejects.toMatchObject({ status: 429, code: "db_busy" });
  await expect(first).rejects.toMatchObject({ code: "db_timeout" });
  await expect(second).rejects.toMatchObject({ status: 429, extra: { retry_after: 60 } });
  expect((await sql(store, "SELECT 2 AS ok", APP_B)).rows).toEqual([{ ok: 2 }]);
  store.close();
});

test("the sql service answers the host over its socket, errors included", async () => {
  const store = new AppStore(dir.path);
  const socket = join(dir.path, "s");
  const server = serveStore(socket, store);
  const remote = remoteStore(socket);
  expect((await sql(remote, "SELECT 3 AS ok")).rows).toEqual([{ ok: 3 }]);
  await expect(sql(remote, "PRAGMA database_list")).rejects.toMatchObject({ status: 400, code: "sql_error" });
  expect((await remote.sizes(APP_A)).db_bytes).toBeGreaterThan(0);
  server.stop(true);
  store.close();
});

test("the sql container gets no secrets and no network", async () => {
  const compose = Bun.YAML.parse(await Bun.file(join(import.meta.dir, "../../../deploy/compose.yaml")).text()) as any;
  const { sql: service, host } = compose.services;
  expect(Object.keys(service.environment).sort()).toEqual(["DB_DIR", "SQL_SOCKET"]);
  expect(service.network_mode).toBe("none");
  expect(service.volumes).toEqual(["db:/db", "sql-socket:/run/21id"]);
  expect(host.environment.SQL_SOCKET).toBe(service.environment.SQL_SOCKET);
});

test("Traefik gets passthrough routes for developers' domains only, never for our zones", () => {
  const names = ["shop.example.com", "21id.uz", "app.21id.uz", "x.21app.uz", "a`) || HostSNI(`*", "*", 7, "localhost"];
  const config = traefikConfig(names, ["21id.uz", "21app.uz"]) as any;
  expect(Object.keys(config)).toEqual(["tcp"]);
  expect(config.tcp.routers["21id-custom-domains"]).toMatchObject({ rule: "HostSNI(`shop.example.com`)", service: "21id-caddy@file" });
  expect(traefikConfig(["21id.uz"], ["21id.uz"])).toEqual({});
});

test("one source address cannot take all proxy sockets", async () => {
  const egress = await startEgress({ authenticate: () => undefined, idleMs: 2000 }, { port: 0, hostname: "127.0.0.1" });
  const url = `http://127.0.0.1:${egress.port}`;
  const idle = Array.from({ length: 64 }, () => raw(url, "", 800));
  await Bun.sleep(200);
  expect(await raw(url, "GET http://example.com/ HTTP/1.1\r\n\r\n", 200)).toBe("");
  await Promise.all(idle);
  // The server notices the closed sockets a moment later.
  await Bun.sleep(300);
  expect(await raw(url, "GET http://example.com/ HTTP/1.1\r\n\r\n", 1000)).toStartWith("HTTP/1.1 407");
  egress.stop();
});

test("the preview token matches web-app's", () => {
  expect(previewToken("runtime-token", "a".repeat(8), 2000000000)).toBe("2000000000.8vwjWVVjVtVpCTdSK2w2ur7QCvWconVzTq9sl_mGxnY");
});
