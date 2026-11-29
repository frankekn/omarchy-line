#!/bin/sh
# Build daemon/web/public/js/app-bundle.js and its linked sourcemap.
# Called by `deno task web:bundle`, `enil-build.sh`, and (when missing/stale)
# `enil-run.sh` before `deno run`.
set -eu
dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
deno=
if_stale=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --if-stale) if_stale=1 ;;
    --deno) shift; deno=${1:?missing argument for --deno} ;;
    *) echo "usage: enil-bundle.sh [--if-stale] [--deno PATH]" >&2; exit 2 ;;
  esac
  shift
done

entry="$dir/web/public/js/app.js"
bundle="$dir/web/public/js/app-bundle.js"
map="$bundle.map"
[ -f "$entry" ] || exit 0

if [ "$if_stale" -eq 1 ] && [ -f "$bundle" ] && [ -f "$map" ]; then
  stale=$(find "$dir/web/public/js" -type f -name '*.js' ! -name 'app-bundle.js' -newer "$bundle" 2>/dev/null || true)
  script_stale=$(find "$dir/enil-bundle.sh" -newer "$bundle" 2>/dev/null || true)
  if [ -z "$stale" ] && [ -z "$script_stale" ]; then
    exit 0
  fi
fi

if [ -z "$deno" ]; then
  if deno=$(command -v deno 2>/dev/null) && [ -n "$deno" ]; then
    :
  elif [ -x "$HOME/.deno/bin/deno" ]; then
    deno="$HOME/.deno/bin/deno"
  else
    echo "enil-bundle: deno not found on PATH or at ~/.deno/bin/deno" >&2
    exit 127
  fi
fi

work=$(mktemp -d "$dir/web/public/js/.enil-bundle.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
trap 'exit 1' HUP INT TERM

"$deno" bundle --no-config --platform browser --minify --sourcemap=linked \
  --output "$work/app-bundle.js" "$entry"
[ -f "$work/app-bundle.js" ] && [ -f "$work/app-bundle.js.map" ] || exit 1
mv -f -- "$work/app-bundle.js.map" "$map"
mv -f -- "$work/app-bundle.js" "$bundle"
