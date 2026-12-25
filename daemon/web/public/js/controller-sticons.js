// The LINE emoji packs a reaction can be picked from, and the ones used last.
import { makeRecentStickers } from "./sticker-recents.js";

export function createSticonsController(ctx) {
  const model = ctx.model;
  const recents = makeRecentStickers(undefined, "enil.web.sticons.v1:");

  async function loadSticons(refresh = false) {
    const account = model.account;
    const data = await ctx.command("sticons", refresh ? { refresh: true } : {});
    if (model.account !== account) return;
    model.sticonPacks = Array.isArray(data?.packages) ? data.packages : [];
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
