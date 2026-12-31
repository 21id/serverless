// Runs first in every page of a widget (see widgets.ts), before any code of the author.
//
// The headers of the page close most ways out. In Chrome and Edge, Connection-Allowlist also closes
// WebRTC and <link rel="preconnect">. Safari and Firefox have no header for those two, so there this
// file is what stands in the way: it removes WebRTC, and lets a page make only elements from ELEMENTS.
// A frame would bring a new, untouched set of functions, so every way to get one is refused too.
//
// This is a list of the ways we know. A new browser feature can add another one: keep the review, and
// add each new idea to test/fixtures/hostile-widget.
(() => {
  const ELEMENTS = new Set("__ELEMENTS__");
  const HTML = "http://www.w3.org/1999/xhtml";
  // No MathML: WebKit makes any of its elements a link.
  const SVG = "http://www.w3.org/2000/svg";

  const page = document;
  const bound = (f) => Function.prototype.call.bind(f);
  const apply = bound(Function.prototype.apply);
  const define = Object.defineProperty;
  const described = Object.getOwnPropertyDescriptor;
  const own = Object.getOwnPropertyNames;
  const getter = (target, name) => bound(described(target, name).get);
  const text = String;
  const lower = bound(text.prototype.toLowerCase);
  const lastIndex = bound(text.prototype.lastIndexOf);
  const cut = bound(text.prototype.slice);
  const allowed = ELEMENTS.has.bind(ELEMENTS);
  const refuse = () => {
    throw new TypeError("Not available in a 21ID widget");
  };
  const lock = (target, name, change) => {
    const old = described(target, name);
    if (!old.configurable) refuse();
    define(target, name, { ...old, ...change(old), configurable: false, ...("value" in old && { writable: false }) });
  };
  const off = (target, name) => lock(target, name, (old) => ("value" in old ? { value: refuse } : { set: refuse }));
  // A name with a hyphen is a custom element, which is plain by itself.
  const plain = (name) => allowed(lower(name)) || lastIndex(name, "-") > 0;
  // The part after a prefix. An SVG <a> is a link too.
  const unprefixed = (name) => cut(name, lastIndex(name, ":") + 1);
  const drawing = (uri, name) => uri === SVG && lower(unprefixed(name)) !== "a";

  try {
    // Taken before the locks below. The policy names are used up here, so the author cannot make one.
    const types = globalThis.trustedTypes;
    const trusted = types ? types.createPolicy("21id", { createHTML: (value) => value }) : null;
    const trust = trusted ? trusted.createHTML.bind(trusted) : (value) => value;
    types?.createPolicy("default", { createScriptURL: (value) => value });
    const create = Document.prototype.createElement;
    const setHTML = bound(described(Element.prototype, "innerHTML").set);
    const content = getter(HTMLTemplateElement.prototype, "content");
    const local = getter(Element.prototype, "localName");
    const space = getter(Element.prototype, "namespaceURI");
    const all = bound(DocumentFragment.prototype.querySelectorAll);
    const count = getter(NodeList.prototype, "length");
    const replaceIn = bound(Element.prototype.replaceChildren);
    const replaceFragment = bound(DocumentFragment.prototype.replaceChildren);

    const check = (fragment) => {
      const found = all(fragment, "*");
      for (let i = 0; i < count(found); i++) {
        const element = found[i];
        if (space(element) !== HTML) {
          if (!drawing(space(element), local(element))) refuse();
          continue;
        }
        if (!plain(local(element))) refuse();
        // The content of a template is not part of the tree around it.
        if (local(element) === "template") check(content(element));
      }
      return fragment;
    };
    // Parsed aside by the browser itself, checked, and then those very nodes are used.
    const parse = (value) => {
      const aside = apply(create, page, ["template"]);
      setHTML(aside, trust(value === null ? "" : text(value)));
      return check(content(aside));
    };

    // WebRTC, other windows, and pages made by a stylesheet.
    for (const name of own(globalThis)) {
      if (/^(webkit|moz)?RTC|^XSLT|^documentPictureInPicture$|^(Presentation|Payment)Request$/.test(name))
        define(globalThis, name, { value: undefined, writable: false, configurable: false });
    }
    off(globalThis, "open");

    // Text that becomes a page. By name, so that a later addition of this family is refused as well.
    const SINK = /HTML|Markup|^srcdoc$|^parseFromString$|^createContextualFragment$/;
    const PAGE = /^(write|writeln|open|execCommand|createDocument)$/;
    const KEPT = new Set(["innerHTML", "getHTML", "createHTMLDocument"]);
    const TREE = /^(Element|HTML\w*|SVG\w*|MathML\w*|Node|ShadowRoot|DocumentFragment|Document|XMLDocument|DOMImplementation|DOMParser|Range|StaticRange|Selection|Sanitizer)$/;
    for (const name of own(globalThis)) {
      const type = TREE.test(name) && globalThis[name];
      if (typeof type !== "function") continue;
      for (const target of [type, type.prototype])
        for (const member of target ? own(target) : [])
          if ((SINK.test(member) && !KEPT.has(member)) || (PAGE.test(member) && /^(HTML|XML)?Document$|^DOMImplementation$/.test(name))) off(target, member);
    }
    lock(Element.prototype, "innerHTML", () => ({
      set(value) {
        const nodes = parse(value);
        if (local(this) === "template" && space(this) === HTML) replaceFragment(content(this), nodes);
        else replaceIn(this, nodes);
      },
    }));
    lock(ShadowRoot.prototype, "innerHTML", () => ({
      set(value) {
        replaceFragment(this, parse(value));
      },
    }));

    // Making elements one by one.
    lock(Document.prototype, "createElement", ({ value }) => ({
      value: function createElement(name) {
        const wanted = text(name);
        return plain(wanted) ? apply(value, this, [wanted]) : refuse();
      },
    }));
    lock(Document.prototype, "createElementNS", ({ value }) => ({
      value: function createElementNS(from, name) {
        const [uri, wanted] = [text(from), text(name)];
        const known = uri === HTML ? plain(unprefixed(wanted)) : drawing(uri, wanted);
        return known ? apply(value, this, [uri, wanted]) : refuse();
      },
    }));
    // With `extends`, a class of the author would make a built-in element, such as a frame.
    lock(CustomElementRegistry.prototype, "define", ({ value }) => ({
      value: function define(name, type, options) {
        return options ? refuse() : apply(value, this, [name, type]);
      },
    }));

    // Text pasted or dropped into an editable element would be parsed by the browser.
    const prevent = bound(Event.prototype.preventDefault);
    const stop = bound(Event.prototype.stopImmediatePropagation);
    const kind = getter(InputEvent.prototype, "inputType");
    addEventListener(
      "beforeinput",
      (event) => {
        const field = event.composedPath()[0];
        if (/^insertFrom/.test(kind(event)) && !(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement)) {
          prevent(event);
          stop(event);
        }
      },
      true,
    );
    page.currentScript.remove();
  } catch (error) {
    // Half a guard is none: the rest of the page is not read.
    page.documentElement.remove();
    stop();
    throw error;
  }
})();
