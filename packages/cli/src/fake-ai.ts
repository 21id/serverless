/** The AI API in `21id dev`: no model and no network, only answers of the right shape. */

const PARAMETERS = new Set(["model", "messages", "stream", "max_tokens", "temperature", "stop", "tools", "tool_choice", "response_format"]);

const problem = (status: number, code: string, message: string, param: string | null = null) =>
  Response.json({ code, message, detail: message, error: { message, type: "invalid_request_error", code, param } }, { status });

/** The smallest value a JSON schema allows, as far as a fake needs. */
function sample(schema: any, depth = 0): unknown {
  if (!schema || typeof schema !== "object" || depth > 8) return null;
  if ("const" in schema) return schema.const;
  if (Array.isArray(schema.enum)) return schema.enum[0];
  if (Array.isArray(schema.anyOf)) return sample(schema.anyOf[0], depth + 1);
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (type === "object") return Object.fromEntries(Object.entries(schema.properties ?? {}).map(([key, value]) => [key, sample(value, depth + 1)]));
  if (type === "array") return schema.items ? [sample(schema.items, depth + 1)] : [];
  if (type === "number" || type === "integer") return 1;
  if (type === "boolean") return true;
  return type === "null" ? null : "example";
}

/** A session without the proof of the app's server, as 21ID refuses it. */
export const serverOnly = () => problem(403, "server_only", "Call the AI API from the app's server");

/** Answers one call. `allowed`: the signed-in student gave the app `ai:use`. */
export async function fakeAi(request: Request, path: string, signedIn: boolean, allowed: boolean): Promise<Response> {
  if (!signedIn) return problem(401, "invalid_session", "The session has ended");
  if (!allowed) return problem(403, "insufficient_scope", 'Permission ai:use is required: add it to "scopes" in 21id.json');
  if (path === "models") return Response.json({ object: "list", data: [{ id: "21id-fast", object: "model", created: 0, owned_by: "21id" }] });
  const body = (await request.json().catch(() => null)) as any;
  if (!body || typeof body !== "object") return problem(400, "invalid_request", "The body is not JSON");
  for (const [name, value] of Object.entries(body))
    if (value !== null && !PARAMETERS.has(name)) return problem(400, "unsupported_parameter", `\`${name}\` is not supported. Leave it out.`, name);
  if (body.temperature !== undefined && body.temperature !== 1)
    return problem(400, "unsupported_parameter", "`temperature` is not supported. Leave it out: this model always uses 1.", "temperature");
  if (body.model !== "21id-fast" && body.model !== "21id-smart") return problem(403, "model_not_allowed", "This app may not use this model", "model");
  const last = Array.isArray(body.messages) ? body.messages.at(-1) : undefined;
  if (last?.role !== "user" && last?.role !== "tool") return problem(400, "invalid_request", "`messages`: the last message must be from user or tool", "messages");

  // A forced tool is called; otherwise the fake says something, as the model may.
  const tool = last.role === "user" && body.tool_choice && !["auto", "none"].includes(body.tool_choice) ? (body.tools?.find((t: any) => t.function?.name === body.tool_choice.function?.name) ?? body.tools?.[0]) : undefined;
  const form = body.response_format;
  const text = form?.type === "json_schema" ? JSON.stringify(sample(form.json_schema?.schema)) : form?.type === "json_object" ? "{}" : "This is a made-up answer of 21id dev. The real model answers after you deploy.";
  const call = tool && { id: "toolu_dev", type: "function", function: { name: tool.function.name, arguments: JSON.stringify(sample(tool.function.parameters) ?? {}) } };
  const finish = call ? "tool_calls" : "stop";
  const usage = { prompt_tokens: 12, completion_tokens: 16, total_tokens: 28 };
  const head = { id: "chatcmpl-dev", created: Math.floor(Date.now() / 1000), model: body.model };
  if (!body.stream) {
    const message = { role: "assistant", content: call ? null : text, ...(call && { tool_calls: [call] }) };
    return Response.json({ ...head, object: "chat.completion", choices: [{ index: 0, message, finish_reason: finish }], usage });
  }
  const deltas: object[] = [{ role: "assistant", content: "" }, ...(call ? [{ tool_calls: [{ index: 0, ...call }] }] : text.match(/\S+\s*/g)!.map((content) => ({ content })))];
  const events = new ReadableStream({
    async start(controller) {
      const send = (data: string) => controller.enqueue(new TextEncoder().encode(`data: ${data}\n\n`));
      const chunk = (delta: object, finish_reason: string | null, extra = {}) => send(JSON.stringify({ ...head, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }], ...extra }));
      try {
        for (const delta of deltas) {
          chunk(delta, null);
          await Bun.sleep(20);
        }
        chunk({}, finish, { usage });
        send("[DONE]");
        controller.close();
      } catch {
        // The app stopped listening.
      }
    },
  });
  return new Response(events, { headers: { "content-type": "text/event-stream" } });
}
