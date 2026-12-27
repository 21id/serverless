import { RpcError } from "./errors.ts";
import type { Runner } from "./supervisor.ts";

export function runnerClient(url: string, token: string): Runner {
  async function request(method: string, path: string, body?: unknown): Promise<any> {
    const response = await fetch(new URL(path, url), {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
      redirect: "error",
      proxy: "",
    });
    if (!response.ok) throw new RpcError(502, "runner_failed", `Runner answered ${response.status}`);
    return response.json();
  }
  return {
    start: (options) => request("POST", "/v1/start", options),
    stop: async (appId) => void (await request("POST", "/v1/stop", { appId })),
    list: async () => (await request("GET", "/v1/list")).items,
  };
}
