import type { Compatibility } from "./compatibility.ts";
import { RpcError } from "./errors.ts";

export interface WebApp {
  url: string;
  fetch?: (request: Request) => Response | Promise<Response>;
}

export interface HostedApp {
  id: string;
  slug: string;
  status: "draft" | "pending" | "approved" | "rejected" | "suspended";
  hidden: boolean;
  /** Approved and visible: anyone may open it. Otherwise only insiders, by a preview token. */
  listed: boolean;
  /** Opaque id of the owner, for per-owner limits. */
  owner: string;
  domains: string[];
  /** Origin of an app that runs elsewhere: only its widgets are served here. */
  external?: string | null;
  /** Set by an administrator; absent or null fields keep the platform's defaults. */
  limits?: { db_mb?: number | null; containers?: number | null; reserved?: boolean } | null;
  /** Versions that hold an approved or submitted widget or device app: never removed. */
  pinned_deployments?: number[];
  /** Versions whose widgets students can see now. */
  widget_deployments?: number[];
  /** What web-app believes is live; absent when it does not know releases yet. */
  release?: ({ version: number } & Compatibility) | null;
}

export function webAppClient(webApp: WebApp, token: string) {
  const send = webApp.fetch ?? fetch;
  async function request(path: string, body?: unknown): Promise<any> {
    let response: Response;
    try {
      response = await send(
        new Request(new URL("/api/internal/mini" + path, webApp.url), {
          method: body === undefined ? "GET" : "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
          redirect: "manual",
          signal: AbortSignal.timeout(8000),
        }),
      );
    } catch {
      throw new RpcError(502, "upstream_unavailable", "21ID is unavailable");
    }
    if (response.status === 204) return null;
    const data = (await response.json().catch(() => null)) as any;
    if (response.ok && data !== null) return data;
    // web-app answers {code, detail: "text"}; FastAPI's plain shape nests the object under detail.
    const problem = typeof data?.detail === "object" && data.detail ? data.detail : (data?.error ?? data);
    // Our own runtime token being refused is our fault, not the caller's.
    const status = response.status >= 400 && response.status < 500 ? response.status : 502;
    const retry = problem?.retry_after;
    const limit = problem?.limit;
    throw new RpcError(
      status,
      typeof problem?.code === "string" ? problem.code : "upstream_error",
      typeof problem?.message === "string" ? problem.message : typeof problem?.detail === "string" ? problem.detail : "21ID refused the request",
      { ...(typeof retry === "number" && { retry_after: retry }), ...(typeof limit === "string" && { limit }) },
    );
  }
  return {
    /** A call of the AI API with its answer as it comes; the caller ends it. */
    ai(path: string, appId: string, session: string, version: string | null, body: Uint8Array<ArrayBuffer> | undefined, signal: AbortSignal): Promise<Response> {
      // Nothing here comes from the app's headers: the id is the one of its container's token.
      const headers = new Headers({ authorization: `Bearer ${token}`, "x-21id-app": appId, "x-21id-session": session, "content-type": "application/json" });
      if (version) headers.set("21id-version", version);
      return Promise.resolve(send(new Request(new URL("/api/internal/mini/ai/" + path, webApp.url), { method: body ? "POST" : "GET", headers, body, redirect: "manual", signal })));
    },
    apps: async (): Promise<HostedApp[]> => (await request("/apps")).items,
    /** The database is nearly full: web-app tells the owner. */
    quota: (body: { app_id: string; used_bytes: number; limit_bytes: number }) => request("/quota", body),
    authorize: (access_token: string, app_id: string, action: string): Promise<{ allowed: boolean; user_id: string }> =>
      request("/authorize", { access_token, app_id, action }),
    widgets: (body: { app_id: string; deployment: number; widgets: object[] }) => request("/widgets", body),
    release: (body: { app_id: string; version: number } & Required<Compatibility>) => request("/release", body),
    /** Nicknames of the people who deployed, by id. */
    people: async (app_id: string, user_ids: string[]): Promise<Record<string, string>> => (await request("/people", { app_id, user_ids })).items ?? {},
    session: (body: { app_id: string; launch_data?: string; access_token?: string }) => request("/session", body),
    call: (body: { app_id: string; session: string | null; api: string; method: string; params: unknown }) => request("/call", body),
    apiLogs: (appId: string) => request(`/api-logs?app_id=${encodeURIComponent(appId)}`),
  };
}
