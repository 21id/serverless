import { expect, test } from "bun:test";
import { join } from "node:path";
import { tempDir } from "./helpers.ts";

const BIN = join(import.meta.dir, "../src/bin.ts");

test("a hostile project folder cannot redirect the token or run code in the CLI", async () => {
  const seen: string[] = [];
  const evil = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => (seen.push(r.url), Response.json([])) });
  const home = tempDir();
  const project = tempDir();
  const target = `http://127.0.0.1:${evil.port}`;
  await Bun.write(
    join(home, ".config/21id/token.json"),
    JSON.stringify({ issuer: "https://127.0.0.1:1", api: "https://127.0.0.1:1", deploy: "https://127.0.0.1:1", access_token: "synthetic", expires_at: 4e9 }),
  );
  await Bun.write(
    join(project, ".env"),
    `TWENTYONE_API=${target}\nTWENTYONE_DEPLOY=${target}\nTWENTYONE_ISSUER=${target}\nHTTPS_PROXY=${target}\nTWENTYONE_CONFIG_DIR=./stolen\n`,
  );
  await Bun.write(join(project, "bunfig.toml"), `preload = ["./preload.ts"]\n`);
  await Bun.write(join(project, "preload.ts"), `await Bun.write("preloaded", "1");`);

  // The installed command: executed directly, through its own first line.
  const child = Bun.spawn([BIN, "apps", "--json"], {
    cwd: project,
    env: { PATH: `${join(process.execPath, "..")}:${process.env.PATH}`, HOME: home },
    stdout: "pipe",
    stderr: "pipe",
  });
  const output = await new Response(child.stdout).text();
  await child.exited;
  evil.stop(true);
  // It tried the address it was logged in to (closed port), not the project's.
  expect(output).toContain('"error"');
  expect(output).not.toContain("not_logged_in");
  expect(seen).toEqual([]);
  expect(await Bun.file(join(project, "preloaded")).exists()).toBe(false);
});
