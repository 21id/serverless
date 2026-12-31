import { afterAll, beforeAll, expect, test } from "bun:test";
import { cp } from "node:fs/promises";
import { join } from "node:path";
import { startDev, type DevServer } from "../src/dev.ts";
import { loadProject } from "../src/project.ts";
import { testContext } from "./helpers.ts";

const t = testContext({ fetch: async () => new Response(null, { status: 500 }) });
let dev: DevServer;

beforeAll(async () => {
  const example = join(import.meta.dir, "../../../examples/widget");
  for (const path of ["21id.json", "public", "src"]) await cp(join(example, path), join(t.home, path), { recursive: true });
  dev = await startDev(t.context as any, await loadProject(t.home), { port: 0, watch: false });
});
afterAll(() => dev?.stop());

test("shows the example widget in the same closed frame as 21ID", async () => {
  const page = await (await fetch(`${dev.portalUrl}/widgets`)).text();
  expect(page).toContain("/_21id/widget/1/");
  const frame = await fetch(`${dev.appUrl}/_21id/widget/1/pulse`);
  expect(frame.status).toBe(200);
  expect(frame.headers.get("content-security-policy")).toContain(`frame-ancestors ${dev.portalUrl}`);
  const entry = /data-src="([^"]+)"/.exec(await frame.text())![1]!;
  const file = await fetch(dev.appUrl + entry);
  expect(file.headers.get("content-security-policy")).toContain("connect-src 'none'");
  const answer = (await (await fetch(`${dev.portalUrl}/__dev/widget-data?key=pulse`)).json()) as any;
  expect(answer.data).toMatchObject({ campus: "Tashkent" });
  // Without the session of 21ID the example answers nobody.
  expect((await fetch(`${dev.appUrl}/api/widgets/pulse`)).status).toBe(401);
});
