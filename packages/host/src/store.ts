import { closeSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { RpcError } from "./errors.ts";
import { gate } from "./limits.ts";

export { RpcError } from "./errors.ts";
export { LIMITS } from "./sql.ts";

// Only a guard against a process that never starts.
const START_TIMEOUT_MS = 30_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function appDir(dataDir: string, appId: string): string {
  if (!UUID.test(appId)) throw new RpcError(400, "invalid_app", "Invalid application id");
  return join(dataDir, appId);
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: RpcError): void;
}

interface Worker {
  process: Bun.Subprocess;
  /** Settles when the process listens; the query timer starts only then. */
  ready: Promise<void>;
  pending: Map<number, Pending>;
  idle?: ReturnType<typeof setTimeout>;
}

/** What the host needs from the databases, in this process or in the sql service. */
export interface Sizes {
  db_bytes: number;
  db_used_bytes?: number;
  kv_bytes: number;
}

export interface Store {
  /** `dbBytes` is the app's database limit; without it the platform's default applies. */
  call(appId: string, method: string, params: Record<string, unknown>, dbBytes?: number): Promise<unknown>;
  sizes(appId: string): Sizes | Promise<Sizes>;
  /** Removes the databases of an app for good; later calls for it are refused. */
  // `db_used_bytes` leaves out the free pages that deleted rows left in the file.
  erase(appId: string): Promise<void>;
  close(): void;
}

interface StoreOptions {
  timeoutMs?: number;
  maxRssBytes?: number;
  /** Calls one app may have waiting. */
  maxQueued?: number;
  /** Query time one app may use per minute. */
  msPerMinute?: number;
  /** Queries of all apps running at once. */
  maxActive?: number;
  maxProcesses?: number;
  now?: () => number;
  /** The database process to run; tests replace it. */
  script?: string;
}

/** Per-app SQLite and KV, each app served by its own killable process. */
export class AppStore implements Store {
  #workers = new Map<string, Worker>();
  #queues = new Map<string, Promise<unknown>>();
  /** Killed processes that have not exited yet and may still hold SQLite locks. */
  #exiting = new Map<string, Promise<unknown>>();
  #next = 0;
  #erased = new Set<string>();
  #queued = new Map<string, number>();
  #used = new Map<string, { minute: number; ms: number }>();
  #turn: ReturnType<typeof gate>;
  constructor(
    private dataDir: string,
    private options: StoreOptions = {},
  ) {
    this.#turn = gate(options.maxActive ?? 2);
  }

  #budget(appId: string) {
    const minute = Math.floor((this.options.now ?? Date.now)() / 60_000);
    let used = this.#used.get(appId);
    if (used?.minute !== minute) this.#used.set(appId, (used = { minute, ms: 0 }));
    return used;
  }

  call(appId: string, method: string, params: Record<string, unknown>, dbBytes?: number): Promise<unknown> {
    appDir(this.dataDir, appId);
    if (this.#erased.has(appId)) return Promise.reject(new RpcError(410, "app_erased", "This application was erased"));
    const queued = this.#queued.get(appId) ?? 0;
    if (queued >= (this.options.maxQueued ?? 16)) {
      return Promise.reject(new RpcError(429, "db_busy", "Too many database calls at once", { retry_after: 1 }));
    }
    this.#queued.set(appId, queued + 1);
    const result = (this.#queues.get(appId) ?? Promise.resolve()).then(() =>
      this.#turn(async () => {
        const budget = this.#budget(appId);
        if (budget.ms >= (this.options.msPerMinute ?? 10_000)) {
          throw new RpcError(429, "db_busy", "This app used its database time for this minute", { retry_after: 60 });
        }
        const started = performance.now();
        try {
          return await this.#send(appId, method, params, dbBytes);
        } finally {
          budget.ms += performance.now() - started;
        }
      }),
    );
    this.#queues.set(
      appId,
      result.catch(() => {}).finally(() => this.#queued.set(appId, (this.#queued.get(appId) ?? 1) - 1)),
    );
    return result;
  }

  #worker(appId: string): Worker {
    let worker = this.#workers.get(appId);
    if (worker) {
      // Most recently used goes last.
      this.#workers.delete(appId);
      this.#workers.set(appId, worker);
      return worker;
    }
    for (const [id, idle] of this.#workers) {
      if (this.#workers.size < (this.options.maxProcesses ?? 6)) break;
      if (!idle.pending.size) this.#kill(id, idle);
    }
    const dir = appDir(this.dataDir, appId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const pending = new Map<number, Pending>();
    const ready = Promise.withResolvers<void>();
    const script = this.options.script ?? join(import.meta.dir, "sql-process.ts");
    const child = Bun.spawn([process.execPath, "--smol", script, dir], {
      env: {},
      stdio: ["ignore", "inherit", "inherit"],
      serialization: "advanced",
      ipc: (message: { ready?: true; id: number; result?: unknown; error?: { status: number; code: string; message: string } }) => {
        if (message.ready) return ready.resolve();
        const waiting = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) waiting?.reject(new RpcError(message.error.status, message.error.code, message.error.message));
        else waiting?.resolve(message.result);
      },
      onExit: () => {
        const stopped = new RpcError(500, "db_crashed", "The database process stopped");
        ready.reject(stopped);
        for (const waiting of pending.values()) waiting.reject(stopped);
        pending.clear();
        if (this.#workers.get(appId)?.process === child) this.#workers.delete(appId);
      },
    });
    ready.promise.catch(() => {});
    worker = { process: child, ready: ready.promise, pending };
    this.#workers.set(appId, worker);
    return worker;
  }

  async #send(appId: string, method: string, params: Record<string, unknown>, dbBytes?: number): Promise<unknown> {
    // The previous process must be gone before the next one opens the files.
    await this.#exiting.get(appId);
    const worker = this.#worker(appId);
    clearTimeout(worker.idle);
    const stuck = setTimeout(() => this.#kill(appId, worker), START_TIMEOUT_MS);
    try {
      await worker.ready;
    } finally {
      clearTimeout(stuck);
    }
    const id = ++this.#next;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const kill = (error: RpcError) => {
      worker.pending.delete(id);
      this.#kill(appId, worker);
      reject(error);
    };
    const timer = setTimeout(() => kill(new RpcError(408, "db_timeout", "The query took too long")), this.options.timeoutMs ?? 2000);
    // Linux only: a single huge value cannot be limited from inside SQLite here.
    const watch =
      process.platform === "linux"
        ? setInterval(() => {
            if (rss(worker.process.pid) > (this.options.maxRssBytes ?? 128 * 1024 * 1024)) {
              kill(new RpcError(413, "result_too_large", "The query used too much memory"));
            }
          }, 20)
        : undefined;
    const done = () => {
      clearTimeout(worker.idle);
      worker.idle = setTimeout(() => this.#kill(appId, worker), 60_000);
      worker.idle.unref?.();
    };
    worker.pending.set(id, {
      resolve: (value) => (done(), resolve(value)),
      reject: (error) => (done(), reject(error)),
    });
    worker.process.send({ id, method, params, dbBytes });
    return promise.finally(() => (clearTimeout(timer), clearInterval(watch)));
  }

  #kill(appId: string, worker: Worker) {
    clearTimeout(worker.idle);
    if (this.#workers.get(appId) === worker) this.#workers.delete(appId);
    worker.process.kill("SIGKILL");
    const exited: Promise<unknown> = worker.process.exited.then(() => {
      if (this.#exiting.get(appId) === exited) this.#exiting.delete(appId);
    });
    this.#exiting.set(appId, exited);
  }

  sizes(appId: string): Sizes {
    const size = (name: string) => {
      try {
        return statSync(join(appDir(this.dataDir, appId), name)).size;
      } catch {
        return 0;
      }
    };
    const db_bytes = size("db.sqlite");
    const free = db_bytes ? freeBytes(join(appDir(this.dataDir, appId), "db.sqlite")) : 0;
    return { db_bytes, db_used_bytes: Math.max(db_bytes - free, 0), kv_bytes: size("kv.sqlite") };
  }

  async erase(appId: string): Promise<void> {
    const dir = appDir(this.dataDir, appId);
    this.#erased.add(appId);
    // Calls accepted before this one run to their end; then their process goes, and only then the files.
    await this.#queues.get(appId);
    const worker = this.#workers.get(appId);
    if (worker) this.#kill(appId, worker);
    await this.#exiting.get(appId);
    // Removes a link itself, never what it points to.
    rmSync(dir, { recursive: true, force: true });
    this.#queues.delete(appId);
    this.#queued.delete(appId);
    this.#used.delete(appId);
  }

  close() {
    for (const [appId, worker] of this.#workers) this.#kill(appId, worker);
  }
}

/** Page size and free page count from the file header, without opening the database. */
function freeBytes(path: string): number {
  const header = Buffer.alloc(40);
  let file: number | undefined;
  try {
    file = openSync(path, "r");
    if (readSync(file, header, 0, 40, 0) < 40) return 0;
    const page = header.readUInt16BE(16);
    return (page === 1 ? 65536 : page) * header.readUInt32BE(36);
  } catch {
    return 0;
  } finally {
    if (file !== undefined) closeSync(file);
  }
}

function rss(pid: number): number {
  try {
    return Number(readFileSync(`/proc/${pid}/statm`, "utf8").split(" ")[1]) * 4096;
  } catch {
    return 0;
  }
}
