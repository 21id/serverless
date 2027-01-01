import { close, launch, open, theme as launchTheme, type App } from "@21id/app/client";
import { icon, type IconName } from "./icons.ts";
import { button, closeSheet, h, openSheet, segmented, skeleton, state, toast } from "./ui.ts";

type Category = "study" | "project" | "fun";
type Theme = "system" | "light" | "dark";
interface Idea {
  id: number;
  title: string;
  body: string;
  category: Category;
  author: string;
  at: number;
  mine: boolean;
  saved: boolean;
}

const CATEGORIES: [Category, string][] = [["study", "Study"], ["project", "Project"], ["fun", "Fun"]];
const label = (category: Category) => CATEGORIES.find(([id]) => id === category)![1];
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const view = $("view");

let app: App;
/** Null while loading; screens read it, actions change it and render again. */
let ideas: Idea[] | null = null;
let failure = "";
let chosenTheme: Theme = "system";
let filter: "all" | "saved" | "mine" = "all";

async function api<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const response = await app.fetch(path, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error ?? "Something went wrong. Try again.");
  return data as T;
}

function applyTheme(theme: Theme) {
  chosenTheme = theme;
  document.documentElement.dataset.theme = theme === "system" ? launchTheme() : theme;
}

async function saveTheme(theme: Theme) {
  applyTheme(theme);
  await api("/api/prefs", "PUT", { theme }).catch((error) => toast(error.message));
}

async function load() {
  if (!app.user) return render();
  ideas = null;
  failure = "";
  render();
  try {
    const home = await api<{ ideas: Idea[]; theme: Theme }>("/api/home");
    ideas = home.ideas;
    applyTheme(home.theme);
  } catch (error) {
    failure = (error as Error).message;
  }
  render();
}

const when = (at: number) => new Intl.DateTimeFormat("en", { day: "numeric", month: "short" }).format(at);

const row = (idea: Idea) =>
  h("a", { class: "row", href: `#idea/${idea.id}` },
    h("span", { class: `dot ${idea.category}`, "aria-hidden": "true" }),
    h("span", { class: "row-text" }, h("strong", {}, idea.title), h("small", {}, `${label(idea.category)} · ${idea.author} · ${when(idea.at)}`)),
    idea.saved && h("span", { class: "saved-mark", "aria-label": "Saved" }, icon("star")),
    icon("chevron"),
  );

const list = (items: Idea[]) => h("div", { class: "card list" }, ...items.map(row));
const newButton = () => h("a", { class: "btn primary", href: "#new" }, icon("plus"), "Add an idea");

function homeScreen(all: Idea[]) {
  const { nickname, campus, wave } = app.user!;
  const count = (value: number, text: string) => h("div", { class: "card stat" }, h("strong", {}, String(value)), h("span", {}, text));
  return [
    h("section", { class: "card hero" },
      h("p", {}, "Hello,"),
      h("h1", {}, nickname),
      h("p", {}, [campus, wave].filter(Boolean).join(" · ") || "Good to see you"),
    ),
    h("div", { class: "stats" }, count(all.length, "ideas"), count(all.filter((i) => i.mine).length, "yours"), count(all.filter((i) => i.saved).length, "saved")),
    h("h2", {}, "Latest"),
    all.length ? list(all.slice(0, 3)) : state("bulb", "No ideas yet", "Be the first to write one down.", newButton()),
  ];
}

function listScreen(all: Idea[]) {
  const results = h("div");
  const show = () => {
    const items = all.filter((idea) => filter === "all" || (filter === "saved" ? idea.saved : idea.mine));
    results.replaceChildren(
      items.length
        ? list(items)
        : filter === "saved"
          ? state("star", "Nothing saved", "Open an idea and tap Save to keep it here.")
          : state("bulb", "No ideas yet", "Write the first one. It takes a minute.", newButton()),
    );
  };
  show();
  return [
    segmented("Show", [["all", "All"], ["saved", "Saved"], ["mine", "Mine"]], filter, (value) => {
      filter = value;
      show();
    }),
    results,
  ];
}

function detailScreen(idea: Idea | undefined) {
  if (!idea) return [state("alert", "Idea not found", "It may have been removed.", h("a", { class: "btn", href: "#list" }, "Back to ideas"))];
  const toggle = async (event: Event) => {
    const target = event.currentTarget as HTMLButtonElement;
    target.disabled = true;
    try {
      await api(`/api/ideas/${idea.id}/saved`, "PUT", { saved: !idea.saved });
      idea.saved = !idea.saved;
      toast(idea.saved ? "Saved" : "Removed from saved");
      render();
    } catch (error) {
      toast((error as Error).message);
      target.disabled = false;
    }
  };
  const remove = async () => {
    closeSheet();
    try {
      await api(`/api/ideas/${idea.id}`, "DELETE");
      ideas = ideas!.filter((other) => other !== idea);
      toast("Deleted");
      location.replace("#list");
    } catch (error) {
      toast((error as Error).message);
    }
  };
  return [
    h("article", { class: "card detail" },
      h("span", { class: `chip ${idea.category}` }, label(idea.category)),
      h("h1", {}, idea.title),
      h("p", { class: "muted" }, `${idea.author} · ${when(idea.at)}`),
      idea.body ? h("p", { class: "body" }, idea.body) : h("p", { class: "muted" }, "No details."),
    ),
    button(idea.saved ? "Saved" : "Save", { class: `btn primary${idea.saved ? " on" : ""}`, "aria-pressed": String(idea.saved), onclick: toggle }, "star"),
    idea.mine &&
      button("Delete", {
        class: "btn danger",
        onclick: () => openSheet("Delete this idea?", h("p", { class: "muted" }, "This cannot be undone."), button("Delete", { class: "btn danger solid", onclick: remove }, "trash"), button("Keep it", { onclick: closeSheet })),
      }, "trash"),
  ];
}

function formScreen() {
  let category: Category = "study";
  const title = h("input", { id: "f-title", maxlength: 80, autocomplete: "off", placeholder: "Peer review on Fridays", "aria-describedby": "f-error" });
  const details = h("textarea", { id: "f-body", maxlength: 500, rows: 5, placeholder: "What should happen, and who can join?" });
  const error = h("p", { class: "field-error", id: "f-error", role: "alert" });
  const submit = h("button", { type: "submit", class: "btn primary" }, "Publish");
  const form = h("form", { class: "card form", novalidate: true },
    h("label", { for: "f-title" }, "Title"), title, error,
    h("span", { class: "field-name" }, "Topic"),
    segmented("Topic", CATEGORIES, category, (value) => (category = value)),
    h("label", { for: "f-body" }, "Details ", h("small", {}, "optional")), details,
    submit,
  );
  form.onsubmit = async (event) => {
    event.preventDefault();
    const invalid = title.value.trim().length < 3;
    error.textContent = invalid ? "Write at least 3 characters." : "";
    title.setAttribute("aria-invalid", String(invalid));
    if (invalid) return title.focus();
    submit.disabled = true;
    submit.textContent = "Publishing…";
    try {
      const { idea } = await api<{ idea: Idea }>("/api/ideas", "POST", { title: title.value, body: details.value, category });
      ideas = [idea, ...ideas!];
      toast("Published");
      location.hash = `#idea/${idea.id}`;
    } catch (failed) {
      error.textContent = (failed as Error).message;
      submit.disabled = false;
      submit.textContent = "Publish";
    }
  };
  return [form];
}

const themeChoice = () =>
  segmented<Theme>("Theme", [["system", "Auto"], ["light", "Light"], ["dark", "Dark"]], chosenTheme, saveTheme);

function meScreen() {
  const { nickname, campus, wave, sandbox } = app.user as NonNullable<App["user"]> & { sandbox?: boolean };
  const fact = (name: string, value?: string) => value && h("div", { class: "fact" }, h("span", {}, name), h("strong", {}, value));
  return [
    h("section", { class: "card me" },
      h("div", { class: "avatar", "aria-hidden": "true" }, nickname.slice(0, 2).toUpperCase()),
      h("h1", {}, nickname),
      sandbox && h("span", { class: "chip" }, "Test mode"),
    ),
    h("section", { class: "card" }, fact("Campus", campus), fact("Wave", wave)),
    h("h2", {}, "Theme"),
    themeChoice(),
    h("p", { class: "muted small" }, "Your ideas are visible to everyone who uses this app. Saved ideas and the theme are yours only."),
  ];
}

const TITLES = { home: "Starter", list: "Ideas", new: "New idea", idea: "Idea", me: "Me" };

/** What a visitor sees: nothing is asked of the server until they sign in. */
const welcome = () =>
  state("bulb", "Ideas from your campus", "Sign in to read them and add your own.",
    button("Sign in", {
      class: "btn primary",
      // On your own domain the page leaves here and comes back signed in.
      onclick: () => void app.signIn({ reason: "To show your name on your ideas" }).catch((error) => toast(error.message)),
    }, "user"));

function render() {
  const [route = "home", id] = location.hash.slice(1).split("/");
  const page = (Object.hasOwn(TITLES, route) ? route : "home") as keyof typeof TITLES;
  $("title").textContent = TITLES[page];
  $("back").hidden = page !== "idea";
  $("appicon").hidden = page === "idea";
  for (const tab of document.querySelectorAll<HTMLAnchorElement>(".tabbar a"))
    tab.toggleAttribute("aria-current", tab.dataset.tab === (page === "idea" ? "list" : page));

  if (failure)
    return view.replaceChildren(state("alert", "Could not load", failure, button("Try again", { class: "btn primary", onclick: () => (app ? load() : location.reload()) }, "refresh")));
  if (app && !app.user) return view.replaceChildren(welcome());
  if (!ideas) return view.replaceChildren(skeleton());
  const screen =
    page === "home" ? homeScreen(ideas)
    : page === "list" ? listScreen(ideas)
    : page === "new" ? formScreen()
    : page === "me" ? meScreen()
    : detailScreen(ideas.find((idea) => String(idea.id) === id));
  view.replaceChildren(...(screen.filter(Boolean) as Node[]));
}

function setUpChrome() {
  const tabIcons: Record<string, IconName> = { home: "home", list: "list", new: "plus", me: "user" };
  for (const tab of document.querySelectorAll<HTMLAnchorElement>(".tabbar a")) tab.prepend(icon(tabIcons[tab.dataset.tab!]!));
  $("back").append(icon("back"));
  $("back").onclick = () => history.back();
  $("menu").append(icon("menu"));
  $("menu").onclick = () =>
    openSheet("Menu",
      h("a", { class: "btn", href: "#new", onclick: closeSheet }, icon("plus"), "Add an idea"),
      button("Reload", { onclick: () => { closeSheet(); void load(); } }, "refresh"),
      h("span", { class: "field-name" }, "Theme"),
      themeChoice(),
      button("Close app", { onclick: close }, "close"),
    );
  addEventListener("hashchange", () => {
    render();
    scrollTo(0, 0);
    view.focus({ preventScroll: true });
  });
}

/** Room taken by the 21ID window's own controls and the phone's notch. */
function applySafeArea(area: { top: number; right: number; bottom: number; left: number }) {
  for (const side of ["top", "right", "bottom", "left"] as const)
    document.documentElement.style.setProperty(`--launch-${side}`, `${Number(area[side]) || 0}px`);
}

/** At the start, after signing in, and when the session ends. */
async function welcomed() {
  $("subtitle").textContent = app.user?.nickname ?? "Not signed in";
  if (app.user) return load();
  ideas = null;
  failure = "";
  render();
}

applyTheme("system");
setUpChrome();
render();
try {
  app = await open({ resume: true });
  const launched = await launch();
  if (launched) applySafeArea(launched.safeArea);
  applyTheme("system");
  app.onUser(() => void welcomed());
  await welcomed();
} catch (error) {
  $("subtitle").textContent = "Not signed in";
  failure = (error as Error).message;
  render();
}
