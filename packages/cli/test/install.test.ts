import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tempDir } from "./helpers.ts";

const INSTALLER = join(import.meta.dir, "../install.sh");

/** A release page with a stand-in program: a script that prints its version. */
const releases = new Map<string, Uint8Array | string>();
async function publish(path: string, version: string, checksum?: string) {
  const work = tempDir();
  await Bun.write(join(work, "21id"), `#!/bin/sh\necho ${version}\n`);
  await chmod(join(work, "21id"), 0o755);
  const platforms = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"];
  let sums = "";
  for (const platform of platforms) {
    const name = `21id-${platform}.tar.gz`;
    expect(await Bun.spawn(["tar", "-czf", join(work, name), "-C", work, "21id"]).exited).toBe(0);
    const data = await Bun.file(join(work, name)).bytes();
    releases.set(`${path}/${name}`, data);
    sums += `${checksum ?? new Bun.CryptoHasher("sha256").update(data).digest("hex")}  ${name}\n`;
  }
  releases.set(`${path}/checksums.txt`, sums);
}

let server: Bun.Server<unknown>;
beforeAll(async () => {
  await publish("/latest/download", "2.0.0");
  await publish("/download/cli-v1.0.0", "1.0.0");
  await publish("/download/cli-v6.6.6", "6.6.6", "0".repeat(64));
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const body = releases.get(new URL(request.url).pathname);
      return body === undefined ? new Response(null, { status: 404 }) : new Response(body as BodyInit);
    },
  });
});
afterAll(() => server.stop(true));

async function install(home: string, options: { env?: Record<string, string>; args?: string[] } = {}) {
  const child = Bun.spawn(["sh", INSTALLER, ...(options.args ?? [])], {
    env: { PATH: process.env.PATH!, HOME: home, TWENTYONE_DOWNLOAD_URL: `http://127.0.0.1:${server.port}`, ...options.env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { out, err, code };
}
const installed = (home: string) => Bun.file(join(home, ".local/bin/21id"));
const version = async (home: string) => (await installed(home).text()).split("echo ")[1]!.trim();

/** Commands that answer like another computer. */
async function pretend(scripts: Record<string, string>) {
  const dir = tempDir();
  for (const [name, body] of Object.entries(scripts)) {
    await Bun.write(join(dir, name), `#!/bin/sh\n${body}\n`);
    await chmod(join(dir, name), 0o755);
  }
  return `${dir}:${process.env.PATH}`;
}

describe("install.sh", () => {
  test("installs into ~/.local/bin, upgrades, reinstalls and uninstalls without touching profiles", async () => {
    const home = tempDir();
    const first = await install(home, { env: { TWENTYONE_VERSION: "v1.0.0" } });
    expect(first.code).toBe(0);
    expect(first.out).toContain("Installed 21id 1.0.0");
    expect(first.out).toContain(`export PATH="${home}/.local/bin:$PATH"`);

    expect((await install(home)).out).toContain("Upgraded 21id from 1.0.0 to 2.0.0");
    expect((await install(home)).out).toContain("Reinstalled 21id 2.0.0");
    expect(await version(home)).toBe("2.0.0");

    expect((await install(home, { args: ["--uninstall"] })).out).toContain("Removed");
    expect(await installed(home).exists()).toBe(false);
    expect((await install(home, { args: ["--uninstall"] })).out).toContain("Nothing to remove");
    // Nothing but the folder it installed into: no shell profile was written.
    expect([...new Bun.Glob("**/*").scanSync({ cwd: home, dot: true })]).toEqual([]);
  });

  test("a wrong checksum installs nothing and keeps the old program", async () => {
    const home = tempDir();
    await install(home, { env: { TWENTYONE_VERSION: "1.0.0" } });
    const result = await install(home, { env: { TWENTYONE_VERSION: "6.6.6" } });
    expect(result.code).toBe(1);
    expect(result.err).toContain("checksum mismatch");
    expect(await version(home)).toBe("1.0.0");
    expect(await Bun.file(join(home, ".local/bin/.21id.new")).exists()).toBe(false);
  });

  test("a program that does not run is not installed", async () => {
    const home = tempDir();
    await publish("/download/cli-v7.0.0", "7.0.0; exit 3");
    const result = await install(home, { env: { TWENTYONE_VERSION: "7.0.0" } });
    expect(result.code).toBe(1);
    expect(result.err).toContain("does not run");
    expect(await installed(home).exists()).toBe(false);
  });

  test.each([
    [{ uname: 'if [ "$1" = -s ]; then echo FreeBSD; else echo amd64; fi' }, "FreeBSD is not supported"],
    [{ uname: 'if [ "$1" = -s ]; then echo Linux; else echo riscv64; fi' }, "riscv64 processor is not supported"],
    [{ uname: 'if [ "$1" = -s ]; then echo Linux; else echo x86_64; fi', ldd: "echo 'musl libc' >&2; exit 1" }, "musl Linux"],
  ])("refuses an unsupported computer %#", async (scripts: Record<string, string>, message) => {
    const home = tempDir();
    const result = await install(home, { env: { PATH: await pretend(scripts) } });
    expect(result.code).toBe(1);
    expect(result.err).toContain(message);
    expect(await installed(home).exists()).toBe(false);
  });

  test("picks the arm64 build in a Rosetta shell", async () => {
    const path = await pretend({ uname: 'if [ "$1" = -s ]; then echo Darwin; else echo x86_64; fi', sysctl: "echo 1" });
    expect((await install(tempDir(), { env: { PATH: path } })).out).toContain("for darwin arm64");
  });

  test("explains a folder it cannot write, an unknown option, a missing release and an insecure mirror", async () => {
    const home = tempDir();
    const locked = join(home, "locked");
    await mkdir(locked, { mode: 0o500 });
    expect((await install(home, { env: { TWENTYONE_INSTALL_DIR: locked } })).err).toContain("not writable");
    expect((await install(home, { args: ["--force"] })).err).toContain("unknown option");
    expect((await install(home, { env: { TWENTYONE_VERSION: "9.9.9" } })).err).toContain("could not download");
    expect((await install(home, { env: { TWENTYONE_DOWNLOAD_URL: "http://mirror.invalid" } })).err).toContain("insecure address");
  });
});
