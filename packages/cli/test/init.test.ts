import { expect, test } from "bun:test";
import { cp } from "node:fs/promises";
import { join } from "node:path";
import { sourceFiles } from "../src/build.ts";
import { loadProject } from "../src/project.ts";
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

test("the starter template is a whole app, and its source travels without secrets", async () => {
  const t = testContext({ fetch: async () => new Response(null, { status: 500 }) });
  expect(await run(["init", "board", "--template", "starter"], t.context)).toBe(0);
  const dir = join(t.home, "board");
  expect((await Bun.file(join(dir, "21id.json")).json()).slug).toBe("board");
  expect(await Bun.file(join(dir, "AGENTS.md")).exists()).toBe(true);
  await cp(join(dir, "vendor/21id-app"), join(dir, "node_modules/@21id/app"), { recursive: true });
  expect(await run(["build", "--dir", dir], t.context)).toBe(0);

  await Bun.write(join(dir, ".env"), "KEY=<TOKEN>\n");
  await Bun.write(join(dir, "server.pem"), "<KEY>\n");
  await Bun.write(join(dir, "notes.local"), "private");
  for (const name of ["credentials.json", "service-account-prod.json", "local.sqlite"]) await Bun.write(join(dir, name), "<KEY>");
  await Bun.write(join(dir, ".gitignore"), "node_modules/\n*.local\n");
  const paths = (await sourceFiles(await loadProject(dir))).map((f) => f.path);
  expect(paths).toContain("source/src/server.ts");
  expect(paths).toContain("source/public/main.ts");
  expect(paths.filter((p) => /node_modules|\.21id\/|\.env|\.pem|\.local|\.gitignore|credentials|service-account|\.sqlite/.test(p))).toEqual([]);

  expect(await run(["init", "other", "--template", "nope"], t.context)).toBe(1);
});
