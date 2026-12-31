/** Browser side of a 21ID mini-app: launch handshake inside 21ID, OAuth with PKCE on the app's own domain. */

const PORTAL = "https://app.21id.uz";
const ISSUER = "https://auth.21id.uz";
const SESSION_PATH = "/api/21id/session";
const PKCE_KEY = "21id:pkce";
const SESSION_KEY = "21id:session";
const RENEWED_KEY = "21id:renewed";
const DEFAULT_SCOPE = "openid profile";
/** A session about to end is not worth starting a page with. */
const EXPIRY_MARGIN = 30_000;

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
  /**
   * 21ID remembers what the student allowed and does not ask twice. Pass "consent" when they
   * press a button to turn on a permission they had left off.
   */
  prompt?: "consent";
  issuer?: string;
  fetch?: FetchLike;
}

const here = () => location.pathname + location.search + (location.hash ?? "");

/**
 * "Sign in with 21ID". The first call leaves the page and resolves to null;
 * the call made after the redirect back resolves to the tokens, with the page the student was on
 * restored in the address bar.
 */
export async function signIn(options: SignInOptions): Promise<{ accessToken: string; idToken?: string; /** The permissions asked for. */ scope: string } | null> {
  const issuer = options.issuer ?? ISSUER;
  const redirectUri = options.redirectUri ?? location.origin + "/";
  const query = new URLSearchParams(location.search);
  const code = query.get("code");
  const failed = query.get("error");

  if (!code && !failed) {
    const verifier = random();
    const state = random();
    const scope = options.scope ?? DEFAULT_SCOPE;
    sessionStorage.setItem(PKCE_KEY, JSON.stringify({ verifier, state, scope, redirectUri, page: options.redirectUri ? null : here() }));
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    const url = new URL("/oauth2/auth", issuer);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: options.clientId,
      redirect_uri: redirectUri,
      scope,
      state,
      code_challenge: base64url(new Uint8Array(digest)),
      code_challenge_method: "S256",
      ...(options.prompt && { prompt: options.prompt }),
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
  return { accessToken: tokens.access_token, idToken: tokens.id_token, scope: saved.scope };
}

interface Exchange<U> {
  session: string;
  user: U;
  /** ISO time from 21ID, seconds from `21id dev`. */
  expires_at?: string | number;
}
interface Kept<U> extends Exchange<U> {
  scope: string;
}

const scopesOf = (scope: string) => new Set(scope.split(" ").filter(Boolean));
const endsAt = (value: string | number | undefined) => (typeof value === "number" ? value * 1000 : Date.parse(value ?? ""));

/**
 * The app session of this tab, so that a reload needs no sign-in. Not `localStorage`: it is gone
 * with the tab and other tabs cannot read it. A script injected into the app could read it, as it
 * could call the API through the page; the session opens this app only, for 12 hours at most, and
 * the server refuses it as soon as the student signs out of 21ID or removes the app.
 */
function restore<U>(scope: string): Kept<U> | null {
  const text = sessionStorage.getItem(SESSION_KEY);
  if (!text) return null;
  try {
    const kept = JSON.parse(text) as Kept<U>;
    const had = scopesOf(kept.scope);
    // Asking for more than last time needs the student's answer.
    if (endsAt(kept.expires_at) > Date.now() + EXPIRY_MARGIN && [...scopesOf(scope)].every((s) => had.has(s))) return kept;
  } catch {}
  sessionStorage.removeItem(SESSION_KEY);
  return null;
}

/** Longest `image` that `messages.send` and `moderated.submit` accept, in base64 characters. */
export const IMAGE_LIMIT = 700_000;
/** The platform stores nothing larger. */
const IMAGE_SIDE = 2560;

async function base64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  // In pieces: a whole photo does not fit the arguments of one call.
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
}

/**
 * The `image` of a message, from a file or a canvas. A JPEG, PNG or WebP file already within the
 * limit is passed as it is; anything else becomes a JPEG on white, at lower quality and then
 * smaller until it fits.
 */
export async function imageBase64(source: Blob | HTMLCanvasElement | OffscreenCanvas): Promise<string> {
  const file = source instanceof Blob;
  if (file && /^image\/(jpeg|png|webp)$/.test(source.type) && Math.ceil(source.size / 3) * 4 <= IMAGE_LIMIT) return base64(source);
  const picture = file ? await createImageBitmap(source) : source;
  try {
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d")!;
    for (let scale = Math.min(1, IMAGE_SIDE / Math.max(picture.width, picture.height)); ; scale *= 0.75) {
      canvas.width = Math.max(1, Math.round(picture.width * scale));
      canvas.height = Math.max(1, Math.round(picture.height * scale));
      context.fillStyle = "#fff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(picture, 0, 0, canvas.width, canvas.height);
      for (const quality of [0.9, 0.75, 0.6]) {
        const jpeg = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
        if (!jpeg) throw new Error("This image cannot be encoded");
        if (Math.ceil(jpeg.size / 3) * 4 <= IMAGE_LIMIT) return base64(jpeg);
      }
      if (Math.max(canvas.width, canvas.height) <= 64) throw new Error("This image cannot be made small enough");
    }
  } finally {
    if (file) (picture as ImageBitmap).close();
  }
}

export interface Connection<U = { sub: string; nickname: string; campus?: string; wave?: string; account_type?: "adm" | "sup" | null }> {
  user: U;
  /**
   * `fetch` for your own `/api/*` with the session attached; signs in again once on 401. Answer 401
   * only when the app session has ended. A 401 that comes back means: offer "Sign in again".
   */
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
    return (await response.json()) as Exchange<U>;
  };

  let renew: () => Promise<Exchange<U> | null>;
  let accepted = () => {};
  let opened: Exchange<U>;
  const launched = await launch();
  if (launched) {
    opened = await exchange({ launch_data: launched.data });
    // Launch data is single-use: ask the portal for new data before signing in again.
    renew = async () => {
      const next = await handshake("21id:refresh-launch", 3000);
      return next && exchange({ launch_data: next.data });
    };
  } else {
    const { scope = DEFAULT_SCOPE } = options;
    const start = async () => {
      const { appId } = (await (await fetch(SESSION_PATH)).json()) as { appId: string };
      return signIn({ clientId: appId, scope });
    };
    const kept = sessionStorage.getItem(PKCE_KEY) && /[?&](code|error)=/.test(location.search) ? null : restore<U>(scope);
    if (kept) opened = kept;
    else {
      const tokens = await start();
      if (!tokens) return null;
      opened = await exchange({ access_token: tokens.accessToken });
      sessionStorage.setItem(SESSION_KEY, JSON.stringify({ ...opened, scope: tokens.scope }));
    }
    accepted = () => sessionStorage.removeItem(RENEWED_KEY);
    let renewing: Promise<null> | undefined;
    // Requests refused together leave the page once: a second start would replace the first one's state.
    renew = () =>
      (renewing ??= (async () => {
        sessionStorage.removeItem(SESSION_KEY);
        // The last renewal brought a session that was never accepted: another would only loop.
        if (sessionStorage.getItem(RENEWED_KEY)) return null;
        sessionStorage.setItem(RENEWED_KEY, "1");
        await start();
        return null;
      })());
  }

  let { session, user } = opened;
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
      if (response.ok) accepted();
      if (response.status !== 401) return response;
      const next = await renew();
      if (!next) return response;
      session = next.session;
      return send(path, init);
    },
  };
}
