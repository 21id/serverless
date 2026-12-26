import { expect, test } from "bun:test";
import { cp } from "node:fs/promises";
import { join } from "node:path";
import { run } from "../src/run.ts";
import { tempDir, testContext } from "./helpers.ts";

test("a fresh clone of a new project installs and builds without npm", async () => {
  const t = testContext({ fetch: async () => new Response(null, { status: 500 }) });
  expect(await run(["init", "my-first"], t.context)).toBe(0);
  // Another machine: only the committed files, far from this repository.
  const clone = join(tempDir(), "clone");
  await cp(join(t.home, "my-first"), clone, { recursive: true });

  const install = Bun.spawn([process.execPath, "install"], {
    cwd: clone,
    // An unreachable registry proves that nothing is downloaded.
    env: { PATH: process.env.PATH, HOME: tempDir(), BUN_CONFIG_REGISTRY: "http://127.0.0.1:1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(await install.exited).toBe(0);
  expect(await Bun.file(join(clone, "node_modules/@21id/app/src/server.ts")).exists()).toBe(true);

  t.context.cwd = clone;
  expect(await run(["build"], t.context)).toBe(0);
  expect(await Bun.file(join(clone, ".21id/out/server.js")).text()).toContain("TWENTYONE_RPC_URL");
});
