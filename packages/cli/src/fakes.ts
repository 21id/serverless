import { CliError } from "./context.ts";

/** The synthetic student of `21id dev`. No real data. */
export const student = (scopes: string[]) => ({
  sub: "dev-student",
  nickname: "devstud",
  campus: "Tashkent",
  wave: "Dev",
  lang: "en",
  sandbox: true,
  scopes,
});

const project = { id: 1, title: "C2_SimpleBashUtils", type: "INDIVIDUAL", status: "ACCEPTED", completionDateTime: "2026-01-15T10:00:00Z", finalPercentage: 100 };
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
  xpHistory: (p) => ({ xpHistory: page(p, [{ expValue: 200, accrualDateTime: "2026-01-15T10:00:00Z" }]) }),
  skills: () => ({ skills: [{ name: "C", points: 120 }] }),
  coalition: () => ({ name: "Dev coalition", rank: 1 }),
  badges: () => ({ badges: [] }),
};
const ALL: Record<string, (params: any) => unknown> = {
  campuses: () => ({ campuses: [{ id: "dev-campus", shortName: "Tashkent", fullName: "Tashkent" }] }),
  campusStudents: (p) => ({ participants: page(p, ["devstud"]) }),
  student: () => profile,
  studentProjects: OWN.projects!,
  studentPoints: OWN.points!,
  studentXpHistory: OWN.xpHistory!,
  studentCoalition: OWN.coalition!,
  "projects.graph": () => ({ projects: [project] }),
  project: () => project,
};
const ID21: Record<string, (params: any) => unknown> = {
  me: () => ({ sub: "dev-student", nickname: "devstud", campus: "Tashkent", wave: "Dev" }),
  contacts: () => ({ telegram: null, phone: null, other: [], sharing: null }),
  communities: () => ({ items: [] }),
  card: () => ({ card: null }),
  "directory.search": () => ({ items: [{ nickname: "friend", photo_url: null, campus: "Tashkent", wave: "Dev", parallel: null, tribe: null }], next: null }),
  "messages.send": () => ({ id: "dev-message", status: "accepted" }),
};

const SCOPE: Record<string, string> = {
  contacts: "contacts:read",
  communities: "communities:read",
  card: "card:read",
  "directory.search": "directory:read",
  "messages.send": "messages:send",
};

/** Same refusals as the platform: allowlisted methods, a session for own data, declared scopes. */
export function fakeCall(api: string, method: string, signedIn: boolean, scopes: string[], params: object): unknown {
  const all = api === "school21" && Object.hasOwn(ALL, method);
  const table = api === "21id" ? ID21 : api === "school21" ? (all ? ALL : OWN) : null;
  if (!table || !Object.hasOwn(table, method)) throw new CliError("unknown_method", `${api}.${method} does not exist`);
  if (!all && !signedIn) throw new CliError("invalid_session", "Sign in first");
  const scope = all ? "school:students:read" : api === "school21" ? "school:read" : SCOPE[method];
  if (scope && !scopes.includes(scope))
    throw new CliError("insufficient_scope", `Permission ${scope} is required: add it to "scopes" in 21id.json`);
  return table[method]!(params);
}
