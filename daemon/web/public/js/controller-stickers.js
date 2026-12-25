// Sticker loading and sends. Uses connection and injected view actions.
import { makeRecentStickers } from "./sticker-recents.js";
export function createStickersController(ctx) {
  const model = ctx.model, t = ctx.t;
  const recents = makeRecentStickers();
  function closeStickerPicker() {
    model.stickerOpen = false;
    ctx.setStickerVisible(false);
  }
  function toggleStickers() {
    model.stickerOpen = !model.stickerOpen;
    ctx.setStickerVisible(model.stickerOpen);
    if (model.stickerOpen) {
      if (model.stickerPacks) ctx.renderStickers();
      else loadStickers();
    }
  }
  let loadGeneration = 0;
  async function loadStickers(refresh = false) {
    const generation = ++loadGeneration;
    const account = model.account;
    if (!account || (ctx.isTransportReady && !ctx.isTransportReady())) {
      ctx.showStickerError(t("offlineAction"));
      return;
    }
    ctx.showStickerLoading();
    try {
      const data = await ctx.command(
        "stickers",
        refresh ? { refresh: true } : {},
      );
      if (generation !== loadGeneration || model.account !== account) return;
      model.stickerPacks = Array.isArray(data?.packages) ? data.packages : [];
      ctx.renderStickers();
    } catch (error) {
      if (generation !== loadGeneration || model.account !== account) return;
      ctx.showStickerError(error.message || t("genericError"));
    }
  }
  /** The stickers sent last, as far as this account still owns them. */
  function recentStickers() {
    const found = [];
    for (const { packageId, stickerId } of recents.read(model.account)) {
      const pack = model.stickerPacks?.find((item) =>
        String(item.id) === packageId
      );
      const sticker = pack?.stickers?.find((item) =>
        String(item.id) === stickerId
      );
      if (sticker) found.push({ pack, sticker });
    }
    return found;
  }
  function forgetStickers(account) {
    recents.forget(account);
  }
  function selectSticker(pack, sticker, url) {
    const chat = model.active;
    const ready = ctx.isTransportReady
      ? ctx.isTransportReady()
      : model.connected;
    if (!chat || !ready || model.state?.login?.status !== "ok") {
      ctx.toast(t("offlineAction"));
      return;
    }
    const payload = {
      packageId: String(pack.id),
      stickerId: String(sticker.id),
    };
    if (Number(pack.version) > 0) payload.version = Number(pack.version);
    const reply = model.reply;
    if (reply) payload.replyTo = reply.id;
    ctx.sendOptimistic(
      chat,
      ctx.optimistic(chat, "sendSticker", payload, {
        contentType: "STICKER",
        stickerUrl: url,
        stickerSoundUrl: sticker.soundUrl,
        stickerPackageId: payload.packageId,
        replyTo: reply,
      }),
    );
    if (reply) ctx.cancelReply();
    recents.add(model.account, payload.packageId, payload.stickerId);
    ctx.stickerSent();
  }
  return {
    loadStickers,
    recentStickers,
    forgetStickers,
    selectSticker,
    closeStickerPicker,
    toggleStickers,
  };
}
