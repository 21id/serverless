import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "bun:test";
import type { Context, FetchLike } from "../src/context.ts";

const temporary: string[] = [];
export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "21id-test-"));
  temporary.push(dir);
  return dir;
}
afterAll(() => temporary.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

export function testContext(overrides: Partial<Context> & { fetch: FetchLike }) {
  const out: string[] = [];
  const err: string[] = [];
  const home = tempDir();
  const context: Partial<Context> = {
    cwd: home,
    env: { PATH: process.env.PATH, HOME: home, TWENTYONE_CONFIG_DIR: join(home, "config") },
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    sleep: async () => {},
    openBrowser: () => {},
    readStdin: async () => "",
    interactive: true,
    // Tests never touch the keychain of the computer they run on.
    keychain: undefined,
    ...overrides,
  };
  return { context, out, err, home, env: context.env! };
}

/** A fake 21ID token service: each entry of `polls` answers one device poll. */
export function fakeIssuer(polls: (string | null)[] = [null], grant: Record<string, unknown> = {}) {
  const seen: URLSearchParams[] = [];
  let issued = 0;
  const handle = async (input: string | URL | Request, init?: RequestInit): Promise<Response | null> => {
    const url = new URL(input instanceof Request ? input.url : input);
    // Naming the computer after a login is not what these tests are about.
    if (url.pathname === "/api/me/reauth/cli/register") return new Response(null, { status: 204 });
    if (url.hostname !== "auth.21id.uz") return null;
    const form = new URLSearchParams(String(init?.body ?? ""));
    seen.push(form);
    if (url.pathname === "/oauth2/device/auth")
      return Response.json({ device_code: "dc", user_code: "ABCD-EFGH", verification_uri: "https://auth.21id.uz/device", expires_in: 60, interval: 5 });
    if (url.pathname === "/oauth2/revoke") return new Response();
    const error = form.get("grant_type")?.endsWith("device_code") ? polls.shift() : null;
    if (error === undefined) return Response.json({ error: "authorization_pending" }, { status: 400 });
    if (error) return Response.json({ error }, { status: 400 });
    issued++;
    return Response.json({ access_token: `at${issued}`, refresh_token: `rt${issued}`, expires_in: 3600, ...grant });
  };
  return { handle, seen };
}
