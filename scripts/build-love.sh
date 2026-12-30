#!/bin/sh
set -eu
root=$(CDPATH= cd "$(dirname "$0")/.." && pwd -P)
compiler=${LOVE_BIN:-$(command -v lovec || command -v love || true)}
if [ ! -x "$compiler" ]; then echo 'Set LOVE_BIN to the absolute Love compiler or driver path.' >&2; exit 2; fi
scratch=$(mktemp -d "${TMPDIR:-/tmp}/bridge-build.XXXXXXXX")
trap 'rm -rf "$scratch"' EXIT
trap 'exit 130' INT TERM
cp -R "$root/love" "$scratch/source"
cd "$scratch/source"
export BLOOD_DB="$scratch/db" XDG_CACHE_HOME="$scratch/cache" BLOOD_JOBS=1
"$compiler" load --stage-only .
"$compiler" test bridge
"$compiler" lint bridge
"$compiler" build bridge --target wasm32-unknown --release --emit cdylib
case "${1:-check}" in
  --write) cp bridge.wasm "$root/docs/bridge.wasm" ;;
  check) cmp bridge.wasm "$root/docs/bridge.wasm" ;;
  *) exit 2 ;;
esac
