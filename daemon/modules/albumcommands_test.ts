import { assertEquals } from "@std/assert";
import type { Client } from "@evex/linejs";
import { type AlbumCommandDeps, handleAlbumCommand } from "./albumcommands.ts";

function fakeDeps(
  overrides: Partial<AlbumCommandDeps> = {},
): AlbumCommandDeps {
  return {
    owner: {} as Client,
    generation: 1,
    isChatMid: (mid) => /^[ucr][0-9a-f]{32}$/.test(mid),
    sessionIsCurrent: () => true,
    listChatAlbums: () => Promise.resolve({ albums: [] }),
    listAlbumPhotos: () => Promise.resolve({ photos: [] }),
    cacheAlbumPhoto: () => Promise.resolve({ path: "/cached/photo.jpg" }),
    refusalText: (e) => e instanceof Error ? e.message : String(e),
    ...overrides,
  };
}

const CHAT = "c" + "a".repeat(32);

Deno.test("album handler ignores unrelated commands", async () => {
  assertEquals(await handleAlbumCommand({ cmd: "ping" }, fakeDeps()), null);
});

Deno.test("album handler validates chat mid and cursor length", async () => {
  assertEquals(
    await handleAlbumCommand({ cmd: "albumsList", chat: "" }, fakeDeps()),
    { ok: false, error: "沒有指定是哪一間聊天室" },
  );
  assertEquals(
    await handleAlbumCommand({ cmd: "albumsList", chat: "bad" }, fakeDeps()),
    { ok: false, error: "不支援的聊天室" },
  );
  assertEquals(
    await handleAlbumCommand({
      cmd: "albumsList",
      chat: CHAT,
      cursor: "x".repeat(513),
    }, fakeDeps()),
    { ok: false, error: "無效的分頁游標" },
  );
});

Deno.test("album handler returns albums, photos, and checks session currency", async () => {
  const listRes = await handleAlbumCommand(
    {
      cmd: "albumsList",
      chat: CHAT,
      refresh: true,
    },
    fakeDeps({
      listChatAlbums: () =>
        Promise.resolve({
          albums: [{ id: "1" }],
          hasMore: true,
          nextCursor: "cur-2",
        }),
    }),
  );
  assertEquals(listRes, {
    ok: true,
    data: { albums: [{ id: "1" }], hasMore: true, nextCursor: "cur-2" },
  });

  const stale = await handleAlbumCommand({
    cmd: "albumPhoto",
    chat: CHAT,
    albumId: "1",
    oid: "o1",
    sid: "v",
  }, fakeDeps({ sessionIsCurrent: () => false }));
  assertEquals(stale, { ok: false, error: "尚未登入" });
});
