// A database process that takes long to start, as on a loaded server.
await Bun.sleep(600);
await import("../src/sql-process.ts");

export {};
