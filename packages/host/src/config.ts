// Environment of the host service, with the checks that stop an unsafe production start.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { isPublicAddress } from "./egress.ts";
import { PORTAL_ORIGIN } from "./static.ts";

export type Env = Record<string, string | undefined>;

export function strongSecret(env: Env, name: string, production: boolean): string {
  const value = env[name] ?? "";
  if (!value) throw new Error(`${name} is required`);
  if (production && (value.length < 32 || new Set(value).size < 12 || /change|example|secret|password|dev|test/i.test(value))) {
    throw new Error(`${name} is weak: use 'openssl rand -hex 32'`);
  }
  return value;
}

export async function hostConfig(env: Env, resolve = async (host: string) => (await lookup(host, { all: true })).map((a) => a.address)) {
  const production = env.NODE_ENV !== "development";
  const required = (name: string) => {
    const value = env[name];
    if (!value) throw new Error(`${name} is required`);
    return value;
  };
  const key = strongSecret(env, "SECRETS_KEY", false);
  const secretKey = Buffer.from(key, "base64");
  if (secretKey.length !== 32) throw new Error("SECRETS_KEY must be 32 bytes in base64: 'openssl rand -base64 32'");
  if (production && new Set(secretKey).size < 12) throw new Error("SECRETS_KEY is weak: use 'openssl rand -base64 32'");
  const runtimeToken = strongSecret(env, "MINI_RUNTIME_TOKEN", production);
  const runnerToken = strongSecret(env, "RUNNER_TOKEN", production);
  if (production && runnerToken === runtimeToken) throw new Error("RUNNER_TOKEN must differ from MINI_RUNTIME_TOKEN");
  const internalToken = strongSecret(env, "HOST_INTERNAL_TOKEN", production);
  if (production && (internalToken === runtimeToken || internalToken === runnerToken)) {
    throw new Error("HOST_INTERNAL_TOKEN must differ from the other tokens");
  }
  const portalOrigin = env.PORTAL_ORIGIN || PORTAL_ORIGIN;
  // It is written into a header, so it must be exactly an origin.
  if (!URL.canParse(portalOrigin) || new URL(portalOrigin).origin !== portalOrigin || !/^https?:/.test(portalOrigin)) {
    throw new Error("PORTAL_ORIGIN must be an origin such as https://app.21id.uz");
  }
  if (production && !portalOrigin.startsWith("https:")) throw new Error("PORTAL_ORIGIN must use https");
  const runnerUrl = required("RUNNER_URL");
  const egressBlock = (env.EGRESS_BLOCK ?? "").split(",").map((v) => v.trim()).filter(Boolean);
  if (production) {
    if (!egressBlock.length) throw new Error("EGRESS_BLOCK is required: list this server's public addresses");
    const host = new URL(runnerUrl).hostname.replace(/^\[|\]$/g, "");
    const addresses = isIP(host) ? [host] : await resolve(host);
    if (!addresses.length || addresses.some((a) => isPublicAddress(a))) {
      throw new Error("RUNNER_URL must point to a private address; the runner must never be public");
    }
  }
  return {
    dataDir: env.DATA_DIR || "/data",
    secretKey,
    runtimeToken,
    internalToken,
    runnerToken,
    runnerUrl,
    webApp: { url: required("WEB_APP_URL") },
    portalOrigin,
    appsDomain: env.APPS_DOMAIN || "21app.uz",
    deployHost: env.DEPLOY_HOST || undefined,
    maxRunning: Number(env.MAX_RUNNING) || 5,
    egressBlock,
  };
}
