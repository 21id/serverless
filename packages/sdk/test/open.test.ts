import { afterAll, beforeEach, describe, expect, test } from "bun:test";

// `open()` on today's platform, on the one that opens apps without sign-in, and on a direct visit.
const g = globalThis as any;
const names = ["window", "location", "document", "sessionStorage", "localStorage", "history", "fetch"] as const;
const kept = Object.fromEntries(names.map((name) => [name, g[name]]));
afterAll(() => Object.assign(g, kept));

const PORTAL = "https://app.21id.uz";
const ada = { sub: "u1", nickname: "ada" };
let listeners: ((event: any) => void)[];
let posted: any[];
let navigated: string[];
let sent: { url: string; headers: Headers; body?: any }[];
let storage: Map<string, string>;
/** What the portal answers to each message of the app. */
let portal: (message: any) => void;
/** Status of the app's own API, by request. */
let status: number[];
let loads = 0;

const store = (map: Map<string, string>) => ({ getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), removeItem: (k: string) => void map.delete(k) });
const parent = {
  postMessage: (message: any, origin: string) => {
    expect(origin).toBe(PORTAL);
    posted.push(message);
    queueMicrotask(() => portal(message));
  },
};
const deliver = (data: object, from: { source?: unknown; origin?: string } = {}) => [...listeners].forEach((listen) => listen({ source: parent, origin: PORTAL, ...from, data }));
const launched = (data: object) => ({ type: "21id:launch", theme: "dark", lang: "ru", safeArea: { top: 0, right: 0, bottom: 0, left: 0 }, ...data });

const visit = (url: string) => {
  const u = new URL(url);
  g.location = { href: u.href, origin: u.origin, pathname: u.pathname, search: u.search, hash: "", assign: (to: string) => navigated.push(to), replace: (to: string) => navigated.push(to) };
};
/** A new page load: the SDK remembers the launch for the life of a page. */
const page = (): Promise<typeof import("../src/client.ts")> => import(`../src/client.ts?page=${++loads}`);
const frame = () => (g.window = { parent, addEventListener: (_: string, f: any) => listeners.push(f), removeEventListener: (_: string, f: any) => (listeners = listeners.filter((l) => l !== f)) });
const own = () => {
  g.window = {};
  g.window.parent = g.window;
};

beforeEach(() => {
  listeners = [];
  posted = [];
  navigated = [];
  sent = [];
  status = [];
  storage = new Map();
  portal = () => {};
  g.document = { querySelector: () => null };
  g.sessionStorage = store(storage);
  g.localStorage = store(new Map());
  g.history = { replaceState: () => {} };
  visit("https://demo.21app.uz/");
  g.fetch = async (input: URL | string, init?: RequestInit) => {
    const url = String(input);
    const body = typeof init?.body === "string" && init.body.startsWith("{") ? JSON.parse(init.body) : init?.body;
    sent.push({ url, headers: new Headers(init?.headers), body });
    if (url.endsWith("/oauth2/token")) return Response.json({ access_token: "at" });
    if (url !== "/api/21id/session") return new Response(null, { status: status.shift() ?? 200 });
    if (!init) return Response.json({ appId: "app1" });
    return Response.json({ session: `s-${body.launch_data ?? body.access_token}`, user: ada, expires_at: Date.now() / 1000 + 3600 });
  };
});

const auth = (call = sent.at(-1)!) => call.headers.get("authorization");

describe("today's platform, inside 21ID", () => {
  beforeEach(() => {
    frame();
    let launches = 0;
    portal = ({ type }) => (type === "21id:ready" || type === "21id:refresh-launch") && deliver(launched({ data: `d${++launches}` }));
  });

  test("the student is there at once, and an ended session is renewed with new launch data", async () => {
    const app = await (await page()).open({ resume: true });
    expect(app.user).toEqual(ada);
    expect(await app.signIn()).toEqual(ada);
    status = [401];
    expect((await app.fetch("/api/x")).status).toBe(200);
    expect(auth()).toBe("Bearer s-d2");
    expect(posted.map((m) => m.type)).toEqual(["21id:ready", "21id:refresh-launch"]);
    expect(navigated).toEqual([]);
  });

  test("signOut forgets the session here", async () => {
    const app = await (await page()).open();
    const seen: unknown[] = [];
    app.onUser((user) => seen.push(user));
    app.signOut();
    expect([app.user, ...seen]).toEqual([null, null]);
    await app.fetch("/api/x");
    expect(auth()).toBeNull();
  });
});

describe("the platform that opens without sign-in", () => {
  let answer: (message: any) => object;
  beforeEach(() => {
    frame();
    portal = (message) => {
      if (message.type === "21id:ready") deliver(launched({ protocol: 2 }));
      if (message.type === "21id:sign-in") deliver({ id: message.id, ...answer(message) });
    };
    answer = () => ({ type: "21id:signed-in", data: "d1" });
  });

  test("opens as a visitor, asks nothing and sends only the visitor id", async () => {
    const sdk = await page();
    const app = await sdk.open();
    expect(app.user).toBeNull();
    expect((await sdk.launch())!).toMatchObject({ data: "", lang: "ru" });
    status = [401];
    expect((await app.fetch("/api/x")).status).toBe(401);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.headers.get("x-21id-visitor")).toBe(app.visitor.id);
    expect(auth()).toBeNull();
    expect((await (await page()).open()).visitor.id).toBe(app.visitor.id);
    expect(posted.map((m) => m.type)).toEqual(["21id:ready", "21id:ready"]);
    expect(navigated).toEqual([]);
  });

  test("signIn asks once with the reason, and tells the listeners", async () => {
    const app = await (await page()).open();
    const seen: unknown[] = [];
    app.onUser((user) => seen.push(user));
    const [a, b] = await Promise.all([app.signIn({ reason: "x".repeat(200) }), app.signIn()]);
    expect([a, b, app.user, ...seen]).toEqual([ada, ada, ada, ada]);
    const asked = posted.filter((m) => m.type === "21id:sign-in");
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ resume: false, reason: "x".repeat(120) });
    await app.fetch("/api/x");
    expect(auth()).toBe("Bearer s-d1");
  });

  test("a declined sign-in leaves a visitor", async () => {
    answer = () => ({ type: "21id:sign-in-declined", code: "declined" });
    const app = await (await page()).open();
    expect(await app.signIn()).toBeNull();
    expect(app.user).toBeNull();
    expect(navigated).toEqual([]);
  });

  test("resume signs in a student who agreed, and stays quiet for one who did not", async () => {
    expect((await (await page()).open({ resume: true })).user).toEqual(ada);
    expect(posted.at(-1)).toMatchObject({ type: "21id:sign-in", resume: true });
    answer = () => ({ type: "21id:sign-in-declined", code: "consent_needed" });
    expect((await (await page()).open({ resume: true })).user).toBeNull();
  });

  test("answers from another origin, window or request are ignored", async () => {
    portal = (message) => {
      if (message.type === "21id:ready") return deliver(launched({ protocol: 2 }));
      const forged = { type: "21id:signed-in", id: message.id, data: "forged" };
      deliver(forged, { origin: "https://evil.test" });
      deliver(forged, { source: {} });
      deliver({ ...forged, id: "another" });
      deliver({ type: "21id:signed-in", id: message.id, data: "real" });
    };
    const app = await (await page()).open();
    await app.signIn();
    await app.fetch("/api/x");
    expect(auth()).toBe("Bearer s-real");
    expect(listeners).toEqual([]);
  });

  test("an ended session is resumed silently, or the student is a visitor again", async () => {
    let n = 0;
    answer = () => ({ type: "21id:signed-in", data: `d${++n}` });
    const app = await (await page()).open({ resume: true });
    status = [401];
    await app.fetch("/api/x");
    expect(auth()).toBe("Bearer s-d2");
    answer = () => ({ type: "21id:sign-in-declined", code: "consent_needed" });
    status = [401];
    expect((await app.fetch("/api/x")).status).toBe(401);
    expect(app.user).toBeNull();
    expect(posted.filter((m) => m.type === "21id:sign-in").every((m) => m.resume)).toBe(true);
  });

  test("connect() still means a signed-in app", async () => {
    expect((await (await page()).connect())!.user).toEqual(ada);
  });
});

describe("direct visit", () => {
  beforeEach(own);
  const signedBack = async () => {
    expect(await (await (await page()).open()).signIn()).toBeNull();
    return new URL(navigated[0]!).searchParams.get("state")!;
  };

  test("opens without a request or a navigation, whatever the options", async () => {
    const app = await (await page()).open({ resume: true });
    expect(app.user).toBeNull();
    expect(sent).toEqual([]);
    expect(navigated).toEqual([]);
    status = [401];
    await app.fetch("/api/x");
    expect(navigated).toEqual([]);
    expect(() => app.fetch("https://evil.test/api")).toThrow("your own API");
  });

  test("signIn leaves for the sign-in page, and the next load has the student", async () => {
    const state = await signedBack();
    visit(`https://demo.21app.uz/?code=c&state=${state}`);
    expect((await (await page()).open()).user).toEqual(ada);
    visit("https://demo.21app.uz/");
    sent = [];
    // A reload keeps the tab's session.
    expect((await (await page()).open()).user).toEqual(ada);
    expect(sent).toEqual([]);
  });

  test("refusing on the sign-in page returns a visitor", async () => {
    const state = await signedBack();
    visit(`https://demo.21app.uz/?error=access_denied&state=${state}`);
    expect((await (await page()).open()).user).toBeNull();
    expect(navigated).toHaveLength(1);
  });

  test("a forged return is not a sign-in", async () => {
    await signedBack();
    visit("https://demo.21app.uz/?code=c&state=forged");
    expect((await (await page()).open()).user).toBeNull();
    expect(sent.some((call) => call.url.endsWith("/oauth2/token"))).toBe(false);
  });

  test("an expired kept session is dropped, and a refused one never navigates", async () => {
    const keep = (ms: number) => storage.set("21id:session", JSON.stringify({ session: "old", user: ada, scope: "openid profile", expires_at: (Date.now() + ms) / 1000 }));
    keep(-1000);
    expect((await (await page()).open()).user).toBeNull();
    keep(3_600_000);
    const app = await (await page()).open();
    status = [401];
    expect((await app.fetch("/api/x")).status).toBe(401);
    expect(app.user).toBeNull();
    expect(storage.has("21id:session")).toBe(false);
    expect(navigated).toEqual([]);
  });
});

describe("pages outside the usual path", () => {
  test("a link to save goes to 21ID inside it, and is followed on its own page", async () => {
    frame();
    const sdk = await page();
    sdk.download("https://files.example/a");
    expect(posted.at(-1)).toEqual({ type: "21id:open-link", url: "https://files.example/a" });
    own();
    sdk.download("https://files.example/b");
    expect(navigated).toEqual(["https://files.example/b"]);
  });

  test("a file goes straight to its signed address and reports progress", async () => {
    own();
    const sdk = await page();
    const progress: number[] = [];
    await sdk.uploadFile({ upload_id: "u", expires_at: "", method: "PUT", url: "https://storage.example/u" }, new Blob(["abc"]), (n) => progress.push(n));
    expect([sent.at(-1)!.url, progress]).toEqual(["https://storage.example/u", [3]]);
  });

  test("blocked or damaged storage still opens as a visitor", async () => {
    own();
    g.localStorage = { getItem: () => { throw new Error("blocked"); } };
    storage.set("21id_session", "{damaged");
    const app = await (await page()).open();
    expect(app.user).toBeNull();
    expect(app.visitor.id).toMatch(/^[0-9a-f-]{36}$/);
  });

  test("a local dev page opened directly goes to its portal", async () => {
    own();
    g.document = { querySelector: () => ({ getAttribute: () => "http://localhost:3001/__dev" }) };
    void (await page()).open();
    await Bun.sleep(0);
    expect(navigated).toEqual(["http://localhost:3001/__dev"]);
  });
});
