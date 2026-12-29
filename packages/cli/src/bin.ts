#!/usr/bin/env -S bun --no-env-file --no-install --config=/dev/null
// The flags stop Bun from loading a project's .env and bunfig.toml into the CLI, which holds your token,
// and from downloading a missing package: @21id code comes from this install only.
import { COMPILED } from "./assets.ts";

const [first, second] = process.argv.slice(2);
// A standalone binary has no script files to start, so `21id dev` starts the binary itself for its child processes.
if (COMPILED && first === "__dev-runner") {
  process.argv.splice(2, 1);
  await import("./dev-runner.ts");
} else if (COMPILED && second === "__sql-process") {
  process.argv.splice(2, 2); // the store passes: --smol __sql-process <folder>
  await import("../../host/src/sql-process.ts");
} else {
  const { run } = await import("./run.ts");
  process.exitCode = await run(process.argv.slice(2));
}
