import { files, handleSession, RpcError, session } from "@21id/app/server";

const MAX = 100 * 1024 * 1024;
const bad = (error: string, status = 400) => Response.json({ error }, { status });

/** Everyone signed in may listen; only the uploader may remove. The app decides, not 21ID. */
const own = (path: string, sub: string) => path.startsWith(`tracks/${sub}/`);

export default {
  async fetch(request: Request): Promise<Response> {
    const signIn = await handleSession(request);
    if (signIn) return signIn;
    const me = await session(request);
    if (!me) return bad("Sign in first", 401);
    const { pathname, searchParams } = new URL(request.url);
    const body = request.method === "POST" ? ((await request.json().catch(() => ({}))) as Record<string, unknown>) : {};
    try {
      if (pathname === "/api/tracks" && request.method === "GET") {
        const page = await files.list("tracks/", searchParams.get("cursor") ?? undefined);
        return Response.json({ tracks: page.items.map((f) => ({ path: f.path, size: f.size, mine: own(f.path, me.user.sub) })), next: page.next });
      }
      if (pathname === "/api/upload" && request.method === "POST") {
        const { name, type, size } = body;
        if (typeof name !== "string" || typeof type !== "string" || !type.startsWith("audio/") || typeof size !== "number" || size > MAX)
          return bad("Choose an audio file up to 100 MB");
        const safe = name.replace(/[^\p{L}\p{N} ._-]/gu, "_").replace(/^\.+/, "").slice(-100) || "track";
        return Response.json(await files.upload(`tracks/${me.user.sub}/${safe}`, { type, size, userId: me.user.sub }));
      }
      if (pathname === "/api/complete" && request.method === "POST") return Response.json(await files.complete(String(body.upload_id)));
      const path = String(body.path);
      if (!path.startsWith("tracks/")) return bad("Not a track", 404);
      // A link works for an hour, long enough to play a track to the end.
      if (pathname === "/api/link") return Response.json(await files.link(path, { expires: 3600, download: body.download === true }));
      if (pathname === "/api/remove") {
        if (!own(path, me.user.sub)) return bad("Only your own tracks", 403);
        return Response.json(await files.remove(path));
      }
      return bad("Not found", 404);
    } catch (error) {
      if (!(error instanceof RpcError)) throw error;
      return Response.json({ error: error.message, code: error.code }, { status: error.status });
    }
  },
};
