/**
 * Standalone builds of the CLI. Nothing is published.
 *
 *   bun scripts/build.ts [--target darwin-arm64]... [--out dist]   build archives (default: all four)
 *   bun scripts/build.ts --release [--out dist]                    checksums, installer and formula for them
 */
import { chmod, copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import pkg from "../package.json" with { type: "json" };
import { sdkFiles, starterFiles } from "../src/assets.ts";

const ROOT = join(import.meta.dir, "..");

/** x64 uses the baseline build, which also runs on processors without AVX2. */
export const TARGETS = {
  "darwin-arm64": "bun-darwin-arm64",
  "darwin-x64": "bun-darwin-x64-baseline",
  "linux-arm64": "bun-linux-arm64",
  "linux-x64": "bun-linux-x64-baseline",
} as const;
export type Target = keyof typeof TARGETS;
export const archiveName = (target: Target) => `21id-${target}.tar.gz`;

/** `src/assets.ts` as a standalone binary sees it. */
export const assetsModule = async () =>
  `export const COMPILED = true;
export const sdkFiles = async () => (${JSON.stringify(await sdkFiles())});
export const starterFiles = async () => (${JSON.stringify(await starterFiles())});
`;

/** The widget guard is read from a file next to the host's source, which a binary does not have. */
export async function inlineGuard(source: string): Promise<string> {
  const read = `readFileSync(join(import.meta.dir, "widget-guard.js"), "utf8")`;
  if (!source.includes(read)) throw new Error("packages/host/src/widgets.ts changed: update scripts/build.ts");
  const guard = await Bun.file(join(ROOT, "../host/src/widget-guard.js")).text();
  return source.replace(read, () => JSON.stringify(guard));
}

const embed: Bun.BunPlugin = {
  name: "embed",
  setup(build) {
    build.onLoad({ filter: /packages\/cli\/src\/assets\.ts$/ }, async () => ({ contents: await assetsModule(), loader: "ts" }));
    build.onLoad({ filter: /packages\/host\/src\/widgets\.ts$/ }, async ({ path }) => ({
      contents: await inlineGuard(await Bun.file(path).text()),
      loader: "ts",
    }));
  },
};

export async function compile(target: Target, out: string): Promise<string> {
  const work = await mkdtemp(join(tmpdir(), "21id-build-"));
  try {
    const binary = join(work, "21id");
    const result = await Bun.build({
      entrypoints: [join(ROOT, "src/bin.ts")],
      // The CLI holds the token: a project's .env and bunfig.toml must never be loaded into it.
      compile: { target: TARGETS[target], outfile: binary, autoloadDotenv: false, autoloadBunfig: false },
      minify: true,
      plugins: [embed],
    });
    if (!result.success) throw new Error(result.logs.map(String).join("\n"));
    await chmod(binary, 0o755);
    await mkdir(out, { recursive: true });
    const archive = join(out, archiveName(target));
    const tar = Bun.spawn(["tar", "-czf", archive, "-C", work, "21id"], { stdout: "inherit", stderr: "inherit" });
    if ((await tar.exited) !== 0) throw new Error(`tar failed for ${target}`);
    return archive;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** Writes checksums.txt, install.sh and the Homebrew formula next to the four archives. */
export async function release(out: string): Promise<void> {
  let formula = await Bun.file(join(ROOT, "homebrew/id21.rb.template")).text();
  let sums = "";
  for (const target of Object.keys(TARGETS) as Target[]) {
    const file = Bun.file(join(out, archiveName(target)));
    if (!(await file.exists())) throw new Error(`Missing ${archiveName(target)} in ${out}`);
    const sum = new Bun.CryptoHasher("sha256").update(await file.bytes()).digest("hex");
    sums += `${sum}  ${archiveName(target)}\n`;
    formula = formula.replaceAll(`@SHA_${target.toUpperCase().replace("-", "_")}@`, sum);
  }
  await Bun.write(join(out, "checksums.txt"), sums);
  await Bun.write(join(out, "id21.rb"), formula.replaceAll("@VERSION@", pkg.version));
  await copyFile(join(ROOT, "install.sh"), join(out, "install.sh"));
}

export async function main(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: { target: { type: "string", multiple: true }, out: { type: "string" }, release: { type: "boolean" } },
  });
  const out = resolve(values.out ?? join(ROOT, "dist"));
  if (values.release) await release(out);
  else
    for (const target of values.target ?? Object.keys(TARGETS)) {
      if (!Object.hasOwn(TARGETS, target)) throw new Error(`Unknown target ${target}; use ${Object.keys(TARGETS).join(", ")}`);
      console.log(await compile(target as Target, out));
    }
}

if (import.meta.main) await main(process.argv.slice(2));
