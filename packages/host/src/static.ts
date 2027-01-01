import { statSync } from "node:fs";
import { join } from "node:path";

export const PORTAL_ORIGIN = "https://app.21id.uz";
export const DOCS_ORIGIN = "https://docs.21id.uz";
/** Telegram in a browser, every edition: the portal runs inside it, and so does what it frames. */
export const TELEGRAM_ORIGINS = ["web", "webk", "webz"].map((name) => `https://${name}.telegram.org`);

/** Headers of every page we serve: only the portal and Telegram may frame an app. */
export function staticHeaders(portalOrigin: string) {
  return {
    "content-security-policy": `object-src 'none'; base-uri 'none'; frame-ancestors 'self' ${portalOrigin} ${TELEGRAM_ORIGINS.join(" ")}`,
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  };
}

/**
 * Passes a stream on as it arrives, up to `limit` bytes. `end` runs once, when it is over for any
 * reason: finished, failed, too long, or the reader left.
 */
export function passOn(source: ReadableStream<Uint8Array>, limit: number, end: () => void): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let size = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (!done && (size += value.length) <= limit) return controller.enqueue(value);
        if (done) controller.close();
        else controller.error(new Error("The answer is too large"));
      } catch (error) {
        controller.error(error);
      }
      end();
    },
    cancel() {
      end();
    },
  });
}

/** Shown instead of an error while an app is coming up; it reloads itself inside the frame. */
export function retryPage(headers: Record<string, string>): Response {
  return new Response('<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="2"><title>Starting</title><p>Starting…</p>', {
    status: 503,
    headers: { ...headers, "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "retry-after": "2" },
  });
}

function isFile(path: string) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** A file of the live version, with index.html as the fallback for page routes. */
export function serveStatic(versionDir: string, request: Request, pathname: string, headers: Record<string, string>): Response {
  const missing = new Response("Not found", { status: 404, headers });
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405, headers });
  }
  let path: string;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    return missing;
  }
  const parts = path.split("/").filter(Boolean);
  if (path.includes("\0") || path.includes("\\") || parts.some((p) => p === "." || p === "..")) return missing;
  const root = join(versionDir, "public");
  let file = join(root, ...parts);
  if (!isFile(file)) file = join(file, "index.html");
  if (!isFile(file)) {
    if (/\.[^/]*$/.test(path) || !request.headers.get("accept")?.includes("text/html")) return missing;
    file = join(root, "index.html");
    if (!isFile(file)) return missing;
  }
  return new Response(Bun.file(file), {
    headers: { ...headers, "cache-control": file.endsWith(".html") ? "no-cache" : "public, max-age=300" },
  });
}
