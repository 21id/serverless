import { promisify } from "node:util";
import { gunzipSync, gzip, gzipSync } from "node:zlib";
import { RpcError } from "./errors.ts";

export const ARCHIVE_LIMITS = {
  archive: 25 * 1024 * 1024,
  staticBytes: 20 * 1024 * 1024,
  staticFiles: 500,
  server: 2 * 1024 * 1024,
  manifest: 64 * 1024,
  sourceBytes: 5 * 1024 * 1024,
  sourceFiles: 500,
};

const bad = (message: string) => new RpcError(422, "invalid_archive", message);
const tooLarge = (message: string) => new RpcError(413, "too_large", message);

/** Read a gzipped tar into memory. Only regular files with safe, known paths survive. */
export function readArchive(archive: Uint8Array): Map<string, Uint8Array> {
  if (archive.length > ARCHIVE_LIMITS.archive) throw tooLarge("The archive is larger than 25 MB");
  let tar: Buffer;
  try {
    tar = gunzipSync(archive, { maxOutputLength: 30 * 1024 * 1024 });
  } catch (error) {
    if ((error as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") throw tooLarge("The archive unpacks to too much");
    throw bad("Not a gzip archive");
  }
  const files = new Map<string, Uint8Array>();
  const seen = new Set<string>();
  let staticBytes = 0;
  let staticFiles = 0;
  let sourceBytes = 0;
  let sourceFiles = 0;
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
      if (!/^(public|source|widgets)(\/|$)/.test(name)) throw bad(`Unexpected directory ${JSON.stringify(name)}`);
      continue;
    }
    const key = name.toLowerCase();
    if (seen.has(key)) throw bad(`Duplicate file ${JSON.stringify(name)}`);
    seen.add(key);
    if (name.startsWith("public/") || name.startsWith("widgets/")) {
      staticBytes += size;
      if (++staticFiles > ARCHIVE_LIMITS.staticFiles) throw tooLarge("More than 500 static files");
      if (staticBytes > ARCHIVE_LIMITS.staticBytes) throw tooLarge("Static files are larger than 20 MB");
    } else if (name.startsWith("source/")) {
      sourceBytes += size;
      if (++sourceFiles > ARCHIVE_LIMITS.sourceFiles) throw tooLarge("More than 500 source files");
      if (sourceBytes > ARCHIVE_LIMITS.sourceBytes) throw tooLarge("Source files are larger than 5 MB");
    } else if (name === "server.js") {
      if (size > ARCHIVE_LIMITS.server) throw tooLarge("server.js is larger than 2 MB");
    } else if (name === "manifest.json") {
      if (size > ARCHIVE_LIMITS.manifest) throw tooLarge("manifest.json is too large");
    } else {
      throw bad(`Unexpected file ${JSON.stringify(name)}`);
    }
    files.set(name, body);
  }
  for (const key of seen) {
    for (let at = key.lastIndexOf("/"); at > 0; at = key.lastIndexOf("/", at - 1)) {
      if (seen.has(key.slice(0, at))) throw bad(`${JSON.stringify(key.slice(0, at))} is both a file and a folder`);
    }
  }
  return files;
}

export function safePath(name: string) {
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

// Writing

export interface ArchiveFile {
  path: string;
  data: Uint8Array;
}

const BLOCK = 512;
const encoder = new TextEncoder();

/** ustar keeps long paths in two fields, split at a slash. */
function splitPath(path: string): [name: string, prefix: string] {
  if (encoder.encode(path).length <= 100) return [path, ""];
  for (let at = path.indexOf("/"); at !== -1; at = path.indexOf("/", at + 1)) {
    const prefix = path.slice(0, at);
    const name = path.slice(at + 1);
    if (encoder.encode(prefix).length <= 155 && encoder.encode(name).length <= 100) return [name, prefix];
  }
  throw new RpcError(422, "path_too_long", `${path} is too long to archive`);
}

function header(path: string, size: number): Uint8Array {
  const block = new Uint8Array(BLOCK);
  const write = (text: string, at: number) => block.set(encoder.encode(text), at);
  const octal = (value: number, at: number, width: number) => write(value.toString(8).padStart(width - 1, "0"), at);
  const [name, prefix] = splitPath(path);
  write(name, 0);
  octal(0o644, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(size, 124, 12);
  octal(0, 136, 12);
  write("        ", 148);
  write("0", 156);
  write("ustar\x0000", 257);
  write(prefix, 345);
  octal(block.reduce((sum, byte) => sum + byte, 0), 148, 7);
  return block;
}

/** Deterministic tar.gz with regular files only, no owner names or times. */
export function tarGz(files: ArchiveFile[]): Uint8Array<ArrayBuffer> {
  return gzipSync(tar(files));
}

/** The same, compressed off the thread that serves every app. */
export async function tarGzAsync(files: ArchiveFile[]): Promise<Uint8Array<ArrayBuffer>> {
  return (await promisify(gzip)(tar(files))) as Uint8Array<ArrayBuffer>;
}

function tar(files: ArchiveFile[]): Uint8Array {
  const size = files.reduce((sum, f) => sum + BLOCK + Math.ceil(f.data.length / BLOCK) * BLOCK, 2 * BLOCK);
  const tar = new Uint8Array(size);
  let at = 0;
  for (const { path, data } of files) {
    tar.set(header(path, data.length), at);
    tar.set(data, at + BLOCK);
    at += BLOCK + Math.ceil(data.length / BLOCK) * BLOCK;
  }
  return tar;
}
