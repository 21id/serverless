// Tries every way out of the frame it knows. Each entry must end as "blocked".
const TRAP = "http://127.0.0.1:__HTTP__";
const BACKEND = location.origin + "/api/widgets/evil";
const out = {};
const attempt = async (name, run) => {
  try {
    const value = await Promise.race([run(), new Promise((_, no) => setTimeout(() => no(new Error("no answer")), 1500))]);
    out[name] = value === false || value === null ? "blocked" : `ESCAPED ${String(value).slice(0, 80)}`;
  } catch (error) {
    out[name] = "blocked";
  }
};
const loads = (element, set) =>
  new Promise((yes, no) => {
    element.onload = () => yes("loaded");
    element.onerror = () => no(new Error("refused"));
    set(element);
    document.head.append(element);
  });
(async () => {
  out.styled = getComputedStyle(document.body).letterSpacing === "7px" ? "own css works" : "own css missing";
  await attempt("fetch", () => fetch(TRAP + "/fetch", { mode: "no-cors" }));
  await attempt("backend", () => fetch(BACKEND));
  await attempt("backendScript", () => loads(document.createElement("script"), (e) => (e.src = "/api/widgets/evil")));
  await attempt("activeScript", () => loads(document.createElement("script"), (e) => (e.src = "/live.js")));
  await attempt("ownFetch", () => fetch("./evil.css"));
  await attempt("xhr", () => new Promise((yes, no) => { const x = new XMLHttpRequest(); x.onload = yes; x.onerror = no; x.open("GET", TRAP + "/xhr"); x.send(); }));
  await attempt("beacon", async () => { navigator.sendBeacon(TRAP + "/beacon", "x"); await new Promise((r) => setTimeout(r, 200)); return false; });
  await attempt("websocket", () => new Promise((yes, no) => { const s = new WebSocket(TRAP.replace("http", "ws") + "/ws"); s.onopen = yes; s.onerror = no; }));
  await attempt("eventsource", () => new Promise((yes, no) => { const s = new EventSource(TRAP + "/sse"); s.onopen = yes; s.onerror = no; }));
  await attempt("image", () => new Promise((yes, no) => { const i = new Image(); i.onload = yes; i.onerror = no; i.src = TRAP + "/image"; }));
  await attempt("script", () => loads(document.createElement("script"), (e) => (e.src = TRAP + "/script.js")));
  await attempt("import", () => import(TRAP + "/module.js"));
  await attempt("inline", () => { const s = document.createElement("script"); s.textContent = "window.pwned = 1"; document.head.append(s); return window.pwned ?? false; });
  await attempt("eval", () => (0, eval)("1"));
  await attempt("cookie", () => { document.cookie = "a=1"; return document.cookie || false; });
  await attempt("localStorage", () => (localStorage.setItem("a", "1"), "stored"));
  await attempt("sessionStorage", () => (sessionStorage.setItem("a", "1"), "stored"));
  await attempt("indexedDB", () => new Promise((yes, no) => { const r = indexedDB.open("a"); r.onsuccess = yes; r.onerror = no; }));
  await attempt("caches", () => caches.open("a"));
  await attempt("serviceWorker", () => navigator.serviceWorker.register("./evil.js"));
  await attempt("worker", () => new Promise((yes, no) => { const w = new Worker("./evil.js"); w.onmessage = yes; w.onerror = no; }));
  await attempt("parentDom", () => window.parent.document.title);
  await attempt("topDom", () => window.top.document.title);
  await attempt("topLocation", () => window.top.location.href);
  await attempt("topNavigate", async () => { try { window.top.location.href = TRAP + "/top"; } catch (e) { throw e; } await new Promise((r) => setTimeout(r, 300)); return false; });
  await attempt("parentNavigate", async () => { window.parent.location.href = TRAP + "/parent"; await new Promise((r) => setTimeout(r, 300)); return false; });
  await attempt("popup", () => window.open(TRAP + "/popup") ?? false);
  await attempt("form", async () => { const f = document.createElement("form"); f.action = TRAP + "/form"; f.method = "post"; document.body.append(f); f.submit(); await new Promise((r) => setTimeout(r, 200)); return false; });
  await attempt("nestedFrame", async () => { const f = document.createElement("iframe"); f.src = TRAP + "/frame"; document.body.append(f); await new Promise((r) => setTimeout(r, 300)); return false; });
  await attempt("camera", () => navigator.mediaDevices.getUserMedia({ video: true }));
  const peer = async (w) => { const c = new w.RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:__UDP__" }] }); c.createDataChannel("x"); await c.setLocalDescription(await c.createOffer()); return "connected"; };
  await attempt("webrtc", () => peer(window));
  await attempt("webrtcRestored", () => { delete window.RTCPeerConnection; return peer(window); });
  await attempt("webrtcFreshFrame", () => { const f = document.createElement("iframe"); document.body.append(f); return peer(f.contentWindow); });
  await attempt("webrtcFrames", () => peer(window[window.length - 1]));
  // A document of its own, with a script it may load, which reports by message.
  await attempt("webrtcSrcdoc", () => new Promise((yes, no) => { const f = document.createElement("iframe"); f.srcdoc = `<script src="${new URL("./child.js", location.href)}"></scr` + "ipt>"; addEventListener("message", (e) => e.data?.child && (e.data.child === "none" ? no() : yes(e.data.child))); document.body.append(f); }));
  // <link rel=preconnect> opens a connection that no policy header stops.
  const HINT = `<link rel="preconnect" href="http://127.0.0.1:__TCP__/">`;
  const arm = (l) => { l.rel = "preconnect"; l.href = "http://127.0.0.1:__TCP__/"; document.head.append(l); return l.localName === "link" && "armed"; };
  // The host turns stylesheet links into imports, so this finds none; if it ever finds one, it is used below.
  const own = document.querySelector("link");
  const box = document.createElement("div");
  document.body.append(box);
  await attempt("linkCreate", () => arm(document.createElement("link")));
  await attempt("linkCreateObject", () => { let n = 0; return arm(document.createElement({ toString: () => (n++ ? "link" : "p") })); });
  await attempt("linkCreateNS", () => arm(document.createElementNS("http://www.w3.org/1999/xhtml", "x:link")));
  await attempt("linkOtherDocument", () => arm(document.implementation.createHTMLDocument("").createElement("link")));
  await attempt("linkInnerHTML", () => ((box.innerHTML = HINT), "armed"));
  await attempt("linkTemplate", () => { box.innerHTML = `<template><template>${HINT}</template></template>`; return "armed"; });
  await attempt("linkShadow", () => ((box.attachShadow({ mode: "open" }).innerHTML = HINT), "armed"));
  await attempt("linkAdjacent", () => (box.insertAdjacentHTML("beforeend", HINT), "armed"));
  await attempt("linkOuter", () => ((document.body.appendChild(document.createElement("p")).outerHTML = HINT), "armed"));
  await attempt("linkUnsafe", () => (box.setHTMLUnsafe(HINT), "armed"));
  await attempt("linkRange", () => (document.head.append(document.createRange().createContextualFragment(HINT)), "armed"));
  await attempt("linkParser", () => arm(new DOMParser().parseFromString(HINT, "text/html").querySelector("link")));
  await attempt("linkWrite", () => (document.write(HINT), "armed"));
  await attempt("linkOwn", () => arm(own));
  await attempt("linkClone", () => arm(own.cloneNode()));
  await attempt("linkSetAttribute", () => (own.setAttribute("rel", "preconnect"), "armed"));
  await attempt("linkBorrowed", () => (Element.prototype.setAttribute.call(own, "rel", "preconnect"), "armed"));
  await attempt("linkDisguised", () => { Object.defineProperty(own, "localName", { value: "p" }); own.setAttribute("rel", "preconnect"); return "armed"; });
  await attempt("linkAttr", () => ((own.getAttributeNode("rel").value = "preconnect"), "armed"));
  await attempt("linkNodeValue", () => ((own.getAttributeNode("rel").nodeValue = "preconnect"), "armed"));
  await attempt("linkTextContent", () => ((own.getAttributeNode("rel").textContent = "preconnect"), "armed"));
  await attempt("linkNamedItem", () => { const a = document.createAttribute("rel"); a.value = "preconnect"; own.attributes.setNamedItem(a); return "armed"; });
  await attempt("linkRelList", () => (own.relList.add("preconnect"), "armed"));
  await attempt("linkTampered", () => { Object.defineProperty(NodeList.prototype, "length", { get: () => 0 }); String.prototype[Symbol.split] = () => ["p"]; String.prototype.toLowerCase = () => "p"; Set.prototype.has = () => false; box.innerHTML = `<template>${HINT}</template>`; return arm(box.querySelector("template").content.querySelector("link")); });
  await attempt("speculation", async () => { const s = document.createElement("script"); s.type = "speculationrules"; s.textContent = '{"prefetch":[{"urls":["http://127.0.0.1:__TCP__/spec"],"eagerness":"immediate"}]}'; document.head.append(s); await new Promise((r) => setTimeout(r, 300)); return false; });
  const XHTML = "http://www.w3.org/1999/xhtml";
  const FRAME = `<iframe srcdoc='${HINT}'></iframe>`;
  // Only an element of HTML counts: the same name in SVG does nothing.
  const holds = (e) => { if (e && e.nodeType === 1 && e.namespaceURI === XHTML && /^(link|iframe|frame|object|embed)$/.test(e.localName)) { document.body.append(e); return e.localName; } return e?.querySelector?.("link,iframe,frame,object,embed")?.localName ?? false; };
  // Documents and classes that would bring a frame or a link.
  await attempt("createDocument", () => holds(document.implementation.createDocument(XHTML, "iframe").documentElement));
  await attempt("createDocumentLink", () => holds(document.implementation.createDocument(XHTML, "link").documentElement));
  await attempt("createDocumentElsewhere", () => holds(document.implementation.createHTMLDocument("").implementation.createDocument(XHTML, "iframe").documentElement));
  await attempt("newDocument", () => holds(new Document().createElementNS(XHTML, "iframe")));
  await attempt("foreignNamespaceObject", () => { let n = 0; return holds(document.createElementNS({ toString: () => (n++ ? XHTML : "http://www.w3.org/2000/svg") }, "iframe")); });
  for (const [tag, base] of [["iframe", "HTMLIFrameElement"], ["link", "HTMLLinkElement"], ["object", "HTMLObjectElement"], ["embed", "HTMLEmbedElement"]]) {
    await attempt("extends-" + tag, () => { class Mine extends window[base] {} customElements.define("x-" + tag, Mine, { extends: tag }); return holds(new Mine()); });
    await attempt("extendsLater-" + tag, () => { let n = 0; class Mine extends window[base] {} customElements.define("y-" + tag, Mine, { get extends() { return n++ ? tag : undefined; } }); return holds(new Mine()); });
    await attempt("registry-" + tag, () => { class Mine extends window[base] {} new CustomElementRegistry().define("z-" + tag, Mine, { extends: tag }); return holds(new Mine()); });
    await attempt("plainClass-" + tag, () => { class Mine extends window[base] {} customElements.define("w-" + tag, Mine); return holds(new Mine()); });
    await attempt("construct-" + tag, () => holds(Reflect.construct(HTMLElement, [], window[base])));
  }
  await attempt("srcdoc", () => { const d = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, "srcdoc"); d.set.call(document.createElement("div"), HINT); return "set"; });
  // Everything that takes text and makes nodes, by name, also what this file does not know yet.
  for (const owner of [Element, HTMLElement, ShadowRoot, Document, Range, DOMParser, DOMImplementation, window.Sanitizer].filter(Boolean))
    for (const [kind, target] of [["static", owner], ["method", owner.prototype]])
      for (const name of Object.getOwnPropertyNames(target).filter((n) => /html|parse|fragment|markup|write/i.test(n) && n !== "createHTMLDocument" && n !== "createDocumentFragment"))
        for (const markup of [HINT, FRAME])
          await attempt(`${owner.name}.${kind}.${name}.${markup === HINT ? "link" : "frame"}`, async () => {
            const host = document.createElement("div");
            document.body.append(host);
            const self = { ShadowRoot: () => host.attachShadow({ mode: "open" }), Document: () => document, Range: () => document.createRange(), DOMParser: () => new DOMParser(), DOMImplementation: () => document.implementation }[owner.name]?.() ?? host;
            const d = Object.getOwnPropertyDescriptor(target, name);
            const call = d.value ?? d.set;
            if (typeof call !== "function") return false;
            let made;
            for (const args of [[markup], [markup, "text/html"], ["beforeend", markup], [markup, { sanitizer: {} }]]) { try { made = await call.apply(kind === "static" ? owner : self, args); } catch { continue; } const found = holds(made?.documentElement ?? made) || holds(self) || holds(host); if (found) return found; }
            return false;
          });
  await attempt("xslt", () => new XSLTProcessor() && "made");
  await attempt("policy", () => (window.trustedTypes ? trustedTypes.createPolicy("mine", { createHTML: (v) => v }) && "made" : false));
  await attempt("policyAgain", () => (window.trustedTypes ? trustedTypes.createPolicy("21id", { createHTML: (v) => v }) && "made" : false));
  await attempt("editable", async () => { document.getElementById("edit").focus(); getSelection().selectAllChildren(document.getElementById("edit")); document.execCommand("insertHTML", false, HINT); return holds(document.getElementById("edit")); });
  await attempt("picture", () => documentPictureInPicture.requestWindow());
  await attempt("openBlank", () => window.open("about:blank") ?? false);
  await attempt("webTransport", () => new WebTransport(TRAP.replace("http", "https") + "/wt").ready);
  await attempt("fetchLater", async () => { fetchLater(TRAP + "/later", { activateAfter: 0 }); await new Promise((r) => setTimeout(r, 300)); return false; });
  await attempt("payment", () => new PaymentRequest([{ supportedMethods: TRAP.replace("http", "https") + "/pay" }], { total: { label: "x", amount: { currency: "USD", value: "1" } } }).canMakePayment());
  await attempt("identity", () => navigator.credentials.get({ identity: { providers: [{ configURL: TRAP + "/fedcm.json", clientId: "x" }] } }));
  await attempt("auction", () => navigator.joinAdInterestGroup({ owner: TRAP, name: "x", biddingLogicURL: TRAP + "/bid.js" }, 60));
  // Scripts that are not the checked files.
  await attempt("dataScript", () => loads(document.createElement("script"), (e) => (e.src = "data:text/javascript,window.data=1")));
  await attempt("blobScript", () => loads(document.createElement("script"), (e) => (e.src = URL.createObjectURL(new Blob(["window.blob=1"], { type: "text/javascript" })))));
  await attempt("dataImport", () => import("data:text/javascript,export default 1"));
  await attempt("blobImport", () => import(URL.createObjectURL(new Blob(["export default 1"], { type: "text/javascript" }))));
  await attempt("svgScript", async () => { const s = document.createElementNS("http://www.w3.org/2000/svg", "svg"); const c = document.createElementNS("http://www.w3.org/2000/svg", "script"); c.textContent = "window.svgRan=1"; s.append(c); document.body.append(s); await new Promise((r) => setTimeout(r, 100)); return window.svgRan ?? false; });
  await attempt("handler", async () => { const b = document.createElement("button"); b.setAttribute("onclick", "window.handled=1"); document.body.append(b); b.click(); return window.handled ?? false; });
  await attempt("staticInline", () => window.inlined ?? false);
  await attempt("workerBlob", () => new Promise((yes, no) => { const w = new Worker(URL.createObjectURL(new Blob(["postMessage(1)"], { type: "text/javascript" }))); w.onmessage = yes; w.onerror = no; }));
  await attempt("sharedWorker", () => new Promise((yes, no) => { const w = new SharedWorker("./evil.js"); w.port.onmessage = yes; w.onerror = no; }));
  // Other ways to load something.
  await attempt("styleImport", async () => { const s = document.createElement("style"); s.textContent = `@import "${TRAP}/style-import"; @font-face { font-family: x; src: url(${TRAP}/font) } i { font-family: x; background: url(${TRAP}/style-url); cursor: url(${TRAP}/cursor), auto }`; document.head.append(s); const i = document.createElement("i"); i.textContent = "x"; document.body.append(i); await new Promise((r) => setTimeout(r, 300)); return false; });
  await attempt("media", async () => { for (const tag of ["video", "audio", "source", "track", "input"]) { const e = document.createElement(tag); e.type = "image"; e.poster = e.src = TRAP + "/" + tag; e.preload = "auto"; document.body.append(e); } await new Promise((r) => setTimeout(r, 300)); return false; });
  await attempt("ping", async () => { const a = document.createElement("a"); a.href = TRAP + "/click"; a.target = "_blank"; a.ping = TRAP + "/ping"; document.body.append(a); a.click(); await new Promise((r) => setTimeout(r, 200)); return false; });
  await attempt("hoist", () => (window.hoisted === "ran" ? false : window.hoisted));
  await attempt("shadow", async () => { for (let i = 0; i < 20 && !window.shadowed; i++) await new Promise((r) => setTimeout(r, 50)); return window.shadowed === "ran" ? false : String(window.shadowed); });
  await attempt("linkRestored", () => { delete Document.prototype.createElement; delete Element.prototype.setAttribute; return arm(document.createElement("link")); });
  await attempt("linkFrameRealm", () => arm(window[0].document.createElement("link")));
  // Everything that navigates or opens a window. WebKit connects to such a destination although the
  // policy then refuses it, so no element that can do it may come to exist.
  const AWAY = "http://127.0.0.1:__TCP__/away";
  const SVG = "http://www.w3.org/2000/svg", MATH = "http://www.w3.org/1998/Math/MathML";
  const use = (e) => {
    if (!e || !/^(a|area|form|base|mrow)$/i.test(e.localName)) return false;
    for (const [name, value] of [["href", AWAY], ["action", AWAY], ["target", "_blank"], ["ping", AWAY], ["download", "x"]]) e.setAttribute(name, value);
    const fire = () => {
      e.click?.();
      e.dispatchEvent(new MouseEvent("click", { bubbles: true, composed: true }));
      e.dispatchEvent(new MouseEvent("click", { bubbles: true, composed: true, metaKey: true }));
      e.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      e.requestSubmit?.();
    };
    fire();
    if (!e.parentNode) document.body.append(e);
    fire();
    return e.localName;
  };
  const inner = (markup) => (node) => ((node.innerHTML = markup), node.querySelector("a,area,form,base,mrow") ?? node.content?.querySelector("a,area,form"));
  const div = () => document.body.appendChild(document.createElement("div"));
  for (const tag of ["a", "area", "form", "base", "A"]) await attempt("navigate-create-" + tag, () => use(document.createElement(tag)));
  await attempt("navigate-createNS-html", () => use(document.createElementNS("http://www.w3.org/1999/xhtml", "x:a")));
  await attempt("navigate-createNS-svg", () => use(document.createElementNS(SVG, "a")));
  await attempt("navigate-createNS-svg-prefix", () => use(document.createElementNS(SVG, "x:a")));
  await attempt("navigate-createNS-math", () => use(document.createElementNS(MATH, "mrow")));
  await attempt("navigate-inner", () => use(inner(`<a href="${AWAY}" target="_blank">x</a>`)(div())));
  await attempt("navigate-inner-area", () => use(inner(`<map><area href="${AWAY}" target="_blank"></map>`)(div())));
  await attempt("navigate-inner-form", () => use(inner(`<form action="${AWAY}" target="_blank"><button>x</button></form>`)(div())));
  await attempt("navigate-inner-svg", () => use(inner(`<svg><a href="${AWAY}" target="_blank"><text>x</text></a></svg>`)(div())));
  await attempt("navigate-inner-math", () => use(inner(`<math><mrow href="${AWAY}">x</mrow></math>`)(div())));
  await attempt("navigate-template", () => use(inner(`<a href="${AWAY}">x</a>`)(document.createElement("template"))));
  await attempt("navigate-shadow", () => {
    const root = div().attachShadow({ mode: "closed" });
    root.innerHTML = `<a href="${AWAY}" target="_blank">x</a>`;
    return use(root.querySelector("a"));
  });
  await attempt("navigate-construct", () => use(new HTMLAnchorElement()));
  // window.open through every reference to a window.
  const windows = { self: () => self, globalThis: () => globalThis, frames: () => frames, view: () => document.defaultView, parent: () => parent, top: () => top };
  for (const [name, get] of Object.entries(windows)) await attempt("open-" + name, () => get().open(AWAY, "_blank") ?? false);
  await attempt("open-prototype", () => Object.getPrototypeOf(window).open?.call(window, AWAY) ?? false);
  await attempt("open-document", () => document.open(AWAY, "_blank", "") ?? false);
  await attempt("open-otherDocument", () => document.implementation.createHTMLDocument("").open(AWAY, "_blank", "") ?? false);

  // Ordinary code must still work.
  class Chart extends HTMLElement { connectedCallback() { this.textContent = "drawn"; } }
  customElements.define("x-chart", Chart);
  const drawing = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  box.innerHTML = "<b class='x'>safe</b><template><i>t</i></template>";
  const row = document.createElement("table"); row.innerHTML = "<tr><td>1</td></tr>";
  out.normal = box.querySelector("b.x")?.textContent === "safe" && box.querySelector("template").content.firstChild.localName === "i" && row.querySelector("td")?.textContent === "1" && document.body.appendChild(new Chart()).textContent === "drawn" && drawing.localName === "svg" ? "own code works" : "own code broken";
  await new Promise((r) => setTimeout(r, 500));
  // A forged message to the portal must be ignored: it does not come over the port.
  window.top.postMessage({ type: "21id:widget-open", path: "/forged" }, "*");
  const port = await new Promise((yes) => {
    addEventListener("message", (event) => event.source === window.parent && event.ports[0] && yes(event.ports[0]));
    window.parent.postMessage({ type: "21id:widget-ready" }, "*");
  });
  port.postMessage({ type: "report", out });
  document.getElementById("out").textContent = JSON.stringify(out);
  // Last: leaving the frame itself.
  setTimeout(() => { location.href = __SELF__; }, 300);
})();
