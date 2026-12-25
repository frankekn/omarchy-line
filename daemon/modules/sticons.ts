/**
 * The LINE emoji (sticon) packs a reaction can be picked from: LINE's own two,
 * then the ones the account owns. Loaded and cached like stickers.
 *
 * Dependency direction: imports from below -- stickers (shop pages, product
 * JSON fetcher, cache), protocol (id shapes, picture URL), restriction,
 * session, text. socket.ts calls it; login.ts clears it on logout.
 */
import { STICON_ID, STICON_PRODUCT_ID, sticonImageUrl } from "./protocol.ts";
import { haltForRestriction, restriction } from "./restriction.ts";
import { client, sessionGeneration, sessionIsCurrent } from "./session.ts";
import {
  fetchPackJson,
  makePackCache,
  ownedSummaries,
  type ShopSummary,
} from "./stickers.ts";
import { classifyLoginError, refusalText, RESTRICTED_TEXT } from "./text.ts";
import type { Json } from "./types.ts";

export interface PluginSticon {
  id: string;
  url: string;
  /** LINE's own English words for it; can be empty. */
  alt: string;
}

export interface PluginSticonPackage {
  id: string;
  name: string;
  version: number;
  animated: boolean;
  /** The picture on the pack's tab. */
  iconUrl: string;
  /** Empty when the list could not be read. */
  sticons: PluginSticon[];
}

type SticonList = Pick<PluginSticonPackage, "animated" | "sticons">;

interface Catalogue {
  packages: PluginSticonPackage[];
  /** Why the owned packs are missing. */
  shopError?: string;
}

const SHOP_ID = "sticonshop";
const CDN = "https://stickershop.line-scdn.net/sticonshop/v1";

/** Everybody can use these. The shop does not list them as owned. */
const LINE_PACKS: readonly ShopSummary[] = [
  { id: "670e0cce840a8236ddd4ee4c", name: "LINE Basic Emoji", version: 3 },
  { id: "5ac1bfd5040ab15980c9b435", name: "Face Body & Emotion", version: 7 },
];

/** A pack's emoji, out of its public meta.json. */
export function parseSticonPack(
  productId: string,
  raw: unknown,
): SticonList | null {
  const o = (raw ?? {}) as Json;
  if (!Array.isArray(o.orders)) return null;
  const alts = (o.altTexts ?? {}) as Json;
  const sticons: PluginSticon[] = [];
  for (const id of o.orders) {
    if (typeof id !== "string" || !STICON_ID.test(id)) continue;
    const alt = alts[id];
    sticons.push({
      id,
      url: sticonImageUrl(productId, id),
      alt: typeof alt === "string" ? alt.trim() : "",
    });
  }
  if (!sticons.length) return null;
  return {
    animated: String(o.sticonResourceType ?? "").includes("ANIMATION"),
    sticons,
  };
}

/** LINE's two packs first, each at the newest version anybody named. */
export function withLinePacks(owned: readonly ShopSummary[]): ShopSummary[] {
  const rest = new Map(owned.map((pack) => [pack.id, pack]));
  const first = LINE_PACKS.map((pack) => {
    const listed = rest.get(pack.id);
    rest.delete(pack.id);
    return {
      id: pack.id,
      name: listed?.name || pack.name,
      version: Math.max(pack.version, listed?.version ?? 0),
    };
  });
  return [...first, ...rest.values()];
}

async function loadCatalogue(): Promise<Catalogue> {
  const owner = client, generation = sessionGeneration;
  const check = () => {
    if (!owner || !sessionIsCurrent(owner, generation)) {
      throw new Error("尚未登入");
    }
  };
  check();
  let owned: ShopSummary[] = [];
  let shopError = restriction ? RESTRICTED_TEXT : undefined;
  if (!shopError) {
    try {
      owned = await ownedSummaries(
        owner!,
        SHOP_ID,
        (id) => STICON_PRODUCT_ID.test(id),
      );
    } catch (e) {
      check();
      // Answered with LINE's packs below, so nobody above sees this error.
      if (classifyLoginError(e) === "restricted") haltForRestriction(e);
      shopError = refusalText(e);
    }
  }
  check();
  const summaries = withLinePacks(owned);
  const lists = await Promise.all(
    summaries.map(({ id }) =>
      fetchPackJson(
        `${CDN}/${id}/sticon/iphone/meta.json`,
        (raw) => parseSticonPack(id, raw),
      )
    ),
  );
  check();
  const packages = summaries.map(({ id, name, version }, i) => ({
    id,
    name: name || id,
    version,
    animated: lists[i]?.animated ?? false,
    iconUrl: `${CDN}/product/${id}/android/tab_on.png`,
    sticons: lists[i]?.sticons ?? [],
  }));
  const empty = packages.filter((pack) => !pack.sticons.length).length;
  console.log(
    `[sticons] ${packages.length} packages, ${empty} without a list` +
      (shopError ? ", shop unavailable" : ""),
  );
  return { packages, ...(shopError ? { shopError } : {}) };
}

/** Without the owned packs or LINE's own lists, the next request asks again. */
const cache = makePackCache(
  loadCatalogue,
  ({ packages, shopError }) =>
    !shopError &&
    LINE_PACKS.every((_, i) => packages[i].sticons.length > 0),
);

export async function sticonPackages(
  refresh: boolean,
): Promise<PluginSticonPackage[]> {
  return (await cache.get(refresh)).packages;
}

/** The pack to react from, or the sentence that says why there is none. */
export async function sticonPack(
  productId: string,
): Promise<PluginSticonPackage | string> {
  const { packages, shopError } = await cache.get(false);
  return packages.find((pack) => pack.id === productId) ??
    (shopError
      ? `LINE 表情貼清單讀不到：${shopError}`
      : "你沒有這組 LINE 表情貼");
}

/** Logout: another account owns other packs. */
export function resetSticonCache(): void {
  cache.clear();
}
