// Split message text into safe link, mention and plain segments. No DOM
// dependencies.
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

export function splitText(input, mentions) {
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
  const boundaries = new Set([0, text.length]);
  for (const range of [...links, ...spans]) {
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
    segments.push({
      text: value,
      url: link?.url || "",
      mention: !!mention,
      mid: !mention?.all && typeof mention?.mid === "string" ? mention.mid : "",
    });
  }
  return segments;
}
