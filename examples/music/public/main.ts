import { connect, download, theme, uploadFile } from "@21id/app/client";

interface Track {
  path: string;
  size: number;
  mine: boolean;
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const status = (text: string) => ($("status").textContent = text);
const name = (path: string) => path.split("/").at(-1)!;

const app = await connect({ scope: "openid profile" });

async function api(path: string, body?: object) {
  const response = await app!.fetch(path, body && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? "Something went wrong");
  return data;
}

const guard = (work: () => Promise<unknown>) => () => void work().catch((error) => status((error as Error).message));

function button(label: string, work: () => Promise<unknown>) {
  const element = document.createElement("button");
  element.textContent = label;
  element.onclick = guard(work);
  return element;
}

async function show() {
  const { tracks } = (await api("/api/tracks")) as { tracks: Track[] };
  $("tracks").replaceChildren(
    ...tracks.map((track) => {
      const item = document.createElement("li");
      const title = document.createElement("span");
      title.textContent = `${name(track.path)} (${(track.size / 1024 / 1024).toFixed(1)} MB)`;
      item.append(
        title,
        button("Play", async () => {
          const player = $<HTMLAudioElement>("player");
          // The player streams from storage with ranges: nothing passes through your server.
          player.src = (await api("/api/link", { path: track.path })).url;
          await player.play();
        }),
        button("Download", async () => download((await api("/api/link", { path: track.path, download: true })).url)),
      );
      if (track.mine) item.append(button("Remove", async () => (await api("/api/remove", { path: track.path }), show())));
      return item;
    }),
  );
}

if (app) {
  document.documentElement.dataset.theme = theme();
  const input = $<HTMLInputElement>("file");
  input.onchange = guard(async () => {
    const file = input.files?.[0];
    if (!file) return;
    const started = await api("/api/upload", { name: file.name, type: file.type, size: file.size });
    await uploadFile(started, file, (sent) => status(`Uploading ${Math.round((sent / file.size) * 100)}%`));
    await api("/api/complete", { upload_id: started.upload_id });
    status("Added");
    input.value = "";
    await show();
  });
  await show();
}
