#!/usr/bin/env bun
// One local demo of 21ID mini-apps with synthetic students, on 127.0.0.1 only.
//   bun dev/demo.ts start | restart | stop
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { IMAGE } from "../packages/runner/src/docker.ts";

const SERVERLESS = join(import.meta.dir, "..");
const UPGRADE = join(SERVERLESS, "..");
const DIR = join(import.meta.dir, ".demo");
const STATE = join(DIR, "state.json");
const LABEL = "uz.21id.demo";
const PYTHON = join(UPGRADE, "web-app/.venv/bin/python");
const BOT_PYTHON = join(UPGRADE, "bot/.venv/bin/python");
const DOCS = join(UPGRADE, "docs/build/client");

export interface State {
  run: string;
  mode: "docker" | "process";
  ports: Record<"portal" | "apps" | "runner" | "id" | "docs" | "site", number>;
  secrets: Record<"runtime" | "runner" | "internal" | "key" | "otp" | "launch" | "mini" | "widget", string>;
  mongo: string;
  redis: string;
  site?: string;
  pids: number[];
  apps: string[];
  stats?: boolean;
  ready?: boolean;
}

const load = (): State | null => (existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : null);
const save = (state: State) => writeFileSync(STATE, JSON.stringify(state, null, 2), { mode: 0o600 });

function run(command: string, args: string[], options: { env?: Record<string, string>; quiet?: boolean } = {}) {
  const done = spawnSync(command, args, { encoding: "utf8", env: options.env ?? process.env, timeout: 120_000 });
  if (done.status !== 0 && !options.quiet) throw new Error(`${command} ${args.slice(0, 3).join(" ")} failed:\n${done.stderr || done.stdout || done.error}`);
  return done.status === 0 ? done.stdout.trim() : "";
}
const docker = (...args: string[]) => run("docker", args);

/** The usual port when nobody holds it, otherwise any free one. */
function freePort(wanted = 0): number {
  try {
    const probe = Bun.listen({ hostname: "127.0.0.1", port: wanted, socket: { data() {} } });
    const { port } = probe;
    probe.stop(true);
    return port;
  } catch (error) {
    if (!wanted) throw error;
    return freePort();
  }
}

async function until(what: string, check: () => Promise<boolean> | boolean, seconds = 30) {
  for (let i = 0; i < seconds * 5; i++) {
    try {
      if (await check()) return;
    } catch {}
    await Bun.sleep(200);
  }
  throw new Error(`${what} did not become ready; see logs in ${DIR}`);
}

const urls = (state: State) => ({
  portal: `http://localhost:${state.ports.portal}`,
  hello: `http://hello.localhost:${state.ports.apps}`,
  site: `http://localhost:${state.ports.site}`,
  docs: `http://127.0.0.1:${state.ports.docs}`,
  deploy: `http://127.0.0.1:${state.ports.apps}`,
  id: `http://127.0.0.1:${state.ports.id}`,
});

/** Only what each part needs: nothing of the caller's environment or .env files. */
const base = () => ({ PATH: process.env.PATH!, HOME: process.env.HOME! });

export function hostEnv(state: State, from: string) {
  return {
    NODE_ENV: "development",
    SECRETS_KEY: state.secrets.key,
    MINI_RUNTIME_TOKEN: state.secrets.runtime,
    HOST_INTERNAL_TOKEN: state.secrets.internal,
    RUNNER_TOKEN: state.secrets.runner,
    RUNNER_URL: `http://${from}:${state.ports.runner}`,
    WEB_APP_URL: `http://${from}:${state.ports.portal}`,
    DEMO_PORTAL: urls(state).portal,
    DEMO_DOCS_ORIGIN: urls(state).docs,
    DOCS_ORIGIN: urls(state).docs,
  };
}

export function webEnv(state: State) {
  return {
    DEMO_PORTAL_PORT: String(state.ports.portal),
    DEMO_APPS_PORT: String(state.ports.apps),
    MONGO_URI: state.mongo,
    MONGO_DB: "demo",
    REDIS_URL: state.redis,
    MINI_KEY: state.secrets.mini,
    WIDGET_KEY: state.secrets.widget,
    OTP_KEY: state.secrets.otp,
    BOT_USERNAME: "demo_bot",
    HYDRA_ADMIN: urls(state).id,
    // Portal sign-in starts at the fake Hydra, which sends the browser to the e-mail step.
    HYDRA_PUBLIC: urls(state).id,
    HYDRA_INTERNAL: urls(state).id,
    PORTAL_ORIGIN: urls(state).portal,
    S3_ENDPOINT: "http://127.0.0.1:9",
    S3_REGION: "demo",
    S3_BUCKET: "demo",
    S21API_LOGIN: "demo",
    S21API_PASSWORD: "demo",
    GLOBAL_ADMIN_IDS: "21de00000000000000000003",
    MINI_RUNTIME_TOKEN: state.secrets.runtime,
    HOST_INTERNAL_TOKEN: state.secrets.internal,
    MINI_LAUNCH_PRIVATE_KEY: state.secrets.launch,
    MINI_HOSTING_DOMAIN: "localhost",
    MINI_HOST_URL: urls(state).deploy,
    MINI_PUBLIC_ORIGIN: urls(state).site,
    // The docs studio calls /api/v1 from the browser; web-app allows exactly this origin.
    DOCS_ORIGIN: urls(state).docs,
    PYTHONDONTWRITEBYTECODE: "1",
  };
}

async function launch(state: State) {
  const background = (name: string, command: string, args: string[], env: Record<string, string>) => {
    const log = openSync(join(DIR, `${name}.log`), "a");
    const child = spawn(command, args, { cwd: DIR, env: { ...base(), ...env }, detached: true, stdio: ["ignore", log, log] });
    child.unref();
    state.pids.push(child.pid!);
    save(state);
  };
  background("web", PYTHON, [join(import.meta.dir, "webapp.py")], webEnv(state));
  await until("Web app", async () => (await fetch(`${urls(state).portal}/api/config`)).ok);
  background("bot", BOT_PYTHON, [join(import.meta.dir, "bot.py")], {
    MONGO_URI: state.mongo,
    MONGO_DB: "demo",
    REDIS_URL: state.redis,
    TELEGRAM_API: urls(state).id,
    PYTHONDONTWRITEBYTECODE: "1",
  });
  background("services", process.execPath, [join(import.meta.dir, "services.ts")], {
    ...hostEnv(state, "127.0.0.1"),
    DEMO_MODE: state.mode,
    DEMO_DIR: DIR,
    DEMO_ID_PORT: String(state.ports.id),
    DEMO_DOCS_PORT: String(state.ports.docs),
    DEMO_SITE_PORT: String(state.ports.site),
    DEMO_APPS_PORT: String(state.ports.apps),
    DEMO_DOCS_DIR: DOCS,
    DEMO_DOCS: urls(state).docs,
    ...(state.site && { DEMO_SITE_DIR: state.site }),
    ...(state.mode === "docker" && {
      DEV_INSECURE_RUNTIME: "runc",
      RUNNER_BIND: "127.0.0.1",
      RUNNER_PORT: String(state.ports.runner),
      HOST_CONTAINER: `21demo-${state.run}-host`,
      DEMO_APP_PREFIX: `21demo-${state.run}-app-`,
    }),
  });
  await until("Fake 21ID", async () => (await fetch(urls(state).id)).status === 404);
}

const containerArgs = (state: State, part: string, args: string[]) => [
  "run", "-d", "--name", `21demo-${state.run}-${part}`, "--label", `${LABEL}=${state.run}`, ...args,
];

function startHost(state: State) {
  const env = Object.entries(hostEnv(state, "host.docker.internal")).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
  docker(...containerArgs(state, "host", [
    "-p", `127.0.0.1:${state.ports.apps}:8080`,
    "-v", `${SERVERLESS}:/app:ro`,
    "-v", `21demo-${state.run}-data:/data`,
    ...env,
    IMAGE, "bun", "--no-install", "/app/dev/host.ts",
  ]));
}

/** `ask` knows an app name only once the host has loaded the list from web-app. */
const hostUp = (state: State, domain = "127.0.0.1") =>
  until("App host", async () => (await fetch(`${urls(state).deploy}/internal/ask?domain=${domain}`)).status === 200);

/** A signed-in portal session, through the real e-mail code routes in demo mode. */
async function signIn(portal: string, nickname: string) {
  const jar = new Map<string, string>();
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(portal + path, {
      method,
      headers: {
        "x-21id": "1",
        "content-type": "application/json",
        cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const cookie of response.headers.getSetCookie()) {
      const [pair = ""] = cookie.split(";");
      const at = pair.indexOf("=");
      jar.set(pair.slice(0, at), pair.slice(at + 1));
    }
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path} as ${nickname}: ${response.status} ${text}`);
    return text ? JSON.parse(text) : null;
  };
  const { id, demo_code } = await call("POST", "/api/email/start", { nickname });
  await call("POST", "/api/email/verify", { id, code: demo_code });
  return call;
}

type Portal = Awaited<ReturnType<typeof signIn>>;

/** Register, review, deploy and list one app, the way an owner and an admin would. */
async function publish(state: State, owner: Portal, admin: Portal, source: string, slug: string, description: string) {
  const domain = `${slug}.example.com`;
  const project = join(DIR, "apps", slug);
  cpSync(source, project, { recursive: true, filter: (path) => !/\/(node_modules|\.21id)(\/|$)/.test(path) });
  mkdirSync(join(project, "node_modules/@21id"), { recursive: true });
  symlinkSync(join(SERVERLESS, "packages/sdk"), join(project, "node_modules/@21id/app"));
  const config = JSON.parse(readFileSync(join(project, "21id.json"), "utf8"));

  const app = await owner("POST", "/api/apps", {
    name: slug === "hello" ? "Hello, 21" : "21 Stats",
    description,
    url: `https://${domain}/`,
    domain,
    redirect_uri: `https://${domain}/callback`,
    privacy_url: `https://${domain}/privacy`,
    tos_url: `https://${domain}/terms`,
    scopes: ["openid", "profile"],
  });
  state.apps.push(app.id);
  save(state);
  const { revision } = await admin("GET", `/api/admin/apps/${app.id}?scope=global`);
  await admin("POST", `/api/admin/apps/${app.id}/approve`, { revision });

  const scopes: string[] = (config.scopes ?? []).filter((s: string) => s !== "school:students:read" && s !== "openid");
  await owner("PUT", `/api/apps/${app.id}/mini`, {
    source: "hosted",
    slug,
    scopes,
    scope_reasons: Object.fromEntries(scopes.filter((s) => s !== "profile").map((s) => [s, "Used by the app in this local demo."])),
  });
  await owner("POST", `/api/apps/${app.id}/mini/submit`);

  // The page trusts the local portal instead of app.21id.uz, as under `21id dev`.
  const page = join(project, config.public, "index.html");
  if (existsSync(page))
    writeFileSync(page, readFileSync(page, "utf8").replace("<head>", `<head><meta name="21id-dev-portal" content="${urls(state).portal}">`));
  // Its own config folder: the demo must not replace your real `21id login`.
  const env = { ...base(), TWENTYONE_CONFIG_DIR: join(DIR, "cli") };
  const cli = (...args: string[]) => run(process.execPath, [join(SERVERLESS, "packages/cli/src/bin.ts"), ...args, "--dir", project, "--no-open"], { env });
  const { id: issuer, portal: api, deploy } = urls(state);
  cli("login", "--issuer", issuer, "--api", api, "--deploy", deploy);
  cli("deploy", "--app", app.id);
  // stats-app fills itself with its own synthetic students.
  if (slug === "stats") cli("secrets", "set", "DEMO", "1", "--app", app.id);

  const listed = await admin("GET", "/api/admin/mini-apps?status=pending");
  const item = listed.items.find((i: { id: string }) => i.id === app.id);
  await admin("POST", `/api/admin/mini-apps/${app.id}/decision`, { decision: "approve", revision: item.mini.revision });
  if ((config.scopes ?? []).includes("school:students:read"))
    await admin("PUT", `/api/admin/mini-apps/${app.id}/special-scopes`, { scopes: ["school:students:read"], reason: "Local demo" });
  return app.id as string;
}

/** What an administrator should find waiting: messages, app requests and reports. */
async function history(state: State, admin: Portal) {
  const { portal } = urls(state);
  for (const [nickname, name] of [["alzim", "Peer Review Queue"], ["bezim", "Cluster Seats"], ["dazim", "Lunch Radar"]] as const) {
    const domain = `${nickname}.example.com`;
    await (await signIn(portal, nickname))("POST", "/api/apps", {
      name,
      description: "A student project waiting for review.",
      url: `https://${domain}/`,
      domain,
      redirect_uri: `https://${domain}/callback`,
      privacy_url: `https://${domain}/privacy`,
      tos_url: `https://${domain}/terms`,
      scopes: ["openid", "profile"],
    });
  }
  const reporter = await signIn(portal, "elzim");
  const { items } = await reporter("GET", "/api/mini-apps");
  await reporter("POST", `/api/mini-apps/${items[0].id}/report`, { reason: "The wall shows a rude note." });

  const news = await admin("POST", "/api/admin/broadcasts", {
    title: "Autumn hackathon",
    texts: { en: "The hackathon starts on Friday at 18:00.", ru: "Хакатон начнётся в пятницу в 18:00." },
    button: { labels: { en: "Details", ru: "Подробнее" }, url: "https://example.com/hackathon" },
    audience: {},
  });
  await admin("POST", `/api/admin/broadcasts/${news.id}/send`, { revision: news.revision });
  const welcome = await admin("POST", "/api/admin/broadcasts", {
    title: "Welcome to 21ID",
    texts: { en: "Welcome! Your student card is ready on the portal.", ru: "Добро пожаловать! Ваша карта уже на портале." },
  });
  await admin("PATCH", `/api/admin/broadcasts/${welcome.id}/default`, { is_default: true });
  await until("Broadcast delivery", async () => (await admin("GET", `/api/admin/broadcasts/${news.id}`)).status === "sent", 60);
}

async function start() {
  if (load()) throw new Error("The demo is already set up: use `restart` or `stop`");
  for (const [path, hint] of [
    [PYTHON, "web-app's virtualenv (uv sync)"],
    [BOT_PYTHON, "the bot's virtualenv"],
    [join(DOCS, "config.json"), "the built docs (bun run build in docs)"],
    [join(UPGRADE, "web-app/frontend/dist/index.html"), "the built portal (npm run build in web-app/frontend)"],
  ]) if (!existsSync(path!)) throw new Error(`Missing ${hint}: ${path}`);
  for (const image of ["mongo:7", "redis:7"]) docker("image", "inspect", image, "--format", "ok");
  const isolated = !process.env.DEMO_PROCESS && run("docker", ["image", "inspect", IMAGE, "--format", "ok"], { quiet: true }) === "ok";

  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  writeFileSync(join(DIR, ".gitignore"), "*\n");
  const hex = () => randomBytes(32).toString("hex");
  const state: State = {
    run: randomBytes(3).toString("hex"),
    mode: isolated ? "docker" : "process",
    ports: { portal: freePort(8101), apps: freePort(8102), site: freePort(8103), docs: freePort(8104), runner: freePort(), id: freePort() },
    secrets: {
      runtime: hex(),
      runner: hex(),
      internal: hex(),
      otp: hex(),
      mini: hex(),
      widget: hex(),
      key: randomBytes(32).toString("base64"),
      launch: randomBytes(32).toString("base64url"),
    },
    mongo: "",
    redis: "",
    pids: [],
    apps: [],
  };
  save(state);
  const name = (part: string) => `21demo-${state.run}-${part}`;
  const container = (part: string, args: string[]) => docker(...containerArgs(state, part, args));
  const published = (part: string, port: number) => docker("port", name(part), String(port)).split("\n")[0]!;

  // Data in memory: nothing is left on disk, and `restart` keeps these running.
  // A one-member replica set: web-app uses transactions (card issuance).
  container("mongo", ["-p", "127.0.0.1::27017", "--tmpfs", "/data/db", "--tmpfs", "/data/configdb", "mongo:7", "--wiredTigerCacheSizeGB", "0.25", "--replSet", "rs0", "--oplogSize", "50"]);
  container("redis", ["-p", "127.0.0.1::6379", "--tmpfs", "/data", "redis:7", "redis-server", "--save", ""]);
  state.mongo = `mongodb://${published("mongo", 27017)}/?directConnection=true`;
  state.redis = `redis://${published("redis", 6379)}/0`;
  const mongosh = (script: string) => run("docker", ["exec", name("mongo"), "mongosh", "--quiet", "--eval", script], { quiet: true });
  await until("MongoDB", () => mongosh("db.runCommand({ping:1}).ok") === "1", 60);
  mongosh("rs.initiate({_id:'rs0',members:[{_id:0,host:'127.0.0.1:27017'}]})");
  await until("MongoDB primary", () => mongosh("db.hello().isWritablePrimary") === "true", 60);
  const site = join(UPGRADE, "site");
  if (existsSync(join(site, "node_modules/vite"))) {
    state.site = join(DIR, "site");
    run(process.execPath, [join(import.meta.dir, "site-build.ts"), site, state.site, urls(state).portal, urls(state).docs]);
  }
  save(state);
  await launch(state);

  if (state.mode === "docker") {
    docker("volume", "create", "--label", `${LABEL}=${state.run}`, `21demo-${state.run}-data`);
    startHost(state);
  }
  await hostUp(state);

  const owner = await signIn(urls(state).portal, "owner");
  const admin = await signIn(urls(state).portal, "admin");
  await publish(state, owner, admin, join(SERVERLESS, "examples/hello"), "hello", "A greeting, your progress and a shared wall.");
  const stats = join(UPGRADE, "stats-app");
  // Deployed once its owner has written the page and the server.
  if (["21id.json", "src/server.ts", "public/index.html"].every((file) => existsSync(join(stats, file)))) {
    try {
      await publish(state, owner, admin, stats, "stats", "Statistics of synthetic students.");
      state.stats = true;
    } catch (error) {
      console.warn(`stats-app was not deployed: ${(error as Error).message}`);
    }
  }
  await history(state, admin);
  state.ready = true;
  save(state);
  report(state);
}

function report(state: State) {
  const { portal, hello } = urls(state);
  const stats = state.stats ? `http://stats.localhost:${state.ports.apps}` : "pending (stats-app is not deployable yet)";
  console.log(`
21ID local demo (synthetic data only)
  Portal      ${portal}   (use Chrome or Firefox; open Apps)
  Hello app   ${hello}   (opened from the portal)
  Stats app   ${stats}
  Docs        ${urls(state).docs}/
  21id.uz     ${state.site ? `${urls(state).site}/` : "not built (pnpm install in site)"}
  Apps run    ${state.mode === "docker" ? "in Docker with runc (development isolation, not gVisor)" : "as plain processes: NOT ISOLATED"}

Sign in with the school e-mail method; the code is shown on screen.
  student   student
  app owner owner
  admin     admin

  bun dev/demo.ts restart   keeps data
  bun dev/demo.ts stop      removes everything
`);
}

/** Ends our background processes; a reused process id is left alone. */
async function halt(state: State) {
  const ours = (pid: number) => run("ps", ["-o", "command=", "-p", String(pid)], { quiet: true }).includes(import.meta.dir);
  const pids = state.pids.filter(ours);
  for (const pid of pids) process.kill(-pid, "SIGTERM");
  await until("Stopping", () => !pids.some(ours), 10).catch(() => pids.filter(ours).forEach((pid) => process.kill(-pid, "SIGKILL")));
  state.pids = [];
}

/** App containers and their networks carry this run's name prefix. */
function removeApps(state: State) {
  for (const app of state.apps) {
    const name = `21demo-${state.run}-app-${app}`;
    run("docker", ["rm", "-f", "-v", name], { quiet: true });
    run("docker", ["network", "disconnect", "-f", name, `21demo-${state.run}-host`], { quiet: true });
    run("docker", ["network", "rm", name], { quiet: true });
  }
}

async function restart() {
  const state = load();
  if (!state?.ready) throw new Error("Start the demo first");
  const hosted = state.mode === "docker";
  // A new container, so changed settings apply; its data stays in the volume.
  if (hosted) docker("rm", "-f", `21demo-${state.run}-host`);
  await halt(state);
  removeApps(state);
  await launch(state);
  if (hosted) startHost(state);
  await hostUp(state, "hello.localhost");
  report(state);
}

async function stop() {
  const state = load();
  if (!state) return console.log("The demo is not running.");
  await halt(state);
  removeApps(state);
  for (const part of ["host", "mongo", "redis"]) run("docker", ["rm", "-f", "-v", `21demo-${state.run}-${part}`], { quiet: true });
  run("docker", ["volume", "rm", `21demo-${state.run}-data`], { quiet: true });
  const left = docker("ps", "-aq", "--filter", `name=21demo-${state.run}-`);
  if (left) throw new Error(`Containers are left: ${left}`);
  rmSync(DIR, { recursive: true, force: true });
  console.log("The demo is stopped and removed.");
}

if (import.meta.main) {
  const command = { start, restart, stop }[process.argv[2] ?? "start"];
  if (!command) {
    console.error("Use: bun dev/demo.ts start | restart | stop");
    process.exit(2);
  }
  try {
    await command();
  } catch (error) {
    console.error((error as Error).message);
    if (command === start && load() && !load()!.ready) console.error("Run `bun dev/demo.ts stop` to remove what was started.");
    process.exit(1);
  }
}
