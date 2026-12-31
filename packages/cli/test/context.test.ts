// The real-world side of the CLI that every other test replaces.
import { expect, spyOn, test } from "bun:test";
import { defaultContext } from "../src/context.ts";

test("the default context talks to this process and opens a browser without failing", async () => {
  const context = defaultContext();
  const out = spyOn(console, "log").mockImplementation(() => {});
  const err = spyOn(console, "error").mockImplementation(() => {});
  const spawn = spyOn(Bun, "spawn").mockImplementation((() => ({ unref() {} })) as never);
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("here") });
  const stdin = spyOn(Bun.stdin, "text").mockImplementation(async () => "piped");
  try {
    context.out("a");
    context.err("b");
    context.progress("quiet");
    await context.sleep(1);
    expect(await (await context.fetch(`http://127.0.0.1:${server.port}`)).text()).toBe("here");
    expect(await context.readStdin()).toBe("piped");
    expect([out.mock.calls, err.mock.calls]).toEqual([[["a"]], [["b"]]]);
    context.openBrowser("https://example.org/?a=1&b=2");
    // The address is one argument of the opener, never part of a shell line.
    expect((spawn.mock.calls[0] as unknown[][])[0]!.at(-1)).toBe("https://example.org/?a=1&b=2");
    spawn.mockImplementation(() => {
      throw new Error("no opener");
    });
    expect(() => context.openBrowser("https://example.org")).not.toThrow();
  } finally {
    for (const spy of [out, err, spawn, stdin]) spy.mockRestore();
    await server.stop(true);
  }
});
