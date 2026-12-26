import { chmod, mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { CliError, DEFAULT_ORIGINS, type Context, type Origins } from "./context.ts";

export const CLIENT_ID = "21id-cli";
export const SCOPE = "openid profile offline_access apps:manage";

export interface Tokens extends Origins {
  access_token: string;
  refresh_token?: string;
  expires_at: number;
}

export function configDir(env: Context["env"]): string {
  if (env.TWENTYONE_CONFIG_DIR) return env.TWENTYONE_CONFIG_DIR;
  const base = process.platform === "win32" ? env.APPDATA : (env.XDG_CONFIG_HOME ?? (env.HOME && join(env.HOME, ".config")));
  if (!base) throw new CliError("no_config_dir", "Cannot find your config directory", "Set TWENTYONE_CONFIG_DIR");
  return join(base, "21id");
}
export const tokenPath = (env: Context["env"]) => join(configDir(env), "token.json");

/** The file is created private, then moved into place, so it is never readable by others. */
async function save(context: Context, tokens: Tokens): Promise<void> {
  const dir = configDir(context.env);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const temporary = join(dir, `token.${process.pid}.tmp`);
  await rm(temporary, { force: true });
  await Bun.write(temporary, JSON.stringify(tokens), { mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, tokenPath(context.env));
}

async function load(context: Context): Promise<Tokens | null> {
  const file = Bun.file(tokenPath(context.env));
  if (!(await file.exists())) return null;
  const tokens = (await file.json().catch(() => null)) as Tokens | null;
  return tokens?.issuer && tokens.api && tokens.deploy ? tokens : null;
}

/** The origins chosen at login, or 21ID's own. */
export async function origins(context: Context): Promise<Origins> {
  const { issuer, api, deploy } = (await load(context)) ?? DEFAULT_ORIGINS;
  return { issuer, api, deploy };
}

/** An origin given as a login flag. Plain http only for this computer. */
export function parseOrigin(value: string): string {
  const url = URL.canParse(value) ? new URL(value) : null;
  const local = url?.hostname === "localhost" || url?.hostname === "127.0.0.1";
  if (!url || (url.protocol !== "https:" && !(local && url.protocol === "http:")))
    throw new CliError("invalid_origin", `"${value}" must be an https address`);
  return url.origin;
}

async function request(context: Context, issuer: string, path: string, form: Record<string, string>) {
  const url = new URL(path, issuer);
  const response = await context.fetch(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(form).toString(),
  });
  const body = (await response.json().catch(() => ({}))) as Record<string, any>;
  return { ok: response.ok, status: response.status, body };
}

const tokensFrom = ({ issuer, api, deploy }: Origins, body: Record<string, any>, previous?: Tokens): Tokens => ({
  issuer,
  api,
  deploy,
  access_token: body.access_token,
  refresh_token: body.refresh_token ?? previous?.refresh_token,
  expires_at: Math.floor(Date.now() / 1000) + Number(body.expires_in ?? 300),
});

/** OAuth 2.0 device authorisation grant (RFC 8628). */
export async function login(context: Context, options: { open?: boolean; origins?: Origins } = {}): Promise<Tokens> {
  const target = options.origins ?? DEFAULT_ORIGINS;
  const start = await request(context, target.issuer, "/oauth2/device/auth", { client_id: CLIENT_ID, scope: SCOPE });
  if (!start.ok) throw new CliError("login_failed", `Sign-in could not start (${start.status})`);
  const { device_code, user_code, verification_uri, verification_uri_complete, expires_in } = start.body;
  const address: string = verification_uri_complete ?? verification_uri;
  // Progress goes to stderr so that --json output stays clean.
  context.err(`Open ${address}\nand confirm the code ${user_code}. Only continue if you started this login yourself.`);
  if (options.open !== false && context.interactive && address.startsWith("https://")) context.openBrowser(address);

  let interval = Number(start.body.interval ?? 5);
  for (let waited = 0; waited < Number(expires_in ?? 120); waited += interval) {
    await context.sleep(interval * 1000);
    const poll = await request(context, target.issuer, "/oauth2/token", {
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      client_id: CLIENT_ID,
      device_code,
    });
    if (poll.ok) {
      const tokens = tokensFrom(target, poll.body);
      await save(context, tokens);
      return tokens;
    }
    const error = poll.body.error;
    if (error === "slow_down") interval += 5;
    else if (error === "access_denied") throw new CliError("login_denied", "Sign-in was refused");
    else if (error === "expired_token") break;
    else if (error !== "authorization_pending") throw new CliError("login_failed", `Sign-in failed: ${error ?? poll.status}`);
  }
  throw new CliError("login_expired", "The code expired before it was confirmed", "Run `21id login` again");
}

export async function logout(context: Context): Promise<void> {
  const tokens = await load(context);
  if (tokens?.refresh_token)
    await request(context, tokens.issuer, "/oauth2/revoke", { client_id: CLIENT_ID, token: tokens.refresh_token }).catch(() =>
      context.err("Could not reach 21ID to revoke the token; it was removed from this computer only."),
    );
  await rm(tokenPath(context.env), { force: true });
}

async function refresh(context: Context, tokens: Tokens): Promise<Tokens> {
  const expired = new CliError("session_expired", "Your login expired", "Run `21id login`");
  if (!tokens.refresh_token) throw expired;
  const response = await request(context, tokens.issuer, "/oauth2/token", {
    grant_type: "refresh_token",
    client_id: CLIENT_ID,
    refresh_token: tokens.refresh_token,
  });
  if (!response.ok) {
    if (response.body.error !== "invalid_grant") throw new CliError("refresh_failed", `21ID answered ${response.status}`);
    await rm(tokenPath(context.env), { force: true });
    throw expired;
  }
  const next = tokensFrom(tokens, response.body, tokens);
  await save(context, next);
  return next;
}

/**
 * Authorised call. Refreshes an old token, and when the server asks for a fresh
 * sign-in (428) logs in again and repeats the request once.
 */
export async function authorized(context: Context, url: string | URL, init: RequestInit = {}): Promise<Response> {
  let tokens = await load(context);
  if (!tokens) throw new CliError("not_logged_in", "You are not logged in", "Run `21id login`");
  const target = new URL(url).origin;
  if (![tokens.issuer, tokens.api, tokens.deploy].some((allowed) => new URL(allowed).origin === target))
    throw new CliError("origin_mismatch", `Your login is not for ${target}`, "Run `21id login` with the flags for it");
  if (tokens.expires_at - 30 <= Date.now() / 1000) tokens = await refresh(context, tokens);
  const send = () => {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${tokens!.access_token}`);
    return context.fetch(url, { ...init, headers, redirect: "error" });
  };
  let response = await send();
  if (response.status === 401) {
    tokens = await refresh(context, tokens);
    response = await send();
  }
  if (response.status === 428) {
    if (!context.interactive) throw new CliError("fresh_login_required", "This action needs a fresh sign-in", "Run `21id login`, then retry");
    context.err("This action needs a fresh sign-in.");
    tokens = await login(context, { origins: tokens });
    response = await send();
  }
  return response;
}

/** JSON of an authorised call, with the server's error turned into a `CliError`. */
export async function call<T = any>(context: Context, url: string | URL, init: RequestInit = {}): Promise<T> {
  const response = await authorized(context, url, init);
  if (response.status === 204) return undefined as T;
  const body = (await response.json().catch(() => null)) as any;
  if (!response.ok) {
    const error = body?.error ?? body;
    throw new CliError(error?.code ?? `http_${response.status}`, error?.message ?? `Request failed (${response.status})`);
  }
  return body as T;
}
