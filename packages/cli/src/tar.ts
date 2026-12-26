import { CliError } from "./context.ts";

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
  throw new CliError("path_too_long", `${path} is too long to archive`);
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
  const size = files.reduce((sum, f) => sum + BLOCK + Math.ceil(f.data.length / BLOCK) * BLOCK, 2 * BLOCK);
  const tar = new Uint8Array(size);
  let at = 0;
  for (const { path, data } of files) {
    tar.set(header(path, data.length), at);
    tar.set(data, at + BLOCK);
    at += BLOCK + Math.ceil(data.length / BLOCK) * BLOCK;
  }
  return Bun.gzipSync(tar);
}
