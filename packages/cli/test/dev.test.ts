import { EventEmitter } from "node:events";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, cp, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { startDev, type DevServer } from "../src/dev.ts";
import { loadProject } from "../src/project.ts";
import { testContext } from "./helpers.ts";

const t = testContext({ fetch: async () => new Response(null, { status: 500 }) });
let dev: DevServer;

beforeAll(async () => {
  const example = join(import.meta.dir, "../../../examples/hello");
  for (const path of ["21id.json", "public", "src"]) await cp(join(example, path), join(t.home, path), { recursive: true });
  dev = await startDev(t.context as any, await loadProject(t.home), { port: 0 });
});
afterAll(() => dev?.stop());

const api = (path: string, token: string, body?: object) =>
  fetch(dev.appUrl + path, {
    method: body ? "POST" : "GET",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body && JSON.stringify(body),
  });
const launch = async () => ((await (await fetch(`${dev.portalUrl}/__dev/launch`)).json()) as any).data as string;
const signIn = (launch_data: string) => fetch(`${dev.appUrl}/api/21id/session`, { method: "POST", body: JSON.stringify({ launch_data }) });

describe("21id dev with the hello example", () => {
  test("serves the app, signs in once per launch, and reads School 21 and the database", async () => {
    const page = await (await fetch(dev.appUrl)).text();
    expect(page).toContain(`<meta name="21id-dev-portal" content="${dev.portalUrl}">`);

    const data = await launch();
    const signedIn = (await (await signIn(data)).json()) as any;
    expect(signedIn.user.nickname).toBe("devstud");
    expect((await signIn(data)).status).toBe(401);

    const token = signedIn.session;
    expect((await api("/api/notes", token, { text: "hi <b>" })).status).toBe(201);
    const home = (await (await api("/api/home", token)).json()) as any;
    expect(home.notes[0]).toMatchObject({ nickname: "devstud", text: "hi <b>" });
    expect(home.profile.level).toBe(5);
    expect((await api("/api/home", "21mini_forged")).status).toBe(401);
    expect((await api("/api/notes", token, { text: "x".repeat(201) })).status).toBe(400);
  });

  test("rebuilds and restarts the server when a file changes", async () => {
    const events = (await fetch(`${dev.portalUrl}/__dev/events`)).body!.getReader();
    await events.read();
    // macOS replays the changes made before the watcher started. Unchanged files must not rebuild.
    const next = events.read();
    expect(await Promise.race([next, Bun.sleep(600).then(() => "quiet")])).toBe("quiet");
    await Bun.write(join(t.home, "src/server.ts"), `export default { fetch: () => new Response("changed") };`);
    expect(new TextDecoder().decode((await next).value)).toStartWith("data: {}");
    expect(await (await fetch(`${dev.appUrl}/api/x`)).text()).toBe("changed");
    await events.cancel();
  });
});

test("mail and guest codes reach the app's server as on the platform", async () => {
  const project = testContext({ fetch: async () => new Response(null, { status: 500 }) });
  const source = `import { mail, screens, RpcError } from "@21id/app/server";
    const invite = { to: { email: "g@example.org" }, event: "e", kind: "invited", title: "T", starts_at: new Date(Date.now() + 1e7), ends_at: new Date(Date.now() + 2e7) };
    export default { async fetch() {
      const refused = await mail.invite(invite).catch((e) => e instanceof RpcError && [e.code, e.status]);
      return Response.json([refused, await screens.redeem('dev:{"rooms":[7]}')]);
    } };`;
  await mkdir(join(project.home, "public"), { recursive: true });
  await mkdir(join(project.home, "src"), { recursive: true });
  await Bun.write(join(project.home, "public/index.html"), "<p>x</p>");
  await Bun.write(join(project.home, "src/server.ts"), source);
  await Bun.write(join(project.home, "21id.json"), JSON.stringify({ slug: "mails", public: "public", server: "src/server.ts", scopes: [] }));
  const running = await startDev(project.context as any, await loadProject(project.home), { port: 0, watch: false });
  try {
    const [refused, redeemed] = (await (await fetch(`${running.appUrl}/api/x`)).json()) as any;
    expect(refused).toEqual(["unauthenticated", 401]);
    expect(redeemed.screen.config).toEqual({ rooms: [7] });
  } finally {
    await running.stop();
  }
});

test("the app gets its own .env secrets, but never runtime or interpreter settings", async () => {
  const project = testContext({ fetch: async () => new Response(null, { status: 500 }) });
  const names = ["API_KEY", "QUOTED", "TWENTYONE_RPC_TOKEN", "BUN_OPTIONS", "NODE_OPTIONS"];
  await Bun.write(join(project.home, "21id.json"), JSON.stringify({ slug: "secrets", public: "public", server: "server.ts" }));
  await Bun.write(join(project.home, "public/index.html"), "<p>x</p>");
  await Bun.write(join(project.home, "server.ts"), `export default { fetch: () => Response.json(Object.fromEntries(${JSON.stringify(names)}.map((n) => [n, process.env[n] ?? null]))) };`);
  await Bun.write(join(project.home, ".env"), `API_KEY=abc\nQUOTED="q q"\n# comment\nlower=1\nTWENTYONE_RPC_TOKEN=stolen\nBUN_OPTIONS=--smol\nNODE_OPTIONS=--inspect\n`);
  const before = process.listeners("SIGINT");
  const running = await startDev(project.context as any, await loadProject(project.home), { port: 0 });
  const interrupt = process.listeners("SIGINT").filter((listener) => !before.includes(listener));
  try {
    const seen = (await (await fetch(`${running.appUrl}/api/env`)).json()) as Record<string, string | null>;
    expect(seen).toMatchObject({ API_KEY: "abc", QUOTED: "q q", BUN_OPTIONS: null, NODE_OPTIONS: null });
    expect(seen.TWENTYONE_RPC_TOKEN).not.toBe("stolen");
    expect((await fetch(`${running.appUrl}/%E0%A4`)).status).toBe(400);
    // Ctrl-C closes this server and no other listener of the process.
    expect(interrupt).toHaveLength(1);
    interrupt[0]!("SIGINT");
    while (process.listeners("SIGINT").length > before.length) await Bun.sleep(5);
    await expect(fetch(`${running.appUrl}/api/env`)).rejects.toThrow();
  } finally {
    await running.stop();
  }
});

test("a broken app server is reported and the portal learns of the fix", async () => {
  const project = testContext({ fetch: async () => new Response(null, { status: 500 }) });
  await Bun.write(join(project.home, "21id.json"), JSON.stringify({ slug: "crash", public: "public", server: "server.ts" }));
  await Bun.write(join(project.home, "public/index.html"), "<p>x</p>");
  await Bun.write(join(project.home, "server.ts"), `throw new Error("boot"); export default {};`);
  const running = await startDev(project.context as any, await loadProject(project.home), { port: 0 });
  try {
    expect(project.err.join("\n")).toContain("Build failed: The app server exited");
    const gone = new AbortController();
    const events = (await fetch(`${running.portalUrl}/__dev/events`, { signal: gone.signal })).body!.getReader();
    await events.read();
    await Bun.write(join(project.home, "server.ts"), `export default { fetch: () => new Response("fixed") };`);
    expect(new TextDecoder().decode((await events.read()).value)).toStartWith("data: {}");
    expect(await (await fetch(`${running.appUrl}/api/x`)).text()).toBe("fixed");
    // A closed tab is forgotten by the server.
    gone.abort();
    await Bun.sleep(50);
    // A folder that cannot be read is left out of the watch; a change elsewhere still rebuilds.
    const again = (await fetch(`${running.portalUrl}/__dev/events`)).body!.getReader();
    await again.read();
    const locked = join(project.home, "locked");
    await mkdir(locked, { mode: 0o000 });
    try {
      await Bun.write(join(project.home, "public/index.html"), "<p>changed</p>");
      await again.read();
      expect(await (await fetch(running.appUrl)).text()).toContain("changed");
    } finally {
      await chmod(locked, 0o700);
      await again.cancel();
    }
  } finally {
    await running.stop();
  }
});

test.each(["while running", "from the start"])("a watcher that fails %s is replaced by looking at file times", async (when) => {
  const project = testContext({ fetch: async () => new Response(null, { status: 500 }) });
  await Bun.write(join(project.home, "21id.json"), JSON.stringify({ slug: "polled", public: "public" }));
  await Bun.write(join(project.home, "public/index.html"), "<p>x</p>");
  const failing = Object.assign(new EventEmitter(), { close() {} });
  const denied = new Error("EACCES: permission denied, watch");
  const watch = (() => {
    if (when === "from the start") throw denied;
    return failing;
  }) as any;
  const running = await startDev(project.context as any, await loadProject(project.home), { port: 0, watch });
  try {
    if (when === "while running") failing.emit("error", denied);
    expect(project.err.join("\n")).toContain("Checking for changes");
    await Bun.write(join(project.home, "public/index.html"), "<p>changed</p>");
    let page = "";
    for (let i = 0; i < 100 && !page.includes("changed"); i++) {
      await Bun.sleep(50);
      page = await (await fetch(running.appUrl)).text();
    }
    expect(page).toContain("changed");
  } finally {
    await running.stop();
  }
});
