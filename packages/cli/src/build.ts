import { cp, mkdir, readdir, rm, stat } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { CliError, endpoints, type Context } from "./context.ts";
import { EsmLock } from "./esm.ts";
import { inside, type Project } from "./project.ts";
import type { ArchiveFile } from "@21id/host/tar";

export const LIMITS = {
  archive: 25 * 1024 * 1024,
  static: 20 * 1024 * 1024,
  files: 500,
  server: 2 * 1024 * 1024,
  source: 5 * 1024 * 1024,
  sourceFiles: 500,
};

export interface BuildResult {
  dir: string;
  files: ArchiveFile[];
  staticBytes: number;
  serverBytes: number;
}

const HERE = import.meta.dir;

/** Resolution rules: relative files, pinned esm.sh URLs and the SDK. */
function plugin(project: Project, lock: EsmLock, fail: (error: unknown) => never): Bun.BunPlugin {
  const origin = lock.origin;
  return {
    name: "21id",
    setup(build) {
      build.onResolve({ filter: /.*/ }, ({ path, importer }) => {
        // Bun reports the importer's namespace unreliably, so remote modules are told apart by URL.
        if (importer.startsWith(`${origin}/`)) return resolveRemote(path, importer);
        if (path.startsWith(`${origin}/`)) {
          try {
            lock.requireVersion(path);
          } catch (error) {
            fail(error);
          }
          return { path, namespace: "esm" };
        }
        if (/^https?:\/\//.test(path)) {
          if (/\.html$|\.css$/.test(importer)) return { path, external: true };
          fail(new CliError("foreign_import", `"${path}": only ${origin} imports are supported`));
        }
        if (path === "@21id/app" || path.startsWith("@21id/app/")) {
          try {
            return { path: Bun.resolveSync(path, project.dir) };
          } catch {
            return { path: Bun.resolveSync(path, HERE) };
          }
        }
        if (/^(node|bun):/.test(path)) return { path, external: true };
        if (/^[./]/.test(path) || path === importer) return undefined;
        fail(
          new CliError(
            "bare_import",
            `"${path}" imported by ${relative(project.dir, importer)} is not available`,
            `Import npm packages as ${origin}/${path}@<version>`,
          ),
        );
      });
      build.onLoad({ filter: /.*/, namespace: "esm" }, async ({ path }) => {
        try {
          return { contents: (await lock.load(path)).body, loader: "js" };
        } catch (error) {
          fail(error);
        }
      });

      async function resolveRemote(path: string, importer: string) {
        if (path.startsWith("node:")) return { path, external: true };
        const base = (await lock.load(importer)).url;
        const url = new URL(path, base);
        if ((!/^([./]|https?:)/.test(path) && !path.startsWith(origin)) || url.origin !== new URL(origin).origin)
          fail(new CliError("foreign_import", `${importer} imports "${path}" from outside ${origin}`));
        return { path: url.href, namespace: "esm" };
      }
    },
  };
}

async function bundle(
  project: Project,
  lock: EsmLock,
  config: Pick<Bun.BuildConfig, "entrypoints" | "outdir" | "root" | "publicPath" | "naming">,
  target: "bun" | "browser",
): Promise<Bun.BuildOutput> {
  let failure: unknown;
  const fail = (error: unknown): never => {
    failure ??= error;
    throw error;
  };
  try {
    const result = await Bun.build({
      ...config,
      target,
      format: "esm",
      minify: target === "browser",
      plugins: [plugin(project, lock, fail)],
      throw: false,
    });
    if (failure) throw failure;
    if (!result.success) throw new CliError("build_failed", result.logs.map(String).join("\n"));
    return result;
  } catch (error) {
    if (failure) throw failure;
    if (error instanceof CliError) throw error;
    const messages = error instanceof AggregateError ? error.errors.map(String).join("\n") : String(error);
    throw new CliError("build_failed", messages);
  }
}

/** All files below a folder, dot files excluded. */
async function walk(root: string, prefix = ""): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...(await walk(root, path)));
    else if (entry.isFile()) found.push(path);
    else throw new CliError("unsupported_file", `${path}: links and special files cannot be deployed`);
  }
  return found.sort();
}

const mib = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

async function runCommand(context: Context, command: string, cwd: string): Promise<void> {
  const shell = process.platform === "win32" ? ["cmd", "/c", command] : ["sh", "-c", command];
  const child = Bun.spawn(shell, { cwd, env: context.env, stdout: "pipe", stderr: "pipe" });
  const [out, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (out) context.err(out.trimEnd());
  if (error) context.err(error.trimEnd());
  if (code !== 0) throw new CliError("build_command_failed", `\`${command}\` exited with ${code}`);
}

/** Produces `.21id/out`: manifest.json, public/** and server.js, exactly what gets uploaded. */
export async function build(context: Context, project: Project, options: { updateLock?: boolean } = {}): Promise<BuildResult> {
  const { config, dir } = project;
  const out = join(dir, ".21id", "out");
  await rm(out, { recursive: true, force: true });
  await mkdir(join(out, "public"), { recursive: true });
  const lock = await EsmLock.open(dir, { origin: endpoints(context.env).esm, fetch: context.fetch, update: options.updateLock });

  if (config.build) await runCommand(context, config.build, dir);
  const source = inside(dir, config.public);
  if (!(await stat(source).catch(() => null))?.isDirectory())
    throw new CliError("no_public", `The static folder "${config.public}" does not exist`);

  const assets = await walk(source);
  const pages = config.build ? [] : assets.filter((path) => path.endsWith(".html"));
  if (pages.length)
    await bundle(
      project,
      lock,
      { entrypoints: pages.map((p) => join(source, p)), root: source, outdir: join(out, "public"), publicPath: "/" },
      "browser",
    );
  for (const path of assets) {
    // Without a build command the sources are compiled above, not published.
    if (!config.build && /\.(tsx?|jsx|html)$/.test(path)) continue;
    const to = join(out, "public", path);
    await mkdir(dirname(to), { recursive: true });
    await cp(join(source, path), to, { force: false });
  }

  if (config.server) {
    const entry = inside(dir, config.server);
    if (!(await Bun.file(entry).exists())) throw new CliError("no_server", `The server file "${config.server}" does not exist`);
    const result = await bundle(project, lock, { entrypoints: [entry] }, "bun");
    if (result.outputs.length !== 1) throw new CliError("build_failed", "The server must bundle into one file (no asset imports)");
    await Bun.write(join(out, "server.js"), result.outputs[0]!);
  }
  await lock.save();

  const manifest = { appId: config.appId, schedules: config.schedules };
  await Bun.write(join(out, "manifest.json"), JSON.stringify(manifest));

  const files: ArchiveFile[] = [];
  let staticBytes = 0;
  let serverBytes = 0;
  const published = await walk(join(out, "public"));
  for (const path of ["manifest.json", ...published.map((p) => `public/${p}`), ...(config.server ? ["server.js"] : [])]) {
    const data = await Bun.file(join(out, path)).bytes();
    if (path.startsWith("public/")) staticBytes += data.length;
    if (path === "server.js") serverBytes = data.length;
    files.push({ path, data });
  }
  if (published.length > LIMITS.files) throw new CliError("too_large", `${published.length} static files; the limit is ${LIMITS.files}`);
  if (staticBytes > LIMITS.static) throw new CliError("too_large", `Static files are ${mib(staticBytes)}; the limit is ${mib(LIMITS.static)}`);
  if (serverBytes > LIMITS.server) throw new CliError("too_large", `The server bundle is ${mib(serverBytes)}; the limit is ${mib(LIMITS.server)}`);
  return { dir: out, files, staticBytes, serverBytes };
}

/** Not part of a project: hidden files (secrets live in .env), installs, builds, raw material and keys. */
const NOT_SOURCE = /(^|\/)(\.|(node_modules|dist|temp-[^/]*)(\/|$))|\.(pem|key|p12|pfx|sqlite3?|db)$|(^|\/)(credentials|secrets|service[-_]account)[^/]*\.json$/i;

/**
 * The project as `source/**` archive entries, so it can be read and edited later.
 * Plain .gitignore patterns are honoured; a build's output folder is left out.
 */
export async function sourceFiles(project: Project): Promise<ArchiveFile[]> {
  const { dir, config } = project;
  const ignore = await Bun.file(join(dir, ".gitignore")).text().catch(() => "");
  const ignored = ignore
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !/^[#!]/.test(line))
    .map((line) => new Bun.Glob(line.replace(/^\//, "").replace(/\/$/, "")));
  if (config.build) ignored.push(new Bun.Glob(relative(dir, inside(dir, config.public))));
  const files: ArchiveFile[] = [];
  let bytes = 0;
  async function visit(prefix: string) {
    for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (NOT_SOURCE.test(path) || ignored.some((glob) => glob.match(path) || glob.match(entry.name))) continue;
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile()) {
        const data = await Bun.file(join(dir, path)).bytes();
        bytes += data.length;
        files.push({ path: `source/${path}`, data });
        if (bytes > LIMITS.source || files.length > LIMITS.sourceFiles)
          throw new CliError("too_large", `The source is over ${mib(LIMITS.source)} or ${LIMITS.sourceFiles} files`, "List large local files in .gitignore");
      }
    }
  }
  await visit("");
  return files.sort((a, b) => (a.path < b.path ? -1 : 1));
}
