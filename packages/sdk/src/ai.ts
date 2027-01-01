/** The AI API of 21ID for a signed-in student, in the OpenAI format. Needs the permission `ai:use`. */
import { Api21Error, RpcError, type Session } from "./server.ts";

const PUBLIC_URL = "https://app.21id.uz/api/v1/ai";
const env = (name: string) => globalThis.process?.env?.[name];

export type AiModel = "21id-fast" | "21id-smart";

export interface AiToolCall {
  id: string;
  type: "function";
  function: { name: string; /** JSON text. */ arguments: string };
}
export type AiContent = string | ({ type: "text"; text: string } | { type: "image_url"; /** A `data:` URL of a JPEG, PNG or WebP image. */ image_url: { url: string } })[];
export type AiMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: AiContent }
  | { role: "assistant"; content: string | null; tool_calls?: AiToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export interface AiRequest {
  /** Default `21id-fast`; an administrator allows `21id-smart`. */
  model?: AiModel;
  messages: AiMessage[];
  stream?: boolean;
  /** 1 to 4096, default 1024. */
  max_tokens?: number;
  stop?: string | string[];
  tools?: { type: "function"; function: { name: string; description?: string; parameters?: object; strict?: boolean } }[];
  /** `21id-smart` takes "auto" and "none" only. */
  tool_choice?: "auto" | "none" | "required" | { type: "function"; function: { name: string } };
  response_format?: { type: "text" } | { type: "json_object" } | { type: "json_schema"; json_schema: { name?: string; description?: string; schema: object; strict?: true } };
}

/** `content_filter`: the model refused. `length`: `max_tokens` was reached. */
export type AiFinish = "stop" | "length" | "tool_calls" | "content_filter";
export interface AiUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}
export interface AiAnswer {
  id: string;
  model: AiModel;
  choices: [{ index: 0; message: { role: "assistant"; content: string | null; tool_calls?: AiToolCall[] }; finish_reason: AiFinish }];
  usage: AiUsage;
}
export interface AiChunk {
  id: string;
  model: AiModel;
  choices: [{ index: 0; delta: { role?: "assistant"; content?: string; tool_calls?: { index: number; id?: string; type?: "function"; function: { name?: string; arguments: string } }[] }; finish_reason: AiFinish | null }];
  /** In the last part. */
  usage?: AiUsage;
}

export interface Ai {
  /** For any OpenAI library: `new OpenAI({ baseURL, apiKey })`. Server only: never send the key to a browser. */
  baseURL: string;
  apiKey: string;
  /** Sent with every call: the server key of an app hosted elsewhere. Empty on 21ID hosting. */
  defaultHeaders: Record<string, string>;
  chat(request: AiRequest & { stream: true }): Promise<AsyncGenerator<AiChunk, void>>;
  chat(request: AiRequest & { stream?: false }): Promise<AiAnswer>;
}

interface AiProblem {
  error?: { code?: string; message?: string };
  retry_after?: number;
}
const failure = (body: AiProblem | null, status: number, retryAfter?: number) =>
  new RpcError(body?.error?.code ?? "ai_unavailable", body?.error?.message ?? "AI is unavailable", status, retryAfter ?? body?.retry_after);

async function* parts(body: ReadableStream<Uint8Array>): AsyncGenerator<AiChunk, void> {
  let text = "";
  const decoder = new TextDecoder();
  for await (const bytes of body as unknown as AsyncIterable<Uint8Array>) {
    text += decoder.decode(bytes, { stream: true });
    const lines = text.split("\n");
    text = lines.pop()!;
    for (const line of lines) {
      if (!line.startsWith("data: ")) continue;
      if (line === "data: [DONE]") return;
      const part = JSON.parse(line.slice(6));
      if (part.error) throw failure(part, 503);
      yield part;
    }
  }
  throw failure(null, 503);
}

/**
 * AI for the signed-in student, from the app's server only: 21ID refuses a session on its own. An
 * app hosted elsewhere passes its server API key as `appKey`, or sets `TWENTYONE_APP_KEY`.
 * A visitor (`null`) is refused as `unauthenticated`. Errors are
 * `RpcError`s: `student_limit`, `app_budget` and `ai_budget` come with `retryAfter`.
 */
export function ai(me: Pick<Session, "token"> | null, options: { appKey?: string } = {}): Ai {
  if (!me) throw new Api21Error("unauthenticated", "Sign in first", 401);
  // An app that 21ID hosts asks its host, which knows the app by the token of its container.
  const hosted = env("TWENTYONE_AI_URL");
  const baseURL = hosted ?? PUBLIC_URL;
  const apiKey = hosted ? `${env("TWENTYONE_RPC_TOKEN")}.${me.token}` : me.token;
  const appKey = hosted ? undefined : (options.appKey ?? env("TWENTYONE_APP_KEY"));
  const defaultHeaders: Record<string, string> = appKey ? { "x-21id-app-key": appKey } : {};
  async function chat(request: AiRequest): Promise<any> {
    const response = await fetch(`${baseURL}/chat/completions`, {
      method: "POST",
      headers: { ...defaultHeaders, authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "21id-fast", ...request }),
      ...(hosted && { proxy: "" }),
    } as RequestInit);
    if (!response.ok) throw failure((await response.json().catch(() => null)) as AiProblem | null, response.status, Number(response.headers.get("retry-after")) || undefined);
    return request.stream ? parts(response.body!) : response.json();
  }
  return { baseURL, apiKey, defaultHeaders, chat };
}
