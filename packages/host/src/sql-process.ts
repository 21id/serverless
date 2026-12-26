// One process per app, so an endless or greedy query can be killed.
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { RpcError } from "./errors.ts";
import { dispatch, openDatabase, openKv } from "./sql.ts";

const dir = process.argv[2]!;
let db: DatabaseSync | undefined;
let kv: DatabaseSync | undefined;

process.on("message", (message: { id: number; method: string; params: Record<string, unknown> }) => {
  try {
    const result = dispatch(
      () => (db ??= openDatabase(join(dir, "db.sqlite"))),
      () => (kv ??= openKv(join(dir, "kv.sqlite"))),
      message.method,
      message.params,
    );
    process.send!({ id: message.id, result });
  } catch (error) {
    const e = error instanceof RpcError ? error : new RpcError(500, "internal", "Internal error");
    process.send!({ id: message.id, error: { status: e.status, code: e.code, message: e.message } });
  }
});
process.send!({ ready: true });
process.on("disconnect", () => process.exit(0));
