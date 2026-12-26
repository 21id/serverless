# 21ID serverless

Hosting for 21ID mini-apps at `<slug>.21app.uz` and custom domains: static files plus an optional
Bun server with its own SQLite database and KV store, run in gVisor containers.

| Path | What |
|---|---|
| `packages/host` | Static serving, deploy API, container RPC, database, schedules, egress proxy |
| `packages/runner` | The only process with the Docker socket |
| `packages/sdk` | `@21id/app`, the SDK for apps |
| `packages/cli` | `21id-cli`, the `21id` command |
| `examples/hello` | A small app |
| `deploy` | Compose files, Caddy, Traefik and [server instructions](deploy/README.md) |

## Develop

Bun 1.5 and Docker.

```bash
bun install
bun run test
bun run typecheck
INTEGRATION=1 bun test packages/runner/test/docker.integration.test.ts   # real containers, runc
docker compose -f deploy/compose.dev.yaml up                             # local host, no sandbox
```
