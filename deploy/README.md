# Deploying the app host

One server (2 CPU, 3.7 GB RAM, no KVM) running Docker 28 or newer beside Dokploy. gVisor uses its
`systrap` platform, which needs no virtualisation. Linux 5.9 or newer is required.

## 1. Install gVisor

From the [official apt repository](https://gvisor.dev/docs/user_guide/install/):

```bash
sudo apt-get update && sudo apt-get install -y apt-transport-https ca-certificates curl gnupg
curl -fsSL https://gvisor.dev/archive.key | sudo gpg --dearmor -o /usr/share/keyrings/gvisor-archive-keyring.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/gvisor-archive-keyring.gpg] https://storage.googleapis.com/gvisor/releases release main" | sudo tee /etc/apt/sources.list.d/gvisor.list > /dev/null
sudo apt-get update && sudo apt-get install -y runsc
```

## 2. Docker runtime entry

The package configures Docker itself. Check that `/etc/docker/daemon.json` contains the entry below
(keep the other keys; `sudo runsc install` writes it), then reload:

```json
{ "runtimes": { "runsc": { "path": "/usr/bin/runsc" } } }
```

```bash
sudo systemctl reload docker
docker run --rm --runtime=runsc hello-world
docker run --rm --runtime=runsc alpine dmesg | head -3   # must mention gVisor
```

The runner refuses to start in production if `runsc` is not registered or `RUNTIME` is anything else.

## 3. DNS

`A`/`AAAA` records for `21app.uz` and `*.21app.uz` pointing to the server.

## 4. Start

```bash
docker network create 21id-internal     # web-app's web-api service joins it too (its compose.yaml)
cp .env.example .env && chmod 600 .env  # fill in every value
docker compose up -d --build
```

web-app settings: `MINI_RUNTIME_TOKEN`, `HOST_INTERNAL_TOKEN`, and the host URL `http://21id-host:8080`.
web-app's `/api/internal/*` must stay unreachable from outside.

The host refuses to start with weak or shared tokens, a weak `SECRETS_KEY`, an empty `EGRESS_BLOCK`,
or a `RUNNER_URL` that is not private. The runner refuses a public listening address.
The runner holds the Docker socket, which is root on the server: publish no port for it.

## 5. Traefik passthrough (Dokploy)

Add [`traefik-21app.yml`](traefik-21app.yml) as a dynamic configuration file. Only `*.21app.uz` is
passed to Caddy; every existing route, including `21id.uz`, is untouched.

Custom domains: the host lists the verified ones as explicit `HostSNI` routes at
`/internal/traefik`. Add this HTTP provider to Traefik's static configuration and restart Traefik:

```yaml
providers:
  http:
    endpoint: http://21id-host:8080/internal/traefik
    pollInterval: 30s
```

Traefik must share a network with `21id-host` and `21id-caddy` (`PROXY_NETWORK`).

## Memory budget (3.7 GB)

| Part | Limit |
|---|---|
| 5 app containers, 128 MB each | 640 MB |
| gVisor sandboxes, about 30 MB each (estimate) | 150 MB |
| host, including database processes and the egress proxy | 768 MB |
| runner | 128 MB |
| Caddy | 128 MB |
| **This stack, worst case** | **about 1.8 GB** |

About 1.9 GB remains for the system, Dokploy, Traefik, web-app, auth-api, Mongo and Redis. Run
`free -m` and `docker stats --no-stream` before the first deploy; if less than 1.8 GB is available,
set `MAX_RUNNING=3` for the host and add swap.

## Backups

`/data` (volume `21id-serverless_data`) holds every app's SQLite, KV, versions, secrets and logs.
A consistent copy needs the host stopped for a few seconds:

```bash
docker compose stop host
docker run --rm -v 21id-serverless_data:/data:ro -v "$PWD/backups:/out" alpine \
  tar czf /out/data-$(date +%F).tar.gz -C /data .
docker compose start host
```

Copy the archive off the server. Store `SECRETS_KEY` separately: without it app secrets cannot be
read. Restore by extracting into the empty volume, then `chown -R 1000:1000`. Caddy certificates are
in `caddy-data` and are re-issued if lost (mind Let's Encrypt rate limits).

## Update and rollback

```bash
git pull
VERSION=$(git rev-parse --short HEAD) docker compose up -d --build
docker compose ps && curl -fsS -o /dev/null -w '%{http_code}\n' https://deploy.21app.uz/v1/   # 404 means the host answers
```

Set the same `VERSION` in `.env`. To roll back, set `VERSION` to the previous value and run
`docker compose up -d --no-build`. Keep the previous image until the new one is checked. The host
removes app containers it finds at start; they are recreated on the next request.

Developers roll back their own app with `21id rollback` (five versions are kept).

Keep gVisor and Docker patched: `sudo apt-get update && sudo apt-get install --only-upgrade runsc`.

## Known limits

- The query memory watchdog reads `/proc`, so it works on Linux only.
- Request counts and rate limits are in memory and reset when the host restarts.
- There is no per-app CPU accounting beyond the container limit.
