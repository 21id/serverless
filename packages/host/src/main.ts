import { hostConfig } from "./config.ts";
import { startHost } from "./index.ts";
import { runnerClient } from "./runner-client.ts";

const { runnerToken, runnerUrl, ...config } = await hostConfig(process.env);
const host = await startHost({ ...config, runner: runnerClient(runnerUrl, runnerToken) });
console.log(`21id host: apps on *.${config.appsDomain}`);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => void host.stop().then(() => process.exit(0)));
}
