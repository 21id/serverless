#!/bin/sh
# Installs the 21id command-line tool for macOS and Linux.
#
#   curl -fsSL https://github.com/21id/serverless/releases/latest/download/install.sh | sh
#   curl -fsSL .../install.sh | sh -s -- --uninstall
#
# Environment:
#   TWENTYONE_INSTALL_DIR   where to put `21id` (default: ~/.local/bin)
#   TWENTYONE_VERSION       a version such as 0.1.0 (default: the latest)
#   TWENTYONE_DOWNLOAD_URL  a mirror of the releases page
#
# It never uses sudo and never edits shell profiles. It installs only after the
# download matches the published SHA-256.
set -eu

say() { printf '%s\n' "$*"; }
fail() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

usage() {
  say "Usage: install.sh [--uninstall] [--help]"
  say "Settings: TWENTYONE_INSTALL_DIR, TWENTYONE_VERSION, TWENTYONE_DOWNLOAD_URL"
}

detect_platform() {
  os=$(uname -s)
  arch=$(uname -m)
  case "$os" in
  Darwin) os=darwin ;;
  Linux) os=linux ;;
  *) fail "$os is not supported. 21id has builds for macOS and Linux; on Windows use WSL." ;;
  esac
  case "$arch" in
  arm64 | aarch64) arch=arm64 ;;
  x86_64 | amd64) arch=x64 ;;
  *) fail "the $arch processor is not supported. 21id has builds for arm64 and x64." ;;
  esac
  # A terminal running under Rosetta reports x64 on an Apple silicon Mac.
  if [ "$os" = darwin ] && [ "$arch" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" = 1 ]; then
    arch=arm64
  fi
  if [ "$os" = linux ] && ldd --version 2>&1 | grep -qi musl; then
    fail "musl Linux (such as Alpine) is not supported; the builds need glibc."
  fi
}

# Downloads $1 into the file $2. Plain http is accepted from this computer only.
download() {
  case "$1" in
  http://127.0.0.1[:/]* | http://localhost[:/]*) proto='=http' ;;
  https://*) proto='=https' ;;
  *) fail "refusing to download over an insecure address: $1" ;;
  esac
  curl --proto "$proto" -fsSL "$1" -o "$2" || fail "could not download $1"
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d ' ' -f 1
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | cut -d ' ' -f 1
  else
    fail "sha256sum or shasum is needed to verify the download"
  fi
}

uninstall() {
  if [ ! -e "$target" ] && [ ! -L "$target" ]; then
    say "There is no 21id in $dir. Nothing to remove."
    say "Installed with Homebrew? Run: brew uninstall id21"
    return
  fi
  rm -f "$target" || fail "cannot remove $target"
  say "Removed $target"
  say "Your sign-in token stays in ~/.config/21id. To remove it too: rm -rf ~/.config/21id"
  say "(Run '21id logout' before uninstalling to revoke the token.)"
}

install() {
  detect_platform
  command -v curl >/dev/null 2>&1 || fail "curl is needed"
  command -v tar >/dev/null 2>&1 || fail "tar is needed"

  base=${TWENTYONE_DOWNLOAD_URL:-https://github.com/21id/serverless/releases}
  version=${TWENTYONE_VERSION:-}
  if [ -n "$version" ]; then
    release="$base/download/cli-v${version#v}"
  else
    release="$base/latest/download"
  fi
  archive="21id-$os-$arch.tar.gz"

  mkdir -p "$dir" 2>/dev/null || fail "cannot create $dir. Choose a folder you own with TWENTYONE_INSTALL_DIR."
  [ -w "$dir" ] || fail "$dir is not writable. Choose a folder you own with TWENTYONE_INSTALL_DIR."
  [ ! -d "$target" ] || fail "$target is a folder"

  work=$(mktemp -d)
  trap 'rm -rf "$work" "$dir/.21id.new"' EXIT
  trap 'exit 130' INT TERM HUP

  say "Downloading 21id for $os $arch…"
  download "$release/checksums.txt" "$work/checksums.txt"
  download "$release/$archive" "$work/$archive"

  expected=$(awk -v name="$archive" '$2 == name { print $1 }' "$work/checksums.txt")
  [ -n "$expected" ] || fail "this release has no checksum for $archive"
  actual=$(sha256_of "$work/$archive")
  [ "$actual" = "$expected" ] || fail "checksum mismatch for $archive (expected $expected, got $actual). Nothing was installed."

  tar -xzf "$work/$archive" -C "$work" 21id || fail "the archive has no 21id program"
  # Replace in one step, and only with a program that runs here.
  cp "$work/21id" "$dir/.21id.new"
  chmod 755 "$dir/.21id.new"
  new=$("$dir/.21id.new" --version) || fail "the downloaded program does not run on this computer. Nothing was changed."
  old=
  if [ -x "$target" ]; then
    old=$("$target" --version 2>/dev/null || true)
  fi
  mv -f "$dir/.21id.new" "$target"

  if [ -z "$old" ]; then
    say "Installed 21id $new in $target"
  elif [ "$old" = "$new" ]; then
    say "Reinstalled 21id $new in $target"
  else
    say "Upgraded 21id from $old to $new in $target"
  fi

  case ":${PATH:-}:" in
  *":$dir:"*)
    found=$(command -v 21id || true)
    if [ -n "$found" ] && [ "$found" != "$target" ]; then
      say "Note: another 21id comes first on your PATH: $found"
    fi
    say "Run: 21id"
    ;;
  *)
    say "$dir is not on your PATH. Add this line to your shell profile:"
    say "  export PATH=\"$dir:\$PATH\""
    ;;
  esac
}

# Everything runs from here, so a half-downloaded script does nothing.
main() {
  action=install
  for arg in "$@"; do
    case "$arg" in
    --uninstall) action=uninstall ;;
    --help | -h)
      usage
      return
      ;;
    *) fail "unknown option $arg" ;;
    esac
  done
  if [ -n "${TWENTYONE_INSTALL_DIR:-}" ]; then
    dir=$TWENTYONE_INSTALL_DIR
  else
    dir="${HOME:?HOME is not set; set TWENTYONE_INSTALL_DIR}/.local/bin"
  fi
  target="$dir/21id"
  $action
}

main "$@"
