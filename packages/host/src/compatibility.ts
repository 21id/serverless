// The one list of platform changes an app opts into by date. Behaviour is decided only by `has`.

export interface Change {
  /** Turns the change on before its date. */
  flag: string;
  /** Keeps the old behaviour after its date. */
  off_flag: string;
  /** Apps with this date or a later one get the change. */
  since: string;
  summary: string;
}

/** Changes are only ever added, each with a date not earlier than the last one. web-app keeps the same list. */
export const CHANGES: readonly Change[] = [
  {
    flag: "optional_sign_in",
    off_flag: "sign_in_on_open",
    since: "2027-01-01",
    summary: "The app opens without sign-in and asks for it when needed. Calls without a session answer 401 unauthenticated.",
  },
  {
    flag: "streaming_answers",
    off_flag: "buffered_answers",
    since: "2027-01-01",
    summary: "A text/event-stream answer of the app's server is passed on as it is written, for up to 120 seconds.",
  },
];

/** What a release without a date gets, for ever. */
export const DEFAULT_DATE = "2026-12-31";
/** The newest date this platform knows. */
export const NEWEST_DATE = CHANGES.at(-1)!.since;

export interface Compatibility {
  compatibility_date?: string;
  compatibility_flags?: string[];
}

const FLAGS = new Set(CHANGES.flatMap((change) => [change.flag, change.off_flag]));

const isDate = (value: unknown): value is string => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(value);
};

/** The date and flags of a manifest or of 21id.json, checked. Throws an Error with a message for the developer. */
export function parseCompatibility(source: { compatibility_date?: unknown; compatibility_flags?: unknown }): Required<Compatibility> {
  const { compatibility_date: date = DEFAULT_DATE, compatibility_flags: flags = [] } = source;
  if (!isDate(date)) throw new Error(`"compatibility_date" must be a date such as "${NEWEST_DATE}"`);
  if (date > NEWEST_DATE) throw new Error(`"compatibility_date" ${date} is later than ${NEWEST_DATE}, the newest this version knows`);
  if (!Array.isArray(flags)) throw new Error(`"compatibility_flags" must be a list of names`);
  for (const flag of flags) {
    if (typeof flag !== "string" || !FLAGS.has(flag)) throw new Error(`Unknown compatibility flag ${JSON.stringify(flag)}. Known: ${[...FLAGS].join(", ")}`);
  }
  for (const { flag, off_flag } of CHANGES) {
    if (flags.includes(flag) && flags.includes(off_flag)) throw new Error(`"${flag}" and "${off_flag}" cannot be used together`);
  }
  return { compatibility_date: date, compatibility_flags: [...new Set(flags as string[])].sort() };
}

/** Whether a release gets a change. */
export function has(release: Compatibility | undefined, flag: string): boolean {
  const change = CHANGES.find((c) => c.flag === flag);
  if (!change) throw new Error(`Unknown change ${flag}`);
  const flags = release?.compatibility_flags ?? [];
  if (flags.includes(change.flag)) return true;
  if (flags.includes(change.off_flag)) return false;
  return (release?.compatibility_date ?? DEFAULT_DATE) >= change.since;
}
