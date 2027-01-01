// The only code that talks to the Docker socket. Fixed operations on our own containers.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const IMAGE = "oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645";
export const LABEL = "uz.21id.app";
const BOOT = readFileSync(join(import.meta.dir, "boot.js"), "utf8");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** An app, or `<app>.<version>`: the same app running the version a screen was approved for. */
const CONTAINER = new RegExp(`${UUID.source.slice(0, -1)}(\\.[1-9]\\d{0,8})?$`);

export class BadRequest extends Error {}

export interface DockerOptions {
  runtime: string;
  /** Name of the host container, joined to every app network as host.internal. */
  hostContainer: string;
  production: boolean;
  socket?: string;
  image?: string;
  /** Separates the containers of parallel test runs. */
  prefix?: string;
}

export function containerSpec(options: DockerOptions, appId: string, env: Record<string, string>, network: string, hostIp: string) {
  return {
    Image: options.image ?? IMAGE,
    // --no-install: a missing import must fail, never download.
    Entrypoint: ["bun", "--smol", "--no-install", "-e", BOOT],
    Cmd: [],
    Env: Object.entries({ ...env, NODE_ENV: "production", HOME: "/tmp", BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" }).map(([k, v]) => `${k}=${v}`),
    User: "1000:1000",
    WorkingDir: "/tmp",
    Labels: { [LABEL]: appId },
    HostConfig: {
      Runtime: options.runtime,
      NetworkMode: network,
      // gVisor cannot use Docker's embedded DNS on user networks, so the name is written into /etc/hosts.
      ExtraHosts: [`host.internal:${hostIp}`],
      ReadonlyRootfs: true,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges"],
      Memory: 128 * 1024 * 1024,
      MemorySwap: 128 * 1024 * 1024,
      NanoCpus: 250_000_000,
      PidsLimit: 64,
      Ulimits: [{ Name: "nofile", Soft: 1024, Hard: 1024 }],
      Tmpfs: { "/tmp": "rw,noexec,nosuid,nodev,size=16m" },
      LogConfig: { Type: "json-file", Config: { "max-size": "1m", "max-file": "1" } },
      RestartPolicy: { Name: "no" },
      Privileged: false,
    },
  };
}

/** The isolation the specification above relies on exists only in this engine setup. */
export function checkEngine(info: { ServerVersion?: string; Runtimes?: Record<string, { runtimeArgs?: string[] }> }, runtime: string) {
  // gateway_mode_ipv4=isolated is silently ignored by older engines.
  if (!(Number.parseInt(info.ServerVersion ?? "", 10) >= 28)) throw new Error(`Docker 28 or newer is required, found ${info.ServerVersion}`);
  const args = (info.Runtimes?.[runtime]?.runtimeArgs ?? []).join(" ");
  if (/--network[= ]host/.test(args)) throw new Error(`Runtime '${runtime}' must not use --network=host`);
}

export function docker(options: DockerOptions) {
  const socket = options.socket ?? "/var/run/docker.sock";
  const prefix = options.prefix ?? "21id-app-";

  async function api(method: string, path: string, body?: unknown, allow: number[] = []): Promise<any> {
    const response = await fetch(`http://docker${path}`, {
      unix: socket,
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(25_000),
    });
    const text = await response.text();
    if (!response.ok && !allow.includes(response.status)) throw new Error(`docker ${method} ${path}: ${response.status} ${text}`);
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  const name = (appId: unknown) => {
    if (typeof appId !== "string" || !CONTAINER.test(appId)) throw new BadRequest("invalid appId");
    return prefix + appId;
  };

  const owned = () =>
    api("GET", `/containers/json?all=true&filters=${encodeURIComponent(JSON.stringify({ label: [LABEL] }))}`).then(
      (items: { Id: string; Names: string[]; Labels: Record<string, string>; State: string }[]) =>
        items.filter((c) => c.Names.some((n) => n.slice(1).startsWith(prefix))),
    );

  async function stop(appId: unknown) {
    const id = name(appId);
    await api("DELETE", `/containers/${id}?force=true`, undefined, [404, 409]);
    await api("POST", `/networks/${id}/disconnect`, { Container: options.hostContainer, Force: true }, [403, 404, 500]);
    await api("DELETE", `/networks/${id}`, undefined, [404]);
  }

  /** A registered name proves nothing: run a container and see that gVisor's kernel answers. */
  async function probe(image: string) {
    const id = `${prefix}probe`;
    const remove = () => api("DELETE", `/containers/${id}?force=true`, undefined, [404]);
    await remove();
    try {
      await api("POST", `/containers/create?name=${id}`, {
        Image: image,
        Entrypoint: ["dmesg"],
        Cmd: [],
        // gVisor lets only CAP_SYSLOG read its kernel's messages.
        HostConfig: { Runtime: options.runtime, NetworkMode: "none", CapAdd: ["SYSLOG"] },
      });
      await api("POST", `/containers/${id}/start`);
      await api("POST", `/containers/${id}/wait`);
      if (!String(await api("GET", `/containers/${id}/logs?stdout=true`)).includes("gVisor")) {
        throw new Error("The runsc runtime does not run containers under gVisor");
      }
    } finally {
      await remove();
    }
  }

  return {
    stop,
    async start(appId: unknown, env: unknown) {
      const id = name(appId);
      if (
        typeof env !== "object" ||
        env === null ||
        Object.entries(env).some(([k, v]) => !/^[A-Z][A-Z0-9_]{0,63}$/.test(k) || typeof v !== "string" || v.includes("\0"))
      ) {
        throw new BadRequest("invalid env");
      }
      await stop(appId);
      // One internal network per app: no route out, no other app on it.
      await api("POST", "/networks/create", {
        Name: id,
        Driver: "bridge",
        Internal: true,
        Labels: { [LABEL]: appId },
        // Without a gateway address the app cannot reach services of the server itself (Docker 28+).
        Options: options.production ? { "com.docker.network.bridge.gateway_mode_ipv4": "isolated" } : {},
      });
      try {
        await api("POST", `/networks/${id}/connect`, { Container: options.hostContainer });
        const hostIp = (await api("GET", `/containers/${options.hostContainer}/json`)).NetworkSettings.Networks[id].IPAddress;
        await api("POST", `/containers/create?name=${id}`, containerSpec(options, appId as string, env as Record<string, string>, id, hostIp));
        await api("POST", `/containers/${id}/start`);
      } catch (error) {
        await stop(appId);
        throw error;
      }
      return { address: `${id}:3000` };
    },
    async list() {
      return (await owned()).map((c) => ({ appId: c.Labels[LABEL]!, state: c.State }));
    },
    async stats() {
      return Promise.all(
        (await owned()).map(async (c) => {
          const s = await api("GET", `/containers/${c.Id}/stats?stream=false&one-shot=true`, undefined, [404]);
          return { appId: c.Labels[LABEL]!, memory_bytes: s.memory_stats?.usage ?? 0, cpu_ns: s.cpu_stats?.cpu_usage?.total_usage ?? 0 };
        }),
      );
    },
    /** Refuse to serve when the runtime or image is missing; pull the pinned image once. */
    async check() {
      const info = await api("GET", "/info");
      if (!info.Runtimes?.[options.runtime]) throw new Error(`Docker runtime '${options.runtime}' is not installed (see deploy/README.md)`);
      if (options.production) checkEngine(info, options.runtime);
      const image = options.image ?? IMAGE;
      const found = await api("GET", `/images/${image}/json`, undefined, [404]);
      if (!found.Id) {
        await api("POST", `/images/create?fromImage=${encodeURIComponent(image)}`);
        await api("GET", `/images/${image}/json`);
      }
      if (options.runtime === "runsc") await probe(image);
    },
  };
}
