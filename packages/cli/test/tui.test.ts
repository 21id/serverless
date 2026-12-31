import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { Context } from "../src/context.ts";
import { run } from "../src/run.ts";
import { actions, render, type State } from "../src/tui.ts";
import { plain, type Terminal } from "../src/ui.ts";
import { fakeIssuer, testContext } from "./helpers.ts";

const strip = (text: string) => text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
const signedInLinked: State = { account: { status: "in", text: "ada" }, project: { slug: "board", linked: true } };
const labels = (state: State) => actions(state).map((a) => a.label);

function fakeTerminal(columns = 80, rows = 24) {
  const input = Object.assign(new PassThrough(), {
    raw: false,
    isTTY: true,
    setRawMode(value: boolean) {
      this.raw = value;
    },
  });
  let text = "";
  const output = Object.assign(new EventEmitter(), {
    columns,
    rows,
    isTTY: true,
    write(chunk: string) {
      text += chunk;
      return true;
    },
  });
  const terminal = { input, output } as unknown as Terminal;
  /** The newest drawing of the menu. */
  const screen = () => strip(text.slice(text.lastIndexOf("\x1b[H")));
  const waitFor = async (what: string, from = () => screen()) => {
    for (let i = 0; i < 400 && !from().includes(what); i++) await Bun.sleep(5);
    expect(from()).toContain(what);
  };
  return { terminal, input, output, screen, waitFor, all: () => text, press: (key: string) => input.write(key) };
}

function session(options: { signedIn?: boolean; size?: [number, number]; fetch?: (url: URL) => Response; env?: Record<string, string> } = {}) {
  const issuer = fakeIssuer();
  const tty = fakeTerminal(...(options.size ?? [80, 24]));
  const t = testContext({
    fetch: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/userinfo") return options.fetch?.(url) ?? Response.json({ preferred_username: "ada\x1b[2J" });
      return (await issuer.handle(input, init)) ?? options.fetch?.(url) ?? Response.json([]);
    },
    terminal: tty.terminal,
  });
  Object.assign(t.env, options.env);
  const listeners = () => ["SIGINT", "SIGTERM", "SIGHUP", "exit", "uncaughtExceptionMonitor"].map((n) => process.listenerCount(n));
  return { ...t, ...tty, listeners };
}

/** Down arrows to the action with this label. */
async function choose(s: ReturnType<typeof session>, label: string) {
  await s.waitFor(label);
  const items = () => s.screen().split("\n").filter((l) => l.startsWith("›"));
  for (let i = 0; i < 20 && !items()[0]?.startsWith(`› ${label}`); i++) {
    s.press("\x1b[B");
    await Bun.sleep(1);
  }
  await s.waitFor(`› ${label}`);
  s.press("\r");
}

describe("actions", () => {
  test("follow the sign-in state and the project", () => {
    expect(labels({ account: { status: "out" }, project: null })).toEqual(["Sign in", "New app", "All commands", "Quit"]);
    expect(labels({ account: { status: "out" }, project: { slug: "a", linked: true } })).not.toContain("Deploy");
    expect(labels(signedInLinked)).toContain("Deploy");
    expect(labels(signedInLinked)).not.toContain("Link");
    expect(labels({ ...signedInLinked, project: { slug: "a", linked: false } })).toContain("Link");
    expect(labels({ ...signedInLinked, project: { problem: "21id.json: is not valid JSON" } })).not.toContain("New app");
  });
});

describe("render", () => {
  test.each([
    [80, 24],
    [120, 40],
    [40, 30],
    [30, 14],
    [20, 8],
    [8, 3],
  ])("fits %ix%i, keeping the selected action visible", (columns, rows) => {
    const last = actions(signedInLinked).length - 1;
    const lines = render(signedInLinked, last, columns, rows).map(strip);
    expect(lines.length).toBeLessThanOrEqual(rows);
    expect(Math.max(...lines.map((l) => [...l].length))).toBeLessThan(columns);
    expect(lines.some((l) => l.startsWith("›"))).toBe(true);
  });
  test("shows the large art only where it fits", () => {
    const art = (columns: number, rows: number) => render(signedInLinked, 0, columns, rows).join("\n").includes("██████╗");
    expect(art(80, 40)).toBe(true);
    expect(art(30, 40)).toBe(false);
    expect(art(80, 14)).toBe(false);
    // The usual 80x24 with a linked project still gets the small one, with every action.
    const usual = render(signedInLinked, 0, 80, 24).join("\n");
    expect(usual).toContain("▀▀█ ▄█");
    expect(usual).toContain("Quit");
  });
});

describe("plain mode", () => {
  test.each<[Record<string, string>, boolean]>([
    [{}, false],
    [{ CI: "false" }, false],
    [{ CI: "true" }, true],
    [{ NO_COLOR: "1" }, true],
    [{ NO_COLOR: "" }, false],
    [{ TERM: "dumb" }, true],
  ])("%j", (env, expected) => expect(plain(env, false)).toBe(expected));

  test.each<[Record<string, string>]>([[{ CI: "1" }], [{ NO_COLOR: "1" }]])("no arguments print the help, without escapes (%j)", async (env) => {
    const s = session({ env });
    expect(await run([], s.context)).toBe(0);
    expect(s.out.join("\n")).toContain("Usage: 21id <command>");
    expect(s.all()).toBe("");
  });

  test("a failed command stays unstyled for scripts and is marked for a person", async () => {
    const script = session({ env: { CI: "1" } });
    expect(await run(["apps"], script.context)).toBe(1);
    expect(script.err).toEqual(["Error: You are not logged in\nRun `21id login`"]);
    const person = session();
    expect(await run(["apps"], person.context)).toBe(1);
    expect(strip(person.err[0]!)).toStartWith("✗ Error: You are not logged in");
  });

  test("progress is erased before the result, and changes are confirmed with a check mark", async () => {
    const s = session({ fetch: () => Response.json([]) });
    expect(await run(["login"], s.context)).toBe(0);
    expect(s.all()).toContain("Waiting for you to confirm…");
    expect(s.all()).toEndWith("\r\x1b[2K");
    expect(strip(s.out.at(-1)!)).toBe("✓ Logged in.");
  });
});

describe("interactive screen", () => {
  test("shows who is signed in, redraws on resize, runs an action and restores the terminal", async () => {
    const s = session();
    await run(["login"], s.context);
    const before = s.listeners();
    const done = run([], s.context);
    await s.waitFor("signed in as ada[2J");
    expect(s.screen()).toContain("no 21id.json");
    expect(s.input.raw).toBe(true);

    Object.assign(s.output, { columns: 24, rows: 10 });
    s.output.emit("resize");
    expect(s.screen()).not.toContain("██");
    expect(Math.max(...s.screen().split("\n").map((l) => [...l.trimEnd()].length))).toBeLessThan(24);

    await choose(s, "My apps");
    await s.waitFor("Press any key", s.all);
    expect(s.out.at(-1)).toContain("No apps yet");
    s.press("q");
    expect(await done).toBe(0);
    expect(s.input.raw).toBe(false);
    expect(s.all()).toEndWith("\n");
    expect(s.all().lastIndexOf("\x1b[?1049l")).toBeGreaterThan(s.all().lastIndexOf("\x1b[?1049h"));
    expect(s.listeners()).toEqual(before);
  });

  test("asks for a folder name, creates the app and then offers project actions", async () => {
    const s = session();
    const done = run([], s.context);
    await choose(s, "New app");
    await s.waitFor("Folder name", s.all);
    s.press(".\r");
    await s.waitFor("Press any key", s.all);
    expect(await Bun.file(join(s.home, "21id.json")).exists()).toBe(true);
    s.press("\r");
    await s.waitFor(", not linked to an app");
    expect(s.screen()).toContain("Run locally");
    await choose(s, "Quit");
    expect(await done).toBe(0);
  });

  test("an empty answer or Ctrl+C at a question runs nothing", async () => {
    const s = session();
    const done = run([], s.context);
    for (const answer of ["\r", "\x03"]) {
      const asked = s.all().length;
      await choose(s, "New app");
      await s.waitFor("Folder name", () => s.all().slice(asked));
      s.press(answer);
      await Bun.sleep(20);
      expect(s.input.raw).toBe(true);
    }
    expect([...new Bun.Glob("**/21id.json").scanSync(s.home)]).toEqual([]);
    s.press("\x03");
    expect(await done).toBe(130);
    expect(s.input.raw).toBe(false);
  });

  test("a broken project and an unreachable 21ID are reported, not fatal", async () => {
    const s = session({ fetch: () => new Response(null, { status: 503 }) });
    await run(["login"], s.context);
    await Bun.write(join(s.home, "21id.json"), "{");
    const done = run([], s.context as Context);
    await s.waitFor("sign-in problem: cannot reach 21ID");
    expect(s.screen()).toContain("is not valid JSON");
    s.press("\x1b");
    expect(await done).toBe(0);
  });
});
