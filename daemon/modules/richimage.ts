/**
 * A RICH message: one picture whose areas open pages, the kind official
 * accounts send.
 *
 * `contentMetadata` carries `DOWNLOAD_URL`, to which a client appends the
 * width it wants, `ALT_TEXT`, and `MARKUP_JSON`, a string that describes the
 * canvas and its touch areas:
 *
 *   { canvas:  { width, height, initialScene },
 *     actions: { <name>: { type: "web", text, params: { linkUri } } },
 *     scenes:  { <scene>: { listeners: [
 *       { type: "touch", params: [x, y, width, height], action: <name> } ] } } }
 *
 * Areas that do something else, such as sending a text, are left out.
 *
 * Dependency direction: imports flex (shared checks), types only otherwise.
 */
import { clip, httpsUrl, isNode, words } from "./flex.ts";
import type { Json, PluginRichArea, PluginRichImage } from "./types.ts";

/** LINE's widths are 240, 300, 460, 700 and 1040; phones need the largest. */
const PICTURE_WIDTH = 1040;
const DEFAULT_CANVAS = 1040;
const MAX_CANVAS = 10_000;
/** LINE allows 50 areas on one picture. */
const MAX_AREAS = 50;
const MAX_LABEL_CHARS = 100;
const MAX_URL_CHARS = 4_096;

function parseMarkup(raw: unknown): Record<string, unknown> {
  let value = raw;
  // Some senders encode the string twice.
  for (let i = 0; i < 2 && typeof value === "string"; i++) {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  return isNode(value) ? value : {};
}

function side(value: unknown): number {
  const size = Number(value);
  return Number.isFinite(size) && size >= 1 && size <= MAX_CANVAS
    ? size
    : DEFAULT_CANVAS;
}

export function parseRichImage(meta: Json): PluginRichImage | null {
  const base = typeof meta.DOWNLOAD_URL === "string"
    ? meta.DOWNLOAD_URL.replace(/\/+$/, "")
    : "";
  // Appended to the whole address, query included, exactly as LINE does.
  const image = base.length <= MAX_URL_CHARS
    ? httpsUrl(base && `${base}/${PICTURE_WIDTH}`)
    : "";
  if (!image) return null;
  const markup = parseMarkup(meta.MARKUP_JSON);
  const canvas = isNode(markup.canvas) ? markup.canvas : {};
  const width = side(canvas.width), height = side(canvas.height);
  const actions = isNode(markup.actions) ? markup.actions : {};
  const scenes = isNode(markup.scenes) ? markup.scenes : {};
  const first = typeof canvas.initialScene === "string" &&
      Object.hasOwn(scenes, canvas.initialScene)
    ? scenes[canvas.initialScene]
    : Object.values(scenes)[0];
  const listeners = isNode(first) && Array.isArray(first.listeners)
    ? first.listeners
    : [];
  const areas: PluginRichArea[] = [];
  for (const listener of listeners) {
    if (areas.length >= MAX_AREAS) break;
    if (!isNode(listener) || !Array.isArray(listener.params)) continue;
    const name = listener.action;
    const action = typeof name === "string" && Object.hasOwn(actions, name)
      ? actions[name]
      : null;
    if (!isNode(action) || !isNode(action.params)) continue;
    const url = httpsUrl(action.params.linkUri);
    if (!url || url.length > MAX_URL_CHARS) continue;
    const numbers = listener.params.slice(0, 4).map(Number);
    if (numbers.length < 4 || !numbers.every(Number.isFinite)) continue;
    const [left, top] = [
      Math.min(Math.max(numbers[0], 0), width),
      Math.min(Math.max(numbers[1], 0), height),
    ];
    const right = Math.min(numbers[0] + numbers[2], width);
    const bottom = Math.min(numbers[1] + numbers[3], height);
    if (right <= left || bottom <= top) continue;
    areas.push({
      label: clip(words(action.text).replace(/\s+/g, " "), MAX_LABEL_CHARS) ||
        new URL(url).hostname,
      url,
      x: left,
      y: top,
      width: right - left,
      height: bottom - top,
    });
  }
  return { image, width, height, areas };
}
