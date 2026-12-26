#!/usr/bin/env -S bun --no-env-file --config=/dev/null
// The flags stop Bun from loading a project's .env and bunfig.toml into the CLI, which holds your token.
import { run } from "./run.ts";

process.exitCode = await run(process.argv.slice(2));
