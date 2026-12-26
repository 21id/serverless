import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { signIn } from "../src/client.ts";

const g = globalThis as any;
let assigned = "";
let replaced = "";
function visit(url: string) {
  const u = new URL(url);
  g.location = { href: u.href, origin: u.origin, pathname: u.pathname, search: u.search, assign: (v: string) => (assigned = v) };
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
