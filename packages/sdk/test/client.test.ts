import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { connect, signIn } from "../src/client.ts";

const g = globalThis as any;
let assigned = "";
let replaced = "";
function visit(url: string) {
  const u = new URL(url);
  g.location = { href: u.href, origin: u.origin, pathname: u.pathname, search: u.search, hash: u.hash, assign: (v: string) => (assigned = v) };
}
beforeEach(() => {
  const store = new Map<string, string>();
  g.sessionStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) };
  g.history = { replaceState: (_: unknown, __: string, u: string) => (replaced = u) };
  assigned = replaced = "";
  visit("https://demo.21app.uz/");
});
afterEach(() => {
  delete g.location;
  delete g.sessionStorage;
  delete g.history;
});

describe("signIn", () => {
  test("starts PKCE, then exchanges the code with the matching verifier", async () => {
    expect(await signIn({ clientId: "app1" })).toBeNull();
    const auth = new URL(assigned);
    expect(auth.origin + auth.pathname).toBe("https://auth.21id.uz/oauth2/auth");
    expect(auth.searchParams.get("code_challenge_method")).toBe("S256");
    visit(`https://demo.21app.uz/?code=c1&state=${auth.searchParams.get("state")}`);
    let body = new URLSearchParams();
    const fetch = async (_: any, init: any) => ((body = new URLSearchParams(init.body)), Response.json({ access_token: "at" }));
    expect((await signIn({ clientId: "app1", fetch }))?.accessToken).toBe("at");
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body.get("code_verifier")!));
    expect(Buffer.from(digest).toString("base64url")).toBe(auth.searchParams.get("code_challenge")!);
    expect(replaced).toBe("/");
  });
  test("a deep page signs in through the registered root and comes back to itself", async () => {
    visit("https://demo.21app.uz/peers/anna?tab=skills#top");
    await signIn({ clientId: "app1" });
    const auth = new URL(assigned);
    expect(auth.searchParams.get("redirect_uri")).toBe("https://demo.21app.uz/");
    visit(`https://demo.21app.uz/?code=c1&state=${auth.searchParams.get("state")}`);
    let body = new URLSearchParams();
    const fetch = async (_: any, init: any) => ((body = new URLSearchParams(init.body)), Response.json({ access_token: "at" }));
    await signIn({ clientId: "app1", fetch });
    expect(body.get("redirect_uri")).toBe("https://demo.21app.uz/");
    expect(replaced).toBe("/peers/anna?tab=skills#top");
  });
  test("a direct visit to a deep page of a hosted app sends the registered address", async () => {
    visit("https://demo.21app.uz/peers/anna");
    const real = g.fetch;
    g.fetch = async () => Response.json({ appId: "app1" });
    try {
      expect(await connect({ scope: "openid directory:read" })).toBeNull();
    } finally {
      g.fetch = real;
    }
    const auth = new URL(assigned);
    expect(auth.searchParams.get("redirect_uri")).toBe("https://demo.21app.uz/");
    expect(auth.searchParams.get("client_id")).toBe("app1");
  });
  test("a declined sign-in also returns to the page, and a forged one never moves it", async () => {
    visit("https://demo.21app.uz/peers");
    await signIn({ clientId: "app1" });
    const state = new URL(assigned).searchParams.get("state");
    visit(`https://demo.21app.uz/?error=access_denied&state=${state}`);
    await expect(signIn({ clientId: "app1" })).rejects.toThrow("access_denied");
    expect(replaced).toBe("/peers");
    visit("https://demo.21app.uz/peers");
    await signIn({ clientId: "app1" });
    visit("https://demo.21app.uz/?code=c1&state=forged");
    await expect(signIn({ clientId: "app1" })).rejects.toThrow("state");
    expect(replaced).toBe("/");
  });
  test("a stored page can never point to another site", async () => {
    for (const page of ["//evil.test/", "https://evil.test/", "/\\evil.test"]) {
      sessionStorage.setItem("21id:pkce", JSON.stringify({ verifier: "v", state: "s", redirectUri: "https://demo.21app.uz/", page }));
      visit("https://demo.21app.uz/?code=c1&state=s");
      await signIn({ clientId: "app1", fetch: async () => Response.json({ access_token: "at" }) });
      expect(replaced).toBe("/");
    }
  });
  test("an explicit redirect address is used as it is", async () => {
    visit("https://demo.21app.uz/peers");
    await signIn({ clientId: "app1", redirectUri: "https://demo.21app.uz/callback" });
    expect(new URL(assigned).searchParams.get("redirect_uri")).toBe("https://demo.21app.uz/callback");
  });
  test("refuses a code with a wrong or unknown state without calling the token endpoint", async () => {
    let calls = 0;
    const fetch = async () => (calls++, Response.json({}));
    await signIn({ clientId: "app1" });
    visit("https://demo.21app.uz/?code=c1&state=forged");
    await expect(signIn({ clientId: "app1", fetch })).rejects.toThrow("state");
    await expect(signIn({ clientId: "app1", fetch })).rejects.toThrow("state");
    expect(calls).toBe(0);
  });
});

describe("connect across reloads", () => {
  const real = g.fetch;
  let refuse = false;
  let exchanges = 0;
  let expires: string | number;
  beforeEach(() => {
    refuse = false;
    exchanges = 0;
    expires = new Date(Date.now() + 3_600_000).toISOString();
    g.fetch = async (input: URL | string, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/oauth2/token")) return Response.json({ access_token: "at" });
      if (url === "/api/21id/session")
        return init ? (exchanges++, Response.json({ session: `s${exchanges}`, user: { sub: "u", nickname: "ada" }, expires_at: expires })) : Response.json({ appId: "app1" });
      return new Response(new Headers(init?.headers).get("authorization"), { status: refuse ? 401 : 200 });
    };
  });
  afterEach(() => (g.fetch = real));

  /** Leaves for 21ID and comes back with a code. */
  async function comeBack(scope?: string) {
    const state = new URL(assigned).searchParams.get("state");
    assigned = "";
    visit(`https://demo.21app.uz/?code=c&state=${state}`);
    const connection = (await connect({ scope }))!;
    visit("https://demo.21app.uz/");
    return connection;
  }
  async function enter(scope?: string) {
    expect(await connect({ scope })).toBeNull();
    return comeBack(scope);
  }

  test("a reload keeps the session without leaving the page", async () => {
    await enter();
    const again = (await connect())!;
    expect(again.user.nickname).toBe("ada");
    expect(await (await again.fetch("/api/x")).text()).toBe("Bearer s1");
    expect([assigned, exchanges]).toEqual(["", 1]);
  });

  test("an ended session or one without an end is not used", async () => {
    for (const end of [new Date(Date.now() + 1000).toISOString(), Math.floor(Date.now() / 1000) - 5, undefined]) {
      expires = end!;
      await enter();
      expect(await connect()).toBeNull();
      expect(assigned).toContain("/oauth2/auth");
      await comeBack();
    }
  });

  test("more permissions than before ask 21ID, fewer do not", async () => {
    await enter("openid profile school:read");
    expect(await connect({ scope: "openid school:read" })).not.toBeNull();
    expect(await connect({ scope: "openid school:read directory:read" })).toBeNull();
    expect(new URL(assigned).searchParams.get("scope")).toBe("openid school:read directory:read");
  });

  test("a refused session is dropped and signed in again once, never in a loop", async () => {
    await enter();
    refuse = true;
    const kept = (await connect())!;
    expect((await kept.fetch("/api/x")).status).toBe(401);
    expect(assigned).toContain("/oauth2/auth");
    const next = await comeBack();
    expect((await next.fetch("/api/x")).status).toBe(401);
    expect(assigned).toBe("");
    // The refused session is not picked up by a reload either.
    expect(sessionStorage.getItem("21id:session")).toBeNull();
  });

  test("a renewed session that was never accepted is not renewed again, however late", async () => {
    await enter();
    refuse = true;
    await (await connect())!.fetch("/api/x");
    await comeBack();
    // A reload restores the renewed session; refusing it must not leave the page.
    const later = (await connect())!;
    expect((await later.fetch("/api/x")).status).toBe(401);
    expect(assigned).toBe("");
  });

  test("an accepted session may be renewed when it ends later", async () => {
    await enter();
    refuse = true;
    await (await connect())!.fetch("/api/x");
    const next = await comeBack();
    refuse = false;
    expect((await next.fetch("/api/x")).status).toBe(200);
    refuse = true;
    await next.fetch("/api/x");
    expect(assigned).toContain("/oauth2/auth");
  });

  test("requests refused together start one sign-in", async () => {
    await enter();
    refuse = true;
    const kept = (await connect())!;
    let starts = 0;
    const original = location.assign;
    location.assign = (url: string | URL) => (starts++, original.call(location, url));
    await Promise.all([kept.fetch("/api/a"), kept.fetch("/api/b"), kept.fetch("/api/c")]);
    location.assign = original;
    expect(starts).toBe(1);
  });

  test("asking for a permission again tells 21ID to show the question", async () => {
    await signIn({ clientId: "app1", scope: "openid school:read", prompt: "consent" });
    expect(new URL(assigned).searchParams.get("prompt")).toBe("consent");
    // Whatever the page itself asks for, the session has what was asked then.
    await comeBack("openid");
    expect(await connect({ scope: "openid school:read" })).not.toBeNull();
    expect(assigned).toBe("");
  });
});
