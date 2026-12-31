import { describe, expect, test } from "bun:test";
import { hostConfig } from "../../host/src/config.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkEngine, containerSpec, docker, runnerConfig, runnerHandler } from "../src/index.ts";

const strong = (c: string) => `${c}-4f9a0c7e1b8d2356aa90cc13ef7b4d68`;
const lan = { eth0: [{ address: "172.20.0.2" }] } as never;

describe("runner start checks", () => {
  const env = { RUNNER_TOKEN: strong("r") };
  test("defaults to runsc", () => expect(runnerConfig(env, lan).docker.runtime).toBe("runsc"));
  test("production refuses another runtime", () => {
    expect(() => runnerConfig({ ...env, RUNTIME: "runc" }, lan)).toThrow("runsc");
    expect(() => runnerConfig({ ...env, DEV_INSECURE_RUNTIME: "runc" }, lan)).toThrow("development");
    expect(() => runnerConfig({ ...env, NODE_ENV: "production", DEV_INSECURE_RUNTIME: "runc" }, lan)).toThrow();
  });
  test("development may use runc", () => {
    expect(runnerConfig({ ...env, NODE_ENV: "development", DEV_INSECURE_RUNTIME: "runc" }, lan).docker.runtime).toBe("runc");
  });
  test("refuses weak tokens", () => {
    for (const RUNNER_TOKEN of ["", "short", "a".repeat(64), "change-me-0123456789abcdefghijklmnop"]) {
      expect(() => runnerConfig({ RUNNER_TOKEN }, lan)).toThrow("RUNNER_TOKEN");
    }
  });
  test("refuses a public address", () => {
    expect(() => runnerConfig(env, { eth0: [{ address: "93.184.216.34" }] } as never)).toThrow("public");
    expect(() => runnerConfig({ ...env, RUNNER_BIND: "93.184.216.34" }, lan)).toThrow("public");
  });
});

describe("host start checks", () => {
  const env = {
    SECRETS_KEY: Buffer.from(Array.from({ length: 32 }, (_, i) => i * 7)).toString("base64"),
    MINI_RUNTIME_TOKEN: strong("m"),
    RUNNER_TOKEN: strong("r"),
    HOST_INTERNAL_TOKEN: strong("h"),
    RUNNER_URL: "http://runner:7000",
    WEB_APP_URL: "http://web:8000",
    EGRESS_BLOCK: "93.184.216.34",
    SQL_SOCKET: "/run/21id/sql.sock",
  };
  const inside = async () => ["172.20.0.3"];
  test("accepts a sound setup", async () => expect((await hostConfig(env, inside)).maxRunning).toBe(5));
  test.each([
    ["weak runtime token", { MINI_RUNTIME_TOKEN: "password" }],
    ["shared tokens", { RUNNER_TOKEN: strong("m") }],
    ["shared internal token", { HOST_INTERNAL_TOKEN: strong("m") }],
    ["zero key", { SECRETS_KEY: Buffer.alloc(32).toString("base64") }],
    ["short key", { SECRETS_KEY: "YWJj" }],
    ["plain http portal", { PORTAL_ORIGIN: "http://portal.example" }],
    ["portal with a path", { PORTAL_ORIGIN: "https://app.21id.uz/; script-src *" }],
    ["no egress block", { EGRESS_BLOCK: "" }],
    ["databases inside the host", { SQL_SOCKET: "" }],
    ["public runner address", { RUNNER_URL: "http://93.184.216.34:7000" }],
  ])("refuses %s", async (_, change) => {
    await expect(hostConfig({ ...env, ...change }, inside)).rejects.toThrow();
  });
  test("refuses a runner name that resolves publicly", async () => {
    await expect(hostConfig(env, async () => ["93.184.216.34"])).rejects.toThrow("public");
  });
});

test("containers are locked down", () => {
  const spec = containerSpec({ runtime: "runsc", hostContainer: "h", production: true }, "id", { A: "1" }, "net", "172.30.0.2");
  expect(spec.User).toBe("1000:1000");
  expect(spec.HostConfig).toMatchObject({
    Runtime: "runsc",
    NetworkMode: "net",
    ReadonlyRootfs: true,
    CapDrop: ["ALL"],
    SecurityOpt: ["no-new-privileges"],
    Memory: 134217728,
    NanoCpus: 250000000,
    PidsLimit: 64,
    Privileged: false,
  });
  expect(spec.HostConfig).not.toHaveProperty("Binds");
  expect(spec.HostConfig).not.toHaveProperty("Mounts");
});

test("the runner API needs its token and accepts only fixed operations", async () => {
  const started: unknown[] = [];
  const handle = runnerHandler("tok", { start: async (...a: unknown[]) => (started.push(a), { address: "x" }), stop: async () => {}, list: async () => [] } as never);
  const call = (path: string, token?: string, method = "POST") =>
    handle(new Request("http://r" + path, { method, headers: token ? { authorization: `Bearer ${token}` } : {}, body: method === "POST" ? "{}" : undefined }));
  expect((await call("/v1/start")).status).toBe(401);
  expect((await call("/v1/start", "tok2")).status).toBe(401);
  expect((await call("/containers/create", "tok")).status).toBe(404);
  expect((await call("/v1/list", "tok", "GET")).status).toBe(200);
  expect(started).toEqual([]);
});

test("refuses to start when runsc is not installed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sock-"));
  const socket = join(dir, "d.sock");
  const daemon = Bun.serve({ unix: socket, fetch: () => Response.json({ Runtimes: { runc: {} } }) });
  await expect(docker({ runtime: "runsc", hostContainer: "h", production: true, socket }).check()).rejects.toThrow("runsc");
  daemon.stop(true);
  rmSync(dir, { recursive: true });
});

test("refuses an engine that cannot isolate", () => {
  const runsc = (runtimeArgs?: string[]) => ({ runsc: { runtimeArgs } });
  expect(() => checkEngine({ ServerVersion: "27.5.1", Runtimes: runsc() }, "runsc")).toThrow("28");
  expect(() => checkEngine({ ServerVersion: "29.1.0", Runtimes: runsc(["--network=host"]) }, "runsc")).toThrow("network");
  expect(() => checkEngine({ ServerVersion: "28.0.0", Runtimes: runsc(["--platform=systrap"]) }, "runsc")).not.toThrow();
});
