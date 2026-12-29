import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { docker } from "../../runner/src/docker.ts";
import { runnerHandler } from "../../runner/src/index.ts";
import { runnerClient } from "../src/runner-client.ts";
import { serveStore, startStoreService } from "../src/sql-server.ts";
import { remoteStore } from "../src/store-client.ts";
import { AppStore } from "../src/store.ts";
import { syncDomains, traefikConfig } from "../src/traefik-file.ts";
import { APP_A, tempDir } from "./helpers.ts";

test("custom domain routes are only TLS passthrough, never for our own zones or injected rules", () => {
  const names = ["b.example.org", "21app.uz", "x.21app.uz", "auth.21id.uz", "a.example.org", "evil`) || HostSNI(`*", "UPPER.example.org", 5];
  const router = traefikConfig(names, ["21id.uz", "21app.uz"]).tcp!.routers["21id-custom-domains"];
  expect(router.rule).toBe("HostSNI(`a.example.org`) || HostSNI(`b.example.org`)");
  expect([router.service, router.tls]).toEqual(["21id-caddy@file", { passthrough: true }]);
  expect(traefikConfig(["auth.21id.uz"], ["21id.uz"])).toEqual({});
});

test("the host talks to the runner with its token and treats a refusal as a failure", async () => {
  const seen: unknown[] = [];
  const engine = {
    start: async (appId: unknown) => (seen.push(["start", appId]), { address: "a:3000" }),
    stop: async (appId: unknown) => void seen.push(["stop", appId]),
    list: async () => [{ appId: APP_A, state: "running" }],
  } as unknown as ReturnType<typeof docker>;
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: runnerHandler("right", engine) });
  try {
    const url = `http://127.0.0.1:${server.port}`;
    const client = runnerClient(url, "right");
    expect(await client.start({ appId: APP_A, env: {} })).toEqual({ address: "a:3000" });
    await client.stop(APP_A);
    expect((await client.list()) as unknown).toEqual([{ appId: APP_A, state: "running" }]);
    await expect(runnerClient(url, "wrong").stop(APP_A)).rejects.toMatchObject({ status: 502, code: "runner_failed" });
    expect(seen).toEqual([["start", APP_A], ["stop", APP_A]]);
  } finally {
    await server.stop(true);
  }
});

test("the sql service answers sizes, refuses a call without an app, and a missing service is retryable", async () => {
  const dir = tempDir();
  const socket = join(dir.path, "s.sock");
  const store = new AppStore(dir.path);
  const server = serveStore(socket, store);
  const remote = remoteStore(socket);
  try {
    await remote.call(APP_A, "kv.set", { key: "a", value: 1 });
    expect(await remote.sizes(APP_A)).toEqual(await store.sizes(APP_A));
    await expect(remote.call(undefined as unknown as string, "kv.get", { key: "a" })).rejects.toMatchObject({ status: 400, code: "invalid_app" });
    await server.stop(true);
    await expect(remote.call(APP_A, "kv.get", { key: "a" })).rejects.toMatchObject({ status: 503, code: "db_unavailable", extra: { retry_after: 2 } });
    remote.close();
  } finally {
    await server.stop(true);
    store.close();
    dir.remove();
  }
});

test("the domain writer rewrites the file only on change and keeps it when the host fails", async () => {
  const dir = tempDir();
  const file = join(dir.path, "21id-custom-domains.yml");
  let items: string[] | null = ["a.example.org", "evil.apps.test", "x.zone.test"];
  const auth: (string | null)[] = [];
  const host = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      auth.push(request.headers.get("authorization"));
      return items ? Response.json({ items }) : new Response(null, { status: 500 });
    },
  });
  const env = { OUT_DIR: dir.path, HOSTING_URL: `http://127.0.0.1:${host.port}`, HOST_INTERNAL_TOKEN: "t", APPS_DOMAIN: "apps.test", PROTECTED_ZONES: "zone.test" };
  const error = console.error;
  console.error = () => {};
  try {
    const first = await syncDomains(env, "");
    expect(await Bun.file(file).text()).toBe(first);
    expect(first).toContain("a.example.org");
    expect(first).not.toContain("evil.apps.test");
    expect(first).not.toContain("x.zone.test");
    expect(auth).toEqual(["Bearer t"]);
    rmSync(file);
    expect(await syncDomains(env, first)).toBe(first);
    expect(await Bun.file(file).exists()).toBe(false);
    items = null;
    expect(await syncDomains(env, first)).toBe(first);
  } finally {
    console.error = error;
    await host.stop(true);
    dir.remove();
  }
});

test("the sql service closes on a stop signal and its process ends", async () => {
  const dir = tempDir();
  const socket = join(dir.path, "s.sock");
  const listeners = process.listenerCount("SIGTERM");
  const log = console.log;
  console.log = () => {};
  try {
    startStoreService({ DB_DIR: dir.path, SQL_SOCKET: socket });
  } finally {
    console.log = log;
  }
  await remoteStore(socket).call(APP_A, "kv.set", { key: "a", value: 1 });
  process.emit("SIGTERM");
  expect(process.listenerCount("SIGTERM")).toBe(listeners);
  await expect(remoteStore(socket).call(APP_A, "kv.get", { key: "a" })).rejects.toMatchObject({ code: "db_unavailable" });

  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/sql-server.ts")], {
    env: { PATH: process.env.PATH, DB_DIR: dir.path, SQL_SOCKET: socket },
    stdout: "pipe",
  });
  try {
    await child.stdout.getReader().read();
    await remoteStore(socket).call(APP_A, "db.query", { sql: "SELECT 1" });
    child.kill("SIGTERM");
    expect(await child.exited).toBe(0);
  } finally {
    child.kill("SIGKILL");
    dir.remove();
  }
});
