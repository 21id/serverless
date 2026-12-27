// Small building blocks shared by the screens. Everything a person typed goes in as text.
import { icon, type IconName } from "./icons.ts";

type Child = Node | string | false | null | undefined;

/** `h("a", { class: "row", href: "#list" }, "Ideas")`; `on…` keys become listeners. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Record<string, unknown> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value === undefined || value === false) continue;
    if (name.startsWith("on")) element.addEventListener(name.slice(2), value as EventListener);
    else element.setAttribute(name, value === true ? "" : String(value));
  }
  element.append(...(children.filter(Boolean) as (Node | string)[]));
  return element;
}

export const button = (label: string, props: Record<string, unknown> = {}, name?: IconName) =>
  h("button", { type: "button", class: "btn", ...props }, name && icon(name), label);

/** One state for "nothing here" and "it failed": icon, what happened, what to do. */
export const state = (name: IconName, title: string, text: string, action?: HTMLElement) =>
  h("div", { class: "state" }, h("div", { class: "state-icon" }, icon(name)), h("h2", {}, title), h("p", { class: "muted" }, text), action);

export const skeleton = (rows = 3) =>
  h("div", { class: "stack", "aria-busy": "true", "aria-label": "Loading" }, ...Array.from({ length: rows }, () => h("div", { class: "card skeleton" })));

/** A row of choices where exactly one is pressed. */
export function segmented<T extends string>(label: string, options: [T, string][], value: T, onPick: (value: T) => void) {
  const group = h("div", { class: "segmented", role: "group", "aria-label": label });
  for (const [option, text] of options)
    group.append(
      h("button", {
        type: "button",
        "aria-pressed": String(option === value),
        onclick: (event: Event) => {
          for (const other of group.children) other.setAttribute("aria-pressed", String(other === event.currentTarget));
          onPick(option);
        },
      }, text),
    );
  return group;
}

let hiding: ReturnType<typeof setTimeout> | undefined;
export function toast(text: string) {
  const box = document.getElementById("toast")!;
  box.textContent = text;
  box.classList.add("show");
  clearTimeout(hiding);
  hiding = setTimeout(() => box.classList.remove("show"), 2400);
}

/** The slide-up menu. `<dialog>` keeps focus inside and closes on Escape. */
export function openSheet(title: string, ...content: Child[]) {
  const sheet = document.getElementById("sheet") as HTMLDialogElement;
  sheet.replaceChildren(
    h("div", { class: "grip", "aria-hidden": "true" }),
    h("div", { class: "sheet-head" }, h("h2", {}, title), h("button", { type: "button", class: "iconbtn", "aria-label": "Close menu", onclick: () => sheet.close() }, icon("close"))),
    h("div", { class: "stack" }, ...content),
  );
  // A tap on the dimmed background lands on the dialog itself.
  sheet.onclick = (event) => event.target === sheet && sheet.close();
  sheet.showModal();
}
export const closeSheet = () => (document.getElementById("sheet") as HTMLDialogElement).close();
