/** Child process of `21id dev`: serves the built server like the hosted container does. */
const [serverPath, appId] = process.argv.slice(2) as [string, string];
const app = (await import(serverPath)).default;
if (typeof app?.fetch !== "function") throw new Error("The server must `export default { fetch(request, ctx) }`");
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 70,
  maxRequestBodySize: 1024 * 1024,
  fetch: (request) => app.fetch(request, { appId }),
});
process.send!({ port: server.port });
process.on("disconnect", () => process.exit(0));

export {};
