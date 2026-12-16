#!/bin/sh
set -eu
dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
cd -- "$dir"

# A failed or interrupted compile must revoke even a previously valid stamp.
rm -f -- enil.rev
if [ -f "$dir/web/public/js/app.js" ]; then
  sh "$dir/enil-bundle.sh"
fi
work=$(mktemp -d "$dir/.enil-build.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
trap 'exit 1' HUP INT TERM
before=$(sh "$dir/enil-fingerprint.sh")
real_dir=$(CDPATH= cd -P -- "$dir" && pwd -P)
ENIL_RUN_SELF="${ENIL_RUN_SELF:-$real_dir/enil}" "$@" "$work/enil"
[ -x "$work/enil" ] || exit 1
after=$(sh "$dir/enil-fingerprint.sh" "$work/enil")
if [ "${after%:*}" != "$before" ]; then
  echo 'enil: sources changed during compilation; rebuild before using the binary' >&2
  exit 1
fi
printf '%s\n' "$after" > "$work/enil.rev"
mv -f -- "$work/enil" enil
mv -f -- "$work/enil.rev" enil.rev
