/** `mail.invite` of `21id dev`: the platform's checks, and the mail in your terminal instead of a mailbox. */
import { CliError } from "./context.ts";

const KINDS = ["invited", "changed", "cancelled", "reminder"];
const LANGUAGES = ["en", "ru", "uz", "uz_new", "tg"];
const FIELDS = ["to", "event", "kind", "title", "starts_at", "ends_at", "place", "url", "language"];
const ONE_LINE = /^[^\p{Cc}\p{Zl}\p{Zp}]*$/u;
const DAY = 86_400;

const invalid = (what: string) => Object.assign(new CliError("invalid_params", `Check ${what}`), { status: 422 });
const text = (value: unknown, min: number) => typeof value === "string" && value.length <= 120 && value.trim().length >= min && ONE_LINE.test(value);

interface Known {
  state: string;
  cancelled: boolean;
  start: number;
  reminded: Set<number>;
}

/** `print` gets one line for each mail. */
export function fakeMail(print: (line: string) => void) {
  const known = new Map<string, Known>();
  const addresses = new Set<string>();
  const today = new Map<string, number>();

  return (params: Record<string, any>, signedIn: boolean) => {
    const { to, event, kind, title, place = "", url = "" } = params;
    const [[by, name] = [], ...more] = Object.entries(to ?? {});
    if (more.length || typeof name !== "string") throw invalid("to");
    if (by === "email" ? !/^[^\s@<>",]{1,64}@([a-z0-9-]+\.)+[a-z]{2,}$/i.test(name) : by !== "user" && by !== "nickname") throw invalid(`to.${by}`);
    const unknown = Object.keys(params).find((key) => !FIELDS.includes(key));
    if (unknown) throw invalid(unknown);
    if (!/^[\w.:-]{1,100}$/.test(String(event))) throw invalid("event");
    if (!KINDS.includes(kind)) throw invalid("kind");
    if (!text(title, 1)) throw invalid("title");
    if (!text(place, 0)) throw invalid("place");
    if (params.language !== undefined && !LANGUAGES.includes(params.language)) throw invalid("language");
    const [start, end] = ["starts_at", "ends_at"].map((key) => {
      const value = String(params[key]);
      if (!/T.*(Z|[+-]\d\d:?\d\d)$/.test(value) || Number.isNaN(Date.parse(value))) throw invalid(key);
      return Date.parse(value);
    }) as [number, number];
    if (end <= start || end - start > 31 * DAY * 1000 || (kind !== "cancelled" && end <= Date.now())) throw invalid("ends_at");
    // Locally the app's own address is the one of `21id dev`.
    if (url && !/^(https:\/\/|http:\/\/(127\.0\.0\.1|localhost):)[!-~]+$/.test(url)) throw invalid("url");
    if (kind === "invited" && !signedIn) throw Object.assign(new CliError("unauthenticated", "Sign in first"), { status: 401 });

    const address = `${by}:${name.toLowerCase()}`;
    const key = `${event} ${address}`;
    const row = known.get(key);
    if (!row && kind !== "invited") return { status: "skipped" };
    const state = JSON.stringify([kind === "cancelled", start, end, title, place, url]);
    if (kind === "reminder") {
      if (row!.cancelled || row!.start !== start) return { status: "skipped" };
      if (row!.reminded.has(start)) return { status: "sent" };
    } else if (row?.state === state) return { status: "sent" };

    const limited = (limit: string, words: string) =>
      Object.assign(new CliError("rate_limited", words), { status: 429, retry_after: DAY, limit });
    // The fake student is `dev-student`; their own booking is not a new address.
    const fresh = !addresses.has(address) && address !== "user:dev-student" && address !== "nickname:devstud";
    if (fresh && addresses.size >= 20) throw limited("student", "At most 20 new addresses of one student a day");
    if ((today.get(address) ?? 0) >= 5) throw limited("address", "At most 5 mails to one address a day");
    if (fresh) addresses.add(address);
    today.set(address, (today.get(address) ?? 0) + 1);
    if (kind === "reminder") row!.reminded.add(start);
    else known.set(key, { state, cancelled: kind === "cancelled", start, reminded: row?.reminded ?? new Set() });
    print(`mail: ${kind} -> ${name}: ${title}, ${params.starts_at}${place && `, ${place}`}${url && `\n      ${url}`}`);
    return { status: "queued" };
  };
}
