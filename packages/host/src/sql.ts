// Runs inside the per-app database process. All app SQL goes through `gate`.
import { DatabaseSync, constants as C } from "node:sqlite";
import { RpcError } from "./errors.ts";

export const LIMITS = {
  dbBytes: 50 * 1024 * 1024,
  kvBytes: 10 * 1024 * 1024,
  rows: 5000,
  resultBytes: 5 * 1024 * 1024,
  sqlBytes: 100_000,
  statements: 100,
  kvKey: 512,
  kvValue: 1024 * 1024,
};

const bad = (message: string) => new RpcError(400, "invalid_params", message);

// PRAGMA data_version is issued by SQLite itself (FTS5); reading it is harmless.
const authorize = (code: number, a: string | null, b: string | null): number => {
  if (code === C.SQLITE_PRAGMA) return a === "data_version" && b === null ? C.SQLITE_OK : C.SQLITE_DENY;
  if (code === C.SQLITE_ATTACH || code === C.SQLITE_DETACH) return C.SQLITE_DENY;
  if (code === C.SQLITE_TRANSACTION || code === C.SQLITE_SAVEPOINT) return C.SQLITE_DENY;
  if (code === C.SQLITE_FUNCTION && b?.toLowerCase() === "load_extension") return C.SQLITE_DENY;
  return C.SQLITE_OK;
};

/** True when nothing but comments, spaces and semicolons is left. */
function blank(sql: string): boolean {
  return sql.replace(/--[^\n]*|\/\*[\s\S]*?(\*\/|$)|[\s;]+/g, "") === "";
}

// A process that was just killed may still be releasing its lock; wait instead of failing.
// Sorts stay in memory, where they count against the process: never in an unmetered /tmp.
const BASE =
  "PRAGMA busy_timeout=1000; PRAGMA temp_store=MEMORY; PRAGMA journal_size_limit=4194304; ";

// No single value may be larger than a result: `zeroblob(900000000)` is refused unallocated.
const OPEN = { allowExtension: false, limits: { length: 8 * 1024 * 1024 } };

const capped = new WeakMap<DatabaseSync, number>();

/** An administrator may change an app's limit while its database is open. */
function cap(db: DatabaseSync, bytes: number): DatabaseSync {
  if (capped.get(db) === bytes) return db;
  const { page_size } = db.prepare("PRAGMA page_size").get() as { page_size: number };
  // Below the present size SQLite keeps that size: nothing grows, and deleting still works.
  db.exec(`PRAGMA max_page_count=${Math.floor(bytes / page_size)}`);
  capped.set(db, bytes);
  return db;
}

export function openDatabase(path: string, bytes = LIMITS.dbBytes): DatabaseSync {
  const db = new DatabaseSync(path, OPEN);
  db.exec(BASE + "PRAGMA journal_mode=WAL; PRAGMA trusted_schema=OFF");
  return cap(db, bytes);
}

type Scalar = string | number | null | Uint8Array;

function bind(params: unknown): Scalar[] {
  if (params === undefined) return [];
  if (!Array.isArray(params) || params.length > 999) throw bad("params must be an array");
  return params.map((value) => {
    if (value === null || typeof value === "string" || typeof value === "number") return value;
    if (typeof value === "boolean") return Number(value);
    if (typeof value === "object" && typeof (value as { $blob?: unknown }).$blob === "string") {
      return Buffer.from((value as { $blob: string }).$blob, "base64");
    }
    throw bad("unsupported parameter type");
  });
}

/** Compile the first statement of `sql` under the authorizer. */
function prepare(db: DatabaseSync, sql: string) {
  db.setAuthorizer(authorize);
  try {
    return db.prepare(sql);
  } finally {
    db.setAuthorizer(null);
  }
}

function single(db: DatabaseSync, sql: unknown) {
  if (typeof sql !== "string" || sql.length > LIMITS.sqlBytes || blank(sql)) throw bad("sql must be a statement");
  const statement = prepare(db, sql);
  const source = statement.sourceSQL;
  if (!sql.startsWith(source) || !blank(sql.slice(source.length))) throw bad("only one statement per query");
  return statement;
}

interface Budget {
  rows: number;
  bytes: number;
}

function run(db: DatabaseSync, sql: unknown, params: unknown, budget: Budget) {
  const statement = single(db, sql);
  const values = bind(params);
  const count = () => (db.prepare("SELECT total_changes() AS n, last_insert_rowid() AS id").get() as { n: number; id: number });
  const before = count().n;
  const rows: Record<string, unknown>[] = [];
  db.setAuthorizer(authorize);
  try {
    for (const row of statement.iterate(...values) as Iterable<Record<string, unknown>>) {
      const out: Record<string, unknown> = {};
      for (const [name, value] of Object.entries(row)) {
        const encoded = value instanceof Uint8Array ? { $blob: Buffer.from(value).toString("base64") } : value;
        out[name] = encoded;
        budget.bytes +=
          name.length + 4 + (typeof value === "string" ? Buffer.byteLength(value) : value instanceof Uint8Array ? value.length * 4 / 3 : 8);
      }
      rows.push(out);
      if (++budget.rows > LIMITS.rows) throw new RpcError(413, "result_too_large", `More than ${LIMITS.rows} rows`);
      if (budget.bytes > LIMITS.resultBytes) throw new RpcError(413, "result_too_large", "Result is larger than 5 MB");
    }
  } finally {
    db.setAuthorizer(null);
  }
  const after = count();
  return { rows, changes: after.n - before, lastInsertRowid: after.id };
}

function transaction<T>(db: DatabaseSync, body: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = body();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

function migrate(db: DatabaseSync, migrations: unknown) {
  if (!Array.isArray(migrations) || migrations.length > 500) throw bad("migrations must be an array");
  db.exec("CREATE TABLE IF NOT EXISTS _21id_migrations (id TEXT PRIMARY KEY, at INTEGER NOT NULL)");
  const applied: string[] = [];
  for (const item of migrations as { id?: unknown; sql?: unknown }[]) {
    const { id, sql } = item ?? {};
    if (typeof id !== "string" || !id || id.length > 200) throw bad("migration id is required");
    if (db.prepare("SELECT 1 FROM _21id_migrations WHERE id = ?").get(id)) continue;
    const parts = Array.isArray(sql) ? sql : [sql];
    transaction(db, () => {
      for (const part of parts) {
        if (typeof part !== "string" || part.length > LIMITS.sqlBytes) throw bad("migration sql must be text");
        for (let rest = part; !blank(rest); ) {
          const statement = prepare(db, rest);
          const source = statement.sourceSQL;
          if (!rest.startsWith(source)) throw bad("could not split migration");
          run(db, source, [], { rows: 0, bytes: 0 });
          rest = rest.slice(source.length);
        }
      }
      db.prepare("INSERT INTO _21id_migrations VALUES (?, ?)").run(id, Date.now());
    });
    applied.push(id);
  }
  return { applied };
}

function kvKey(key: unknown): string {
  if (typeof key !== "string" || !key || key.length > LIMITS.kvKey) throw bad("key must be 1-512 characters");
  return key;
}

export function openKv(path: string): DatabaseSync {
  const db = new DatabaseSync(path, OPEN);
  db.exec(
    BASE +
      // Keys and overhead on top of the 10 MB of values.
      "PRAGMA max_page_count=8192; PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, size INTEGER NOT NULL, expires INTEGER) WITHOUT ROWID",
  );
  return db;
}

function kv(db: DatabaseSync, method: string, params: Record<string, unknown>) {
  const now = Date.now();
  if (method === "kv.get") {
    const row = db
      .prepare("SELECT value FROM kv WHERE key = ? AND (expires IS NULL OR expires > ?)")
      .get(kvKey(params.key), now) as { value: string } | undefined;
    return { value: row ? JSON.parse(row.value) : null };
  }
  if (method === "kv.delete") {
    db.prepare("DELETE FROM kv WHERE key = ?").run(kvKey(params.key));
    return {};
  }
  if (method === "kv.list") {
    const prefix = params.prefix ?? "";
    const after = params.after ?? "";
    const limit = params.limit ?? 100;
    if (typeof prefix !== "string" || typeof after !== "string" || !Number.isInteger(limit)) throw bad("invalid list options");
    const size = Math.min(Math.max(limit as number, 1), 1000);
    const rows = db
      .prepare(
        "SELECT key FROM kv WHERE key > ? AND substr(key, 1, length(?)) = ? AND (expires IS NULL OR expires > ?) ORDER BY key LIMIT ?",
      )
      .all(after, prefix, prefix, now, size + 1) as { key: string }[];
    const keys = rows.slice(0, size).map((row) => row.key);
    return { keys, cursor: rows.length > size ? keys.at(-1)! : null };
  }
  const key = kvKey(params.key);
  const value = JSON.stringify(params.value);
  if (value === undefined) throw bad("value is required");
  const size = Buffer.byteLength(value) + Buffer.byteLength(key);
  if (size > LIMITS.kvValue) throw new RpcError(413, "quota_exceeded", "Value is larger than 1 MB");
  const ttl = params.ttl;
  if (ttl !== undefined && ttl !== null && !(typeof ttl === "number" && ttl > 0)) throw bad("ttl must be positive seconds");
  return transaction(db, () => {
    db.prepare("DELETE FROM kv WHERE expires <= ?").run(now);
    const used = db.prepare("SELECT coalesce(sum(size), 0) AS n FROM kv WHERE key != ?").get(key) as { n: number };
    if (used.n + size > LIMITS.kvBytes) throw new RpcError(413, "quota_exceeded", "KV storage is full (10 MB)");
    db.prepare("INSERT OR REPLACE INTO kv VALUES (?, ?, ?, ?)").run(key, value, size, ttl ? now + (ttl as number) * 1000 : null);
    return {};
  });
}

export function dispatch(
  open: () => DatabaseSync,
  store: () => DatabaseSync,
  method: string,
  params: Record<string, unknown>,
  dbBytes = LIMITS.dbBytes,
) {
  const db = () => cap(open(), dbBytes);
  try {
    switch (method) {
      case "db.query":
        return run(db(), params.sql, params.params, { rows: 0, bytes: 0 });
      case "db.batch": {
        const statements = params.statements;
        if (!Array.isArray(statements) || statements.length > LIMITS.statements) throw bad("statements must be an array");
        const budget = { rows: 0, bytes: 0 };
        const target = db();
        return transaction(target, () => ({
          results: (statements as { sql?: unknown; params?: unknown }[]).map((s) => run(target, s?.sql, s?.params, budget)),
        }));
      }
      case "db.migrate":
        return migrate(db(), params.migrations);
      case "kv.get":
      case "kv.set":
      case "kv.delete":
      case "kv.list":
        return kv(store(), method, params);
      default:
        throw new RpcError(404, "unknown_method", "Unknown method");
    }
  } catch (error) {
    if (error instanceof RpcError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    if (/out of memory|string or blob too big/.test(message)) throw new RpcError(413, "result_too_large", "The query used too much memory");
    if (/database or disk is full/.test(message)) throw new RpcError(413, "quota_exceeded", `Database is full (${Math.round(dbBytes / 1024 / 1024)} MB)`);
    throw new RpcError(400, "sql_error", message);
  }
}
