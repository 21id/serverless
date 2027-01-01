import { afterAll, beforeEach, expect, test } from "bun:test";
import { ai, RpcError } from "../src/server.ts";

const me = { token: "21mini_abc", user: {} as never };
let seen: { path: string; auth: string | null; body: any }[] = [];
let answer: () => Response;
const server = Bun.serve({
  port: 0,
  async fetch(request) {
    seen.push({ path: new URL(request.url).pathname, auth: request.headers.get("authorization"), body: await request.json() });
    return answer();
  },
});
const names = ["TWENTYONE_AI_URL", "TWENTYONE_RPC_TOKEN"] as const;
const before = names.map((name) => process.env[name]);
beforeEach(() => {
  seen = [];
  process.env.TWENTYONE_AI_URL = `http://127.0.0.1:${server.port}/ai`;
  process.env.TWENTYONE_RPC_TOKEN = "container";
});
afterAll(() => {
  server.stop(true);
  names.forEach((name, i) => (before[i] === undefined ? delete process.env[name] : (process.env[name] = before[i])));
});
const sse = (...parts: string[]) => new Response(parts.map((p) => `data: ${p}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
const ask = { messages: [{ role: "user" as const, content: "Hi" }] };

test("a visitor is refused without a call", () => {
  expect(() => ai(null)).toThrow(RpcError);
  try {
    ai(null);
  } catch (error) {
    expect(error).toMatchObject({ code: "unauthenticated", status: 401 });
  }
});

test("a hosted app asks its host, an app elsewhere the public address", () => {
  expect(ai(me)).toMatchObject({ baseURL: process.env.TWENTYONE_AI_URL, apiKey: "container.21mini_abc" });
  delete process.env.TWENTYONE_AI_URL;
  expect(ai(me)).toMatchObject({ baseURL: "https://app.21id.uz/api/v1/ai", apiKey: "21mini_abc", defaultHeaders: {} });
  expect(ai(me, { appKey: "<APP_KEY>" }).defaultHeaders).toEqual({ "x-21id-app-key": "<APP_KEY>" });
  process.env.TWENTYONE_APP_KEY = "<ENV_KEY>";
  try {
    expect(ai(me).defaultHeaders).toEqual({ "x-21id-app-key": "<ENV_KEY>" });
    // The host proves a hosted app: no key is sent.
    process.env.TWENTYONE_AI_URL = "http://host/ai";
    expect(ai(me).defaultHeaders).toEqual({});
  } finally {
    delete process.env.TWENTYONE_APP_KEY;
  }
});

test("chat answers, streams and reports refusals", async () => {
  answer = () => Response.json({ choices: [{ message: { content: "Hello" } }] });
  expect((await ai(me).chat(ask)).choices[0].message.content).toBe("Hello");
  expect(seen[0]).toEqual({ path: "/ai/chat/completions", auth: `Bearer ${ai(me).apiKey}`, body: { model: "21id-fast", ...ask } });

  const part = (content: string) => JSON.stringify({ choices: [{ delta: { content } }] });
  answer = () => sse(part("При"), part("вет"), "[DONE]");
  let text = "";
  for await (const chunk of await ai(me).chat({ ...ask, stream: true })) text += chunk.choices[0].delta.content;
  expect(text).toBe("Привет");

  for (const end of [() => sse(part("a"), JSON.stringify({ error: { code: "ai_unavailable", message: "AI is unavailable" } })), () => sse(part("a"))]) {
    answer = end;
    const read = async () => {
      for await (const _ of await ai(me).chat({ ...ask, stream: true }));
    };
    await expect(read()).rejects.toMatchObject({ code: "ai_unavailable" });
  }
  answer = () => Response.json({ error: { code: "student_limit", message: "No more today" } }, { status: 429, headers: { "retry-after": "60" } });
  await expect(ai(me).chat(ask)).rejects.toMatchObject({ code: "student_limit", status: 429, retryAfter: 60 });
  // A proxy on the way answers in its own words.
  answer = () => new Response("<html>Bad gateway</html>", { status: 502 });
  await expect(ai(me).chat(ask)).rejects.toMatchObject({ code: "ai_unavailable", status: 502 });
});
