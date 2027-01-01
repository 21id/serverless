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
  /** Containers the owner may hold when this app starts; set by an administrator. */
  containers?: number | null;
}

// A container is keyed by its app id, or `<app id>.<version>` when it runs an older version.
const appPart = (key: string) => key.split(".", 1)[0]!;

interface SupervisorOptions {
  runner: Runner;
  env(appId: string, token: string): Record<string, string>;
  maxRunning?: number;
  /** Apps with a place kept for them: nobody else takes it and they are never evicted for others. */
  reserved?(): string[];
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
    const key = this.#tokens.get(token);
    return key === undefined ? undefined : appPart(key);
  }

  /** The older version a container was started for; undefined: the live one. */
  versionOf(token: string): number | undefined {
    const version = this.#tokens.get(token)?.split(".")[1];
    return version === undefined ? undefined : Number(version);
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

  /** Run `use` against a started container of the app (`key`: see `appPart`). */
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
   * slots (one while unlisted) unless an administrator gave the app more, unlisted apps
   * together never take the slots of listed ones, and reserved places are left free.
   */
  #victim(key: string, { owner, listed, containers }: Tenant): string | undefined {
    const max = this.options.maxRunning ?? 5;
    // Two places at least stay for everybody else.
    const reserved = new Set(this.options.reserved?.().slice(0, Math.max(0, max - 2)));
    const kept = (k: string) => reserved.has(appPart(k));
    const all = [...this.#apps];
    const pool = all.filter(([k]) => !kept(k));
    let full: typeof all | null;
    if (kept(key)) full = all.length >= max ? pool : null;
    else {
      const own = pool.filter(([, i]) => i.owner === owner);
      const unlisted = pool.filter(([, i]) => !i.listed);
      // A reserved app running an older version beside the live one holds a second place.
      const held = reserved.size + all.filter(([k]) => kept(k) && k.includes(".")).length;
      full =
        own.length >= (containers ?? (listed ? 2 : 1))
          ? own
          : !listed && unlisted.length >= Math.max(1, max - 3)
            ? unlisted
            : pool.length >= max - held
              ? pool
              : null;
    }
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
    const victim = this.#victim(appId, tenant);
    const evicted = victim === undefined ? undefined : this.#stop(victim);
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
      if (this.#apps.get(appId) === instance) void this.#stop(appId);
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

  /** Stops every container of the app. */
  async stop(appId: string): Promise<void> {
    const keys = new Set([appId, ...this.#apps.keys(), ...this.#stopping.keys()].filter((k) => appPart(k) === appId));
    await Promise.all([...keys].map((key) => this.#stop(key)));
  }

  #stop(appId: string): Promise<void> {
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
      [...this.#apps].filter(([, i]) => i.inflight === 0 && i.lastUsed <= limit).map(([key]) => this.#stop(key)),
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
