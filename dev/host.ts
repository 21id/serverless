// The real app host, with local-demo settings: the portal may frame apps over plain
// http, and app names live under *.localhost.
import { startHost, type HostOptions, type Runner } from "../packages/host/src/index.ts";
import { runnerClient } from "../packages/host/src/runner-client.ts";

type Listen = NonNullable<HostOptions["listen"]>;

export function demoHost(runner: Runner, options: { dataDir: string; listen: Listen; containerHost?: string }) {
  const env = process.env;
  return startHost({
    ...options,
    runner,
    secretKey: Buffer.from(env.SECRETS_KEY!, "base64"),
    runtimeToken: env.MINI_RUNTIME_TOKEN!,
    internalToken: env.HOST_INTERNAL_TOKEN!,
    webApp: { url: env.WEB_APP_URL! },
    appsDomain: "localhost",
    deployHost: "127.0.0.1",
    portalOrigin: env.DEMO_PORTAL!,
    docsOrigin: env.DEMO_DOCS_ORIGIN,
  });
}

// Inside its container the host starts apps through the runner on this computer.
if (import.meta.main) {
  const host = await demoHost(runnerClient(process.env.RUNNER_URL!, process.env.RUNNER_TOKEN!), {
    dataDir: "/data",
    listen: { public: 8080 },
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => void host.stop().then(() => process.exit(0)));
}
