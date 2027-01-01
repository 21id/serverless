import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { startHost, type HostedApp, type Runner } from "../src/index.ts";
import { previewToken } from "../src/preview.ts";
import { parseWidgets, widgetPage, serveWidget, FIREFOX_MINIMUM } from "../src/widgets.ts";
import { APP_A, APP_B, targz, tempDir } from "./helpers.ts";

const dir = tempDir();
const hosted = (id: string, slug: string, extra: Partial<HostedApp> = {}): HostedApp => ({
  id, slug, status: "approved", hidden: false, listed: true, owner: slug, domains: [], ...extra,
});
const DIRECTORY = "33333333-3333-4333-8333-333333333333";
const inside = hosted(APP_A, "inside", { pinned_deployments: [1], widget_deployments: [1] });
const outside = hosted(APP_B, "outside", { external: "https://backend.example", pinned_deployments: [1], widget_deployments: [1] });
const apps = [inside, outside, hosted(DIRECTORY, "directory")];

const PEERS = { key: "peers", title: { en: "Peers" }, description: { en: "Who is here" }, entry: "peers.html", sizes: ["small"], refresh_seconds: 300, scopes: ["openid"], data: "/api/widgets/peers", demo: { online: 3 } };
const page = `<script type="module" src="./peers.js"></script>`;
const archive = (appId: string, options: { widgets?: object[]; server?: string; files?: [string, string][]; manifest?: object } = {}) =>
  targz([
    ["manifest.json", JSON.stringify({ appId, widgets: options.widgets ?? [PEERS], ...options.manifest })],
    ["public/index.html", "<h1>app</h1>"],
    ...(options.server === "" ? [] : [["server.js", options.server ?? "x"] as [string, string]]),
    ...(options.files ?? [["widgets/peers/peers.html", page], ["widgets/peers/peers.js", "1"]] as [string, string][]),
  ]);

let app: ReturnType<typeof Bun.serve>;
let backend: ReturnType<typeof Bun.serve>;
let answer: (request: Request) => Response | Promise<Response> = () => Response.json({ online: 5 });
const seen: { method: string; path: string; headers: Headers }[] = [];
const runner: Runner = { start: async () => ({ address: `127.0.0.1:${app.port}` }), stop: async () => {}, list: async () => [] };
let dns: Record<string, string[]> = { "backend.example": ["93.184.216.34"] };
const dialled: string[] = [];
const registered: any[] = [];
let listDown = false;
let host: Awaited<ReturnType<typeof startHost>>;

beforeAll(async () => {
  const made = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=backend.example", "-addext", "subjectAltName=DNS:backend.example",
    "-keyout", join(dir.path, "key.pem"), "-out", join(dir.path, "cert.pem")]);
  expect(made.status).toBe(0);
  const fetch = (request: Request) => (new URL(request.url).pathname === "/_21id/ready" ? new Response() : (seen.push({ method: request.method, path: new URL(request.url).pathname, headers: new Headers([...request.headers]) }), answer(request)));
  app = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch });
  const tls = { key: readFileSync(join(dir.path, "key.pem")), cert: readFileSync(join(dir.path, "cert.pem")) };
  backend = Bun.serve({ port: 0, hostname: "127.0.0.1", tls, fetch });
  host = await startHost({
    dataDir: join(dir.path, "data"),
    secretKey: Buffer.alloc(32, 7),
    runtimeToken: "runtime-token",
    internalToken: "internal-token",
    directorySlug: "directory",
    runner,
    deploysPerMinute: 1000,
    minFreeBytes: 0,
    widgetTimeoutMs: 300,
    externalCa: tls.cert.toString(),
    listen: { public: 0, internal: 0, proxy: 0, hostname: "127.0.0.1" },
    egress: {
      resolve: async (name) => dns[name] ?? [],
      dial: (address, port) => (dialled.push(`${address}:${port}`), connect({ host: "127.0.0.1", port: backend.port! })),
    },
    webApp: {
      url: "http://web.test",
      async fetch(request) {
        const path = new URL(request.url).pathname.replace("/api/internal/mini", "");
        if (path === "/apps") return listDown ? new Response(null, { status: 503 }) : Response.json({ items: apps });
        const body = request.method === "POST" ? await request.json() : null;
        if (path === "/widgets") {
          registered.push(body);
          return new Response(null, { status: 204 });
        }
        return Response.json(path === "/authorize" ? { allowed: true, user_id: "u" } : {});
      },
    },
  });
});
afterAll(async () => {
  await host.stop();
  app.stop(true);
  backend.stop(true);
  dir.remove();
});

const get = (slug: string, path: string, init: RequestInit = {}) =>
  fetch(host.publicUrl + path, { redirect: "manual", ...init, headers: { host: `${slug}.21app.uz`, ...init.headers } });
const deploy = (appId: string, body: Uint8Array) =>
  fetch(`${host.publicUrl}/v1/apps/${appId}/deployments`, { method: "POST", body: body as BodyInit, headers: { host: "deploy.21app.uz", authorization: "Bearer t" } });
const ask = (appId: string, extra: object = {}) =>
  fetch(`${host.publicUrl}/internal/apps/${appId}/widget`, {
    method: "POST",
    headers: { authorization: "Bearer internal-token" },
    body: JSON.stringify({ key: "peers", path: "/api/widgets/peers", authorization: "Bearer 21mini_x", lang: "ru", ...extra }),
  });
const code = async (response: Response) => ((await response.json()) as any).error?.code;

test("a deploy registers its widgets, with a hash of what each may load", async () => {
  expect((await deploy(APP_A, archive(APP_A))).status).toBe(201);
  expect((await deploy(APP_B, archive(APP_B, { server: "" }))).status).toBe(201);
  expect(registered[0]).toMatchObject({ app_id: APP_A, deployment: 1, widgets: [{ key: "peers", entry: "peers.html" }] });
  const { hash } = registered[0].widgets[0];
  expect(hash).toMatch(/^[0-9a-f]{64}$/);
  // The rest of the app may change without a new review of the widget.
  await deploy(APP_A, archive(APP_A, { server: "changed", files: [["widgets/peers/peers.html", page], ["widgets/peers/peers.js", "1"], ["public/new.js", "2"]] }));
  expect(registered.at(-1).widgets[0].hash).toBe(hash);
  await deploy(APP_A, archive(APP_A, { files: [["widgets/peers/peers.html", page], ["widgets/peers/peers.js", "2"]] }));
  expect(registered.at(-1).widgets[0].hash).not.toBe(hash);
});

test.each<[string, object]>([
  ["a missing entry", { files: [["widgets/peers/other.html", "x"]] }],
  ["data without a server", { server: "" }],
  ["an entry outside its folder", { widgets: [{ ...PEERS, entry: "../../public/index.html" }] }],
  ["no demo data", { widgets: [{ ...PEERS, demo: undefined }] }],
  ["too much demo data", { widgets: [{ ...PEERS, demo: "x".repeat(17_000) }] }],
  ["a data path outside /api/", { widgets: [{ ...PEERS, data: "/admin" }] }],
  ["a data path that climbs", { widgets: [{ ...PEERS, data: "/api/../x" }] }],
  ["an open path to another site", { widgets: [{ ...PEERS, open: "//evil.test" }] }],
  ["an unknown size", { widgets: [{ ...PEERS, sizes: ["huge"] }] }],
  ["two widgets with one key", { widgets: [PEERS, PEERS] }],
  ["seven widgets", { widgets: Array.from({ length: 7 }, (_, i) => ({ ...PEERS, key: `w${i}x` })) }],
  ["no English title", { widgets: [{ ...PEERS, title: { ru: "Пиры" } }] }],
])("refuses %s", async (_, options) => {
  expect((await deploy(APP_A, archive(APP_A, options as any))).status).toBe(422);
});

test("a refresh faster than a minute becomes a minute", () => {
  expect(parseWidgets({ widgets: [{ ...PEERS, refresh_seconds: 5 }] })[0]!.refresh_seconds).toBe(60);
  expect(parseWidgets({ widgets: [{ ...PEERS, refresh_seconds: 0 }] })[0]!.refresh_seconds).toBe(0);
});

test("an external app deploys widgets only", async () => {
  expect((await deploy(APP_B, archive(APP_B))).status).toBe(422);
  expect((await get("outside", "/", { headers: { accept: "text/html" } })).status).toBe(404);
  expect((await get("outside", "/api/x")).status).toBe(404);
  expect((await get("outside", "/_21id/widget/1/peers")).status).toBe(200);
});

test("the frame page and its files allow nothing but the reviewed folder", async () => {
  const shell = await get("inside", "/_21id/widget/1/peers");
  const outer = shell.headers.get("content-security-policy")!;
  expect(outer).toContain("sandbox allow-scripts;");
  expect(outer).toContain("frame-src inside.21app.uz/_21id/widgets/1/peers/;");
  expect(outer).toContain("frame-ancestors https://app.21id.uz https://21app.uz");
  expect(outer).toContain("default-src 'none'");
  expect(await shell.text()).toContain('data-src="/_21id/widgets/1/peers/peers.html"');
  for (const file of ["peers.html", "peers.js"]) {
    const response = await get("inside", `/_21id/widgets/1/peers/${file}`);
    expect(response.status).toBe(200);
    const csp = response.headers.get("content-security-policy")!;
    for (const part of ["sandbox allow-scripts;", "default-src 'none'", "connect-src 'none'", "form-action 'none'", "base-uri 'none'", "script-src inside.21app.uz/_21id/widgets/1/peers/ 'sha256-"]) expect(csp).toContain(part);
    expect(csp).not.toContain("allow-same-origin");
    expect(csp).not.toContain("'self'");
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("x-dns-prefetch-control")).toBe("off");
  }
  expect((await get("inside", "/_21id/widget.js")).status).toBe(200);
  // The author's code is served as it is: a prefix would share its scope, where `function Document(){}` wins.
  const script = await get("inside", "/_21id/widgets/1/peers/peers.js");
  expect(await script.text()).toBe("1");
  expect(script.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
});

const draft = async (files: [string, string | Uint8Array][]) => {
  const response = await deploy(APP_A, archive(APP_A, { files: files as [string, string][] }));
  const token = previewToken("runtime-token", `${APP_A}|widget`, Math.floor(Date.now() / 1000) + 600);
  const file = (name: string, dest = "script") => get("inside", `/_21id/widgets/${registered.at(-1).deployment}.${token}/peers/${name}`, { headers: { "sec-fetch-dest": dest } });
  return { response, file };
};

test("the guard comes first in every page and is the only inline script allowed", async () => {
  const own = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="color-scheme" content="light"><link rel="stylesheet" crossorigin href="./peers.css"></head><body><x-chart></x-chart><p>1 < 2</p></body></html>';
  const { file } = await draft([["widgets/peers/peers.html", own], ["widgets/peers/peers.css", "p{}"]]);
  const response = await file("peers.html", "iframe");
  const html = await response.text();
  const [, guard = ""] = /^<!doctype html><script>([^]*?)<\/script>/.exec(html)!;
  const csp = response.headers.get("content-security-policy")!;
  expect(csp).toContain(`'sha256-${new Bun.CryptoHasher("sha256").update(guard).digest("base64")}'`);
  expect(csp).not.toMatch(/script-src[^;]*unsafe/);
  expect(csp).toContain("require-trusted-types-for 'script'");
  // Chrome's own control, which covers WebRTC and preconnect.
  expect(response.headers.get("connection-allowlist")).toMatch(/^\("https:\/\/inside\.21app\.uz\/_21id\/widgets\/[^"*]+\/peers\/\*" "http:[^"]+\/peers\/\*"\)$/);
  // The rest is the author's page. No link element is left, and an unstyled page follows the theme:
  // the first such meta counts, so the author's own wins.
  const rest = html.slice(html.indexOf("</script>") + 9);
  expect(rest).toBe(own.replace(/<link[^>]*>/, '<style>@import url("./peers.css") ;</style>') + '<meta name="color-scheme" content="light dark" data-21id>');
});

test.each(["cjs", "ts", "tsx", "jsx", "mts", "cts", "JS", "Js", "xhtml", "xml", "htm", "HTML", "wasm", "xsl", "shtml", "js.x", "constructor", ""])("a .%s file is refused at deploy", async (extension) => {
  const { response } = await draft([["widgets/peers/peers.html", page], [`widgets/peers/evil.${extension}`, "1"]]);
  expect(response.status).toBe(422);
  expect(((await response.json()) as any).error.message).toContain("file type is not allowed");
});

const HINT = '<link rel="preconnect" href="https://evil.test">';
test.each<[string, string | Uint8Array]>([
  ["a preconnect", HINT],
  ["two values of rel", '<link rel="stylesheet preconnect" href="./a.css">'],
  ["rel given twice", '<link rel="stylesheet" rel="preconnect" href="./a.css">'],
  ["a stylesheet elsewhere", '<link rel="stylesheet" href="//evil.test/a.css">'],
  ["an escaped address", '<link rel="stylesheet" href="&#47;&#47;evil.test">'],
  ["a slash as space", '<link/rel="preconnect"/href="//evil.test">'],
  ["a frame", "<iframe srcdoc='x'></iframe>"],
  ["a frame in capitals", "<IFRAME src=x>"],
  ["an object", "<object data=x>"],
  ["embed", "<embed src=x>"],
  ["a frameset", "<frameset><frame src=x></frameset>"],
  ["base", "<base href=//evil.test>"],
  ["a refresh", '<meta http-equiv="refresh" content="0;url=//evil.test">'],
  ["a refresh with odd spacing", '<meta\n/http-equiv=refresh content="0;url=//evil.test">'],
  // Places where parsers disagree about what is text.
  ["markup in a comment", `<!--> ${HINT} -->`],
  ["markup in an SVG style", `<svg><style>${HINT}</style></svg>`],
  ["markup in CDATA", `<svg><![CDATA[ ${HINT} ]]></svg>`],
  ["markup in noscript", `<noscript>${HINT}</noscript>`],
  ["markup in a title", `<svg><title>${HINT}</title></svg>`],
  ["markup in an attribute", `<p title='${HINT}'>`],
  ["a template with a shadow root", `<div><template shadowrootmode="open">${HINT}</template></div>`],
  ["an unfinished tag", '<link rel="preconnect" href="//evil.test"'],
  ["UTF-16 with a byte order mark", new Uint8Array(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(HINT, "utf16le")]))],
])("a page with %s is refused at deploy", async (_, body) => {
  const { response } = await draft([["widgets/peers/peers.html", body]]);
  expect(response.status).toBe(422);
});

test("files of a folder that no widget names are refused", async () => {
  const { response } = await draft([["widgets/peers/peers.html", page], ["widgets/other/x.js", "1"]]);
  expect(response.status).toBe(422);
});

test("only a page opens as a document, and SVG is an image or nothing", async () => {
  const { file } = await draft([["widgets/peers/peers.html", page], ["widgets/peers/a.svg", "<svg/>"], ["widgets/peers/a.js", "1"]]);
  expect((await file("a.svg", "image")).status).toBe(200);
  for (const dest of ["iframe", "document", "", "empty"]) expect((await file("a.svg", dest)).status).toBe(404);
  expect((await file("a.js", "iframe")).status).toBe(404);
  expect((await file("peers.html", "iframe")).status).toBe(200);
});

test("only approved versions are served, others need a widget token", async () => {
  expect((await get("inside", "/_21id/widget/2/peers")).status).toBe(404);
  expect((await get("inside", "/_21id/widgets/2/peers/peers.js")).status).toBe(404);
  const expires = Math.floor(Date.now() / 1000) + 600;
  const token = previewToken("runtime-token", `${APP_A}|widget`, expires);
  expect((await get("inside", `/_21id/widget/2.${token}/peers`)).status).toBe(200);
  expect((await get("inside", `/_21id/widgets/2.${token}/peers/peers.js`)).status).toBe(200);
  // An app preview is not a widget preview, and neither is another app's.
  for (const id of [APP_A, `${APP_B}|widget`]) {
    expect((await get("inside", `/_21id/widget/2.${previewToken("runtime-token", id, expires)}/peers`)).status).toBe(404);
  }
  expect((await get("inside", `/_21id/widget/2.${previewToken("runtime-token", `${APP_A}|widget`, 1_000_000_000)}/peers`)).status).toBe(404);
});

test.each(["/_21id/widgets/1/peers/../../../../server.js", "/_21id/widgets/1/peers/%2e%2e%2fpeers/peers.js", "/_21id/widgets/1/peers/%2e%2e/%2e%2e/server.js", "/_21id/widgets/1/other/x", "/_21id/widgets/1/peers/", "/_21id/widget/1/nope", "/_21id/other"])(
  "%s is not found",
  async (path) => expect((await get("inside", path)).status).toBe(404),
);

test("data comes from the live server with the given session only", async () => {
  seen.length = 0;
  answer = () => Response.json({ online: 5 });
  const response = await ask(APP_A);
  expect(await response.json()).toEqual({ data: { online: 5 } });
  const request = seen[0]!;
  expect(request.method).toBe("GET");
  expect(request.path).toBe("/api/widgets/peers");
  expect(request.headers.get("authorization")).toBe("Bearer 21mini_x");
  expect(request.headers.get("x-21id-widget")).toBe("peers");
  expect(request.headers.get("accept-language")).toBe("ru");
  // Only web-app may ask.
  expect((await get("inside", `/internal/apps/${APP_A}/widget`, { method: "POST", headers: { authorization: "Bearer runtime-token" } })).status).toBe(401);
});

test.each<[string, () => Response | Promise<Response>, string]>([
  ["an error", () => new Response("no", { status: 500 }), "widget_backend_failed"],
  ["a redirect", () => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } }), "widget_backend_failed"],
  ["not JSON", () => new Response("<p>hi"), "widget_backend_failed"],
  ["too much", () => Response.json("x".repeat(70_000)), "widget_backend_failed"],
  ["silence", async () => (await Bun.sleep(600), Response.json(1)), "widget_backend_timeout"],
])("%s from the backend is a coded failure, hosted and external", async (_, respond, expected) => {
  answer = respond;
  for (const id of [APP_A, APP_B]) {
    seen.length = 0;
    expect(await code(await ask(id))).toBe(expected);
    // A redirect is never followed.
    expect(seen.length).toBe(1);
  }
  answer = () => Response.json({ online: 5 });
});

test("an external backend is reached through the egress guard at its declared origin", async () => {
  dialled.length = seen.length = 0;
  expect(await (await ask(APP_B, { authorization: "Bearer signed" })).json()).toEqual({ data: { online: 5 } });
  expect(dialled).toEqual(["93.184.216.34:443"]);
  expect(seen[0]!.headers.get("host")).toBe("backend.example");
  expect(seen[0]!.headers.get("authorization")).toBe("Bearer signed");
  expect(seen[0]!.headers.get("proxy-authorization")).toBeNull();
});

test.each(["127.0.0.1", "10.0.0.5", "169.254.169.254", "::1", "fd00::1", "93.184.216.34,127.0.0.1"])("a backend that resolves to %s is never dialled", async (addresses) => {
  dns = { "backend.example": addresses.split(",") };
  dialled.length = 0;
  expect(await code(await ask(APP_B))).toBe("widget_backend_failed");
  expect(dialled).toEqual([]);
  dns = { "backend.example": ["93.184.216.34"] };
});

test.each(["http://backend.example", "https://backend.example:8443", "https://user@backend.example", "https://127.0.0.1"])("%s is not a usable backend", async (external) => {
  outside.external = external;
  await host.refresh();
  dialled.length = 0;
  expect(await code(await ask(APP_B))).toBe("widget_backend_failed");
  expect(dialled).toEqual([]);
  outside.external = "https://backend.example";
  await host.refresh();
});

test("the data path cannot leave /api/", async () => {
  for (const path of ["/admin", "//evil.test/api/", "/api/../x", "/api/x?y=1", "https://evil.test/api/x"]) expect((await ask(APP_B, { path })).status).toBe(422);
});

test("pinned versions survive any number of deploys, even when web-app is down", async () => {
  for (let i = 0; i < 23; i++) await deploy(APP_A, archive(APP_A, { files: [["widgets/peers/peers.html", page], ["widgets/peers/peers.js", `v${i}`]] }));
  expect((await get("inside", "/_21id/widgets/1/peers/peers.js")).status).toBe(200);
  const kept = async () => ((await (await fetch(`${host.publicUrl}/internal/apps/${APP_A}/deployments`, { headers: { authorization: "Bearer internal-token" } })).json()) as any).items.length;
  expect(await kept()).toBe(21);
  // Without a fresh list nothing is known to be free, so nothing is removed.
  listDown = true;
  await deploy(APP_A, archive(APP_A));
  listDown = false;
  expect(await kept()).toBe(22);
});

test("a suspended app serves no widget and answers no data", async () => {
  inside.status = "suspended";
  await host.refresh();
  expect((await get("inside", "/_21id/widget/1/peers")).status).toBe(404);
  expect((await get("inside", "/_21id/widgets/1/peers/peers.js")).status).toBe(404);
  expect((await ask(APP_A)).status).toBe(404);
  inside.status = "approved";
  await host.refresh();
});

test("the apex serves the directory app and nothing else", async () => {
  await deploy(DIRECTORY, targz([["manifest.json", JSON.stringify({ appId: DIRECTORY })], ["public/index.html", "<h1>directory</h1>"]]));
  const apex = (path: string) => fetch(host.publicUrl + path, { headers: { host: "21app.uz", accept: "text/html" } });
  expect(await (await apex("/")).text()).toBe("<h1>directory</h1>");
  const asked = (domain: string) => fetch(`${host.publicUrl}/internal/ask?domain=${domain}`);
  expect((await asked("21app.uz")).status).toBe(200);
  expect((await asked("nobody.21app.uz")).status).toBe(404);
});

test.each(["<a href='https://x.test'>x</a>", "<map><area href='/x'></map>", "<form action='/x'></form>", "<svg><a href='/x'></a></svg>", "<math><mrow href='/x'></mrow></math>", "<base target='_blank'>"])(
  "a page with something that navigates is refused: %s",
  (page) => expect(() => widgetPage(new TextEncoder().encode(page))).toThrow("is not allowed"),
);

test("the wrapper can try the Connection-Allowlist header: its probe answers any page", async () => {
  const response = serveWidget(new Request("http://app.test/_21id/widget-probe"), "/_21id/widget-probe", "app.test", { ancestors: [], version: () => null });
  expect([response.status, response.headers.get("access-control-allow-origin"), response.headers.get("cache-control")]).toEqual([200, "*", "no-store"]);
});

/** Runs the wrapper's script in a stand-in browser without Connection-Allowlist. */
async function wrapperIn(vendor: string, userAgent: string, gecko: boolean) {
  const answer = serveWidget(new Request("http://app.test/_21id/widget.js"), "/_21id/widget.js", "app.test", { ancestors: [], version: () => null });
  const loaded = Promise.withResolvers<string>();
  const frame = { setAttribute() {}, addEventListener() {} };
  const document = { currentScript: { dataset: {}, src: "http://app.test/_21id/widget.js" }, createElement: () => frame, body: { append: () => loaded.resolve("widget") } };
  new Function("document", "window", "navigator", "parent", "fetch", "addEventListener", await answer.text())(
    document,
    gecko ? { mozInnerScreenX: 0 } : {},
    { vendor, userAgent },
    { postMessage: (message: { type: string }) => loaded.resolve(message.type) },
    async () => new Response("ok"),
    () => {},
  );
  return loaded.promise;
}
const firefox = (version: number) => `Mozilla/5.0 (rv:${version}.0) Gecko/20100101 Firefox/${version}.0`;

test.each([
  ["Safari", "Apple Computer, Inc.", "", false, "widget"],
  ["the tested Firefox", "", firefox(FIREFOX_MINIMUM), true, "widget"],
  ["a newer Firefox", "", firefox(FIREFOX_MINIMUM + 10), true, "widget"],
  ["an older Firefox", "", firefox(FIREFOX_MINIMUM - 1), true, "21id:widget-unsupported"],
  ["a Gecko browser with no version", "", "Mozilla/5.0 Gecko/20100101", true, "21id:widget-unsupported"],
  ["a Chromium without the header", "Google Inc.", "Chrome/120.0 Firefox/999", false, "21id:widget-unsupported"],
])("without the header, %s: %s", async (_, vendor, userAgent, gecko, result) => {
  expect(await wrapperIn(vendor, userAgent, gecko)).toBe(result);
});
