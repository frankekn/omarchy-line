// The stickers sent last from this browser, newest first, for each account.
// Only their ids are kept. LINE emoji reactions have a list of their own.
// As many as the desktop panel keeps.
const LIMIT = 16;

/** `storage()` returns the browser's storage and may throw. */
export function makeRecentStickers(
  storage = () => globalThis.localStorage,
  prefix = "enil.web.stickers.v1:",
) {
  const keyFor = (account) => prefix + encodeURIComponent(account);
  function read(account) {
    try {
      const rows = JSON.parse(storage().getItem(keyFor(account)));
      return rows.filter((row) =>
        typeof row?.packageId === "string" && typeof row.stickerId === "string"
      ).slice(0, LIMIT);
    } catch {
      return [];
    }
  }
  return {
    read,
    add(account, packageId, stickerId) {
      if (!account) return;
      const rows = [
        { packageId, stickerId },
        ...read(account).filter((row) =>
          row.packageId !== packageId || row.stickerId !== stickerId
        ),
      ];
      try {
        storage().setItem(
          keyFor(account),
          JSON.stringify(rows.slice(0, LIMIT)),
        );
      } catch { /* The sticker is sent; only this list misses it. */ }
    },
    forget(account) {
      try {
        if (account) storage().removeItem(keyFor(account));
      } catch { /* Nothing could be kept there either. */ }
    },
  };
}
