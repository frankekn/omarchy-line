/** The LINE emoji catalogue: whose packs, at which version, kept how long. */
import "../statehome_helper.ts";
import { assertEquals, assertRejects } from "@std/assert";
import type { Client } from "@evex/linejs";
import { liftRestriction, restriction } from "./restriction.ts";
import { bumpSessionGeneration, setClient } from "./session.ts";
import {
  parseSticonPack,
  type PluginSticonPackage,
  resetSticonCache,
  sticonPack,
  sticonPackages,
} from "./sticons.ts";
import { ShopService } from "./shopsvc.ts";
import { flushStateFiles } from "./state.ts";

const BASIC = "670e0cce840a8236ddd4ee4c", FACES = "5ac1bfd5040ab15980c9b435";
const OWNED = "5f0000000000000000000001";

Deno.test("a pack's list keeps LINE's order, and drops ids no link can hold", () => {
  assertEquals(
    parseSticonPack(OWNED, {
      productId: OWNED,
      orders: ["002", "001", "../3", 4],
      altTexts: { "001": " heart eyes Moon ", "002": 7 },
    }),
    {
      animated: false,
      sticons: [["002", ""], ["001", "heart eyes Moon"]].map(([id, alt]) => ({
        id,
        url:
          `https://stickershop.line-scdn.net/sticonshop/v1/sticon/${OWNED}/android/${id}.png`,
        alt,
      })),
    },
  );
  assertEquals(
    parseSticonPack(OWNED, {
      orders: ["001"],
      sticonResourceType: "ANIMATION",
    })?.animated,
    true,
  );
  for (const bad of [null, {}, "x", { orders: [] }, { orders: "001" }]) {
    assertEquals(parseSticonPack(OWNED, bad), null);
  }
});

/** Runs `body` signed in, with a shop and a CDN that count what they serve. */
async function withShop(
  shop: () => Promise<unknown>,
  body: (seen: { shops: string[]; lists: string[] }) => Promise<void>,
) {
  const seen = { shops: [] as string[], lists: [] as string[] };
  const realShop = ShopService.prototype.getOwnedProductSummaries;
  const realFetch = globalThis.fetch;
  ShopService.prototype.getOwnedProductSummaries = ((
    args: { shopId: string },
  ) => {
    seen.shops.push(args.shopId);
    return shop();
  }) as typeof realShop;
  globalThis.fetch = ((input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    const id = url.split("/").at(-4)!;
    seen.lists.push(id);
    return Promise.resolve(Response.json({
      orders: ["001"],
      ...(id === OWNED ? { sticonResourceType: "ANIMATION" } : {}),
    }));
  }) as typeof fetch;
  setClient({
    base: { push: { initializeConn: () => Promise.resolve(), conns: [] } },
  } as unknown as Client);
  resetSticonCache();
  try {
    await body(seen);
  } finally {
    ShopService.prototype.getOwnedProductSummaries = realShop;
    globalThis.fetch = realFetch;
    resetSticonCache();
    liftRestriction();
    setClient(null);
    await flushStateFiles();
  }
}
const brief = (packs: PluginSticonPackage[]) =>
  packs.map(({ id, version, animated }) => [id, version, animated]);

Deno.test("LINE's two packs come first, newer when the shop says so", async () => {
  await withShop(
    () =>
      Promise.resolve({
        productList: [
          { id: OWNED, name: "Mine", latestVersion: 2 },
          { id: FACES, name: "Faces", latestVersion: 9 },
          { id: "../x", name: "bad", latestVersion: 1 },
        ],
      }),
    async (seen) => {
      const packs = await sticonPackages(false);
      assertEquals(brief(packs), [
        [BASIC, 3, false],
        [FACES, 9, false],
        [OWNED, 2, true],
      ]);
      assertEquals(seen.shops, ["sticonshop"]);
      const found = await sticonPack(OWNED);
      assertEquals(typeof found === "object" && found.name, "Mine");
      assertEquals(await sticonPack("abc"), "你沒有這組 LINE 表情貼");
      assertEquals(seen.shops.length, 1, "one hour from the cache");
      await sticonPackages(true);
      assertEquals(seen.shops.length, 2);
    },
  );
});

Deno.test("without the shop LINE's packs still work, and the next ask tries again", async () => {
  await withShop(
    () => Promise.reject(new Error("shop said no")),
    async (seen) => {
      assertEquals(brief(await sticonPackages(false)), [
        [BASIC, 3, false],
        [FACES, 7, false],
      ]);
      assertEquals(typeof await sticonPack(BASIC), "object");
      // Not "you don't have it": nobody could tell.
      assertEquals(
        await sticonPack(OWNED),
        "LINE 表情貼清單讀不到：shop said no",
      );
      assertEquals(seen.shops.length, 3);
    },
  );
});

Deno.test("a restriction from the shop halts, and the shop is left alone", async () => {
  await withShop(
    () =>
      Promise.reject(
        Object.assign(new Error("x"), { data: { code: "ABUSE_BLOCK" } }),
      ),
    async (seen) => {
      assertEquals((await sticonPackages(false)).length, 2);
      assertEquals(restriction?.code, "ABUSE_BLOCK");
      assertEquals((await sticonPackages(true)).length, 2);
      assertEquals(seen.shops.length, 1);
    },
  );
});

Deno.test("a list that arrives after a logout reaches nobody", async () => {
  const held = Promise.withResolvers<unknown>();
  await withShop(() => held.promise, async (seen) => {
    const late = sticonPackages(false);
    bumpSessionGeneration();
    held.resolve({ productList: [] });
    await assertRejects(() => late, Error, "尚未登入");
    assertEquals(seen.lists, []);
  });
});
