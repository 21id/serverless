// Runs inside every app container: fetch the bundle, serve its fetch(), forward console output.
const base = process.env.TWENTYONE_RPC_URL.replace(/\/rpc$/, "");
const headers = { authorization: `Bearer ${process.env.TWENTYONE_RPC_TOKEN}`, "content-type": "application/json" };
const context = Object.freeze({ appId: process.env.TWENTYONE_APP_ID });

let pending = [];
let dropped = 0;
let sending;
async function flush() {
  sending = undefined;
  const entries = pending.splice(0, 100);
  if (dropped) entries.push({ level: "warn", message: `${dropped} log lines dropped` });
  dropped = 0;
  await fetch(`${base}/log`, { method: "POST", headers, body: JSON.stringify({ entries }), proxy: "" }).catch(() => {});
  if (pending.length) sending = setTimeout(flush, 200);
}
for (const level of ["debug", "log", "info", "warn", "error"]) {
  console[level] = (...args) => {
    if (pending.length >= 500) return void dropped++;
    const message = args.map((a) => (typeof a === "string" ? a : Bun.inspect(a))).join(" ").slice(0, 8192);
    pending.push({ level: level === "log" ? "info" : level, message });
    sending ??= setTimeout(flush, 100);
  };
}

let app;
let failed = false;
Bun.serve({
  port: Number(process.env.TWENTYONE_PORT) || 3000,
  hostname: "0.0.0.0",
  // The host ends calls itself, after at most 60 s; Bun would drop a quiet one after 10 s.
  idleTimeout: 70,
  maxRequestBodySize: 1024 * 1024 + 1,
  async fetch(request) {
    if (new URL(request.url).pathname === "/_21id/ready") return new Response(null, { status: failed ? 500 : app ? 200 : 503 });
    try {
      return await app.fetch(request, context);
    } catch (error) {
      console.error(error?.stack ?? String(error));
      return new Response("Application error", { status: 500 });
    }
  },
});
process.on("unhandledRejection", (error) => console.error(error?.stack ?? String(error)));

try {
  const response = await fetch(`${base}/bundle`, { headers, proxy: "" });
  if (!response.ok) throw new Error(`bundle: ${response.status}`);
  const file = `${process.env.TMPDIR || "/tmp"}/server.mjs`;
  await Bun.write(file, await response.arrayBuffer());
  app = (await import(file)).default;
  if (typeof app?.fetch !== "function") throw new Error("server.js must export default { fetch }");
} catch (error) {
  failed = true;
  console.error(error?.stack ?? String(error));
}
