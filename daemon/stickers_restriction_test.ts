import "./statehome_helper.ts";
import { assertEquals, assertRejects } from "@std/assert";
import type { Client } from "@evex/linejs";
import { haltForRestriction, liftRestriction } from "./modules/restriction.ts";
import { setClient } from "./modules/session.ts";
import { resetStickerCache, stickerPackages } from "./modules/stickers.ts";
import { RESTRICTED_TEXT } from "./modules/text.ts";

Deno.test("the sticker list asks LINE nothing while the account is restricted", async () => {
  let requests = 0;
  const owner = {
    base: {
      push: { initializeConn: () => Promise.resolve(), conns: [] },
      request: {
        request() {
          requests++;
          return Promise.reject(new Error("network"));
        },
      },
    },
  } as unknown as Client;
  resetStickerCache();
  liftRestriction();
  setClient(owner);
  try {
    await assertRejects(() => stickerPackages(true));
    const before = requests;
    assertEquals(before > 0, true);
    haltForRestriction(new Error("EXCESSIVE_ACCESS"));
    await assertRejects(() => stickerPackages(true), Error, RESTRICTED_TEXT);
    assertEquals(requests, before);
  } finally {
    setClient(null);
    resetStickerCache();
    liftRestriction();
  }
});
