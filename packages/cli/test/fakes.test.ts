import { describe, expect, spyOn, test } from "bun:test";
import { defaultContext } from "../src/context.ts";
import { fakeCall, student } from "../src/fakes.ts";

const SCOPES = ["school:read", "school:students:read", "contacts:read", "communities:read", "card:read", "directory:read", "messages:send", "messages:moderated", "school:logtime:read", "school:feedback:read"];
const OWN = ["profile", "projects", "points", "xpHistory", "skills", "coalition", "badges", "logtime", "feedback"];
const OTHERS = ["campuses", "campusStudents", "student", "studentProjects", "studentPoints", "studentXpHistory", "studentCoalition", "projects.graph", "project"];
const ID21 = ["me", "contacts", "communities", "card", "directory.search", "messages.send", "moderated.submit", "moderated.mine", "moderated.received", "moderated.guess", "moderated.wall", "moderated.admin_list", "moderated.admin_update", "moderated.admin_delete", "moderated.admin_decide"];
const code = (call: () => unknown) => {
  try {
    call();
  } catch (error) {
    return (error as { code: string }).code;
  }
};

describe("the fake platform of 21id dev", () => {
  test.each([
    ["school21", OWN],
    ["school21", OTHERS],
    ["21id", ID21],
  ])("answers every %s method %#", (api, methods) => {
    for (const method of methods as string[]) expect(fakeCall(api as string, method, true, SCOPES, {})).toBeObject();
  });
  test("refuses what the platform refuses", () => {
    expect(code(() => fakeCall("school21", "profile", false, SCOPES, {}))).toBe("invalid_session");
    expect(code(() => fakeCall("school21", "profile", true, [], {}))).toBe("insufficient_scope");
    expect(code(() => fakeCall("school21", "student", false, [], {}))).toBe("insufficient_scope");
    expect(code(() => fakeCall("21id", "messages.send", true, [], {}))).toBe("insufficient_scope");
    expect(code(() => fakeCall("21id", "toString", true, SCOPES, {}))).toBe("unknown_method");
    expect(code(() => fakeCall("other", "me", true, SCOPES, {}))).toBe("unknown_method");
    // A public School 21 method needs no signed-in student.
    expect(fakeCall("school21", "campuses", false, SCOPES, {})).toBeObject();
  });
  test("asks for each new permission by name", () => {
    for (const [api, method] of [["school21", "logtime"], ["school21", "feedback"], ["21id", "moderated.received"]])
      expect(code(() => fakeCall(api!, method!, true, ["school:read", "messages:send"], {}))).toBe("insufficient_scope");
  });
  test("answers in the shapes of the platform", () => {
    expect(fakeCall("school21", "xpHistory", true, SCOPES, {})).toHaveProperty("expHistory");
    expect(fakeCall("school21", "projects.graph", false, SCOPES, {})).toHaveProperty("nodes");
    const range = { from: "2026-01-01", to: "2026-01-07" };
    expect(fakeCall("school21", "logtime", true, SCOPES, range)).toEqual({ week: "2025-12-29", hours: 6.5, next: "2026-01-05" });
    expect(fakeCall("school21", "logtime", true, SCOPES, { ...range, from: "2026-01-05" })).toMatchObject({ next: null });
  });
  test("pages lists and declares the app's scopes on the student", () => {
    expect(fakeCall("school21", "projects", true, SCOPES, { offset: 1 })).toEqual({ projects: [] });
    expect(student(["school:read"]).scopes).toEqual(["school:read"]);
  });
});

test("the real context opens the browser with the system's opener and survives its absence", () => {
  const context = defaultContext();
  const spawn = spyOn(Bun, "spawn").mockImplementation((() => ({ unref() {} })) as any);
  try {
    context.openBrowser("https://example.test");
    const command = spawn.mock.calls[0]![0] as unknown as string[];
    expect(command.at(-1)).toBe("https://example.test");
    expect(command[0]).toBe(process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open");
    spawn.mockImplementation(() => {
      throw new Error("no opener");
    });
    expect(() => context.openBrowser("https://example.test")).not.toThrow();
  } finally {
    spawn.mockRestore();
  }
});
