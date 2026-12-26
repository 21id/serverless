import { db, handleSession, kv, session, type Session } from "@21id/app/server";

const CATEGORIES = ["study", "project", "fun"];
const THEMES = ["system", "light", "dark"];
const MAX_SAVED = 200;

let ready: Promise<unknown> | undefined;
const migrate = () =>
  (ready ??= db
    .migrate([
      {
        id: "001_ideas",
        sql: "CREATE TABLE ideas (id INTEGER PRIMARY KEY, sub TEXT NOT NULL, author TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, category TEXT NOT NULL, at INTEGER NOT NULL)",
      },
    ])
    .catch((error) => {
      ready = undefined;
      throw error;
    }));

interface Row {
  id: number;
  sub: string;
  author: string;
  title: string;
  body: string;
  category: string;
  at: number;
}

/** What the browser may see: never another student's `sub`. */
const view = ({ sub, ...idea }: Row, me: Session, saved: number[]) => ({ ...idea, mine: sub === me.user.sub, saved: saved.includes(idea.id) });

// Per-student preferences live in the key-value store, shared content in the database.
const savedKey = (me: Session) => `saved:${me.user.sub}`;
const savedIds = async (me: Session) => (await kv.get<number[]>(savedKey(me))) ?? [];

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const refuse = (error: string, status = 400) => Response.json({ error }, { status });

export default {
  async fetch(request: Request): Promise<Response> {
    const signIn = await handleSession(request);
    if (signIn) return signIn;

    // The student comes from the checked session, never from the request body.
    const me = await session(request);
    if (!me) return refuse("Sign in first", 401);
    await migrate();
    const { pathname } = new URL(request.url);
    const route = `${request.method} ${pathname}`;
    const body = request.method === "GET" ? null : ((await request.json().catch(() => null)) as Record<string, unknown> | null);

    if (route === "GET /api/home") {
      const [{ rows }, saved, theme] = await Promise.all([
        db.query<Row>("SELECT * FROM ideas ORDER BY id DESC LIMIT 100"),
        savedIds(me),
        kv.get<string>(`theme:${me.user.sub}`),
      ]);
      return Response.json({ ideas: rows.map((row) => view(row, me, saved)), theme: theme ?? "system" });
    }

    if (route === "PUT /api/prefs") {
      const theme = text(body?.theme);
      if (!THEMES.includes(theme)) return refuse("Unknown theme");
      await kv.set(`theme:${me.user.sub}`, theme);
      return Response.json({ theme });
    }

    if (route === "POST /api/ideas") {
      const title = text(body?.title);
      const details = text(body?.body);
      const category = text(body?.category);
      if (title.length < 3 || title.length > 80) return refuse("The title needs 3 to 80 characters");
      if (details.length > 500) return refuse("Details can be 500 characters at most");
      if (!CATEGORIES.includes(category)) return refuse("Choose a topic");
      const { rows } = await db.query<Row>(
        "INSERT INTO ideas (sub, author, title, body, category, at) VALUES (?, ?, ?, ?, ?, ?) RETURNING *",
        [me.user.sub, me.user.nickname, title, details, category, Date.now()],
      );
      return Response.json({ idea: view(rows[0]!, me, []) }, { status: 201 });
    }

    const [, id, saved] = /^\/api\/ideas\/(\d{1,15})(\/saved)?$/.exec(pathname) ?? [];
    if (id && saved && request.method === "PUT") {
      const others = (await savedIds(me)).filter((other) => other !== Number(id));
      await kv.set(savedKey(me), body?.saved === true ? [Number(id), ...others].slice(0, MAX_SAVED) : others);
      return Response.json({ saved: body?.saved === true });
    }
    if (id && !saved && request.method === "DELETE") {
      // `sub` in the condition: only the author can delete.
      const { changes } = await db.query("DELETE FROM ideas WHERE id = ? AND sub = ?", [Number(id), me.user.sub]);
      return changes ? Response.json({ deleted: true }) : refuse("Not found", 404);
    }
    return refuse("Not found", 404);
  },
};
