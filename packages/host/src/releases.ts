// Everything on disk that belongs to one app: versions, secrets and logs.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { appendFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { parseCompatibility, type Compatibility } from "./compatibility.ts";
import { parseCron, type Cron } from "./cron.ts";
import { RpcError } from "./errors.ts";
import { appDir } from "./store.ts";
import { readArchive, safePath, tarGzAsync } from "./tar.ts";
import { checkWidgetFiles, parseWidgets, widgetHash, type Widget } from "./widgets.ts";

const KEEP_VERSIONS = 20;
/** Kept even when the disk allowed to the owner is used up; older ones make room for a deploy. */
const KEEP_WHEN_FULL = 5;
const SECRET_NAME = /^(?!TWENTYONE_|BUN_|NODE_|LD_)(?!(?:[A-Z0-9_]*_PROXY|PATH|HOME)$)[A-Z][A-Z0-9_]{0,63}$/;
const LOG_BYTES = 10 * 1024 * 1024;
const LOG_AGE = 7 * 24 * 3600 * 1000;
const READABLE = /^(source|public)\//;

interface Version extends Compatibility {
  version: number;
  created_at: string;
  by: string;
  size: number;
  hash: string;
  /** False for versions uploaded without source/**: only their public files can be read. */
  source?: boolean;
}

interface State {
  active: number | null;
  last: number;
  versions: Version[];
}

export interface Schedule {
  cron: string;
  path: string;
  match: Cron;
}

interface LogEntry {
  seq: number;
  at: string;
  level: string;
  message: string;
}

function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return fallback;
    throw error;
  }
}

function writeJson(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path + ".tmp", JSON.stringify(value), { mode: 0o600 });
  renameSync(path + ".tmp", path);
}

function parseSchedules(manifest: { schedules?: unknown }): Schedule[] {
  const list = manifest.schedules ?? [];
  const bad = (message: string) => new RpcError(422, "invalid_manifest", message);
  if (!Array.isArray(list) || list.length > 5) throw bad("At most 5 schedules");
  return list.map((item) => {
    const { cron, path } = (item ?? {}) as { cron?: unknown; path?: unknown };
    if (typeof cron !== "string" || typeof path !== "string" || !/^\/api\/[A-Za-z0-9/_.-]{0,200}$/.test(path) || path.includes("..")) {
      throw bad("A schedule needs cron and a path under /api/");
    }
    try {
      return { cron, path, match: parseCron(cron) };
    } catch (error) {
      throw bad((error as Error).message);
    }
  });
}

/** The answer to anything that would write data of an erased app. */
export const erasedError = () => new RpcError(410, "app_erased", "This application was erased");

/**
 * Tombstones of erased apps, one file each below `_erased`: `<id>.pending` while data may be
 * left, `<id>` once it is gone. A file holds the id and the time, nothing else. They are never
 * removed, so an id cannot be used again.
 */
const TOMBSTONES = "_erased";
const PENDING = ".pending";

export class Releases {
  #schedules = new Map<string, Schedule[]>();
  #seq = new Map<string, number>();
  #erased = new Set<string>();
  #pending = new Set<string>();
  constructor(
    private dataDir: string,
    private secretKey: Buffer,
  ) {
    let names: string[] = [];
    try {
      names = readdirSync(join(dataDir, TOMBSTONES));
    } catch (error) {
      if ((error as { code?: string }).code !== "ENOENT") throw error;
    }
    for (const name of names) {
      if (name.endsWith(".tmp")) continue;
      const id = name.endsWith(PENDING) ? name.slice(0, -PENDING.length) : name;
      this.#erased.add(id);
      if (id !== name) this.#pending.add(id);
    }
  }

  erased(appId: string): boolean {
    return this.#erased.has(appId);
  }

  /** Apps whose erase did not finish. */
  unfinished(): string[] {
    return [...this.#pending];
  }

  /** From now on nothing is written for the app. False when its data is already gone. */
  bury(appId: string): boolean {
    // Refuses anything that is not an application id, before a path is made of it.
    appDir(this.dataDir, appId);
    if (this.#erased.has(appId)) return this.#pending.has(appId);
    writeJson(join(this.dataDir, TOMBSTONES, appId + PENDING), { id: appId, at: new Date().toISOString() });
    this.#erased.add(appId);
    this.#pending.add(appId);
    return true;
  }

  /** Everything this class keeps for an app. A link is removed itself, never followed. */
  remove(appId: string) {
    this.#schedules.delete(appId);
    this.#seq.delete(appId);
    const dir = appDir(this.dataDir, appId);
    let link = false;
    try {
      link = lstatSync(dir).isSymbolicLink();
    } catch (error) {
      if ((error as { code?: string }).code !== "ENOENT") throw error;
    }
    if (link) unlinkSync(dir);
    else rmSync(dir, { recursive: true, force: true });
  }

  /** Marks the erase of a buried app as complete. */
  erasedFully(appId: string) {
    const path = join(this.dataDir, TOMBSTONES, appId);
    renameSync(path + PENDING, path);
    this.#pending.delete(appId);
  }

  #path(appId: string, ...parts: string[]) {
    return join(appDir(this.dataDir, appId), ...parts);
  }

  state(appId: string): State {
    return readJson<State>(this.#path(appId, "state.json"), { active: null, last: 0, versions: [] });
  }

  /**
   * `pinned` names versions that must stay; undefined means it is not known, so all stay.
   * An `external` app has its server elsewhere and brings widgets only.
   */
  deploy(appId: string, archive: Uint8Array, by: string, options: { pinned?: number[]; external?: boolean } = {}): { version: Version; widgets: (Widget & { hash: string })[] } {
    const files = readArchive(archive);
    const raw = files.get("manifest.json");
    if (!raw) throw new RpcError(422, "invalid_manifest", "manifest.json is missing");
    let manifest: { appId?: unknown; schedules?: unknown; widgets?: unknown; compatibility_date?: unknown; compatibility_flags?: unknown };
    try {
      manifest = JSON.parse(Buffer.from(raw).toString("utf8"));
    } catch {
      throw new RpcError(422, "invalid_manifest", "manifest.json is not JSON");
    }
    if (manifest?.appId !== appId) throw new RpcError(422, "invalid_manifest", "manifest.json names another application");
    let compatibility: Required<Compatibility>;
    try {
      compatibility = parseCompatibility(manifest);
    } catch (error) {
      throw new RpcError(422, "invalid_manifest", (error as Error).message);
    }
    const schedules = parseSchedules(manifest);
    if (schedules.length && !files.has("server.js")) throw new RpcError(422, "invalid_manifest", "Schedules need a server");

    const widgets = parseWidgets(manifest);
    if (options.external && files.has("server.js")) throw new RpcError(422, "invalid_manifest", "This app runs elsewhere: deploy widgets without a server");
    for (const widget of widgets) {
      if (!files.has(`widgets/${widget.key}/${widget.entry}`)) throw new RpcError(422, "invalid_manifest", `Widget "${widget.key}": the file ${widget.entry} is missing`);
      if (widget.data && !options.external && !files.has("server.js")) throw new RpcError(422, "invalid_manifest", `Widget "${widget.key}": data needs a server`);
    }

    checkWidgetFiles(widgets, files);

    if (this.erased(appId)) throw erasedError();
    const state = this.state(appId);
    const version = state.last + 1;
    const root = this.#path(appId, "versions", String(version));
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root, { recursive: true, mode: 0o700 });
    for (const [name, body] of files) {
      const target = join(root, name);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, body, { flag: "wx", mode: 0o600 });
    }
    const entry: Version = {
      version,
      created_at: new Date().toISOString(),
      by,
      size: archive.length,
      hash: createHash("sha256").update(archive).digest("hex"),
      source: files.keys().some((name) => name.startsWith("source/")),
      ...compatibility,
    };
    state.last = state.active = version;
    state.versions.push(entry);
    const { pinned } = options;
    const free = pinned ? state.versions.filter((v) => !pinned.includes(v.version)) : [];
    for (const old of free.slice(0, -KEEP_VERSIONS)) {
      state.versions.splice(state.versions.indexOf(old), 1);
      rmSync(this.#path(appId, "versions", String(old.version)), { recursive: true, force: true });
    }
    writeJson(this.#path(appId, "state.json"), state);
    this.#schedules.set(appId, schedules);
    return { version: entry, widgets: widgets.map((widget) => ({ ...widget, hash: widgetHash(widget, files) })) };
  }

  /** Removes the oldest versions nobody needs until `bytes` are free or only the newest few are left. */
  makeRoom(appId: string, bytes: number, pinned: number[]) {
    const state = this.state(appId);
    const before = this.diskBytes(appId);
    const old = state.versions.filter((v) => !pinned.includes(v.version)).slice(0, -KEEP_WHEN_FULL);
    for (const { version } of old) {
      if (before - this.diskBytes(appId) >= bytes) break;
      if (version === state.active) continue;
      state.versions = state.versions.filter((v) => v.version !== version);
      writeJson(this.#path(appId, "state.json"), state);
      rmSync(this.#path(appId, "versions", String(version)), { recursive: true, force: true });
    }
  }

  /** The live version with its date and flags, which never change after the deploy. */
  active(appId: string): Version | undefined {
    const { active, versions } = this.state(appId);
    return versions.find((v) => v.version === active);
  }

  rollback(appId: string, version?: number): number {
    if (this.erased(appId)) throw erasedError();
    const state = this.state(appId);
    const target =
      version === undefined
        ? state.versions.findLast((v) => v.version < (state.active ?? 0))
        : state.versions.find((v) => v.version === version);
    if (!target) throw new RpcError(404, "not_found", "No such version to roll back to");
    state.active = target.version;
    writeJson(this.#path(appId, "state.json"), state);
    this.#schedules.delete(appId);
    return target.version;
  }

  /** Directory of the live version, or null before the first deploy. */
  activeDir(appId: string): string | null {
    const { active } = this.state(appId);
    return active === null ? null : this.#path(appId, "versions", String(active));
  }

  /** Directory of a kept version, or null. */
  versionDir(appId: string, version: number): string | null {
    return this.state(appId).versions.some((v) => v.version === version) ? this.#path(appId, "versions", String(version)) : null;
  }

  // The files of a kept version that its owner may read: source/** and public/**.

  #version(appId: string, version: number) {
    const found = this.state(appId).versions.find((v) => v.version === version);
    if (!found) throw new RpcError(404, "not_found", "No such version");
    return { source: found.source === true, root: this.#path(appId, "versions", String(found.version)) };
  }

  files(appId: string, version: number) {
    const { source, root } = this.#version(appId, version);
    const items = readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => relative(root, join(entry.parentPath, entry.name)).replaceAll(sep, "/"))
      .filter((path) => READABLE.test(path))
      .sort()
      .map((path) => ({ path, size: statSync(join(root, path)).size }));
    return { version, source, items };
  }

  /** Full path of one readable file. */
  file(appId: string, version: number, path: string): string {
    const { root } = this.#version(appId, version);
    const missing = new RpcError(404, "not_found", "No such file");
    try {
      safePath(path);
      if (!READABLE.test(path) || !statSync(join(root, path)).isFile()) throw missing;
    } catch {
      throw missing;
    }
    return join(root, path);
  }

  download(appId: string, version: number): Promise<Uint8Array<ArrayBuffer>> {
    const root = this.#path(appId, "versions", String(version));
    return tarGzAsync(this.files(appId, version).items.map(({ path }) => ({ path, data: readFileSync(join(root, path)) })));
  }

  schedules(appId: string): Schedule[] {
    let list = this.#schedules.get(appId);
    if (!list) {
      const dir = this.activeDir(appId);
      list = dir ? parseSchedules(readJson(join(dir, "manifest.json"), {})) : [];
      this.#schedules.set(appId, list);
    }
    return list;
  }

  /** Bytes of the kept versions. */
  diskBytes(appId: string): number {
    let total = 0;
    try {
      for (const entry of readdirSync(this.#path(appId, "versions"), { recursive: true, withFileTypes: true })) {
        if (entry.isFile()) total += statSync(join(entry.parentPath, entry.name)).size;
      }
    } catch (error) {
      if ((error as { code?: string }).code !== "ENOENT") throw error;
    }
    return total;
  }

  // Secrets: AES-256-GCM, bound to the app and the name.

  #stored(appId: string) {
    return readJson<Record<string, { data: string; updated_at: string }>>(this.#path(appId, "secrets.json"), {});
  }

  setSecret(appId: string, name: string, value: unknown) {
    if (this.erased(appId)) throw erasedError();
    if (!SECRET_NAME.test(name)) throw new RpcError(422, "invalid_name", "Use A-Z, 0-9 and _; reserved names are refused");
    if (typeof value !== "string" || Buffer.byteLength(value) > 4096 || value.includes("\0")) {
      throw new RpcError(422, "invalid_value", "A secret is text up to 4 KB");
    }
    const all = this.#stored(appId);
    if (!Object.hasOwn(all, name) && Object.keys(all).length >= 32) throw new RpcError(413, "quota_exceeded", "At most 32 secrets");
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.secretKey, iv).setAAD(Buffer.from(`${appId}/${name}`));
    const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    all[name] = { data: Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64"), updated_at: new Date().toISOString() };
    writeJson(this.#path(appId, "secrets.json"), all);
  }

  deleteSecret(appId: string, name: string) {
    if (this.erased(appId)) throw erasedError();
    const all = this.#stored(appId);
    if (!Object.hasOwn(all, name)) throw new RpcError(404, "not_found", "No such secret");
    delete all[name];
    writeJson(this.#path(appId, "secrets.json"), all);
  }

  secretNames(appId: string) {
    return Object.entries(this.#stored(appId)).map(([name, { updated_at }]) => ({ name, updated_at }));
  }

  secrets(appId: string): Record<string, string> {
    return Object.fromEntries(
      Object.entries(this.#stored(appId)).map(([name, { data }]) => {
        const raw = Buffer.from(data, "base64");
        const decipher = createDecipheriv("aes-256-gcm", this.secretKey, raw.subarray(0, 12))
          .setAAD(Buffer.from(`${appId}/${name}`))
          .setAuthTag(raw.subarray(12, 28));
        return [name, Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8")];
      }),
    );
  }

  // Logs: two files, rotated, so the total stays under 10 MB.

  #logFiles(appId: string) {
    return [this.#path(appId, "logs.1.jsonl"), this.#path(appId, "logs.jsonl")] as const;
  }

  /** Unparsed lines of one log file, oldest first. */
  #lines(file: string): string[] {
    try {
      return readFileSync(file, "utf8").split("\n").filter(Boolean);
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return [];
      throw error;
    }
  }

  #lastSeq(appId: string): number {
    const [previous, current] = this.#logFiles(appId);
    const line = this.#lines(current).at(-1) ?? this.#lines(previous).at(-1);
    return line ? (JSON.parse(line) as LogEntry).seq : 0;
  }

  log(appId: string, level: string, message: string) {
    // A late line, from a proxy connection or a schedule, must not recreate the folder.
    if (this.erased(appId)) return;
    let seq = this.#seq.get(appId) ?? this.#lastSeq(appId);
    this.#seq.set(appId, ++seq);
    // Control characters could rewrite a developer's terminal.
    const clean = message.slice(0, 8192).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);
    const entry: LogEntry = { seq, at: new Date().toISOString(), level: level.slice(0, 8), message: clean };
    const [previous, current] = this.#logFiles(appId);
    mkdirSync(dirname(current), { recursive: true, mode: 0o700 });
    appendFileSync(current, JSON.stringify(entry) + "\n", { mode: 0o600 });
    if (statSync(current).size > LOG_BYTES / 2) renameSync(current, previous);
  }

  logs(appId: string, after = 0, limit = 1000): LogEntry[] {
    const oldest = new Date(Date.now() - LOG_AGE).toISOString();
    const wanted = (line: string) => {
      const entry = JSON.parse(line) as LogEntry;
      return entry.seq > after && entry.at >= oldest;
    };
    // Lines are in order, so the first wanted one is found by halving: only what is
    // returned gets parsed, on the thread that serves every app.
    const from = (lines: string[]) => {
      let low = 0;
      let high = lines.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (wanted(lines[middle]!)) high = middle;
        else low = middle + 1;
      }
      return low;
    };
    const [previous, current] = this.#logFiles(appId);
    let lines = this.#lines(current);
    let start = from(lines);
    if (start === 0) {
      // Older lines may be wanted too.
      const older = this.#lines(previous);
      lines = older.slice(from(older)).concat(lines);
    }
    return lines.slice(start, start + limit).map((line) => JSON.parse(line) as LogEntry);
  }
}
