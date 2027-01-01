/**
 * npm has `@21id/cli` and its `@21id/cli-<platform>` binaries (scripts/publish-npm.sh). The SDK,
 * the host and the names `21id` and `21id-cli` are not there: nothing may ask a registry for those.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { run } from "../src/run.ts";
import { tempDir, testContext } from "./helpers.ts";

const ROOT = join(import.meta.dir, "../../..");
const OURS = /^(21id|21id-cli|@21id\/(?!cli(?:-|$)).+)$/;
/** An install or run by name: `bun add -g 21id-cli`, `npx 21id`, `npm i @21id/app`. */
const BY_NAME = /\b(?:(?:bun|npm|pnpm|yarn)\s+(?:add|install|i|x|create|dlx|exec)|bunx|npx)(?:\s+-[\w-]+)*\s+["']?(?:21id(?:-cli)?(?![\w./-])|@21id\/(?!cli(?!\w)))/;

const manifests = (root: string) =>
  [...new Bun.Glob("**/package.json").scanSync({ cwd: root, dot: true })].filter((path) => !/(^|\/)node_modules\//.test(path));

/** Dependencies on our names that would be fetched from a registry. */
async function fetched(root: string, path: string): Promise<string[]> {
  const manifest = await Bun.file(join(root, path)).json();
  return ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].flatMap((kind) =>
    Object.entries<string>(manifest[kind] ?? {})
      .filter(([name, spec]) => OURS.test(name) && !/^(workspace|file):/.test(spec))
      .map(([name, spec]) => `${path}: ${name}@${spec}`),
  );
}

describe("unpublished package names", () => {
  test("no manifest of this repository takes them from a registry", async () => {
    const found = await Promise.all(manifests(ROOT).map((path) => fetched(ROOT, path)));
    expect(found.flat()).toEqual([]);
  });

  test.each(["", "starter"])("a project made by init takes them from its own folder (%s)", async (template) => {
    const t = testContext({ fetch: async () => new Response(null, { status: 500 }) });
    expect(await run(["init", "app", ...(template ? ["--template", template] : [])], t.context)).toBe(0);
    const dir = join(t.home, "app");
    for (const path of manifests(dir)) expect(await fetched(dir, path)).toEqual([]);
    expect((await Bun.file(join(dir, "package.json")).json()).dependencies).toEqual({ "@21id/app": "file:./vendor/21id-app" });
    expect((await Bun.file(join(dir, "vendor/21id-app/package.json")).json()).dependencies).toBeUndefined();
  });

  test("no text or source tells anyone to install them by name", async () => {
    // What it must and must not catch.
    for (const bad of ["bun add -g 21id-cli", "npm i @21id/app", "npm i @21id/client", "bunx 21id-cli", "npx 21id deploy", "npm i -g 21id"]) expect(bad).toMatch(BY_NAME);
    for (const fine of ["brew install 21id/tap/id21", "bun install", "cd packages/cli && bun link", "npx @21id/cli deploy", "npm i -g @21id/cli"]) expect(fine).not.toMatch(BY_NAME);
    const found: string[] = [];
    for (const path of new Bun.Glob("**/*.{md,ts,js,json,html,sh,yml}").scanSync({ cwd: ROOT, dot: true })) {
      if (/(^|\/)(node_modules|dist|temp-[^/]*|coverage)\//.test(path) || path === "packages/cli/test/registry.test.ts") continue;
      const text = await Bun.file(join(ROOT, path)).text();
      if (BY_NAME.test(text)) found.push(path);
    }
    expect(found).toEqual([]);
  });

  test("building a project without an installed SDK asks no registry", async () => {
    const asked: string[] = [];
    const registry = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => (asked.push(new URL(request.url).pathname), new Response(null, { status: 404 })),
    });
    try {
      // Hand-made: no package.json, so nothing tells Bun where the name should come from.
      const dir = tempDir();
      await Bun.write(join(dir, "21id.json"), '{"slug":"board","public":"public","server":"server.ts"}');
      await Bun.write(join(dir, "public/index.html"), "<p>hi</p>");
      await Bun.write(join(dir, "server.ts"), `import { session } from "@21id/app/server"; export default { fetch: session };`);
      const url = `http://127.0.0.1:${registry.port}`;
      const child = Bun.spawn([process.execPath, "--no-env-file", "--config=/dev/null", join(import.meta.dir, "../src/bin.ts"), "build"], {
        cwd: dir,
        env: { PATH: process.env.PATH, HOME: tempDir(), BUN_CONFIG_REGISTRY: url, npm_config_registry: url, BUN_INSTALL_CACHE_DIR: tempDir() },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect({ asked, code, error }).toEqual({ asked: [], code: 0, error: "" });
    } finally {
      registry.stop(true);
    }
  }, 20_000);
});
