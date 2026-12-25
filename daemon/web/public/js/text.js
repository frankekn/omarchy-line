// Split message text into safe link, mention, LINE emoji and plain segments.
// No DOM dependencies.
const graphemes = typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
  : null;

/** The first visible character, including an emoji sequence when supported. */
export function avatarInitial(value, segmenter = graphemes) {
  const name = String(value || "?").trim();
  if (!name) return "?";
  const first = segmenter
    ? segmenter.segment(name)[Symbol.iterator]().next().value?.segment
    : Array.from(name)[0];
  return (first || "?").toUpperCase();
}

const BIG_EMOJI_MAX = 3;
/** Whether a message is only one to three LINE emoji, which show large. */
export function isEmojiOnly(text, mentions, sticons) {
  if (
    !Array.isArray(sticons) || !sticons.length || sticons.length > BIG_EMOJI_MAX
  ) return false;
  const parts = splitText(text, mentions, sticons);
  return parts.some((part) => part.sticon) &&
    parts.every((part) => part.sticon || !part.text.trim());
}

export function splitText(input, mentions, sticons) {
  const text = String(input || ""), links = [];
  for (
    const match of text.matchAll(
      /https?:\/\/[^\s<>"'\u2000-\u206F\u3000-\u303F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uFF00-\uFFEF]+/gi,
    )
  ) {
    let raw = match[0];
    for (;;) {
      const trimmed = raw.replace(/[.,!?;:]+$/, "");
      if (trimmed !== raw) {
        raw = trimmed;
        continue;
      }
      const last = raw.slice(-1);
      const pair = last === ")"
        ? "("
        : last === "]"
        ? "["
        : last === "}"
        ? "{"
        : "";
      if (!pair) break;
      let depth = 0;
      for (const ch of raw) {
        if (ch === pair) depth++;
        else if (ch === last) depth--;
      }
      if (depth >= 0) break;
      raw = raw.slice(0, -1);
    }
    try {
      const url = new URL(raw);
      if (
        (url.protocol === "http:" || url.protocol === "https:") && raw.length
      ) {
        links.push({
          start: match.index,
          end: match.index + raw.length,
          url: url.href,
        });
      }
    } catch { /* Invalid URLs stay as plain text. */ }
  }
  const spans = (Array.isArray(mentions) ? mentions : []).filter((m) =>
    m && typeof m === "object" &&
    Number.isInteger(m.start) && Number.isInteger(m.end) && m.start >= 0 &&
    m.end > m.start && m.end <= text.length
  );
  // A LINE emoji that touches a link or mention keeps its text: an image
  // would cut a mention's name in two, or hide where a link goes.
  const cuts = [...links, ...spans];
  const overlaps = (a, b) => a.start < b.end && b.start < a.end;
  const emoji = [];
  for (const s of Array.isArray(sticons) ? sticons : []) {
    if (
      !s || typeof s !== "object" || typeof s.url !== "string" ||
      !s.url.startsWith("https://") ||
      !Number.isInteger(s.start) || !Number.isInteger(s.end) ||
      s.start < 0 || s.end <= s.start || s.end > text.length ||
      emoji.some((e) => overlaps(s, e)) || cuts.some((c) => overlaps(s, c))
    ) continue;
    emoji.push(s);
  }
  const boundaries = new Set([0, text.length]);
  for (const range of [...cuts, ...emoji]) {
    boundaries.add(range.start);
    boundaries.add(range.end);
  }
  const points = [...boundaries].sort((a, b) => a - b), segments = [];
  for (let i = 0; i < points.length - 1; i++) {
    const start = points[i],
      end = points[i + 1],
      value = text.slice(start, end);
    if (!value) continue;
    const link = links.find((item) => item.start <= start && item.end >= end);
    const mention = spans.find((item) =>
      item.start <= start && item.end >= end
    );
    const sticon = emoji.find((item) => item.start <= start && item.end >= end);
    segments.push({
      text: value,
      url: link?.url || "",
      mention: !!mention,
      mid: !mention?.all && typeof mention?.mid === "string" ? mention.mid : "",
      sticon: sticon?.url || "",
    });
  }
  return segments;
}
