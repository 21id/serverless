import { afterAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { verifyLaunch } from "@21id/app/server";
import { startHost } from "@21id/host";
import { run } from "../src/run.ts";
import { fakeIssuer, tempDir, testContext } from "./helpers.ts";

const APP = "11111111-2222-4333-8444-555555555555";
const b64 = (data: string | ArrayBuffer) => Buffer.from(data as string).toString("base64url");
const stops: (() => unknown)[] = [];
afterAll(async () => {
  for (const stop of stops.reverse()) await stop();
});

/** The parts of web-app the host talks to. */
async function fakeWebApp() {
  const keys = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = { ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: "t" };
  const now = Math.floor(Date.now() / 1000);
  const user = { sub: "s1", nickname: "ada", campus: "Tashkent", wave: "1" };
  const claims = { iss: "https://app.21id.uz", aud: APP, ...user, iat: now, exp: now + 300, jti: "j1", scopes: [] };
  const body = [{ alg: "EdDSA", kid: "t", typ: "21id-launch+jwt" }, claims].map((p) => b64(JSON.stringify(p))).join(".");
  const launch = `${body}.${b64(await crypto.subtle.sign({ name: "Ed25519" }, keys.privateKey, new TextEncoder().encode(body)))}`;
  const fetch = async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname.replace("/api/internal/mini", "");
    const input = request.method === "POST" ? ((await request.json()) as any) : {};
    if (path === "/apps") return Response.json({ items: [{ id: APP, slug: "my-first", status: "approved", hidden: false, listed: true, owner: "owner", domains: [] }] });
    if (path === "/authorize") return Response.json({ allowed: input.access_token === "at1" && input.app_id === APP, user_id: "owner" });
    if (path === "/session") {
      await verifyLaunch(input.launch_data, { appId: input.app_id, keys: [jwk] });
      return Response.json({ session: "21mini_e2e", expires_at: now + 3600, user });
    }
    if (path === "/call" && input.session === "21mini_e2e") return Response.json(user);
    return Response.json({ detail: { code: "invalid_session", message: "no" } }, { status: 401 });
  };
  return { url: "http://web.test", fetch, launch };
}

const freePort = () => {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const { port } = probe;
  probe.stop(true);
  return port!;
};

/** Runs the deployed bundle with the container's own boot script, without Docker. */
function processRunner(internal: () => string) {
  const running = new Map<string, Bun.Subprocess>();
  return {
    async start({ appId, env }: { appId: string; env: Record<string, string> }) {
      const port = freePort();
      const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "../../runner/src/boot.js")], {
        env: {
          PATH: process.env.PATH,
          TMPDIR: tempDir(),
          TWENTYONE_APP_ID: appId,
          TWENTYONE_RPC_TOKEN: env.TWENTYONE_RPC_TOKEN,
          TWENTYONE_RPC_URL: `${internal()}/rpc`,
          TWENTYONE_PORT: String(port),
        },
        stdout: "inherit",
        stderr: "inherit",
      });
      running.set(appId, child);
      return { address: `127.0.0.1:${port}` };
    },
    async stop(appId: string) {
      running.get(appId)?.kill();
      running.delete(appId);
    },
    async list() {
      return [...running.keys()].map((appId) => ({ appId }));
    },
  };
}

describe("init, build, deploy, open, write", () => {
  test("a new project works on the host package", async () => {
    const web = await fakeWebApp();
    let internalUrl = "";
    const host = await startHost({
      dataDir: tempDir(),
      secretKey: Buffer.alloc(32, 1),
      runtimeToken: "runtime",
      webApp: web,
      runner: processRunner(() => internalUrl),
      listen: { public: 0, internal: 0, proxy: 0, hostname: "127.0.0.1" },
    });
    internalUrl = host.internalUrl;
    stops.push(() => host.stop());

    const issuer = fakeIssuer();
    const t = testContext({
      fetch: async (input, init) => {
        const fromIssuer = await issuer.handle(input, init);
        if (fromIssuer) return fromIssuer;
        const url = new URL(String(input));
        expect(url.origin).toBe("https://deploy.21app.uz");
        const headers = new Headers(init?.headers);
        headers.set("host", url.host);
        return fetch(host.publicUrl + url.pathname + url.search, { ...init, headers });
      },
    });
    const cli = async (...args: string[]) => {
      const code = await run([...args, "--json"], t.context);
      const output = JSON.parse(t.out.at(-1)!);
      expect({ code, error: output?.error }).toEqual({ code: 0, error: undefined });
      return output;
    };

    await cli("init", "my-first", "--app", APP);
    t.context.cwd = join(t.home, "my-first");
    await cli("login");
    await cli("build");
    const deployed = await cli("deploy");
    expect(deployed).toMatchObject({ version: 1, url: "https://my-first.21app.uz/" });

    const open = (path: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      headers.set("host", "my-first.21app.uz");
      return fetch(host.publicUrl + path, { ...init, headers });
    };
    const page = await (await open("/")).text();
    expect(page).toContain("Count my visit");
    const script = /<script[^>]+src="([^"]+)"/.exec(page)![1]!;
    expect((await open(new URL(script, "http://x/").pathname)).status).toBe(200);

    const signedIn = (await (await open("/api/21id/session", { method: "POST", body: JSON.stringify({ launch_data: web.launch }) })).json()) as any;
    const visit = async () =>
      (await (await open("/api/visits", { method: "POST", headers: { authorization: `Bearer ${signedIn.session}` } })).json()) as any;
    expect(await visit()).toEqual({ visits: 1 });
    expect(await visit()).toEqual({ visits: 2 });

    // The rest of the CLI speaks the same deploy API.
    expect((await cli("deploy")).version).toBe(2);
    expect(await cli("rollback")).toMatchObject({ version: 1 });
    await cli("secrets", "set", "API_KEY", "placeholder");
    expect((await cli("secrets", "list")).map((s: any) => s.name)).toEqual(["API_KEY"]);
    await cli("secrets", "rm", "API_KEY");
    expect(await visit()).toEqual({ visits: 3 });
    expect(await run(["logs"], t.context)).toBe(0);
  }, 30_000);
});
