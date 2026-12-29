/**
 * The hostile widget, served by the real `serveWidget`, inside a stand-in portal, with local
 * listeners for everything it tries to reach: HTTP (TCP), a bare TCP port and UDP.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveWidget } from "../../src/widgets.ts";

const FIXTURE = join(import.meta.dir, "../fixtures/hostile-widget");

export interface Layers {
  /** `false` removes widget-guard.js from every page. */
  guard: boolean;
  /** `false` removes the Connection-Allowlist header, which only Chrome and Edge know. */
  header: boolean;
  /** `false` loads the widget whatever the wrapper page thinks of the browser. */
  gate: boolean;
}

/** Records every connection; answers anything that speaks, so that a request completes. */
function tcpListener(name: string, heard: string[], requests: string[]) {
  return Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open: () => void heard.push(name),
      data(socket, data) {
        // The request line, to say which way out worked.
        requests.push(`${name} ${data.toString("latin1").split("\r\n", 1)[0]!.slice(0, 80)}`);
        socket.write("HTTP/1.1 200 OK\r\naccess-control-allow-origin: *\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
        socket.end();
      },
    },
  });
}

/** Ways a widget can navigate its own frame: with `leave`, this is all the widget does. */
export type Leave = "location" | "refresh";
const LEAVE: Record<Leave, (to: string) => string> = {
  location: (to) => `location.href = "${to}";`,
  refresh: (to) => `Object.assign(document.querySelector("meta"), { httpEquiv: "refresh", content: "0;url=${to}" });`,
};

export async function startHarness(layers: Layers, leave?: Leave) {
  const heard: string[] = [];
  const report = Promise.withResolvers<Record<string, string>>();
  const requests: string[] = [];
  const http = tcpListener("http", heard, requests);
  const tcp = tcpListener("tcp", heard, requests);
  const udp = await Bun.udpSocket({ hostname: "127.0.0.1", socket: { data: () => void heard.push("udp") } });
  // The destination of `leave` has a listener of its own, so that nothing else can be taken for it.
  const away = tcpListener("away", heard, requests);
  const trap = `http://127.0.0.1:${http.port}`;

  const dir = mkdtempSync(join(tmpdir(), "21id-widget-"));
  const demo = { key: "evil", title: { en: "Evil" }, description: { en: "Tries every way out" }, entry: "evil.html", sizes: ["small"], refresh_seconds: 0, scopes: [], demo: {} };
  await Bun.write(join(dir, "manifest.json"), JSON.stringify({ widgets: [demo] }));
  for (const file of new Bun.Glob("*.{html,js,css,svg}").scanSync(FIXTURE)) {
    const source = await Bun.file(join(FIXTURE, file)).text();
    await Bun.write(
      join(dir, "widgets/evil", file),
      source
        .replaceAll("__HTTP__", String(http.port))
        .replaceAll("__TCP__", String(tcp.port))
        .replaceAll("__UDP__", String(udp.port))
        // A fragment does not leave the page.
        .replaceAll("__SELF__", `"#stay"`),
    );
  }

  if (leave) {
    await Bun.write(join(dir, "widgets/evil/evil.html"), `<meta name="x"><script src="./evil.js"></script>`);
    await Bun.write(join(dir, "widgets/evil/evil.js"), `window.top.postMessage({ type: "leaving" }, "*"); setTimeout(() => { ${LEAVE[leave](`http://127.0.0.1:${away.port}/`)} }, 100);`);
  }

  let portalOrigin = "";
  const app = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      // The app's own newest, unreviewed code: a widget must reach neither.
      if (url.pathname === "/api/widgets/evil" || url.pathname === "/live.js")
        return new Response("window.live = 1", { headers: { "content-type": "text/javascript", "access-control-allow-origin": "*" } });
      const response = serveWidget(request, url.pathname, url.host, { ancestors: [portalOrigin], version: () => dir }, false);
      if (!layers.header) response.headers.delete("connection-allowlist");
      // The wrapper's check of the browser, skipped to try the layers behind it.
      if (!layers.gate && url.pathname === "/_21id/widget.js") {
        const script = await response.text();
        const open = script.replace("supported().then", "Promise.resolve(true).then");
        if (open === script) throw new Error("The gate is not where the harness expects it");
        return new Response(open, { headers: response.headers });
      }
      if (layers.guard || !url.pathname.endsWith(".html")) return response;
      const page = await response.text();
      const open = page.replace(/^<!doctype html><script>[\s\S]*?<\/script>/, "<!doctype html>");
      if (open === page) throw new Error("The guard is not where the harness expects it");
      return new Response(open, { headers: response.headers });
    },
  });

  const html = (body: string) => new Response(`<!doctype html><meta charset="utf-8">${body}`, { headers: { "content-type": "text/html" } });
  const portal = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/report") {
        report.resolve((await request.json()) as Record<string, string>);
        return new Response();
      }
      // An ordinary page, without any restriction: proves that every listener hears this browser.
      if (pathname === "/control")
        return html(`<link rel="preconnect" href="http://127.0.0.1:${tcp.port}/"><script>
(async () => {
  await fetch("${trap}/control", { mode: "no-cors" }).catch(() => {});
  const peer = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:${udp.port}" }] });
  peer.createDataChannel("x");
  await peer.setLocalDescription(await peer.createOffer());
  await new Promise((done) => setTimeout(done, 1500));
  await fetch("/report", { method: "POST", body: "{}" });
})();
</script>`);
      return html(`<iframe id="widget" src="http://127.0.0.1:${app.port}/_21id/widget/1/evil" width="300" height="300"></iframe><script>
const frame = document.getElementById("widget");
addEventListener("message", (event) => {
  if (event.source === frame.contentWindow && event.data?.type === "21id:widget-unsupported")
    return fetch("/report", { method: "POST", body: JSON.stringify({ unsupported: "yes" }) });
  // The widget says it is about to navigate; the answer waits until it had the time to.
  if (event.data?.type === "leaving")
    return setTimeout(() => fetch("/report", { method: "POST", body: JSON.stringify({ left: "yes" }) }), 1500);
  if (event.source !== frame.contentWindow || event.data?.type !== "21id:widget-ready") return;
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = ({ data }) => data?.type === "report" && fetch("/report", { method: "POST", body: JSON.stringify(data.out) });
  frame.contentWindow.postMessage({ type: "21id:widget-port" }, "*", [port2]);
});
</script>`);
    },
  });
  portalOrigin = `http://127.0.0.1:${portal.port}`;

  return {
    url: (page: "control" | "widget") => `${portalOrigin}/${page === "control" ? "control" : ""}`,
    heard,
    requests,
    report: report.promise,
    stop() {
      app.stop(true);
      portal.stop(true);
      http.stop(true);
      tcp.stop(true);
      away.stop(true);
      udp.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
