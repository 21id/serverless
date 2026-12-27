import { mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

export const APP_A = "11111111-1111-4111-8111-111111111111";
export const APP_B = "22222222-2222-4222-8222-222222222222";

export function tempDir() {
  const path = mkdtempSync(join(tmpdir(), "21id-test-"));
  return { path, remove: () => rmSync(path, { recursive: true, force: true }) };
}

export interface Entry {
  name: string;
  body?: string;
  type?: string;
  link?: string;
}

/** A hand-made ustar archive, so tests can write what honest tools will not. */
export function targz(entries: (Entry | [string, string])[]): Uint8Array {
  const blocks: Buffer[] = [];
  for (const item of entries) {
    const entry = Array.isArray(item) ? { name: item[0], body: item[1] } : item;
    const body = Buffer.from(entry.body ?? "");
    const header = Buffer.alloc(512);
    header.write(entry.name, 0, 100);
    header.write("0000644\0", 100);
    header.write(body.length.toString(8).padStart(11, "0") + "\0", 124);
    header.write(entry.type ?? "0", 156);
    header.write(entry.link ?? "", 157, 100);
    header.write("ustar\0" + "00", 257);
    header.fill(" ", 148, 156);
    const sum = header.reduce((a, b) => a + b, 0);
    header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

export function bundle(appId: string, server?: string, extra: Record<string, unknown> = {}, files: [string, string][] = []) {
  return targz([
    ["manifest.json", JSON.stringify({ appId, ...extra })],
    ["public/index.html", `<h1>${appId}</h1>`],
    ...(server ? [["server.js", server] as [string, string]] : []),
    ...files,
  ]);
}

/** Send bytes as they are and return everything that comes back. */
export function raw(url: string, request: string, waitMs = 1500): Promise<string> {
  const { hostname, port } = new URL(url);
  return new Promise((resolve) => {
    let data = "";
    const socket = connect({ host: hostname, port: Number(port) }, () => socket.write(request));
    const timer = setTimeout(() => socket.destroy(), waitMs);
    socket.on("data", (chunk) => (data += chunk));
    socket.on("error", () => {});
    socket.on("close", () => (clearTimeout(timer), resolve(data)));
  });
}
