/**
 * Files the CLI carries with it: the SDK and the starter app.
 * From source they are read from the repository. `scripts/build.ts` replaces this whole
 * module with their contents, so a standalone binary needs no repository and no Bun.
 */
import { join } from "node:path";

/** True inside a standalone binary. */
export const COMPILED = false as boolean;

/** Written by us for every project, or left over from running the example in place. */
const GENERATED = /^(21id\.json|package\.json|\.gitignore)$|^(node_modules|\.21id)\/|^21id\.lock\.json$/;

async function read(root: string, paths: Iterable<string>): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const path of [...paths].sort()) files[path] = await Bun.file(join(root, path)).text();
  return files;
}

/** The `@21id/app` package, by path inside it. */
export async function sdkFiles(): Promise<Record<string, string>> {
  // By path, not by name: resolving a name that is not installed asks the npm registry.
  const root = join(import.meta.dir, "../../sdk");
  return read(root, ["package.json", ...new Bun.Glob("src/**/*.ts").scanSync(root)]);
}

/** The example app that `21id init --template starter` copies. */
export async function starterFiles(): Promise<Record<string, string>> {
  const root = join(import.meta.dir, "../../../examples/starter");
  return read(root, [...new Bun.Glob("**/*").scanSync(root)].filter((path) => !GENERATED.test(path)));
}
