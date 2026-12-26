// Run every web suite, or the suites named on the command line.
import { runSuite } from "./harness.js";
import { main } from "./main.js";
import { edge } from "./edge.js";
import { media } from "./media.js";
import { mentions } from "./mentions.js";
import { account } from "./account.js";
import { read } from "./read.js";
import { reconcile } from "./reconcile.js";
import { parity } from "./parity.js";
import { review } from "./review.js";
import { a11y } from "./a11y.js";
import { parityFixes } from "./parity-fixes.js";
import { stateWire } from "./state-wire.js";
import { stateWireResync } from "./state-wire-resync.js";
import { previewCache } from "./preview-cache.js";
import { drafts } from "./drafts.js";
import { phase2Cache } from "./phase2-cache.js";
import { messageWindow } from "./message-window.js";
import { settings } from "./settings.js";
import { navigation } from "./navigation.js";
import { pinMute } from "./pin-mute.js";
import { eventsCatchup } from "./events-catchup.js";
import { daemonStatus } from "./daemon-status.js";
import { messageActions } from "./message-actions.js";
import { search } from "./search.js";
import { chrome } from "./chrome.js";
import { chatEvents } from "./chat-events.js";
import { sendScroll } from "./send-scroll.js";
import { lightboxFit } from "./lightbox-fit.js";
import { lightboxDismiss } from "./lightbox-dismiss.js";
import { albums } from "./albums.js";
import { chatMedia } from "./chat-media.js";
import { deletes } from "./deletes.js";
import { categories } from "./categories.js";
import { official } from "./official.js";
import { coverageGaps } from "./coverage-gaps.js";
import { notifications } from "./notifications.js";
import { logoutKept } from "./logout-kept.js";
import { debugLogs } from "./debug-logs.js";
import { updateReload } from "./update-reload.js";
import { sendFeel } from "./send-feel.js";
import { openFeel } from "./open-feel.js";
import { likeLine } from "./like-line.js";
import { likeLineView } from "./like-line-view.js";
import { likeLineList } from "./like-line-list.js";
import { likeLinePhone } from "./like-line-phone.js";
import { likeLineStickers } from "./like-line-stickers.js";
import { reactionEmoji } from "./reaction-emoji.js";
import { likeLineSound } from "./like-line-sound.js";

const suites = {
  "update-reload": updateReload,
  "send-feel": sendFeel,
  "open-feel": openFeel,
  "like-line": likeLine,
  "like-line-view": likeLineView,
  "like-line-list": likeLineList,
  "like-line-phone": likeLinePhone,
  "like-line-stickers": likeLineStickers,
  "reaction-emoji": reactionEmoji,
  "like-line-sound": likeLineSound,
  deletes,
  albums,
  "chat-media": chatMedia,
  "lightbox-fit": lightboxFit,
  "lightbox-dismiss": lightboxDismiss,
  main,
  edge,
  media,
  mentions,
  account,
  read,
  reconcile,
  parity,
  review,
  a11y,
  "parity-fixes": parityFixes,
  "state-wire": stateWire,
  "state-wire-resync": stateWireResync,
  "preview-cache": previewCache,
  drafts,
  "phase2-cache": phase2Cache,
  "message-window": messageWindow,
  settings,
  navigation,
  "pin-mute": pinMute,
  "events-catchup": eventsCatchup,
  "daemon-status": daemonStatus,
  "message-actions": messageActions,
  search,
  chrome,
  "chat-events": chatEvents,
  "send-scroll": sendScroll,
  categories,
  official,
  "coverage-gaps": coverageGaps,
  notifications,
  "logout-kept": logoutKept,
  "debug-logs": debugLogs,
};
const UNBUNDLED_SUITES = new Set([
  "state-wire",
  "state-wire-resync",
  "preview-cache",
  "message-window",
]);
// The stub's data for a suite that needs more than the default chats.
const FIXTURES = { "chat-media": "media" };
const selected = Deno.args.length ? Deno.args : Object.keys(suites);
for (const name of selected) {
  if (!Object.hasOwn(suites, name)) throw new Error(`Unknown suite: ${name}`);
}
let failed = 0;
for (const name of selected) {
  try {
    await runSuite(name, suites[name], {
      unbundled: UNBUNDLED_SUITES.has(name),
      fixture: FIXTURES[name],
    });
  } catch {
    failed++;
  }
}
if (failed) Deno.exit(1);
