import { mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { RpcError } from "./errors.ts";

export { RpcError } from "./errors.ts";
export { LIMITS } from "./sql.ts";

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
  queue: Promise<unknown>;
  pending: Map<number, Pending>;
  idle?: ReturnType<typeof setTimeout>;
}

export interface StoreOptions {
  timeoutMs?: number;
  maxRssBytes?: number;
}

/** Per-app SQLite and KV, each app served by its own killable process. */
export class AppStore {
  #workers = new Map<string, Worker>();
  #next = 0;
  constructor(
    private dataDir: string,
    private options: StoreOptions = {},
  ) {}

  call(appId: string, method: string, params: Record<string, unknown>): Promise<unknown> {
    const worker = this.#worker(appId);
    const result = worker.queue.then(() => this.#send(appId, method, params));
    worker.queue = result.catch(() => {});
    return result;
  }

  #worker(appId: string): Worker {
    let worker = this.#workers.get(appId);
    if (worker) return worker;
    const dir = appDir(this.dataDir, appId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const pending = new Map<number, Pending>();
    const child = Bun.spawn([process.execPath, "--smol", join(import.meta.dir, "sql-process.ts"), dir], {
      env: {},
      stdio: ["ignore", "inherit", "inherit"],
      serialization: "advanced",
      ipc: (message: { id: number; result?: unknown; error?: { status: number; code: string; message: string } }) => {
        const waiting = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) waiting?.reject(new RpcError(message.error.status, message.error.code, message.error.message));
        else waiting?.resolve(message.result);
      },
      onExit: () => {
        for (const waiting of pending.values()) waiting.reject(new RpcError(500, "db_crashed", "The database process stopped"));
        pending.clear();
        if (this.#workers.get(appId)?.process === child) this.#workers.delete(appId);
      },
    });
    worker = { process: child, queue: Promise.resolve(), pending };
    this.#workers.set(appId, worker);
    return worker;
  }

  #send(appId: string, method: string, params: Record<string, unknown>): Promise<unknown> {
    // A killed worker is replaced for calls that were queued behind the one that killed it.
    const worker = this.#worker(appId);
    clearTimeout(worker.idle);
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
      clearTimeout(timer);
      clearInterval(watch);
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
