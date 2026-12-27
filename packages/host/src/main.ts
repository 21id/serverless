import { lookup } from "node:dns/promises";
import { hostConfig } from "./config.ts";
import { startHost } from "./index.ts";
import { runnerClient } from "./runner-client.ts";
import { remoteStore } from "./store-client.ts";

const { runnerToken, runnerUrl, sqlSocket, edgeProxy, ...config } = await hostConfig(process.env);

/** The proxy's addresses, resolved again every few seconds because a recreated container moves. */
function peers(name: string) {
  let cached: Promise<string[]> | undefined;
  let at = 0;
  return () => {
    if (!cached || Date.now() - at > 5000) {
      at = Date.now();
      cached = lookup(name, { all: true }).then(
        (found) => found.map((a) => a.address),
        () => [],
      );
    }
    return cached;
  };
}

const host = await startHost({
  ...config,
  runner: runnerClient(runnerUrl, runnerToken),
  store: sqlSocket ? remoteStore(sqlSocket) : undefined,
  edgePeers: edgeProxy ? peers(edgeProxy) : undefined,
});
console.log(`21id host: apps on *.${config.appsDomain}`);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => void host.stop().then(() => process.exit(0)));
}
