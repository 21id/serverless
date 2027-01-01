import { CliError } from "./context.ts";

/** The synthetic student of `21id dev`. No real data. */
export const student = (scopes: string[]) => ({
  sub: "dev-student",
  nickname: "devstud",
  campus: "Tashkent",
  wave: "Dev",
  account_type: null,
  lang: "en",
  sandbox: true,
  scopes,
});

const project = { id: 1, title: "C2_SimpleBashUtils", type: "INDIVIDUAL", status: "ACCEPTED", completionDateTime: "2026-01-15T10:00:00Z", finalPercentage: 100 };
const xp = [{ expValue: 200, accrualDateTime: "2026-01-15T10:00:00Z" }];
const graph = {
  nodes: [{ id: "n1", label: "C", items: [{ id: "i1", code: "C2", handles: [], entityType: "PROJECT", entityId: 1 }] }],
  edges: [],
};
const feedback = { averageVerifierPunctuality: 4, averageVerifierInterest: 3.5, averageVerifierThoroughness: 3.8, averageVerifierFriendliness: 3.9 };
const author = { nickname: "friend", photo_url: null };
const date = "2026-12-20T10:00:00Z";
const adminItem = { id: "dev-thanks", author: { nickname: "devstud" }, audience: { type: "user", value: "friend" }, text: "Thank you for the review!", signed: false, status: "pending", edited: false, revision: 0, created_at: date };
const DAY = 86_400_000;
/** A 1x1 white PNG. */
const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC";

/** The platform's size and format check; it also re-encodes, which the fake does not. */
function checkImage(image: unknown) {
  if (typeof image !== "string" || image.length > 700_000) throw new CliError("invalid_params", "Check image: base64, at most 700000 characters");
  if (!/^(\/9j\/|iVBORw0KGgo|UklGR)[A-Za-z0-9+/]*={0,2}$/.test(image)) throw new CliError("invalid_image", "Choose a JPEG, PNG or WebP image");
}
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** One week a call, like the platform. */
function logtime({ from, to }: { from?: string; to?: string }) {
  const start = Date.parse(from ?? "2026-01-01");
  const monday = start - ((new Date(start).getUTCDay() + 6) % 7) * DAY;
  if (Number.isNaN(monday)) throw new CliError("invalid_params", "Check from");
  const next = day(monday + 7 * DAY);
  return { week: day(monday), hours: 6.5, next: to && next <= to ? next : null };
}

const profile = {
  login: "devstud",
  className: "Dev class",
  parallelName: "Core program",
  expValue: 1200,
  level: 5,
  expToNextLevel: 300,
  campus: { id: "dev-campus", shortName: "Tashkent" },
  status: "ACTIVE",
};
const page = (params: any, items: unknown[]) => items.slice(params.offset ?? 0, (params.offset ?? 0) + (params.limit ?? 50));

const OWN: Record<string, (params: any) => unknown> = {
  profile: () => profile,
  projects: (p) => ({ projects: page(p, [project]) }),
  points: () => ({ peerReviewPoints: 5, codeReviewPoints: 10, coins: 120 }),
  xpHistory: (p) => ({ expHistory: page(p, xp) }),
  skills: () => ({ skills: [{ name: "C", points: 120 }] }),
  coalition: () => ({ coalitionId: 1, name: "Dev coalition", rank: 1 }),
  badges: () => ({ badges: [] }),
  logtime,
  feedback: () => feedback,
};
const ALL: Record<string, (params: any) => unknown> = {
  campuses: () => ({ campuses: [{ id: "dev-campus", shortName: "Tashkent", fullName: "Tashkent" }] }),
  campusStudents: (p) => ({ participants: page(p, ["devstud"]) }),
  student: () => profile,
  studentProjects: OWN.projects!,
  studentPoints: OWN.points!,
  studentXpHistory: OWN.xpHistory!,
  studentCoalition: OWN.coalition!,
  "projects.graph": () => graph,
  project: () => project,
};
const ID21: Record<string, (params: any) => unknown> = {
  me: () => ({ sub: "dev-student", nickname: "devstud", campus: "Tashkent", wave: "Dev", account_type: null }),
  contacts: () => ({ telegram: null, phone: null, other: [], sharing: null }),
  communities: () => ({ items: [] }),
  card: () => ({ card: null }),
  "directory.search": () => ({ items: [{ nickname: "friend", photo_url: null, campus: "Tashkent", wave: "Dev", parallel: null, tribe: null }], next: null }),
  "messages.send": () => ({ id: "dev-message", status: "accepted" }),
  "moderated.submit": () => ({ id: "dev-thanks", status: "pending" }),
  "moderated.mine": () => ({
    items: [
      { id: "dev-thanks", audience: { type: "user", value: "friend" }, text: "Thank you for the review!", signed: false, status: "pending", created_at: date },
      { id: "dev-sent", audience: { type: "wave", value: "Dev" }, text: "Happy New Year!", signed: true, status: "sent", created_at: date, decided_at: date, recipients: 3, delivered: 3 },
    ],
    next: null,
  }),
  "moderated.wall": () => ({
    items: [
      { id: "dev-ball-signed", text: "Happy New Year, everyone!", signed: true, author, approved_at: date },
      { id: "dev-ball-secret", text: "May your reviews be kind.", signed: false, approved_at: date },
    ],
    next: null,
  }),
  // `21id dev` treats its student as a global administrator.
  "moderated.admin_list": () => ({ items: [{ ...adminItem, has_image: true }], next: null }),
  "moderated.admin_image": () => ({ image: pixel }),
  "moderated.admin_broadcast": ({ image, test }) => {
    checkImage(image);
    return { id: "dev-official", status: test ? "approved" : "pending", recipients_estimate: 3 };
  },
  "moderated.admin_update": ({ text }) => ({ ...adminItem, text: String(text), edited: true, revision: 1 }),
  "moderated.admin_delete": () => ({ ok: true }),
  "moderated.admin_decide": ({ decision }) => ({ ...adminItem, status: String(decision), revision: 1 }),
  // One signed, and one secret: guess "friend" to reveal it.
  "moderated.received": ({ after }) => ({
    ...(!after && {
      official: [{ id: "dev-official", audience_type: "all", from_name: "Santa", official: true, text: "Happy New Year to everyone!", received_at: date, signed: true, guesses_left: 0 }],
    }),
    items: [
      { id: "dev-signed", audience_type: "user", text: "You helped me a lot this year.", received_at: date, signed: true, author, guesses_left: 3 },
      { id: "dev-secret", audience_type: "tribe", text: "Glad to be in one tribe with you.", received_at: date, signed: false, guesses_left: 3 },
    ],
    next: null,
  }),
  "moderated.guess": ({ nickname }) =>
    String(nickname).toLowerCase() === author.nickname ? { correct: true, guesses_left: 2, author } : { correct: false, guesses_left: 2, hint: "Tashkent" },
};

/** `dev:<configuration>` is a guest code of a local screen with that configuration; it can be used again. */
export function fakeRedeem(code: unknown) {
  const [, json] = /^dev:(\{.*\})$/s.exec(String(code)) ?? [];
  try {
    const config = JSON.parse(json ?? "");
    return { screen: { id: "dev-screen", kind: "browser", name: "Dev screen", campus: "Tashkent", location: null, config, door: true } };
  } catch {
    throw Object.assign(new CliError("code_expired", 'This code does not work. Locally use dev:{"your":"configuration"}'), { status: 410 });
  }
}

const SCOPE: Record<string, string> = {
  contacts: "contacts:read",
  communities: "communities:read",
  card: "card:read",
  "directory.search": "directory:read",
  "messages.send": "messages:send",
  "moderated.submit": "messages:moderated",
  "moderated.mine": "messages:moderated",
  "moderated.received": "messages:moderated",
  "moderated.guess": "messages:moderated",
  "moderated.wall": "messages:moderated",
  "moderated.admin_list": "messages:moderated",
  "moderated.admin_update": "messages:moderated",
  "moderated.admin_delete": "messages:moderated",
  "moderated.admin_decide": "messages:moderated",
  "moderated.admin_image": "messages:moderated",
  "moderated.admin_broadcast": "messages:moderated",
};
const SCHOOL_SCOPE: Record<string, string> = { logtime: "school:logtime:read", feedback: "school:feedback:read" };

/** Same refusals as the platform: allowlisted methods, a session for own data, declared scopes. */
export function fakeCall(api: string, method: string, signedIn: boolean, scopes: string[], params: object): unknown {
  const all = api === "school21" && Object.hasOwn(ALL, method);
  const table = api === "21id" ? ID21 : api === "school21" ? (all ? ALL : OWN) : null;
  if (!table || !Object.hasOwn(table, method)) throw new CliError("unknown_method", `${api}.${method} does not exist`);
  if (!all && !signedIn) throw new CliError("invalid_session", "Sign in first");
  const scope = all ? "school:students:read" : api === "school21" ? (SCHOOL_SCOPE[method] ?? "school:read") : SCOPE[method];
  if (scope && !scopes.includes(scope))
    throw new CliError("insufficient_scope", `Permission ${scope} is required: add it to "scopes" in 21id.json`);
  const { image } = params as { image?: unknown };
  if (api === "21id" && image !== undefined && (method === "messages.send" || method === "moderated.submit")) {
    if (method === "messages.send" && !scopes.includes("messages:images"))
      throw new CliError("insufficient_scope", 'Permission messages:images is required: add it to "scopes" in 21id.json');
    checkImage(image);
  }
  return table[method]!(params);
}
