import { connect, theme } from "@21id/app/client";

interface Note {
  nickname: string;
  text: string;
  at: number;
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const status = (text: string) => ($("status").textContent = text);

function showNotes(notes: Note[]) {
  $("notes").replaceChildren(
    ...notes.map((note) => {
      const item = document.createElement("li");
      const who = document.createElement("strong");
      who.textContent = note.nickname;
      // textContent only: notes are written by other students.
      item.append(who, ` ${note.text}`);
      return item;
    }),
  );
  if (!notes.length) status("No notes yet. Be the first.");
}

async function json(response: Response) {
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? "Something went wrong");
  return body;
}

try {
  const app = await connect({ scope: "openid profile school:read" });
  if (app) {
    document.documentElement.dataset.theme = theme();
    const { nickname, campus, wave } = app.user;
    $("title").textContent = `Hello, ${nickname}!`;
    $("where").textContent = [campus, wave].filter(Boolean).join(" · ");
    $("avatar").textContent = nickname.slice(0, 2).toUpperCase();

    const home = await json(await app.fetch("/api/home"));
    if (home.profile) {
      const { level, expValue, expToNextLevel } = home.profile;
      $("level").textContent = `Level ${level}`;
      $("exp").textContent = `${expToNextLevel} XP to the next one`;
      $<HTMLProgressElement>("bar").value = expValue / (expValue + expToNextLevel);
      $("progress").hidden = false;
    }
    $("wall").hidden = false;
    showNotes(home.notes);

    const form = $<HTMLFormElement>("form");
    const input = $<HTMLInputElement>("text");
    form.onsubmit = async (event) => {
      event.preventDefault();
      const button = form.querySelector("button")!;
      button.disabled = true;
      status("");
      try {
        const posted = await app.fetch("/api/notes", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: input.value }),
        });
        showNotes((await json(posted)).notes);
        form.reset();
      } catch (error) {
        status((error as Error).message);
      } finally {
        button.disabled = false;
      }
    };
  }
} catch (error) {
  $("title").textContent = "Could not sign in";
  status((error as Error).message);
}
