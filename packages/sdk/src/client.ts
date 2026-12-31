/** Browser side of a 21ID mini-app: launch handshake inside 21ID, OAuth with PKCE on the app's own domain. */

const PORTAL = "https://app.21id.uz";
const ISSUER = "https://auth.21id.uz";
const SESSION_PATH = "/api/21id/session";
const PKCE_KEY = "21id:pkce";

export type Theme = "light" | "dark";
export interface Launch {
  /** Signed launch data: verify it on your server, never trust it in the browser. */
  data: string;
  theme: Theme;
  lang: string;
  safeArea: { top: number; right: number; bottom: number; left: number };
}
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** `21id dev` marks the page so that its local portal is trusted instead of 21ID. */
function devPortal(): string | null {
  return globalThis.document?.querySelector('meta[name="21id-dev-portal"]')?.getAttribute("content") ?? null;
}
const portal = () => devPortal() ?? PORTAL;
const framed = () => typeof window !== "undefined" && window.parent !== window;
const post = (message: object) => {
  if (framed()) window.parent.postMessage(message, portal());
};

let current: Launch | null = null;

/** Theme given by 21ID, or the system preference outside it. */
export function theme(): Theme {
  return current?.theme ?? (globalThis.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light");
}

function handshake(type: "21id:ready" | "21id:refresh-launch", timeout: number): Promise<Launch | null> {
  if (!framed()) return Promise.resolve(null);
  const origin = portal();
  return new Promise((resolve) => {
    const done = (launch: Launch | null) => {
      clearTimeout(timer);
      window.removeEventListener("message", listen);
      resolve(launch);
    };
    const listen = (event: MessageEvent) => {
      if (event.source !== window.parent || event.origin !== origin || event.data?.type !== "21id:launch") return;
      const { data, theme, lang, safeArea } = event.data;
      current = { data, theme, lang, safeArea };
      done(current);
    };
    const timer = setTimeout(done, timeout, null);
    window.addEventListener("message", listen);
    post({ type });
  });
}

let launching: Promise<Launch | null> | undefined;

/** Launch data from the 21ID window; null when the page is opened on its own. */
export function launch(options: { timeout?: number } = {}): Promise<Launch | null> {
  // Only a framed page has an answer worth remembering.
  return framed() ? (launching ??= handshake("21id:ready", options.timeout ?? 3000)) : Promise.resolve(null);
}

export const close = () => post({ type: "21id:close" });

export interface BackControl {
  /** True while the app has a screen of its own to return from. */
  setCanGoBack(canGoBack: boolean): void;
  destroy(): void;
}

/**
 * Lets Telegram's Back button go back inside your app. While `setCanGoBack(true)`, a press calls
 * `handler`; otherwise it closes the window, which the window's own close button always does.
 */
export function onBack(handler: () => void): BackControl {
  if (!framed()) return { setCanGoBack() {}, destroy() {} };
  const origin = portal();
  let can = false;
  const tell = () => post({ type: "21id:back-state", canGoBack: can });
  const listen = (event: MessageEvent) => {
    if (!can || event.source !== window.parent || event.origin !== origin || event.data?.type !== "21id:back") return;
    // Answered first: 21ID waits half a second, the handler may take longer.
    post({ type: "21id:back-handled" });
    handler();
  };
  // 21ID forgets the state when the frame finishes loading, so it is said again then.
  const loaded = () => {
    if (can) tell();
  };
  window.addEventListener("message", listen);
  window.addEventListener("load", loaded);
  return {
    setCanGoBack(canGoBack) {
      can = canGoBack;
      tell();
    },
    destroy() {
      window.removeEventListener("message", listen);
      window.removeEventListener("load", loaded);
      if (can) {
        can = false;
        tell();
      }
    },
  };
}

/** Opens an https link; inside 21ID the student is asked first. */
export function openLink(url: string): void {
  const target = new URL(url, location.href);
  if (target.protocol !== "https:") throw new Error("openLink accepts https links only");
  if (framed()) post({ type: "21id:open-link", url: target.href });
  else window.open(target.href, "_blank", "noopener,noreferrer");
}

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)));

export interface SignInOptions {
  /** Your app's OAuth client id. */
  clientId: string;
  /** Default: the root of this site, the address 21ID registers for a hosted app. */
  redirectUri?: string;
  scope?: string;
  issuer?: string;
  fetch?: FetchLike;
}

const here = () => location.pathname + location.search + (location.hash ?? "");

/**
 * "Sign in with 21ID". The first call leaves the page and resolves to null;
 * the call made after the redirect back resolves to the tokens, with the page the student was on
 * restored in the address bar.
 */
export async function signIn(options: SignInOptions): Promise<{ accessToken: string; idToken?: string } | null> {
  const issuer = options.issuer ?? ISSUER;
  const redirectUri = options.redirectUri ?? location.origin + "/";
  const query = new URLSearchParams(location.search);
  const code = query.get("code");
  const failed = query.get("error");

  if (!code && !failed) {
    const verifier = random();
    const state = random();
    sessionStorage.setItem(PKCE_KEY, JSON.stringify({ verifier, state, redirectUri, page: options.redirectUri ? null : here() }));
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    const url = new URL("/oauth2/auth", issuer);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: options.clientId,
      redirect_uri: redirectUri,
      scope: options.scope ?? "openid profile",
      state,
      code_challenge: base64url(new Uint8Array(digest)),
      code_challenge_method: "S256",
    }).toString();
    location.assign(url.href);
    return null;
  }

  const saved = JSON.parse(sessionStorage.getItem(PKCE_KEY) ?? "null");
  sessionStorage.removeItem(PKCE_KEY);
  const returned = query.get("state");
  for (const name of ["code", "state", "scope", "error", "error_description"]) query.delete(name);
  history.replaceState(null, "", location.pathname + (query.size ? `?${query}` : ""));
  if (!saved || returned !== saved.state) throw new Error("Sign-in rejected: state does not match");
  // The exact shape we saved: a path on this site, never another address.
  if (typeof saved.page === "string" && /^\/(?![/\\])/.test(saved.page)) history.replaceState(null, "", saved.page);
  if (failed) throw new Error(`Sign-in failed: ${failed}`);

  const response = await (options.fetch ?? fetch)(new URL("/oauth2/token", issuer), {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: options.clientId,
      code: code!,
      redirect_uri: saved.redirectUri,
      code_verifier: saved.verifier,
    }).toString(),
  });
  if (!response.ok) throw new Error(`Sign-in failed: token endpoint answered ${response.status}`);
  const tokens = (await response.json()) as { access_token: string; id_token?: string };
  return { accessToken: tokens.access_token, idToken: tokens.id_token };
}

export interface Connection<U = { sub: string; nickname: string; campus?: string; wave?: string }> {
  user: U;
  /** `fetch` for your own `/api/*` with the session attached; signs in again once on 401. */
  fetch(path: string, init?: RequestInit): Promise<Response>;
}

/**
 * Signs the student in both ways: launch data inside 21ID, OAuth on a direct visit.
 * Needs `handleSession` in the server. Resolves to null while the browser is leaving for sign-in.
 */
export async function connect<U = Connection["user"]>(
  /** Permissions asked on a direct visit; inside 21ID the portal asks for those of the app. */
  options: { scope?: string } = {},
): Promise<Connection<U> | null> {
  const dev = devPortal();
  if (dev && !framed()) {
    location.replace(dev);
    return null;
  }
  const exchange = async (body: object) => {
    const response = await fetch(SESSION_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`Sign-in failed (${response.status})`);
    return (await response.json()) as { session: string; user: U };
  };

  let renew: () => Promise<{ session: string; user: U } | null>;
  let body: object;
  const launched = await launch();
  if (launched) {
    body = { launch_data: launched.data };
    // Launch data is single-use: ask the portal for new data before signing in again.
    renew = async () => {
      const next = await handshake("21id:refresh-launch", 3000);
      return next && exchange({ launch_data: next.data });
    };
  } else {
    const { appId } = (await (await fetch(SESSION_PATH)).json()) as { appId: string };
    const tokens = await signIn({ clientId: appId, scope: options.scope });
    if (!tokens) return null;
    body = { access_token: tokens.accessToken };
    renew = async () => {
      await signIn({ clientId: appId, scope: options.scope });
      return null;
    };
  }

  let { session, user } = await exchange(body);
  const send = (path: string, init?: RequestInit) => {
    const url = new URL(path, location.href);
    if (url.origin !== location.origin) throw new Error("connect().fetch is for your own API only");
    const headers = new Headers(init?.headers);
    headers.set("authorization", `Bearer ${session}`);
    return fetch(url, { ...init, headers });
  };
  return {
    user,
    async fetch(path, init) {
      const response = await send(path, init);
      if (response.status !== 401) return response;
      const next = await renew();
      if (!next) return response;
      session = next.session;
      return send(path, init);
    },
  };
}
