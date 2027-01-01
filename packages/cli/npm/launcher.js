#!/usr/bin/env node
"use strict";
// Starts the compiled 21id of this platform, which npm installed as an optional dependency.
const { spawnSync } = require("node:child_process");

const SUPPORTED = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"];

/** Path of the binary, or an Error that says what to do. */
function binary(platform = process.platform, arch = process.arch, find = require.resolve) {
  const target = `${platform}-${arch}`;
  if (!SUPPORTED.includes(target)) {
    const hint = platform === "win32" ? " On Windows, use WSL." : "";
    return new Error(`21id has no build for ${target}. It runs on ${SUPPORTED.join(", ")}.${hint}`);
  }
  try {
    return find(`@21id/cli-${target}/bin/21id`);
  } catch {
    return new Error(`The package @21id/cli-${target} is missing. Install again without --no-optional or --omit=optional.`);
  }
}

module.exports = { SUPPORTED, binary };

if (require.main === module) {
  const found = binary();
  if (found instanceof Error) {
    console.error(found.message);
    process.exit(1);
  }
  const child = spawnSync(found, process.argv.slice(2), { stdio: "inherit" });
  if (child.error) {
    console.error(`21id could not start: ${child.error.message}`);
    process.exit(1);
  }
  if (child.signal) process.kill(process.pid, child.signal);
  else process.exit(child.status ?? 1);
}
