import { db, handleSession, kv, log, RpcError, school21, session, type Session } from "@21id/app/server";

interface Profile {
  level: number;
  expValue: number;
  expToNextLevel: number;
  className?: string;
}

let ready: Promise<unknown> | undefined;
const migrate = () =>
  (ready ??= db
    .migrate([
      {
        id: "001_notes",
        sql: "CREATE TABLE notes (id INTEGER PRIMARY KEY, sub TEXT NOT NULL, nickname TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL)",
      },
    ])
    .catch((error) => {
      ready = undefined;
      throw error;
    }));

/** Your own School 21 profile, cached for ten minutes to stay within the limits. */
async function profile(me: Session): Promise<Profile | null> {
  const key = `profile:${me.user.sub}`;
  const cached = await kv.get<Profile>(key);
  if (cached) return cached;
  try {
    const { level, expValue, expToNextLevel, className } = await school21<Profile>("profile", me);
    const fresh = { level, expValue, expToNextLevel, className };
    await kv.set(key, fresh, { ttl: 600 });
    return fresh;
  } catch (error) {
    // The page still works when School 21 is busy or access was not allowed.
    if (!(error instanceof RpcError)) throw error;
    log.warn(`profile unavailable: ${error.code}`);
    return null;
  }
}

const notes = async () =>
  (await db.query("SELECT id, nickname, text, at FROM notes ORDER BY id DESC LIMIT 30")).rows;

export default {
  async fetch(request: Request): Promise<Response> {
    const signIn = await handleSession(request);
    if (signIn) return signIn;

    const me = await session(request);
    if (!me) return Response.json({ error: "Sign in first" }, { status: 401 });
    await migrate();
    const { pathname } = new URL(request.url);

    if (pathname === "/api/home" && request.method === "GET")
      return Response.json({ profile: await profile(me), notes: await notes() });

    if (pathname === "/api/notes" && request.method === "POST") {
      const body = (await request.json().catch(() => null)) as { text?: unknown } | null;
      const text = typeof body?.text === "string" ? body.text.trim() : "";
      if (!text || text.length > 200) return Response.json({ error: "Write 1 to 200 characters" }, { status: 400 });
      await db.query("INSERT INTO notes (sub, nickname, text, at) VALUES (?, ?, ?, ?)", [me.user.sub, me.user.nickname, text, Date.now()]);
      return Response.json({ notes: await notes() }, { status: 201 });
    }

    return Response.json({ error: "Not found" }, { status: 404 });
  },
};
