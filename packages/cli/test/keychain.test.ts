import { describe, expect, test } from "bun:test";
import { run, systemKeychain } from "../src/keychain.ts";

/** Stands in for `security` and `secret-tool`; the keychain of this computer is never touched. */
function fake() {
  const items = new Map<string, string>();
  const commands: string[][] = [];
  const exec = async (command: string[], input = ""): Promise<string | null> => {
    commands.push(command);
    const [tool, action] = command;
    if (tool === "secret-tool") {
      const account = command.at(-1)!;
      if (action === "store") return items.set(account, input), "";
      if (action === "clear") return items.delete(account), "";
      return items.get(account) ?? null;
    }
    if (action === "-i") {
      const [, account, secret] = /-a "(.*)" -w "(.*)"\n$/.exec(input)!;
      items.set(account!.replace(/\\(.)/g, "$1"), secret!);
      return "";
    }
    const account = command[command.indexOf("-a") + 1]!;
    if (action === "delete-generic-password") return items.delete(account), "";
    return items.get(account) ?? null;
  };
  return { items, commands, exec };
}

describe.each(["darwin", "linux"] as const)("the keychain on %s", (platform) => {
  test("stores, reads and removes a token that never reaches a command line", async () => {
    const t = fake();
    const keychain = systemKeychain(platform, t.exec)!;
    const account = '/home/a "b"/21id';
    expect(await keychain.get(account)).toBeNull();
    expect(await keychain.set(account, "rt.secret-1")).toBe(true);
    expect(await keychain.get(account)).toBe("rt.secret-1");
    await keychain.delete(account);
    expect(await keychain.get(account)).toBeNull();
    expect(t.commands.flat().join(" ")).not.toContain("rt.secret-1");
  });
  test("says so when the store does not work, so that a private file is used", async () => {
    expect(await systemKeychain(platform, async () => null)!.set("a", "rt1")).toBe(false);
  });
});

test("macOS gets nothing that would need more than quoting", async () => {
  const t = fake();
  expect(await systemKeychain("darwin", t.exec)!.set("a", 'x" -w "y')).toBe(false);
  expect(t.commands).toEqual([]);
});

test("other systems have no keychain", () => {
  expect(systemKeychain("win32")).toBeUndefined();
});

test("a command's answer is its output, and any failure is null", async () => {
  expect(await run(["cat"], "token\n")).toBe("token");
  expect(await run(["false"])).toBeNull();
  expect(await run(["21id-no-such-command"])).toBeNull();
});
