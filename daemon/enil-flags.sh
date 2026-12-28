# The daemon's Deno permission set, one place for both launchers: enil-run.sh
# sources this before `deno run`, and `deno task build` sources it before
# `deno compile`, so the compiled binary and the source run can never drift.
# permissions_test.ts boots daemon.ts with exactly this set.
#
# Sourced, not executed: it sets ENIL_STATE_DIR, ENIL_DENO_FLAGS, IFS and -f.
#
#   --allow-net      Broad on purpose. LINE's hosts alone would do for talk and
#                    push, but FLEX messages and link previews fetch images
#                    from whatever https URL the message carries
#                    (imagecache.ts), and that set is not knowable in advance.
#   --allow-read     Broad on purpose. "Send this file" takes any path the
#                    user picks in the panel, and the thumbnailer reads it
#                    wherever it is.
#   --allow-write    The state dir only: state.json, the socket, the lock,
#                    the session token store, decrypted media and avatars.
#                    Every temp file the daemon makes lives under it too
#                    (imagecache.ts downloads into its own dir), so there is
#                    no /tmp entry. The dir is computed here the same way
#                    modules/env.ts computes it. A compiled binary bakes the
#                    dir of the environment `deno task build` ran in; move
#                    XDG_STATE_HOME afterwards and the binary cannot write
#                    the new dir, so rebuild (enil-run.sh falls back to
#                    `deno run` only when the rev stamp is stale).
#   --allow-run      Only the binaries the daemon spawns: dbus-monitor
#                    (watchdog.ts, suspend/resume), wl-paste (clipboard.ts),
#                    ffmpegthumbnailer, ffmpeg and vips (video.ts and
#                    web/files.ts; vips decodes tiled HEIC), omarchy-shell
#                    and notify-send (notify.ts), the Tailscale CLI
#                    (web/tailscale.ts, owner authentication), deno, enil, and
#                    (when set by enil-build.sh / enil-run.sh) ENIL_RUN_SELF,
#                    the resolved executable path used for spawning child
#                    profile daemons when enil or deno is not resolved from PATH.
#   --allow-env      The variables modules/env.ts and web/server.ts read,
#                    plus the two the npm dependencies read through Node's
#                    process.env shim, which throws NotCapable for an
#                    unlisted name rather than answering undefined:
#                    Q_DEBUG (q, loaded by thrift at import, so the daemon
#                    does not boot without it) and NODE_DEBUG (pngjs,
#                    reached when qrcode writes the login PNG). Deno's own
#                    DENO_* settings need no permission.
#                    undici reads more, but linejs only loads undici under
#                    Node (base/core/node_fetch.ts), never under Deno.
#   no --allow-sys   Booting, the QR PNG and the thrift codec raised no
#                    NotCapable for a sys API under this set; if a dependency
#                    ever needs one, permissions_test.ts fails with its name.
ENIL_STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/enil"
if [ -n "${ENIL_PROFILE:-}" ] && [ "$ENIL_PROFILE" != "default" ]; then
  case "$ENIL_PROFILE" in
    *[!a-z0-9_-]*|-*|_*|?????????????????????????????????*)
      echo "enil: invalid ENIL_PROFILE" >&2
      return 1
      ;;
  esac
  ENIL_STATE_DIR="$ENIL_STATE_DIR/profiles/$ENIL_PROFILE"
fi
# Both callers expand the flags as a shell word list. Split only on newlines
# and disable globbing so spaces and metacharacters in the state path stay in
# the one --allow-write argument. Refuse the shell separator and Deno's comma
# separator in a path: either would split the permission into extra entries.
case "$ENIL_STATE_DIR" in
  *'
'*)
    echo "enil: state directory cannot contain a newline" >&2
    return 1
    ;;
  *,*)
    echo "enil: state directory cannot contain a comma" >&2
    return 1
    ;;
esac
ENIL_ALLOW_RUN="dbus-monitor,wl-paste,ffmpegthumbnailer,ffmpeg,vips,omarchy-shell,notify-send,tailscale,/Applications/Tailscale.app/Contents/MacOS/Tailscale,deno,enil"
if [ -n "${ENIL_RUN_SELF:-}" ]; then
  case "$ENIL_RUN_SELF" in
    *'
'*)
      echo "enil: executable path cannot contain a newline" >&2
      return 1
      ;;
    *,*)
      echo "enil: executable path cannot contain a comma" >&2
      return 1
      ;;
  esac
  ENIL_ALLOW_RUN="$ENIL_ALLOW_RUN,$ENIL_RUN_SELF"
fi
IFS='
'
set -f
ENIL_DENO_FLAGS="--allow-net
--allow-read
--allow-write=$ENIL_STATE_DIR
--allow-run=$ENIL_ALLOW_RUN
--allow-env=HOME,PATH,XDG_STATE_HOME,ENIL_PROFILE,ENIL_DEVICE,ENIL_LEGY,ENIL_INCREMENTAL,ENIL_CHAT_LIMIT,ENIL_PUSH_STALE_MS,ENIL_REQUEST_TIMEOUT_MS,ENIL_LINE_IPV4,ENIL_MEDIA_MAX_AGE_DAYS,ENIL_MEDIA_MAX_MB,ENIL_MEDIA_AUTO_DOWNLOAD,ENIL_MEDIA_AUTO_DOWNLOAD_VIDEO_MAX_MB,ENIL_READ_RECEIPT_MODE,ENIL_LOG_LEVEL,ENIL_WEB_ADDR,ENIL_WEB_KEY,ENIL_WEB_TAILSCALE_LOGIN,ENIL_WEB_HTTPS,ENIL_WEB_PUBLIC_ORIGIN,ENIL_WEB_ACCESS_TEAM,ENIL_WEB_ACCESS_AUD,ENIL_WEB_MCP_CLIENT_ID,ENIL_REMOTE_URL,ENIL_REMOTE_KEY,Q_DEBUG,NODE_DEBUG"
