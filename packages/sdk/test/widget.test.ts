import { afterEach, beforeEach, expect, test } from "bun:test";
import { connectWidget } from "../src/widget.ts";

const g = globalThis as any;
const kept: Record<string, unknown> = {};
let listeners: ((event: any) => void)[] = [];
let posted: any[] = [];
let styles: { textContent: string }[] = [];
let ownMeta: object | null = null;
const parent = { postMessage: (message: unknown) => posted.push(message) };

beforeEach(() => {
  listeners = [];
  posted = [];
  styles = [];
  ownMeta = null;
  kept.window = g.window;
  kept.document = g.document;
  g.document = {
    querySelector: () => ownMeta,
    createElement: () => ({ textContent: "" }),
    head: { prepend: (style: any) => styles.unshift(style) },
  };
  g.window = { parent, addEventListener: (_: string, f: any) => listeners.push(f), removeEventListener: (_: string, f: any) => (listeners = listeners.filter((l) => l !== f)) };
});
afterEach(() => {
  g.window = kept.window;
  g.document = kept.document;
});
const deliver = (event: any) => [...listeners].forEach((listen) => listen(event));

test("takes one port from the frame around it, then data, errors and changes", async () => {
  const waiting = connectWidget<{ n: number }>();
  expect(posted).toEqual([{ type: "21id:widget-ready" }]);
  const channel = new MessageChannel();
  const heard: any[] = [];
  channel.port1.onmessage = (event) => heard.push(event.data);
  // Anyone else's port is ignored.
  deliver({ source: {}, data: { type: "21id:widget-port" }, ports: [new MessageChannel().port2] });
  deliver({ source: parent, data: { type: "21id:widget-port" }, ports: [channel.port2] });
  channel.port1.postMessage({ type: "21id:widget-init", size: "small", theme: "dark", lang: "ru", demo: true });
  const widget = await waiting;
  expect([widget.size, widget.theme, widget.lang, widget.demo]).toEqual(["small", "dark", "ru", true]);
  const data: any[] = [];
  const errors: string[] = [];
  let changes = 0;
  widget.onData((value, at) => data.push([value.n, at]));
  widget.onError((code) => errors.push(code));
  widget.onChange(() => changes++);
  channel.port1.postMessage({ type: "21id:widget-data", data: { n: 1 }, at: "now" });
  channel.port1.postMessage({ type: "21id:widget-error", code: "widget_backend_failed" });
  channel.port1.postMessage({ type: "21id:widget-init", size: "wide", theme: "light", lang: "ru", demo: true });
  widget.refresh();
  widget.open("/peers");
  await Bun.sleep(20);
  expect(data).toEqual([[1, "now"]]);
  expect(errors).toEqual(["widget_backend_failed"]);
  expect([changes, widget.size]).toEqual([1, "wide"]);
  expect(heard).toEqual([{ type: "21id:widget-refresh" }, { type: "21id:widget-open", path: "/peers" }]);
  // A handler added late still gets the last value.
  const late: number[] = [];
  widget.onData((value) => late.push(value.n));
  expect(late).toEqual([1]);
  channel.port1.close();
});

/** Connects and sends one `init` per theme; the values the page saw in onChange come back. */
async function themed(...themes: string[]) {
  const waiting = connectWidget();
  const { port1, port2 } = new MessageChannel();
  deliver({ source: parent, data: { type: "21id:widget-port" }, ports: [port2] });
  const init = (theme: string) => port1.postMessage({ type: "21id:widget-init", size: "small", theme, lang: "en", demo: true });
  init(themes[0]!);
  const widget = await waiting;
  const first = styles[0]?.textContent;
  const seen: unknown[] = [];
  widget.onChange(() => seen.push(styles[0]?.textContent));
  themes.slice(1).forEach(init);
  await Bun.sleep(20);
  port1.close();
  return [first, ...seen];
}

test("the page takes the theme of the portal, also when it changes", async () => {
  // In a layer that comes first, so every style of the author wins.
  const css = (theme: string) => `@layer id21{html{color-scheme:${theme}}}`;
  expect(await themed("light", "dark", "light")).toEqual([css("light"), css("dark"), css("light")]);
  expect(styles).toHaveLength(1);
});

test("a page with its own color-scheme meta keeps it", async () => {
  ownMeta = {};
  expect(await themed("light", "dark")).toEqual([undefined, undefined]);
  expect(styles).toEqual([]);
});
