import { join, resolve, sep } from "node:path";
import { parseWidgets, type Widget } from "@21id/host/widgets";
import { parseCompatibility } from "@21id/host/compatibility";
import { CliError } from "./context.ts";

export const CONFIG_FILE = "21id.json";

export interface Schedule {
  cron: string;
  path: string;
}
export interface ProjectConfig {
  appId?: string;
  slug: string;
  /** Changes of the platform up to this date apply; without it the app keeps the behaviour of 2026-12-31. */
  compatibility_date?: string;
  compatibility_flags?: string[];
  public: string;
  server?: string;
  build?: string;
  schedules?: Schedule[];
  scopes?: string[];
  /** Parts of the app for the 21ID main screen; `entry` is a page inside `public`. */
  widgets?: Widget[];
  /** The app on 21ID screens, released with `21id device deploy`. */
  device?: { entry: string; kinds: string[]; public?: boolean; config?: Record<string, unknown> };
}
export interface Project {
  dir: string;
  config: ProjectConfig;
}

export const SLUG = /^[a-z0-9]([a-z0-9-]{1,38}[a-z0-9])$/;

const invalid = (message: string) => new CliError("invalid_config", `${CONFIG_FILE}: ${message}`);

/** A path of the config, which must stay inside the project. */
export function inside(dir: string, path: string): string {
  const full = resolve(dir, path);
  if (!full.startsWith(resolve(dir) + sep)) throw invalid(`"${path}" must be a path inside the project`);
  return full;
}

export async function loadProject(dir: string): Promise<Project> {
  const file = Bun.file(join(dir, CONFIG_FILE));
  if (!(await file.exists()))
    throw new CliError("no_project", `No ${CONFIG_FILE} in ${dir}`, "Run `21id init`, or change into your app's folder");
  const config = (await file.json().catch(() => {
    throw invalid("is not valid JSON");
  })) as ProjectConfig;
  if (typeof config.slug !== "string" || !SLUG.test(config.slug))
    throw invalid(`"slug" must be 3-40 lowercase letters, digits or hyphens`);
  if (typeof config.public !== "string") throw invalid(`"public" (the static folder) is required`);
  inside(dir, config.public);
  if (config.server) inside(dir, config.server);
  if ((config.schedules?.length ?? 0) > 5) throw invalid("at most 5 schedules");
  for (const schedule of config.schedules ?? [])
    if (!schedule.cron || !schedule.path?.startsWith("/api/")) throw invalid(`every schedule needs "cron" and a "path" under /api/`);
  if (config.schedules?.length && !config.server) throw invalid("schedules need a server");
  try {
    parseCompatibility(config);
  } catch (error) {
    throw new CliError("invalid_config", `${CONFIG_FILE}: ${(error as Error).message}`, "A newer date may need a newer CLI");
  }
  if (config.widgets) {
    try {
      config.widgets = parseWidgets(config);
    } catch (error) {
      throw invalid((error as Error).message);
    }
  }
  const { device } = config;
  if (device !== undefined && !(typeof device?.entry === "string" && device.entry.startsWith("/api/") && Array.isArray(device.kinds) && device.kinds.length))
    throw invalid(`"device" needs "entry" under /api/ and "kinds"`);
  if (device && !config.server) throw invalid("a device app needs a server");
  return { dir: resolve(dir), config };
}

export const saveConfig = (dir: string, config: ProjectConfig) =>
  Bun.write(join(dir, CONFIG_FILE), JSON.stringify(config, null, 2) + "\n");

export function requireAppId(project: Project, override?: string): string {
  const id = override ?? project.config.appId;
  if (!id) throw new CliError("not_linked", "This project is not linked to a 21ID app", "Run `21id link`");
  return id;
}
