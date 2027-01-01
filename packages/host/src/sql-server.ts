// The databases of all apps, run apart from the host: no secrets, no network, its own
// memory and CPU limits. The host talks to it over a unix socket.
import { rmSync } from "node:fs";
import { errorResponse, RpcError } from "./errors.ts";
import { readJsonBody } from "./http.ts";
import { AppStore } from "./store.ts";

export function serveStore(socket: string, store: AppStore) {
  rmSync(socket, { force: true });
  return Bun.serve({
    unix: socket,
    maxRequestBodySize: 4 * 1024 * 1024,
    async fetch(request) {
      try {
        const { appId, method, params, dbBytes } = await readJsonBody(request, 4 * 1024 * 1024);
        if (typeof appId !== "string") throw new RpcError(400, "invalid_app", "Invalid application id");
        const { pathname } = new URL(request.url);
        if (pathname === "/erase") return Response.json({ result: await store.erase(appId) });
        if (pathname === "/sizes") return Response.json(await store.sizes(appId));
        const limit = typeof dbBytes === "number" ? dbBytes : undefined;
        return Response.json({ result: await store.call(appId, String(method), params as Record<string, unknown>, limit) });
      } catch (error) {
        return errorResponse(error);
      }
    },
  });
}

/** The service as the compose file runs it. A stop signal closes it, and the process ends on its own. */
export function startStoreService(env: Record<string, string | undefined>) {
  const store = new AppStore(env.DB_DIR || "/db");
  const server = serveStore(env.SQL_SOCKET || "/run/21id/sql.sock", store);
  const stop = () => {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    server.stop(true);
    store.close();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  console.log("21id databases ready");
}

if (import.meta.main) startStoreService(process.env);
