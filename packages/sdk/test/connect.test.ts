import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { close, connect, launch, openLink, theme } from "../src/client.ts";

// The page inside the 21ID window. `launch()` is remembered for the life of a page, so the tests run in order.
const g = globalThis as any;
const kept = { window: g.window, location: g.location, matchMedia: g.matchMedia, fetch: g.fetch, document: g.document, sessionStorage: g.sessionStorage };
let listeners: ((event: any) => void)[] = [];
let posted: { message: any; origin: string }[] = [];
const parent = { postMessage: (message: any, origin: string) => posted.push({ message, origin }) };
const deliver = (data: object, from: { source?: unknown; origin?: string } = {}) =>
  [...listeners].forEach((listen) => listen({ source: parent, origin: "https://app.21id.uz", ...from, data }));
const launched = (data: string) => ({ type: "21id:launch", data, theme: "dark", lang: "ru", safeArea: { top: 1, right: 0, bottom: 0, left: 0 } });

beforeAll(() => {
  g.window = {
    parent,
    addEventListener: (_: string, f: any) => listeners.push(f),
    removeEventListener: (_: string, f: any) => (listeners = listeners.filter((l) => l !== f)),
  };
  g.location = new URL("https://demo.21app.uz/peers");
  g.matchMedia = () => ({ matches: true });
  g.document = { querySelector: () => null };
});
afterAll(() => Object.assign(g, kept));

describe("inside 21ID", () => {
  test("before the launch the theme follows the system", () => {
    expect(theme()).toBe("dark");
    g.matchMedia = () => ({ matches: false });
    expect(theme()).toBe("light");
  });

  test("launch data is taken only from the 21ID window itself", async () => {
    const result = launch();
    expect(posted.at(-1)).toEqual({ message: { type: "21id:ready" }, origin: "https://app.21id.uz" });
    deliver(launched("forged-origin"), { origin: "https://evil.test" });
    deliver(launched("forged-source"), { source: {} });
    deliver({ type: "other", data: "x" });
    deliver(launched("real"));
    expect((await result)!.data).toBe("real");
    expect(await launch()).toBe(await result);
    expect(theme()).toBe("dark");
    expect(listeners).toEqual([]);
  });

  test("the session goes only to the app's own API and is renewed once after a 401", async () => {
    const sent: { url: string; auth: string | null; body?: string }[] = [];
    let status = [200];
    g.fetch = async (input: URL | string, init?: RequestInit) => {
      const url = String(input);
      sent.push({ url, auth: new Headers(init?.headers).get("authorization"), body: init?.body as string });
      if (url === "/api/21id/session") {
        const { launch_data } = JSON.parse(init!.body as string);
        return Response.json({ session: `s-${launch_data}`, user: { sub: "u", nickname: "ada" } });
      }
      return new Response(null, { status: status.shift() ?? 200 });
    };
    const connection = (await connect())!;
    expect(connection.user.nickname).toBe("ada");
    expect((await connection.fetch("/api/notes")).status).toBe(200);
    expect(sent.at(-1)).toMatchObject({ url: "https://demo.21app.uz/api/notes", auth: "Bearer s-real" });
    const before = sent.length;
    for (const path of ["https://evil.test/api", "//evil.test/api"]) expect(() => connection.fetch(path)).toThrow("your own API");
    expect(sent.length).toBe(before);

    status = [401, 200];
    const retried = connection.fetch("/api/notes");
    while (posted.at(-1)!.message.type !== "21id:refresh-launch" || !listeners.length) await Promise.resolve();
    deliver(launched("second"));
    expect((await retried).status).toBe(200);
    expect(sent.at(-1)!.auth).toBe("Bearer s-second");
  });

  test("close and links ask the portal, and only https links are opened", () => {
    close();
    expect(posted.at(-1)!.message).toEqual({ type: "21id:close" });
    openLink("https://example.org/a");
    expect(posted.at(-1)!.message).toEqual({ type: "21id:open-link", url: "https://example.org/a" });
    expect(() => openLink("javascript:alert(1)")).toThrow("https");
    expect(() => openLink("http://example.org")).toThrow("https");
  });

  test("on its own page a link opens without giving the other page a handle", () => {
    const opened: unknown[][] = [];
    const own: any = { open: (...args: unknown[]) => opened.push(args) };
    own.parent = own;
    const inside = g.window;
    g.window = own;
    try {
      openLink("https://example.org/b");
      const count = posted.length;
      close();
      expect(posted.length).toBe(count);
    } finally {
      g.window = inside;
    }
    expect(opened).toEqual([["https://example.org/b", "_blank", "noopener,noreferrer"]]);
  });

  test("a local dev page opened outside its portal goes to the portal", async () => {
    const inside = g.window;
    g.window = { parent: null };
    g.window.parent = g.window;
    g.document = { querySelector: () => ({ getAttribute: () => "http://127.0.0.1:4321/" }) };
    let went = "";
    g.location = { replace: (url: string) => (went = url) };
    try {
      expect(await connect()).toBeNull();
    } finally {
      g.window = inside;
    }
    expect(went).toBe("http://127.0.0.1:4321/");
  });
});

describe("direct visit", () => {
  const stored = new Map<string, string>();
  let assigned: string[] = [];
  const visit = (url: string) => {
    const u = new URL(url);
    g.location = { href: u.href, origin: u.origin, pathname: u.pathname, search: u.search, hash: "", assign: (v: string) => assigned.push(v) };
  };

  test("exchanges the OAuth token for a session and starts sign-in again after a 401", async () => {
    g.window = { parent: null };
    g.window.parent = g.window;
    g.document = { querySelector: () => null };
    g.sessionStorage = { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => stored.set(k, v), removeItem: (k: string) => stored.delete(k) };
    g.history = { replaceState: () => {} };
    const bodies: unknown[] = [];
    let sessionStatus = 200;
    g.fetch = async (input: URL | string, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/oauth2/token")) return Response.json({ access_token: "at" });
      if (url !== "/api/21id/session") return new Response(null, { status: 401 });
      if (!init) return Response.json({ appId: "app1" });
      bodies.push(JSON.parse(init.body as string));
      return Response.json({ session: "s", user: { sub: "u", nickname: "ada" } }, { status: sessionStatus });
    };
    visit("https://demo.21app.uz/");
    expect(await connect()).toBeNull();
    const state = new URL(assigned[0]!).searchParams.get("state");
    visit(`https://demo.21app.uz/?code=c&state=${state}`);
    const connection = (await connect())!;
    expect(bodies).toEqual([{ access_token: "at" }]);
    visit("https://demo.21app.uz/");
    expect((await connection.fetch("/api/x")).status).toBe(401);
    expect(assigned).toHaveLength(2);

    sessionStatus = 401;
    visit(`https://demo.21app.uz/?code=c&state=${new URL(assigned[1]!).searchParams.get("state")}`);
    await expect(connect()).rejects.toThrow("Sign-in failed (401)");
    delete g.history;
  });
});
