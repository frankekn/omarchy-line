/**
 * What a client can show of a FLEX card: its pictures, its words and its
 * links. The layout itself is not reproduced.
 *
 * LINE delivers the card as a JSON string in `contentMetadata.FLEX_JSON`.
 * linejs types it as an object but hands the string through unchanged.
 *
 * Dependency direction: leaf module, no imports.
 */
export interface FlexLink {
  label: string;
  url: string;
}

export interface FlexContent {
  /** Absolute https:// pictures only; clients load these directly. */
  images: string[];
  /** The card's words in reading order, one block per line. */
  text: string;
  /** Absolute https:// targets of the card's buttons and tappable areas. */
  links: FlexLink[];
}

const MAX_DEPTH = 32;
const MAX_NODES = 5_000;
const MAX_IMAGES = 50;
/** Different pages. Further labels for them have a limit of their own. */
const MAX_PAGES = 20;
const MAX_EXTRA_LABELS = 40;
const MAX_TEXT_CHARS = 4_000;
const MAX_LABEL_CHARS = 100;

type Node = Record<string, unknown>;

export function isNode(value: unknown): value is Node {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function httpsUrl(value: unknown): string {
  if (typeof value !== "string" || !value.startsWith("https://")) return "";
  try {
    const url = new URL(value);
    return url.username || url.password ? "" : value;
  } catch {
    return "";
  }
}

export function words(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function clip(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join("") + "…";
}

/** Reads a card given as LINE's JSON string or as an already parsed object. */
export function parseFlex(raw: unknown): FlexContent {
  let root = raw;
  if (typeof raw === "string") {
    try {
      root = JSON.parse(raw);
    } catch {
      root = null;
    }
  }
  const images: string[] = [];
  const links: FlexLink[] = [];
  const linked = new Set<string>();
  /** Links that show only a host name, until a button says more. */
  const unnamed = new Map<string, FlexLink>();
  let budget = MAX_NODES;

  function addImage(value: unknown): void {
    const url = httpsUrl(value);
    if (url && images.length < MAX_IMAGES) images.push(url);
  }

  function linkLabel(text: string): string {
    return clip(text.replace(/\s+/g, " "), MAX_LABEL_CHARS);
  }

  /** A tappable area. It adds nothing when its page is listed already. */
  function addAreaLink(action: unknown, fallback: string): void {
    if (!isNode(action) || action.type !== "uri") return;
    const url = httpsUrl(action.uri);
    if (!url || linked.has(url) || linked.size >= MAX_PAGES) return;
    const label = linkLabel(words(action.label) || fallback);
    const link = { label: label || new URL(url).hostname, url };
    linked.add(url);
    links.push(link);
    if (!label) unnamed.set(url, link);
  }

  /**
   * Returns the button's label unless a link shows it. Buttons for one page
   * can say different things, so each label is listed.
   */
  function readButton(action: unknown): string {
    if (!isNode(action)) return "";
    const text = words(action.label);
    const url = action.type === "uri" ? httpsUrl(action.uri) : "";
    if (!url) return text;
    if (!text) {
      addAreaLink(action, "");
      return "";
    }
    const label = linkLabel(text);
    const bare = unnamed.get(url);
    if (bare) {
      bare.label = label;
      unnamed.delete(url);
      return "";
    }
    if (links.some((link) => link.url === url && link.label === label)) {
      return "";
    }
    // A new page never competes with one more label for a listed page.
    const full = linked.has(url)
      ? links.length - linked.size >= MAX_EXTRA_LABELS
      : linked.size >= MAX_PAGES;
    if (full) return text;
    linked.add(url);
    links.push({ label, url });
    return "";
  }

  /** Returns the node's own words. Pictures and links go to the lists. */
  function read(value: unknown, depth: number): string {
    if (depth > MAX_DEPTH || --budget < 0 || !isNode(value)) return "";
    const node = value;
    const children = Array.isArray(node.contents) ? node.contents : [];
    const all = (separator: string) =>
      children.map((child) => read(child, depth + 1)).filter(Boolean)
        .join(separator);
    let text = "";
    switch (node.type) {
      case "carousel":
        text = all("\n\n");
        break;
      case "bubble":
        text = ["header", "hero", "body", "footer"]
          .map((part) => read(node[part], depth + 1)).filter(Boolean)
          .join("\n");
        break;
      case "box":
        text = all(node.layout === "vertical" ? "\n" : " ");
        break;
      case "text":
        // Spans replace the component's own text and carry their own spaces.
        text = children.length
          ? children.map((span) =>
            isNode(span) && typeof span.text === "string" ? span.text : ""
          ).join("").trim()
          : words(node.text);
        break;
      case "image":
        addImage(node.url);
        break;
      case "video":
        addImage(node.previewUrl);
        read(node.altContent, depth + 1);
        break;
      case "button":
        return readButton(node.action);
    }
    // After the children, so a button's own label wins over the area it is in.
    addAreaLink(node.action, text);
    return text;
  }

  const text = clip(read(root, 0).trim(), MAX_TEXT_CHARS);
  return { images, text, links };
}
