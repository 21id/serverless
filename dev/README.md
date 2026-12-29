# Local demo

Synthetic students only, everything on 127.0.0.1.

```sh
bun dev/demo.ts start     # prints the addresses and demo accounts
bun dev/demo.ts restart   # restarts the servers, keeps the data
bun dev/demo.ts stop      # removes its processes, containers, volume and files
```

Needs: Docker with local `mongo:7` and `redis:7` images, `web-app/.venv`, `bot/.venv`, a built
`web-app/frontend/dist` and `docs/build`. Use Chrome or Firefox: the portal relies on `*.localhost` names and
secure cookies on `localhost`.

Real: web-app and its portal, the app host, the runner, `21id login` and `21id deploy`, app
review and listing, launch and consent, the app's database.

Faked: School 21, Hydra (every CLI sign-in is `owner`), object storage (no photos or icons),
Telegram and e-mail (codes are shown on screen), auth-api (only its permission list), so the
docs sandbox console does not sign in. The bot's real broadcast worker sends to the fake
Telegram; a new nickname signing in is verified as a new student and gets the default messages.

`examples/widget` is deployed too, so the marketplace (`/api/public/widgets`) has one real widget.

The first start seeds 63 invented students on two campuses, a month of sign-ins, cards, app
requests, reports and two messages.

With the pinned Bun image present, apps run in Docker under `runc`: development isolation,
not gVisor. Without it, or with `DEMO_PROCESS=1`, the host and apps are plain processes and
**not isolated**.

The portal, apps, site and docs use ports 8101-8104 when free. The 21id.uz site is built for
the demo from `site/` (needs its `node_modules`); stats-app is deployed with `DEMO=1`.

Logs are in `dev/.demo/` until `stop`.
