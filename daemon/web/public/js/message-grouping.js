// Only adjacent desired message items can share a visual conversation run.
export function continuesMessageRun(previous, current) {
  if (previous?.type !== "message" || current.type !== "message") return false;
  const before = previous.message, message = current.message;
  // An ordinary send already sits where its echo will, so spacing stays put.
  const needsAttention = (row) =>
    row.pending && !["sending", "sent"].includes(row.status);
  const breaksRun = (row) =>
    needsAttention(row) || row.unsent || row.decryptFailed || row.replyTo ||
    ["CHATEVENT", "POSTNOTIFICATION"].includes(row.contentType);
  if (
    !before.from || before.from !== message.from ||
    breaksRun(before) || breaksRun(message) ||
    !previous.day || previous.day !== current.day ||
    before.time == null || message.time == null
  ) return false;
  const elapsed = current.time - previous.time;
  return Number.isFinite(elapsed) && elapsed >= 0 && elapsed <= 5 * 60 * 1000;
}

/** A picture without words of its own. An upload carries its file name. */
export function isBarePicture(message) {
  return message.contentType === "IMAGE" &&
    (!message.text || message.text === message.fileName);
}
// LINE shows pictures sent in one go as one block. Not every sender marks them,
// so pictures that follow each other this closely count as one sending too.
const TOGETHER_MS = 15_000;
function canShareBlock({ type, message }) {
  return type === "message" && isBarePicture(message) && !message.unsent &&
    !message.decryptFailed && !message.replyTo &&
    (message.pending
      ? ["uploading", "sending", "sent"].includes(message.status)
      : message.previewable && (message.mediaState || "ok") === "ok");
}
function sentTogether(previous, current) {
  if (!canShareBlock(previous) || !canShareBlock(current)) return false;
  const before = previous.message, message = current.message;
  if (before.from !== message.from || previous.day !== current.day) {
    return false;
  }
  const group = before.photoGroup?.id, next = message.photoGroup?.id;
  if (group || next) return group === next;
  const elapsed = current.time - previous.time;
  return elapsed >= 0 && elapsed <= TOGETHER_MS;
}
/**
 * Gives every picture sent with others its place in their block, as class
 * names in `item.tile`; other items get "". `named` says whether a block that
 * opens a run shows its sender. Checks the blocks at and after `start` and
 * returns the first index whose place may have changed.
 */
export function placePictures(items, start = 0, named = () => false) {
  let first = Math.max(0, start);
  while (first > 0 && sentTogether(items[first - 1], items[first])) first--;
  for (let i = first; i < items.length;) {
    let end = i + 1;
    while (end < items.length && sentTogether(items[end - 1], items[end])) {
      end++;
    }
    const count = end - i;
    if (count === 1) items[i].tile = "";
    else {
      // The sender's own count keeps the columns while the rest arrive.
      const total = Math.max(count, items[i].message.photoGroup?.total || 0);
      const columns = total === 2 || total === 4 ? 2 : 3;
      const low = Math.floor((count - 1) / columns) * columns;
      const name = !items[i].continuation && named(items[i].message);
      for (let k = 0; k < count; k++) {
        items[i + k].tile = [
          `tile tile-of-${columns}`,
          k % columns === 0 && "tile-start",
          k < columns && name && "tile-named",
          k >= low && "tile-low",
          k === 0 && "tile-first",
          k === count - 1 && "tile-last",
        ].filter(Boolean).join(" ");
      }
    }
    i = end;
  }
  return first;
}
