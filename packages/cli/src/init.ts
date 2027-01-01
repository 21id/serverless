import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { NEWEST_DATE } from "@21id/host/compatibility";
import { sdkFiles, starterFiles } from "./assets.ts";
import { CliError } from "./context.ts";
import { CONFIG_FILE, SLUG } from "./project.ts";

const INDEX = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    <title>My 21ID app</title>
    <style>
      :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
      main { max-width: 28rem; margin: 4rem auto; padding: 0 1rem; text-align: center; }
      button { font: inherit; padding: 0.6rem 1.2rem; border-radius: 0.6rem; }
    </style>
  </head>
  <body>
    <main>
      <h1 id="hello">Hello!</h1>
      <p id="count"></p>
      <button id="visit" disabled>Count my visit</button>
    </main>
    <script type="module" src="./main.ts"></script>
  </body>
</html>
`;

const MAIN = `import { open } from "@21id/app/client";

const hello = document.querySelector("#hello")!;
const count = document.querySelector("#count")!;
const button = document.querySelector<HTMLButtonElement>("#visit")!;

// Opens for anyone; a student who already agreed is signed in without being asked.
const app = await open({ resume: true });
const greet = () => (hello.textContent = app.user ? \`Hello, \${app.user.nickname}!\` : "Hello!");
app.onUser(greet);
greet();

button.disabled = false;
button.onclick = async () => {
  button.disabled = true;
  try {
    // Asked at the moment of use. On your own domain the page leaves here and comes back signed in.
    if (!(await app.signIn({ reason: "To count your visits" }))) return;
    const response = await app.fetch("/api/visits", { method: "POST" });
    const { visits } = await response.json();
    count.textContent = \`Visits: \${visits}\`;
  } catch (error) {
    count.textContent = (error as Error).message;
  } finally {
    button.disabled = false;
  }
};
`;

const SERVER = `import { db, handleSession, session } from "@21id/app/server";

let ready: Promise<unknown> | undefined;
const migrate = () =>
  (ready ??= db.migrate([
    { id: "001_visits", sql: "CREATE TABLE visits (sub TEXT PRIMARY KEY, visits INTEGER NOT NULL)" },
  ]));

export default {
  async fetch(request: Request): Promise<Response> {
    const signIn = await handleSession(request);
    if (signIn) return signIn;

    const me = await session(request);
    if (!me) return new Response("Sign in first", { status: 401 });

    if (request.method === "POST" && new URL(request.url).pathname === "/api/visits") {
      await migrate();
      const { rows } = await db.query<{ visits: number }>(
        "INSERT INTO visits (sub, visits) VALUES (?, 1) ON CONFLICT (sub) DO UPDATE SET visits = visits + 1 RETURNING visits",
        [me.user.sub],
      );
      return Response.json(rows[0]);
    }
    return new Response("Not found", { status: 404 });
  },
};
`;

/** The SDK is not on npm yet: each project carries the copy that came with the CLI. */
const VENDOR = "vendor/21id-app";

const toSlug = (name: string) => {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
  return SLUG.test(slug) ? slug : "my-app";
};

/** Writes a small working app. Never overwrites a file. */
export async function init(dir: string, options: { slug?: string; appId?: string; template?: string } = {}): Promise<string[]> {
  if (options.template !== undefined && options.template !== "starter")
    throw new CliError("unknown_template", `Unknown template "${options.template}"`, "Use --template starter, or no --template");
  const slug = options.slug ?? toSlug(basename(dir));
  if (!SLUG.test(slug)) throw new CliError("invalid_slug", "The slug must be 3-40 lowercase letters, digits or hyphens");
  const config = { appId: options.appId, slug, compatibility_date: NEWEST_DATE, public: "public", server: "src/server.ts", scopes: [] };
  const files: Record<string, string> = {
    [CONFIG_FILE]: JSON.stringify(config, null, 2) + "\n",
    "package.json":
      JSON.stringify(
        { name: slug, private: true, type: "module", scripts: { dev: "21id dev", deploy: "21id deploy" }, dependencies: { "@21id/app": `file:./${VENDOR}` } },
        null,
        2,
      ) + "\n",
    ".gitignore": "node_modules/\n.21id/\n.env\ntemp-*\n",
    ...(options.template ? await starterFiles() : { "public/index.html": INDEX, "public/main.ts": MAIN, "src/server.ts": SERVER }),
    ...Object.fromEntries(Object.entries(await sdkFiles()).map(([path, text]) => [`${VENDOR}/${path}`, text])),
  };
  const existing = await readdir(dir, { recursive: true }).catch(() => [] as string[]);
  const taken = Object.keys(files).filter((f) => existing.includes(f));
  if (taken.length) throw new CliError("not_empty", `These files already exist: ${taken.join(", ")}`, "Use an empty folder");
  for (const [path, content] of Object.entries(files)) await Bun.write(join(dir, path), content);
  return Object.keys(files);
}
