// The long-running helpers of the local demo: fake Hydra, docs and site servers, and
// either the real runner (Docker) or the host with apps as plain processes.
import { statSync } from "node:fs";
import { join, resolve } from "node:path";
import { docker } from "../packages/runner/src/docker.ts";
import { runnerConfig, runnerHandler } from "../packages/runner/src/index.ts";
import { demoHost } from "./host.ts";

const env = process.env;
const port = (name: string) => Number(env[name]);
const serve = (number: number, fetch: (request: Request) => Response | Promise<Response>) =>
  Bun.serve({ port: number, hostname: "127.0.0.1", fetch });

// Fake Hydra: every CLI sign-in is the demo app owner; clients are only remembered.
const OWNER = "21de00000000000000000002";
const clients = new Map<string, unknown>();
// Token -> when its sign-in happened; deploys require a recent one.
const tokens = new Map<string, number>();
serve(port("DEMO_ID_PORT"), async (request) => {
  const { pathname } = new URL(request.url);
  // Fake Telegram: a few chats have blocked the bot.
  if (pathname.startsWith("/bot")) {
    const form = await request.formData();
    const chat = Number(form.get("chat_id"));
    if (chat % 19 === 0)
      return Response.json({ ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" }, { status: 403 });
    return Response.json({ ok: true, result: { message_id: 1, date: Math.floor(Date.now() / 1000), chat: { id: chat, type: "private" }, text: "sent" } });
  }
  if (pathname === "/oauth2/device/auth")
    return Response.json({ device_code: "demo", user_code: "DEMO-DEMO", verification_uri: "http://127.0.0.1/demo", interval: 1, expires_in: 60 });
  if (pathname === "/oauth2/token") {
    const token = crypto.randomUUID();
    tokens.set(token, Math.floor(Date.now() / 1000));
    return Response.json({ access_token: token, refresh_token: crypto.randomUUID(), expires_in: 86_400 });
  }
  if (pathname === "/oauth2/revoke") return new Response(null);
  if (pathname === "/admin/oauth2/introspect") {
    const token = new URLSearchParams(await request.text()).get("token") ?? "";
    return Response.json(
      tokens.has(token)
        ? { active: true, client_id: "21id-cli", sub: OWNER, scope: "openid profile offline_access apps:manage", ext: { auth_time: tokens.get(token) } }
        : { active: false },
    );
  }
  if (pathname === "/admin/oauth2/auth/sessions/consent") return Response.json([]);
  if (pathname.startsWith("/admin/oauth2/auth/sessions/")) return new Response(null, { status: 204 });
  if (pathname.startsWith("/admin/clients")) {
    const id = pathname.split("/")[3];
    if (request.method === "DELETE") return new Response(null, { status: clients.delete(id!) ? 204 : 404 });
    if (request.method === "GET") return clients.has(id!) ? Response.json(clients.get(id!)) : new Response(null, { status: 404 });
    const body = (await request.json()) as { client_id?: string };
    clients.set(id ?? body.client_id!, body);
    return Response.json(body, { status: request.method === "POST" ? 201 : 200 });
  }
  return new Response("Not part of the local demo", { status: 404 });
});

/** A built static folder, with `index.html` for directories. */
function files(number: number, root: string, special?: (pathname: string) => Response | undefined) {
  serve(number, (request) => {
    const pathname = decodeURIComponent(new URL(request.url).pathname);
    const answer = special?.(pathname);
    if (answer) return answer;
    let file = resolve(root, "." + pathname);
    if (file !== root && !file.startsWith(root + "/")) return new Response("Not found", { status: 404 });
    try {
      if (statSync(file).isDirectory()) file = join(file, "index.html");
      statSync(file);
    } catch {
      return new Response("Not found", { status: 404 });
    }
    return new Response(Bun.file(file));
  });
}
if (env.DEMO_DOCS_DIR) {
  const built = await Bun.file(join(env.DEMO_DOCS_DIR, "config.json")).json();
  files(port("DEMO_DOCS_PORT"), env.DEMO_DOCS_DIR, (pathname) => {
    // The root redirect and the addresses of this computer, as nginx would serve them.
    if (pathname === "/") return new Response(null, { status: 302, headers: { location: "/en" } });
    if (pathname === "/config.json")
      return Response.json({ ...built, docsUrl: env.DEMO_DOCS, issuer: `http://127.0.0.1:${env.DEMO_ID_PORT}`, appUrl: env.DEMO_PORTAL });
  });
}
if (env.DEMO_SITE_DIR) files(port("DEMO_SITE_PORT"), env.DEMO_SITE_DIR);

if (env.DEMO_MODE === "docker") {
  const config = runnerConfig(env);
  const engine = docker({ ...config.docker, prefix: env.DEMO_APP_PREFIX });
  await engine.check();
  serve(config.port, runnerHandler(config.token, engine));
} else {
  // Not isolated: each app is an ordinary process of this user, with the same boot.js.
  const boot = (await Bun.file(join(import.meta.dir, "../packages/runner/src/boot.js")).text()).replace('"0.0.0.0"', '"127.0.0.1"');
  const running = new Map<string, Bun.Subprocess>();
  const stop = async (appId: string) => {
    const child = running.get(appId);
    running.delete(appId);
    child?.kill();
    await child?.exited;
  };
  const host = await demoHost(
    {
      async start({ appId, env: appEnv }) {
        await stop(appId);
        const probe = serve(0, () => new Response());
        const free = probe.port!;
        await probe.stop(true);
        const child = Bun.spawn([process.execPath, "--smol", "--no-install", "-e", boot], {
          cwd: env.DEMO_DIR,
          env: { ...appEnv, TWENTYONE_PORT: String(free), NODE_ENV: "production", HOME: env.DEMO_DIR! },
          stdout: "inherit",
          stderr: "inherit",
        });
        running.set(appId, child);
        return { address: `127.0.0.1:${free}` };
      },
      stop,
      list: async () => [...running.keys()].map((appId) => ({ appId })),
    },
    {
      dataDir: join(env.DEMO_DIR!, "data"),
      containerHost: "127.0.0.1",
      listen: { public: port("DEMO_APPS_PORT"), internal: 0, proxy: 0, hostname: "127.0.0.1" },
    },
  );
  process.on("SIGTERM", () => void host.stop().then(() => process.exit(0)));
}
