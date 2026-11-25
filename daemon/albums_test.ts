import { assertEquals, assertRejects } from "@std/assert";
import type { Client } from "@evex/linejs";
import {
  albumPhotoCachePath,
  cacheAlbumPhoto,
  clearAlbumCache,
  downloadAlbumPhotoBytes,
  listAlbumPhotos,
  listChatAlbums,
  sweepAlbumMedia,
} from "./modules/albums.ts";
import { liftRestriction } from "./modules/restriction.ts";
import { setClient } from "./modules/session.ts";
import { setMe } from "./modules/state.ts";

const ME = "u" + "0".repeat(31) + "1";
const CHAT_A = "c" + "0".repeat(31) + "a";
const CHAT_B = "c" + "0".repeat(31) + "b";

function fakeClient(moaImpl: Record<string, unknown>): Client {
  return {
    base: {
      moa: moaImpl,
      push: {
        initializeConn: () => Promise.resolve(),
        conns: [],
      },
    },
  } as unknown as Client;
}

Deno.test("albums: listChatAlbums paginates, filters by chat, caches, and clears expired token once", async () => {
  clearAlbumCache();
  liftRestriction();
  setMe({ mid: ME, displayName: "Me" });
  let albumCalls = 0;
  let tokenClears = 0;
  let force401Once = true;

  const owner = fakeClient({
    clearAlbumChannelToken() {
      tokenClears++;
    },
    getAlbums({ cursor }: { cursor?: string }) {
      albumCalls++;
      if (force401Once) {
        force401Once = false;
        return Promise.reject(
          Object.assign(new Error("Moa HTTP 401"), { info: { status: 401 } }),
        );
      }
      if (!cursor) {
        return Promise.resolve({
          result: {
            albums: [
              {
                albumId: "1",
                chatId: CHAT_A,
                title: "Older",
                photoCount: 2,
                createTime: 100,
                updateTime: 100,
              },
              {
                albumId: "2",
                chatId: CHAT_B,
                title: "Other Chat",
                photoCount: 1,
                createTime: 300,
                updateTime: 300,
              },
            ],
            nextCursor: "page2",
            hasMore: true,
          },
        });
      }
      return Promise.resolve({
        result: {
          albums: [
            {
              albumId: "3",
              chatId: CHAT_A,
              title: "Newer",
              photoCount: 5,
              createTime: 200,
              updateTime: 500,
            },
          ],
          hasMore: false,
        },
      });
    },
  });
  setClient(owner);
  try {
    let clock = 10_000;
    const albumsA = await listChatAlbums(owner, 0, CHAT_A, {
      now: () => clock,
    });
    assertEquals(tokenClears, 1);
    assertEquals(albumCalls, 3);
    assertEquals(albumsA.hasMore, false);
    assertEquals(albumsA.nextCursor, null);
    assertEquals(albumsA.albums.map((a) => [a.albumId, a.title]), [
      ["3", "Newer"],
      ["1", "Older"],
    ]);

    // Warm cache within TTL skips Moa calls.
    const cachedB = await listChatAlbums(owner, 0, CHAT_B, {
      now: () => clock + 1_000,
    });
    assertEquals(albumCalls, 3);
    assertEquals(cachedB.hasMore, false);
    assertEquals(cachedB.albums.map((a) => a.albumId), ["2"]);

    // refresh: true bypasses cache.
    await listChatAlbums(owner, 0, CHAT_A, {
      refresh: true,
      now: () => clock + 1_000,
    });
    assertEquals(albumCalls, 5);
    clock += 60_000;
    await listChatAlbums(owner, 0, CHAT_A, { now: () => clock });
    assertEquals(albumCalls, 7);
  } finally {
    setClient(null);
    clearAlbumCache();
    liftRestriction();
  }
});

Deno.test("albums: halts on LINE restriction without retrying", async () => {
  clearAlbumCache();
  liftRestriction();
  setMe({ mid: ME, displayName: "Me" });
  let calls = 0;
  const owner = fakeClient({
    clearAlbumChannelToken() {},
    getAlbums() {
      calls++;
      return Promise.reject(new Error("EXCESSIVE_ACCESS"));
    },
  });
  setClient(owner);
  try {
    await assertRejects(() => listChatAlbums(owner, 0, CHAT_A));
    assertEquals(calls, 1);
    await assertRejects(() => listChatAlbums(owner, 0, CHAT_A), Error, "限制");
    assertEquals(calls, 1);
  } finally {
    setClient(null);
    clearAlbumCache();
    liftRestriction();
  }
});

Deno.test("albums: listAlbumPhotos and cacheAlbumPhoto deduplicate, enforce safe paths, and store 0600", async () => {
  clearAlbumCache();
  liftRestriction();
  const dir = await Deno.makeTempDir({ prefix: "enil-albums-" });
  let downloadCalls = 0;
  const owner = fakeClient({
    clearAlbumChannelToken() {},
    getPhotos() {
      return Promise.resolve({
        result: {
          photos: [
            {
              id: "p1",
              obsResourceId: { oid: "oid-alpha-1", svc: "album", sid: "a" },
              shotTime: 1000,
              width: 800,
              height: 600,
              ownerMid: ME,
            },
            {
              id: "p2",
              obsResourceId: { oid: "oid-video-2", svc: "album", sid: "v" },
              resourceType: "VIDEO",
              shotTime: 2000,
            },
            {
              id: "bad",
              obsResourceId: { oid: "../../etc", svc: "album", sid: "a" },
            },
          ],
          nextCursor: "next-cursor",
        },
      });
    },
    async downloadPhoto() {
      downloadCalls++;
      await new Promise((r) => setTimeout(r, 15));
      return new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    },
  });
  setClient(owner);
  try {
    const page1 = await listAlbumPhotos(owner, 0, CHAT_A, "101", {
      albumsDir: dir,
    });
    assertEquals(page1.nextCursor, "next-cursor");
    assertEquals(page1.photos.length, 2);
    assertEquals(page1.photos[0].sid, "a");
    assertEquals(page1.photos[0].isVideo, false);
    assertEquals(page1.photos[0].localPath, undefined);
    assertEquals(page1.photos[1].sid, "v");
    assertEquals(page1.photos[1].isVideo, true);

    await assertRejects(
      () =>
        cacheAlbumPhoto(owner, 0, CHAT_A, "../101", "oid-alpha-1", "a", {
          albumsDir: dir,
        }),
      Error,
      "無效的相簿識別碼",
    );
    await assertRejects(
      () =>
        cacheAlbumPhoto(owner, 0, CHAT_A, "101", "../bad", "a", {
          albumsDir: dir,
        }),
      Error,
      "無效的相簿媒體識別碼",
    );

    const [c1, c2] = await Promise.all([
      cacheAlbumPhoto(owner, 0, CHAT_A, "101", "oid-alpha-1", "a", {
        albumsDir: dir,
      }),
      cacheAlbumPhoto(owner, 0, CHAT_A, "101", "oid-alpha-1", "a", {
        albumsDir: dir,
      }),
    ]);
    assertEquals(downloadCalls, 1);
    const expected = albumPhotoCachePath(CHAT_A, "101", "oid-alpha-1", dir);
    assertEquals(c1.path, expected);
    assertEquals(c2.path, expected);
    const st = await Deno.stat(expected);
    assertEquals((st.mode ?? 0) & 0o777, 0o600);

    // Subsequent list reports localPath; subsequent cache hit skips download.
    const pageAgain = await listAlbumPhotos(owner, 0, CHAT_A, "101", {
      albumsDir: dir,
    });
    assertEquals(pageAgain.photos[0].localPath, expected);
    await cacheAlbumPhoto(owner, 0, CHAT_A, "101", "oid-alpha-1", "a", {
      albumsDir: dir,
    });
    assertEquals(downloadCalls, 1);
  } finally {
    setClient(null);
    await Deno.remove(dir, { recursive: true });
    clearAlbumCache();
    liftRestriction();
  }
});

Deno.test("albums: listChatAlbums fetches past 10 pages and supports cursor continuation on budget", async () => {
  clearAlbumCache();
  liftRestriction();
  setMe({ mid: ME, displayName: "Me" });
  const pages = Array.from({ length: 12 }, (_, idx) => ({
    albums: [
      {
        albumId: `a-${idx}`,
        chatId: idx === 0 || idx === 11 || idx === 3 ? CHAT_A : CHAT_B,
        title: `Album ${idx}`,
        photoCount: idx + 1,
        createTime: 1_000 + idx,
        updateTime: 1_000 + idx,
      },
    ],
    ...(idx < 11 ? { nextCursor: `c-${idx + 1}`, hasMore: true } : {
      hasMore: false,
    }),
  }));
  let calls = 0;
  const owner = fakeClient({
    clearAlbumChannelToken() {},
    getAlbums({ cursor }: { cursor?: string }) {
      calls++;
      const idx = cursor ? Number(cursor.replace("c-", "")) : 0;
      return Promise.resolve({ result: pages[idx] });
    },
  });
  setClient(owner);
  try {
    const clock = 20_000;
    const allA = await listChatAlbums(owner, 0, CHAT_A, { now: () => clock });
    assertEquals(calls, 12);
    assertEquals(allA.hasMore, false);
    assertEquals(allA.nextCursor, null);
    assertEquals(allA.albums.map((a) => a.albumId), ["a-11", "a-3", "a-0"]);

    clearAlbumCache();
    calls = 0;
    const first = await listChatAlbums(owner, 0, CHAT_A, {
      maxPages: 2,
      now: () => clock,
    });
    assertEquals(calls, 2);
    assertEquals(first.hasMore, true);
    assertEquals(first.nextCursor, "c-2");
    assertEquals(first.albums.map((a) => a.albumId), ["a-0"]);

    // Warm cache preserves truncation metadata until remaining pages are loaded.
    const warmFirst = await listChatAlbums(owner, 0, CHAT_A, {
      now: () => clock + 1_000,
    });
    assertEquals(calls, 2);
    assertEquals(warmFirst.hasMore, true);
    assertEquals(warmFirst.nextCursor, "c-2");

    // Continuation batch merges into cached albums and updates nextCursor.
    const second = await listChatAlbums(owner, 0, CHAT_A, {
      cursor: warmFirst.nextCursor!,
      maxPages: 2,
      now: () => clock + 1_000,
    });
    assertEquals(calls, 4);
    assertEquals(second.hasMore, true);
    assertEquals(second.nextCursor, "c-4");
    assertEquals(second.albums.map((a) => a.albumId), ["a-3", "a-0"]);

    const rest = await listChatAlbums(owner, 0, CHAT_A, {
      cursor: second.nextCursor!,
      now: () => clock + 2_000,
    });
    assertEquals(calls, 12);
    assertEquals(rest.hasMore, false);
    assertEquals(rest.nextCursor, null);
    assertEquals(rest.albums.map((a) => a.albumId), ["a-11", "a-3", "a-0"]);
  } finally {
    setClient(null);
    clearAlbumCache();
    liftRestriction();
  }
});

Deno.test("albums: downloadAlbumPhotoBytes forwards AbortSignal to fetch and retries 401 without masking abort", async () => {
  clearAlbumCache();
  liftRestriction();
  let token = "tok-old";
  let tokenClears = 0;
  let fetchCalls = 0;
  let sawAbort = false;
  let fail401Once = true;
  let notifyInFlight: (() => void) | null = null;
  const inFlight = new Promise<void>((resolve) => {
    notifyInFlight = resolve;
  });

  const owner = {
    base: {
      endpoint: "example.invalid",
      config: { timeout: 5_000 },
      request: {
        getHeader: () => ({ "X-Line-Access": "auth" }),
      },
      fetch: (_url: string, init?: RequestInit) => {
        fetchCalls++;
        const hdrs = (init?.headers ?? {}) as Record<string, string>;
        if (hdrs["X-Line-Album"] !== "101" || hdrs["X-Line-Mid"] !== CHAT_A) {
          throw new Error("missing album headers");
        }
        if (fail401Once) {
          fail401Once = false;
          return Promise.resolve(new Response("unauthorized", { status: 401 }));
        }
        if (hdrs["X-Line-ChannelToken"] === "tok-new" && fetchCalls === 2) {
          return Promise.resolve(
            new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }),
          );
        }
        notifyInFlight?.();
        return new Promise<Response>((_resolve, reject) => {
          const sig = init?.signal;
          const onAbort = () => {
            sawAbort = true;
            reject(
              sig?.reason instanceof Error
                ? sig.reason
                : new DOMException("Aborted", "AbortError"),
            );
          };
          if (sig?.aborted) {
            onAbort();
          } else {
            sig?.addEventListener("abort", onAbort, { once: true });
          }
        });
      },
      moa: {
        getAlbumChannelToken: () => Promise.resolve(token),
        clearAlbumChannelToken: () => {
          tokenClears++;
          token = "tok-new";
        },
        downloadPhoto: () => {
          throw new Error("should use base.fetch when AbortSignal is provided");
        },
      },
      push: {
        initializeConn: () => Promise.resolve(),
        conns: [],
      },
    },
  } as unknown as Client;

  try {
    const okController = new AbortController();
    const bytes = await downloadAlbumPhotoBytes(owner, {
      chatId: CHAT_A,
      albumId: "101",
      oid: "oid-alpha-1",
      prefix: "album/a",
      signal: okController.signal,
    });
    assertEquals(bytes, new Uint8Array([1, 2, 3, 4]));
    assertEquals(tokenClears, 1);
    assertEquals(fetchCalls, 2);

    // Pre-fetch abort stops after token lookup before starting fetch.
    const preController = new AbortController();
    const prePending = downloadAlbumPhotoBytes(owner, {
      chatId: CHAT_A,
      albumId: "101",
      oid: "oid-alpha-1",
      prefix: "album/a",
      signal: preController.signal,
    });
    preController.abort(new DOMException("Cancelled early", "AbortError"));
    await assertRejects(() => prePending, DOMException, "Cancelled early");
    assertEquals(fetchCalls, 2);
    assertEquals(tokenClears, 1);

    // Mid-fetch abort cancels the underlying base.fetch call directly.
    const abortController = new AbortController();
    const pending = downloadAlbumPhotoBytes(owner, {
      chatId: CHAT_A,
      albumId: "101",
      oid: "oid-alpha-1",
      prefix: "album/a",
      signal: abortController.signal,
    });
    await inFlight;
    abortController.abort(new DOMException("Cancelled", "AbortError"));
    await assertRejects(() => pending, DOMException, "Cancelled");
    assertEquals(sawAbort, true);
    assertEquals(tokenClears, 1);
    assertEquals(fetchCalls, 3);
  } finally {
    clearAlbumCache();
    liftRestriction();
  }
});

Deno.test("albums: downloadAlbumPhotoBytes halts for restriction even when aborted mid-token-fetch", async () => {
  clearAlbumCache();
  liftRestriction();
  let releaseToken!: (err: Error) => void;
  let calls = 0;
  const owner = {
    base: {
      endpoint: "example.invalid",
      config: { timeout: 5_000 },
      request: { getHeader: () => ({}) },
      fetch: () => Promise.resolve(new Response("unused", { status: 200 })),
      moa: {
        getAlbumChannelToken: () => {
          calls++;
          return new Promise<string>((_resolve, reject) => {
            releaseToken = reject;
          });
        },
        clearAlbumChannelToken: () => {},
        downloadPhoto: () => Promise.resolve(new Uint8Array()),
      },
      push: {
        initializeConn: () => Promise.resolve(),
        conns: [],
      },
    },
  } as unknown as Client;

  const controller = new AbortController();
  const job = downloadAlbumPhotoBytes(owner, {
    chatId: CHAT_A,
    albumId: "101",
    oid: "oid-alpha-1",
    prefix: "album/a",
    signal: controller.signal,
  });
  try {
    controller.abort(new DOMException("Cancelled", "AbortError"));
    releaseToken(new Error("EXCESSIVE_ACCESS"));
    await assertRejects(() => job, Error, "EXCESSIVE_ACCESS");
    assertEquals(calls, 1);
    await assertRejects(
      () =>
        downloadAlbumPhotoBytes(owner, {
          chatId: CHAT_A,
          albumId: "101",
          oid: "oid-alpha-1",
        }),
      Error,
      "限制",
    );
    assertEquals(calls, 1);
  } finally {
    clearAlbumCache();
    liftRestriction();
  }
});

Deno.test("albums: sweepAlbumMedia evicts oldest items, prunes empty subdirs, and ignores symlinks", async () => {
  const missing = await sweepAlbumMedia("/nonexistent/enil-albums-none");
  assertEquals(missing, { removed: 0, freed: 0, kept: 0, bytes: 0 });

  const dir = await Deno.makeTempDir({ prefix: "enil-albums-sweep-" });
  const outside = await Deno.makeTempDir({ prefix: "enil-albums-outside-" });
  const DAY = 24 * 60 * 60 * 1000;
  const NOW = 1_700_000_000_000;
  async function putItem(
    chat: string,
    album: string,
    oid: string,
    size: number,
    ageMs: number,
  ): Promise<string> {
    const albumDir = `${dir}/${chat}/${album}`;
    await Deno.mkdir(albumDir, { recursive: true });
    const p = `${albumDir}/${oid}`;
    await Deno.writeFile(p, new Uint8Array(size));
    const t = new Date(NOW - ageMs);
    await Deno.utime(p, t, t);
    return p;
  }

  try {
    await Deno.writeFile(`${outside}/secret`, new Uint8Array(32));
    const agedFile = await putItem(
      CHAT_A,
      "101",
      "oid-aged-item",
      10,
      20 * DAY,
    );
    const oldWithinAge = await putItem(
      CHAT_B,
      "201",
      "oid-older-item",
      15,
      5 * DAY,
    );
    const freshItem = await putItem(
      CHAT_B,
      "202",
      "oid-fresh-item",
      20,
      1 * DAY,
    );
    await Deno.symlink(
      `${outside}/secret`,
      `${dir}/${CHAT_B}/202/oid-symlink-item`,
    );
    await Deno.symlink(outside, `${dir}/symlink-chat`);
    const tmpStaging = await putItem(
      CHAT_B,
      "202",
      "oid-staging-1.tmp-in-flight",
      100,
      30 * DAY,
    );

    // Infinity/Infinity preserves everything without following symlinks.
    const preserved = await sweepAlbumMedia(dir, NOW, Infinity, Infinity);
    assertEquals(preserved, { removed: 0, freed: 0, kept: 3, bytes: 45 });

    // 14-day maxAge + 25-byte cap removes aged item (pruning CHAT_A/101 & CHAT_A)
    // and oldest within-age item (pruning CHAT_B/201), keeping freshItem (20B)
    // while ignoring active .tmp- staging files.
    const swept = await sweepAlbumMedia(dir, NOW, 14 * DAY, 25);
    assertEquals(swept, { removed: 2, freed: 25, kept: 1, bytes: 20 });
    assertEquals((await Deno.stat(tmpStaging)).size, 100);

    await assertRejects(() => Deno.stat(agedFile), Deno.errors.NotFound);
    await assertRejects(
      () => Deno.stat(`${dir}/${CHAT_A}`),
      Deno.errors.NotFound,
    );
    await assertRejects(() => Deno.stat(oldWithinAge), Deno.errors.NotFound);
    await assertRejects(
      () => Deno.stat(`${dir}/${CHAT_B}/201`),
      Deno.errors.NotFound,
    );
    assertEquals((await Deno.stat(freshItem)).size, 20);
    assertEquals((await Deno.stat(`${outside}/secret`)).size, 32);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
    await Deno.remove(outside, { recursive: true }).catch(() => {});
  }
});
