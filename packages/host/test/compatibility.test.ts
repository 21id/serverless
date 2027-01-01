import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { CHANGES, DEFAULT_DATE, has, NEWEST_DATE, parseCompatibility } from "../src/compatibility.ts";
import { startHost, type HostedApp } from "../src/index.ts";
import { APP_A, APP_B, bundle, tempDir } from "./helpers.ts";

const VISITOR = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
const SERVER = "export default {}";

test("the registry is in order and its names are unique", () => {
  const dates = CHANGES.map((c) => c.since);
  expect(dates).toEqual([...dates].sort());
  const names = CHANGES.flatMap((c) => [c.flag, c.off_flag]);
  expect(new Set(names).size).toBe(names.length);
  expect(DEFAULT_DATE < dates[0]!).toBe(true);
});

test("a release gets what its date and flags say", () => {
  expect(has(undefined, "optional_sign_in")).toBe(false);
  expect(has({}, "optional_sign_in")).toBe(false);
  expect(has({ compatibility_date: "2026-12-31" }, "optional_sign_in")).toBe(false);
  expect(has({ compatibility_date: "2027-01-01" }, "optional_sign_in")).toBe(true);
  expect(has({ compatibility_date: "2027-01-01", compatibility_flags: ["sign_in_on_open"] }, "optional_sign_in")).toBe(false);
  expect(has({ compatibility_date: "2026-12-31", compatibility_flags: ["optional_sign_in"] }, "optional_sign_in")).toBe(true);
  expect(() => has({}, "nope")).toThrow();
});

test.each([
  [{ compatibility_date: "2027-02-30" }, "must be a date"],
  [{ compatibility_date: 20270101 }, "must be a date"],
  [{ compatibility_date: "2999-01-01" }, "later than"],
  [{ compatibility_flags: "optional_sign_in" }, "must be a list"],
  [{ compatibility_flags: ["nope"] }, "Unknown compatibility flag"],
  [{ compatibility_flags: ["__proto__"] }, "Unknown compatibility flag"],
  [{ compatibility_flags: ["optional_sign_in", "sign_in_on_open"] }, "cannot be used together"],
])("%j is refused", (source, message) => expect(() => parseCompatibility(source)).toThrow(message));

// One host whose app servers are functions of this file.
const dir = tempDir();
let answer: (request: Request) => Response | Promise<Response> = () => new Response("ok");
const servers = new Map<string, Bun.Server<undefined>>();
const tokens = new Map<string, string>();
const env = new Map<string, Record<string, string>>();
const app = (id: string, slug: string): HostedApp => ({ id, slug, status: "approved", hidden: false, listed: true, owner: slug, domains: [], release: null });
const apps = [app(APP_A, "one"), app(APP_B, "two")];
let released: any[] = [];
let releaseDown = false;
let peopleDown = false;
let ai: (request: Request) => Response | Promise<Response> = () => Response.json({});
let host: Awaited<ReturnType<typeof startHost>>;

beforeAll(async () => {
  host = await startHost({
    dataDir: dir.path,
    secretKey: Buffer.alloc(32, 7),
    runtimeToken: "runtime-token",
    internalToken: "internal-token",
    requestsPerMinute: 10_000,
    deploysPerMinute: 1000,
    minFreeBytes: 0,
    apiTimeoutMs: 300,
    streamTimeoutMs: 900,
    listen: { public: 0, internal: 0, proxy: 0, hostname: "127.0.0.1" },
    runner: {
      async start({ appId, env: given }) {
        tokens.set(appId, given.TWENTYONE_RPC_TOKEN!);
        env.set(appId, given);
        const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => (r.url.endsWith("/_21id/ready") ? new Response("") : answer(r)) });
        servers.set(appId, server);
        return { address: `127.0.0.1:${server.port}` };
      },
      async stop(appId) {
        servers.get(appId)?.stop(true);
        servers.delete(appId);
      },
      list: async () => [],
    },
    webApp: {
      url: "http://web.test",
      async fetch(request) {
        const { pathname } = new URL(request.url);
        if (pathname.startsWith("/api/internal/mini/ai/")) return ai(request);
        const body: any = request.method === "POST" ? await request.json() : null;
        if (pathname.endsWith("/apps")) return Response.json({ items: structuredClone(apps) });
        if (pathname.endsWith("/release")) {
          if (releaseDown) return new Response(null, { status: 503 });
          released.push(body);
          const { app_id, ...release } = body;
          apps.find((a) => a.id === app_id)!.release = release;
          return new Response(null, { status: 204 });
        }
        if (pathname.endsWith("/people")) return peopleDown ? new Response(null, { status: 503 }) : Response.json({ items: { u1: "ada" } });
        return Response.json({ allowed: true, user_id: "u1" });
      },
    },
  });
});
afterAll(async () => {
  await host.stop();
  dir.remove();
});
beforeEach(() => (released = []));

const manage = (path: string, init: RequestInit = {}, id = APP_A) =>
  fetch(`${host.publicUrl}/v1/apps/${id}/${path}`, { ...init, headers: { host: "deploy.21app.uz", authorization: "Bearer t" } });
const deploy = async (manifest: object, id = APP_A) => manage("deployments", { method: "POST", body: bundle(id, SERVER, manifest as any) as BodyInit }, id);
const visit = (path: string, init: RequestInit = {}, slug = "one") => fetch(host.publicUrl + path, { ...init, headers: { host: `${slug}.21app.uz`, ...init.headers } });
const NEW = { compatibility_date: NEWEST_DATE };

test("each release keeps its own date, and a rollback brings it back to web-app", async () => {
  expect((await deploy({ compatibility_date: "2999-01-01" })).status).toBe(422);
  expect((await deploy({ compatibility_flags: ["nope"] })).status).toBe(422);
  await deploy({});
  expect(released.at(-1)).toEqual({ app_id: APP_A, version: 1, compatibility_date: DEFAULT_DATE, compatibility_flags: [] });
  await deploy({ ...NEW, compatibility_flags: ["buffered_answers"] });
  expect(released.at(-1)).toEqual({ app_id: APP_A, version: 2, compatibility_date: NEWEST_DATE, compatibility_flags: ["buffered_answers"] });
  const { items } = (await (await manage("deployments")).json()) as any;
  expect(items.map((v: any) => [v.version, v.compatibility_date, v.by_name])).toEqual([[2, NEWEST_DATE, "ada"], [1, DEFAULT_DATE, "ada"]]);
  expect(await (await manage("rollback", { method: "POST" })).json()).toEqual({ version: 1, compatibility_date: DEFAULT_DATE });
  expect(released.at(-1)).toMatchObject({ version: 1, compatibility_date: DEFAULT_DATE });
});

test("a release web-app missed is told again by the next refresh, and a known one is not", async () => {
  releaseDown = true;
  await deploy(NEW);
  expect(released).toEqual([]);
  releaseDown = false;
  await host.refresh();
  expect(released).toHaveLength(1);
  await host.refresh();
  expect(released).toHaveLength(1);
});

test("only the visitor id passes, only as a UUID and only to a release that opens without sign-in", async () => {
  answer = (r) => Response.json(Object.fromEntries(r.headers));
  const sent = async (id: string) => (await visit("/api/x", { headers: { "x-21id-visitor": id, "x-21id-widget": "w", "x-21id-schedule": "s" } })).json() as Promise<any>;
  await deploy(NEW);
  const seen = await sent(VISITOR.toUpperCase());
  expect(seen["x-21id-visitor"]).toBe(VISITOR);
  expect(Object.keys(seen).filter((name) => name.startsWith("x-21id-"))).toEqual(["x-21id-visitor"]);
  expect((await sent("'; DROP"))["x-21id-visitor"]).toBeUndefined();
  await deploy({});
  expect((await sent(VISITOR))["x-21id-visitor"]).toBeUndefined();
});

/** An event stream that writes `chunks` lines, one every 100 ms. */
const events = (chunks: number, onCancel = () => {}) => () => {
  let n = 0;
  return new Response(
    new ReadableStream({
      async pull(c) {
        if (n++ === chunks) return c.close();
        await Bun.sleep(100);
        c.enqueue(new TextEncoder().encode(`data: ${n}\n\n`));
      },
      cancel: onCancel,
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
};

test("an event stream is passed on as it comes, past the ordinary limit and not past its own", async () => {
  await deploy(NEW);
  answer = events(6);
  const began = Date.now();
  const response = await visit("/api/chat");
  const reader = response.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain("data: 1");
  expect(Date.now() - began).toBeLessThan(400);
  let rest = "";
  for (let part = await reader.read(); !part.done; part = await reader.read()) rest += new TextDecoder().decode(part.value);
  expect(rest).toContain("data: 6");

  let cancelled = false;
  answer = events(1000, () => (cancelled = true));
  const endless = await visit("/api/chat");
  const text = await endless.text().catch(() => "cut");
  expect(text).not.toContain("data: 20");
  for (let i = 0; i < 50 && !cancelled; i++) await Bun.sleep(10);
  expect(cancelled).toBe(true);
});

test("everything else still ends at the ordinary limit", async () => {
  answer = async () => (await Bun.sleep(600), new Response("late"));
  expect((await visit("/api/slow")).status).toBe(504);
  // A slow answer does not become a long one by name only.
  answer = () => new Response(events(6)().body, { headers: { "content-type": "application/json" } });
  expect((await visit("/api/slow")).status).toBe(504);
  await deploy({});
  answer = events(6);
  expect((await visit("/api/chat")).status).toBe(504);
  answer = events(1);
  expect(await (await visit("/api/chat")).text()).toBe("data: 1\n\n");
});

test("streams have places of their own, and leaving gives the place back", async () => {
  await deploy(NEW);
  answer = events(1000);
  const from = (address: number) => visit("/api/chat", { headers: { "x-forwarded-for": `10.0.0.${address}` } });
  const open = await Promise.all([1, 1, 1].map(from));
  // One visitor has three places of an app; the others are still free.
  expect((await from(1)).status).toBe(503);
  open.push(...(await Promise.all([2, 2, 2, 3, 3, 3, 4].map(from))));
  expect(open.map((r) => r.status)).toEqual(Array(10).fill(200));
  expect((await from(5)).status).toBe(503);
  answer = () => new Response("quick");
  expect(await (await visit("/api/x")).text()).toBe("quick");
  await Promise.all(open.map((r) => r.body!.cancel()));
  await Bun.sleep(100);
  answer = events(1);
  expect((await visit("/api/chat")).status).toBe(200);
});

test("app servers reach the AI API with their own token and the student's session only", async () => {
  await deploy(NEW);
  answer = () => new Response("up");
  await visit("/api/x");
  expect(env.get(APP_A)!.TWENTYONE_AI_URL).toMatch(/\/ai$/);
  const seen: Record<string, string | null>[] = [];
  ai = async (r) => {
    const named = (name: string) => r.headers.get(name);
    seen.push({ path: new URL(r.url).pathname, auth: named("authorization"), app: named("x-21id-app"), session: named("x-21id-session"), body: await r.text() });
    return events(2)();
  };
  const call = (key: string, path = "chat/completions", init: RequestInit = { method: "POST", body: '{"a":1}' }) =>
    // A container may send what it likes: it is not passed on.
    fetch(`${host.internalUrl}/ai/${path}`, { ...init, headers: { authorization: `Bearer ${key}`, "x-21id-app": APP_B, "x-21id-session": "forged" } });
  const token = tokens.get(APP_A)!;
  const good = await call(`${token}.21mini_abc`);
  expect(good.headers.get("content-type")).toContain("text/event-stream");
  expect(await good.text()).toBe("data: 1\n\ndata: 2\n\n");
  expect(seen).toEqual([{ path: "/api/internal/mini/ai/chat/completions", auth: "Bearer runtime-token", app: APP_A, session: "21mini_abc", body: '{"a":1}' }]);
  for (const bad of ["21mini_abc", token, `${token}.`, `nope.21mini_abc`, `${token}.a b`]) expect((await call(bad)).status).toBe(401);
  expect((await call(`${token}.21mini_abc`, "../internal/mini/apps")).status).toBe(401);
  expect((await call(`${token}.21mini_abc`, "models")).status).toBe(405);
  expect(seen).toHaveLength(1);
  const large = await call(`${token}.21mini_abc`, "chat/completions", { method: "POST", body: "x".repeat(8 * 1024 * 1024 + 1) }).catch(() => ({ status: 413 }));
  expect(large.status).toBe(413);
  // Ordinary runtime calls keep their own, smaller limit.
  const rpc = await fetch(`${host.internalUrl}/rpc`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ method: "x".repeat(3 * 1024 * 1024) }) });
  expect(rpc.status).toBe(413);
  ai = () => {
    throw new Error("down");
  };
  const down = await call(`${token}.21mini_abc`);
  expect([down.status, ((await down.json()) as any).error.code]).toEqual([503, "ai_unavailable"]);
});

test("old versions make room before a deploy is refused, never the live or a pinned one", async () => {
  const other = tempDir();
  const list = [{ ...app(APP_A, "one"), pinned_deployments: [1] }];
  const body = bundle(APP_A, undefined, {}, [["public/big.bin", "x".repeat(20_000)]]);
  const small = await startHost({
    dataDir: other.path,
    secretKey: Buffer.alloc(32, 7),
    runtimeToken: "runtime-token",
    deploysPerMinute: 1000,
    minFreeBytes: 0,
    ownerBytes: 170_000,
    listen: { public: 0, internal: 0, proxy: 0, hostname: "127.0.0.1" },
    runner: { start: async () => ({ address: "" }), stop: async () => {}, list: async () => [] },
    webApp: { url: "http://web.test", fetch: (r) => Response.json(r.url.endsWith("/apps") ? { items: list } : { allowed: true, user_id: "u" }) },
  });
  const at = (path: string, init: RequestInit = {}) => fetch(`${small.publicUrl}/v1/apps/${APP_A}/${path}`, { ...init, headers: { host: "deploy.21app.uz", authorization: "Bearer t" } });
  for (let i = 0; i < 14; i++) expect((await at("deployments", { method: "POST", body: body as BodyInit })).status).toBe(201);
  const kept = ((await (await at("deployments")).json()) as any).items.map((v: any) => v.version);
  expect(kept[0]).toBe(14);
  expect(kept).toContain(1);
  expect(kept).not.toContain(2);
  expect(kept.length).toBeGreaterThanOrEqual(6);
  await small.stop();
  other.remove();
});

test("the kept versions still list when web-app cannot name who deployed", async () => {
  await deploy(NEW);
  peopleDown = true;
  try {
    const { items } = (await (await manage("deployments")).json()) as any;
    expect(items[0]).toMatchObject({ compatibility_date: NEWEST_DATE, by: "u1", by_name: null, active: true });
  } finally {
    peopleDown = false;
  }
});

test("one app has eight AI calls open at once; the next is refused, and an ended one frees its place", async () => {
  await deploy(NEW);
  answer = () => new Response("up");
  await visit("/api/x");
  const key = `${tokens.get(APP_A)}.21mini_abc`;
  const call = () => fetch(`${host.internalUrl}/ai/models`, { headers: { authorization: `Bearer ${key}` } });
  ai = events(1000);
  const open = await Promise.all(Array.from({ length: 8 }, call));
  const refused = await call();
  expect([refused.status, ((await refused.json()) as any).error.code]).toEqual([429, "rate_limited"]);
  await Promise.all(open.map((r) => r.body!.cancel()));
  await Bun.sleep(100);
  // An answer without a body gives its place back at once.
  ai = () => new Response(null, { status: 204 });
  for (let i = 0; i < 10; i++) expect((await call()).status).toBe(204);
});

test("only web-app asks the host to reload, and an app that answers too much or breaks is an error", async () => {
  const refresh = (token: string) => fetch(`${host.internalUrl}/internal/refresh`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
  expect((await refresh("guess")).status).toBe(401);
  await deploy(NEW);
  answer = () => new Response("x".repeat(8 * 1024 * 1024 + 1));
  const large = await visit("/api/x");
  expect([large.status, ((await large.json()) as any).error.code]).toEqual([502, "response_too_large"]);
});
