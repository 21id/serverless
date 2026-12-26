// Starts app containers on demand and keeps at most `maxRunning` of them.
import { randomBytes } from "node:crypto";
import { RpcError } from "./errors.ts";

export interface Runner {
  start(options: { appId: string; env: Record<string, string> }): Promise<{ address: string }>;
  stop(appId: string): Promise<void>;
  list(): Promise<{ appId: string }[]>;
}

export interface Instance {
  token: string;
  ready: Promise<string>;
  inflight: number;
  lastUsed: number;
}

export interface SupervisorOptions {
  runner: Runner;
  env(appId: string, token: string): Record<string, string>;
  maxRunning?: number;
  idleMs?: number;
  readyMs?: number;
  now?: () => number;
}

export class Supervisor {
  #apps = new Map<string, Instance>();
  #tokens = new Map<string, string>();
  #stopping = new Map<string, Promise<void>>();
  constructor(private options: SupervisorOptions) {}

  appOf(token: string): string | undefined {
    return this.#tokens.get(token);
  }

  isRunning(appId: string) {
    return this.#apps.has(appId);
  }

  get running() {
    return this.#apps.size;
  }

  #now() {
    return (this.options.now ?? Date.now)();
  }

  /** Run `use` against a started container of the app. */
  async with<T>(appId: string, use: (address: string) => Promise<T>): Promise<T> {
    const instance = this.#instance(appId);
    instance.inflight++;
    try {
      return await use(await instance.ready);
    } finally {
      instance.inflight--;
      instance.lastUsed = this.#now();
    }
  }

  #instance(appId: string): Instance {
    const existing = this.#apps.get(appId);
    if (existing) return existing;
    // The slot is taken before anything is awaited, so the cap cannot be overrun.
    let evicted: Promise<void> | undefined;
    if (this.#apps.size >= (this.options.maxRunning ?? 5)) {
      const [victim] = [...this.#apps]
        .filter(([, i]) => i.inflight === 0)
        .sort(([, a], [, b]) => a.lastUsed - b.lastUsed);
      if (!victim) throw new RpcError(503, "busy", "All application slots are busy, try again", { retry_after: 5 });
      evicted = this.stop(victim[0]);
    }
    const token = randomBytes(32).toString("base64url");
    const instance: Instance = { token, inflight: 0, lastUsed: this.#now(), ready: Promise.resolve("") };
    this.#apps.set(appId, instance);
    this.#tokens.set(token, appId);
    instance.ready = (async () => {
      await evicted;
      await this.#stopping.get(appId);
      const { address } = await this.options.runner
        .start({ appId, env: this.options.env(appId, token) })
        .catch((error) => {
          console.error(`runner could not start ${appId}:`, error.message);
          throw new RpcError(502, "app_failed", "The application could not be started");
        });
      await this.#wait(address);
      return address;
    })();
    instance.ready.catch((error) => {
      console.error(`start of ${appId} failed:`, error instanceof Error ? error.message : error);
      if (this.#apps.get(appId) === instance) void this.stop(appId);
    });
    return instance;
  }

  async #wait(address: string) {
    const deadline = Date.now() + (this.options.readyMs ?? 8000);
    for (;;) {
      try {
        const response = await fetch(`http://${address}/_21id/ready`, { signal: AbortSignal.timeout(1000), proxy: "" });
        if (response.ok) return;
        if (response.status === 500) break;
      } catch {}
      if (Date.now() > deadline) break;
      await Bun.sleep(100);
    }
    throw new RpcError(502, "app_failed", "The application did not start; see its logs");
  }

  stop(appId: string): Promise<void> {
    const instance = this.#apps.get(appId);
    if (!instance) return this.#stopping.get(appId) ?? Promise.resolve();
    this.#apps.delete(appId);
    this.#tokens.delete(instance.token);
    const done = instance.ready
      .catch(() => {})
      .then(() => this.options.runner.stop(appId))
      .catch((error) => console.error(`stop of ${appId} failed:`, error.message))
      .finally(() => this.#stopping.delete(appId));
    this.#stopping.set(appId, done);
    return done;
  }

  async sweep() {
    const limit = this.#now() - (this.options.idleMs ?? 5 * 60_000);
    await Promise.all(
      [...this.#apps].filter(([, i]) => i.inflight === 0 && i.lastUsed <= limit).map(([appId]) => this.stop(appId)),
    );
  }

  /** Containers left by an earlier host process hold tokens nobody knows. */
  async reset() {
    for (const { appId } of await this.options.runner.list()) await this.options.runner.stop(appId);
  }
}
