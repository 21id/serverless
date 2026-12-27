// Apps that are not listed are served only to their owner, managers and testers: web-app
// signs a short-lived token at launch, and the host keeps it in a cookie of that app.
import { createHmac } from "node:crypto";
import { sameSecret } from "./http.ts";

export const PREVIEW_PARAM = "21id_preview";
export const PREVIEW_COOKIE = "__Host-21id-preview";

/** `<expiry in seconds>.<signature>`; web-app's `preview_token` must produce the same. */
export function previewToken(secret: string, appId: string, expires: number): string {
  return `${expires}.${createHmac("sha256", secret).update(`21id-preview|${appId}|${expires}`).digest("base64url")}`;
}

/** Expiry of a genuine, unexpired token of this app, else 0. */
export function previewExpiry(secret: string, appId: string, token: string, nowMs: number): number {
  const expires = Number(/^(\d{1,12})\./.exec(token)?.[1] ?? 0);
  return expires * 1000 > nowMs && sameSecret(token, previewToken(secret, appId, expires)) ? expires : 0;
}
