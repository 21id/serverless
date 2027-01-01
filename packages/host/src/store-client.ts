import { RpcError } from "./errors.ts";
import type { Store } from "./store.ts";

/** The same store, run by the sql service. */
export function remoteStore(socket: string): Store {
  async function request(path: string, body: unknown): Promise<any> {
    let response: Response;
    try {
      response = await fetch(`http://sql${path}`, { unix: socket, method: "POST", body: JSON.stringify(body), signal: AbortSignal.timeout(45_000) });
    } catch {
      throw new RpcError(503, "db_unavailable", "The database is restarting, try again", { retry_after: 2 });
    }
    const data = (await response.json()) as any;
    if (response.ok) return data;
    const { code, message, ...extra } = data.error;
    throw new RpcError(response.status, code, message, extra);
  }
  return {
    call: async (appId, method, params, dbBytes) => (await request("/call", { appId, method, params, dbBytes })).result,
    sizes: (appId) => request("/sizes", { appId }),
    erase: async (appId) => void (await request("/erase", { appId })),
    close() {},
  };
}
