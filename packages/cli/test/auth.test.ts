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

describe("an old token", () => {
  /** A signed-in CLI whose token has expired; `grant` answers the refresh. */
  async function expired(grant: () => Response) {
    const t = cli([null]);
    await run(["login"], t.context);
    const stored = await Bun.file(t.token).json();
    await Bun.write(t.token, JSON.stringify({ ...stored, expires_at: 0 }));
    const fetch = t.context.fetch!;
    const forms: URLSearchParams[] = [];
    t.context.fetch = async (input, init) => {
      if (!String(input).endsWith("/oauth2/token")) return fetch(input, init);
      forms.push(new URLSearchParams(String(init?.body)));
      return grant();
    };
    return { ...t, forms };
  }

  test("is refreshed before the call, and the new one is stored", async () => {
    const t = await expired(() => Response.json({ access_token: "new", expires_in: 3600 }));
    expect(await run(["apps"], t.context)).toBe(0);
    expect(t.forms[0]!.get("refresh_token")).toBe("rt1");
    expect(await Bun.file(t.token).json()).toMatchObject({ access_token: "new", refresh_token: "rt1" });
  });
  test("is removed when 21ID no longer accepts the refresh token", async () => {
    const t = await expired(() => Response.json({ error: "invalid_grant" }, { status: 400 }));
    expect(await run(["apps", "--json"], t.context)).toBe(1);
    expect(failure(t.out)).toBe("session_expired");
    expect(await Bun.file(t.token).exists()).toBe(false);
  });
  test("is kept when 21ID only has a problem", async () => {
    const t = await expired(() => new Response("oops", { status: 502 }));
    expect(await run(["apps", "--json"], t.context)).toBe(1);
    expect(failure(t.out)).toBe("refresh_failed");
    expect(await Bun.file(t.token).exists()).toBe(true);
  });
});

describe("what a login may do", () => {
  function signIn(grant: Record<string, unknown>, api: () => Response = () => Response.json([])) {
    const issuer = fakeIssuer([null], grant);
    const t = testContext({ fetch: async (input, init) => (await issuer.handle(input, init)) ?? api() });
    return { ...t, issuer };
  }
  const error = (out: string[]) => JSON.parse(out.at(-1)!).error;

  test("warns at once when the permission to manage apps was not given", async () => {
    const t = signIn({ scope: "openid profile" });
    expect(await run(["login"], t.context)).toBe(0);
    expect(t.err.join("\n")).toContain('"Manage your apps"');
  });
  test("says nothing when it was given", async () => {
    const t = signIn({ scope: "openid profile apps:manage" });
    await run(["login"], t.context);
    expect(t.err.join("\n")).not.toContain("Manage your apps");
  });
  test.each([
    ["web-app", { code: "insufficient_scope", detail: "Permission apps:manage is required" }],
    ["deploy host", { error: { code: "insufficient_scope", message: "Permission apps:manage is required" } }],
  ])("a 403 from %s names what to accept and does not sign in again", async (_, body) => {
    const t = signIn({}, () => Response.json(body, { status: 403 }));
    await run(["login"], t.context);
    const calls = t.issuer.seen.length;
    expect(await run(["apps", "--json"], t.context)).toBe(1);
    expect(error(t.out).code).toBe("insufficient_scope");
    expect(error(t.out).hint).toContain('"Manage your apps"');
    expect(t.issuer.seen.length).toBe(calls);
  });
  test("without ongoing access the token is used until it expires, then a login is asked for", async () => {
    const t = signIn({ refresh_token: undefined, expires_in: 20 });
    await run(["login"], t.context);
    expect(await run(["apps"], t.context)).toBe(0);
    const file = join(t.env.TWENTYONE_CONFIG_DIR!, "token.json");
    await Bun.write(file, JSON.stringify({ ...(await Bun.file(file).json()), expires_at: 0 }));
    expect(await run(["apps", "--json"], t.context)).toBe(1);
    expect(error(t.out)).toMatchObject({ code: "session_expired", message: "Your login expired" });
  });
});

describe("logout", () => {
  async function signedIn(grant: Record<string, unknown> = {}) {
    const issuer = fakeIssuer([null], grant);
    const revoked: string[] = [];
    let down: (() => Response) | undefined;
    const t = testContext({
      fetch: async (input, init) => {
        if (String(input).endsWith("/oauth2/revoke")) {
          if (down) return down();
          const form = new URLSearchParams(String(init?.body));
          expect(form.get("client_id")).toBe("21id-cli");
          revoked.push(form.get("token")!);
          return new Response();
        }
        return (await issuer.handle(input, init)) ?? Response.json([]);
      },
    });
    await run(["login"], t.context);
    t.out.length = t.err.length = 0;
    const file = join(t.env.TWENTYONE_CONFIG_DIR!, "token.json");
    return { ...t, revoked, file, fail: (answer: () => Response) => (down = answer) };
  }
  const unreachable = () => {
    throw new TypeError("Unable to connect");
  };

  test("revokes the refresh and the access token, then removes the file", async () => {
    const t = await signedIn();
    expect(await run(["logout", "--json"], t.context)).toBe(0);
    expect(t.revoked).toEqual(["rt1", "at1"]);
    expect(JSON.parse(t.out.at(-1)!)).toEqual({ loggedIn: false, revoked: true });
    expect(await Bun.file(t.file).exists()).toBe(false);
  });
  test("revokes the access token of a login without ongoing access", async () => {
    const t = await signedIn({ refresh_token: undefined });
    expect(await run(["logout"], t.context)).toBe(0);
    expect(t.revoked).toEqual(["at1"]);
    expect(await Bun.file(t.file).exists()).toBe(false);
  });
  test("an expired login is signed out cleanly, even when 21ID is unreachable", async () => {
    const t = await signedIn({ refresh_token: undefined, expires_in: -1 });
    t.fail(unreachable);
    expect(await run(["logout", "--json"], t.context)).toBe(0);
    expect(JSON.parse(t.out.at(-1)!)).toEqual({ loggedIn: false, revoked: true });
    expect(t.err).toEqual([]);
    expect(await Bun.file(t.file).exists()).toBe(false);
  });
  test.each([
    ["cannot be reached", unreachable],
    ["fails", () => new Response("oops", { status: 503 })],
  ])("when 21ID %s it says how long access may last, and still removes the file", async (_, answer) => {
    const t = await signedIn({ refresh_token: undefined });
    t.fail(answer);
    expect(await run(["logout", "--json"], t.context)).toBe(0);
    const data = JSON.parse(t.out.at(-1)!);
    expect(data).toMatchObject({ loggedIn: false, revoked: false });
    expect(Date.parse(data.validUntil) - Date.now()).toBeWithin(3_500_000, 3_601_000);
    expect(t.err.join("\n")).toContain("for up to 60 more minutes");
    expect(await Bun.file(t.file).exists()).toBe(false);
  });
  test("ongoing access that was not revoked may last 30 days", async () => {
    const t = await signedIn();
    t.fail(unreachable);
    expect(await run(["logout", "--json"], t.context)).toBe(0);
    expect(JSON.parse(t.out.at(-1)!)).toEqual({ loggedIn: false, revoked: false });
    expect(t.err.join("\n")).toContain("30 days");
    expect(t.err.join("\n")).toContain("End all sessions");
    expect(await Bun.file(t.file).exists()).toBe(false);
  });
  test("with no login there is nothing to revoke", async () => {
    const t = testContext({ fetch: async () => unreachable() });
    expect(await run(["logout", "--json"], t.context)).toBe(0);
    expect(JSON.parse(t.out.at(-1)!)).toEqual({ loggedIn: false, revoked: true });
    expect(t.err).toEqual([]);
  });
});

describe("a lasting login", () => {
  test("a sign-in the server still finds too old is retried once, then reported, never looped", async () => {
    let asked = 0;
    const t = cli([null, null, null], () => (asked++, Response.json({ code: "recent_sign_in_required" }, { status: 428 })));
    await run(["login"], t.context);
    expect(await run(["apps"], t.context)).toBe(1);
    expect(asked).toBe(2);
  });

  test("a secret is confirmed with one tap, not a new login", async () => {
    let tapped = false;
    const t = cli([null], (url) => {
      if (url.pathname.endsWith("/telegram/start")) return Response.json({ id: "a".repeat(32), number: 42 });
      if (url.pathname.endsWith("/telegram/status")) return (tapped = true), Response.json({ state: "approved" });
      return tapped ? Response.json([]) : Response.json({ code: "confirmation_required", action: "secrets" }, { status: 428 });
    });
    await run(["login"], t.context);
    expect(await run(["apps"], t.context)).toBe(0);
    expect(t.err.join()).toContain("42");
    expect(t.issuer.seen.filter((form) => form.get("scope"))).toHaveLength(1);
  });

  test("the refresh token goes to the keychain and leaves the file", async () => {
    const stored = new Map<string, string>();
    const t = cli([null]);
    const context = {
      ...t.context,
      keychain: {
        get: async (account: string) => stored.get(account) ?? null,
        set: async (account: string, secret: string) => (stored.set(account, secret), true),
        delete: async (account: string) => void stored.delete(account),
      },
    };
    await run(["login"], context);
    expect(await Bun.file(t.token).text()).not.toContain("rt1");
    expect([...stored.values()]).toEqual(["rt1"]);
    await run(["logout"], context);
    expect(stored.size).toBe(0);
  });
});

describe("a network that fails", () => {
  test("does not fail a login that only could not be named, and logout still removes the token", async () => {
    const issuer = fakeIssuer();
    const t = testContext({
      fetch: async (input, init) => {
        const { pathname } = new URL(String(input));
        if (pathname.endsWith("/register") || pathname === "/oauth2/revoke") throw new TypeError("offline");
        return (await issuer.handle(input, init))!;
      },
    });
    const token = join(t.env.TWENTYONE_CONFIG_DIR!, "token.json");
    expect(await run(["login"], t.context)).toBe(0);
    expect(await Bun.file(token).exists()).toBe(true);
    expect(await run(["logout"], t.context)).toBe(0);
    expect(await Bun.file(token).exists()).toBe(false);
    expect(t.err.join()).toContain("could not be told");
  });
});

describe("answers and files that are not what they should be", () => {
  test("a damaged token file is no login, and the config directory follows XDG", async () => {
    const t = cli([null]);
    const env = { ...t.env, TWENTYONE_CONFIG_DIR: undefined, XDG_CONFIG_HOME: join(t.home, "xdg") };
    expect(await run(["login"], { ...t.context, env })).toBe(0);
    const token = join(t.home, "xdg", "21id", "token.json");
    await Bun.write(token, "{damaged");
    expect(await run(["apps", "--json"], { ...t.context, env })).toBe(1);
    expect(failure(t.out)).toBe("not_logged_in");
    expect(await run(["apps", "--json"], { ...t.context, env: {} })).toBe(1);
    expect(failure(t.out)).toBe("no_config_dir");
  });
  test("an error page instead of JSON is reported by its status", async () => {
    const t = cli([null], () => new Response("<html>", { status: 502 }));
    await run(["login"], t.context);
    expect(await run(["apps", "--json"], t.context)).toBe(1);
    expect(failure(t.out)).toBe("http_502");
  });
  test("a confirmation that cannot be asked for stops the command", async () => {
    const t = cli([null], (url) =>
      url.pathname.includes("/reauth/") ? new Response("<html>", { status: 503 }) : Response.json({ code: "confirmation_required" }, { status: 428 }),
    );
    await run(["login"], t.context);
    expect(await run(["apps"], t.context)).toBe(1);
    expect(t.err.join()).toContain("Could not ask for confirmation (503)");
  });
});
