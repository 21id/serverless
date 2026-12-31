// The Docker client against a stand-in engine on a unix socket.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BadRequest, docker, IMAGE, LABEL } from "../src/docker.ts";

const APP = "11111111-1111-4111-8111-111111111111";
let dir: string;
let engine: ReturnType<typeof Bun.serve>;
let calls: { route: string; body: any }[] = [];
let replies: Record<string, () => Response> = {};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "21id-docker-"));
  engine = Bun.serve({
    unix: join(dir, "d.sock"),
    async fetch(request) {
      const url = new URL(request.url);
      const route = `${request.method} ${url.pathname}`;
      calls.push({ route, body: await request.json().catch(() => undefined) });
      return replies[route]?.() ?? Response.json({});
    },
  });
});
afterAll(async () => {
  await engine.stop(true);
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  calls = [];
  replies = {};
});

const client = (extra: Partial<Parameters<typeof docker>[0]> = {}) =>
  docker({ runtime: "runsc", hostContainer: "host", production: true, socket: join(dir, "d.sock"), ...extra });
const routes = () => calls.map((c) => c.route);
const network = `21id-app-${APP}`;
const hostUp = () => Response.json({ NetworkSettings: { Networks: { [network]: { IPAddress: "10.0.0.2" } } } });

describe("start and stop", () => {
  test("each app gets a fresh internal, isolated network and a locked-down container", async () => {
    replies["GET /containers/host/json"] = hostUp;
    expect(await client().start(APP, { TOKEN: "t" })).toEqual({ address: `${network}:3000` });
    expect(routes().slice(0, 3)).toEqual([`DELETE /containers/${network}`, `POST /networks/${network}/disconnect`, `DELETE /networks/${network}`]);
    const created = calls.find((c) => c.route === "POST /networks/create")!.body;
    expect([created.Internal, created.Options["com.docker.network.bridge.gateway_mode_ipv4"]]).toEqual([true, "isolated"]);
    const spec = calls.find((c) => c.route === "POST /containers/create")!.body;
    expect(spec.HostConfig).toMatchObject({ Runtime: "runsc", NetworkMode: network, ReadonlyRootfs: true, Privileged: false, CapDrop: ["ALL"], ExtraHosts: ["host.internal:10.0.0.2"] });
    expect(spec.Env).toContain("TOKEN=t");
    expect(spec.Labels).toEqual({ [LABEL]: APP });
    expect(routes().at(-1)).toBe(`POST /containers/${network}/start`);
  });

  test("a failed start leaves no container or network behind", async () => {
    replies["GET /containers/host/json"] = hostUp;
    replies[`POST /containers/${network}/start`] = () => new Response("boom", { status: 500 });
    await expect(client().start(APP, {})).rejects.toThrow("500 boom");
    expect(routes().slice(-3)).toEqual([`DELETE /containers/${network}`, `POST /networks/${network}/disconnect`, `DELETE /networks/${network}`]);
  });

  test("hostile ids and environments never reach Docker", async () => {
    for (const id of ["../host", "host", `${APP}/json`, 5, undefined]) {
      await expect(client().stop(id)).rejects.toBeInstanceOf(BadRequest);
      await expect(client().start(id, {})).rejects.toBeInstanceOf(BadRequest);
    }
    for (const env of [null, "A=1", { "A=B": "1" }, { a: "1" }, { A: 1 }, { A: "x\0y" }])
      await expect(client().start(APP, env)).rejects.toBeInstanceOf(BadRequest);
    expect(calls).toEqual([]);
  });
});

test("lists and measures only the containers of this runner", async () => {
  replies["GET /containers/json"] = () =>
    Response.json([
      { Id: "one", Names: [`/${network}`], Labels: { [LABEL]: APP }, State: "running" },
      { Id: "two", Names: ["/other-test-run"], Labels: { [LABEL]: "x" }, State: "running" },
    ]);
  replies["GET /containers/one/stats"] = () => Response.json({ memory_stats: { usage: 7 }, cpu_stats: { cpu_usage: { total_usage: 9 } } });
  expect(await client().list()).toEqual([{ appId: APP, state: "running" }]);
  expect(await client().stats()).toEqual([{ appId: APP, memory_bytes: 7, cpu_ns: 9 }]);
  replies["GET /containers/one/stats"] = () => new Response("gone", { status: 404 });
  expect(await client().stats()).toEqual([{ appId: APP, memory_bytes: 0, cpu_ns: 0 }]);
});

describe("startup check", () => {
  const info = (runtimes: object) => () => Response.json({ ServerVersion: "28.0.0", Runtimes: runtimes });
  const image = `GET /images/${IMAGE}/json`;

  test("refuses a missing runtime", async () => {
    replies["GET /info"] = info({ runc: {} });
    await expect(client().check()).rejects.toThrow("'runsc' is not installed");
  });

  test("pulls the pinned image once and accepts only a kernel that is really gVisor", async () => {
    replies["GET /info"] = info({ runsc: {} });
    let asked = 0;
    replies[image] = () => (asked++ ? Response.json({ Id: "img" }) : new Response("{}", { status: 404 }));
    replies["GET /containers/21id-app-probe/logs"] = () => new Response("Starting gVisor...");
    await client().check();
    expect(routes()).toContain("POST /images/create");
    expect(routes().at(-1)).toBe("DELETE /containers/21id-app-probe");

    calls = [];
    replies[image] = () => Response.json({ Id: "img" });
    replies["GET /containers/21id-app-probe/logs"] = () => new Response("Linux version 6.1");
    await expect(client().check()).rejects.toThrow("gVisor");
    expect(routes()).not.toContain("POST /images/create");
    expect(routes().at(-1)).toBe("DELETE /containers/21id-app-probe");
  });

  test("development with runc needs no probe", async () => {
    replies["GET /info"] = info({ runc: {} });
    replies[image] = () => Response.json({ Id: "img" });
    await client({ runtime: "runc", production: false }).check();
    expect(routes()).toEqual(["GET /info", image]);
  });
});
