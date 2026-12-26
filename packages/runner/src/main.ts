import { docker } from "./docker.ts";
import { runnerConfig, runnerHandler } from "./index.ts";

const config = runnerConfig(process.env);
const engine = docker(config.docker);
await engine.check();
if (config.docker.runtime !== "runsc") console.warn("INSECURE RUNTIME: apps are not isolated by gVisor. Development only.");
Bun.serve({
  port: config.port,
  hostname: config.hostname,
  maxRequestBodySize: 512 * 1024,
  idleTimeout: 60,
  fetch: runnerHandler(config.token, engine),
});
console.log(`21id runner on ${config.hostname}:${config.port} (${config.docker.runtime})`);
