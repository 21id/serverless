# Development

| Path | What |
| --- | --- |
| `packages/host` | Static files, deploy API, container RPC, database, schedules, egress proxy |
| `packages/runner` | The only process with the Docker socket |
| `packages/sdk` | `@21id/app`, the SDK for apps |
| `packages/cli` | `21id-cli`, the `21id` command |
| `examples/hello` | A small app |
| `examples/starter` | A phone-first app to copy (`21id init --template starter`), with a UI guide for LLMs |
| `deploy` | Compose files, Caddy and Traefik |
| `dev` | Demo of the whole of 21ID on one computer |

Needs Bun 1.5 and Docker.

```bash
bun install
bun run test
bun run typecheck
INTEGRATION=1 bun test packages/runner/test/docker.integration.test.ts   # real containers, runc
docker compose -f deploy/compose.dev.yaml up                             # local host, no sandbox
```
