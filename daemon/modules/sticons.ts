/**
 * The LINE emoji (sticon) packs a reaction can be picked from: LINE's own two,
 * then the ones the account owns. What the shop says (which packs, for an
 * hour) and what each pack's public meta.json says are kept apart, so a
 * failure of either costs only its own part.
 *
 * Dependency direction: imports from below -- stickers (shop pages, product
 * JSON fetcher), protocol (id shapes, picture URL), restriction, session,
 * text. socket.ts calls it; login.ts clears it on logout.
 */
import { STICON_ID, STICON_PRODUCT_ID, sticonImageUrl } from "./protocol.ts";
import { haltForRestriction, restriction } from "./restriction.ts";
import {
  automaticWorkSignal,
  client,
  sessionGeneration,
  sessionIsCurrent,
  withAutomaticTrafficGuard,
} from "./session.ts";
import {
  fetchPackJson,
  ownedSummaries,
  type ShopSummary,
  stickersFresh,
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

/** What one session has learned. A late answer lands in its own session's. */
interface Kept {
  generation: number;
  /** Null until the shop has answered once. */
  owned: ShopSummary[] | null;
  at: number;
  /** The shop's last answer was no answer. */
  failure: { at: number; error: string } | null;
  /** Each pack's last good list, and the pack version it was read for. */
  lists: Map<string, SticonList & { version: number }>;
  shop: Promise<void> | null;
  reading: Map<string, Promise<void>>;
}

/** How long reactions leave a shop alone that just failed. */
const SHOP_RETRY_MS = 60_000;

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

let kept: Kept | null = null;

function keptNow(): Kept {
  if (kept?.generation !== sessionGeneration) {
    kept = {
      generation: sessionGeneration,
      owned: null,
      at: 0,
      failure: null,
      lists: new Map(),
      shop: null,
      reading: new Map(),
    };
  }
  return kept;
}

/** Which packs the account owns. A failure is noted and keeps the last ones. */
function askShop(now: Kept): Promise<void> {
  const read = async () => {
    const owner = client;
    const check = () => {
      if (!owner || !sessionIsCurrent(owner, now.generation)) {
        throw new Error("尚未登入");
      }
    };
    check();
    let reason = RESTRICTED_TEXT;
    if (!restriction) {
      try {
        const owned = await ownedSummaries(
          owner!,
          SHOP_ID,
          (id) => STICON_PRODUCT_ID.test(id),
        );
        check();
        now.owned = owned;
        now.at = Date.now();
        now.failure = null;
        return;
      } catch (e) {
        check();
        // Nobody above sees this error.
        if (classifyLoginError(e) === "restricted") haltForRestriction(e);
        reason = refusalText(e);
      }
    }
    now.failure = {
      // A restricted account asks nothing anyway; once lifted it need not wait.
      at: restriction ? 0 : Date.now(),
      error: `LINE 表情貼清單讀不到：${reason}`,
    };
  };
  return now.shop ??= read().finally(() => now.shop = null);
}

/** Reads a pack's list, unless it is there for this version. */
async function readList(
  now: Kept,
  { id, version }: ShopSummary,
): Promise<void> {
  if (now.lists.get(id)?.version === version) return;
  let job = now.reading.get(id);
  if (!job) {
    job = fetchPackJson(
      `${CDN}/${id}/sticon/iphone/meta.json`,
      (raw) => parseSticonPack(id, raw),
    ).then((list) => {
      if (list) now.lists.set(id, { ...list, version });
    }).finally(() => now.reading.delete(id));
    now.reading.set(id, job);
  }
  await job;
}

/** `error` says why the packs may be too few or out of date. */
export async function sticonPackages(
  refresh: boolean,
): Promise<{ packages: PluginSticonPackage[]; error?: string }> {
  const now = keptNow();
  if (
    !now.owned || now.failure ||
    !stickersFresh(now.at, Date.now(), refresh)
  ) await askShop(now);
  const packs = withLinePacks(now.owned ?? []);
  await Promise.all(packs.map((pack) => readList(now, pack)));
  if (now !== kept || now.generation !== sessionGeneration) {
    throw new Error("尚未登入");
  }
  return {
    packages: packs.map(({ id, name, version }) => {
      const list = now.lists.get(id);
      return {
        id,
        name: name || id,
        version,
        animated: list?.animated ?? false,
        iconUrl: `${CDN}/product/${id}/android/tab_on.png`,
        sticons: list?.sticons ?? [],
      };
    }),
    ...(now.failure ? { error: now.failure.error } : {}),
  };
}

/**
 * What a reaction must say of its pack, or the sentence that says why it
 * cannot. It waits for LINE only when nothing at all is known of the pack.
 */
export async function sticonPack(
  productId: string,
): Promise<{ version: number; animated: boolean } | string> {
  const now = keptNow();
  const official = LINE_PACKS.some((pack) => pack.id === productId);
  const failedLately = now.failure !== null &&
    Date.now() - now.failure.at < SHOP_RETRY_MS;
  if (!official && !failedLately) {
    if (!now.owned) await askShop(now);
    else if (!stickersFresh(now.at, Date.now())) refreshLater(now);
  }
  const pack = withLinePacks(now.owned ?? []).find(({ id }) =>
    id === productId
  );
  if (!pack) {
    return !now.owned && now.failure
      ? now.failure.error
      : "你沒有這組 LINE 表情貼";
  }
  if (!official && !now.lists.has(productId)) await readList(now, pack);
  const list = now.lists.get(productId);
  // LINE's own two are known to be still.
  return official || list
    ? { version: pack.version, animated: list?.animated ?? false }
    : "這組 LINE 表情貼的資料讀不到，請稍後再試";
}

/** Nobody asked for this one, so a restriction or a logout calls it off. */
function refreshLater(now: Kept): void {
  if (!client || restriction) return;
  const signal = automaticWorkSignal(client, now.generation);
  if (signal.aborted) return;
  withAutomaticTrafficGuard(() => askShop(now), signal).catch(() => {});
}

/** Logout: another account owns other packs. */
export function resetSticonCache(): void {
  kept = null;
}
