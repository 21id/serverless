import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { archiveName, assetsModule, inlineGuard, main, release, TARGETS, type Target } from "../scripts/build.ts";
import { sdkFiles, starterFiles } from "../src/assets.ts";
import { tempDir } from "./helpers.ts";

const host = join(import.meta.dir, "../../host/src");

describe("standalone build", () => {
  test("the embedded module carries the same SDK and starter as the repository", async () => {
    const path = join(tempDir(), "assets.ts");
    await Bun.write(path, await assetsModule());
    const embedded = await import(path);
    expect(embedded.COMPILED).toBe(true);
    expect(await embedded.sdkFiles()).toEqual(await sdkFiles());
    expect(await embedded.starterFiles()).toEqual(await starterFiles());
    expect(Object.keys(await sdkFiles())).toContain("src/server.ts");
    expect(Object.keys(await starterFiles())).toContain("src/server.ts");
    expect(Object.keys(await starterFiles())).not.toContain("21id.json");
  });

  test("the widget guard is inlined, and a changed host source stops the build", async () => {
    const source = await inlineGuard(await Bun.file(join(host, "widgets.ts")).text());
    expect(source).not.toContain('"widget-guard.js"');
    expect(source).toContain("__ELEMENTS__");
    await expect(inlineGuard("export {}")).rejects.toThrow("changed");
  });

  test("a release has checksums, the installer and a formula with every hash", async () => {
    const out = tempDir();
    await expect(release(out)).rejects.toThrow("Missing");
    const targets = Object.keys(TARGETS) as Target[];
    for (const target of targets) await Bun.write(join(out, archiveName(target)), target);
    await release(out);
    const sums = await Bun.file(join(out, "checksums.txt")).text();
    const formula = await Bun.file(join(out, "id21.rb")).text();
    for (const target of targets) {
      const sum = new Bun.CryptoHasher("sha256").update(target).digest("hex");
      expect(sums).toContain(`${sum}  ${archiveName(target)}\n`);
      // Each hash sits right below its own archive.
      expect(formula).toContain(`cli-v${pkg.version}/${archiveName(target)}"\n      sha256 "${sum}"`);
    }
    expect(formula).not.toContain("@");
    expect(await Bun.file(join(out, "install.sh")).text()).toStartWith("#!/bin/sh");
  });
});

describe("build command", () => {
  test("refuses an unknown target before building anything", async () => {
    await expect(main(["--target", "windows-x64"])).rejects.toThrow("Unknown target windows-x64");
  });

  test("builds a standalone binary for this machine that runs without the repository", async () => {
    const out = tempDir();
    const target = `${process.platform}-${process.arch}` as Target;
    const log = console.log;
    console.log = () => {};
    try {
      await main(["--target", target, "--out", out]);
    } finally {
      console.log = log;
    }
    expect(await Bun.spawn(["tar", "-xzf", join(out, archiveName(target)), "-C", out]).exited).toBe(0);
    const run = Bun.spawnSync([join(out, "21id"), "--version"], { cwd: out, env: { PATH: process.env.PATH, HOME: out } });
    expect(run.stdout.toString()).toContain(pkg.version);
  }, 60_000);

  test("the release flag writes the release files into the given folder", async () => {
    const out = tempDir();
    for (const target of Object.keys(TARGETS) as Target[]) await Bun.write(join(out, archiveName(target)), target);
    await main(["--release", "--out", out]);
    expect(await Bun.file(join(out, "checksums.txt")).text()).toContain("21id-linux-x64.tar.gz");
  });
});
