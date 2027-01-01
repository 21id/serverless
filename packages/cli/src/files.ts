/** `21id files`: the app's private files, with the developer's normal login. */
import { basename, resolve } from "node:path";
import { sendUpload, type FileInfo, type FileUsage, type StartedUpload } from "@21id/app/files";
import { call } from "./auth.ts";
import { CliError, type Context } from "./context.ts";

const json = (body: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const size = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

export const FILES_USAGE = "Use: 21id files ls [prefix] | put <file> [path] | get <path> [file] | rm <path> | usage";

/** `api` is the app's files address; `--type` overrides the type guessed from the name. */
export async function filesCommand(context: Context, [action = "ls", first, second]: string[], api: string, type: string | undefined) {
  if (action === "ls") {
    const items: FileInfo[] = [];
    let cursor: string | null = null;
    context.progress("Loading files");
    do {
      const query = new URLSearchParams({ prefix: first ?? "", ...(cursor && { cursor }) });
      const page: { items: FileInfo[]; next: string | null } = await call(context, `${api}?${query}`);
      items.push(...page.items);
      cursor = page.next;
    } while (cursor);
    const text = items.map((f) => `${size(f.size).padStart(9)}  ${f.type.padEnd(24)} ${f.path.replace(/[\x00-\x1f\x7f-\x9f]/g, "?")}`).join("\n");
    return { data: items, text: text || "No files." };
  }
  if (action === "usage") {
    context.progress("Loading usage");
    const u = await call<FileUsage>(context, `${api}/usage`);
    return {
      data: u,
      text: [
        `Files:      ${u.enabled ? "enabled" : "not enabled: ask a 21ID administrator"}`,
        `Storage:    ${size(u.bytes)} of ${size(u.limits.total_bytes)}, ${u.files} of ${u.limits.files} files`,
        `Downloads:  ${size(u.downloaded_bytes)} of ${size(u.limits.download_bytes)} in ${u.month}`,
        `One file:   up to ${size(u.limits.file_bytes)}`,
      ].join("\n"),
    };
  }
  if (action === "rm" && first) {
    context.progress(`Removing ${first}`);
    await call(context, `${api}?${new URLSearchParams({ path: first })}`, { method: "DELETE" });
    return { data: { removed: first }, text: `Removed ${first}`, done: true };
  }
  if (action === "put" && first) {
    const file = Bun.file(resolve(context.cwd, first));
    if (!(await file.exists())) throw new CliError("no_file", `${first} does not exist`);
    const path = second ?? basename(first);
    context.progress(`Uploading ${path}`);
    const started = await call<StartedUpload>(context, `${api}/uploads`, json({ path, type: type ?? file.type.split(";")[0], size: file.size }));
    // The signed address is its own permission: the login token never goes to storage.
    await sendUpload(started, file, { fetch: context.fetch, onProgress: (sent) => context.progress(`Uploading ${path} ${Math.round((sent / file.size) * 100)}%`) });
    const done = await call<FileInfo>(context, `${api}/complete`, json({ upload_id: started.upload_id }));
    return { data: done, text: `Uploaded ${done.path} (${size(done.size)})`, done: true };
  }
  if (action === "get" && first) {
    const target = resolve(context.cwd, second ?? basename(first));
    if (await Bun.file(target).exists()) throw new CliError("file_exists", `${target} already exists`, "Give another file name");
    context.progress(`Downloading ${first}`);
    const { url } = await call<{ url: string }>(context, `${api}/links`, json({ path: first, download: true }));
    const response = await context.fetch(url);
    if (!response.ok) throw new CliError("download_failed", `Download failed (${response.status})`);
    await Bun.write(target, response);
    return { data: { path: first, file: target }, text: `Saved ${target}`, done: true };
  }
  throw new CliError("usage", FILES_USAGE, "Run `21id --help`");
}
