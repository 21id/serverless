// Real containers on the local Docker engine with runc. gVisor is NOT exercised here.
// Run with: INTEGRATION=1 bun test packages/runner/test/docker.integration.test.ts
import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { docker, IMAGE } from "../src/docker.ts";
import { runnerHandler } from "../src/index.ts";
import { APP_A, APP_B, bundle } from "../../host/test/helpers.ts";

const run = test.skipIf(!process.env.INTEGRATION);
const HOST = "21id-test-host";
const PREFIX = "21id-test-app-";
// RUNTIME=runsc on a server with gVisor checks the production isolation.
const RUNTIME = process.env.RUNTIME || "runc";
const engine = docker({ runtime: RUNTIME, hostContainer: HOST, production: true, prefix: PREFIX });
const sh = (...args: string[]) => {
  const result = Bun.spawnSync(["docker", ...args]);
  if (result.exitCode) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
};

const SERVER = `
const rpc = async (method, params) => (await (await fetch(process.env.TWENTYONE_RPC_URL, { method: "POST", headers: { authorization: "Bearer " + process.env.TWENTYONE_RPC_TOKEN }, body: JSON.stringify({ method, params }) })).json()).result;
const attempt = async (url, init) => { try { const r = await fetch(url, { signal: AbortSignal.timeout(2000), ...init }); return r.status; } catch { return "unreachable"; } };
// A raw socket ignores the proxy variables, like hostile code would.
const tcp = async (hostname, port) => {
  const connect = Bun.connect({ hostname, port, socket: { data() {} } }).then((s) => (s.end(), "open"), () => "unreachable");
  return Promise.race([connect, Bun.sleep(2000).then(() => "unreachable")]);
};
export default {
  async fetch(request) {
    const url = new URL(request.url);
    await rpc("db.migrate", { migrations: [{ id: "1", sql: "CREATE TABLE IF NOT EXISTS hits (n)" }] });
    await rpc("db.query", { sql: "INSERT INTO hits VALUES (1)" });
    let readonly = false;
    try { await Bun.write("/usr/x", "x"); } catch { readonly = true; }
    console.log("served");
    return Response.json({
      hits: (await rpc("db.query", { sql: "SELECT count(*) AS n FROM hits" })).rows[0].n,
      uid: process.getuid(),
      readonly,
      direct: await tcp("1.1.1.1", 80),
      metadata: await attempt("http://169.254.169.254/"),
      neighbour: await tcp(url.searchParams.get("other"), 3000),
      // The server's own network gateway must not answer either.
      gateway: await tcp(url.searchParams.get("gateway"), Number(url.searchParams.get("port"))),
      gvisor: (await import("node:os")).release().includes("gvisor"),
      publicListener: await attempt("http://host.internal:8080/", { headers: { host: "app1.21app.uz" }, proxy: "" }),
    });
  },
};`;

let web: ReturnType<typeof Bun.serve>;
let runner: ReturnType<typeof Bun.serve>;
let url: string;
let gateway: string;

beforeAll(async () => {
  if (!process.env.INTEGRATION) return;
  const apps = [APP_A, APP_B].map((id, i) => ({ id, slug: `app${i}`, status: "approved", hidden: false, listed: true, owner: `owner${i}`, domains: [] }));
  web = Bun.serve({
    port: 0,
    fetch: (r) => Response.json(new URL(r.url).pathname.endsWith("/apps") ? { items: apps } : { allowed: true, user_id: "u" }),
  });
  runner = Bun.serve({ port: 0, fetch: runnerHandler("runner-token", engine) });
  gateway = sh("network", "inspect", "bridge", "-f", "{{(index .IPAM.Config 0).Gateway}}");
  await engine.check();
  const packages = join(import.meta.dir, "../..");
  const env = {
    NODE_ENV: "development",
    DATA_DIR: "/tmp/data",
    // Only the runner's address may visit: an app is not the proxy.
    EDGE_PROXY: "edge.test",
    SECRETS_KEY: Buffer.alloc(32, 1).toString("base64"),
    MINI_RUNTIME_TOKEN: "runtime-token",
    RUNNER_TOKEN: "runner-token",
    HOST_INTERNAL_TOKEN: "internal-token",
    RUNNER_URL: `http://host.docker.internal:${runner.port}`,
    WEB_APP_URL: `http://host.docker.internal:${web.port}`,
  };
  sh(
    "run", "-d", "--rm", "--name", HOST, "--add-host", "host.docker.internal:host-gateway", "--add-host", `edge.test:${gateway}`,
    "-p", "127.0.0.1::8080", "-v", `${packages}:/srv/packages:ro`,
    ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
    IMAGE, "bun", "/srv/packages/host/src/main.ts",
  );
  url = `http://${sh("port", HOST, "8080/tcp").split("\n")[0]}`;
  for (let i = 0; i < 50; i++) {
    if (await fetch(url).catch(() => null)) return;
    await Bun.sleep(200);
  }
  throw new Error(sh("logs", HOST));
}, 120_000);

afterAll(async () => {
  if (!process.env.INTEGRATION) return;
  for (const id of [APP_A, APP_B]) await engine.stop(id);
  Bun.spawnSync(["docker", "rm", "-f", HOST]);
  web.stop(true);
  runner.stop(true);
}, 60_000);

run(
  "deploy, serve from real containers, and stay contained",
  async () => {
    for (const id of [APP_A, APP_B]) {
      const deployed = await fetch(`${url}/v1/apps/${id}/deployments`, {
        method: "POST",
        headers: { host: "deploy.21app.uz", authorization: "Bearer t" },
        body: bundle(id, SERVER) as BodyInit,
      });
      expect(deployed.status).toBe(201);
    }
    const call = async (i: number, other: string) => {
      const response = await fetch(`${url}/api/x?other=${other}&gateway=${gateway}&port=${runner.port}`, { headers: { host: `app${i}.21app.uz` } });
      if (!response.ok) throw new Error(`${response.status} ${await response.text()}\n${sh("logs", HOST)}`);
      return response.json();
    };
    expect(await call(1, "none")).toMatchObject({ hits: 1 });
    expect(await call(0, PREFIX + APP_B)).toEqual({
      hits: 1,
      uid: 1000,
      readonly: true,
      direct: "unreachable",
      metadata: 403,
      neighbour: "unreachable",
      gateway: "unreachable",
      gvisor: RUNTIME === "runsc",
      publicListener: 404,
    });
    expect((await engine.list()).map((c) => c.appId).sort()).toEqual([APP_A, APP_B]);
    expect(await engine.stats()).toHaveLength(2);
    await Bun.sleep(500);
    const logs = await (await fetch(`${url}/v1/apps/${APP_A}/logs`, { headers: { host: "deploy.21app.uz", authorization: "Bearer t" } })).json();
    const messages = (logs as { items: { message: string }[] }).items.map((e) => e.message);
    expect(messages).toContain("served");
    expect(messages).toContain("blocked 169.254.169.254");
  },
  60_000,
);
