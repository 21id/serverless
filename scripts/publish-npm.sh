#!/bin/sh
# Publishes the CLI to npm: the platform packages first, then `@21id/cli`.
#
#   scripts/publish-npm.sh                            dry run: build, pack, show what would be sent
#   scripts/publish-npm.sh --publish                  send it; npm asks for your 2FA code
#   scripts/publish-npm.sh --target darwin-arm64      dry run of one platform only
#
# It reads no password or token. Sign in first with `npm login`.
set -eu

fail() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

publish=0
target=
while [ $# -gt 0 ]; do
  case "$1" in
  --publish) publish=1 ;;
  --target)
    [ $# -ge 2 ] || fail "--target needs a platform"
    target=$2
    shift
    ;;
  *) fail "unknown option $1" ;;
  esac
  shift
done
[ "$publish" = 0 ] || [ -z "$target" ] || fail "--publish sends every platform; leave out --target"

cd "$(dirname "$0")/../packages/cli"
for tool in bun npm node git tar; do
  command -v "$tool" >/dev/null 2>&1 || fail "$tool is needed"
done

# A problem stops a real publish and is only a warning in a dry run.
problem() {
  [ "$publish" = 0 ] || fail "$*"
  printf 'Warning: %s\n' "$*" >&2
}

version=$(node -p 'require("./package.json").version')
who=$(npm whoami 2>/dev/null) || problem "not signed in to npm; run: npm login"
[ -z "${who:-}" ] || npm org ls 21id "$who" 2>/dev/null | grep -q . || problem "$who is not in the npm organisation 21id"
if npm view "@21id/cli@$version" version 2>/dev/null | grep -q .; then
  problem "@21id/cli $version is already published; raise the version in packages/cli/package.json"
fi
if ! changes=$(git status --porcelain 2>/dev/null); then
  problem "this is not a git checkout"
elif [ -n "$changes" ]; then
  problem "the working tree has uncommitted changes"
fi

dist=$(mktemp -d)
trap 'rm -rf "$dist"' EXIT
trap 'exit 130' INT TERM HUP

bun scripts/build.ts --out "$dist" ${target:+--target "$target"}
packages=$(bun scripts/npm.ts --dist "$dist" ${target:+--target "$target"})

for dir in $packages; do
  printf '\n== %s\n' "$(basename "$dir")"
  npm pack "$dir" --pack-destination "$dist"
done

if [ "$publish" = 0 ]; then
  printf '\nDry run: nothing was sent. Version %s. Send it with --publish.\n' "$version"
  exit 0
fi
# `npm view` skips what an interrupted run already sent.
for dir in $packages; do
  name=$(node -p 'require(process.argv[1]).name' "$dir/package.json")
  if npm view "$name@$version" version 2>/dev/null | grep -q .; then
    printf '%s@%s is already there\n' "$name" "$version"
  else
    npm publish "$dir" --access public
  fi
done
