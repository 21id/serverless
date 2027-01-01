import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { NEWEST_DATE } from "@21id/host/compatibility";
import { run } from "../src/run.ts";
import { fakeIssuer, testContext } from "./helpers.ts";

const APP = "11111111-2222-4333-8444-555555555555";
const hosted = (id: string, slug: string) => ({ id, name: slug.toUpperCase(), status: "approved", mini: { source: "hosted", slug, status: "live" } });

/** A signed-in CLI in a project folder, with a scripted platform API. */
async function signedIn(api: (path: string, init: RequestInit) => unknown, config: object = { appId: APP }) {
  const issuer = fakeIssuer();
  const seen: string[] = [];
  const opened: string[] = [];
  const t = testContext({
    fetch: async (input, init) => {
      const fromIssuer = String(input).endsWith("/userinfo") ? null : await issuer.handle(input, init);
      if (fromIssuer) return fromIssuer;
      const url = new URL(String(input));
      seen.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
      const answer = api(url.pathname, init ?? {});
      return answer instanceof Response ? answer : Response.json(answer);
    },
    openBrowser: (url) => void opened.push(url),
  });
  await run(["login"], t.context);
  opened.length = 0;
  await Bun.write(join(t.home, "21id.json"), JSON.stringify({ slug: "board", public: "public", ...config }));
  const cli = async (...args: string[]) => {
    t.out.length = 0;
    t.err.length = 0;
    const code = await run(args, t.context);
    return { code, out: t.out.join("\n"), err: t.err.join("\n") };
  };
  return { ...t, cli, seen, opened };
}

test("--version prints the package version", async () => {
  const t = testContext({ fetch: async () => new Response() });
  expect(await run(["--version"], t.context)).toBe(0);
  expect(await run(["--version", "--json"], t.context)).toBe(0);
  expect(t.out).toEqual([pkg.version, JSON.stringify({ version: pkg.version })]);
});

test("wrong usage exits 2", async () => {
  const t = testContext({ fetch: async () => new Response() });
  for (const args of [["--nope"], ["frobnicate"], ["dev", "--port", "x"]]) {
    await Bun.write(join(t.home, "21id.json"), '{"slug":"board","public":"public"}');
    expect(await run(args, t.context)).toBe(2);
  }
});

describe("platform commands", () => {
  test("whoami, apps and api-logs print what the API answers", async () => {
    const t = await signedIn((path) =>
      path === "/userinfo"
        ? { preferred_username: "ada", sub: "s1" }
        : path === "/api/v1/apps"
          ? [hosted(APP, "board"), { id: "2", name: "Plain", status: "pending" }]
          : { items: [{ at: "2026-01-02T03:04:05Z", api: "school21", method: "profile", status: 200, ms: 12 }] },
    );
    expect((await t.cli("whoami")).out).toBe("ada s1");
    expect((await t.cli("apps")).out).toContain("hosted:board (live)");
    expect((await t.cli("api-logs")).out).toBe("2026-01-02T03:04:05.000Z  school21  profile  200  12 ms");
  });

  test("link picks the only hosted app, asks to choose between several, and reports none", async () => {
    let apps = [hosted(APP, "board"), hosted("2", "other")];
    const t = await signedIn(() => apps, {});
    expect((await t.cli("link")).err).toContain("Name one of: board, other");
    expect((await t.cli("link", "other")).out).toBe("Linked to OTHER (other)");
    expect((await Bun.file(join(t.home, "21id.json")).json()).appId).toBe("2");
    apps = [];
    expect((await t.cli("link")).err).toContain("None of your apps");
  });

  test("rollback sends the version as a number", async () => {
    let sent: unknown;
    const t = await signedIn((_, init) => ((sent = JSON.parse(String(init.body))), { version: 3 }));
    expect((await t.cli("rollback", "3")).out).toBe("Now serving version 3");
    expect(sent).toEqual({ version: 3 });
    await t.cli("rollback");
    expect(sent).toEqual({});
  });

  test("secrets: the value can come from stdin; bad names, values and actions are refused", async () => {
    let sent: unknown;
    const t = await signedIn((path, init) => {
      if (init.method === "PUT") sent = JSON.parse(String(init.body));
      return path.endsWith("/secrets") ? { items: [] } : new Response(null, { status: 204 });
    });
    expect((await t.cli("secrets")).out).toBe("No secrets.");
    t.context.readStdin = async () => "placeholder\n";
    const saved = await t.cli("secrets", "set", "API_KEY");
    expect(saved.err).toContain("press Ctrl+D");
    expect(sent).toEqual({ value: "placeholder" });
    expect((await t.cli("secrets", "set", "PATH", "x")).err).toContain("cannot be used");
    expect((await t.cli("secrets", "set", "EMPTY", "")).err).toContain("1 byte to 4 KB");
    expect((await t.cli("secrets", "drop", "A")).code).toBe(2);
  });

  test("domains: add shows the DNS records, verify reports each outcome", async () => {
    const domain = { domain: "a.example", status: "pending", txt_name: "_21id.a.example", txt_value: "v", cname_target: "board.21app.uz", a_records: ["192.0.2.1"], error: null as string | null };
    let answer: unknown = domain;
    const t = await signedIn((path, init) => (init.method === "DELETE" ? new Response(null, { status: 204 }) : path.endsWith("/domains") && !init.method ? { items: [domain] } : answer));
    expect((await t.cli("domains")).out).toBe("a.example  pending");
    const added = (await t.cli("domains", "add", "a.example")).out;
    expect(added).toContain("CNAME a.example -> board.21app.uz\n  or A 192.0.2.1");
    answer = { ...domain, status: "verified" };
    expect((await t.cli("domains", "verify", "a.example")).out).toBe("a.example is verified.");
    answer = { ...domain, error: "domain_taken" };
    expect((await t.cli("domains", "verify", "a.example")).out).toContain("another app");
    expect((await t.cli("domains", "rm", "a.example")).out).toBe("Removed a.example");
    expect((await t.cli("domains", "add")).code).toBe(2);
  });

  test("logs --follow asks only for newer entries and keeps control characters out", async () => {
    let polls = 0;
    const t = await signedIn(() => (polls++ ? { error: { code: "stop", message: "enough" } } : { items: [{ seq: 7, at: 0, level: "info", message: "a\x1b[31mb" }] }));
    let first = true;
    const failing = t.context.fetch!;
    t.context.fetch = async (input, init) => {
      const response = await failing(input, init);
      if (first) return ((first = false), response);
      return new Response(await response.text(), { status: 400 });
    };
    const result = await t.cli("logs", "--follow");
    expect(result.out).toBe("1970-01-01T00:00:00.000Z info a\\x1b[31mb");
    expect(t.seen.at(-1)).toContain("?after=7");
    expect(result.err).toContain("enough");
  });

  test("open prints the address and opens it unless told not to", async () => {
    const t = await signedIn(() => ({}));
    expect((await t.cli("open")).out).toBe("https://board.21app.uz");
    await t.cli("open", "--no-open");
    expect(t.opened).toEqual(["https://board.21app.uz"]);
  });
});

test("dev serves until it is interrupted, opening the portal for a person", async () => {
  const opened: string[] = [];
  const t = testContext({ fetch: async () => new Response(null, { status: 500 }), openBrowser: (url) => void opened.push(url) });
  await Bun.write(join(t.home, "21id.json"), '{"slug":"board","public":"public"}');
  await Bun.write(join(t.home, "public/index.html"), "<head></head>hello");
  const listening = process.listenerCount("SIGINT");
  const done = run(["dev", "--port", "0"], t.context);
  for (let i = 0; i < 400 && !opened.length; i++) await Bun.sleep(5);
  expect(t.out.join()).toContain(`Running at ${opened[0]}`);
  process.emit("SIGINT");
  expect(await done).toBe(0);
  expect(process.listenerCount("SIGINT")).toBe(listening);
});

describe("compatibility", () => {
  test("init writes the newest date, and the build carries date and flags", async () => {
    const t = testContext({ fetch: async () => new Response(null, { status: 500 }) });
    expect(await run(["init", "board"], t.context)).toBe(0);
    const config = await Bun.file(join(t.home, "board/21id.json")).json();
    expect(config.compatibility_date).toBe(NEWEST_DATE);
    await Bun.write(join(t.home, "board/21id.json"), JSON.stringify({ ...config, compatibility_flags: ["sign_in_on_open"] }));
    expect(await run(["build", "--dir", "board"], t.context)).toBe(0);
    expect(await Bun.file(join(t.home, "board/.21id/out/manifest.json")).json()).toMatchObject({ compatibility_date: NEWEST_DATE, compatibility_flags: ["sign_in_on_open"] });
  });

  test("a date or flag the platform does not know is refused before the build", async () => {
    for (const bad of [{ compatibility_date: "2999-01-01" }, { compatibility_date: "soon" }, { compatibility_flags: ["nope"] }]) {
      const t = await signedIn(() => ({}), { appId: APP, ...bad });
      const result = await t.cli("build");
      expect(result.code).toBe(1);
      expect(result.err).toContain("21id.json");
    }
  });

  test("versions lists the kept releases and who deployed them", async () => {
    const release = { created_at: "2027-01-02T03:04:05Z", by: "u1", active: false };
    const t = await signedIn(() => ({
      items: [
        { ...release, version: 2, active: true, by_name: "ada", compatibility_date: "2027-01-01", compatibility_flags: ["sign_in_on_open"] },
        { ...release, version: 1, by_name: null, compatibility_date: "2026-12-31", compatibility_flags: [] },
      ],
    }));
    const lines = (await t.cli("versions")).out.split("\n");
    expect(lines[0]).toBe("*  2  2027-01-02T03:04:05.000Z  2027-01-01 sign_in_on_open  ada");
    expect(lines[1]).toContain("2026-12-31");
    expect(lines[1]).toEndWith("u1");
    expect(t.seen.at(-1)).toBe(`GET /v1/apps/${APP}/deployments`);
  });
});

test("device deploy, versions and rollback use the app's device releases", async () => {
  const bodies: unknown[] = [];
  const release = { number: 2, status: "approved", kinds: ["panel-480"], submitted_at: "2027-01-01T00:00:00Z", note: "" };
  const block = { entry: "/api/device", kinds: ["panel-480"], public: true };
  const t = await signedIn(
    (path, init) => {
      if (init.body) bodies.push(JSON.parse(String(init.body)));
      if (path.endsWith("/rollback")) return { number: 1, moved: 2 };
      return init.method === "POST" ? { number: 2, status: "pending" } : { items: [release], assigned: [{ name: "Hall", release: 2 }] };
    },
    { appId: APP, server: "server.ts", device: block },
  );
  expect((await t.cli("device", "deploy", "--note", "floor 2")).out).toContain("release 2 waits for review");
  expect((await t.cli("device", "versions")).out).toContain("Hall: release 2");
  expect((await t.cli("device", "rollback", "1")).out).toContain("use release 1");
  expect((await t.cli("device", "rollback")).code).toBe(2);
  expect(t.seen.map((line) => line.replace(APP, "APP"))).toEqual([
    "POST /api/v1/apps/APP/device/releases",
    "GET /api/v1/apps/APP/device/releases",
    "POST /api/v1/apps/APP/device/rollback",
  ]);
  expect(bodies).toEqual([{ ...block, note: "floor 2" }, { version: 1 }]);
});

test("device deploy refuses a project without a device block", async () => {
  const t = await signedIn(() => ({}));
  const done = await t.cli("device", "deploy");
  expect(done.code).toBe(1);
  expect(done.err).toContain('no "device" block');
});
