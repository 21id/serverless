// The SQL sandbox runs in a child process in production; here it is driven directly.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { dispatch, LIMITS, openDatabase, openKv } from "../src/sql.ts";
import { tempDir } from "./helpers.ts";

const dir = tempDir();
let db: ReturnType<typeof openDatabase>;
let kv: ReturnType<typeof openKv>;
const call = (method: string, params: Record<string, unknown>) => dispatch(() => db, () => kv, method, params) as any;
const query = (sql: unknown, params?: unknown) => call("db.query", { sql, params });
const code = (run: () => unknown) => {
  try {
    run();
    return "accepted";
  } catch (error) {
    return (error as { code: string }).code;
  }
};

beforeAll(() => {
  db = openDatabase(join(dir.path, "db.sqlite"));
  kv = openKv(join(dir.path, "kv.sqlite"));
  query("CREATE TABLE t (id INTEGER PRIMARY KEY, v)");
});
afterAll(() => {
  db.close();
  kv.close();
  dir.remove();
});

describe("an app cannot leave its own database", () => {
  const other = join(dir.path, "other-app.sqlite");
  test.each([
    `ATTACH DATABASE '${other}' AS o`,
    `VACUUM INTO '${other}'`,
    "VACUUM",
    "DETACH main",
    "PRAGMA journal_mode=DELETE",
    "PRAGMA max_page_count=999999999",
    "PRAGMA data_version=1",
    "SELECT load_extension('x')",
    "SELECT * FROM pragma_database_list",
    "BEGIN",
    "SAVEPOINT s",
    "COMMIT",
  ])("refuses %s", (sql) => {
    expect(code(() => query(sql))).toBe("sql_error");
    expect(existsSync(other)).toBe(false);
  });

  test("refuses the same from a batch or a migration, and keeps nothing of them", () => {
    for (const sql of [`ATTACH '${other}' AS o`, `VACUUM INTO '${other}'`, "COMMIT"]) {
      expect(code(() => call("db.batch", { statements: [{ sql: "INSERT INTO t (v) VALUES ('kept?')" }, { sql }] }))).toBe("sql_error");
      expect(code(() => call("db.migrate", { migrations: [{ id: sql, sql: ["INSERT INTO t (v) VALUES ('kept?')", sql] }] }))).toBe("sql_error");
    }
    expect(existsSync(other)).toBe(false);
    expect(query("SELECT count(*) AS n FROM t").rows).toEqual([{ n: 0 }]);
    expect(query("SELECT count(*) AS n FROM _21id_migrations").rows).toEqual([{ n: 0 }]);
  });
});

describe("statements and values", () => {
  test("one statement per query, comments aside", () => {
    expect(query("SELECT 1 AS a; -- done\n").rows).toEqual([{ a: 1 }]);
    for (const sql of [5, "", " ; /* only a comment */", "SELECT 1; SELECT 2", "x".repeat(LIMITS.sqlBytes + 1)])
      expect(code(() => query(sql))).toBe("invalid_params");
  });

  test("binds only plain values and returns blobs as base64", () => {
    const { rows } = query("SELECT ? AS a, ? AS b, ? AS c, ? AS d", [null, true, 2, { $blob: "AP8=" }]);
    expect(rows).toEqual([{ a: null, b: 1, c: 2, d: { $blob: "AP8=" } }]);
    for (const params of ["x", {}, Array(1000).fill(1), [{}], [[1]], [{ $blob: 1 }]])
      expect(code(() => query("SELECT ?", params))).toBe("invalid_params");
  });

  test("reports changes and the last id", () => {
    expect(query("INSERT INTO t (v) VALUES ('a'), ('b')")).toEqual({ rows: [], changes: 2, lastInsertRowid: 2 });
    query("DELETE FROM t");
  });

  test("row, size and database limits hold", () => {
    const series = (n: number, value = "1") => `WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ${n}) SELECT ${value} AS v FROM c`;
    expect(query(series(LIMITS.rows)).rows).toHaveLength(LIMITS.rows);
    expect(code(() => query(series(LIMITS.rows + 1)))).toBe("result_too_large");
    // The budget covers a whole batch, not each statement of it.
    expect(code(() => call("db.batch", { statements: [{ sql: series(3000) }, { sql: series(3000) }] }))).toBe("result_too_large");
    expect(code(() => query(series(6, "hex(zeroblob(500000))")))).toBe("result_too_large");
    expect(code(() => query("SELECT zeroblob(900000000)"))).toBe("result_too_large");
    expect(code(() => query("INSERT INTO t (v) SELECT zeroblob(6000000) FROM (" + series(10) + ")"))).toBe("quota_exceeded");
    expect(query("SELECT count(*) AS n FROM t").rows).toEqual([{ n: 0 }]);
  });

  test("a migration runs once, statement by statement", () => {
    const migrations = [{ id: "1", sql: "CREATE TABLE m (a); -- then\nINSERT INTO m VALUES (1);" }];
    expect(call("db.migrate", { migrations })).toEqual({ applied: ["1"] });
    expect(call("db.migrate", { migrations })).toEqual({ applied: [] });
    expect(query("SELECT a FROM m").rows).toEqual([{ a: 1 }]);
    for (const bad of ["x", Array(501).fill({}), [null], [{ id: "" }], [{ id: "i".repeat(201) }], [{ id: "2", sql: 5 }]])
      expect(code(() => call("db.migrate", { migrations: bad }))).toBe("invalid_params");
  });

  test("refuses unknown methods and oversized batches", () => {
    expect(code(() => call("db.drop", {}))).toBe("unknown_method");
    for (const statements of ["x", Array(LIMITS.statements + 1).fill({ sql: "SELECT 1" })])
      expect(code(() => call("db.batch", { statements }))).toBe("invalid_params");
  });
});

describe("key-value store", () => {
  const get = (key: string) => call("kv.get", { key }).value;

  test("keeps values until they are deleted or expire", async () => {
    call("kv.set", { key: "a", value: { n: 1 } });
    call("kv.set", { key: "gone", value: 1, ttl: 0.001 });
    await Bun.sleep(5);
    expect([get("a"), get("gone"), get("never")]).toEqual([{ n: 1 }, null, null]);
    call("kv.delete", { key: "a" });
    expect(get("a")).toBeNull();
  });

  test("lists by prefix in pages, without reading other keys", () => {
    for (const key of ["p:1", "p:2", "p:3", "q:1", "p%"]) call("kv.set", { key, value: 0 });
    expect(call("kv.list", { prefix: "p:", limit: 2 })).toEqual({ keys: ["p:1", "p:2"], cursor: "p:2" });
    expect(call("kv.list", { prefix: "p:", limit: 2, after: "p:2" })).toEqual({ keys: ["p:3"], cursor: null });
    expect(call("kv.list", { limit: 0 }).keys).toEqual(["p%"]);
    for (const options of [{ prefix: 1 }, { after: 1 }, { limit: 1.5 }]) expect(code(() => call("kv.list", options))).toBe("invalid_params");
  });

  test("refuses bad input and holds the quotas", () => {
    for (const params of [{ key: "" }, { key: 1 }, { key: "k".repeat(LIMITS.kvKey + 1) }, { key: "k" }, { key: "k", value: 1, ttl: -1 }, { key: "k", value: 1, ttl: "1" }])
      expect(code(() => call("kv.set", params))).toBe("invalid_params");
    expect(code(() => call("kv.set", { key: "big", value: "x".repeat(LIMITS.kvValue) }))).toBe("quota_exceeded");
    const value = "x".repeat(LIMITS.kvValue - 100);
    for (let i = 0; i < 10; i++) call("kv.set", { key: `full${i}`, value });
    expect(code(() => call("kv.set", { key: "one-more", value }))).toBe("quota_exceeded");
    call("kv.set", { key: "full0", value });
    expect(get("one-more")).toBeNull();
  });
});
