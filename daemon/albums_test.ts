import { assertEquals, assertRejects } from "@std/assert";
import type { Client } from "@evex/linejs";
import {
  albumPhotoCachePath,
  cacheAlbumPhoto,
  clearAlbumCache,
  listAlbumPhotos,
  listChatAlbums,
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
    assertEquals(albumsA.map((a) => [a.albumId, a.title]), [
      ["3", "Newer"],
      ["1", "Older"],
    ]);

    // Warm cache within TTL skips Moa calls.
    const cachedB = await listChatAlbums(owner, 0, CHAT_B, {
      now: () => clock + 1_000,
    });
    assertEquals(albumCalls, 3);
    assertEquals(cachedB.map((a) => a.albumId), ["2"]);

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
