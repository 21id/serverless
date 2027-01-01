import { timingSafeEqual } from "node:crypto";
import { RpcError } from "./errors.ts";

export function sameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Read a body fully, refusing it as soon as it passes `limit`. */
export async function readLimited(message: Request | Response, limit: number): Promise<Uint8Array<ArrayBuffer>> {
  const tooLarge = () => new RpcError(413, "too_large", "The body is too large");
  if (Number(message.headers.get("content-length") ?? 0) > limit) throw tooLarge();
  if (!message.body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of message.body as ReadableStream<Uint8Array>) {
    size += chunk.length;
    if (size > limit) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function readJsonBody(request: Request, limit: number): Promise<Record<string, unknown>> {
  const raw = await readLimited(request, limit);
  if (!raw.length) return {};
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(raw).toString("utf8"));
  } catch {
    throw new RpcError(400, "invalid_json", "The body is not JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new RpcError(400, "invalid_json", "The body must be an object");
  }
  return value as Record<string, unknown>;
}

export function bearer(request: Request): string {
  const header = request.headers.get("authorization") ?? "";
  return header.startsWith("Bearer ") ? header.slice(7) : "";
}

const HOP = /^(connection|keep-alive|proxy-.*|te|trailer|transfer-encoding|upgrade|content-length|expect|host|forwarded|x-forwarded-.*|x-real-ip|x-21id-.*)$/i;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The anonymous id a page sends with its calls. The browser chooses it, so it proves nothing. */
export function visitorId(source: Headers): string | null {
  const id = source.get("x-21id-visitor");
  return id && UUID.test(id) ? id.toLowerCase() : null;
}

/** Drop hop-by-hop headers, those named by Connection, and anything that claims to be from us. */
export function forwardHeaders(source: Headers): Headers {
  const named = new Set(
    (source.get("connection") ?? "")
      .split(",")
      .map((v) => v.trim().toLowerCase())
      .filter(Boolean),
  );
  const headers = new Headers();
  for (const [name, value] of source) {
    if (!HOP.test(name) && !named.has(name)) headers.append(name, value);
  }
  return headers;
}
