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
docker run --rm --runtime=runsc --cap-add SYSLOG alpine dmesg | head -3   # must mention gVisor
```

The runner refuses to start in production if Docker is older than 28, `runsc` is not registered,
uses `--network=host`, or a probe container does not run under gVisor. **No gVisor, no launch**:
the development runtime (`runc`) shares the server's kernel and switches the production checks off.

### Check the whole stack under gVisor before opening it to anyone

gVisor with this stack is not covered by CI. On the server (or a copy of it), from the repository:

```bash
INTEGRATION=1 RUNTIME=runsc bun test packages/runner/test/docker.integration.test.ts
```

It deploys two apps into real containers and requires: gVisor's kernel inside, no direct or
metadata access, no reach to the neighbour, the gateway or the host's public listener, a
non-root read-only container, and working RPC and logs. Then, with five apps running, check
`docker stats --no-stream` (each app under 128 MB) and the time of a first request (under 15 s).

## 3. DNS and the shared site

`A`/`AAAA` records for `21app.uz` and `*.21app.uz` pointing to the server.

Before opening to students, submit `21app.uz` to the
[Public Suffix List](https://publicsuffix.org/submit/) (the private section; takes weeks). Until
it is listed, page script of one app can set cookies for all of `21app.uz`. The host already
passes only `__Host-` cookies to and from app servers, which a neighbour cannot plant, but it
cannot stop one app from filling a visitor's browser with cookies that make every app fail with
"header too large". Listing also gives each app its own certificate limit at Let's Encrypt; until
then only 50 new names a week get HTTPS. A wildcard certificate through DNS-01 removes that limit
and needs a Caddy build with your DNS provider's plugin.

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

Add [`traefik-21app.yml`](traefik-21app.yml) as a dynamic configuration file. Only `21app.uz` and `*.21app.uz` are
passed to Caddy; every existing route, including `21id.uz`, is untouched.

`21app.uz` itself shows the app directory once `DIRECTORY_SLUG=directory` is set for the host. Do that
only after `python -m web21.manage directory <APP_ID>` gave the short name to our own app: the
name is reserved, so no student can take it. Until then the address answers 404.

Custom domains: do not give Traefik an HTTP provider pointing at the host, which could then
define any route, `21id.uz` included. The `domains` service writes a file with TCP passthrough
routes only and refuses `21id.uz`, `21app.uz` and `PROTECTED_ZONES`:

```bash
docker compose --profile domains up -d
```

`TRAEFIK_DYNAMIC_DIR` (default `/etc/dokploy/traefik/dynamic`) is where Traefik's file provider
reads. Traefik must share a network with `21id-caddy` (`PROXY_NETWORK`).

## Memory budget (3.7 GB)

| Part | Limit |
|---|---|
| 5 app containers, 128 MB each | 640 MB |
| gVisor sandboxes, about 30 MB each (estimate) | 150 MB |
| host, including the egress proxy | 640 MB |
| sql (app databases) | 512 MB |
| runner | 128 MB |
| Caddy | 128 MB |
| **This stack, worst case** | **about 2.2 GB** |

About 1.5 GB remains for the system, Dokploy, Traefik, web-app, auth-api, Mongo and Redis. Run
`free -m` and `docker stats --no-stream` before the first deploy; if less than 2.2 GB is available,
set `MAX_RUNNING=3` for the host and add swap. A separate server avoids sharing with identity.

## Campus networks and per-app limits

`CAMPUS_NETWORKS` (comma-separated CIDR) and `CAMPUS_IP_MULTIPLIER` (default 10) stretch the limits
per address for a campus, as the same settings do in web-app and auth-api.

An administrator sets the database size (default 50 MB), the containers an owner may hold and a
reserved place on the app's page in the portal. At most `MAX_RUNNING - 2` places are reserved. The
database volume must have room for the sizes given.

## Backups

Volume `21id-serverless_data` holds every app's versions, secrets and logs, and
`21id-serverless_db` its SQLite and KV. Back up both: the commands below show `data`; add `db`
the same way (stop `host sql`).
A consistent copy needs the host stopped for a few seconds:

```bash
docker compose stop host
docker run --rm -v 21id-serverless_data:/data:ro -v "$PWD/backups:/out" alpine \
  tar czf /out/data-$(date +%F).tar.gz -C /data .
docker compose start host
```

Encrypt the archive (it holds student data) before copying it off the server. Store `SECRETS_KEY` separately: without it app secrets cannot be
read. Restore by extracting into the empty volume, then `chown -R 1000:1000`. Caddy certificates are
in `caddy-data` and are re-issued if lost (mind Let's Encrypt rate limits).

### Erased apps

web-app erases an app (withdrawal, account deletion) with `DELETE /internal/apps/{id}` on the host.
Releases, secrets, logs and databases go at once; `_erased/<id>` on the `data` volume keeps the id
and the time, so the id cannot be used again.

**Backups still hold the erased data** until they expire: versions with their source, encrypted
secrets, logs, and the SQLite and KV files. Give backups a fixed lifetime. Docker's and Caddy's own
logs, and certificates Caddy got for a custom domain, are not rewritten either.

A restore would bring erased apps back. Keep the list of tombstones from before it, and hand them to
the host as unfinished erases, which it carries out when it starts:

```bash
docker compose stop host sql
# 1. Before restoring: the ids erased so far.
docker run --rm -v 21id-serverless_data:/data alpine ls /data/_erased > erased.txt
# 2. Restore both volumes. Then mark every id as unfinished:
docker run --rm -i -v 21id-serverless_data:/data alpine sh -c 'mkdir -p /data/_erased && while read -r name; do
  id=${name%.pending}; rm -f "/data/_erased/$id"
  printf "{\"id\":\"%s\"}" "$id" > "/data/_erased/$id.pending"
done; chown -R 1000:1000 /data/_erased' < erased.txt
docker compose start sql host
```

Keep `erased.txt` outside the backups; if the old volume is lost, repeat the deletions from web-app.

## Update and rollback

```bash
git pull
VERSION=$(git rev-parse --short HEAD) docker compose up -d --build
docker compose ps && curl -fsS -o /dev/null -w '%{http_code}\n' https://deploy.21app.uz/v1/   # 404 means the host answers
```

Set the same `VERSION` in `.env`. To roll back, set `VERSION` to the previous value and run
`docker compose up -d --no-build`. Keep the previous image until the new one is checked. The host
removes app containers it finds at start; they are recreated on the next request.

Developers roll back their own app with `21id rollback` (twenty versions are kept; when the owner's disk quota is full, the oldest beyond five make room).

Keep gVisor and Docker patched: `sudo apt-get update && sudo apt-get install --only-upgrade runsc`.

## Known limits

- The query memory watchdog reads `/proc`, so it works on Linux only.
- Request counts and rate limits are in memory and reset when the host restarts.
- Unlisted apps (draft, pending, rejected, hidden) open only from 21ID by their owner, managers
  and testers, hold one container per owner and run no schedules. The preview cookie is
  partitioned; check it in Safari.
- Data of applications deleted in web-app stays on disk until you remove it.
- There is no per-app CPU accounting beyond the container limit.
