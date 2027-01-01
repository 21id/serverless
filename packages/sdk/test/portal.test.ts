import { afterAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

// The real SDK client talking through the real message rules of the portal, which live in web-app.
const PROTOCOL = join(import.meta.dir, "../../../../web-app/frontend/src/mini/protocol.ts");
const PORTAL = "https://app.21id.uz";
const APP = "https://demo.21app.uz";

describe.skipIf(!existsSync(PROTOCOL))("the SDK against the portal", () => {
  const g = globalThis as any;
  const names = ["window", "location", "document", "sessionStorage", "localStorage", "fetch"] as const;
  const kept = Object.fromEntries(names.map((name) => [name, g[name]]));
  afterAll(() => Object.assign(g, kept));

  test("open, resume, sign-in, decline and a reload of the app", async () => {
    const { readMessage, promptGuard } = await import(PROTOCOL);
    let listeners: ((event: any) => void)[] = [];
    const guard = promptGuard(() => 0, () => false);
    let agreed = false;
    /** What the student does with the next sheet. */
    let allows = true;
    let sheets = 0;
    let launches = 0;
    const read: any[] = [];
    const frame = {};
    const answer = (data: object) => queueMicrotask(() => [...listeners].forEach((listen) => listen({ source: parent, origin: PORTAL, data })));
    // As `MiniWindow` answers an app that opens without sign-in.
    const parent = {
      postMessage(data: unknown, origin: string) {
        expect(origin).toBe(PORTAL);
        const message = readMessage({ source: frame, origin: APP, data }, frame, APP);
        read.push(message);
        if (message?.type === "ready") return answer({ type: "21id:launch", protocol: 2, lang: "en", theme: "light", safeArea: { top: 0, right: 0, bottom: 0, left: 0 } });
        if (message?.type !== "sign-in") return;
        const { id, resume } = message;
        const refuse = (code: string) => answer({ type: "21id:sign-in-declined", id, code });
        if (resume && !agreed) return refuse("consent_needed");
        if (!resume && !agreed) {
          if (!guard.allow()) return refuse("declined");
          sheets++;
          if (!allows) {
            guard.declined();
            return refuse("declined");
          }
          agreed = true;
          guard.accepted();
        }
        answer({ type: "21id:signed-in", id, data: `launch-${++launches}` });
      },
    };
    g.window = { parent, addEventListener: (_: string, f: any) => listeners.push(f), removeEventListener: (_: string, f: any) => (listeners = listeners.filter((l) => l !== f)) };
    g.location = new URL(APP);
    g.document = { querySelector: () => null };
    const store = () => {
      const map = new Map<string, string>();
      return { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), removeItem: (k: string) => void map.delete(k) };
    };
    g.sessionStorage = store();
    g.localStorage = store();
    g.fetch = async (_: string, init: RequestInit) => Response.json({ session: JSON.parse(init.body as string).launch_data, user: { sub: "u1", nickname: "ada" } });
    let loads = 0;
    const load = async (resume: boolean) => (await import(`../src/client.ts?portal=${++loads}`)).open({ resume });

    expect((await load(false)).user).toBeNull();
    // Resume without consent shows nothing.
    expect((await load(true)).user).toBeNull();
    expect(sheets).toBe(0);

    allows = false;
    const first = await load(false);
    expect(await first.signIn({ reason: "To save your note" })).toBeNull();
    expect(read.at(-1)).toMatchObject({ type: "sign-in", resume: false, reason: "To save your note" });

    allows = true;
    expect(await first.signIn()).toMatchObject({ nickname: "ada" });
    expect([sheets, launches]).toEqual([2, 1]);

    // The app reloads itself: ready again, and the agreement resumes with new launch data.
    expect((await load(true)).user).toMatchObject({ nickname: "ada" });
    expect([sheets, launches]).toEqual([2, 2]);
    expect(read.every(Boolean)).toBe(true);
    expect(listeners).toEqual([]);
  });
});
