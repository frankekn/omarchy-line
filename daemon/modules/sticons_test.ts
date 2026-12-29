/** The LINE emoji catalogue: whose packs, at which version, and what stays
 * when the shop or a pack's list cannot be read. */
import "../statehome_helper.ts";
import { assertEquals, assertRejects } from "@std/assert";
import type { Client } from "@evex/linejs";
import {
  haltForRestriction,
  liftRestriction,
  restriction,
} from "./restriction.ts";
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

interface Seen {
  shops: string[];
  lists: string[];
  /** Packs whose list answers 503. */
  unreadable: Set<string>;
  /** Moves the clock on. */
  later(ms: number): void;
}

/** Runs `body` signed in, with a shop and a CDN that count what they serve. */
async function withShop(
  shop: () => Promise<unknown>,
  body: (seen: Seen) => Promise<void>,
) {
  const realShop = ShopService.prototype.getOwnedProductSummaries;
  const realFetch = globalThis.fetch, realNow = Date.now;
  let ahead = 0;
  const seen: Seen = {
    shops: [],
    lists: [],
    unreadable: new Set(),
    later: (ms) => ahead += ms,
  };
  Date.now = () => realNow() + ahead;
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
    if (seen.unreadable.has(id)) {
      return Promise.resolve(new Response("busy", { status: 503 }));
    }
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
    Date.now = realNow;
    ShopService.prototype.getOwnedProductSummaries = realShop;
    globalThis.fetch = realFetch;
    resetSticonCache();
    liftRestriction();
    setClient(null);
    await flushStateFiles();
  }
}
const HOUR = 60 * 60_000;
const NOT_OWNED = "你沒有這組 LINE 表情貼";
const SHOP_DOWN = "LINE 表情貼清單讀不到：shop said no";
const shopDown = () => Promise.reject(new Error("shop said no"));
const page = (version = 2) =>
  Promise.resolve({
    productList: [{ id: OWNED, name: "Mine", latestVersion: version }],
  });
const brief = (packs: PluginSticonPackage[]) =>
  packs.map(({ id, version, animated }) => [id, version, animated]);
const ids = (packs: PluginSticonPackage[]) => packs.map(({ id }) => id);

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
      const { packages, error } = await sticonPackages(false);
      assertEquals(brief(packages), [
        [BASIC, 3, false],
        [FACES, 9, false],
        [OWNED, 2, true],
      ]);
      assertEquals(error, undefined);
      assertEquals(seen.shops, ["sticonshop"]);
      assertEquals(await sticonPack(OWNED), { version: 2, animated: true });
      assertEquals(await sticonPack(FACES), { version: 9, animated: false });
      assertEquals(await sticonPack("abc"), NOT_OWNED);
      await sticonPackages(false);
      assertEquals(seen.shops.length, 1, "one hour from the cache");
      seen.later(29_000);
      await sticonPackages(true);
      assertEquals(seen.shops.length, 1, "a refresh too soon after the last");
      seen.later(1_000);
      await sticonPackages(true);
      assertEquals(seen.shops.length, 2);
      assertEquals(seen.lists.length, 3, "a version is read once");
    },
  );
});

Deno.test("a failed refresh keeps the owned packs, says so, and is asked again", async () => {
  let shop = () => page();
  await withShop(() => shop(), async (seen) => {
    await sticonPackages(false);
    seen.later(30_000);
    shop = shopDown;
    const stale = await sticonPackages(true);
    assertEquals(ids(stale.packages), [BASIC, FACES, OWNED]);
    assertEquals(stale.packages[2].sticons.length, 1);
    assertEquals(stale.error, SHOP_DOWN);
    shop = () => page(5);
    const next = await sticonPackages(false);
    assertEquals(seen.shops.length, 3);
    assertEquals([next.packages[2].version, next.error], [5, undefined]);
  });
});

Deno.test("without the shop LINE's packs still work, and it is asked once", async () => {
  await withShop(shopDown, async (seen) => {
    const { packages, error } = await sticonPackages(false);
    assertEquals(brief(packages), [[BASIC, 3, false], [FACES, 7, false]]);
    assertEquals(error, SHOP_DOWN);
    assertEquals(seen.shops.length, 1);
    // Not "you don't have it": nobody could tell.
    for (let i = 0; i < 3; i++) {
      assertEquals(await sticonPack(OWNED), SHOP_DOWN);
    }
    assertEquals(seen.shops.length, 1, "left alone for a minute");
    seen.later(61_000);
    await sticonPack(OWNED);
    assertEquals(seen.shops.length, 2);
  });
});

Deno.test("a reaction with LINE's own packs asks nobody", async () => {
  await withShop(() => new Promise(() => {}), async (seen) => {
    void sticonPackages(false).catch(() => {});
    for (let i = 0; i < 3; i++) {
      assertEquals(await sticonPack(BASIC), { version: 3, animated: false });
      assertEquals(await sticonPack(FACES), { version: 7, animated: false });
    }
    assertEquals([seen.shops.length, seen.lists.length], [1, 0]);
  });
});

Deno.test("a reaction uses an old list at once and renews it behind", async () => {
  const held = Promise.withResolvers<unknown>();
  let shop = () => page() as Promise<unknown>;
  await withShop(() => shop(), async (seen) => {
    await sticonPackages(false);
    seen.later(HOUR);
    shop = () => held.promise;
    const known = { version: 2, animated: true };
    assertEquals(await sticonPack(OWNED), known);
    assertEquals(await sticonPack(OWNED), known);
    assertEquals(seen.shops.length, 2, "one request for both");
    held.resolve(await page(4));
    await sticonPackages(false);
    assertEquals(await sticonPack(OWNED), { version: 4, animated: true });
    // Never on its own while the account is restricted.
    seen.later(HOUR);
    haltForRestriction({ data: { code: "ABUSE_BLOCK" } });
    assertEquals(typeof await sticonPack(OWNED), "object");
    assertEquals(seen.shops.length, 2);
  });
});

Deno.test("a pack whose list cannot be read is never called still", async () => {
  const unreadable = "這組 LINE 表情貼的資料讀不到，請稍後再試";
  let version = 2;
  await withShop(() => page(version), async (seen) => {
    seen.unreadable.add(OWNED);
    assertEquals((await sticonPackages(false)).packages[2].sticons, []);
    seen.lists.length = 0;
    assertEquals(await sticonPack(OWNED), unreadable);
    assertEquals(seen.lists, [OWNED], "only that pack is read again");
    seen.unreadable.clear();
    assertEquals(await sticonPack(OWNED), { version: 2, animated: true });
    // Its last good list stays when a newer one cannot be read.
    seen.unreadable.add(OWNED);
    version = 3;
    seen.later(30_000);
    const kept = (await sticonPackages(true)).packages[2];
    assertEquals([kept.sticons.length, kept.animated], [1, true]);
    assertEquals(await sticonPack(OWNED), { version: 3, animated: true });
    seen.unreadable.clear();
    seen.lists.length = 0;
    await sticonPackages(false);
    assertEquals(seen.lists, [OWNED], "and is tried again");
    assertEquals(seen.shops.length, 2);
  });
});

Deno.test("a restriction from the shop halts, and the shop is left alone", async () => {
  let shop = (): Promise<unknown> =>
    Promise.reject(
      Object.assign(new Error("x"), { data: { code: "ABUSE_BLOCK" } }),
    );
  await withShop(
    () => shop(),
    async (seen) => {
      assertEquals((await sticonPackages(false)).packages.length, 2);
      assertEquals(restriction?.code, "ABUSE_BLOCK");
      const { packages, error } = await sticonPackages(true);
      assertEquals(packages.length, 2);
      assertEquals(
        error,
        "LINE 表情貼清單讀不到：LINE 限制了這個帳號，已暫停連線",
      );
      assertEquals(await sticonPack(OWNED), error);
      assertEquals(seen.shops.length, 1);
      liftRestriction();
      shop = page;
      assertEquals(await sticonPack(OWNED), { version: 2, animated: true });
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
