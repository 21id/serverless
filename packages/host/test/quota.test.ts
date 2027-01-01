import { afterAll, expect, test } from "bun:test";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Releases } from "../src/releases.ts";
import { staticHeaders } from "../src/static.ts";
import { AppStore } from "../src/store.ts";
import { Supervisor } from "../src/supervisor.ts";
import { APP_A, APP_B, tempDir } from "./helpers.ts";

const dir = tempDir();
const store = new AppStore(dir.path);
afterAll(() => {
  store.close();
  dir.remove();
});

const MB = 1024 * 1024;

test("the limit given to an app holds, a full database can be cleaned, and a higher limit applies at once", async () => {
  const query = (sql: string, limit: number) => store.call(APP_A, "db.query", { sql, params: [] }, limit);
  await query("CREATE TABLE t (b BLOB)", MB);
  const fill = "INSERT INTO t VALUES (zeroblob(300000))";
  for (let i = 0; i < 3; i++) await query(fill, MB);
  await expect(query(fill, MB)).rejects.toMatchObject({ code: "quota_exceeded", message: "Database is full (1 MB)" });
  await query(fill, 2 * MB);
  await query("DELETE FROM t", MB);
  await query(fill, MB);
  // Pages the delete freed do not count as used, once they reach the main file.
  store.close();
  await Bun.sleep(100);
  const raw = new DatabaseSync(join(dir.path, APP_A, "db.sqlite"));
  raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  raw.close();
  const { db_bytes, db_used_bytes } = store.sizes(APP_A);
  expect(db_used_bytes!).toBeLessThan(db_bytes);
});

test("a reserved app keeps its place, and the others share the rest", async () => {
  const runner = { start: async () => ({ address: "x" }), stop: async () => {}, list: async () => [] };
  const server = Bun.serve({ port: 0, fetch: () => new Response("ok") });
  runner.start = async () => ({ address: `127.0.0.1:${server.port}` });
  const supervisor = new Supervisor({ runner, env: () => ({}), maxRunning: 3, reserved: () => [APP_A] });
  const tenant = { owner: "one", listed: true };
  for (const app of ["b", "c", "d"]) await supervisor.with(app, tenant, async () => {});
  // Same owner, two others running: the reserved app still gets in without stopping either.
  expect(supervisor.running).toBe(2);
  await supervisor.with(APP_A, tenant, async () => {});
  expect(supervisor.running).toBe(3);
  await supervisor.with(APP_B, tenant, async () => {});
  expect(supervisor.isRunning(APP_A)).toBe(true);
  expect(supervisor.running).toBe(3);
  // An older version runs beside the live one and stops with the app.
  await supervisor.with(`${APP_A}.2`, tenant, async () => {});
  await supervisor.stop(APP_A);
  expect(supervisor.isRunning(`${APP_A}.2`)).toBe(false);
  server.stop(true);
});

test("logs are read from where the reader stopped, across both files", async () => {
  const releases = new Releases(join(dir.path, "logs"), Buffer.alloc(32));
  for (let i = 0; i < 50; i++) releases.log(APP_A, "info", `line ${i}`);
  expect(releases.logs(APP_A, 47).map((e) => e.seq)).toEqual([48, 49, 50]);
  expect(releases.logs(APP_A, 0, 2).map((e) => e.seq)).toEqual([1, 2]);
  expect(releases.logs(APP_A, 50)).toEqual([]);
});

test("every Telegram in a browser may frame an app", () => {
  const csp = staticHeaders("https://app.21id.uz")["content-security-policy"];
  for (const name of ["web", "webk", "webz"]) expect(csp).toContain(`https://${name}.telegram.org`);
});
