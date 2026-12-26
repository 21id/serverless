import { gunzipSync } from "node:zlib";
import { RpcError } from "./errors.ts";

export const ARCHIVE_LIMITS = {
  archive: 25 * 1024 * 1024,
  staticBytes: 20 * 1024 * 1024,
  staticFiles: 500,
  server: 2 * 1024 * 1024,
  manifest: 64 * 1024,
};

const bad = (message: string) => new RpcError(422, "invalid_archive", message);
const tooLarge = (message: string) => new RpcError(413, "too_large", message);

/** Read a gzipped tar into memory. Only regular files with safe, known paths survive. */
export function readArchive(archive: Uint8Array): Map<string, Uint8Array> {
  if (archive.length > ARCHIVE_LIMITS.archive) throw tooLarge("The archive is larger than 25 MB");
  let tar: Buffer;
  try {
    tar = gunzipSync(archive, { maxOutputLength: 26 * 1024 * 1024 });
  } catch (error) {
    if ((error as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") throw tooLarge("The archive unpacks to too much");
    throw bad("Not a gzip archive");
  }
  const files = new Map<string, Uint8Array>();
  const seen = new Set<string>();
  let staticBytes = 0;
  let staticFiles = 0;
  let longName: string | undefined;
  for (let offset = 0; offset + 512 <= tar.length; ) {
    const header = tar.subarray(offset, offset + 512);
    offset += 512;
    if (header.every((byte) => byte === 0)) break;
    checksum(header);
    const size = octal(header, 124, 12);
    if (offset + size > tar.length) throw bad("The archive is truncated");
    const body = tar.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;
    const type = String.fromCharCode(header[156]!);
    if (type === "x") {
      longName = paxPath(body) ?? longName;
      continue;
    }
    const prefix = header.toString("latin1", 257, 263).startsWith("ustar") ? text(header, 345, 155) : "";
    let name = longName ?? (prefix ? `${prefix}/${text(header, 0, 100)}` : text(header, 0, 100));
    longName = undefined;
    if (type !== "0" && type !== "\0" && type !== "5") throw bad(`Links and special files are not allowed: ${JSON.stringify(name)}`);
    if (name.startsWith("./")) name = name.slice(2);
    if (type === "5") name = name.replace(/\/$/, "");
    if (name === "" || name === ".") continue;
    safePath(name);
    if (type === "5") {
      if (name !== "public" && !name.startsWith("public/")) throw bad(`Unexpected directory ${JSON.stringify(name)}`);
      continue;
    }
    const key = name.toLowerCase();
    if (seen.has(key)) throw bad(`Duplicate file ${JSON.stringify(name)}`);
    seen.add(key);
    if (name.startsWith("public/")) {
      staticBytes += size;
      if (++staticFiles > ARCHIVE_LIMITS.staticFiles) throw tooLarge("More than 500 static files");
      if (staticBytes > ARCHIVE_LIMITS.staticBytes) throw tooLarge("Static files are larger than 20 MB");
    } else if (name === "server.js") {
      if (size > ARCHIVE_LIMITS.server) throw tooLarge("server.js is larger than 2 MB");
    } else if (name === "manifest.json") {
      if (size > ARCHIVE_LIMITS.manifest) throw tooLarge("manifest.json is too large");
    } else {
      throw bad(`Unexpected file ${JSON.stringify(name)}`);
    }
    files.set(name, body);
  }
  return files;
}

function safePath(name: string) {
  const parts = name.split("/");
  if (
    name.length > 255 ||
    /[\0-\x1f\\]/.test(name) ||
    parts.some((part) => part === "" || part === "." || part === "..")
  ) {
    throw bad(`Unsafe path ${JSON.stringify(name)}`);
  }
}

function text(block: Buffer, start: number, length: number): string {
  const field = block.subarray(start, start + length);
  const end = field.indexOf(0);
  return field.toString("utf8", 0, end < 0 ? length : end);
}

function octal(block: Buffer, start: number, length: number): number {
  const value = text(block, start, length).trim();
  if (value && !/^[0-7]+$/.test(value)) throw bad("Unsupported tar header");
  return value ? parseInt(value, 8) : 0;
}

function checksum(header: Buffer) {
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : header[i]!;
  if (sum !== octal(header, 148, 8)) throw bad("Corrupt tar header");
}

/** `path` from a pax header; a link or size override is refused. */
function paxPath(body: Buffer): string | undefined {
  let path: string | undefined;
  for (let offset = 0; offset < body.length; ) {
    const space = body.indexOf(32, offset);
    const length = Number(body.toString("latin1", offset, space));
    if (space < 0 || !Number.isInteger(length) || length <= 0 || offset + length > body.length) throw bad("Corrupt pax header");
    const record = body.toString("utf8", space + 1, offset + length - 1);
    const equals = record.indexOf("=");
    const key = record.slice(0, equals);
    if (key === "path") path = record.slice(equals + 1);
    else if (key === "linkpath" || key === "size") throw bad("Unsupported pax header");
    offset += length;
  }
  return path;
}
