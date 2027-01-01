import { chmod, mkdir, rename, rm } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { CliError, DEFAULT_ORIGINS, type Context, type Origins } from "./context.ts";

const CLIENT_ID = "21id-cli";
export const SCOPE = "openid profile offline_access apps:manage";

interface Tokens extends Origins {
  access_token: string;
  refresh_token?: string;
  /** What 21ID granted, space separated. */
  scope?: string;
  expires_at: number;
  /** The refresh token is in the system keychain, not in this file. */
  keychain?: boolean;
}

function configDir(env: Context["env"]): string {
  if (env.TWENTYONE_CONFIG_DIR) return env.TWENTYONE_CONFIG_DIR;
  const base = process.platform === "win32" ? env.APPDATA : (env.XDG_CONFIG_HOME ?? (env.HOME && join(env.HOME, ".config")));
  if (!base) throw new CliError("no_config_dir", "Cannot find your config directory", "Set TWENTYONE_CONFIG_DIR");
  return join(base, "21id");
}
const tokenPath = (env: Context["env"]) => join(configDir(env), "token.json");

/** The file is created private, then moved into place, so it is never readable by others. */
async function save(context: Context, tokens: Tokens): Promise<void> {
  const dir = configDir(context.env);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
  const temporary = join(dir, `token.${process.pid}.tmp`);
  await rm(temporary, { force: true });
  let stored: Tokens = { ...tokens, keychain: undefined };
  if (tokens.refresh_token && (await context.keychain?.set(dir, tokens.refresh_token))) {
    const { refresh_token: __, ...rest } = stored;
    stored = { ...rest, keychain: true };
  }
  await Bun.write(temporary, JSON.stringify(stored), { mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, tokenPath(context.env));
}

async function load(context: Context): Promise<Tokens | null> {
  const file = Bun.file(tokenPath(context.env));
  if (!(await file.exists())) return null;
  const tokens = (await file.json().catch(() => null)) as Tokens | null;
  if (!tokens?.issuer || !tokens.api || !tokens.deploy) return null;
  if (tokens.keychain) tokens.refresh_token = (await context.keychain?.get(configDir(context.env))) ?? undefined;
  return tokens;
}

async function forget(context: Context) {
  await context.keychain?.delete(configDir(context.env));
  await rm(tokenPath(context.env), { force: true });
}

/** Whether a token is stored. It may still have expired. */
export const signedIn = async (context: Context) => (await load(context)) !== null;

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
    signal: AbortSignal.timeout(10_000),
  });
  const body = (await response.json().catch(() => ({}))) as Record<string, any>;
  return { ok: response.ok, status: response.status, body };
}

const ACCEPT_MANAGE = 'Run `21id login` and accept "Manage your apps" on the sign-in screen';

const tokensFrom = ({ issuer, api, deploy }: Origins, body: Record<string, any>, previous?: Tokens): Tokens => ({
  issuer,
  api,
  deploy,
  access_token: body.access_token,
  refresh_token: body.refresh_token ?? previous?.refresh_token,
  scope: body.scope ?? previous?.scope,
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

  context.progress("Waiting for you to confirm");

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
      await register(context, tokens);
      if (tokens.scope !== undefined && !tokens.scope.split(" ").includes("apps:manage"))
        context.err(`This login cannot manage your apps, so deploy and the other app commands will be refused.\n${ACCEPT_MANAGE}.`);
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

const csrf = { "content-type": "application/json", "x-21id": "1" };

/** So that the security page can tell this computer's login from the others. Never fails a login. */
async function register(context: Context, tokens: Tokens): Promise<void> {
  await context
    .fetch(new URL("/api/me/reauth/cli/register", tokens.api), {
      method: "POST",
      headers: { ...csrf, authorization: `Bearer ${tokens.access_token}` },
      body: JSON.stringify({ name: hostname().slice(0, 64) || "computer" }),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    })
    .catch(() => {});
}

/** One tap in Telegram for an action the server will not do on the sign-in alone. */
async function confirm(context: Context, tokens: Tokens, action: string): Promise<void> {
  const post = async (path: string, body: object) => {
    const response = await context.fetch(new URL(`/api/me/reauth/cli/telegram/${path}`, tokens.api), {
      method: "POST",
      headers: { ...csrf, authorization: `Bearer ${tokens.access_token}` },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    const answer = (await response.json().catch(() => null)) as any;
    if (!response.ok)
      throw new CliError(answer?.code ?? "confirmation_failed", answer?.message ?? `Could not ask for confirmation (${response.status})`);
    return answer;
  };
  const { id, number } = await post("start", { action });
  context.err(`Approve in Telegram: tap the number ${number}.`);
  context.progress("Waiting for you to confirm");
  for (let waited = 0; waited < 120; waited += 2) {
    await context.sleep(2000);
    const { state } = await post("status", { id, action });
    if (state === "approved") return;
    if (state !== "pending") break;
  }
  throw new CliError("not_confirmed", "The action was not confirmed in Telegram", "Run the command again");
}

/**
 * Revokes what 21ID issued, then removes the file. The file goes even when 21ID cannot be told:
 * the answer says so, and for a login without ongoing access, until when it may still work.
 */
export async function logout(context: Context): Promise<{ revoked: boolean; validUntil?: string }> {
  const tokens = await load(context);
  let revoked = true;
  for (const token of [tokens?.refresh_token, tokens?.access_token]) {
    if (!token) continue;
    revoked = await request(context, tokens!.issuer, "/oauth2/revoke", { client_id: CLIENT_ID, token }).then(
      (response) => response.ok,
      () => false,
    );
    if (!revoked) break;
  }
  await forget(context);
  if (revoked || !tokens) return { revoked: true };
  const left = tokens.expires_at - Math.floor(Date.now() / 1000);
  // Nothing that can still be used was left behind.
  if (!tokens.refresh_token && left <= 0) return { revoked: true };
  // 21ID's lifetime of a refresh token (auth-api/hydra/hydra.yml).
  const lasts = tokens.refresh_token ? "up to 30 days" : `for up to ${Math.ceil(left / 60)} more minutes`;
  context.err(
    `21ID could not be told to revoke this login. The token was removed from this computer, but a copy of it would keep working ${lasts}.\n` +
      'To end it now, use "End all sessions" in the security settings of 21ID.',
  );
  return tokens.refresh_token ? { revoked: false } : { revoked: false, validUntil: new Date(tokens.expires_at * 1000).toISOString() };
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
    await forget(context);
    throw expired;
  }
  const next = tokensFrom(tokens, response.body, tokens);
  await save(context, next);
  return next;
}

/** The server's error code and fields, from a copy of the response. */
async function problem(response: Response): Promise<{ code?: string; action?: string }> {
  const body = (await response.clone().json().catch(() => null)) as any;
  return (body?.error ?? body?.detail ?? body) || {};
}

/**
 * Authorised call. Refreshes an old token. When the server asks for a proof (428), it signs
 * in again or asks for a tap in Telegram, each at most once, and repeats the request. In a
 * script it says what to do and stops.
 */
export async function authorized(context: Context, url: string | URL, init: RequestInit = {}): Promise<Response> {
  let tokens = await load(context);
  if (!tokens) throw new CliError("not_logged_in", "You are not logged in", "Run `21id login`");
  const target = new URL(url).origin;
  if (![tokens.issuer, tokens.api, tokens.deploy].some((allowed) => new URL(allowed).origin === target))
    throw new CliError("origin_mismatch", `Your login is not for ${target}`, "Run `21id login` with the flags for it");
  // A token that can be renewed is renewed a little early; without ongoing access it is used to the end.
  if (tokens.expires_at - (tokens.refresh_token ? 30 : 0) <= Date.now() / 1000) tokens = await refresh(context, tokens);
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
  let signedIn = false;
  let tapped = false;
  while (response.status === 428) {
    const { code, action } = await problem(response);
    if (code === "confirmation_required" && !tapped) {
      if (!context.interactive)
        throw new CliError("confirmation_required", "This action needs a tap in Telegram", "Run the command in a terminal");
      tapped = true;
      await confirm(context, tokens, action ?? "secrets");
    } else if (code !== "confirmation_required" && !signedIn) {
      if (!context.interactive) throw new CliError("fresh_login_required", "This action needs a fresh sign-in", "Run `21id login`, then retry");
      context.err("This action needs a fresh sign-in.");
      signedIn = true;
      tokens = await login(context, { origins: tokens });
    } else break;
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
    // The login is good but lacks a permission: signing in again by ourselves would only repeat it.
    if (response.status === 403 && error?.code === "insufficient_scope")
      throw new CliError("insufficient_scope", "This login is not allowed to manage your apps", ACCEPT_MANAGE);
    throw new CliError(error?.code ?? `http_${response.status}`, error?.message ?? `Request failed (${response.status})`);
  }
  return body as T;
}
