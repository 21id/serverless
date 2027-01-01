// Starts app containers on demand and keeps at most `maxRunning` of them.
import { randomBytes } from "node:crypto";
import { RpcError } from "./errors.ts";

export interface Runner {
  start(options: { appId: string; env: Record<string, string> }): Promise<{ address: string }>;
  stop(appId: string): Promise<void>;
  list(): Promise<{ appId: string }[]>;
}

interface Instance {
  token: string;
  ready: Promise<string>;
  inflight: number;
  lastUsed: number;
  busySince: number;
  owner: string;
  listed: boolean;
}

/** Who a container counts against. */
export interface Tenant {
  owner: string;
  listed: boolean;
}

interface SupervisorOptions {
  runner: Runner;
  env(appId: string, token: string): Record<string, string>;
  maxRunning?: number;
  idleMs?: number;
  readyMs?: number;
  /** A container busy without a pause for this long may be evicted anyway. */
  maxBusyMs?: number;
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
  async with<T>(appId: string, tenant: Tenant, use: (address: string) => Promise<T>): Promise<T> {
    const { address, release } = await this.hold(appId, tenant);
    try {
      return await use(address);
    } finally {
      release();
    }
  }

  /** A started container that stays busy until `release` is called, for an answer that outlives the call. */
  async hold(appId: string, tenant: Tenant): Promise<{ address: string; release: () => void }> {
    const instance = this.#instance(appId, tenant);
    if (!instance.inflight++) instance.busySince = this.#now();
    let held = true;
    const release = () => {
      if (!held) return;
      held = false;
      instance.inflight--;
      instance.lastUsed = this.#now();
    };
    try {
      return { address: await instance.ready, release };
    } catch (error) {
      release();
      throw error;
    }
  }

  /**
   * The container to stop before another may start, if any. One owner holds at most two
   * slots (one while unlisted), and unlisted apps together never take the slots of listed ones.
   */
  #victim({ owner, listed }: Tenant): string | undefined {
    const max = this.options.maxRunning ?? 5;
    const all = [...this.#apps];
    const own = all.filter(([, i]) => i.owner === owner);
    const unlisted = all.filter(([, i]) => !i.listed);
    const full =
      own.length >= (listed ? 2 : 1) ? own : !listed && unlisted.length >= Math.max(1, max - 3) ? unlisted : all.length >= max ? all : null;
    if (!full) return;
    const stale = this.#now() - (this.options.maxBusyMs ?? 120_000);
    const [victim] = full
      .filter(([, i]) => i.inflight === 0 || i.busySince < stale)
      .sort(([, a], [, b]) => a.lastUsed - b.lastUsed);
    if (!victim) throw new RpcError(503, "busy", "All application slots are busy, try again", { retry_after: 5 });
    return victim[0];
  }

  #instance(appId: string, tenant: Tenant): Instance {
    const existing = this.#apps.get(appId);
    if (existing) return existing;
    // The slot is taken before anything is awaited, so the cap cannot be overrun.
    const victim = this.#victim(tenant);
    const evicted = victim === undefined ? undefined : this.stop(victim);
    const token = randomBytes(32).toString("base64url");
    const instance: Instance = {
      token,
      inflight: 0,
      lastUsed: this.#now(),
      busySince: 0,
      owner: tenant.owner,
      listed: tenant.listed,
      ready: Promise.resolve(""),
    };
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
    const deadline = Date.now() + (this.options.readyMs ?? 15_000);
    for (;;) {
      try {
        // Tenant code shares this server and may answer anything: a redirect is never followed.
        const response = await fetch(`http://${address}/_21id/ready`, { redirect: "manual", signal: AbortSignal.timeout(1000), proxy: "" });
        void response.body?.cancel();
        if (response.status === 200) return;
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
    // A container whose stop failed earlier is still there: try again.
    for (const { appId } of await this.options.runner.list()) {
      if (!this.#apps.has(appId) && !this.#stopping.has(appId)) await this.options.runner.stop(appId);
    }
  }

  /** Containers left by an earlier host process hold tokens nobody knows. */
  async reset() {
    for (const { appId } of await this.options.runner.list()) await this.options.runner.stop(appId);
  }
}
