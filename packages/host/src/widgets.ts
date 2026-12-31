// Widgets: their manifest, and the frame that keeps author code away from everything.
//
// portal page > our frame page (opaque origin) > the widget (opaque origin)
//
// The page in the middle exists for one reason: a frame may always navigate itself, and only
// the policy of the page around it (frame-src) can stop that. The portal cannot be that strict,
// because it also frames external mini-apps.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { RpcError } from "./errors.ts";

export const WIDGET_DATA_BYTES = 64 * 1024;
const MAX_WIDGETS = 6;
const DEMO_BYTES = 16 * 1024;
const MIN_REFRESH = 60;
const SIZES = ["small", "wide", "large"];
const LANGS = ["en", "ru", "uz", "uz_new", "tg"];

export interface Widget {
  key: string;
  title: Record<string, string>;
  description: Record<string, string>;
  /** Page of the widget: in 21id.json inside `public`, in an archive inside `widgets/<key>`. */
  entry: string;
  sizes: string[];
  refresh_seconds: number;
  scopes: string[];
  /** Path of the app's own server that answers with the data. */
  data?: string;
  /** Page of the app to open. */
  open?: string;
  demo: unknown;
}

/** A path of the app's API that cannot point anywhere else. */
export const isDataPath = (path: unknown): path is string =>
  typeof path === "string" && /^\/api\/[A-Za-z0-9/_.-]{1,200}$/.test(path) && !/\.\.|\/\//.test(path);
const isOpenPath = (path: unknown) => typeof path === "string" && /^\/(?![/\\])[^\s\\<>"#]{0,200}$/.test(path);

function texts(value: unknown, limit: number): Record<string, string> | null {
  if (typeof value !== "object" || value === null || typeof (value as any).en !== "string") return null;
  const entries = Object.entries(value).map(([lang, text]) => [lang, typeof text === "string" ? text.trim() : ""] as const);
  if (entries.some(([lang, text]) => !LANGS.includes(lang) || !text || text.length > limit)) return null;
  return Object.fromEntries(entries);
}

/** The checked `widgets` of a manifest or of 21id.json. */
export function parseWidgets(manifest: { widgets?: unknown }): Widget[] {
  const list = manifest.widgets ?? [];
  const bad = (message: string) => new RpcError(422, "invalid_manifest", message);
  if (!Array.isArray(list) || list.length > MAX_WIDGETS) throw bad(`At most ${MAX_WIDGETS} widgets`);
  const seen = new Set<string>();
  return list.map((item) => {
    const w = (item ?? {}) as Record<string, unknown>;
    const key = typeof w.key === "string" ? w.key : "";
    if (!/^[a-z0-9-]{2,32}$/.test(key) || seen.has(key)) throw bad("Every widget needs its own key: 2-32 lowercase letters, digits or hyphens");
    seen.add(key);
    const wrong = (what: string) => bad(`Widget "${key}": ${what}`);
    const known = ["key", "title", "description", "entry", "sizes", "refresh_seconds", "scopes", "data", "open", "demo"];
    const extra = Object.keys(w).find((name) => !known.includes(name));
    if (extra) throw wrong(`unknown field "${extra}"`);
    const title = texts(w.title, 60);
    const description = texts(w.description, 200);
    if (!title || !description) throw wrong("title and description need English text; other languages are optional");
    if (typeof w.entry !== "string" || !/^[A-Za-z0-9_-][A-Za-z0-9/_.-]{0,200}\.html$/.test(w.entry) || /\.\.|\/\//.test(w.entry)) throw wrong("entry must be an .html file");
    const sizes = w.sizes;
    if (!Array.isArray(sizes) || !sizes.length || new Set(sizes).size !== sizes.length || sizes.some((s) => !SIZES.includes(s))) throw wrong(`sizes are ${SIZES.join(", ")}`);
    const refresh = w.refresh_seconds ?? 0;
    if (!Number.isInteger(refresh) || (refresh as number) < 0 || (refresh as number) > 86_400) throw wrong("refresh_seconds is 0 to 86400");
    const scopes = w.scopes ?? [];
    if (!Array.isArray(scopes) || scopes.length > 32 || scopes.some((s) => typeof s !== "string" || !/^[A-Za-z0-9:._-]{1,80}$/.test(s))) throw wrong("scopes is a list of permission ids");
    if (w.data !== undefined && !isDataPath(w.data)) throw wrong("data is a path under /api/");
    if (w.open !== undefined && !isOpenPath(w.open)) throw wrong("open is a path of the app");
    if (w.demo === undefined || w.demo === null) throw wrong("demo data is required");
    if (Buffer.byteLength(JSON.stringify(w.demo)) > DEMO_BYTES) throw wrong("demo data is larger than 16 KB");
    return {
      key,
      title,
      description,
      entry: w.entry,
      sizes: sizes as string[],
      refresh_seconds: refresh ? Math.max(refresh as number, MIN_REFRESH) : 0,
      scopes: [...new Set(scopes as string[])].sort(),
      ...(w.data !== undefined && { data: w.data as string }),
      ...(w.open !== undefined && { open: w.open as string }),
      demo: w.demo,
    };
  });
}

/** Names exactly what a reviewer saw: the manifest entry and every file the frame can load. */
export function widgetHash(widget: Widget, files: Map<string, Uint8Array>): string {
  const prefix = `widgets/${widget.key}/`;
  const list = [...files]
    .filter(([name]) => name.startsWith(prefix))
    .map(([name, body]) => [name.slice(prefix.length), createHash("sha256").update(body).digest("hex")] as const)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return createHash("sha256").update(JSON.stringify([widget, list])).digest("hex");
}

// Serving

const REF = String.raw`([1-9]\d{0,8})(?:\.(\d{10}\.[A-Za-z0-9_-]{43}))?`;
const FRAME = new RegExp(`^/_21id/widget/${REF}/([a-z0-9-]{2,32})$`);
const FILE = new RegExp(`^/_21id/widgets/${REF}/([a-z0-9-]{2,32})/([A-Za-z0-9_-][A-Za-z0-9/_.-]{0,200})$`);
const SCRIPT = "/_21id/widget.js";
/** Left out of the wrapper's Connection-Allowlist: a browser that reaches it does not enforce that header. */
const PROBE = "/_21id/widget-probe";

/**
 * The oldest Firefox that gets widgets: the one the hostile suite (test/browser) passed in on CI.
 * Raising or lowering it needs a green suite in that version.
 */
export const FIREFOX_MINIMUM = 162;

/** What a widget folder may hold. Anything else is refused at deploy: a type we do not know could be a script or a page. */
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".map": "application/json",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
};

/**
 * Elements a widget may make; the guard has the same list. Frames, plugins and everything that can
 * navigate or open a window are not in it (a, area, form): browsers connect to such a destination
 * even when the policy then refuses it, so a widget gets no way to name one.
 */
const ELEMENTS = (
  "abbr address article aside audio b bdi bdo blockquote body br button canvas caption center cite code col colgroup " +
  "data datalist dd del details dfn dialog div dl dt em fieldset figcaption figure font footer h1 h2 h3 h4 h5 h6 head header " +
  "hgroup hr html i img input ins kbd label legend li main map mark menu meter nav ol optgroup option output p picture pre progress " +
  "q rp rt ruby s samp script search section select slot small source span strong style sub summary sup table tbody td template " +
  "textarea tfoot th thead time title tr track u ul var video wbr"
).split(" ");
/** Also allowed in the text of a page. A stylesheet link becomes an import, so no link element exists. */
const IN_PAGES = new Set([
  ...ELEMENTS,
  ..."svg g path circle ellipse rect line polyline polygon text tspan textpath defs use symbol lineargradient radialgradient stop".split(" "),
  ..."clippath mask pattern filter image marker foreignobject desc switch animate animatetransform animatemotion mpath set".split(" "),
]);

const GUARD = readFileSync(join(import.meta.dir, "widget-guard.js"), "utf8").replace('"__ELEMENTS__"', JSON.stringify(ELEMENTS));
const GUARD_HASH = `'sha256-${createHash("sha256").update(GUARD).digest("base64")}'`;

const VALUE = `"[^"<>]*"|'[^'<>]*'|[^\\s"'<>=\`]+`;
const ATTRIBUTE = new RegExp(`\\s+([a-z-]+)(?:=(${VALUE}))?`, "gi");
const ATTRIBUTES = new RegExp(`^(?:\\s+[a-z-]+(?:=(?:${VALUE}))?)*\\s*/?$`, "i");

/** The attributes of one tag, or null when browsers could read them in more than one way. */
function attributesOf(source: string): Map<string, string> | null {
  if (!ATTRIBUTES.test(source)) return null;
  const found = [...source.matchAll(ATTRIBUTE)].map(([, name, value = ""]) => [name!.toLowerCase(), value.replace(/^["']|["']$/g, "")] as const);
  const attributes = new Map(found);
  return attributes.size === found.length ? attributes : null;
}

/** Marked, so that the SDK can tell it from the author's own. */
const SCHEMES = '<meta name="color-scheme" content="light dark" data-21id>';

/**
 * The page as it is served, or an error that names what is not allowed.
 *
 * Every `<` that could begin a tag is checked, wherever it stands: also in a comment, a string or a
 * style. So it does not matter how a browser reads the text around it.
 */
export function widgetPage(body: Uint8Array): string {
  const bad = (what: string) => new RpcError(422, "invalid_widget", what);
  let html: string;
  try {
    // The decoder also drops a byte order mark, which would override the charset of the header.
    html = new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    throw bad("the page is not UTF-8");
  }
  const page = html.replace(/<link((?:\s[^<>]*)?)>/gi, (_, source: string) => {
    const link = attributesOf(source);
    const href = link?.get("href") ?? "";
    const media = link?.get("media") ?? "";
    const known = link?.keys().every((name) => ["rel", "href", "media", "crossorigin", "type"].includes(name));
    if (!known || link?.get("rel")?.toLowerCase() !== "stylesheet" || !/^(\.\/)?[\w-][\w./-]*$/.test(href) || !/^[\w\s():,.-]*$/.test(media))
      throw bad('only <link rel="stylesheet" href="..."> with a plain relative address is allowed');
    return `<style>@import url("${href}") ${media};</style>`;
  });
  for (const { 1: name, index } of page.matchAll(/<\/?([a-z][^\s/>]*)/gi)) {
    const tag = name!.toLowerCase();
    if (tag === "meta") {
      const meta = attributesOf(/^<meta([^<>]*)/i.exec(page.slice(index))?.[1] ?? "!");
      if (!meta || meta.has("http-equiv")) throw bad("<meta http-equiv> is not allowed");
    } else if (!IN_PAGES.has(tag) && !/^[a-z][a-z0-9]*-[a-z0-9-]*$/.test(tag)) throw bad(`<${tag.slice(0, 40)}> is not allowed`);
  }
  // The guard stands before everything; both schemes at the end, because the first such meta counts:
  // an unstyled widget takes the colours of the theme around it, and the author's own choice wins.
  return `<!doctype html><script>${GUARD}</script>${page}${SCHEMES}`;
}

/** Refuses a deploy with a file that the frame must not get. */
export function checkWidgetFiles(widgets: Widget[], files: Map<string, Uint8Array>) {
  for (const [name, body] of files) {
    const [root, key, ...rest] = name.split("/");
    if (root !== "widgets") continue;
    const bad = (what: string) => new RpcError(422, "invalid_manifest", `Widget "${key}", ${rest.join("/")}: ${what}`);
    if (!widgets.some((widget) => widget.key === key)) throw new RpcError(422, "invalid_manifest", `${name} belongs to no widget`);
    if (!Object.hasOwn(TYPES, extname(name))) throw bad(`this file type is not allowed. Use ${Object.keys(TYPES).join(" ")}`);
    if (!name.endsWith(".html")) continue;
    try {
      widgetPage(body);
    } catch (error) {
      throw bad((error as Error).message);
    }
  }
}

const COMMON = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  // A name lookup would already tell somebody that a widget was shown.
  "x-dns-prefetch-control": "off",
};

/**
 * Runs in our page: loads the widget only in a browser that can hold it, then passes one port
 * from the page around to it, and watches it.
 *
 * Chromium connects to the destination when a frame navigates itself, before frame-src refuses the
 * request, and nothing but Connection-Allowlist prevents that. So the header is tried: a request it
 * must refuse. Without it, only WebKit and Firefox from FIREFOX_MINIMUM on may run widgets.
 */
const FRAME_SCRIPT = `(() => {
  const script = document.currentScript;
  const place = script.dataset, self = script.src;
  const reaches = (url) => fetch(url, { cache: "no-store" }).then((response) => response.ok, () => false);
  const supported = async () => {
    if (!(await reaches(place.probe))) return reaches(self);
    // Every browser of Apple's engine says so, also Chrome on an iPhone.
    return navigator.vendor === "Apple Computer, Inc." ||
      ("mozInnerScreenX" in window && Number(/ Firefox\\/(\\d+)/.exec(navigator.userAgent)?.[1]) >= ${FIREFOX_MINIMUM});
  };
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts");
  frame.setAttribute("allow", "");
  frame.referrerPolicy = "no-referrer";
  frame.title = place.title;
  let loads = 0, asked = false, connected = false;
  const gone = () => { frame.remove(); parent.postMessage({ type: "21id:widget-gone" }, "*"); };
  // A second document in the frame is not the one that was approved to hold the port.
  frame.addEventListener("load", () => { if (++loads > 1) gone(); });
  addEventListener("message", (event) => {
    const type = event.data && event.data.type;
    if (event.source === frame.contentWindow && type === "21id:widget-ready" && !asked) {
      asked = true;
      parent.postMessage({ type: "21id:widget-ready" }, "*");
    } else if (event.source === parent && type === "21id:widget-port" && event.ports[0] && asked && !connected) {
      connected = true;
      frame.contentWindow.postMessage({ type: "21id:widget-port" }, "*", [event.ports[0]]);
    }
  });
  supported().then((yes) => {
    if (!yes) return parent.postMessage({ type: "21id:widget-unsupported" }, "*");
    frame.src = place.src;
    document.body.append(frame);
  });
})();`;

/** Chrome and Edge: no connection of any kind elsewhere, WebRTC and redirects included. */
const onlyTo = (...places: string[]) => `(${places.flatMap((place) => [`"https://${place}"`, `"http://${place}"`]).join(" ")})`;

/** Features that a frame gets unless they are refused, and that can reach other servers. */
const NO_FEATURES =
  "attribution-reporting=(), browsing-topics=(), identity-credentials-get=(), join-ad-interest-group=(), payment=(), private-aggregation=(), " +
  "private-state-token-issuance=(), private-state-token-redemption=(), publickey-credentials-get=(), run-ad-auction=(), shared-storage=(), storage-access=()";

const escape = (text: string) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

export interface WidgetSource {
  /** Folder of a version this visitor may see, or null. `token` is there for versions not approved yet. */
  version(version: number, token: string | undefined): string | null;
  /** Origins that may show widgets. */
  ancestors: string[];
}

/** The answer for every `/_21id/` address of an app. `keep` is false where versions change in place. */
export function serveWidget(request: Request, pathname: string, host: string, source: WidgetSource, keep = true): Response {
  const missing = new Response("Not found", { status: 404, headers: COMMON });
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405, headers: COMMON });
  if (!/^[a-z0-9.-]+(:\d{1,5})?$/.test(host)) return missing;
  if (pathname === SCRIPT) {
    return new Response(FRAME_SCRIPT, {
      headers: { ...COMMON, "content-type": "text/javascript; charset=utf-8", "access-control-allow-origin": "*", "cache-control": "public, max-age=300" },
    });
  }
  if (pathname === PROBE) return new Response("ok", { headers: { ...COMMON, "access-control-allow-origin": "*", "cache-control": "no-store" } });
  const match = FRAME.exec(pathname) ?? FILE.exec(pathname);
  if (!match) return missing;
  const [, number, token, key = "", file] = match;
  const dir = source.version(Number(number), token);
  if (!dir) return missing;
  const ref = token ? `${number}.${token}` : number;
  const folder = `/_21id/widgets/${ref}/${key}/`;

  if (file === undefined) {
    const widget = readWidgets(dir, keep).find((w) => w.key === key);
    if (!widget) return missing;
    const policy = [
      "sandbox allow-scripts",
      "default-src 'none'",
      `script-src ${host}${SCRIPT}`,
      // With the scheme: WebKit does not fill it in for fetch in a page without an origin.
      `connect-src ${[SCRIPT, PROBE].map((path) => `https://${host}${path} http://${host}${path}`).join(" ")}`,
      "style-src 'unsafe-inline'",
      `frame-src ${host}${folder}`,
      "form-action 'none'",
      "base-uri 'none'",
      `frame-ancestors ${source.ancestors.join(" ")}`,
    ];
    const name = escape(widget.title.en!);
    return new Response(
      `<!doctype html><html lang="en"><head><meta charset="utf-8">${SCHEMES}<title>${name}</title>` +
        "<style>html,body{margin:0;height:100%}iframe{display:block;border:0;width:100%;height:100%}</style></head>" +
        `<body><script src="${SCRIPT}" data-src="${folder}${escape(widget.entry)}" data-probe="${PROBE}" data-title="${name}"></script></body></html>`,
      {
        headers: {
          ...COMMON,
          "content-security-policy": policy.join("; ") + ";",
          "connection-allowlist": onlyTo(host + SCRIPT, `${host}${folder}*`),
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-cache",
        },
      },
    );
  }

  if (/\.\.|\/\//.test(file)) return missing;
  const type = TYPES[extname(file)];
  const dest = request.headers.get("sec-fetch-dest");
  // Only a checked page may be opened as a document. SVG can be one too, so it is an image or nothing.
  if (!type || (extname(file) === ".svg" && dest !== "image")) return missing;
  if (!file.endsWith(".html") && ["document", "iframe", "frame", "embed", "object"].includes(dest ?? "")) return missing;
  let body: string | Uint8Array<ArrayBuffer>;
  try {
    body = readFileSync(join(dir, "widgets", key, file));
    if (file.endsWith(".html")) body = widgetPage(body);
  } catch (error) {
    // `21id dev` shows the author what a deploy would refuse.
    return !keep && error instanceof RpcError ? new Response(error.message, { status: 422, headers: COMMON }) : missing;
  }
  // The folder of this version, not 'self': the origin also has the app's API and its newest,
  // unreviewed files. frame-ancestors is absent because the page around it has no origin to name.
  const own = host + folder;
  const policy = [
    "sandbox allow-scripts",
    "default-src 'none'",
    `script-src ${own} ${GUARD_HASH}`,
    `style-src ${own} 'unsafe-inline'`,
    `img-src ${own} data:`,
    `font-src ${own} data:`,
    "connect-src 'none'",
    "frame-src 'none'",
    "worker-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "webrtc 'block'",
    // The guard makes both policies itself, so no code of the author turns text into a page.
    "require-trusted-types-for 'script'",
    "trusted-types 21id default",
  ];
  return new Response(body, {
    headers: {
      ...COMMON,
      "content-type": type,
      "content-security-policy": policy.join("; ") + ";",
      "connection-allowlist": onlyTo(own + "*"),
      "permissions-policy": NO_FEATURES,
      // Module scripts and fonts are always fetched with CORS, and the frame has no origin.
      "access-control-allow-origin": "*",
      "cache-control": keep ? "public, max-age=3600" : "no-store",
    },
  });
}

const read = new Map<string, Widget[]>();
/** Deployed versions never change, so each manifest is read once; `21id dev` rebuilds in place. */
function readWidgets(dir: string, keep: boolean): Widget[] {
  let widgets = keep ? read.get(dir) : undefined;
  if (!widgets) {
    widgets = parseWidgets(JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")));
    if (read.size > 500) read.clear();
    read.set(dir, widgets);
  }
  return widgets;
}
