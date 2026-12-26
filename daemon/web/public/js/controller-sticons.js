// The LINE emoji packs a reaction can be picked from, and the ones used last.
import { wireErrorFormatter } from "./i18n.js";
import { makeRecentStickers } from "./sticker-recents.js";

export function createSticonsController(ctx) {
  const model = ctx.model;
  const recents = makeRecentStickers(undefined, "enil.web.sticons.v1:");
  const wireError = wireErrorFormatter(ctx.english ? "en" : "");

  /**
   * Resolves to why the packs may be incomplete, or to nothing. A pack that
   * could not be read is not a reason: it is there, without its emoji.
   */
  async function loadSticons(refresh = false) {
    const account = model.account;
    const data = await ctx.command("sticons", refresh ? { refresh: true } : {});
    if (model.account !== account) return "";
    const packs = Array.isArray(data?.packages) ? data.packages : [];
    const known = new Map(
      model.sticonPacks?.map((pack) => [String(pack.id), pack]),
    );
    // What could not be read this time stays as it was.
    const next = packs.map((pack) => {
      const last = known.get(String(pack.id));
      known.delete(String(pack.id));
      return pack.sticons?.length ? pack : last ?? pack;
    });
    if (data?.error) next.push(...known.values());
    // The picker draws again only for another array, never under a finger.
    if (JSON.stringify(next) !== JSON.stringify(model.sticonPacks)) {
      model.sticonPacks = next;
    }
    model.sticonsError = data?.error
      ? wireError(data.code, data.error, data.params)
      : "";
    return model.sticonsError;
  }
  function findSticon(packId, id) {
    const pack = model.sticonPacks?.find((item) => String(item.id) === packId);
    const sticon = pack?.sticons?.find((item) => String(item.id) === id);
    return sticon ? { pack, sticon } : null;
  }
  /** LINE's words for a `sticon:` reaction, once its pack is loaded. */
  function sticonName(type) {
    const [, packId, id] = type.split(":");
    return findSticon(packId, id)?.sticon.alt || "";
  }
  /** The emoji used last, as far as this account still has them. */
  function recentSticons() {
    return recents.read(model.account).map((row) =>
      findSticon(row.packageId, row.stickerId)
    ).filter(Boolean);
  }
  function rememberSticon(packId, id) {
    recents.add(model.account, packId, id);
  }
  function forgetSticons(account) {
    recents.forget(account);
  }
  return {
    loadSticons,
    sticonName,
    recentSticons,
    rememberSticon,
    forgetSticons,
  };
}
