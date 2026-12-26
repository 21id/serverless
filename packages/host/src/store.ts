import { mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { RpcError } from "./errors.ts";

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

interface StoreOptions {
  timeoutMs?: number;
  maxRssBytes?: number;
  /** The database process to run; tests replace it. */
  script?: string;
}

/** Per-app SQLite and KV, each app served by its own killable process. */
export class AppStore {
  #workers = new Map<string, Worker>();
  #queues = new Map<string, Promise<unknown>>();
  /** Killed processes that have not exited yet and may still hold SQLite locks. */
  #exiting = new Map<string, Promise<unknown>>();
  #next = 0;
  constructor(
    private dataDir: string,
    private options: StoreOptions = {},
  ) {}

  call(appId: string, method: string, params: Record<string, unknown>): Promise<unknown> {
    appDir(this.dataDir, appId);
    const result = (this.#queues.get(appId) ?? Promise.resolve()).then(() => this.#send(appId, method, params));
    this.#queues.set(appId, result.catch(() => {}));
    return result;
  }

  #worker(appId: string): Worker {
    let worker = this.#workers.get(appId);
    if (worker) return worker;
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

  async #send(appId: string, method: string, params: Record<string, unknown>): Promise<unknown> {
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
            if (rss(worker.process.pid) > (this.options.maxRssBytes ?? 256 * 1024 * 1024)) {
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
    worker.process.send({ id, method, params });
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

  sizes(appId: string): { db_bytes: number; kv_bytes: number } {
    const size = (name: string) => {
      try {
        return statSync(join(appDir(this.dataDir, appId), name)).size;
      } catch {
        return 0;
      }
    };
    return { db_bytes: size("db.sqlite"), kv_bytes: size("kv.sqlite") };
  }

  close() {
    for (const [appId, worker] of this.#workers) this.#kill(appId, worker);
  }
}

function rss(pid: number): number {
  try {
    return Number(readFileSync(`/proc/${pid}/statm`, "utf8").split(" ")[1]) * 4096;
  } catch {
    return 0;
  }
}
