import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cp } from "node:fs/promises";
import { join } from "node:path";
import { startDev, type DevServer } from "../src/dev.ts";
import { loadProject } from "../src/project.ts";
import { run } from "../src/run.ts";
import { fakeIssuer, testContext } from "./helpers.ts";

describe("21id dev with the music example", () => {
  const t = testContext({ fetch: async () => new Response(null, { status: 500 }) });
  let dev: DevServer;
  let token = "";
  beforeAll(async () => {
    const example = join(import.meta.dir, "../../../examples/music");
    for (const path of ["21id.json", "public", "src"]) await cp(join(example, path), join(t.home, path), { recursive: true });
    dev = await startDev(t.context as any, await loadProject(t.home), { port: 0 });
    const launch = ((await (await fetch(`${dev.portalUrl}/__dev/launch`)).json()) as any).data;
    token = ((await (await fetch(`${dev.appUrl}/api/21id/session`, { method: "POST", body: JSON.stringify({ launch_data: launch }) })).json()) as any).session;
  });
  afterAll(() => dev?.stop());

  const api = async (path: string, body?: object) => {
    const response = await fetch(dev.appUrl + path, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${token}` }, body: body && JSON.stringify(body) });
    return { status: response.status, data: (await response.json()) as any };
  };
  const add = async (name: string, bytes: Uint8Array<ArrayBuffer>) => {
    const started = (await api("/api/upload", { name, type: "audio/mpeg", size: bytes.length })).data;
    for (const [i, part] of (started.parts ?? [{ url: started.url }]).entries()) {
      const body = started.parts ? bytes.subarray(i * started.part_size, (i + 1) * started.part_size) : bytes;
      expect((await fetch(part.url, { method: "PUT", headers: started.headers, body })).status).toBe(200);
    }
    return (await api("/api/complete", { upload_id: started.upload_id })).data;
  };

  test("a track over 5 MB is uploaded, played with ranges and downloaded", async () => {
    const bytes = new Uint8Array(6 * 1024 * 1024).map((_, i) => i % 251);
    const stored = await add("../../song.mp3", bytes);
    expect(stored.path).toBe("tracks/dev-student/_.._song.mp3");
    const play = (await api("/api/link", { path: stored.path })).data.url;
    const range = await fetch(play, { headers: { range: "bytes=100-199" } });
    expect([range.status, range.headers.get("content-disposition")]).toEqual([206, null]);
    expect(new Uint8Array(await range.arrayBuffer())).toEqual(bytes.subarray(100, 200));
    const saved = await fetch((await api("/api/link", { path: stored.path, download: true })).data.url);
    expect(saved.headers.get("content-disposition")).toStartWith("attachment");
    expect(new Uint8Array(await saved.arrayBuffer())).toEqual(bytes);
  });

  test("a large file goes in parts", async () => {
    const bytes = new Uint8Array(51 * 1024 * 1024);
    bytes[bytes.length - 1] = 7;
    expect((await add("long.mp3", bytes)).size).toBe(bytes.length);
  });

  test("the fake refuses what the platform refuses", async () => {
    expect((await api("/api/upload", { name: "a", type: "audio/mpeg", size: 101 * 1024 * 1024 })).status).toBe(400);
    const started = (await api("/api/upload", { name: "s.mp3", type: "audio/mpeg", size: 4 })).data;
    expect((await fetch(started.url, { method: "PUT", headers: started.headers, body: "12345" })).status).toBe(403);
  });
});

test("21id files puts, lists, gets and removes with the login, which never reaches storage", async () => {
  const issuer = fakeIssuer();
  const storage: (string | null)[] = [];
  const seen: string[] = [];
  let sent = "";
  const t = testContext({
    fetch: async (input, init) => {
      const url = new URL(String(input));
      if (url.host === "storage.test") {
        storage.push(new Headers(init?.headers).get("authorization"));
        if (init?.method === "PUT") sent = await new Response(init.body).text();
        return new Response(init?.method === "PUT" ? null : sent);
      }
      const fromIssuer = url.pathname.endsWith("/userinfo") ? null : await issuer.handle(input, init);
      if (fromIssuer) return fromIssuer;
      seen.push(`${init?.method ?? "GET"} ${url.pathname.replace(/.*\/files/, "files")}`);
      if (url.pathname.endsWith("/uploads")) return Response.json({ upload_id: "u", method: "PUT", url: "https://storage.test/u", headers: {} });
      if (url.pathname.endsWith("/complete")) return Response.json({ path: "a.txt", size: 5 });
      if (url.pathname.endsWith("/links")) return Response.json({ url: "https://storage.test/d" });
      return Response.json(init?.method === "DELETE" ? { removed: "a.txt" } : { items: [{ path: "a.txt", size: 5, type: "text/plain" }], next: null });
    },
  });
  await run(["login"], t.context);
  await Bun.write(join(t.home, "21id.json"), JSON.stringify({ slug: "music", public: "public", appId: "11111111-2222-4333-8444-555555555555" }));
  await Bun.write(join(t.home, "a.txt"), "hello");
  const cli = (...args: string[]) => run(args, { ...t.context, cwd: t.home });
  expect(await cli("files", "put", "a.txt")).toBe(0);
  expect(await cli("files", "ls")).toBe(0);
  expect(await cli("files", "get", "a.txt", "copy.txt")).toBe(0);
  expect(await Bun.file(join(t.home, "copy.txt")).text()).toBe("hello");
  expect(await cli("files", "get", "a.txt", "copy.txt")).toBe(1);
  expect(await cli("files", "rm", "a.txt")).toBe(0);
  expect(await cli("files", "nope")).toBe(2);
  expect(storage).toEqual([null, null]);
  expect(seen).toContain("DELETE files");
});
