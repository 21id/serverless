/** App files of `21id dev`: a local folder, signed local addresses and the platform's default limits. */
import { appendFile, mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { CliError } from "./context.ts";

const MB = 1024 * 1024;
const LIMITS = { total_bytes: 200 * MB, file_bytes: 100 * MB, download_bytes: 5 * 1024 * MB, files: 10_000 };
const MULTIPART_ABOVE = 50 * MB;
const PART_SIZE = 16 * MB;
const INLINE = /^(image\/(png|jpeg|gif|webp|avif)|audio\/[\w.+-]+|video\/[\w.+-]+|application\/pdf|text\/plain)$/;

interface Stored {
  path: string;
  size: number;
  type: string;
  updated_at: string;
  user_id: string | null;
  key: string;
}
interface Pending extends Omit<Stored, "updated_at"> {
  expires: number;
  parts: number;
}

const bad = (code: string, message: string) => Object.assign(new CliError(code, message), { status: 400 });

function cleanPath(value: unknown): string {
  const path = typeof value === "string" ? value.normalize("NFC") : "";
  if (!path || path.length > 512 || /[\\\p{C}]/u.test(path) || path.split("/").some((p) => p === "" || p === "." || p === ".."))
    throw bad("invalid_params", "Check path");
  return path;
}

export async function fakeFiles(dir: string) {
  await mkdir(dir, { recursive: true });
  const indexFile = join(dir, "index.json");
  const files = new Map<string, Stored>(Object.entries(await Bun.file(indexFile).json().catch(() => ({}))));
  const uploads = new Map<string, Pending>();
  const links = new Map<string, { key: string; type: string; expires: number; attach: string | null }>();
  let downloaded = 0;
  const save = () => Bun.write(indexFile, JSON.stringify(Object.fromEntries(files)));
  const view = ({ key: _, ...file }: Stored) => file;
  const stored = (path: unknown) => {
    const file = files.get(cleanPath(path));
    if (!file) throw bad("file_not_found", "No such file");
    return file;
  };
  const reserved = () => [...uploads.values()].filter((u) => u.expires > Date.now());
  const usage = () => ({
    enabled: true,
    bytes: [...files.values(), ...reserved()].reduce((sum, f) => sum + f.size, 0),
    files: files.size + reserved().length,
    downloaded_bytes: downloaded,
    month: new Date().toISOString().slice(0, 7),
    limits: LIMITS,
  });

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: 101 * MB,
    async fetch(request) {
      // The page is on another origin, as with the real storage.
      const cors = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, PUT", "access-control-allow-headers": "content-type, content-disposition" };
      const answer = (status: number, body?: BodyInit, headers: Record<string, string> = {}) => new Response(body, { status, headers: { ...cors, ...headers } });
      if (request.method === "OPTIONS") return answer(204);
      const [, kind, token = "", part] = new URL(request.url).pathname.split("/");
      if (kind === "u" && request.method === "PUT") {
        const upload = uploads.get(token);
        if (!upload || upload.expires < Date.now()) return answer(403);
        const body = await request.bytes();
        const number = Number(part ?? 1);
        const wanted = upload.parts === 1 ? upload.size : Math.min(PART_SIZE, upload.size - (number - 1) * PART_SIZE);
        if (body.byteLength !== wanted) return answer(403);
        if (upload.parts === 1 && request.headers.get("content-type") !== upload.type) return answer(403);
        await Bun.write(join(dir, `${upload.key}.${number}`), body);
        return answer(200);
      }
      const link = kind === "d" ? links.get(token) : undefined;
      if (!link || link.expires < Date.now()) return answer(403);
      const file = Bun.file(join(dir, link.key));
      const headers: Record<string, string> = { "content-type": link.type, "accept-ranges": "bytes", ...(link.attach && { "content-disposition": link.attach }) };
      const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get("range") ?? "");
      if (!range || (!range[1] && !range[2])) return answer(200, file, headers);
      const start = range[1] ? Number(range[1]) : Math.max(0, file.size - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(Number(range[2]), file.size - 1) : file.size - 1;
      if (start > end) return answer(416, undefined, { "content-range": `bytes */${file.size}` });
      return answer(206, file.slice(start, end + 1), { ...headers, "content-range": `bytes ${start}-${end}/${file.size}` });
    },
  });
  const base = `http://127.0.0.1:${server.port}`;

  async function call(method: string, params: any): Promise<unknown> {
    switch (method) {
      case "upload": {
        const path = cleanPath(params.path);
        const { type, size, max_age = 900, user_id = null } = params;
        if (typeof type !== "string" || !/^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,127}$/.test(type) || !Number.isInteger(size) || size < 0)
          throw bad("invalid_params", "Check type and size");
        if (size > LIMITS.file_bytes) throw bad("file_too_large", "The file is over the limit for one file");
        const used = usage();
        if (used.bytes + size > LIMITS.total_bytes || used.files >= LIMITS.files) throw bad("quota_exceeded", "The app's file storage is full");
        const id = crypto.randomUUID();
        const parts = size > MULTIPART_ABOVE ? Math.ceil(size / PART_SIZE) : 1;
        const expires = Date.now() + Math.min(max_age, 3600) * 1000;
        uploads.set(id, { path, type, size, user_id, key: crypto.randomUUID(), parts, expires });
        const started = { upload_id: id, expires_at: new Date(expires).toISOString(), method: "PUT" };
        if (parts === 1) return { ...started, url: `${base}/u/${id}`, headers: { "Content-Type": type } };
        return { ...started, part_size: PART_SIZE, parts: Array.from({ length: parts }, (_, i) => ({ number: i + 1, url: `${base}/u/${id}/${i + 1}` })) };
      }
      case "complete": {
        const upload = uploads.get(params.upload_id);
        if (!upload) throw bad("upload_not_found", "No such upload");
        if (upload.expires < Date.now()) {
          uploads.delete(params.upload_id);
          throw bad("upload_expired", "The upload took too long; start again");
        }
        const parts = Array.from({ length: upload.parts }, (_, i) => join(dir, `${upload.key}.${i + 1}`));
        for (const part of parts) if (!(await Bun.file(part).exists())) throw bad("upload_incomplete", "The file has not arrived yet");
        const target = join(dir, upload.key);
        await rename(parts[0]!, target);
        for (const part of parts.slice(1)) {
          await appendFile(target, await Bun.file(part).bytes());
          await rm(part);
        }
        uploads.delete(params.upload_id);
        const old = files.get(upload.path);
        const { path, type, size, user_id, key } = upload;
        const file = { path, type, size, user_id, key, updated_at: new Date().toISOString() };
        files.set(path, file);
        if (old) await rm(join(dir, old.key), { force: true });
        await save();
        return view(file);
      }
      case "link": {
        const file = stored(params.path);
        const expires = params.expires ?? 300;
        if (!Number.isInteger(expires) || expires < 1 || expires > 3600) throw bad("invalid_params", "Check expires");
        if (downloaded + file.size > LIMITS.download_bytes) throw bad("download_limit", "The app's downloads for this month are used up");
        downloaded += file.size;
        const name = typeof params.download === "string" ? params.download : file.path.split("/").at(-1)!;
        const attach = params.download || !INLINE.test(file.type) ? `attachment; filename*=UTF-8''${encodeURIComponent(name)}` : null;
        const token = crypto.randomUUID();
        links.set(token, { key: file.key, type: file.type, expires: Date.now() + expires * 1000, attach });
        return { url: `${base}/d/${token}`, expires_at: new Date(Date.now() + expires * 1000).toISOString() };
      }
      case "list": {
        const all = [...files.values()].filter((f) => f.path.startsWith(params.prefix ?? "") && (params.cursor === undefined || f.path > params.cursor));
        all.sort((a, b) => (a.path < b.path ? -1 : 1));
        return { items: all.slice(0, 100).map(view), next: all.length > 100 ? all[99]!.path : null };
      }
      case "info":
        return view(stored(params.path));
      case "remove": {
        const file = stored(params.path);
        files.delete(file.path);
        await rm(join(dir, file.key), { force: true });
        await save();
        return { removed: file.path };
      }
      case "usage":
        return usage();
      default:
        throw bad("unknown_method", `files.${method} does not exist`);
    }
  }

  return { call, stop: () => server.stop(true) };
}
