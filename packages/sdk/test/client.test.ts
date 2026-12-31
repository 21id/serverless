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
