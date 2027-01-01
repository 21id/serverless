import { describe, expect, test } from "bun:test";
import { chmod } from "node:fs/promises";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { archiveName, TARGETS } from "../scripts/build.ts";
import { assemble } from "../scripts/npm.ts";
import { tempDir } from "./helpers.ts";

const { binary, finish, start, SUPPORTED } = require("../npm/launcher.js");

describe("npm launcher", () => {
  test.each(Object.keys(TARGETS))("picks the package of %s", (target) => {
    const [platform, arch] = target.split("-");
    expect(binary(platform, arch, (name: string) => name)).toBe(`@21id/cli-${target}/bin/21id`);
  });

  test("says what it runs on instead of guessing", () => {
    expect(SUPPORTED).toEqual(Object.keys(TARGETS));
    expect(binary("win32", "x64").message).toContain("WSL");
    expect(binary("linux", "ia32").message).toContain("no build for linux-ia32");
    const missing = binary("linux", "x64", () => {
      throw new Error("not found");
    });
    expect(missing.message).toContain("--omit=optional");
  });

  test("ends as the binary did, and says why when there is none to run", () => {
    const said: string[] = [];
    const report = (line: string) => said.push(line);
    const never = () => {
      throw new Error("nothing may be started");
    };
    expect(start(binary("freebsd", "x64"), [], report, never)).toBe(1);
    const missing = binary("darwin", "arm64", () => {
      throw new Error("not found");
    });
    expect(start(missing, [], report, never)).toBe(1);
    expect(said[0]).toContain("no build for freebsd-x64");
    expect(said[1]).toContain("@21id/cli-darwin-arm64 is missing");
    const seen: unknown[] = [];
    expect(start("/bin/21id", ["ls"], report, (...call: unknown[]) => (seen.push(call), { status: 3 }))).toBe(3);
    expect(seen).toEqual([["/bin/21id", ["ls"], { stdio: "inherit" }]]);
    expect(start("/bin/21id", [], report, () => ({ status: null, signal: "SIGINT" }))).toBe("SIGINT");
    expect(start("/bin/21id", [], report, () => ({ error: new Error("EACCES") }))).toBe(1);
    expect(said.at(-1)).toBe("21id could not start: EACCES");
    const ended: unknown[][] = [];
    const host = { pid: 7, kill: (...a: unknown[]) => ended.push(["kill", ...a]), exit: (code: number) => ended.push(["exit", code]) };
    finish(3, host);
    finish("SIGTERM", host);
    expect(ended).toEqual([["exit", 3], ["kill", 7, "SIGTERM"]]);
  });

  test("the packages carry one version, and the launcher runs the binary", async () => {
    const dist = tempDir();
    const target = `${process.platform}-${process.arch}` as keyof typeof TARGETS;
    const work = tempDir();
    await Bun.write(join(work, "21id"), '#!/bin/sh\necho "ran $1"\nexit 3\n');
    await chmod(join(work, "21id"), 0o755);
    await Bun.spawn(["tar", "-czf", join(dist, archiveName(target)), "-C", work, "21id"]).exited;
    const [platform, main] = (await assemble(dist, [target])) as [string, string];
    const manifest = await Bun.file(join(main, "package.json")).json();
    expect(Object.values(manifest.optionalDependencies)).toEqual(Object.keys(TARGETS).map(() => pkg.version));
    expect((await Bun.file(join(platform, "package.json")).json()).version).toBe(pkg.version);
    await Bun.write(join(main, `node_modules/@21id/cli-${target}/bin/21id`), Bun.file(join(platform, "bin/21id")), { mode: 0o755 });
    await chmod(join(main, `node_modules/@21id/cli-${target}/bin/21id`), 0o755);
    const child = Bun.spawn(["node", join(main, "bin/21id.js"), "x"], { stdout: "pipe" });
    expect([await new Response(child.stdout).text(), await child.exited]).toEqual(["ran x\n", 3]);
  });
});
