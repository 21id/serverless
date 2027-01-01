import { expect, test } from "bun:test";
import { fakeMail } from "../src/fake-mail.ts";
import { fakeRedeem } from "../src/fakes.ts";

const at = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
const base = { to: { email: "guest@example.org" }, event: "e1", kind: "invited", title: "Review", starts_at: at(24), ends_at: at(25), url: "http://127.0.0.1:1/guest/#k" };
const code = (run: () => unknown) => {
  try {
    run();
  } catch (error: any) {
    return error.limit ?? error.code;
  }
};

test("prints each mail once and follows the platform's rules", () => {
  const lines: string[] = [];
  const mail = fakeMail((line) => lines.push(line));
  expect(code(() => mail(base, false))).toBe("unauthenticated");
  expect(mail({ ...base, kind: "cancelled" }, false)).toEqual({ status: "skipped" });
  expect(mail(base, true)).toEqual({ status: "queued" });
  expect(mail(base, true)).toEqual({ status: "sent" });
  expect(mail({ ...base, kind: "reminder" }, false)).toEqual({ status: "queued" });
  expect(mail({ ...base, kind: "reminder" }, false)).toEqual({ status: "sent" });
  expect(mail({ ...base, kind: "cancelled" }, false)).toEqual({ status: "queued" });
  expect(mail({ ...base, kind: "reminder" }, false)).toEqual({ status: "skipped" });
  expect(mail(base, true)).toEqual({ status: "queued" });
  expect(lines).toHaveLength(4);
  expect(lines[0]).toContain("invited -> guest@example.org: Review");
  expect(lines[0]).toContain("/guest/#k");
});

test.each([
  { to: {} },
  { to: { email: "a@b" } },
  { to: { phone: "1" } },
  { to: { email: "a@example.org", user: "x" } },
  { event: "a b" },
  { kind: "advert" },
  { title: " " },
  { title: "a\r\nBcc: b" },
  { place: "x".repeat(121) },
  { language: "de" },
  { starts_at: "2027-01-05T09:00:00" },
  { ends_at: at(23) },
  { starts_at: at(-3), ends_at: at(-2) },
  { url: "javascript:alert(1)" },
  { html: "<b>" },
])("refuses %j", (bad) => {
  expect(code(() => fakeMail(() => {})({ ...base, ...bad }, true))).toBe("invalid_params");
});

test("has the platform's limits", () => {
  const mail = fakeMail(() => {});
  for (let i = 0; i < 20; i++) mail({ ...base, to: { email: `a${i}@example.org` } }, true);
  expect(code(() => mail({ ...base, to: { email: "b@example.org" } }, true))).toBe("student");
  expect(mail({ ...base, to: { user: "dev-student" } }, true)).toEqual({ status: "queued" });
  for (let i = 2; i < 6; i++) mail({ ...base, event: `e${i}`, to: { email: "a1@example.org" } }, true);
  expect(code(() => mail({ ...base, event: "e9", to: { email: "a1@example.org" } }, true))).toBe("address");
});

test("a local guest code answers a screen with the given configuration", () => {
  expect(fakeRedeem('dev:{"rooms":[1]}').screen).toMatchObject({ id: "dev-screen", config: { rooms: [1] }, door: true });
  for (const bad of ["K7QM3XRA", "dev:{x}", undefined]) expect(code(() => fakeRedeem(bad))).toBe("code_expired");
});
