/** The system's own store for the refresh token. Nothing secret goes on a command line. */
export interface Keychain {
  get(account: string): Promise<string | null>;
  /** False when there is no usable keychain; the caller then keeps a private file. */
  set(account: string, secret: string): Promise<boolean>;
  delete(account: string): Promise<void>;
}

const SERVICE = "21id-cli";
/** Refresh tokens are URL-safe; anything else is refused rather than quoted. */
const PLAIN = /^[\w.~+/=-]+$/;

/** What a command printed, or null when it failed or does not exist. */
export async function run(command: string[], input = ""): Promise<string | null> {
  try {
    const child = Bun.spawn(command, { stdin: new TextEncoder().encode(input), stdout: "pipe", stderr: "ignore", timeout: 10_000 });
    const [code, out] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    return code === 0 ? out.trim() : null;
  } catch {
    return null;
  }
}

const quoted = (value: string) => `"${value.replace(/["\\]/g, "\\$&")}"`;

/** macOS Keychain, or the Secret Service on Linux; undefined elsewhere. */
export function systemKeychain(platform = process.platform, exec: typeof run = run): Keychain | undefined {
  if (platform === "darwin") {
    const find = (account: string) => exec(["security", "find-generic-password", "-s", SERVICE, "-a", account, "-w"]);
    return {
      get: find,
      async set(account, secret) {
        if (!PLAIN.test(secret)) return false;
        // `security -i` reads the command from stdin, so the token never shows in the process list.
        await exec(["security", "-i"], `add-generic-password -U -s ${SERVICE} -a ${quoted(account)} -w ${quoted(secret)}\n`);
        return (await find(account)) === secret;
      },
      delete: async (account) => void (await exec(["security", "delete-generic-password", "-s", SERVICE, "-a", account])),
    };
  }
  if (platform === "linux") {
    const attributes = (account: string) => ["service", SERVICE, "account", account];
    return {
      get: (account) => exec(["secret-tool", "lookup", ...attributes(account)]),
      async set(account, secret) {
        return (await exec(["secret-tool", "store", "--label=21ID CLI", ...attributes(account)], secret)) !== null;
      },
      delete: async (account) => void (await exec(["secret-tool", "clear", ...attributes(account)])),
    };
  }
  return undefined;
}
