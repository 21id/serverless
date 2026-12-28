import { expect, test } from "bun:test";
import { join } from "node:path";

// A real wait: the limit is a native socket timer in another process, which fake timers cannot move.
test("a call that stays quiet for more than 10 seconds is answered", async () => {
  const bundle = `export default { fetch: async () => (await Bun.sleep(20_000), new Response("done")) }`;
  const internal = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => new Response(new URL(request.url).pathname.endsWith("/bundle") ? bundle : null),
  });
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = probe.port;
  await probe.stop(true);
  const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "../src/boot.js")], {
    env: {
      PATH: process.env.PATH,
      TMPDIR: process.env.TMPDIR,
      TWENTYONE_PORT: String(port),
      TWENTYONE_RPC_URL: `http://127.0.0.1:${internal.port}/rpc`,
      TWENTYONE_RPC_TOKEN: "token",
    },
  });
  try {
    for (let i = 0; i < 50; i++) {
      const ready = await fetch(`http://127.0.0.1:${port}/_21id/ready`).catch(() => null);
      if (ready?.status === 200) break;
      await Bun.sleep(100);
    }
    expect(await (await fetch(`http://127.0.0.1:${port}/api/slow`)).text()).toBe("done");
  } finally {
    child.kill();
    await internal.stop(true);
  }
}, 35_000);
