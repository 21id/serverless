import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cp } from "node:fs/promises";
import { join } from "node:path";
import { startDev, type DevServer } from "../src/dev.ts";
import { fakeFiles } from "../src/fake-files.ts";
import { loadProject } from "../src/project.ts";
import { run } from "../src/run.ts";
import { fakeIssuer, tempDir, testContext } from "./helpers.ts";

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
      if (url.pathname.endsWith("/usage"))
        return Response.json({ enabled: false, bytes: 2048, files: 1, downloaded_bytes: 3 * 1024 * 1024, month: "2027-01", limits: { total_bytes: 200 * 1024 * 1024, file_bytes: 100 * 1024 * 1024, download_bytes: 5 * 1024 * 1024 * 1024, files: 10_000 } });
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
  expect(await cli("files", "usage")).toBe(0);
  expect(t.out.join("\n")).toContain("not enabled: ask a 21ID administrator");
  expect(t.out.join("\n")).toContain("2 KB of 200.0 MB, 1 of 10000 files");
  expect(await cli("files", "put", "absent.txt")).toBe(1);
  expect(storage).toEqual([null, null]);
  expect(seen).toContain("DELETE files");
});

test("the fake storage keeps the platform's rules about paths, sizes and unfinished uploads", async () => {
  const files = await fakeFiles(tempDir());
  const call = (method: string, params: object = {}) => files.call(method, params) as Promise<any>;
  const refused = (code: string) => ({ code, status: 400 });
  const upload = (path: string, more: object = {}) => call("upload", { path, type: "text/plain", size: 2, ...more });
  const put = (url: string, body: string, type = "text/plain") => fetch(url, { method: "PUT", body, headers: { "content-type": type } });
  try {
    for (const path of ["", "../a", "a//b", "a\\b", 7 as any]) await expect(upload(path)).rejects.toMatchObject(refused("invalid_params"));
    await expect(upload("a", { type: "text" })).rejects.toMatchObject(refused("invalid_params"));
    await expect(upload("a", { size: 101 * 1024 * 1024 })).rejects.toMatchObject(refused("file_too_large"));
    await expect(call("complete", { upload_id: "none" })).rejects.toMatchObject(refused("upload_not_found"));

    const late = await upload("late", { max_age: -1 });
    expect((await put(late.url, "hi")).status).toBe(403);
    await expect(call("complete", { upload_id: late.upload_id })).rejects.toMatchObject(refused("upload_expired"));

    const started = await upload("notes/a.txt");
    await expect(call("complete", { upload_id: started.upload_id })).rejects.toMatchObject(refused("upload_incomplete"));
    expect((await put(started.url, "hi", "text/html")).status).toBe(403);
    expect((await fetch(started.url, { method: "OPTIONS" })).status).toBe(204);
    expect((await put(started.url, "hi")).status).toBe(200);
    expect(await call("complete", { upload_id: started.upload_id })).toMatchObject({ path: "notes/a.txt", size: 2 });

    await expect(call("link", { path: "notes/a.txt", expires: 3601 })).rejects.toMatchObject(refused("invalid_params"));
    const { url } = await call("link", { path: "notes/a.txt" });
    expect((await fetch(url, { headers: { range: "bytes=5-" } })).status).toBe(416);
    expect(await (await fetch(url, { headers: { range: "bytes=-1" } })).text()).toBe("i");
    expect((await fetch(url.replace("/d/", "/d/x"))).status).toBe(403);

    expect((await call("list", { prefix: "notes/" })).items.map((f: any) => f.path)).toEqual(["notes/a.txt"]);
    expect(await call("info", { path: "notes/a.txt" })).not.toHaveProperty("key");
    expect(await call("usage")).toMatchObject({ bytes: 2, files: 1, downloaded_bytes: 2 });

    // Unfinished uploads hold their place.
    for (const [path, mb] of [["big/1", 100], ["big/2", 99]] as const) await upload(path, { size: mb * 1024 * 1024 });
    await expect(upload("big/3", { size: 2 * 1024 * 1024 })).rejects.toMatchObject(refused("quota_exceeded"));

    expect(await call("remove", { path: "notes/a.txt" })).toEqual({ removed: "notes/a.txt" });
    await expect(call("info", { path: "notes/a.txt" })).rejects.toMatchObject(refused("file_not_found"));
    await expect(call("rename")).rejects.toMatchObject(refused("unknown_method"));
  } finally {
    files.stop();
  }
});
