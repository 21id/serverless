/** The screen of `21id` without arguments. It only chooses a command; `run` does the work. */
import { createInterface } from "node:readline";
import { call, origins, signedIn } from "./auth.ts";
import type { Context } from "./context.ts";
import { loadProject } from "./project.ts";
import { paint, type Terminal } from "./ui.ts";

export interface State {
  account: { status: "checking" | "out" | "in" | "problem"; text?: string };
  project: { slug: string; linked: boolean } | { problem: string } | null;
}

export interface Action {
  label: string;
  hint: string;
  /** Missing for Quit. */
  argv?: string[];
  /** Asked before running; the answer becomes the last argument. */
  ask?: { prompt: string; required: boolean };
}

export function actions({ account, project }: State): Action[] {
  const signed = account.status !== "out";
  const list: Action[] = [];
  if (!signed) list.push({ label: "Sign in", hint: "with your 21ID", argv: ["login"] });
  if (project && "slug" in project) {
    list.push({ label: "Run locally", hint: "fake student, Ctrl+C stops it", argv: ["dev"] });
    list.push({ label: "Build", hint: "into .21id/out", argv: ["build"] });
    if (signed && !project.linked)
      list.push({ label: "Link", hint: "to a hosted 21ID app", argv: ["link"], ask: { prompt: "App slug or id (Enter if you have one hosted app): ", required: false } });
    if (signed && project.linked)
      list.push(
        { label: "Deploy", hint: "build and publish", argv: ["deploy"] },
        { label: "Logs", hint: "server logs", argv: ["logs"] },
        { label: "API calls", hint: "21ID and School 21", argv: ["api-logs"] },
        { label: "Secrets", hint: "list names", argv: ["secrets", "list"] },
        { label: "Domains", hint: "list custom domains", argv: ["domains", "list"] },
        { label: "Versions", hint: "with their dates", argv: ["versions"] },
        { label: "Roll back", hint: "to an earlier version", argv: ["rollback"], ask: { prompt: "Version to serve (Ctrl+D cancels, Enter = previous): ", required: false } },
      );
    list.push({ label: "Open", hint: "the app in the browser", argv: ["open"] });
  } else if (!project) {
    list.push({ label: "New app", hint: "create a small working app", argv: ["init"], ask: { prompt: "Folder name (Enter cancels): ", required: true } });
  }
  if (signed) list.push({ label: "My apps", hint: "list your 21ID apps", argv: ["apps"] }, { label: "Sign out", hint: "revoke the token", argv: ["logout"] });
  list.push({ label: "All commands", hint: "help", argv: ["--help"] }, { label: "Quit", hint: "q" });
  return list;
}

const ART = [
  "██████╗  ██╗    ██╗██████╗ ",
  "╚════██╗███║    ██║██╔══██╗",
  " █████╔╝╚██║    ██║██║  ██║",
  "██╔═══╝  ██║    ██║██║  ██║",
  "███████╗ ██║    ██║██████╔╝",
  "╚══════╝ ╚═╝    ╚═╝╚═════╝ ",
];

/** For windows too short for the large one. */
const SMALL_ART = ["▀▀█ ▄█   █ █▀▄", "▄▀▀  █   █ █ █", "▀▀▀ ▀▀▀  ▀ ▀▀ "];

const ACCOUNT = { checking: "checking sign-in…", out: "not signed in", in: "signed in", problem: "sign-in problem" };

/** Cuts to the width before colouring, so that no line ever wraps. */
const fit = (text: string, width: number) => {
  const chars = [...text];
  return chars.length <= width ? text : `${chars.slice(0, Math.max(0, width - 1)).join("")}…`;
};

/** The whole screen as lines, never wider than `columns - 1` nor longer than `rows`. */
export function render(state: State, selected: number, columns: number, rows: number): string[] {
  const width = Math.max(1, columns - 1);
  const list = actions(state);
  const { account, project } = state;
  const line = (text: string, style: (text: string) => string = (t) => t) => style(fit(text, width));
  const where = !project
    ? "no 21id.json in this folder"
    : "problem" in project
      ? project.problem
      : `${project.slug}, ${project.linked ? "linked" : "not linked to an app"}`;
  const status = [
    line(`Account  ${account.status === "in" && account.text ? `signed in as ${account.text}` : ACCOUNT[account.status]}${account.status === "problem" && account.text ? `: ${account.text}` : ""}`, account.status === "in" ? paint.green : account.status === "problem" ? paint.red : undefined),
    line(`Project  ${where}`, project && "problem" in project ? paint.red : undefined),
  ];
  const keys = line("↑↓ move · Enter run · q quit", paint.dim);

  const big = width >= 40 && rows >= ART.length + 6 + list.length;
  const header = big
    ? [...ART.map((a) => line(a, paint.cyan)), line("School 21 identity and mini-apps", paint.dim), "", ...status, ""]
    : width >= 15 && rows >= SMALL_ART.length + 6 + list.length
      ? [...SMALL_ART.map((a) => line(a, paint.cyan)), "", ...status, ""]
      : rows >= 12
      ? [line("21ID", (t) => paint.bold(paint.cyan(t))), "", ...status, ""]
      : rows >= 6
        ? [line("21ID", (t) => paint.bold(paint.cyan(t))), ...status]
        : [];
  const footer = rows >= 12 ? ["", keys] : [];

  const room = Math.max(1, rows - header.length - footer.length);
  const first = Math.min(Math.max(0, selected - room + 1), Math.max(0, list.length - room));
  const labels = Math.max(...list.map((a) => a.label.length));
  const items = list.slice(first, first + room).map((action, i) => {
    const active = first + i === selected;
    const text = `${active ? "›" : " "} ${action.label.padEnd(labels)}`;
    const hint = width >= labels + 34 ? `  ${action.hint}` : "";
    const head = fit(text, width);
    return (active ? paint.inverse(head) : head) + (hint ? paint.dim(fit(hint, width - text.length)) : "");
  });
  return [...header, ...items, ...footer].slice(0, rows);
}

async function loadState(context: Context): Promise<Omit<State, "account">> {
  try {
    const { config } = await loadProject(context.cwd);
    return { project: { slug: config.slug, linked: Boolean(config.appId) } };
  } catch (error) {
    const known = error as { code?: string; message: string };
    return { project: known.code === "no_project" ? null : { problem: known.message } };
  }
}

/** Who the stored token belongs to. Never starts a login. */
async function loadAccount(context: Context): Promise<State["account"]> {
  if (!(await signedIn(context))) return { status: "out" };
  try {
    const { issuer } = await origins(context);
    const user = await call(context, `${issuer}/userinfo`, { signal: AbortSignal.timeout(5000) });
    return { status: "in", text: String(user.preferred_username ?? user.nickname ?? user.sub).replace(/[\x00-\x1f\x7f-\x9f]/g, "") };
  } catch (error) {
    if ((error as { code?: string }).code === "session_expired") return { status: "out" };
    return { status: "problem", text: "cannot reach 21ID" };
  }
}

const ask = (terminal: Terminal, prompt: string) =>
  new Promise<string | null>((resolve) => {
    const reader = createInterface({ input: terminal.input as any, output: terminal.output as any, terminal: true });
    reader.question(prompt, (answer) => {
      resolve(answer.trim());
      reader.close();
    });
    // Ctrl+C or Ctrl+D cancels the question, not the program.
    reader.on("SIGINT", () => reader.close());
    reader.on("close", () => resolve(null));
  });

/** Shows the menu until Quit. `execute` runs one command on the normal screen. */
export async function tui(context: Context, terminal: Terminal, execute: (argv: string[]) => Promise<number>): Promise<number> {
  const { input, output } = terminal;
  let state: State = { account: { status: "checking" }, ...(await loadState(context)) };
  let selected = 0;
  let open = false;
  let pressed: ((key: string) => void) | undefined;

  const draw = () => {
    if (!open) return;
    const lines = render(state, selected, output.columns || 80, output.rows || 24);
    output.write(`\x1b[H${lines.map((l) => `${l}\x1b[K`).join("\r\n")}\x1b[J`);
  };
  const enter = () => {
    open = true;
    output.write("\x1b[?1049h\x1b[?25l");
    input.setRawMode(true);
    input.resume();
    draw();
  };
  /** Gives the terminal back as we found it. Safe to call twice. */
  const leave = () => {
    if (!open) return;
    open = false;
    input.setRawMode(false);
    input.pause();
    output.write("\x1b[?25h\x1b[?1049l");
  };
  const onData = (data: Buffer | string) => pressed?.(data.toString());
  const key = () => new Promise<string>((resolve) => (pressed = resolve));

  const signals = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;
  const onSignal = (name: NodeJS.Signals) => {
    leave();
    process.exit(signals[name as keyof typeof signals]);
  };
  const guard = (on: boolean) => {
    for (const name of Object.keys(signals) as (keyof typeof signals)[]) process[on ? "on" : "off"](name, onSignal);
  };

  input.on("data", onData);
  output.on("resize", draw);
  process.on("exit", leave);
  // A crash must not leave the terminal in raw mode on the other screen.
  process.on("uncaughtExceptionMonitor", leave);
  try {
    enter();
    guard(true);
    let account = loadAccount(context);
    const show = () =>
      void account.then((value) => {
        // The list changes with the account: keep the cursor on the same action.
        const label = actions(state)[selected]?.label;
        const wasChecking = state.account.status === "checking";
        state = { ...state, account: value };
        const found = actions(state).findIndex((a) => a.label === label);
        selected = wasChecking && selected === 0 ? 0 : Math.max(0, found);
        draw();
      });
    show();
    for (;;) {
      const pressedKey = await key();
      const list = actions(state);
      if (pressedKey === "\x03") return 130;
      if (pressedKey === "q" || pressedKey === "\x1b") return 0;
      if (pressedKey === "\x1b[A" || pressedKey === "k") selected = (selected - 1 + list.length) % list.length;
      else if (pressedKey === "\x1b[B" || pressedKey === "j" || pressedKey === "\t") selected = (selected + 1) % list.length;
      else if (pressedKey === "\r" || pressedKey === "\n") {
        const action = list[selected]!;
        if (!action.argv) return 0;
        // Two refreshes at once would spend the same one-time refresh token.
        await account;
        pressed = undefined;
        leave();
        guard(false);
        let argv: string[] | null = action.argv;
        if (action.ask) {
          input.resume();
          const answer = await ask(terminal, action.ask.prompt);
          input.pause();
          argv = answer === null || (!answer && action.ask.required) ? null : answer ? [...argv, answer] : argv;
        }
        if (argv) {
          await execute(argv);
          output.write(`\n${paint.dim("Press any key to return, q to quit.")}`);
          input.setRawMode(true);
          input.resume();
          const after = await key();
          input.setRawMode(false);
          output.write("\n");
          if (after === "q") return 0;
          if (after === "\x03") return 130;
          state = { ...state, ...(await loadState(context)) };
          account = loadAccount(context);
          show();
        }
        selected = Math.min(selected, actions(state).length - 1);
        enter();
        guard(true);
      }
      draw();
    }
  } finally {
    leave();
    input.pause();
    guard(false);
    input.off("data", onData);
    output.off("resize", draw);
    process.off("exit", leave);
    process.off("uncaughtExceptionMonitor", leave);
  }
}
