/**
 * Lays out the npm packages from the release archives. Nothing is published.
 *
 *   bun scripts/npm.ts [--dist dist] [--target darwin-arm64]...
 */
import { chmod, copyFile, mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import pkg from "../package.json" with { type: "json" };
import { archiveName, TARGETS, type Target } from "./build.ts";

const ROOT = join(import.meta.dir, "..");
const shared = {
  version: pkg.version,
  license: pkg.license,
  repository: { type: "git", url: "git+https://github.com/21id/serverless.git" },
};
const manifest = (dir: string, value: object) => Bun.write(join(dir, "package.json"), JSON.stringify(value, null, 2) + "\n");

/** Writes `<dist>/npm/<name>` for every target and the launcher; returns them, platforms first. */
export async function assemble(dist: string, targets = Object.keys(TARGETS) as Target[]): Promise<string[]> {
  const out = join(dist, "npm");
  await rm(out, { recursive: true, force: true });
  const made: string[] = [];
  for (const target of targets) {
    const [os, cpu] = target.split("-") as [string, string];
    const dir = join(out, `cli-${target}`);
    await mkdir(join(dir, "bin"), { recursive: true });
    const tar = Bun.spawn(["tar", "-xzf", join(dist, archiveName(target)), "-C", join(dir, "bin"), "21id"], { stderr: "inherit" });
    if ((await tar.exited) !== 0) throw new Error(`Missing or broken ${archiveName(target)} in ${dist}`);
    await chmod(join(dir, "bin/21id"), 0o755);
    await manifest(dir, {
      name: `@21id/cli-${target}`,
      ...shared,
      description: `The 21id binary for ${target}`,
      os: [os],
      cpu: [cpu],
      // The musl builds of Linux cannot run these.
      ...(os === "linux" ? { libc: ["glibc"] } : {}),
      files: ["bin"],
    });
    made.push(dir);
  }
  // npm refuses the bare name `21id` as too similar to `uid` and `uuid`.
  const main = join(out, "cli");
  await mkdir(join(main, "bin"), { recursive: true });
  await copyFile(join(ROOT, "npm/launcher.js"), join(main, "bin/21id.js"));
  await chmod(join(main, "bin/21id.js"), 0o755);
  await manifest(main, {
    name: "@21id/cli",
    ...shared,
    description: pkg.description,
    bin: { "21id": "bin/21id.js" },
    files: ["bin"],
    engines: { node: ">=18" },
    optionalDependencies: Object.fromEntries(Object.keys(TARGETS).map((target) => [`@21id/cli-${target}`, pkg.version])),
  });
  return [...made, main];
}

if (import.meta.main) {
  const { values } = parseArgs({ args: process.argv.slice(2), options: { dist: { type: "string" }, target: { type: "string", multiple: true } } });
  for (const dir of await assemble(resolve(values.dist ?? join(ROOT, "dist")), values.target as Target[] | undefined)) console.log(dir);
}
