import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { tarGz } from "@21id/host/tar";
import pkg from "../package.json" with { type: "json" };
import { call, login, logout, origins, parseOrigin } from "./auth.ts";
import { build, LIMITS, sourceFiles, type BuildResult } from "./build.ts";
import { CliError, DEFAULT_ORIGINS, defaultContext, endpoints, type Context } from "./context.ts";
import { startDev } from "./dev.ts";
import { filesCommand } from "./files.ts";
import { init } from "./init.ts";
import { loadProject, requireAppId, saveConfig } from "./project.ts";
import { tui } from "./tui.ts";
import { paint, plain, spinner } from "./ui.ts";

const HELP = `21id: build, run and deploy 21ID mini-apps

Usage: 21id <command> [options]

Account
  login                 Sign in with 21ID (device code). For another 21ID
                        installation: --issuer, --api, --deploy <address>
  logout                Sign out and revoke the token
  whoami                Show the signed-in student
  apps                  List your 21ID apps

Project
  init [folder]         Create a new app (--slug, --app, --template starter)
  link [app]            Connect this folder to a hosted 21ID app
  dev                   Run locally with a fake student (--port, default 4321)
  build                 Build into .21id/out (--update-lock)
  deploy                Build and publish, with the source (--update-lock)
  versions              List the kept versions: date, compatibility date, who deployed
  rollback [version]    Go back to an earlier version
  device deploy         Submit the "device" block of 21id.json for review (--note)
  device versions       Releases for 21ID screens and where they run
  device rollback <n>   Move screens back to an approved release
  logs                  Server logs (--follow)
  api-logs              21ID and School 21 calls made by the app
  files                 ls [prefix] | put <file> [path] | get <path> [file] | rm <path> | usage
  secrets               list | set <NAME> [value] | rm <NAME>
  domains               list | add <domain> | verify <domain> | rm <domain>
  open                  Open the app in the browser

Options
  --json                Machine-readable output
  --app <id>            Use this app instead of the one in 21id.json
  --dir <folder>        Project folder (default: current)
  --no-open             Do not open a browser
  --help                Show this help
  --version             Show the version

Run \`21id\` with no arguments in a terminal for an interactive screen.`;

const OPTIONS = {
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean" },
  app: { type: "string" },
  dir: { type: "string" },
  slug: { type: "string" },
  template: { type: "string" },
  issuer: { type: "string" },
  api: { type: "string" },
  deploy: { type: "string" },
  port: { type: "string" },
  note: { type: "string" },
  type: { type: "string" },
  follow: { type: "boolean", short: "f" },
  "no-open": { type: "boolean" },
  "update-lock": { type: "boolean" },
} as const;

type Flags = Partial<{ issuer: string; api: string; deploy: string; app: string; dir: string; slug: string; template: string; port: string; note: string; type: string; follow: boolean; "no-open": boolean; "update-lock": boolean }>;

/** A finished command: `data` for --json, `text` for people. */
interface Result {
  data: unknown;
  text: string;
  /** Something was changed: a person sees a check mark. */
  done?: boolean;
}

class Usage extends CliError {
  constructor(message: string) {
    super("usage", message, "Run `21id --help`");
  }
}

function table(rows: (string | number | undefined)[][], empty: string): string {
  if (!rows.length) return empty;
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => String(r[i] ?? "").length)));
  return rows.map((r) => r.map((cell, i) => String(cell ?? "").padEnd(widths[i]!)).join("  ").trimEnd()).join("\n");
}

/** Printable form of untrusted log text: no terminal control sequences. */
const printable = (text: unknown) =>
  String(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, (c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, "0")}`);

interface App {
  id: string;
  name: string;
  status: string;
  mini?: { source: string; url?: string; slug?: string; status: string } | null;
}

interface Release {
  version: number;
  created_at: string;
  active: boolean;
  by: string;
  by_name?: string | null;
  compatibility_date?: string;
  compatibility_flags?: string[];
}

const json = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

async function command(context: Context, name: string, args: string[], flags: Flags): Promise<Result | undefined> {
  const { appsDomain } = endpoints(context.env);
  const { api, deploy, issuer } = await origins(context);
  const dir = resolve(context.cwd, flags.dir ?? ".");
  const project = () => loadProject(dir);
  const appId = async () => flags.app ?? requireAppId(await project());
  const deployUrl = async (path: string) => `${deploy}/v1/apps/${encodeURIComponent(await appId())}/${path}`;
  const listApps = () => call<App[]>(context, `${api}/api/v1/apps`);
  const buildSummary = (result: BuildResult) =>
    `${result.files.length} files, static ${(result.staticBytes / 1024).toFixed(0)} KB, server ${(result.serverBytes / 1024).toFixed(0)} KB`;

  switch (name) {
    case "login": {
      const chosen = { ...DEFAULT_ORIGINS };
      for (const key of ["issuer", "api", "deploy"] as const) if (flags[key]) chosen[key] = parseOrigin(flags[key]);
      await login(context, { open: !flags["no-open"], origins: chosen });
      return { data: { loggedIn: true }, text: "Logged in.", done: true };
    }
    case "logout": {
      const result = await logout(context);
      return { data: { loggedIn: false, ...result }, text: result.revoked ? "Logged out." : "Logged out on this computer.", done: true };
    }
    case "whoami": {
      context.progress("Asking 21ID");
      const user = await call(context, `${issuer}/userinfo`);
      return { data: user, text: [user.preferred_username ?? user.nickname, user.sub].filter(Boolean).join(" ") };
    }
    case "apps": {
      context.progress("Loading your apps");
      const apps = await listApps();
      return {
        data: apps,
        text: table(
          apps.map((a) => [a.id, a.name, a.status, a.mini ? `${a.mini.source}:${a.mini.slug ?? a.mini.url} (${a.mini.status})` : "-"]),
          "No apps yet. Register one at https://app.21id.uz.",
        ),
      };
    }
    case "init": {
      const target = resolve(dir, args[0] ?? ".");
      const files = await init(target, { slug: flags.slug, appId: flags.app, template: flags.template });
      return {
        data: { dir: target, files },
        text: `Created ${files.length} files in ${target}\nNext: cd ${args[0] ?? "."} && 21id dev`,
        done: true,
      };
    }
    case "link": {
      const current = await project();
      context.progress("Loading your apps");
      const hosted = (await listApps()).filter((a) => a.mini?.source === "hosted" && a.mini.slug);
      const wanted = args[0] ?? flags.app;
      const found = wanted ? hosted.filter((a) => a.id === wanted || a.mini!.slug === wanted) : hosted;
      if (found.length !== 1)
        throw new CliError(
          hosted.length ? "choose_app" : "no_hosted_app",
          hosted.length ? `Name one of: ${hosted.map((a) => a.mini!.slug).join(", ")}` : "None of your apps is set to 21ID hosting",
          `Choose hosting for your app at ${api}`,
        );
      const config = { ...current.config, appId: found[0]!.id, slug: found[0]!.mini!.slug! };
      await saveConfig(current.dir, config);
      return { data: { appId: config.appId, slug: config.slug }, text: `Linked to ${found[0]!.name} (${config.slug})`, done: true };
    }
    case "dev": {
      const port = Number(flags.port ?? 4321);
      if (!Number.isInteger(port) || port < 0 || port > 65534) throw new Usage("--port must be a port number");
      const server = await startDev(context, await project(), { port });
      context.out(
        context.json
          ? JSON.stringify({ portal: server.portalUrl, app: server.appUrl })
          : `Running at ${server.portalUrl} (fake 21ID, local data in .21id/dev). Ctrl+C to stop.`,
      );
      if (!flags["no-open"] && context.interactive) context.openBrowser(server.portalUrl);
      await server.closed;
      return undefined;
    }
    case "build": {
      const current = await project();
      context.progress("Building");
      const result = await build(context, current, { updateLock: flags["update-lock"] });
      const { dir: out, staticBytes, serverBytes } = result;
      return {
        data: { dir: out, files: result.files.map((f) => f.path), staticBytes, serverBytes },
        text: `Built ${out}: ${buildSummary(result)}`,
        done: true,
      };
    }
    case "deploy": {
      const current = await project();
      const id = requireAppId(current, flags.app);
      context.progress("Building");
      const result = await build(context, { ...current, config: { ...current.config, appId: id } }, { updateLock: flags["update-lock"] });
      const archive = tarGz([...result.files, ...(await sourceFiles(current))]);
      if (archive.length > LIMITS.archive) throw new CliError("too_large", "The archive is over 25 MB");
      context.progress("Publishing");
      const version = await call(context, `${deploy}/v1/apps/${encodeURIComponent(id)}/deployments`, {
        method: "POST",
        headers: { "content-type": "application/gzip" },
        body: archive,
      });
      const lines = [`Deployed version ${version.version} (${buildSummary(result)})`];
      if (version.url) lines.push(version.url);
      if (version.widgets_error) lines.push(`Widgets were not registered: ${version.widgets_error}. Deploy again.`);
      else if (version.widgets?.length) lines.push(`Widgets: ${version.widgets.join(", ")}. New or changed ones need a review: submit them in 21ID.`);
      return { data: version, text: lines.join("\n"), done: true };
    }
    case "versions": {
      context.progress("Loading versions");
      const { items } = await call<{ items: Release[] }>(context, await deployUrl("deployments"));
      return {
        data: items,
        text: table(
          items.map((v) => [v.active ? "*" : "", v.version, new Date(v.created_at).toISOString(), [v.compatibility_date ?? "-", ...(v.compatibility_flags ?? [])].join(" "), printable(v.by_name ?? v.by)]),
          "Nothing is deployed yet.",
        ),
      };
    }
    case "rollback": {
      context.progress("Rolling back");
      const done = await call(context, await deployUrl("rollback"), json({ version: args[0] && asVersion(args[0]) }));
      return { data: done, text: `Now serving version ${done.version}${done.compatibility_date ? ` (compatibility date ${done.compatibility_date})` : ""}`, done: true };
    }
    case "device": {
      const [action, version] = args;
      const url = async (path: string) => `${api}/api/v1/apps/${encodeURIComponent(await appId())}/device/${path}`;
      if (action === "deploy") {
        const { config } = await project();
        if (!config.device) throw new CliError("no_device", `21id.json has no "device" block`, "See the docs: Screens, Build a device app");
        context.progress("Submitting");
        const done = await call(context, await url("releases"), json({ ...config.device, note: flags.note ?? "" }));
        return { data: done, text: `Device release ${done.number} waits for review. Deploy the code with \`21id deploy\`.`, done: true };
      }
      if (action === "versions") {
        context.progress("Loading releases");
        const data = await call(context, await url("releases"));
        const rows = data.items.map((r: any) => [r.number, r.status, r.kinds.join(","), r.submitted_at, printable(r.reason || r.note || "")]);
        const where = data.assigned.map((a: any) => `${printable(a.name)}: release ${a.release}`);
        return { data, text: [table(rows, "No device releases yet."), ...where].join("\n") };
      }
      if (action === "rollback" && /^\d+$/.test(version ?? "")) {
        context.progress("Rolling back");
        const done = await call(context, await url("rollback"), json({ version: Number(version) }));
        return { data: done, text: `${done.moved} assignment(s) now use release ${done.number}`, done: true };
      }
      throw new Usage("Use: 21id device deploy | versions | rollback <release>");
    }
    case "logs": {
      const url = await deployUrl("logs");
      let after: number | undefined;
      for (;;) {
        const { items } = await call(context, after === undefined ? url : `${url}?after=${after}`);
        for (const entry of items) {
          after = entry.seq;
          context.out(context.json ? JSON.stringify(entry) : `${new Date(entry.at).toISOString()} ${entry.level} ${printable(entry.message)}`);
        }
        if (!flags.follow) return undefined;
        await context.sleep(2000);
      }
    }
    case "api-logs": {
      context.progress("Loading API calls");
      const { items } = await call(context, await deployUrl("api-logs"));
      return {
        data: items,
        text: table(
          items.map((i: any) => [new Date(i.at).toISOString(), i.api, i.method, i.status, `${i.ms} ms`]),
          "No API calls yet.",
        ),
      };
    }
    case "files":
      return filesCommand(context, args, `${api}/api/v1/apps/${encodeURIComponent(await appId())}/files`, flags.type);
    case "secrets":
      return secrets(context, args, deployUrl);
    case "domains":
      return domains(context, args, `${api}/api/v1/apps/${encodeURIComponent(await appId())}/domains`);
    case "open": {
      const { config } = await project();
      const url = `https://${config.slug}.${appsDomain}`;
      if (!flags["no-open"] && !context.json) context.openBrowser(url);
      return { data: { url }, text: url };
    }
    default:
      throw new Usage(`Unknown command "${name}"`);
  }
}

/** The deploy API numbers versions; keep any other spelling as given. */
const asVersion = (text: string) => (/^\d+$/.test(text) ? Number(text) : text);

async function secrets(context: Context, [action = "list", name, value]: string[], url: (path: string) => Promise<string>): Promise<Result> {
  if (action === "list") {
    context.progress("Loading secrets");
    const { items } = await call(context, await url("secrets"));
    return { data: items, text: table(items.map((i: any) => [i.name, i.updated_at]), "No secrets.") };
  }
  if ((action !== "set" && action !== "rm") || !name) throw new Usage("Use: 21id secrets list | set <NAME> [value] | rm <NAME>");
  if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(name) || /^(TWENTYONE_|BUN_|NODE_)|_PROXY$|^(PATH|HOME)$/.test(name))
    throw new CliError("invalid_secret_name", `"${name}" cannot be used`, "Use capitals, digits and _, without reserved prefixes");
  const target = `${await url("secrets")}/${name}`;
  if (action === "rm") {
    context.progress(`Removing ${name}`);
    await call(context, target, { method: "DELETE" });
    return { data: { removed: name }, text: `Removed ${name}`, done: true };
  }
  // Reading from stdin keeps the value out of shell history.
  if (value === undefined && context.interactive) context.err(`Type the value of ${name}, then press Ctrl+D:`);
  const secret = value ?? (await context.readStdin()).replace(/\r?\n$/, "");
  if (!secret || Buffer.byteLength(secret) > 4096) throw new CliError("invalid_secret", "The value must be 1 byte to 4 KB");
  context.progress(`Saving ${name}`);
  await call(context, target, { ...json({ value: secret }), method: "PUT" });
  return { data: { set: name }, text: `Saved ${name}; the app restarts with it`, done: true };
}

interface Domain {
  domain: string;
  status: string;
  txt_name: string;
  txt_value: string;
  cname_target: string;
  a_records: string[];
  error: string | null;
}

const records = (d: Domain) =>
  `TXT   ${d.txt_name} = ${d.txt_value}\nCNAME ${d.domain} -> ${d.cname_target}` +
  (d.a_records?.length ? `\n  or A ${d.a_records.join(", ")}` : "");

async function domains(context: Context, [action = "list", domain]: string[], url: string): Promise<Result> {
  if (action === "list") {
    context.progress("Loading domains");
    const { items } = await call<{ items: Domain[] }>(context, url);
    return { data: items, text: table(items.map((d) => [d.domain, d.status, d.error ?? ""]), "No custom domains.") };
  }
  if (!["add", "verify", "rm"].includes(action) || !domain)
    throw new Usage("Use: 21id domains list | add <domain> | verify <domain> | rm <domain>");
  const one = `${url}/${encodeURIComponent(domain)}`;
  if (action === "rm") {
    context.progress(`Removing ${domain}`);
    await call(context, one, { method: "DELETE" });
    return { data: { removed: domain }, text: `Removed ${domain}`, done: true };
  }
  context.progress(action === "add" ? `Adding ${domain}` : `Checking ${domain}`);
  const result = await call<Domain>(context, action === "add" ? url : `${one}/verify`, json(action === "add" ? { domain } : {}));
  const text =
    result.status === "verified"
      ? `${result.domain} is verified.`
      : result.error === "domain_taken"
        ? `${result.domain} is already verified for another app.`
        : `${result.domain}: ${result.error ?? result.status}\nSet these DNS records, then run \`21id domains verify ${result.domain}\`:\n${records(result)}`;
  return { data: result, text, done: result.status === "verified" };
}

/** Runs one command and returns the exit code: 0 done, 1 failed, 2 wrong usage. */
export async function run(argv: string[], overrides: Partial<Context> = {}): Promise<number> {
  const context: Context = { ...defaultContext(), ...overrides };
  context.json = argv.includes("--json");
  if (context.json) context.interactive = false;
  const terminal = plain(context.env, context.json) ? undefined : context.terminal;
  const status = terminal && spinner((text) => terminal.output.write(text));
  if (status) {
    const { out, err } = context;
    context.progress = status.start;
    context.out = (line) => (status.stop(), out(line));
    context.err = (line) => (status.stop(), err(line));
  }
  try {
    let parsed;
    try {
      parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
    } catch (error) {
      throw new Usage((error as Error).message);
    }
    const [name, ...args] = parsed.positionals;
    if (parsed.values.version) {
      context.out(context.json ? JSON.stringify({ version: pkg.version }) : pkg.version);
      return 0;
    }
    if (terminal && !argv.length) return await tui(context, terminal, (chosen) => run(chosen, overrides));
    if (!name || parsed.values.help) {
      context.out(HELP);
      return 0;
    }
    const result = await command(context, name, args, parsed.values);
    if (result)
      context.out(context.json ? JSON.stringify(result.data ?? null) : status && result.done ? `${paint.green("✓")} ${result.text}` : result.text);
    return 0;
  } catch (error) {
    const known =
      error instanceof CliError
        ? error
        : new CliError("unexpected", error instanceof Error ? error.message : String(error));
    if (context.json) context.out(JSON.stringify({ error: { code: known.code, message: known.message, hint: known.hint } }));
    else {
      const head = `Error: ${printable(known.message)}`;
      context.err(`${status ? paint.red(`✗ ${head}`) : head}${known.hint ? `\n${known.hint}` : ""}`);
    }
    return known.code === "usage" ? 2 : 1;
  } finally {
    status?.stop();
  }
}
