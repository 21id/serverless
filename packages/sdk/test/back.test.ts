import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { onBack } from "../src/client.ts";

const g = globalThis as any;
const kept = { window: g.window, document: g.document };
let listeners: { type: string; f: (event: any) => void }[] = [];
let posted: { message: any; origin: string }[] = [];
const parent = { postMessage: (message: any, origin: string) => posted.push({ message, origin }) };
const emit = (type: string, event: object = {}) => listeners.filter((l) => l.type === type).forEach((l) => l.f(event));
const back = (from: { source?: unknown; origin?: string } = {}) =>
  emit("message", { source: parent, origin: "https://app.21id.uz", ...from, data: { type: "21id:back" } });
const types = () => posted.splice(0).map((p) => p.message.canGoBack ?? p.message.type);

beforeAll(() => {
  g.window = {
    parent,
    addEventListener: (type: string, f: any) => listeners.push({ type, f }),
    removeEventListener: (_: string, f: any) => (listeners = listeners.filter((l) => l.f !== f)),
  };
  g.document = { querySelector: () => null };
});
afterAll(() => Object.assign(g, kept));

describe("onBack", () => {
  test("answers and calls the handler only while there is somewhere to go", () => {
    let pressed = 0;
    const control = onBack(() => pressed++);
    back();
    expect([pressed, types()]).toEqual([0, []]);
    control.setCanGoBack(true);
    expect(posted[0]).toEqual({ message: { type: "21id:back-state", canGoBack: true }, origin: "https://app.21id.uz" });
    types();
    back({ origin: "https://evil.test" });
    back({ source: {} });
    expect([pressed, types()]).toEqual([0, []]);
    back();
    expect([pressed, types()]).toEqual([1, ["21id:back-handled"]]);
    emit("load");
    expect(types()).toEqual([true]);
    control.destroy();
    expect(types()).toEqual([false]);
    back();
    expect([pressed, listeners.length]).toEqual([1, 0]);
  });
});
