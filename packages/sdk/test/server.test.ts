import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { api21, Api21Error, db, files, handleSession, kv, log, RpcError, school21, secrets, SESSION_PATH, session, verifyLaunch, visitor, mail, screens } from "../src/server.ts";

// A stand-in for the runtime: it records each call and answers what the test queued.
let calls: { method: string; params: any; auth: string | null }[] = [];
let answer: (method: string, params: any) => Response;
const kept = { ...process.env };
let runtime: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  runtime = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const { method, params } = (await request.json()) as { method: string; params: any };
      calls.push({ method, params, auth: request.headers.get("authorization") });
      return answer(method, params);
    },
  });
  process.env.TWENTYONE_RPC_URL = `http://127.0.0.1:${runtime.port}/rpc`;
  process.env.TWENTYONE_RPC_TOKEN = "app-token";
  process.env.TWENTYONE_APP_ID = "app1";
});
afterAll(async () => {
  await runtime.stop(true);
  for (const name of ["TWENTYONE_RPC_URL", "TWENTYONE_RPC_TOKEN", "TWENTYONE_APP_ID"]) {
    if (kept[name] === undefined) delete process.env[name];
    else process.env[name] = kept[name];
  }
});
beforeEach(() => {
  calls = [];
  answer = () => Response.json({ result: {} });
});

const fail = (status: number, code: string) => () => Response.json({ error: { code, message: code, retry_after: 3 } }, { status });
const post = (body: string) => new Request(`https://a.21app.uz${SESSION_PATH}`, { method: "POST", body });
const withToken = (token: string) => new Request("https://a.21app.uz/api/x", { headers: { authorization: `Bearer ${token}` } });

describe("session route", () => {
  test("leaves other paths alone, names the app on GET and refuses other methods", async () => {
    expect(await handleSession(new Request("https://a.21app.uz/api/other"))).toBeNull();
    const got = (await handleSession(new Request(`https://a.21app.uz${SESSION_PATH}`)))!;
    expect(await got.json()).toEqual({ appId: "app1" });
    expect(got.headers.get("cache-control")).toBe("no-store");
    expect((await handleSession(new Request(`https://a.21app.uz${SESSION_PATH}`, { method: "PUT" })))!.status).toBe(405);
  });

  test("passes only the credential on, never other fields of the body", async () => {
    answer = () => Response.json({ result: { session: "21mini_s", user: { sub: "u" } } });
    for (const [body, params] of [
      [{ launch_data: "l", appId: "other", access_token: "a" }, { launch_data: "l" }],
      [{ access_token: "a", sub: "admin" }, { access_token: "a" }],
    ]) {
      const response = (await handleSession(post(JSON.stringify(body))))!;
      expect(await response.json()).toEqual({ session: "21mini_s", user: { sub: "u" } });
      expect(calls.at(-1)).toEqual({ method: "session", params, auth: "Bearer app-token" });
    }
  });

  test("refuses a body without a credential before calling the runtime", async () => {
    for (const body of ["", "nonsense", "null", "{}", '{"launch_data":5}']) expect((await handleSession(post(body)))!.status).toBe(400);
    expect(calls).toEqual([]);
  });

  test("answers 401 for a refused credential and 502 when 21ID fails", async () => {
    answer = fail(403, "bad_launch");
    const refused = (await handleSession(post('{"launch_data":"x"}')))!;
    expect([refused.status, await refused.json()]).toEqual([401, { error: "bad_launch" }]);
    answer = fail(503, "upstream");
    expect((await handleSession(post('{"launch_data":"x"}')))!.status).toBe(502);
  });
});

describe("session()", () => {
  test("only a mini-app session token is checked at all", async () => {
    expect(await session(new Request("https://a.21app.uz/"))).toBeNull();
    expect(await session(withToken("eyJ-portal-token"))).toBeNull();
    expect(calls).toEqual([]);
  });

  test("returns the student 21ID names, null once revoked, and does not hide other failures", async () => {
    answer = () => Response.json({ result: { sub: "u1", nickname: "ada" } });
    expect(await session(withToken("21mini_t"))).toEqual({ token: "21mini_t", user: { sub: "u1", nickname: "ada" } });
    expect(calls[0]!.params).toEqual({ api: "21id", method: "me", params: {}, session: "21mini_t" });
    for (const code of ["invalid_session", "consent_required"]) {
      answer = fail(401, code);
      expect(await session(withToken("21mini_t"))).toBeNull();
    }
    answer = fail(429, "rate_limited");
    const error = await session(withToken("21mini_t")).catch((e) => e);
    expect(error).toBeInstanceOf(RpcError);
    expect([error.code, error.status, error.retryAfter]).toEqual(["rate_limited", 429, 3]);
  });
});

describe("runtime calls", () => {
  test("a broken answer is an error, never a result", async () => {
    for (const reply of [() => new Response("<html>", { status: 200 }), () => Response.json({ result: 1 }, { status: 500 })]) {
      answer = reply;
      await expect(kv.get("a")).rejects.toMatchObject({ code: "rpc_failed", message: "Runtime call failed" });
    }
  });

  test("outside a runtime the call says so instead of reaching anywhere", async () => {
    const token = process.env.TWENTYONE_RPC_TOKEN;
    delete process.env.TWENTYONE_RPC_TOKEN;
    try {
      await expect(kv.get("a")).rejects.toThrow("No 21ID runtime");
    } finally {
      process.env.TWENTYONE_RPC_TOKEN = token;
    }
    expect(calls).toEqual([]);
  });

  test("blobs cross the wire both ways as bytes", async () => {
    const bytes = new Uint8Array([0, 255, 7]);
    const blob = { $blob: Buffer.from(bytes).toString("base64") };
    answer = () => Response.json({ result: { rows: [{ b: blob, n: 1, z: null }], changes: 0, lastInsertRowid: 0 } });
    expect((await db.query("SELECT ?", [bytes])).rows).toEqual([{ b: bytes, n: 1, z: null }]);
    expect(calls[0]!.params).toEqual({ sql: "SELECT ?", params: [blob] });
    answer = () => Response.json({ result: { results: [{ rows: [{ b: blob }] }] } });
    expect((await db.batch([{ sql: "SELECT ?", params: [bytes] }, { sql: "SELECT 1" }]))[0]!.rows).toEqual([{ b: bytes }]);
    expect(calls[1]!.params.statements).toEqual([{ sql: "SELECT ?", params: [blob] }, { sql: "SELECT 1" }]);
    answer = () => Response.json({ result: { applied: ["1"] } });
    expect(await db.migrate([{ id: "1", sql: "CREATE TABLE t (a)" }])).toEqual({ applied: ["1"] });
  });

  test("key-value and 21ID calls send what was asked for", async () => {
    await kv.set("k", 1, { ttl: 5 });
    await kv.delete("k");
    await kv.list({ prefix: "a" });
    expect(calls.map((c) => [c.method, c.params])).toEqual([
      ["kv.set", { key: "k", value: 1, ttl: 5 }],
      ["kv.delete", { key: "k" }],
      ["kv.list", { prefix: "a" }],
    ]);
    calls = [];
    const user = { token: "21mini_t", user: { sub: "u", nickname: "n" } };
    await api21("contacts", user);
    await school21("campuses", null, { page: 1 });
    expect(calls.map((c) => c.params)).toEqual([
      { api: "21id", method: "contacts", params: {}, session: "21mini_t" },
      { api: "school21", method: "campuses", params: { page: 1 }, session: null },
    ]);
  });

  test("secrets come from the environment and a missing one stops the app", () => {
    expect(secrets.get("TWENTYONE_APP_ID")).toBe("app1");
    expect(secrets.require("TWENTYONE_APP_ID")).toBe("app1");
    expect(() => secrets.require("NOT_SET_ANYWHERE")).toThrow("21id secrets set NOT_SET_ANYWHERE");
  });

  test("log goes to the console the host collects", () => {
    const { log: l, warn, error } = console;
    const seen: string[] = [];
    console.log = (m) => seen.push(`log ${m}`);
    console.warn = (m) => seen.push(`warn ${m}`);
    console.error = (m) => seen.push(`error ${m}`);
    try {
      log.info("a");
      log.warn("b");
      log.error("c");
    } finally {
      Object.assign(console, { log: l, warn, error });
    }
    expect(seen).toEqual(["log a", "warn b", "error c"]);
  });
});

describe("launch keys", () => {
  const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const data = `${enc({ alg: "EdDSA", typ: "21id-launch+jwt", kid: "rotated" })}.${enc({})}.AA`;
  const verify = (keysUrl: string, reply: () => Response) =>
    verifyLaunch(data, { appId: "app1", keysUrl, fetch: async () => reply() }).catch((e) => e.code ?? e);

  test("an unreachable or unusable key list is reported and never cached", async () => {
    expect(await verify("https://keys.test/down", () => new Response("no", { status: 500 }))).toBe("keys_unavailable");
    expect(await verify("https://keys.test/empty", () => Response.json({}))).toBe("keys_unavailable");
    expect(await verify("https://keys.test/empty", () => Response.json({ keys: [] }))).toBe("unknown_key");
  });
});

describe("visitors", () => {
  test("own data without a session is refused as unauthenticated, without a runtime call", async () => {
    for (const refused of [api21("me", null), school21("profile", null)]) {
      await expect(refused).rejects.toBeInstanceOf(Api21Error);
      await refused.catch((error) => expect(error).toMatchObject({ status: 401, code: "unauthenticated" }));
    }
    expect(calls).toEqual([]);
    await school21("campuses", null);
    expect(calls).toHaveLength(1);
  });

  test("the visitor id is a UUID or nothing", () => {
    const from = (id?: string) => visitor(new Request("https://a.21app.uz/api/x", { headers: id ? { "x-21id-visitor": id } : {} }));
    expect(from("3F2504E0-4F89-41D3-9A0C-0305E82C3301")).toBe("3f2504e0-4f89-41d3-9a0c-0305e82c3301");
    for (const bad of [undefined, "ada", "3f2504e0-4f89-41d3-9a0c-0305e82c3301x", "'; DROP TABLE x; --"]) expect(from(bad)).toBeNull();
  });
});

describe("files", () => {
  test("asks the platform by name, without anybody's session", async () => {
    await files.upload("a.txt", { type: "text/plain", size: 2, sha256: "h", maxAge: 60, userId: "u" });
    await files.complete("up");
    await files.link("a.txt", { download: true });
    await files.list();
    await files.list("p/", "c");
    await files.remove("a.txt");
    await files.usage();
    expect(calls.map((c) => c.params)).toEqual(
      [
        ["upload", { path: "a.txt", type: "text/plain", size: 2, sha256: "h", max_age: 60, user_id: "u" }],
        ["complete", { upload_id: "up" }],
        ["link", { path: "a.txt", download: true }],
        ["list", { prefix: "" }],
        ["list", { prefix: "p/", cursor: "c" }],
        ["remove", { path: "a.txt" }],
        ["usage", {}],
      ].map(([method, params]) => ({ api: "files", method, params, session: null })),
    );
  });

  test("put and get move small files through the signed address", async () => {
    let bytes = "";
    let down = 200;
    const storage = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        if (request.method === "PUT") return (bytes = await request.text()), new Response();
        return new Response(bytes, { status: down });
      },
    });
    const url = `http://127.0.0.1:${storage.port}/f`;
    let size = 2;
    answer = (_, { method }) =>
      Response.json({ result: method === "upload" ? { upload_id: "up", method: "PUT", url } : method === "link" ? { url } : { path: "a.txt", size } });
    try {
      expect(await files.put("a.txt", "hi", { type: "text/plain" })).toEqual({ path: "a.txt", size: 2 } as never);
      expect(bytes).toBe("hi");
      expect(new TextDecoder().decode(await files.get("a.txt"))).toBe("hi");
      down = 403;
      await expect(files.get("a.txt")).rejects.toThrow("Download failed (403)");
      size = 6 * 1024 * 1024;
      await expect(files.get("a.txt")).rejects.toThrow("up to 5 MB");
      calls = [];
      await expect(files.put("big", new Uint8Array(size), { type: "text/plain" })).rejects.toThrow("up to 5 MB");
      expect(calls).toEqual([]);
    } finally {
      await storage.stop(true);
    }
  });
});

describe("mail and screens", () => {
  test("an invitation carries the student's session, a schedule none", async () => {
    answer = () => Response.json({ result: { status: "queued" } });
    const invite = {
      to: { email: "guest@example.org" },
      event: "e1",
      title: "Review",
      starts_at: new Date("2027-01-05T09:00:00Z"),
      ends_at: "2027-01-05T15:00:00+05:00",
    };
    expect(await mail.invite({ ...invite, kind: "invited" }, { session: { token: "21mini_a", user: { sub: "s", nickname: "n" } } })).toEqual({ status: "queued" });
    await mail.invite({ ...invite, kind: "reminder" });
    const params = { ...invite, starts_at: "2027-01-05T09:00:00.000Z" };
    expect(calls.map((c) => c.params)).toEqual([
      { api: "mail", method: "invite", params: { ...params, kind: "invited" }, session: "21mini_a" },
      { api: "mail", method: "invite", params: { ...params, kind: "reminder" }, session: null },
    ]);
  });

  test("a refusal says which limit was reached", async () => {
    answer = () => Response.json({ error: { code: "rate_limited", message: "m", retry_after: 86400, limit: "student" } }, { status: 429 });
    await expect(mail.invite({ to: { nickname: "friend" }, event: "e", kind: "changed", title: "t", starts_at: "x", ends_at: "y" })).rejects.toMatchObject({
      code: "rate_limited",
      status: 429,
      retryAfter: 86400,
      limit: "student",
    });
  });

  test("the sign-in code of a screen's QR never leaves the app", async () => {
    answer = () => Response.json({ result: { screen: {} } });
    const secret = "s".repeat(43);
    for (const text of [`https://app.21id.uz/terminal-login#${secret}.K7QM3XRA`, ` ${secret}.K7QM3XRA\n`, "k7qm-3xra"]) await screens.redeem(text);
    expect(calls.map((c) => c.params.params.code)).toEqual(["K7QM3XRA", "K7QM3XRA", "k7qm-3xra"]);
    expect(JSON.stringify(calls)).not.toContain(secret);
  });
});
