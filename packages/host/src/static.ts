import { statSync } from "node:fs";
import { join } from "node:path";

export const PORTAL_ORIGIN = "https://app.21id.uz";
export const DOCS_ORIGIN = "https://docs.21id.uz";

/** Headers of every page we serve: only the portal and Telegram may frame an app. */
export function staticHeaders(portalOrigin: string) {
  return {
    "content-security-policy": `object-src 'none'; base-uri 'none'; frame-ancestors 'self' ${portalOrigin} https://web.telegram.org`,
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  };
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
