#!/bin/sh
# Thin wrapper around daemon/enil-ctl.ts for agents and operators.
# Symlink into ~/.local/bin/enil-ctl (or ~/.local/bin/enil) for short commands.
set -eu
self="$0"
while [ -L "$self" ]; do
  dir=$(CDPATH= cd -- "$(dirname -- "$self")" && pwd)
  target=$(readlink "$self")
  case "$target" in
    /*) self="$target" ;;
    *) self="$dir/$target" ;;
  esac
done
dir=$(CDPATH= cd -- "$(dirname -- "$self")" && pwd)
if deno=$(command -v deno 2>/dev/null) && [ -n "$deno" ]; then
  :
elif [ -x /opt/homebrew/bin/deno ]; then
  deno=/opt/homebrew/bin/deno
elif [ -x "$HOME/.deno/bin/deno" ]; then
  deno="$HOME/.deno/bin/deno"
else
  echo "enil-ctl: deno not found on PATH" >&2
  exit 127
fi
exec "$deno" run --quiet --no-prompt --allow-read --allow-write --allow-net --allow-env "$dir/enil-ctl.ts" "$@"
