import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cp } from "node:fs/promises";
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
    // Let the file watcher settle before the change.
    await Bun.sleep(100);
    await Bun.write(join(t.home, "src/server.ts"), `export default { fetch: () => new Response("changed") };`);
    expect(new TextDecoder().decode((await events.read()).value)).toStartWith("data: {}");
    expect(await (await fetch(`${dev.appUrl}/api/x`)).text()).toBe("changed");
    await events.cancel();
  });
});
