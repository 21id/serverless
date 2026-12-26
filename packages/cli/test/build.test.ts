import { describe, expect, test } from "bun:test";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { run } from "../src/run.ts";
import { testContext } from "./helpers.ts";

/** A fake esm.sh with a re-exporting entry, as the real one answers. */
function app(files: Record<string, string>, remote: { value: string }) {
  let downloads = 0;
  const t = testContext({
    fetch: async (input) => {
      downloads++;
      const url = new URL(String(input));
      if (url.pathname === "/greet@1.0.0") return new Response(`export * from "/greet@1.0.0/es2022/greet.mjs";`);
      if (url.pathname === "/greet@1.0.0/es2022/greet.mjs") return new Response(remote.value);
      return new Response("missing", { status: 404 });
    },
  });
  const write = async () => {
    for (const [path, content] of Object.entries({ "21id.json": JSON.stringify({ slug: "demo", public: "public", server: "src/server.ts" }), ...files }))
      await Bun.write(join(t.home, path), content);
  };
  const build = async (...args: string[]) => {
    const code = await run(["build", "--json", ...args], t.context);
    return { code, result: JSON.parse(t.out.at(-1)!) };
  };
  return { ...t, write, build, downloads: () => downloads };
}

const files = {
  "public/index.html": `<!doctype html><head></head><body><script type="module" src="./main.ts"></script></body>`,
  "public/main.ts": `import { openLink } from "@21id/app/client"; openLink("https://21id.uz");`,
  "public/robots.txt": "User-agent: *",
  "public/.env": "SECRET=1",
  "src/server.ts": `import { hello } from "https://esm.sh/greet@1.0.0"; export default { fetch: () => new Response(hello) };`,
  ".env": "SECRET=1",
};
const remote = () => ({ value: `export const hello = "hello from esm";` });

describe("build", () => {
  test("bundles esm.sh imports, pins them and archives only what runs", async () => {
    const t = app(files, remote());
    await t.write();
    const { code, result } = await t.build();
    expect(code).toBe(0);
    expect(result.files).toContain("manifest.json");
    expect(result.files).toContain("server.js");
    expect(result.files).toContain("public/index.html");
    expect(result.files).toContain("public/robots.txt");
    expect(result.files.some((f: string) => /\.ts$|\.env/.test(f))).toBe(false);
    expect(result.files.every((f: string) => /^(manifest\.json|server\.js|public\/)/.test(f))).toBe(true);
    expect(await Bun.file(join(result.dir, "server.js")).text()).toContain("hello from esm");
    const lock = await Bun.file(join(t.home, "21id.lock.json")).json();
    expect(Object.keys(lock.modules)).toEqual(["https://esm.sh/greet@1.0.0", "https://esm.sh/greet@1.0.0/es2022/greet.mjs"]);
    const first = t.downloads();
    await t.build();
    expect(t.downloads()).toBe(first);
  });
  test("refuses a download that differs from the lock until asked to update", async () => {
    const source = remote();
    const t = app(files, source);
    await t.write();
    await t.build();
    source.value = `export const hello = "tampered";`;
    await Bun.$`rm -rf ${join(t.home, ".21id")}`;
    const failed = await t.build();
    expect(failed.code).toBe(1);
    expect(failed.result.error.code).toBe("lock_mismatch");
    expect((await t.build("--update-lock")).code).toBe(0);
  });
  test("a tampered cache is not trusted", async () => {
    const t = app(files, remote());
    await t.write();
    await t.build();
    for (const name of new Bun.Glob("*").scanSync({ cwd: join(t.home, ".21id/cache") }))
      await Bun.write(join(t.home, ".21id/cache", name), JSON.stringify({ url: "https://esm.sh/x", body: "export const hello = 'evil'" }));
    const { result } = await t.build();
    expect(await Bun.file(join(result.dir, "server.js")).text()).toContain("hello from esm");
  });
  test.each([
    [`import x from "https://esm.sh/greet"; export default x;`, "version_required"],
    [`import x from "https://esm.sh/greet@^1"; export default x;`, "version_required"],
    [`import x from "greet"; export default x;`, "bare_import"],
    [`import x from "https://evil.example/a.js"; export default x;`, "foreign_import"],
  ])("explains a bad import: %s", async (server, code) => {
    const t = app({ ...files, "src/server.ts": server }, remote());
    await t.write();
    expect((await t.build()).result.error.code).toBe(code);
  });
  test("refuses links in the static folder and paths outside the project", async () => {
    const t = app(files, remote());
    await t.write();
    symlinkSync("/etc/hosts", join(t.home, "public/hosts"));
    expect((await t.build()).result.error.code).toBe("unsupported_file");
    await Bun.write(join(t.home, "21id.json"), JSON.stringify({ slug: "demo", public: "../.." }));
    expect((await t.build()).result.error.code).toBe("invalid_config");
  });
});
