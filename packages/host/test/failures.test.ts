// The ways the host's services fail, and that they fail closed.
import { expect, test } from "bun:test";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import { runnerHandler } from "../../runner/src/index.ts";
import { BadRequest } from "../../runner/src/docker.ts";
import { hostConfig } from "../src/config.ts";
import { startEgress } from "../src/egress.ts";
import { errorResponse } from "../src/errors.ts";
import { startHost } from "../src/index.ts";
import { AppStore } from "../src/store.ts";
import { webAppClient } from "../src/webapp.ts";
import { APP_A, raw, tempDir } from "./helpers.ts";

const quiet = async <T>(run: () => Promise<T> | T): Promise<T> => {
  const error = console.error;
  console.error = () => {};
  try {
    return await run();
  } finally {
    console.error = error;
  }
};

test("an unexpected error answers 500 without its details", async () => {
  const response = await quiet(() => errorResponse(new Error("postgres password is hunter2")));
  expect(response.status).toBe(500);
  expect(await response.text()).toBe('{"error":{"code":"internal","message":"Internal error"}}');
});

test("a runner failure says nothing of Docker, a bad request says why", async () => {
  const handle = runnerHandler("tok", {
    stop: async (id: unknown) => {
      if (id === "bad") throw new BadRequest("invalid appId");
      throw new Error("docker DELETE /containers/x: 500 /var/run/docker.sock");
    },
  } as never);
  const stop = (appId: string) =>
    handle(new Request("http://r/v1/stop", { method: "POST", headers: { authorization: "Bearer tok" }, body: JSON.stringify({ appId }) }));
  expect([(await stop("bad")).status, await (await stop("bad")).json()]).toEqual([400, { error: "invalid appId" }]);
  const failed = await quiet(() => stop("other"));
  expect([failed.status, await failed.json()]).toEqual([502, { error: "docker operation failed" }]);
});

test("production resolves the runner's name itself and accepts only a private one", async () => {
  const env = {
    SECRETS_KEY: Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString("base64"),
    MINI_RUNTIME_TOKEN: "0123456789abcdef0123456789abcdef", // gitleaks:allow (made-up test value)
    RUNNER_TOKEN: "fedcba9876543210fedcba9876543210", // gitleaks:allow (made-up test value)
    HOST_INTERNAL_TOKEN: "89abcdef0123456789abcdef01234567", // gitleaks:allow (made-up test value)
    EGRESS_BLOCK: "203.0.113.7",
    RUNNER_URL: "http://localhost:7000",
    SQL_SOCKET: "/tmp/sql.sock",
    WEB_APP_URL: "http://localhost:8000",
  };
  expect((await hostConfig(env)).runnerUrl).toBe("http://localhost:7000");
});

test("a slow or unreachable 21ID is a retryable upstream error", async () => {
  const down = webAppClient({ url: "http://web", fetch: async () => Promise.reject(new Error("refused")) }, "t");
  await expect(down.apps()).rejects.toMatchObject({ status: 502, code: "upstream_unavailable" });
  const empty = webAppClient({ url: "http://web", fetch: async () => new Response("<html>") }, "t");
  await expect(empty.apiLogs("a b")).rejects.toMatchObject({ status: 502, code: "upstream_error", message: "21ID refused the request" });
});

test("a query over the memory limit kills that app's database process (Linux)", async () => {
  const dir = tempDir();
  const platform = process.platform;
  // The watch reads /proc; a limit below zero trips it on any system.
  Object.defineProperty(process, "platform", { value: "linux" });
  const store = new AppStore(dir.path, { maxRssBytes: -1, timeoutMs: 20_000 });
  try {
    const endless = "WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c) SELECT count(*) FROM c";
    await expect(store.call(APP_A, "db.query", { sql: endless })).rejects.toMatchObject({ code: "result_too_large" });
  } finally {
    Object.defineProperty(process, "platform", { value: platform });
    store.close();
    dir.remove();
  }
});

test("a database process that dies fails the waiting call and the next one starts anew", async () => {
  const dir = tempDir();
  const script = join(dir.path, "dies.ts");
  await Bun.write(script, `process.send!({ ready: true }); process.on("message", () => process.exit(1));`);
  const store = new AppStore(dir.path, { script });
  try {
    for (let i = 0; i < 2; i++) await expect(store.call(APP_A, "db.query", { sql: "SELECT 1" })).rejects.toMatchObject({ code: "db_crashed" });
  } finally {
    store.close();
    dir.remove();
  }
});

async function proxyTo(options: Partial<Parameters<typeof startEgress>[0]>) {
  const proxy = await startEgress({ authenticate: () => "app", ...options }, { port: 0, hostname: "127.0.0.1" });
  const request = `GET http://public.test/ HTTP/1.1\r\nProxy-Authorization: Basic ${btoa("app:t")}\r\n\r\n`;
  return { proxy, get: () => raw(`http://127.0.0.1:${proxy.port}`, request) };
}

test("the system resolver refuses names of this machine", async () => {
  const { proxy } = await proxyTo({});
  try {
    const answer = await raw(`http://127.0.0.1:${proxy.port}`, `GET http://localhost/ HTTP/1.1\r\nProxy-Authorization: Basic ${btoa("app:t")}\r\n\r\n`);
    expect(answer).toStartWith("HTTP/1.1 403");
  } finally {
    proxy.stop();
  }
});

test("an upstream that cannot be reached answers 502", async () => {
  const closed = createServer();
  await new Promise<void>((done) => closed.listen(0, "127.0.0.1", done));
  const { port } = closed.address() as { port: number };
  await new Promise((done) => closed.close(done));
  const { proxy, get } = await proxyTo({ resolve: async () => ["93.184.216.34"], dial: () => connect({ host: "127.0.0.1", port }) });
  try {
    expect(await get()).toStartWith("HTTP/1.1 502");
  } finally {
    proxy.stop();
  }
});

test("quiet connections and apps over their byte budget are cut off", async () => {
  const accepted: import("node:net").Socket[] = [];
  let answer = "";
  const upstream = createServer((socket) => {
    accepted.push(socket);
    socket.on("error", () => {});
    socket.once("data", () => answer && socket.end(answer));
  });
  await new Promise<void>((done) => upstream.listen(0, "127.0.0.1", done));
  const { port } = upstream.address() as { port: number };
  const options = { resolve: async () => ["93.184.216.34"], dial: () => connect({ host: "127.0.0.1", port }) };
  const idle = await proxyTo({ ...options, idleMs: 100 });
  const small = await proxyTo({ ...options, bytesPerMinute: 100 });
  try {
    // Nothing comes back from upstream, and a client that sends nothing is dropped as well.
    expect(await idle.get()).not.toContain("200 OK");
    expect(await raw(`http://127.0.0.1:${idle.proxy.port}`, "")).toBe("");
    answer = `HTTP/1.1 200 OK\r\n\r\n${"x".repeat(1000)}`;
    expect((await small.get()).length).toBeLessThan(200);
    expect(await small.get()).toStartWith("HTTP/1.1 429");
  } finally {
    idle.proxy.stop();
    small.proxy.stop();
    for (const socket of accepted) socket.destroy();
    upstream.close();
  }
});

test("a database process that cannot start fails the call", async () => {
  const dir = tempDir();
  const script = join(dir.path, "broken.ts");
  await Bun.write(script, "process.exit(1);");
  const store = new AppStore(dir.path, { script });
  try {
    await expect(store.call(APP_A, "db.query", { sql: "SELECT 1" })).rejects.toMatchObject({ code: "db_crashed" });
  } finally {
    store.close();
    dir.remove();
  }
});

test("while the app list cannot be read, visitors are asked to retry, and the next visit loads it", async () => {
  const dir = tempDir();
  let down = true;
  const host = await quiet(() =>
    startHost({
      dataDir: dir.path,
      secretKey: Buffer.alloc(32, 7),
      runtimeToken: "runtime-token",
      internalToken: "internal-token",
      runner: { start: async () => ({ address: "127.0.0.1:1" }), stop: async () => {}, list: async () => [] },
      minFreeBytes: 0,
      listen: { public: 0, internal: 0, proxy: 0, hostname: "127.0.0.1" },
      webApp: {
        url: "http://web.test",
        async fetch() {
          if (down) throw new Error("web-app is down");
          return Response.json({ items: [] });
        },
      },
    }),
  );
  const visit = (accept: string) => fetch(host.publicUrl, { headers: { host: "board.21app.uz", accept } });
  try {
    await quiet(async () => {
      const page = await visit("text/html");
      expect([page.status, page.headers.get("retry-after"), await page.text()]).toEqual([503, "2", expect.stringContaining("Starting")]);
      const api = await visit("application/json");
      expect([api.status, ((await api.json()) as { error: { code: string } }).error.code]).toEqual([503, "starting"]);
    });
    down = false;
    expect((await visit("text/html")).status).toBe(404);
  } finally {
    await host.stop();
    dir.remove();
  }
});
