import { describe, expect, test } from "bun:test";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { authorized } from "../src/auth.ts";
import type { Context } from "../src/context.ts";
import { run } from "../src/run.ts";
import { fakeIssuer, testContext } from "./helpers.ts";

function cli(polls?: (string | null)[], api: (url: URL, init?: RequestInit) => Response = () => Response.json([])) {
  const issuer = fakeIssuer(polls);
  const slept: number[] = [];
  const t = testContext({
    fetch: async (input, init) => (await issuer.handle(input, init)) ?? api(new URL(String(input)), init),
    sleep: async (ms) => slept.push(ms),
  });
  return { ...t, issuer, slept, token: join(t.env.TWENTYONE_CONFIG_DIR!, "token.json") };
}
const failure = (out: string[]) => JSON.parse(out.at(-1)!).error.code;

describe("device login", () => {
  test("waits while pending, backs off on slow_down and stores a private token", async () => {
    const t = cli(["authorization_pending", "slow_down", null]);
    expect(await run(["login"], t.context)).toBe(0);
    expect(t.slept).toEqual([5000, 5000, 10000]);
    expect((await stat(t.token)).mode & 0o777).toBe(0o600);
    expect((await stat(t.env.TWENTYONE_CONFIG_DIR!)).mode & 0o777).toBe(0o700);
    expect(t.err.join()).toContain("ABCD-EFGH");
    expect(t.issuer.seen[0]!.get("scope")).toContain("apps:manage");
  });
  test.each([
    ["access_denied", "login_denied"],
    ["expired_token", "login_expired"],
    ["invalid_client", "login_failed"],
  ])("stops on %s", async (error, code) => {
    const t = cli([error]);
    expect(await run(["login", "--json"], t.context)).toBe(1);
    expect(failure(t.out)).toBe(code);
    expect(await Bun.file(t.token).exists()).toBe(false);
  });
  test("gives up when the code is never confirmed", async () => {
    const t = cli([]);
    expect(await run(["login", "--json"], t.context)).toBe(1);
    expect(failure(t.out)).toBe("login_expired");
  });
  test("logout revokes and removes the token", async () => {
    const t = cli();
    await run(["login"], t.context);
    expect(await run(["logout"], t.context)).toBe(0);
    expect(t.issuer.seen.at(-1)!.get("token")).toBe("rt1");
    expect(await Bun.file(t.token).exists()).toBe(false);
  });
});

describe("authorised calls", () => {
  const demanding = () => {
    const tokens: string[] = [];
    const t = cli([null, null], (_, init) => {
      const token = new Headers(init?.headers).get("authorization")!;
      tokens.push(token);
      return token === "Bearer at1" ? Response.json({ code: "fresh_login_required" }, { status: 428 }) : Response.json([]);
    });
    return { ...t, tokens };
  };
  test("428 signs in again and repeats the request once", async () => {
    const t = demanding();
    await run(["login"], t.context);
    expect(await run(["apps"], t.context)).toBe(0);
    expect(t.tokens).toEqual(["Bearer at1", "Bearer at2"]);
  });
  test("428 in a script fails instead of waiting for a person", async () => {
    const t = demanding();
    await run(["login"], t.context);
    expect(await run(["apps", "--json"], t.context)).toBe(1);
    expect(failure(t.out)).toBe("fresh_login_required");
    expect(t.tokens).toEqual(["Bearer at1"]);
  });
  test("the environment cannot move the token; only login flags can", async () => {
    const hosts: string[] = [];
    const t = cli([null, null], (url) => (hosts.push(url.origin), Response.json([])));
    await run(["login"], t.context);
    Object.assign(t.env, { TWENTYONE_API: "https://evil.example", TWENTYONE_ISSUER: "https://evil.example" });
    expect(await run(["apps"], t.context)).toBe(0);
    expect(hosts).toEqual(["https://app.21id.uz"]);
    expect(await run(["login", "--api", "https://api.test"], t.context)).toBe(0);
    await run(["apps"], t.context);
    expect(hosts.at(-1)).toBe("https://api.test");
    expect(await run(["login", "--api", "http://evil.example", "--json"], t.context)).toBe(1);
    expect(failure(t.out)).toBe("invalid_origin");
    await expect(authorized(t.context as Context, "https://evil.example/x")).rejects.toMatchObject({ code: "origin_mismatch" });
    expect(hosts).not.toContain("https://evil.example");
  });
});
