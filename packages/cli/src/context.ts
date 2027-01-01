import { systemKeychain, type Keychain } from "./keychain.ts";
import type { Terminal } from "./ui.ts";

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Everything the CLI touches outside the project, replaceable in tests. */
export interface Context {
  cwd: string;
  env: Record<string, string | undefined>;
  fetch: FetchLike;
  out(line: string): void;
  err(line: string): void;
  sleep(ms: number): Promise<unknown>;
  openBrowser(url: string): void;
  readStdin(): Promise<string>;
  /** False in scripts: never wait for a person. */
  interactive: boolean;
  json: boolean;
  /** Set when stdin, stdout and stderr are all a terminal. */
  terminal?: Terminal;
  /** Says what is being waited for; shows nothing in scripts. */
  progress(label: string): void;
  /** Where the refresh token is kept; without one, in the private token file. */
  keychain?: Keychain;
}

export class CliError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly hint?: string,
  ) {
    super(message);
    this.name = "CliError";
  }
}

export const defaultContext = (): Context => ({
  cwd: process.cwd(),
  env: process.env,
  fetch: (input, init) => fetch(input, init),
  out: (line) => console.log(line),
  err: (line) => console.error(line),
  sleep: (ms) => Bun.sleep(ms),
  openBrowser(url) {
    const command =
      process.platform === "darwin" ? ["open", url] : process.platform === "win32" ? ["cmd", "/c", "start", "", url] : ["xdg-open", url];
    try {
      Bun.spawn(command, { stdout: "ignore", stderr: "ignore" }).unref();
    } catch {
      // No browser opener: the address is printed anyway.
    }
  },
  readStdin: () => Bun.stdin.text(),
  interactive: process.stdin.isTTY === true,
  json: false,
  terminal: process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY ? { input: process.stdin, output: process.stdout } : undefined,
  progress: () => {},
  keychain: systemKeychain(),
});

/** Where the token is used. Only `21id login` flags change them, never the environment or a project file. */
export interface Origins {
  issuer: string;
  api: string;
  deploy: string;
}
export const DEFAULT_ORIGINS: Origins = {
  issuer: "https://auth.21id.uz",
  api: "https://app.21id.uz",
  deploy: "https://deploy.21app.uz",
};

/** Settings of places that never receive the token. */
export const endpoints = (env: Context["env"]) => ({
  appsDomain: env.TWENTYONE_APPS_DOMAIN ?? "21app.uz",
  esm: env.TWENTYONE_ESM ?? "https://esm.sh",
});
