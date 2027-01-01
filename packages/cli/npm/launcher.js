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

/** Runs the binary with our arguments; answers its exit code, or the signal that ended it. */
function start(found, args, report = console.error, spawn = spawnSync) {
  if (found instanceof Error) {
    report(found.message);
    return 1;
  }
  const child = spawn(found, args, { stdio: "inherit" });
  if (child.error) {
    report(`21id could not start: ${child.error.message}`);
    return 1;
  }
  return child.signal ?? child.status ?? 1;
}

/** Ends this process the way the binary ended. */
function finish(end, host = process) {
  if (typeof end === "string") host.kill(host.pid, end);
  else host.exit(end);
}

module.exports = { SUPPORTED, binary, start, finish };

if (require.main === module) finish(start(binary(), process.argv.slice(2)));
