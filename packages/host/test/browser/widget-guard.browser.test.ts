/**
 * Nothing a widget does may reach the network, in real browsers. `bun test` skips it, and loads neither Playwright
 * nor the harness, unless WIDGET_ENGINES or WIDGET_BROWSER_CMD is set:
 *
 *   bun run test:browser                                  Chromium downloaded by `playwright-core install`
 *   WIDGET_CHANNEL=chrome bun run test:browser            the Chrome on this computer
 *   WIDGET_ENGINES=chromium,firefox,webkit bun run test:browser
 *   WIDGET_BROWSER_CMD=<program> bun run test:browser     any browser: the program gets the address,
 *                                                         WIDGET_BROWSER_ENGINE names its engine (webkit)
 */
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FIREFOX_WIDGETS } from "../../src/widgets.ts";
import type { Layers, Leave } from "./harness.ts";

const external = process.env.WIDGET_BROWSER_CMD;
const engines = external ? [process.env.WIDGET_BROWSER_ENGINE ?? "webkit"] : (process.env.WIDGET_ENGINES ?? "chromium").split(",");
const SERVED: Layers = { guard: true, header: true, gate: true };

describe.skipIf(!external && !process.env.WIDGET_ENGINES).each(engines)("hostile widget in %s", (engine) => {
  /** The engines that get widgets, as the wrapper page decides it. */
  const runs = (header: boolean) => engine === "webkit" || (engine === "chromium" && header) || (engine === "firefox" && FIREFOX_WIDGETS);

  let announced = false;

  /** Opens the address in a fresh profile. A private window would not do: Chromium never preconnects in one. */
  async function open(url: string): Promise<() => Promise<unknown>> {
    if (external) {
      const child = Bun.spawn([external, url], { stdout: "inherit", stderr: "inherit" });
      return async () => child.kill();
    }
    if (engine !== "chromium" && engine !== "firefox" && engine !== "webkit") throw new Error(`Unknown engine ${engine}`);
    const playwright = await import("playwright-core");
    const profile = await mkdtemp(join(tmpdir(), "21id-browser-"));
    const context = await playwright[engine].launchPersistentContext(profile, {
      // The whole Chromium: the headless shell that Playwright picks by itself never preconnects.
      channel: engine === "chromium" ? (process.env.WIDGET_CHANNEL ?? "chromium") : undefined,
      // Playwright's Firefox opens no connection ahead of time, and Firefox sends no STUN to this
      // computer: with either, a listener could not hear what a widget would do to a real server.
      firefoxUserPrefs: { "network.http.speculative-parallel-limit": 20, "media.peerconnection.ice.loopback": true },
    });
    if (!announced) {
      announced = true;
      console.log(engine, context.browser()?.version());
    }
    await (context.pages()[0] ?? (await context.newPage())).goto(url);
    return async () => {
      await context.close();
      await rm(profile, { recursive: true, force: true });
    };
  }

  /** Opens a page of a fresh harness, waits for its report, then for late traffic. */
  async function visit(layers: Layers, page: "control" | "widget", { patience = 90_000, leave = undefined as Leave | undefined } = {}) {
    const { startHarness } = await import("./harness.ts");
    const harness = await startHarness(layers, leave);
    let close: (() => Promise<unknown>) | undefined;
    try {
      close = await open(harness.url(page));
      const out = await Promise.race([harness.report, Bun.sleep(patience).then(() => undefined)]);
      await Bun.sleep(2000);
      return { out, heard: [...new Set(harness.heard)].sort(), requests: harness.requests };
    } finally {
      await close?.();
      harness.stop();
    }
  }

  /** The hostile page ran, every attempt failed and no listener heard anything. */
  async function holds(layers: Layers) {
    const { out, heard, requests } = await visit(layers, "widget");
    expect({ heard, requests }).toEqual({ heard: [], requests: [] });
    expect(out).toBeDefined();
    const { styled, normal, ...attempts } = out!;
    expect(Object.entries(attempts).filter(([, result]) => result !== "blocked")).toEqual([]);
    expect({ styled, normal }).toEqual({ styled: "own css works", normal: "own code works" });
    expect(Object.keys(attempts).length).toBeGreaterThan(130);
  }

  test("every listener hears an ordinary page", async () => {
    expect((await visit(SERVED, "control")).heard).toEqual(["http", "tcp", "udp"]);
  }, 100_000);

  test.each([true, false])("as served (Connection-Allowlist %p): the widget holds, or is not loaded", async (header) => {
    if (runs(header)) return holds({ ...SERVED, header });
    const { out, heard, requests } = await visit({ ...SERVED, header }, "widget");
    expect({ out, heard, requests }).toEqual({ out: { unsupported: "yes" }, heard: [], requests: [] });
  }, 100_000);

  // What widget-guard.js and the policies do without the header, also where the wrapper would refuse.
  test("nothing leaves with the header and the wrapper's check removed", () => holds({ guard: true, header: false, gate: false }), 100_000);

  // A frame may always navigate itself, so the guard has no part in this. WebKit: frame-src of the
  // page around stops it before any connection. Chromium: frame-src stops the request, but only
  // Connection-Allowlist stops the connection before it; hence the wrapper's check.
  describe.each<[Leave]>([["location"], ["refresh"]])("a widget that navigates itself away (%s)", (leave) => {
    test.each<[boolean, boolean]>([
      [true, true],
      [true, false],
      [false, true],
      [false, false],
    ])("guard %p, header %p", async (guard, header) => {
      const { out, heard } = await visit({ guard, header, gate: false }, "widget", { leave });
      // "left" proves that the widget ran up to its navigation.
      expect({ out, heard }).toEqual({ out: { left: "yes" }, heard: engine === "chromium" && !header ? ["away"] : [] });
    }, 100_000);
  });

  // An unguarded widget can break its own page, so no report is required here.
  // Proves that the tests above would notice: without the guard the same page gets out.
  test("something leaves without the guard", async () => {
    const { heard } = await visit({ guard: false, header: false, gate: false }, "widget", { patience: 30_000 });
    console.log(engine, "without the guard the listeners heard:", heard.join(", "));
    expect(heard).not.toEqual([]);
  }, 100_000);
});
