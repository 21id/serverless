import { describe, expect, test } from "bun:test";
import { symlinkSync } from "node:fs";
import { rm } from "node:fs/promises";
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
  const widget = { key: "pulse", title: { en: "Pulse" }, description: { en: "Now" }, entry: "widgets/pulse.html", sizes: ["small"], demo: { n: 1 } };
  const widgetFiles = {
    "21id.json": JSON.stringify({ slug: "demo", public: "public", widgets: [widget] }),
    "public/index.html": files["public/index.html"],
    "public/main.ts": files["public/main.ts"],
    "public/widgets/pulse.html": `<!doctype html><link rel="stylesheet" href="./pulse.css"><script type="module" src="./pulse.ts"></script>`,
    "public/widgets/pulse.css": "body{margin:0}",
    "public/widgets/pulse.ts": `import { connectWidget } from "@21id/app/widget"; void connectWidget();`,
  };
  test("puts each widget with everything it loads into its own folder", async () => {
    const t = app(widgetFiles, remote());
    await t.write();
    const { code, result } = await t.build();
    expect(code).toBe(0);
    const own = result.files.filter((f: string) => f.startsWith("widgets/"));
    expect(own).toContain("widgets/pulse/pulse.html");
    expect(own.length).toBe(3);
    expect(result.files.some((f: string) => /^public\/widgets\/.*\.(html|js)$/.test(f))).toBe(false);
    const page = await Bun.file(join(result.dir, "widgets/pulse/pulse.html")).text();
    // Relative addresses only: the frame may load nothing outside this folder.
    expect([...page.matchAll(/(?:src|href)="([^"]+)"/g)].every(([, url]) => url!.startsWith("./"))).toBe(true);
    const manifest = await Bun.file(join(result.dir, "manifest.json")).json();
    expect(manifest.widgets[0]).toMatchObject({ key: "pulse", entry: "pulse.html", refresh_seconds: 0 });
  });
  test("explains a widget that cannot be deployed", async () => {
    for (const [change, code] of [[{ entry: "widgets/none.html" }, "no_widget"], [{ demo: undefined }, "invalid_config"], [{ data: "/other" }, "invalid_config"]] as const) {
      const t = app({ ...widgetFiles, "21id.json": JSON.stringify({ slug: "demo", public: "public", widgets: [{ ...widget, ...change }] }) }, remote());
      await t.write();
      expect((await t.build()).result.error.code).toBe(code);
    }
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

describe("what a build refuses", () => {
  const server = (code: string) => ({ ...files, "src/server.ts": code });

  test("a remote module cannot import from another origin", async () => {
    const t = app(files, { value: `export * from "https://evil.test/x.js"; export const hello = 1;` });
    await t.write();
    const { code, result } = await t.build();
    expect([code !== 0, result.error.code]).toEqual([true, "foreign_import"]);
    expect(t.downloads()).toBe(2);
  });

  test("a damaged lock file, a redirect off the registry and an unreachable registry", async () => {
    const t = app(files, remote());
    await t.write();
    await Bun.write(join(t.home, "21id.lock.json"), "{}");
    expect((await t.build()).result.error.code).toBe("lock_invalid");
    await rm(join(t.home, "21id.lock.json"));
    t.context.fetch = async () => Object.defineProperty(new Response("x"), "url", { value: "https://evil.test/x" });
    expect((await t.build()).result.error.code).toBe("esm_redirect");
    t.context.fetch = async () => Promise.reject(new Error("offline"));
    expect((await t.build()).result.error.code).toBe("esm_unreachable");
  });

  test("a failing build command stops the build and shows its output", async () => {
    const t = app({ ...files, "21id.json": JSON.stringify({ slug: "demo", public: "public", build: "echo made; echo broke >&2; exit 3" }) }, remote());
    await t.write();
    // Written last: `write` adds its own 21id.json first.
    await Bun.write(join(t.home, "21id.json"), JSON.stringify({ slug: "demo", public: "public", build: "echo made; echo broke >&2; exit 3" }));
    const { result } = await t.build();
    expect(result.error.code).toBe("build_command_failed");
    expect(t.err.join("\n")).toContain("made");
    expect(t.err.join("\n")).toContain("broke");
  });

  test("a server that does not compile reports the compiler's message", async () => {
    const t = app(server("export default {"), remote());
    await t.write();
    const { result } = await t.build();
    expect(result.error.code).toBe("build_failed");
    expect(result.error.message.length).toBeGreaterThan(0);
  });
});

test("static files over the limit are refused with their size", async () => {
  const t = app({ ...files, "public/big.bin": "x".repeat(21 * 1024 * 1024) }, remote());
  await t.write();
  const { result } = await t.build();
  expect(result.error).toMatchObject({ code: "too_large" });
  expect(result.error.message).toContain("21.0 MB");
});
