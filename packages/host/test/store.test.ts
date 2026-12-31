import { afterAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AppStore } from "../src/store.ts";
import { APP_A, APP_B, tempDir } from "./helpers.ts";

const dir = tempDir();
const store = new AppStore(dir.path, { timeoutMs: 700 });
afterAll(() => (store.close(), dir.remove()));

const query = (sql: string, params?: unknown[], app = APP_A) => store.call(app, "db.query", { sql, params }) as Promise<any>;

test("parameterised queries, batches and migrations", async () => {
  const migrations = [
    {
      id: "1",
      sql: "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); CREATE TABLE log (n); -- trigger\nCREATE TRIGGER t AFTER INSERT ON notes BEGIN INSERT INTO log VALUES (CASE WHEN 1 THEN 1 END); END;",
    },
    { id: "2", sql: ["CREATE VIRTUAL TABLE search USING fts5(body)"] },
  ];
  expect(await store.call(APP_A, "db.migrate", { migrations })).toEqual({ applied: ["1", "2"] });
  expect(await store.call(APP_A, "db.migrate", { migrations })).toEqual({ applied: [] });
  expect(await query("INSERT INTO notes (body) VALUES (?)", ["a'; DROP TABLE notes; --"])).toMatchObject({ lastInsertRowid: 1 });
  expect((await query("SELECT body FROM notes")).rows).toEqual([{ body: "a'; DROP TABLE notes; --" }]);
  await query("INSERT INTO search VALUES ('hello')");
  expect((await query("SELECT body FROM search WHERE search MATCH 'hello'")).rows).toHaveLength(1);
  expect((await query("SELECT ? AS b", [{ $blob: "/w==" }])).rows).toEqual([{ b: { $blob: "/w==" } }]);
});

test("a failed batch changes nothing", async () => {
  await expect(
    store.call(APP_A, "db.batch", { statements: [{ sql: "DELETE FROM notes" }, { sql: "SELECT * FROM nope" }] }),
  ).rejects.toMatchObject({ code: "sql_error" });
  expect((await query("SELECT count(*) AS n FROM notes")).rows).toEqual([{ n: 1 }]);
});

test.each([
  "ATTACH DATABASE '/etc/passwd' AS x",
  "attach ':memory:' as x",
  "/* c */ DETACH main",
  "PRAGMA max_page_count = 999999999",
  "PRAGMA database_list",
  "SELECT * FROM pragma_database_list",
  "SELECT * FROM 'pragma_database_list'",
  'SELECT * FROM "PRAGMA_table_info"(\'notes\')',
  "VACUUM INTO '/tmp/copy.db'",
  "VACUUM",
  "BEGIN",
  "SAVEPOINT s",
  "SELECT load_extension('/tmp/x')",
  "SELECT 1; DROP TABLE notes",
  "SELECT 1; ATTACH ':memory:' AS x",
  "",
])("refuses %p", async (sql) => {
  await expect(query(sql)).rejects.toMatchObject({ status: 400 });
});

test("refused statements are refused inside migrations too", async () => {
  await expect(store.call(APP_A, "db.migrate", { migrations: [{ id: "x", sql: "CREATE TABLE z(a); PRAGMA user_version=1" }] })).rejects.toThrow();
  await expect(query("SELECT * FROM z")).rejects.toThrow("no such table");
});

describe("limits", () => {
  const endless = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c) SELECT count(*) FROM c";

  test("an endless query is killed and the next one runs", async () => {
    const first = query(endless);
    const second = query("SELECT 1 AS ok");
    await expect(first).rejects.toMatchObject({ code: "db_timeout" });
    expect((await second).rows).toEqual([{ ok: 1 }]);
  });

  test("too many rows or bytes", async () => {
    const rows = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c) SELECT x FROM c";
    await expect(query(rows)).rejects.toMatchObject({ code: "result_too_large" });
    await expect(query("SELECT hex(zeroblob(3000000)) AS a")).rejects.toMatchObject({ code: "result_too_large" });
  });

  test("database quota", async () => {
    await query("CREATE TABLE big (b)", [], APP_B);
    await expect(query("WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c LIMIT 10) INSERT INTO big SELECT zeroblob(6000000) FROM c", [], APP_B)).rejects.toMatchObject({ code: "quota_exceeded" });
  });
});

test("one app never sees another's data", async () => {
  await store.call(APP_A, "kv.set", { key: "who", value: "a" });
  expect(await store.call(APP_B, "kv.get", { key: "who" })).toEqual({ value: null });
  await expect(query("SELECT * FROM notes", [], APP_B)).rejects.toThrow("no such table");
  expect(() => store.call("../" + APP_A, "kv.get", { key: "who" })).toThrow();
});

test("KV lists, expires and has a quota", async () => {
  for (const key of ["p:1", "p:2", "p:3", "q"]) await store.call(APP_A, "kv.set", { key, value: { key } });
  expect(await store.call(APP_A, "kv.list", { prefix: "p:", limit: 2 })).toEqual({ keys: ["p:1", "p:2"], cursor: "p:2" });
  await store.call(APP_A, "kv.set", { key: "gone", value: 1, ttl: 0.01 });
  await Bun.sleep(30);
  expect(await store.call(APP_A, "kv.get", { key: "gone" })).toEqual({ value: null });
  const value = "x".repeat(1024 * 1000);
  for (let i = 0; i < 10; i++) await store.call(APP_A, "kv.set", { key: `big${i}`, value });
  await expect(store.call(APP_A, "kv.set", { key: "big10", value })).rejects.toMatchObject({ code: "quota_exceeded" });
});

// Both reproduce what a slow server does: a process that is not up yet, and a lock not yet released.
test("process start-up is not counted in the query timeout", async () => {
  const slow = new AppStore(dir.path, { timeoutMs: 300, script: join(import.meta.dir, "slow-process.ts") });
  try {
    expect(await slow.call(APP_A, "db.query", { sql: "SELECT 1 AS ok" })).toMatchObject({ rows: [{ ok: 1 }] });
  } finally {
    slow.close();
  }
});

test("a lock that is still being released is waited for", async () => {
  await store.call(APP_A, "kv.set", { key: "lock", value: 1 });
  const holder = new DatabaseSync(join(dir.path, APP_A, "kv.sqlite"));
  holder.exec("BEGIN IMMEDIATE");
  const write = store.call(APP_A, "kv.set", { key: "lock", value: 2 });
  await Bun.sleep(200);
  holder.exec("COMMIT");
  holder.close();
  await write;
  expect(await store.call(APP_A, "kv.get", { key: "lock" })).toEqual({ value: 2 });
});

test("only so many database processes run: an idle one is stopped for the next app", async () => {
  const dir = tempDir();
  const one = new AppStore(dir.path, { maxProcesses: 1 });
  try {
    await one.call(APP_A, "kv.set", { key: "k", value: "a" });
    await one.call(APP_B, "kv.set", { key: "k", value: "b" });
    expect(await one.call(APP_A, "kv.get", { key: "k" })).toEqual({ value: "a" });
  } finally {
    one.close();
    dir.remove();
  }
});
