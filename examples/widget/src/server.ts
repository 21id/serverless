import { handleSession, session } from "@21id/app/server";

/** A made-up count that changes with the clock; a real app would ask its database. */
function pulse(campus: string) {
  const hour = new Date().getUTCHours();
  const hours = Array.from({ length: 8 }, (_, i) => ((hour + i) * 7) % 15);
  return { campus, today: hours.reduce((sum, value) => sum + value, 0), hours };
}

export default {
  async fetch(request: Request): Promise<Response> {
    const signIn = await handleSession(request);
    if (signIn) return signIn;
    // 21ID calls this for the student; the session has only the widget's permissions.
    if (new URL(request.url).pathname === "/api/widgets/pulse") {
      const me = await session(request);
      if (!me) return Response.json({ error: "Sign in first" }, { status: 401 });
      return Response.json(pulse(me.user.campus ?? "Campus"));
    }
    return Response.json({ error: "Not found" }, { status: 404 });
  },
};
