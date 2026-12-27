import { timingSafeEqual } from "node:crypto";
import { networkInterfaces } from "node:os";
import { BadRequest, docker, type DockerOptions } from "./docker.ts";

export { checkEngine, containerSpec, docker, IMAGE, LABEL } from "./docker.ts";

type Env = Record<string, string | undefined>;

const PRIVATE = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|::1$|fe80:|f[cd])/i;

export function runnerConfig(env: Env, interfaces = networkInterfaces()) {
  const production = env.NODE_ENV !== "development";
  if (env.DEV_INSECURE_RUNTIME && production) throw new Error("DEV_INSECURE_RUNTIME is only allowed with NODE_ENV=development");
  if (env.DEV_INSECURE_RUNTIME && env.DEV_INSECURE_RUNTIME !== "runc") throw new Error("DEV_INSECURE_RUNTIME must be runc");
  const runtime = env.DEV_INSECURE_RUNTIME || env.RUNTIME || "runsc";
  if (production && runtime !== "runsc") throw new Error("Production runs apps only with the runsc runtime");
  const token = env.RUNNER_TOKEN ?? "";
  if (!token) throw new Error("RUNNER_TOKEN is required");
  if (production && (token.length < 32 || new Set(token).size < 12 || /change|example|secret|password|dev|test/i.test(token))) {
    throw new Error("RUNNER_TOKEN is weak: use 'openssl rand -hex 32'");
  }
  const hostname = env.RUNNER_BIND || "0.0.0.0";
  if (production) {
    // A public address here would expose the Docker socket's gatekeeper to the internet.
    const addresses =
      hostname === "0.0.0.0" || hostname === "::"
        ? Object.values(interfaces).flatMap((list) => (list ?? []).map((i) => i.address))
        : [hostname];
    const open = addresses.find((a) => !PRIVATE.test(a));
    if (open) throw new Error(`The runner must not be public: it would listen on ${open}`);
  }
  return {
    token,
    hostname,
    port: Number(env.RUNNER_PORT) || 7000,
    docker: {
      runtime,
      production,
      hostContainer: env.HOST_CONTAINER || "21id-host",
      socket: env.DOCKER_SOCKET || undefined,
    } satisfies DockerOptions,
  };
}

export function runnerHandler(token: string, engine: ReturnType<typeof docker>) {
  const expected = Buffer.from(`Bearer ${token}`);
  return async (request: Request): Promise<Response> => {
    const given = Buffer.from(request.headers.get("authorization") ?? "");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return new Response(null, { status: 401 });
    const route = `${request.method} ${new URL(request.url).pathname}`;
    try {
      if (route === "GET /v1/list") return Response.json({ items: await engine.list() });
      if (route === "GET /v1/stats") return Response.json({ items: await engine.stats() });
      if (route !== "POST /v1/start" && route !== "POST /v1/stop") return new Response(null, { status: 404 });
      const body = (await request.json().catch(() => null)) as { appId?: unknown; env?: unknown } | null;
      if (route === "POST /v1/start") return Response.json(await engine.start(body?.appId, body?.env));
      await engine.stop(body?.appId);
      return Response.json({});
    } catch (error) {
      if (error instanceof BadRequest) return Response.json({ error: error.message }, { status: 400 });
      console.error((error as Error).message);
      return Response.json({ error: "docker operation failed" }, { status: 502 });
    }
  };
}
