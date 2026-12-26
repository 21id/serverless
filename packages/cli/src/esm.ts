import { join } from "node:path";
import { CliError, type FetchLike } from "./context.ts";

export const LOCK_FILE = "21id.lock.json";

interface Cached {
  url: string;
  body: string;
}

const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text);
export const integrity = (body: string) => `sha256-${sha256(body).digest("base64")}`;

const PINNED = /^\/(?:@[\w.-]+\/)?[\w.-]+@\d+\.\d+\.\d+(?:[-+][\w.+-]+)?(?:[/?&]|$)/;

/**
 * Build-time access to esm.sh. Every downloaded module is pinned by hash in
 * the lock file, so a changed answer stops the build instead of shipping.
 */
export class EsmLock {
  private used = new Map<string, string>();
  private pending = new Map<string, Promise<Cached>>();

  private constructor(
    private dir: string,
    readonly origin: string,
    private fetcher: FetchLike,
    private locked: Record<string, string>,
    private update: boolean,
  ) {}

  static async open(dir: string, options: { origin: string; fetch: FetchLike; update?: boolean }): Promise<EsmLock> {
    const file = Bun.file(join(dir, LOCK_FILE));
    let locked: Record<string, string> = {};
    if (await file.exists()) {
      try {
        locked = ((await file.json()) as { modules: Record<string, string> }).modules;
        if (!locked) throw new Error();
      } catch {
        throw new CliError("lock_invalid", `${LOCK_FILE} is damaged`, "Restore it from git, or run with --update-lock");
      }
    }
    return new EsmLock(dir, options.origin, options.fetch, options.update ? {} : locked, options.update === true);
  }

  /** Imports written by the developer must name an exact version. */
  requireVersion(url: string): void {
    if (!PINNED.test(url.slice(this.origin.length)))
      throw new CliError(
        "version_required",
        `"${url}" has no exact version`,
        `Write it as ${this.origin}/<name>@<x.y.z>`,
      );
  }

  load(url: string): Promise<Cached> {
    let module = this.pending.get(url);
    if (!module) this.pending.set(url, (module = this.read(url)));
    return module;
  }

  private async read(url: string): Promise<Cached> {
    const cache = Bun.file(join(this.dir, ".21id", "cache", sha256(url).digest("hex")));
    const expected = this.locked[url];
    let module: Cached | null = null;
    if (expected && (await cache.exists())) {
      const cached = (await cache.json().catch(() => null)) as Cached | null;
      if (cached && integrity(cached.body) === expected) module = cached;
    }
    if (!module) {
      const response = await this.fetcher(url, { headers: { "user-agent": "21id-cli" } }).catch(() => {
        throw new CliError("esm_unreachable", `Cannot download ${url}`, "Check your connection and retry");
      });
      if (!response.ok) throw new CliError("esm_not_found", `${url} answered ${response.status}`, "Check the name and version");
      const final = response.url || url;
      if (new URL(final).origin !== new URL(this.origin).origin)
        throw new CliError("esm_redirect", `${url} redirected outside ${this.origin}`);
      module = { url: final, body: await response.text() };
      if (expected && integrity(module.body) !== expected)
        throw new CliError(
          "lock_mismatch",
          `${url} no longer matches ${LOCK_FILE}`,
          "If you expect the change, run again with --update-lock and review the difference",
        );
      await Bun.write(cache, JSON.stringify(module));
    }
    this.used.set(url, integrity(module.body));
    return module;
  }

  async save(): Promise<void> {
    if (!this.used.size && !Object.keys(this.locked).length && !this.update) return;
    const modules = Object.fromEntries([...this.used].sort(([a], [b]) => (a < b ? -1 : 1)));
    const file = Bun.file(join(this.dir, LOCK_FILE));
    if (!this.used.size && !(await file.exists())) return;
    await Bun.write(file, JSON.stringify({ version: 1, modules }, null, 2) + "\n");
  }
}
