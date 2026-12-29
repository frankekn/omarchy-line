// Browser-independent protocol, text, storage and connection tests.
import {
  assert,
  assertEquals,
  assertMatch,
  assertRejects,
  assertThrows,
} from "@std/assert";
import {
  acceptEvent,
  applyChatPush,
  applyChatState,
  applyEvent,
  firstUnreadIndex,
  groupChats,
  mergeHistory,
  mergeMessage,
  quoteExcerpt,
  reconcilePending,
  resetBoot,
  trimHistory,
  visibleChats,
} from "./public/js/protocol.js";
import { avatarInitial, isEmojiOnly, splitText } from "./public/js/text.js";
import { createDraftStore } from "./public/js/drafts.js";
import { createConnection } from "./public/js/connection.js";
import { createSyncEngine } from "./public/js/sync-engine.js";
import { createModel } from "./public/js/model.js";
import { makeRegistry } from "./public/js/registry.js";
import { probeImageRetry } from "./public/js/dom.js";
import {
  createTranslator,
  isEnglish,
  wireErrorFormatter,
} from "./public/js/i18n.js";
import { mediaKind, sizeRefusal } from "./public/js/media-kind.js";
import { uploadName } from "./files.ts";
import * as daemonMediaRules from "../modules/media-rules.ts";
import type { MediaKind } from "../modules/media-rules.ts";
import { planKeyChanges } from "./public/js/keyed.js";
import { createChatController } from "./public/js/controller-chat.js";
import { createStateController } from "./public/js/controller-state.js";
import { createLoginView } from "./public/js/view-login.js";
import { createMediaView, stickerShopUrl } from "./public/js/view-media.js";
import { statusRows, statusTime } from "./public/js/view-status.js";
import { createSendController } from "./public/js/controller-send.js";
import { createUploadController } from "./public/js/controller-upload.js";
import { createStickersController } from "./public/js/controller-stickers.js";
import { createComposerController } from "./public/js/controller-composer.js";
import {
  createLocalCache,
  MAX_CACHED_CHATS,
  MAX_CACHED_MESSAGES,
} from "./public/js/local-cache.js";
import { fileUrl } from "./public/js/dom.js";
import { PREVIEW_CACHE_MAX, putPreview } from "./public/js/preview-cache.js";
import { makeHistoryCache } from "./public/js/history-cache.js";
import { makeHistoryStore } from "./public/js/history-store.js";
import { shouldAutoFocusComposer } from "./public/js/view-composer.js";
import { createDebugLog } from "./public/js/debug-log.js";
import { createLogsView } from "./public/js/view-logs.js";
import {
  sanitizeLogData,
  sanitizeLogText,
  sanitizeScope,
} from "../modules/debuglog.ts";
import { mediaSignatureFor } from "./public/js/view-messages.js";
import { updateAppBadge } from "./public/js/view-switcher.js";
import {
  askWorkerToClose,
  createNotificationReconciler,
  readFrames,
} from "./public/js/notifications.js";
import {
  COMPRESS_MIN_BYTES,
  compressPhoto,
  isCompressiblePhoto,
  jpegFileName,
  scaledDimensions,
  shouldCompressPhoto,
} from "./public/js/image-compress.js";

// Opening a chat pushes one history entry (controller-chat.js); Deno has no
// history, so these tests get just enough of one.
const fakeHistory = {
  state: null as unknown,
  pushState(state: unknown) {
    this.state = state;
  },
  back() {},
};
(globalThis as { history?: typeof fakeHistory }).history ??= fakeHistory;

Deno.test("history trimming keeps a continuous suffix and pending sends", () => {
  const rows = [
    { id: "1" },
    { id: "pending-a", pending: true },
    { id: "2" },
    { id: "pending-b", pending: true, status: "sent" },
    { id: "3" },
    { id: "4" },
    { id: "5" },
  ];
  const result = trimHistory(rows, 3, new Set());
  assertEquals(result.map((row) => row.id), [
    "pending-a",
    "pending-b",
    "3",
    "4",
    "5",
  ]);
  assertEquals(result.find((row) => !row.pending)?.id, "3");
  assertEquals(trimHistory(rows, 5, new Set()), rows);
  assert(trimHistory(rows, 5, new Set()) === rows);
});

Deno.test("history trimming defers at protected older rows", () => {
  const rows = [
    { id: "1" },
    { id: "2" },
    { id: "3" },
    { id: "4" },
    { id: "5" },
  ];
  // An unread divider, focus, selection or media can protect the same id.
  for (const protectedId of ["1", "2"]) {
    assert(trimHistory(rows, 2, new Set([protectedId])) === rows);
  }
  // A newer protected row is retained outside the ordinary-row limit.
  assertEquals(
    trimHistory(rows, 2, new Set(["5"])).map((row) => row.id),
    ["3", "4", "5"],
  );
  const withoutCursor = [{ id: "" }, ...rows];
  assert(trimHistory(withoutCursor, 2, new Set()) === withoutCursor);
  const notInCursorOrder = [rows[1], rows[0], ...rows.slice(2)];
  assert(trimHistory(notInCursorOrder, 2, new Set()) === notInCursorOrder);
  const nonNumericId = [{ id: "unknown" }, ...rows];
  assert(trimHistory(nonNumericId, 2, new Set()) === nonNumericId);
});

Deno.test("history trimming limits each batch and preserves a protected boundary", () => {
  const rows = [
    { id: "1" },
    { id: "pending", pending: true },
    ...Array.from({ length: 9 }, (_, i) => ({ id: String(i + 2) })),
  ];
  const first = trimHistory(rows, 3, new Set(["3"]), 2);
  assertEquals(first.map((row) => row.id), [
    "pending",
    "3",
    "4",
    "5",
    "6",
    "7",
    "8",
    "9",
    "10",
  ]);
  assert(trimHistory(first, 3, new Set(["3"]), 2) === first);
  const second = trimHistory(first, 3, new Set(), 2);
  assertEquals(second.map((row) => row.id), [
    "pending",
    "5",
    "6",
    "7",
    "8",
    "9",
    "10",
  ]);
});

Deno.test("preview cache caps entries, protects visible images and retries later", () => {
  const cache = new Map<string, string>();
  for (let i = 0; i < 2000; i++) {
    assertEquals(putPreview(cache, `id-${i}`, `path-${i}`, new Set()), true);
  }
  assertEquals(
    putPreview(cache, "new", "", new Set(["id-0", "id-1999"])),
    true,
  );
  assertEquals(cache.size, 2000);
  assertEquals(cache.has("id-0"), true);
  assertEquals(cache.has("id-1"), false);
  assertEquals(cache.get("new"), "");
  const before = [...cache];
  assertEquals(
    putPreview(cache, "blocked", "path", new Set(cache.keys())),
    false,
  );
  assertEquals([...cache], before);
  assertEquals(
    putPreview(cache, "id-0", "updated", new Set(cache.keys())),
    true,
  );
  assertEquals(cache.size, 2000);
  assertEquals(cache.get("id-0"), "updated");
  assertEquals(putPreview(cache, "blocked", "path", new Set(["id-0"])), true);
  assertEquals(cache.size, 2000);
  assertEquals(cache.get("blocked"), "path");
  assertEquals(cache.get("id-0"), "updated");
});

Deno.test("keyed changes keep the largest ordered set of existing rows", () => {
  const examples = [
    {
      before: [],
      after: ["a", "b"],
      added: ["a", "b"],
      removed: [],
      moved: [],
    },
    {
      before: ["a", "b"],
      after: ["x", "a", "b"],
      added: ["x"],
      removed: [],
      moved: [],
    },
    {
      before: ["a", "b", "c"],
      after: ["b", "c", "a"],
      added: [],
      removed: [],
      moved: ["a"],
    },
    {
      before: ["a", "b", "c"],
      after: ["c", "x", "a"],
      added: ["x"],
      removed: ["b"],
      moved: ["c"],
    },
    {
      before: ["local", "b"],
      after: ["sent", "b"],
      added: ["sent"],
      removed: ["local"],
      moved: [],
    },
    {
      before: ["a", "b"],
      after: [],
      added: [],
      removed: ["a", "b"],
      moved: [],
    },
  ];
  for (const { before, after, added, removed, moved } of examples) {
    const plan = planKeyChanges(before, after);
    assertEquals(plan, { removed, added, moved });
    const nodes = before.filter((key) => !removed.includes(key));
    const placements = new Set([...added, ...moved]);
    for (let i = after.length - 1; i >= 0; i--) {
      if (!placements.has(after[i])) continue;
      const at = nodes.indexOf(after[i]);
      if (at >= 0) nodes.splice(at, 1);
      const next = i + 1 < after.length
        ? nodes.indexOf(after[i + 1])
        : nodes.length;
      nodes.splice(next, 0, after[i]);
    }
    assertEquals(nodes, after);
  }
});

Deno.test("keyed plans produce every short insertion, removal and reorder", () => {
  function sequences(remaining: string[], prefix: string[] = []): string[][] {
    return [
      prefix,
      ...remaining.flatMap((key, index) =>
        sequences(remaining.filter((_, i) => i !== index), [...prefix, key])
      ),
    ];
  }
  const cases = sequences(["a", "b", "c", "d"]);
  for (const before of cases) {
    for (const after of cases) {
      const { removed, added, moved } = planKeyChanges(before, after);
      const nodes = before.filter((key) => !removed.includes(key));
      const placements = new Set([...added, ...moved]);
      for (let i = after.length - 1; i >= 0; i--) {
        if (!placements.has(after[i])) continue;
        const at = nodes.indexOf(after[i]);
        if (at >= 0) nodes.splice(at, 1);
        const next = i + 1 < after.length
          ? nodes.indexOf(after[i + 1])
          : nodes.length;
        nodes.splice(next, 0, after[i]);
      }
      assertEquals(nodes, after, `${before.join(",")} -> ${after.join(",")}`);
    }
  }
});

Deno.test("browser media classification and refusals match daemon blocks", () => {
  const daemon = daemonMediaRules;
  const bytes = (text: string) => new TextEncoder().encode(text);
  const signatures = [
    new Uint8Array(),
    new Uint8Array([0xff, 0xd8, 0xff]),
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]),
    bytes("GIF87a"),
    bytes("GIF89a"),
    bytes("RIFF....WEBP"),
    bytes("RIFF....AVI "),
    bytes("RIFF....WAVE"),
    new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]),
    bytes("....ftyp"),
    bytes("....ftypiso"),
    ...Array.from(
      new Set([
        ...daemon.IMAGE_BRANDS,
        ...daemon.AUDIO_BRANDS,
        "heic",
        "heix",
        "hevc",
        "hevx",
        "heim",
        "heis",
        "mif1",
        "msf1",
        "avif",
        "avis",
        "M4A ",
        "M4B ",
        "M4P ",
        "F4A ",
        "F4B ",
        "isom",
        "mp42",
        "avc1",
        "qt  ",
        "3gp4",
      ]),
    ).map((brand) => bytes(`....ftyp${brand}`)),
  ];
  const names = [
    ...Array.from(
      new Set([
        ...Object.keys(daemon.KIND_BY_EXT),
        "jpg",
        "jpeg",
        "png",
        "webp",
        "heic",
        "heif",
        "avif",
        "gif",
        "mp4",
        "m4v",
        "mov",
        "webm",
        "mkv",
        "avi",
      ]),
    ).flatMap((extension) => [
      `picked.${extension}`,
      `picked.${extension.toUpperCase()}`,
    ]),
    "picked.pdf",
    "README",
    ".hidden",
    "dir/shot.png",
    "dir\\clip.mp4",
    " padded.JPG ",
    `${"a".repeat(200)}.png`,
    `${"照".repeat(90)}.png`,
    `${"😀".repeat(60)}.mp4`,
    `a.${"b".repeat(300)}.gif`,
    `a.png${"b".repeat(300)}`,
    ".",
    "..",
    "",
  ];
  for (const name of names) {
    for (const head of signatures) {
      assertEquals(
        mediaKind(name, head),
        daemon.mediaKindOf(uploadName(name || "image.png"), head),
        `${JSON.stringify(name)} with ${Array.from(head).join(",")}`,
      );
    }
  }

  const zh = createTranslator("zh-TW"), en = createTranslator("en-US");
  for (const kind of ["image", "gif", "video", "file"] as MediaKind[]) {
    const cap = daemon.SEND_MAX_BYTES[kind];
    for (const size of [0, cap - 1, cap, cap + 1, 2 * 1024 ** 3]) {
      const key = sizeRefusal(kind, size);
      assertEquals(
        key ? zh(key) : null,
        daemon.sizeRefusalText(kind, size),
        `${kind} ${size}`,
      );
      if (key) {
        assertEquals(
          en(key),
          kind === "video"
            ? "Video too large (over 1 GB)"
            : kind === "file"
            ? "File too large (over 1 GB)"
            : "Image too large (over 20 MB)",
        );
      }
    }
  }
});

Deno.test("upload kind and limits follow magic before extension", () => {
  const bytes = (s: string) => new TextEncoder().encode(s);
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]);
  assertEquals(mediaKind("photo.txt", png), "image");
  assertEquals(mediaKind("photo.jpg", bytes("....ftypmp42")), "video");
  assertEquals(mediaKind("x.mov", bytes("....ftypM4A ")), "file");
  assertEquals(mediaKind("x.mp4", bytes("....ftypheic")), "image");
  assertEquals(mediaKind("x.dat", bytes("GIF89a")), "gif");
  assertEquals(mediaKind("x.dat", bytes("RIFF....WEBP")), "image");
  assertEquals(mediaKind("x.dat", bytes("RIFF....AVI ")), "video");
  assertEquals(mediaKind("x.JPG", bytes("unknown")), "image");
  assertEquals(mediaKind("x.constructor", bytes("unknown")), "file");
  assertEquals(mediaKind("x.gif", bytes("....ftyp")), "gif");
  assertEquals(
    mediaKind("x", new Uint8Array([0x1a, 0x45, 0xdf, 0xa3])),
    "video",
  );
  assertEquals(sizeRefusal("image", 20 * 1024 * 1024), "");
  assertEquals(sizeRefusal("gif", 20 * 1024 * 1024 + 1), "imageTooLarge");
  assertEquals(sizeRefusal("video", 1024 ** 3 + 1), "videoTooLarge");
  assertEquals(sizeRefusal("file", 1024 ** 3 + 1), "fileTooLarge");
});

Deno.test("unread position counts only incoming messages", () => {
  const rows = [
    { id: "1", from: "peer" },
    { id: "2", from: "me" },
    { id: "3", from: "peer", contentType: "CHATEVENT" },
    { id: "4", from: "peer", pending: true },
    { id: "5", from: "other" },
    { id: "6", from: "peer", contentType: "POSTNOTIFICATION" },
  ];
  assertEquals(firstUnreadIndex(rows, 1, "me"), 4);
  assertEquals(firstUnreadIndex(rows, 2, "me"), 0);
  assertEquals(firstUnreadIndex(rows, 3, "me"), -1);
  assertEquals(firstUnreadIndex(rows, 0, "me"), -1);
  assertEquals(firstUnreadIndex(null, 1, "me"), -1);
});

Deno.test("chat search uses the displayed name, sender and preview", () => {
  const chats = [
    { mid: "first-id", name: "Alice", lastFrom: "Bob", lastText: "Hello" },
    { mid: "fallback-id", lastText: "Other" },
    { mid: "hidden", name: "Alice", hidden: true, unread: 2 },
  ];
  const ids = (query: string) =>
    visibleChats(chats, query).map((chat: { mid: string }) => chat.mid);
  assertEquals(ids(" bob "), ["first-id"]);
  assertEquals(ids("HELLO"), ["first-id"]);
  assertEquals(ids("fallback-id"), ["fallback-id"]);
  assertEquals(ids("first-id"), []);
  assertEquals(ids("alice"), ["first-id", "hidden"]);
});

Deno.test("short cached history pages do not end pagination", async () => {
  type Row = { id: string; from: string; time: number };
  const model: Omit<ReturnType<typeof createModel>, "messages"> & {
    messages: Row[];
  } = { ...createModel(), messages: [] };
  model.account = "me";
  model.active = "c";
  const pages: Row[][] = [
    Array.from({ length: 5 }, (_, i) => ({
      id: String(100 + i),
      from: "peer",
      time: 100 + i,
    })),
    [{ id: "99", from: "peer", time: 99 }],
    [{ id: "98", from: "peer", time: 98 }],
    [],
  ];
  const cursors: string[] = [];
  const ctx = {
    model,
    command: (_cmd: string, request: { before?: string }) => {
      cursors.push(request.before || "");
      return Promise.resolve(pages.shift() || []);
    },
    reconcilePending: () => {},
    renderMessages: () => {},
    loadCachedHistory: () => Promise.resolve(null),
    saveCachedHistory: () => Promise.resolve(),
  };
  const chat = createChatController(ctx);
  await chat.loadHistory("c", false);
  assertEquals(model.noOlder, false);
  await chat.loadOlder();
  assertEquals(model.noOlder, false);
  await chat.loadOlder();
  assertEquals(model.noOlder, false);
  await chat.loadOlder();
  assertEquals(model.noOlder, true);
  assertEquals(cursors, ["", "100", "99", "98"]);
  assertEquals(model.messages.map((row) => row.id), [
    "98",
    "99",
    ...Array.from({ length: 5 }, (_, i) => String(100 + i)),
  ]);
});

Deno.test("an empty initial history ends pagination", async () => {
  const model = createModel();
  model.active = "c";
  const chat = createChatController({
    model,
    command: () => Promise.resolve([]),
    reconcilePending: () => {},
    renderMessages: () => {},
    loadCachedHistory: () => Promise.resolve(null),
    saveCachedHistory: () => Promise.resolve(),
  });
  await chat.loadHistory("c", false);
  assertEquals(model.noOlder, true);
});

Deno.test("an older page must advance its cursor and can resume with new data", async () => {
  type Row = { id: string; from: string; time: number };
  const model: Omit<ReturnType<typeof createModel>, "messages"> & {
    messages: Row[];
  } = { ...createModel(), messages: [{ id: "701", from: "peer", time: 1000 }] };
  model.account = "me";
  model.active = "c";
  const pages: Row[][] = [
    [{ id: "700", from: "peer", time: 2000 }],
    [{ id: "698", from: "peer", time: 400 }],
  ];
  const cursors: string[] = [];
  const chat = createChatController({
    model,
    command: (_cmd: string, request: { before?: string }) => {
      cursors.push(request.before || "");
      return Promise.resolve(pages.shift() || []);
    },
    reconcilePending: () => {},
    renderMessages: () => {},
    loadCachedHistory: () => Promise.resolve(null),
    saveCachedHistory: () => Promise.resolve(),
  });
  await chat.loadOlder();
  assertEquals(model.messages.map((row) => row.id), ["701", "700"]);
  assertEquals(model.noOlder, true);
  await chat.loadOlder();
  assertEquals(cursors, ["701"]);
  model.messages = mergeMessage(
    model.messages,
    { id: "699", from: "peer", time: 500 },
    "me",
  );
  chat.refreshOlderAvailability();
  assertEquals(model.noOlder, false);
  await chat.loadOlder();
  assertEquals(cursors, ["701", "699"]);
  assertEquals(model.messages[0].id, "698");
  assertEquals(model.noOlder, false);
});

Deno.test("an overlapping older page stops until a history refresh", async () => {
  type Row = { id: string; from: string; time: number };
  const model: Omit<ReturnType<typeof createModel>, "messages"> & {
    messages: Row[];
  } = { ...createModel(), messages: [{ id: "2", from: "peer", time: 2 }] };
  model.account = "me";
  model.active = "c";
  const pages: Row[][] = [
    [{ id: "2", from: "peer", time: 2 }],
    [{ id: "2", from: "peer", time: 2 }],
    [{ id: "1", from: "peer", time: 1 }],
  ];
  const cursors: string[] = [];
  const chat = createChatController({
    model,
    command: (_cmd: string, request: { before?: string }) => {
      cursors.push(request.before || "");
      return Promise.resolve(pages.shift() || []);
    },
    reconcilePending: () => {},
    renderMessages: () => {},
    loadCachedHistory: () => Promise.resolve(null),
    saveCachedHistory: () => Promise.resolve(),
  });
  await chat.loadOlder();
  assertEquals(model.noOlder, true);
  await chat.loadOlder();
  assertEquals(cursors, ["2"]);
  await chat.loadHistory("c", false);
  assertEquals(model.noOlder, false);
  await chat.loadOlder();
  assertEquals(cursors, ["2", "", "2"]);
  assertEquals(model.messages.map((row) => row.id), ["1", "2"]);
  assertEquals(model.noOlder, false);
});

Deno.test("events received during an older page update that page too", async () => {
  type Row = { id: string; from: string; text: string; unsent?: boolean };
  const model: Omit<ReturnType<typeof createModel>, "messages"> & {
    messages: Row[];
  } = { ...createModel(), messages: [] };
  model.account = "me";
  model.active = "c";
  model.boot = "boot";
  model.messages = [{ id: "500", from: "peer", text: "existing" }];
  let resolvePage: (rows: object[]) => void = () => {};
  const ctx = {
    model,
    command: () => new Promise<object[]>((resolve) => resolvePage = resolve),
    reconcilePending: () => {},
    renderMessages: () => {},
    canAutoRead: () => false,
    applyEvent: (event: object, render: boolean) =>
      state.applyEvent(event, render),
    cacheHistoryEvent: () => {},
    loadCachedHistory: () => Promise.resolve(null),
    saveCachedHistory: () => Promise.resolve(),
    loadCachedSnapshot: () => Promise.resolve(null),
    saveCachedSnapshot: () => Promise.resolve(),
    clearAccountCache: () => Promise.resolve(),
    clearAllLocalCache: () => Promise.resolve(),
    clearMediaCache: () => Promise.resolve(),
  };
  const state = createStateController(ctx);
  const chat = createChatController(ctx);
  const loading = chat.loadOlder();
  state.onFrame({
    boot: "boot",
    event: { seq: 1, kind: "unsend", chat: "c", messageId: "499" },
  });
  state.onFrame({
    boot: "boot",
    event: {
      seq: 2,
      kind: "edit",
      chat: "c",
      message: { id: "500", from: "peer", text: "edited" },
    },
  });
  assertEquals(model.messages[0].text, "edited", "live changes stay immediate");
  resolvePage([{ id: "499", from: "peer", text: "revoked" }]);
  await loading;
  const older = model.messages.find((m: { id: string }) => m.id === "499");
  assertEquals(older?.unsent, true);
  assertEquals(older?.text, "");
  assertEquals(model.historyEvents, []);
});

Deno.test("replacement history retains older-page events without duplicate reads", async () => {
  type Row = { id: string; from: string; text: string; unsent?: boolean };
  const model: Omit<ReturnType<typeof createModel>, "messages"> & {
    messages: Row[];
  } = { ...createModel(), messages: [] };
  model.account = "me";
  model.active = "c";
  model.boot = "boot";
  model.messages = [{ id: "500", from: "peer", text: "original" }];
  const requests: ((rows: Row[]) => void)[] = [];
  let reads = 0;
  const ctx = {
    model,
    command: (cmd: string) => {
      if (cmd === "markRead") {
        reads++;
        return Promise.resolve([]);
      }
      return new Promise<Row[]>((resolve) => requests.push(resolve));
    },
    reconcilePending: () => {},
    renderMessages: () => {},
    displayError: (error: Error) => {
      throw error;
    },
    canAutoRead: () => true,
    messageSound: () => {},
    applyEvent: (event: object, render: boolean) =>
      state.applyEvent(event, render),
    cacheHistoryEvent: () => {},
    loadCachedHistory: () => Promise.resolve(null),
    saveCachedHistory: () => Promise.resolve(),
    loadCachedSnapshot: () => Promise.resolve(null),
    saveCachedSnapshot: () => Promise.resolve(),
    clearAccountCache: () => Promise.resolve(),
    clearAllLocalCache: () => Promise.resolve(),
    clearMediaCache: () => Promise.resolve(),
  };
  const state = createStateController(ctx), chat = createChatController(ctx);
  const older = chat.loadOlder();
  state.onFrame({
    boot: "boot",
    event: { seq: 1, kind: "unsend", chat: "c", messageId: "500" },
  });
  state.onFrame({
    boot: "boot",
    event: {
      seq: 2,
      kind: "message",
      chat: "c",
      message: { id: "501", from: "peer", text: "before sync" },
    },
  });
  assertEquals(reads, 1);
  const firstRefresh = chat.loadHistory("c", false, true);
  state.onFrame({
    boot: "boot",
    event: {
      seq: 3,
      kind: "message",
      chat: "c",
      message: { id: "502", from: "peer", text: "during sync" },
    },
  });
  const secondRefresh = chat.loadHistory("c", false, true);
  assertEquals(requests.length, 3);
  requests[1]([{ id: "stale", from: "peer", text: "stale refresh" }]);
  await firstRefresh;
  requests[2]([{ id: "500", from: "peer", text: "original" }]);
  await secondRefresh;
  assertEquals(model.messages.find((row) => row.id === "500")?.unsent, true);
  assertEquals(model.messages.filter((row) => row.id === "501").length, 1);
  assertEquals(model.messages.filter((row) => row.id === "502").length, 1);
  assertEquals(reads, 2);
  requests[0]([{ id: "499", from: "peer", text: "stale older" }]);
  await older;
  assertEquals(model.messages.some((row) => row.id === "499"), false);
  assertEquals(model.messages.some((row) => row.id === "stale"), false);
  assertEquals(model.historyEvents, []);
});

Deno.test("a reopened chat ignores an older members response", async () => {
  const model = createModel();
  model.account = "me";
  const responses: ((rows: object[]) => void)[] = [];
  const ctx = {
    model,
    command: (cmd: string) =>
      cmd === "members"
        ? new Promise<object[]>((resolve) => responses.push(resolve))
        : Promise.resolve([]),
    saveComposer: () => {},
    closeStickerPicker: () => {},
    showChat: () => {},
    reportFocus: () => {},
    restoreComposer: () => {},
    renderActiveHeader: () => {},
    renderChats: () => {},
    renderMessages: () => {},
    focusComposer: () => {},
    updateMentionPicker: () => {},
    reconcilePending: () => {},
    displayError: () => {},
    canAutoRead: () => true,
    loadCachedHistory: () => Promise.resolve(null),
    saveCachedHistory: () => Promise.resolve(),
  };
  const chat = createChatController(ctx);
  chat.openChat("c1");
  chat.openChat("u2");
  chat.openChat("c1");
  assertEquals(responses.length, 2);
  responses[1]([{ mid: "new", name: "New" }]);
  await Promise.resolve();
  responses[0]([{ mid: "old", name: "Old" }]);
  await Promise.resolve();
  assertEquals(model.members, [{ mid: "new", name: "New" }]);
});

Deno.test("previews persist across chat switches within an account and clear on closeChat", async () => {
  const model = createModel();
  model.account = "me";
  const replies: ((data: { path: string }) => void)[] = [];
  const updatedRows: string[] = [];
  const ctx = {
    model,
    command: (cmd: string) =>
      cmd === "preview"
        ? new Promise<{ path: string }>((resolve) => replies.push(resolve))
        : Promise.resolve([]),
    canAutoRead: () => false,
    autoReadEnabled: () => true,
    saveComposer: () => {},
    closeStickerPicker: () => {},
    setMentionOpen: () => {},
    hideChat: () => {},
    showChat: () => {},
    reportFocus: () => {},
    restoreComposer: () => {},
    renderActiveHeader: () => {},
    renderChats: () => {},
    renderMessages: () => {},
    updatePreviewRow: (id: string) => updatedRows.push(id),
    focusComposer: () => {},
    updateMentionPicker: () => {},
    reconcilePending: () => {},
    displayError: () => {},
    loadCachedHistory: () => Promise.resolve(null),
    saveCachedHistory: () => Promise.resolve(),
  };
  const chat = createChatController(ctx);
  chat.openChat("c1");
  chat.requestPreview("same-id", "c1");
  chat.openChat("c2");
  chat.openChat("c1");
  // Same account switching back reuses in-flight request instead of duplicating RPC.
  chat.requestPreview("same-id", "c1");
  assertEquals(replies.length, 1);
  replies[0]({ path: "cached-thumb" });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(model.previews.get("same-id"), "cached-thumb");
  assertEquals(model.previewPending.has("same-id"), false);
  assertEquals(updatedRows, ["same-id"]);

  // Switching away to c2 and back keeps the cached preview across chats.
  chat.openChat("c2");
  assertEquals(model.previews.get("same-id"), "cached-thumb");

  // Failed preview ("") is kept while viewing the chat, pruned on openChat() so reopen retries.
  const chatReplies: Array<{
    resolve: (d: { path: string }) => void;
    reject: (e: Error) => void;
  }> = [];
  const chat2 = createChatController({
    ...ctx,
    command: (cmd: string) =>
      cmd === "preview"
        ? new Promise<{ path: string }>((resolve, reject) =>
          chatReplies.push({ resolve, reject })
        )
        : Promise.resolve([]),
  });
  chat2.openChat("c1");
  chat2.requestPreview("transient-fail", "c1");
  chatReplies[0].reject(new Error("transient network error"));
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(model.previews.get("transient-fail"), "");
  // Same open session does not loop, but switching away and reopening clears "" so it retries.
  chat2.openChat("c2");
  chat2.openChat("c1");
  chat2.requestPreview("transient-fail", "c1");
  assertEquals(chatReplies.length, 2);
  chatReplies[1].resolve({ path: "recovered-thumb" });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(model.previews.get("transient-fail"), "recovered-thumb");

  // A note can finish failing after the reader has already switched chats.
  Object.assign(model, {
    messages: [{ id: "note", postEvent: { kind: "note", text: "" } }],
  });
  const now = Date.now;
  const start = now();
  try {
    Date.now = () => start;
    chat2.requestPreview("note", "c1");
    chat2.openChat("c2");
    chatReplies[2].reject(new Error("preview unavailable"));
    await Promise.resolve();
    await Promise.resolve();
    chat2.openChat("c1");
    chat2.requestPreview("note", "c1");
    assertEquals(chatReplies.length, 3);
    Date.now = () => start + 300_001;
    chat2.openChat("c2");
    chat2.openChat("c1");
    chat2.requestPreview("note", "c1");
    assertEquals(chatReplies.length, 4);
    chatReplies[3].resolve({ path: "recovered-note" });
    await Promise.resolve();
    assertEquals(model.previews.get("note"), "recovered-note");
  } finally {
    Date.now = now;
  }

  // closeChat() (logout / account switch) clears caches and ignores stale in-flight replies.
  chat.requestPreview("inflight-before-logout", "c2");
  assertEquals(replies.length, 2);
  chat.closeChat();
  assertEquals(model.previews.size, 0);
  model.account = "other";
  chat.openChat("c2");
  chat.requestPreview("inflight-before-logout", "c2");
  assertEquals(replies.length, 3);
  replies[1]({ path: "stale-old-account" });
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(model.previews.has("inflight-before-logout"), false);
  assertEquals(model.previewPending.has("inflight-before-logout"), true);
  replies[2]({ path: "fresh-other-account" });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(
    model.previews.get("inflight-before-logout"),
    "fresh-other-account",
  );
  assertEquals(model.previewPending.has("inflight-before-logout"), false);

  // Evicting an older preview during requestPreview notifies updatePreviewRow for the evicted victim too,
  // and a late reply for a non-active chat still protects active chat's visible previews and notifies victims.
  model.previews.clear();
  model.previews.set("visible-preview", "p-visible");
  model.previews.set("old-preview", "p-old");
  for (let i = 0; i < PREVIEW_CACHE_MAX - 2; i++) {
    model.previews.set(`cached-${i}`, "p-cached");
  }
  const evictUpdates: string[] = [];
  const pendingPreviewReply = Promise.resolve({ path: "p-new" });
  const evictChat = createChatController({
    ...ctx,
    command: () => pendingPreviewReply,
    visiblePreviewIds: () => new Set(["visible-preview"]),
    updatePreviewRow: (id: string) => evictUpdates.push(id),
    deferPreview: () => {},
  });
  evictChat.openChat("c1");
  evictChat.requestPreview("new-preview", "c1");
  await pendingPreviewReply;
  await Promise.resolve();
  assertEquals(model.previews.has("old-preview"), false);
  assertEquals(evictUpdates, ["old-preview", "new-preview"]);

  const bgUpdates: string[] = [];
  let resolveBgPreview!: (data: { path: string }) => void;
  const bgPreviewCmd = new Promise<{ path: string }>((r) =>
    resolveBgPreview = r
  );
  const bgChat = createChatController({
    ...ctx,
    command: () => bgPreviewCmd,
    visiblePreviewIds: () => new Set(["visible-preview"]),
    updatePreviewRow: (id: string) => bgUpdates.push(id),
    deferPreview: () => {},
  });
  bgChat.openChat("c2");
  bgChat.requestPreview("bg-new-preview", "c2");
  bgChat.openChat("c1");
  resolveBgPreview({ path: "p-bg-new" });
  await bgPreviewCmd;
  await Promise.resolve();
  assertEquals(model.previews.has("visible-preview"), true);
  assertEquals(model.previews.has("cached-0"), false);
  assertEquals(bgUpdates, ["cached-0"]);

  // Evicted-on-disk preview (404 / error) invalidates cached path + mediaPath and re-fetches once cleanly.
  const retryModel = createModel();
  retryModel.account = "me";
  retryModel.active = "c1";
  retryModel.messages = [{
    id: "swept-id",
    from: "peer",
    time: 10,
    mediaPath: "/media/swept-preview",
  }] as unknown as typeof retryModel.messages;
  retryModel.previews.set("swept-id", "/media/swept-preview");
  const retryCmds: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const retryUpdates: string[] = [];
  let retryReply = { path: "/media/restored-preview" };
  let lastCmd: Promise<unknown> = Promise.resolve();
  const retryChat = createChatController({
    ...ctx,
    model: retryModel,
    command: (cmd: string, args: Record<string, unknown> = {}) => {
      retryCmds.push({ cmd, args });
      lastCmd = Promise.resolve(retryReply);
      return lastCmd;
    },
    visiblePreviewIds: () => new Set(),
    updatePreviewRow: (id: string) => retryUpdates.push(id),
    deferPreview: () => {},
  });
  retryChat.requestPreview("swept-id", "c1", "/media/swept-preview");
  assertEquals(
    (retryModel.messages[0] as { mediaPath?: string }).mediaPath,
    "",
  );
  assertEquals(retryUpdates, ["swept-id"]);
  await lastCmd;
  await new Promise((r) => setTimeout(r, 0));
  assertEquals(retryCmds, [{
    cmd: "preview",
    args: { chat: "c1", messageId: "swept-id", invalidate: true },
  }]);
  assertEquals(retryModel.previews.get("swept-id"), "/media/restored-preview");

  // A second error for the same message marks it failed and stops retrying (no infinite loop).
  retryReply = { path: "/media/still-broken" };
  retryChat.requestPreview("swept-id", "c1", "/media/restored-preview");
  await new Promise((r) => setTimeout(r, 0));
  assertEquals(retryCmds.length, 1);
  assertEquals(retryModel.previews.get("swept-id"), "");
});

Deno.test("background markRead failures only write a debug line", async () => {
  const model = createModel();
  model.account = "me";
  model.active = "c";
  model.boot = "boot";
  const lines: string[] = [], original = console.debug;
  console.debug = (...values: unknown[]) => lines.push(values.join(" "));
  try {
    const ctx = {
      model,
      canAutoRead: () => true,
      messageSound: () => {},
      command: () => Promise.reject(new Error("read failure")),
      renderMessages: () => {},
      cacheHistoryEvent: () => {},
      loadCachedHistory: () => Promise.resolve(null),
      saveCachedHistory: () => Promise.resolve(),
      loadCachedSnapshot: () => Promise.resolve(null),
      saveCachedSnapshot: () => Promise.resolve(),
      clearAccountCache: () => Promise.resolve(),
      clearMediaCache: () => Promise.resolve(),
    };
    const state = createStateController(ctx), chat = createChatController(ctx);
    state.onFrame({
      boot: "boot",
      event: {
        seq: 1,
        kind: "message",
        chat: "c",
        message: { id: "1", from: "peer", text: "hello" },
      },
    });
    await Promise.resolve();
    chat.markCurrentRead();
    await Promise.resolve();
    assertEquals(lines, ["[markRead] failed", "[markRead] failed"]);
  } finally {
    console.debug = original;
  }
});

Deno.test("member errors keep the mention picker visible without matches", () => {
  const model = createModel();
  model.active = "c";
  model.membersError = "members unavailable";
  let visible = false;
  const composer = createComposerController({
    model,
    readComposer: () => ({ text: "@nobody", cursor: 7, end: 7 }),
    renderMentionChoices: () => {},
    setMentionVisibility: (value: boolean) => visible = value,
  });
  composer.updateMentionPicker();
  assertEquals(model.mentionChoices, []);
  assertEquals(visible, true);
});

Deno.test("a closed mention picker stays closed until the composer changes", () => {
  const model = createModel();
  model.active = "c";
  let state = { text: "hi @", cursor: 4, end: 4 }, visible = false;
  const composer = createComposerController({
    model,
    readComposer: () => state,
    renderMentionChoices: () => {},
    setMentionVisibility: (value: boolean) => visible = value,
  });
  composer.updateMentionPicker();
  assertEquals(visible, true);
  // Escape, another picker or send closes it; a late selectionchange or
  // member list with nothing changed must not bring it back.
  composer.setMentionOpen(false);
  composer.updateMentionPicker();
  assertEquals([visible, model.mentionOpen], [false, false]);
  // The user's own click (or typing, or a restored draft) re-evaluates.
  composer.reopenMentionPicker();
  assertEquals(visible, true);
  composer.setMentionOpen(false);
  state = { text: "hi @", cursor: 3, end: 3 };
  composer.updateMentionPicker();
  assertEquals(visible, false);
  state = { text: "hi @", cursor: 4, end: 4 };
  composer.updateMentionPicker();
  assertEquals(visible, true);
});

Deno.test("message deduplication and requestId sender boundary", () => {
  const pending = {
    id: "local",
    pending: true,
    from: "me",
    requestId: "r1",
    time: 2,
    text: "pending",
  };
  const sent = {
    id: "20",
    from: "me",
    requestId: "r1",
    time: 2,
    text: "delivered",
  };
  const other = {
    id: "21",
    from: "peer",
    requestId: "r1",
    time: 3,
    text: "other",
  };
  const withOther = mergeMessage([pending], other, "me");
  assertEquals(withOther.length, 2);
  assertEquals(reconcilePending([pending], [other], "me"), [pending]);
  const delivered = mergeMessage(withOther, sent, "me");
  assertEquals(delivered.map((m: { id: string }) => m.id), ["20", "21"]);
  assertEquals(reconcilePending([pending], [sent], "me"), []);
  const updated = applyEvent(
    delivered,
    { kind: "message", message: { ...sent, text: "updated" } },
    "me",
    1,
  );
  assertEquals(updated.length, 2);
  assertEquals(updated[0].text, "updated");
  assertEquals(sent.text, "delivered");
});
Deno.test("recalling or deleting a message drops its text from quotes", () => {
  const rows = [
    { id: "1", from: "a", text: "secret", time: 1 },
    {
      id: "2",
      from: "b",
      text: "reply",
      time: 2,
      replyTo: { id: "1", fromName: "A", text: "secret" },
    },
    {
      id: "3",
      from: "b",
      text: "other",
      time: 3,
      replyTo: { id: "2", fromName: "B", text: "reply" },
    },
  ];
  for (const kind of ["unsend", "deleteMessage"]) {
    const next = applyEvent(rows, { kind, messageId: "1" }, "me");
    assertEquals(JSON.stringify(next).includes("secret"), false, kind);
    assertEquals(next.at(-2)?.replyTo, { id: "1" });
    assertEquals(next.at(-1), rows[2]);
  }
});

Deno.test("a recalled sticker or photo leaves neither its kind nor its picture in quotes", () => {
  const sticker = "https://example.com/secret.png";
  for (
    const quote of [
      { id: "1", contentType: "STICKER", stickerUrl: sticker },
      { id: "1", fromName: "", text: "", contentType: "IMAGE" },
    ]
  ) {
    const rows = [
      {
        id: "1",
        from: "a",
        text: "",
        time: 1,
        contentType: quote.contentType,
        stickerUrl: quote.stickerUrl,
        stickerSoundUrl: "https://example.com/secret.m4a",
        stickerPackageId: "11537",
      },
      { id: "2", from: "b", text: "reply", time: 2, replyTo: quote },
    ];
    for (const kind of ["unsend", "deleteMessage"]) {
      const next = applyEvent(rows, { kind, messageId: "1" }, "me");
      assertEquals(next.at(-1)?.replyTo, { id: "1" }, kind);
      assertEquals(JSON.stringify(next).includes("secret"), false, kind);
      assertEquals(JSON.stringify(next).includes("11537"), false, kind);
    }
  }
});

Deno.test("a quote without words says what was quoted", () => {
  const t = createTranslator("zh-TW");
  const shown = (contentType?: string, text = "") =>
    quoteExcerpt({ id: "1", text, contentType }, t);
  assertEquals(
    ["IMAGE", "VIDEO", "STICKER", "AUDIO", "FILE"].map((type) => shown(type)),
    ["圖片", "影片", "貼圖", "語音訊息", "檔案"],
  );
  assertEquals(shown("NONE", "早安"), "早安");
  // Rows from before the daemon sent the kind, or a recalled original.
  assertEquals(shown(), "訊息");
  assertEquals(shown("NONE"), "訊息");
  assertEquals(shown("constructor"), "訊息");
});

Deno.test("a sticker sent while replying carries the quote, ends the reply and keeps it on Retry", async () => {
  const model = createModel();
  const quoted = {
    id: "7",
    fromName: "Ann",
    text: "",
    contentType: "STICKER",
    stickerUrl: "https://example.com/7.png",
  };
  Object.assign(model, {
    account: "me",
    active: "c1",
    connected: true,
    state: { login: { status: "ok" } },
  });
  const data = new Map<string, string>();
  const store = createDraftStore(model, {
    get length() {
      return data.size;
    },
    key: (i: number) => [...data.keys()][i] ?? null,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  });
  const settled = () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 0);
    return promise;
  };
  const sent: Record<string, unknown>[] = [];
  let bar = "unset";
  const send = createSendController({
    model,
    t: (key: string) => key,
    ...store,
    command: (cmd: string, args: Record<string, unknown>) => {
      sent.push({ cmd, ...args });
      return Promise.reject(new Error("refused"));
    },
    renderMessages() {},
    displayError() {},
    toast() {},
    focusComposer() {},
    saveComposer() {},
    updateReply: () => bar = model.reply ? "shown" : "empty",
  });
  const stickers = createStickersController({
    model,
    t: (key: string) => key,
    ...send,
    toast() {},
    stickerSent() {},
  });
  send.startReply({ ...quoted, time: 1, from: "u1" });
  assertEquals([bar, model.reply], ["shown", quoted]);
  const pack = { id: "11537", version: 7 };
  const url = "https://example.com/13.png";
  stickers.selectSticker(pack, { id: "13" }, url);
  assertEquals([bar, model.reply], ["empty", null]);
  await settled();
  const failed = store.pendingFor("c1")[0];
  assertEquals(failed.replyTo, quoted);
  assertEquals(failed.stickerPackageId, "11537");

  send.retrySend("c1", { ...failed, status: "failed" });
  await settled();
  assertEquals(sent.map((frame) => [frame.cmd, frame.replyTo]), [
    ["sendSticker", "7"],
    ["sendSticker", "7"],
  ]);
  assertEquals(store.pendingFor("c1").map((row) => row.replyTo), [quoted]);

  // The next one is not a reply any more.
  stickers.selectSticker(pack, { id: "13" }, url);
  await settled();
  assertEquals("replyTo" in sent[2], false);
});

Deno.test("one to three LINE emoji alone show large; words or a fourth do not", () => {
  const url = "https://example.com/e.png";
  const at = (...starts: number[]) =>
    starts.map((start) => ({ start, end: start + 3, url }));
  assertEquals(isEmojiOnly("(a)", [], at(0)), true);
  assertEquals(isEmojiOnly(" (a)\n(b) (c) ", [], at(1, 5, 9)), true);
  assertEquals(isEmojiOnly("(a)(b)(c)(d)", [], at(0, 3, 6, 9)), false);
  assertEquals(isEmojiOnly("(a) ok", [], at(0)), false);
  assertEquals(isEmojiOnly("(a)", [], undefined), false);
  assertEquals(isEmojiOnly("   ", [], [{ start: 0, end: 3, url: "" }]), false);
});

Deno.test("a sticker links to its pack in the reader's language, or stays plain", () => {
  const page = "https://store.line.me/stickershop/product/11537";
  assertEquals(stickerShopUrl("11537", false), `${page}/zh-Hant`);
  assertEquals(stickerShopUrl("11537", true), `${page}/en`);
  for (const id of [undefined, "", "1/../2", "javascript:1"]) {
    assertEquals(stickerShopUrl(id, true), "");
  }
});

Deno.test("a recall clears quotes in drafts and unsent replies, across chats and reloads", () => {
  const data = new Map<string, string>();
  const storage = {
    get length() {
      return data.size;
    },
    key: (i: number) => [...data.keys()][i] ?? null,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  };
  const quote = {
    id: "1",
    fromName: "Ann",
    text: "secret",
    contentType: "STICKER",
    stickerUrl: "https://example.com/secret.png",
  };
  for (const kind of ["unsend", "deleteMessage"]) {
    for (const active of ["c1", "c2"]) {
      data.clear();
      const model = createModel();
      Object.assign(model, { account: "me", active, reply: null });
      const store = createDraftStore(model, storage);
      const row = {
        id: "pending-r1",
        requestId: "r1",
        chat: "c1",
        from: "me",
        text: "my reply",
        pending: true,
        status: "failed",
        replyTo: quote,
      };
      store.writePending("c1", [row]);
      const draft = store.chatDraft("me", "c1")!;
      Object.assign(draft, { text: "typing", reply: quote });
      store.saveStorage("me", "c1");
      (model.queued as Map<string, unknown>).set("r1", row);
      if (active === "c1") Object.assign(model, { reply: quote });
      let replyDrawn = 0;
      const controller = createStateController({
        model,
        ...store,
        updateReply: () => replyDrawn++,
        cancelReply: () => Object.assign(model, { reply: null }),
        cacheHistoryEvent() {},
        canAutoRead: () => false,
        renderMessages() {},
      });
      controller.onFrame({
        event: { kind, seq: 1, chat: "c1", messageId: "1" },
        boot: "b",
      });
      const label = `${kind} with ${active} open`;
      assertEquals(JSON.stringify([...data]).includes("secret"), false, label);
      assertEquals(JSON.stringify([...data]).includes("Ann"), false, label);
      assertEquals(
        JSON.stringify([model.drafts, model.reply, [...model.queued]])
          .includes("secret"),
        false,
        label,
      );
      assertEquals(replyDrawn, active === "c1" ? 1 : 0, label);
      // A reload reads the reply back, still marked as one.
      const reloaded = createModel();
      reloaded.account = "me";
      const again = createDraftStore(reloaded, storage);
      assertEquals(again.pendingFor("c1")[0].replyTo, { id: "1" }, label);
      assertEquals(again.chatDraft("me", "c1")?.text, "typing", label);
    }
  }

  // Another tab's newer draft is cleaned, not replaced by this tab's copy.
  data.clear();
  const model = createModel();
  Object.assign(model, { account: "me", active: "c1" });
  const store = createDraftStore(model, storage);
  Object.assign(store.chatDraft("me", "c1")!, { text: "old", reply: quote });
  store.saveStorage("me", "c1");
  const key = [...data.keys()][0];
  data.set(key, JSON.stringify({ text: "newer", reply: quote }));
  store.dropDraftQuotes("me", "c1", new Set(["1"]));
  assertEquals(JSON.parse(data.get(key)!), {
    text: "newer",
    reply: { id: "1" },
  });
});

Deno.test("choosing a mention while composing keeps the mentions after it", () => {
  const model = createModel();
  Object.assign(model, {
    account: "me",
    active: "c-1",
    mentionText: "@Bob ",
    mentions: [{ start: 0, end: 4, label: "@Bob", mid: "u-bob" }],
    mentionStart: 0,
    mentionChoices: [{ name: "Ann", mid: "u-ann" }],
  });
  let text = "@An@Bob ", cursor = 3;
  const composer = createComposerController({
    model,
    t: (key: string) => key,
    ...createDraftStore(model),
    readComposer: () => ({ text, cursor, end: cursor, composing: true }),
    replaceComposerRange(value: string, start: number, end: number) {
      text = text.slice(0, start) + value + text.slice(end);
      cursor = start + value.length;
    },
    resizeComposer() {},
    focusComposer() {},
    setMentionVisibility() {},
    toast() {},
    command: () => Promise.resolve({}),
  });
  composer.chooseMention(0);
  assertEquals(text, "@Ann @Bob ");
  const mentions = model.mentions as { start: number; mid: string }[];
  assertEquals(
    mentions.map(({ start, mid }) => [start, mid]).sort(),
    [[0, "u-ann"], [5, "u-bob"]],
  );
  composer.resetComposerSync();
});

Deno.test("mentions survive edits that leave the caret away from their end", () => {
  const bob = { start: 0, end: 4, label: "@Bob", mid: "u-bob" };
  const second = { start: 5, end: 9, label: "@Bob", mid: "u-bob" };
  const adjust = (
    previous: string,
    next: string,
    cursor: number,
    mentions = [bob],
  ) => {
    const model = createModel();
    Object.assign(model, {
      account: "me",
      active: "c-1",
      mentionText: previous,
      mentions,
    });
    const composer = createComposerController({
      model,
      t: (key: string) => key,
      ...createDraftStore(model),
      readComposer: () => ({
        text: next,
        cursor,
        end: cursor,
        composing: false,
      }),
      resizeComposer() {},
      updateMentionPicker() {},
      setMentionVisibility() {},
      renderMentionChoices() {},
      toast() {},
      command: () => Promise.resolve({}),
    });
    composer.composerInput();
    composer.resetComposerSync();
    return model.mentions;
  };
  // Undo selects the restored text, or puts the caret before it.
  assertEquals(adjust("@Bob ", "@Bob hello", 0), [bob]);
  assertEquals(adjust("@Bob", "@Bob!", 4), [bob]);
  // Leaving a composition with the caret inside it.
  assertEquals(adjust("@Bob ", "@Bob にほん", 6), [bob]);
  // The caret still decides which of two equal mentions was deleted.
  assertEquals(adjust("@Bob @Bob", "@Bob", 0, [bob, second]), [bob]);
  assertEquals(adjust("@Bob @Bob", "@Bob ", 5, [bob, second]), [bob]);
  // Editing the label itself still drops the mention.
  assertEquals(adjust("@Bob ", "@Bb ", 2), []);
});

Deno.test("edit, reaction, read and unsend events", () => {
  const original = [{
    id: "1",
    from: "me",
    time: 1,
    text: "old",
    stickerUrl: "https://example.com/1.png",
    hasMedia: true,
  }, { id: "2", from: "peer", time: 2, text: "incoming" }];
  const edited = applyEvent(
    original,
    { kind: "edit", message: { ...original[0], text: "edited" } },
    "me",
    2,
  );
  assertEquals(edited[0].text, "edited");
  assertEquals(
    applyEvent(edited, { kind: "edit", message: { id: "missing" } }, "me", 2)
      .length,
    2,
  );
  const reaction = applyEvent(
    edited,
    {
      kind: "reaction",
      messageId: "1",
      reactions: [{ type: "LOVE", count: 1, mine: true }],
    },
    "me",
    2,
  );
  assertEquals(reaction[0].reactions, [{ type: "LOVE", count: 1, mine: true }]);
  const read = applyEvent(
    reaction,
    { kind: "read", by: "peer", upTo: "2" },
    "me",
    2,
  );
  assertEquals(read[0].readBy, { count: 1, all: false });
  assertEquals(
    applyEvent(read, { kind: "read", by: "peer", upTo: "2" }, "me", 2)[0].readBy
      .count,
    1,
  );
  assertEquals(
    applyEvent(read, { kind: "read", by: "me", upTo: "2" }, "me", 2)[0].readBy
      .count,
    1,
  );
  const unsent = applyEvent(read, { kind: "unsend", messageId: "1" }, "me", 2);
  assertEquals(unsent[0].unsent, true);
  assertEquals(unsent[0].stickerUrl, undefined);
  assertEquals(unsent[0].reactions, undefined);
  assertEquals(original[0].text, "old");
  assertEquals(original[0].hasMedia, true);
});
Deno.test("history revalidates the page and preserves older and pending rows", () => {
  const older = { id: "1", from: "peer", time: 1, text: "older" },
    stale = { id: "2", from: "peer", time: 2, text: "stale" };
  const pending = {
    id: "local",
    from: "me",
    time: 4,
    pending: true,
    requestId: "r",
  };
  const fresh = [{ ...stale, text: "fresh" }, {
    id: "3",
    from: "peer",
    time: 3,
    text: "new",
  }];
  const merged = applyEvent(
    [older, stale, pending],
    { kind: "history", messages: fresh },
    "me",
    0,
  );
  assertEquals(merged.map((m: { id: string }) => m.id), [
    "1",
    "2",
    "3",
    "local",
  ]);
  assertEquals(merged[1].text, "fresh");
  assertEquals(mergeHistory([older, stale], fresh, "me")[1].text, "fresh");
  const page = applyEvent(
    [older, stale],
    {
      kind: "history",
      messages: [{ ...older, text: "newer 1" }, { ...stale, text: "newer 2" }],
    },
    "me",
    0,
  );
  assertEquals(page.map((m: { text: string }) => m.text), [
    "newer 1",
    "newer 2",
  ]);
});
Deno.test("boot resets seq, and duplicate and old events are ignored", () => {
  const mark = { boot: "first", seq: 7, eventsSeen: true };
  assertEquals(acceptEvent(mark, { seq: 7 }, "first").accepted, false);
  assertEquals(acceptEvent(mark, { seq: 6 }, "first").accepted, false);
  const next = acceptEvent(mark, { seq: 8 }, "first");
  assert(next.accepted);
  assertEquals(next.watermark.seq, 8);
  const restarted = acceptEvent(next.watermark, { seq: 1 }, "second");
  assert(restarted.changed);
  assert(restarted.accepted);
  assertEquals(restarted.watermark.seq, 1);
  assertEquals(resetBoot(restarted.watermark, "third").watermark, {
    boot: "third",
    seq: 0,
    eventsSeen: false,
  });
});
Deno.test("chat revision protects pushes against older states", () => {
  const initial = {
    chats: [{ mid: "c", name: "old", unread: 0 }],
    chatList: { complete: true },
    chatBoot: "b",
    chatRevision: 1,
  };
  const push = applyChatPush(
    initial,
    { mid: "c", name: "new", unread: 3 },
    4,
    "b",
  );
  const stale = applyChatState(push, {
    bootId: "b",
    chatsRevision: 3,
    chats: initial.chats,
    chatList: { complete: false },
  });
  assertEquals(stale.chats[0].name, "new");
  assertEquals(stale.chatList.complete, true);
  assertEquals(applyChatPush(stale, { mid: "c", name: "old" }, 3, "b"), stale);
  const restarted = applyChatState(stale, {
    bootId: "c",
    chatsRevision: 1,
    chats: initial.chats,
  });
  assertEquals(restarted.chats[0].name, "old");
  assertEquals(restarted.chatRevision, 1);
  assertEquals(
    visibleChats([{ mid: "x", name: "Hidden", hidden: true, unread: 9 }, {
      mid: "y",
      name: "Unread",
      unread: 2,
    }, { mid: "z", name: "Recent", lastTime: 100 }], "").map((
      c: { mid: string },
    ) => c.mid),
    ["y", "z"],
  );
  assertEquals(
    visibleChats([{ mid: "x", name: "Hidden", hidden: true }], "hidden").length,
    1,
  );
});
Deno.test("safe link splitting, trailing punctuation and UTF-16 mention", () => {
  const text = "😀 @Alice see https://example.com/path). javascript:alert(1)",
    start = text.indexOf("@Alice");
  assertEquals(start, 3);
  const segments = splitText(text, [{ start, end: start + 6 }]);
  assertEquals(segments.map((s: { text: string }) => s.text).join(""), text);
  assertEquals(
    segments.find((s: { mention: boolean }) => s.mention)?.text,
    "@Alice",
  );
  assertEquals(
    segments.filter((s: { url: string }) => s.url).map((s: { text: string }) =>
      s.text
    ),
    ["https://example.com/path"],
  );
  assert(
    segments.some((s: { text: string; url: string }) =>
      s.text.includes("javascript:alert(1)") && !s.url
    ),
  );
  assertEquals(
    splitText("javascript:alert(1)", []).some((s: { url: string }) => !!s.url),
    false,
  );
});
Deno.test("mention segments keep a person's mid but not @All's", () => {
  const segments = splitText("@All @Bob", [
    { start: 0, end: 4, all: true },
    { start: 5, end: 9, mid: "u0123" },
  ]).filter((s: { mention: boolean }) => s.mention);
  assertEquals(
    segments.map((s: { text: string; mid: string }) => [s.text, s.mid]),
    [["@All", ""], ["@Bob", "u0123"]],
  );
});
Deno.test("LINE emoji become their own segments with the image URL", () => {
  const img = "https://example.com/s.png";
  const text = "😀 (a) hi (b)";
  const segments = splitText(text, [], [
    { start: 10, end: 13, url: img },
    { start: 3, end: 6, url: img },
  ]);
  assertEquals(
    segments.map((s: { text: string; sticon: string }) => [s.text, s.sticon]),
    [["😀 ", ""], ["(a)", img], [" hi ", ""], ["(b)", img]],
  );
});
Deno.test("a LINE emoji that touches a link, mention or other emoji stays text", () => {
  const img = "https://example.com/s.png";
  const text = "@Bob(b) (c) https://x.test/(d)";
  const link = text.indexOf("https://");
  const segments = splitText(text, [{ start: 0, end: 7, mid: "u0123" }], [
    // Inside the mention: an image would cut its name in two.
    { start: 4, end: 7, url: img },
    { start: 8, end: 11, url: img },
    // Overlapping the one kept above, outside the text, or no https URL.
    { start: 9, end: 11, url: img },
    { start: 8, end: 31, url: img },
    { start: 8, end: 11 },
    { start: 8, end: 11, url: "" },
    null,
    // The whole link: an image would hide where the click goes.
    { start: link, end: text.length, url: img },
  ]);
  assertEquals(
    segments.filter((s: { sticon: string }) => s.sticon).map((
      s: { text: string },
    ) => s.text),
    ["(c)"],
  );
  assertEquals(
    segments.find((s: { mid: string }) => s.mid)?.text,
    "@Bob(b)",
  );
  assertEquals(segments.map((s: { text: string }) => s.text).join(""), text);
});
Deno.test("a LINE emoji without an https URL is dropped before it can block a good one", () => {
  const img = "https://example.com/s.png";
  const segments = splitText("(a)", [], [
    { start: 0, end: 3, url: "" },
    { start: 0, end: 3, url: "http://example.com/s.png" },
    { start: 0, end: 3, url: img },
  ]);
  assertEquals(segments, [{
    text: "(a)",
    url: "",
    mention: false,
    mid: "",
    sticon: img,
  }]);
});
Deno.test("avatar initials preserve graphemes or a complete code point", () => {
  assertEquals(avatarInitial("👩‍👩‍👧‍👦 Family"), "👩‍👩‍👧‍👦");
  assertEquals(avatarInitial("😀 Family", null), "😀");
  assertEquals(avatarInitial(" alpha"), "A");
  assertEquals(avatarInitial("  "), "?");
});
class MemoryStorage {
  values = new Map<string, string>();
  get length() {
    return this.values.size;
  }
  key(index: number) {
    return [...this.values.keys()][index] ?? null;
  }
  getItem(key: string) {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.values.set(key, value);
  }
  removeItem(key: string) {
    this.values.delete(key);
  }
}
Deno.test("loading removes only empty drafts and preserves recoverable sends", () => {
  const storage = new MemoryStorage();
  storage.setItem(
    "enil.web.drafts.v1",
    JSON.stringify({
      a: {
        empty: { text: "", reply: null, pending: [], mentions: [], cursor: 0 },
        text: { text: " ", reply: null, pending: [] },
        reply: { text: "", reply: { id: "quoted" }, pending: [] },
        failed: {
          text: "",
          reply: null,
          pending: [{ requestId: "f", status: "failed" }],
        },
        uncertain: {
          text: "",
          reply: null,
          pending: [{ requestId: "u", status: "uncertain" }],
        },
        malformed: { text: "", reply: null, pending: { requestId: "keep" } },
      },
      b: { empty: { text: "", reply: null, pending: [] } },
      other: { chat: { text: "other account", reply: null, pending: [] } },
    }),
  );
  const model = createModel(), store = createDraftStore(model, storage);
  assertEquals(store.chatDraft("a", "empty", false), null);
  assertEquals(Object.hasOwn(model.drafts, "b"), false);
  assertEquals(store.chatDraft("a", "text", false)?.text, " ");
  assertEquals(store.chatDraft("a", "reply", false)?.reply?.id, "quoted");
  assertEquals(store.pendingFor("failed", "a")[0].status, "failed");
  assertEquals(store.pendingFor("uncertain", "a")[0].status, "uncertain");
  assertEquals(store.chatDraft("a", "malformed", false)?.pending, {
    requestId: "keep",
  });
  assertEquals(store.chatDraft("other", "chat", false)?.text, "other account");
  assertEquals(storage.getItem("enil.web.drafts.v1"), null);
  const reopened = createDraftStore(createModel(), storage);
  assertEquals(reopened.chatDraft("a", "empty", false), null);
  assertEquals(reopened.pendingFor("failed", "a")[0].requestId, "f");
});

Deno.test("partial draft migration cannot resurrect a cleared request or block another chat", () => {
  const storage = new MemoryStorage();
  const write = storage.setItem.bind(storage);
  const failed = { requestId: "failed", status: "failed" };
  storage.setItem(
    "enil.web.drafts.v1",
    JSON.stringify({
      account: {
        small: { text: "", pending: [failed] },
        large: { text: "old text", pending: [failed] },
      },
    }),
  );
  storage.setItem = (key, value) => {
    if (key === "enil.web.draft.v2:account:large") {
      throw new DOMException("Full", "QuotaExceededError");
    }
    write(key, value);
  };
  const first = createDraftStore(createModel(), storage);
  for (const chat of ["small", "large"]) {
    first.forgetPending(chat, "failed", "account");
  }
  first.chatDraft("account", "large").text = "changed";
  first.saveStorage("account", "large");
  first.chatDraft("account", "other").text = "new";
  first.saveStorage("account", "other");
  storage.setItem = write;
  const reopened = createDraftStore(createModel(), storage);
  assertEquals(reopened.pendingFor("small", "account"), []);
  assertEquals(reopened.pendingFor("large", "account"), []);
  assertEquals(reopened.chatDraft("account", "large").text, "changed");
  assertEquals(reopened.chatDraft("account", "other").text, "new");
  assertEquals(storage.getItem("enil.web.drafts.v1"), null);
});

Deno.test("tabs updating pending requests in the same chat retain unrelated sends", () => {
  const storage = new MemoryStorage();
  const first = createDraftStore(createModel(), storage);
  const second = createDraftStore(createModel(), storage);
  const rows = (id: string) => [{ requestId: id, status: "failed" }];
  first.writePending("chat", rows("first"), "a");
  second.writePending("chat", rows("second"), "a");
  first.forgetPending("chat", "first", "a");
  const reopened = createDraftStore(createModel(), storage);
  assertEquals(reopened.pendingFor("chat", "a"), rows("second"));
  first.clearLastAccount("a");
  assertEquals(storage.length, 0);
});

Deno.test("editor saves retry a failed pending write and then leave it alone", () => {
  const storage = new MemoryStorage();
  const store = createDraftStore(createModel(), storage);
  const write = storage.setItem.bind(storage);
  storage.setItem = () => {
    throw new DOMException("Full", "QuotaExceededError");
  };
  let serializations = 0;
  const record = { requestId: "r", status: "failed" };
  store.writePending("chat", [{
    ...record,
    toJSON() {
      serializations++;
      return record;
    },
  }], "a");
  storage.setItem = write;
  for (const text of ["first edit", "second edit", ""]) {
    store.chatDraft("a", "chat").text = text;
    store.saveStorage("a", "chat");
  }
  assertEquals(serializations, 2);
  const reopened = createDraftStore(createModel(), storage);
  assertEquals(reopened.pendingFor("chat", "a"), [record]);
});

Deno.test("empty composer and cleared pending rows leave no empty drafts", () => {
  const model = createModel(), storage = new MemoryStorage();
  model.account = "a";
  model.active = "one";
  const store = createDraftStore(model, storage);
  let text = "";
  const composer = createComposerController({
    model,
    ...store,
    readComposer: () => ({ text, cursor: text.length, end: text.length }),
    writeComposer: (value: string) => text = value,
    updateReply: () => {},
    resizeComposer: () => {},
    updateMentionPicker: () => {},
  });
  composer.restoreComposer();
  assertEquals(Object.hasOwn(model.drafts, "a"), false);
  composer.saveComposer();
  assertEquals(Object.hasOwn(model.drafts, "a"), false);
  text = "retained";
  composer.saveComposer();
  assertEquals(store.chatDraft("a", "one", false)?.text, "retained");
  store.writePending("one", [{ requestId: "f", status: "failed" }], "a");
  text = "";
  composer.saveComposer();
  assertEquals(store.pendingFor("one", "a")[0].status, "failed");
  store.forgetPending("one", "f", "a");
  assertEquals(store.chatDraft("a", "one", false), null);
  assertEquals(Object.hasOwn(model.drafts, "a"), false);
  assertEquals(storage.length, 0);
});

Deno.test("draft keys cannot resolve to inherited properties", () => {
  const storage = new MemoryStorage();
  const model = createModel(), store = createDraftStore(model, storage);
  const accounts = ["constructor", "__proto__", "toString", "ordinary"];
  const chats = ["constructor", "__proto__", "toString", "ordinary"];
  for (const account of accounts) {
    for (const chat of chats) {
      assertEquals(store.chatDraft(account, chat, false), null);
      const draft = store.chatDraft(account, chat);
      assert(draft && typeof draft === "object");
      draft.text = `${account}/${chat}`;
      store.writePending(chat, [{ requestId: `${account}/${chat}` }], account);
    }
  }
  const restoredModel = createModel();
  const restored = createDraftStore(restoredModel, storage);
  for (const account of accounts) {
    for (const chat of chats) {
      assertEquals(
        restored.chatDraft(account, chat, false)?.text,
        `${account}/${chat}`,
      );
      assertEquals(restored.pendingFor(chat, account), [{
        requestId: `${account}/${chat}`,
      }]);
    }
  }
  restored.clearLastAccount("__proto__");
  assertEquals(restored.chatDraft("__proto__", "constructor", false), null);
  assertEquals(
    restored.chatDraft("constructor", "__proto__", false)?.text,
    "constructor/__proto__",
  );
  assertEquals(Object.getPrototypeOf(model.drafts), null);
  assertEquals(Object.getPrototypeOf(restoredModel.drafts), null);
  assertEquals(Object.getPrototypeOf(restoredModel.drafts.constructor), null);
});
Deno.test("acknowledged sends stay visible until their own echo", async () => {
  for (const echoFirst of [false, true]) {
    const model = createModel();
    model.account = "me";
    model.active = "chat";
    model.boot = "boot";
    const store = createDraftStore(model, new MemoryStorage());
    let acknowledge = () => {};
    const ctx = {
      model,
      t: (key: string) => key,
      ...store,
      renderMessages: () => {},
      canAutoRead: () => false,
      messageSound: () => {},
      displayError: () => {},
      toast: () => {},
      sendFiles: () => {},
      cacheHistoryEvent: () => {},
      command: () => new Promise<void>((resolve) => acknowledge = resolve),
    };
    const send = createSendController(ctx), state = createStateController(ctx);
    const message = send.optimistic("chat", "send", { text: "hello" }, {
      text: "hello",
    });
    send.sendOptimistic("chat", message);
    const echo = () =>
      state.onFrame({
        boot: "boot",
        event: {
          seq: 1,
          kind: "message",
          chat: "chat",
          message: { id: "1", from: "me", requestId: message.requestId },
        },
      });
    if (echoFirst) echo();
    acknowledge();
    await Promise.resolve();
    assertEquals(store.pendingFor("chat", "me"), []);
    assertEquals(model.sent.size, echoFirst ? 0 : 1);
    if (!echoFirst) {
      assertEquals(model.sent.get(message.requestId)?.status, "sent");
      state.reconcilePending("other", [{
        from: "me",
        requestId: message.requestId,
      }]);
      state.reconcilePending("chat", [{
        from: "peer",
        requestId: message.requestId,
      }]);
      assertEquals(model.sent.size, 1);
      echo();
    }
    assertEquals(model.sent.size, 0);
    assertEquals(model.messages, [{
      id: "1",
      from: "me",
      requestId: message.requestId,
    }]);
  }
});
Deno.test("storage failures preserve the in-memory draft and report once", () => {
  const storage = {
    length: 0,
    key: (_index: number) => null,
    getItem(_key: string): string | null {
      throw new Error("unavailable");
    },
    setItem(_key: string, _value: string): void {
      throw new Error("unavailable");
    },
    removeItem(_key: string): void {
      throw new Error("unavailable");
    },
  };
  let failures = 0;
  const store = createDraftStore(createModel(), storage, () => failures++);
  store.chatDraft("a", "one").text = "kept";
  store.saveStorage();
  store.saveStorage();
  assertEquals(failures, 1);
  assertEquals(store.chatDraft("a", "one").text, "kept");
});
Deno.test("drafts and pending sends remain isolated by account and chat", () => {
  const storage = new MemoryStorage(),
    model = createModel(),
    store = createDraftStore(model, storage);
  store.chatDraft("a", "one").text = "first";
  store.chatDraft("a", "two").text = "second";
  store.chatDraft("b", "one").text = "other";
  store.saveStorage();
  store.writePending("one", [{ requestId: "r" }], "a");
  const restored = createDraftStore(createModel(), storage);
  assertEquals(restored.chatDraft("a", "one").text, "first");
  assertEquals(restored.chatDraft("a", "two").text, "second");
  assertEquals(restored.chatDraft("b", "one").text, "other");
  assertEquals(restored.pendingFor("one", "a"), [{ requestId: "r" }]);
  assertEquals(restored.pendingFor("one", "b"), []);
  restored.forgetPending("one", "r", "a");
  assertEquals(restored.pendingFor("one", "a"), []);
  assertEquals(restored.chatDraft("b", "one").text, "other");
});
Deno.test("retained files are released with their pending rows or account", () => {
  const model = createModel(),
    store = createDraftStore(model, new MemoryStorage());
  model.files.set("a1", new File(["a"], "a.txt"));
  model.files.set("a2", new File(["a"], "b.txt"));
  model.files.set("b1", new File(["b"], "c.txt"));
  store.writePending("one", [{ requestId: "a1" }, { requestId: "a2" }], "a");
  store.writePending("one", [{ requestId: "b1" }], "b");
  store.writePending("one", [{ requestId: "a2" }], "a");
  assertEquals([...model.files.keys()].sort(), ["a2", "b1"]);
  store.clearLastAccount("a");
  assertEquals([...model.files.keys()], ["b1"]);
  assertEquals(store.pendingFor("one", "b"), [{ requestId: "b1" }]);
});
class FakeSocket extends EventTarget {
  static OPEN = 1;
  static instances: FakeSocket[] = [];
  readyState = 1;
  sent: string[] = [];
  constructor(_url: string) {
    super();
    FakeSocket.instances.push(this);
  }
  send(data: string | ArrayBufferLike | Blob | ArrayBufferView) {
    if (typeof data !== "string") throw new Error("expected a text frame");
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
    this.emit("close");
  }
  emit(type: string, data?: string) {
    this.dispatchEvent(
      type === "message" ? new MessageEvent(type, { data }) : new Event(type),
    );
  }
}
Deno.test("connection matches IDs and rejects pending commands on disconnect", async () => {
  FakeSocket.instances = [];
  const model = createModel();
  model.signedIn = true;
  const delays: number[] = [], callbacks: (() => void)[] = [];
  const connection = createConnection({
    model,
    url: "ws://test",
    WebSocketClass: FakeSocket,
    schedule: (callback: () => void, delay: number) => {
      callbacks.push(callback);
      delays.push(delay);
      return delays.length;
    },
    cancel: () => {},
    offlineMessage: () => "offline",
  });
  connection.start();
  const socket = FakeSocket.instances[0];
  socket.emit("message", JSON.stringify({ web: "state", state: {} }));
  const first = connection.command("history", { chat: "a" }),
    second = connection.command("stickers");
  const frames = socket.sent.map((s) => JSON.parse(s));
  socket.emit(
    "message",
    JSON.stringify({ id: frames[1].id, ok: true, data: "second" }),
  );
  socket.emit(
    "message",
    JSON.stringify({ id: frames[0].id, ok: true, data: "first" }),
  );
  assertEquals(await first, "first");
  assertEquals(await second, "second");
  const pending = connection.command("send", { text: "pending" });
  socket.close();
  const error = await assertRejects(() => pending, Error, "offline");
  assertEquals((error as Error & { ambiguous?: boolean }).ambiguous, true);
  assertEquals(delays, [1000]);
});
Deno.test("connection backs off 1, 2, 4, 8, 15 seconds then resets on a frame", () => {
  FakeSocket.instances = [];
  const model = createModel();
  model.signedIn = true;
  const delays: number[] = [], callbacks: (() => void)[] = [];
  const connection = createConnection({
    model,
    url: "ws://test",
    WebSocketClass: FakeSocket,
    schedule: (callback: () => void, delay: number) => {
      callbacks.push(callback);
      delays.push(delay);
      return delays.length;
    },
    cancel: () => {},
  });
  connection.start();
  for (let i = 0; i < 6; i++) {
    FakeSocket.instances[i].close();
    callbacks.shift()?.();
  }
  assertEquals(delays, [1000, 2000, 4000, 8000, 15000, 15000]);
  FakeSocket.instances[6].emit(
    "message",
    JSON.stringify({ web: "state", state: {} }),
  );
  FakeSocket.instances[6].close();
  assertEquals(delays.at(-1), 1000);
});
Deno.test("language defaults to Traditional Chinese except English tags", () => {
  assert(isEnglish("en-US"));
  assertEquals(isEnglish("fr-FR"), false);
  assertEquals(createTranslator("en-US")("send"), "Send");
  assertEquals(createTranslator("fr-FR")("send"), "送出");
});

type ContextSource = { name: string; text: string };
type ContextContract = {
  references: Map<string, Set<string>>;
  missing: string[];
  duplicate: string[];
  unused: string[];
  invalid: string[];
};

// Factories return shorthand names in a two-space-indented object. The app
// registers every factory and initial context value with provide(...).
function inspectContext(sources: ContextSource[]): ContextContract {
  const references = new Map<string, Set<string>>();
  const factories = new Map<string, { file: string; keys: string[] | null }>();
  const providers = new Map<string, string>();
  const duplicate: string[] = [], invalid: string[] = [];
  const assembly = sources.find((source) => source.name === "app.js")?.text ||
    "";
  const add = (key: string, origin: string) => {
    const previous = providers.get(key);
    if (previous !== undefined) {
      duplicate.push(`${key}: ${previous}, ${origin}`);
    } else providers.set(key, origin);
  };
  const keysOf = (text: string, origin: string): string[] => {
    const keys = text.split(",").map((key) => key.trim()).filter(Boolean);
    for (const key of keys) {
      if (!/^[A-Za-z_$][\w$]*$/.test(key)) {
        invalid.push(`${origin}: unsupported key ${key}`);
      }
    }
    return keys;
  };
  for (const source of sources) {
    const names = new Set<string>();
    for (
      const match of source.text.matchAll(/\bctx\.((?!\$\{)[A-Za-z_$][\w$]*)/g)
    ) names.add(match[1]);
    references.set(source.name, names);
    // Factory bodies may only use ctx.name; reject bare ctx conservatively,
    // including in comments and strings, so aliases cannot evade the scan.
    let checked = "";
    if (source.name === "app.js") {
      checked = source.text
        .replace(/\blet\s+ctx\s*=\s*assembling\s*;/g, "")
        .replace(/\bctx\s*=\s*finish\(\s*\)\s*;/g, "")
        .replace(
          /(\bprovide\(\s*["'][^"']+["']\s*,\s*create\w+\(\s*)ctx(?=\s*\))/g,
          "$1",
        );
    } else if (
      /\bexport\s+function\s+create\w+\s*\(\s*ctx\b(?:\s*,\s*\{[^}]*\}|\s*,\s*\w+\s*=\s*\{\s*\})?\s*\)/
        .test(source.text)
    ) {
      checked = source.text.replace(
        /\bexport\s+function\s+create\w+\s*\(\s*ctx\b(?:\s*,\s*\{[^}]*\}|\s*,\s*\w+\s*=\s*\{\s*\})?\s*\)/g,
        "",
      );
    }
    if (
      /\bctx\b(?!\.)/.test(checked) ||
      /\bctx\s*(?:\[|\?\.)/.test(source.text)
    ) {
      invalid.push(`${source.name}: untracked ctx access`);
    }
    for (
      const match of source.text.matchAll(/^export function (create\w+)\s*\(/gm)
    ) {
      const end = source.text.indexOf("\n}", match.index);
      if (end < 0) {
        invalid.push(`${source.name}: ${match[1]} has no closing brace`);
        continue;
      }
      const body = source.text.slice(match.index, end);
      const returned = body.match(/^ {2}return \{([^{}]*)\};/m);
      if (factories.has(match[1])) {
        invalid.push(`duplicate factory ${match[1]}`);
      }
      factories.set(match[1], {
        file: source.name,
        keys: returned ? keysOf(returned[1], match[1]) : null,
      });
    }
  }
  let parsedProviders = 0;
  for (
    const match of assembly.matchAll(
      /\bprovide\(\s*["']([^"']+)["']\s*,\s*\{([^{}]*)\}\s*\)/g,
    )
  ) {
    parsedProviders++;
    for (const key of keysOf(match[2], match[1])) add(key, match[1]);
  }
  const registered = new Set<string>();
  for (
    const match of assembly.matchAll(
      /\bprovide\(\s*["']([^"']+)["']\s*,\s*(create\w+)\s*\(/g,
    )
  ) {
    parsedProviders++;
    const factory = factories.get(match[2]);
    if (!factory || factory.keys === null) {
      invalid.push(`${match[1]}: unknown or unsupported factory ${match[2]}`);
      continue;
    }
    registered.add(match[2]);
    for (const key of factory.keys) add(key, `${match[1]} (${factory.file})`);
  }
  const calls = [...assembly.matchAll(/\bprovide\s*\(/g)].length;
  if (calls !== parsedProviders) {
    invalid.push(`app.js: ${calls - parsedProviders} unparsed provide call(s)`);
  }
  const directFactories = new Set<string>();
  for (
    const match of assembly.matchAll(
      /\b([A-Za-z_$][\w$]*)\s*=\s*(create\w+)\s*\(/g,
    )
  ) {
    if (providers.has(match[1])) directFactories.add(match[2]);
  }
  for (const [name, factory] of factories) {
    if (!registered.has(name) && !directFactories.has(name)) {
      invalid.push(`${factory.file}: unregistered ${name}`);
    }
  }
  const used = new Set([...references.values()].flatMap((names) => [...names]));
  const missing = [...used].filter((key) => !providers.has(key)).map((key) => {
    const files = [...references].filter(([, names]) => names.has(key)).map((
      [name],
    ) => name);
    return `${key}: ${files.join(", ")}`;
  }).sort();
  const unused = [...providers].filter(([key]) => !used.has(key)).map((
    [key, origin],
  ) => `${key}: ${origin}`).sort();
  return {
    references,
    missing,
    duplicate: duplicate.sort(),
    unused,
    invalid: invalid.sort(),
  };
}

Deno.test("context uses exactly the names provided by the assembled factories", async () => {
  const dir = new URL("./public/js/", import.meta.url),
    sources: ContextSource[] = [];
  for await (const entry of Deno.readDir(dir)) {
    if (entry.isFile && entry.name.endsWith(".js")) {
      sources.push({
        name: entry.name,
        text: await Deno.readTextFile(new URL(entry.name, dir)),
      });
    }
  }
  assert(sources.some((source) => source.name === "app.js"));
  const result = inspectContext(sources);
  assertEquals(result.invalid, [], "Unsupported or missing declarations");
  assertEquals(result.duplicate, [], "Duplicate context providers");
  assertEquals(result.missing, [], "Missing context providers");
  assertEquals(result.unused, [], "Unused context providers");
  const dependencies = [...result.references].filter(([, names]) => names.size)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([file, names]) => `${file}: ${[...names].sort().join(", ")}`);
  console.log(`Context dependencies:\n${dependencies.join("\n")}`);
});

Deno.test("context inspection detects missing, duplicate and unused names", () => {
  const sources = [
    {
      name: "app.js",
      text:
        'provide("app", { model });\nprovide("one", createOne(ctx));\nprovide("two", createTwo(ctx));\nctx.model;',
    },
    {
      name: "one.js",
      text:
        "export function createOne(ctx) {\n  ctx.missing();\n  return { shared, unused };\n}",
    },
    {
      name: "two.js",
      text:
        "export function createTwo(ctx) {\n  ctx.shared();\n  return { shared };\n}",
    },
  ];
  const result = inspectContext(sources);
  assertEquals(result.invalid, []);
  assertEquals(result.missing, ["missing: one.js"]);
  assertEquals(result.duplicate, ["shared: one (one.js), two (two.js)"]);
  assertEquals(result.unused, ["unused: one (one.js)"]);
});

Deno.test("context inspection rejects untracked access and hidden factory APIs", () => {
  const sources = [
    {
      name: "app.js",
      text:
        'provide("app", { model });\nprovide("broken", createBroken(ctx));\nctx.model;',
    },
    {
      name: "broken.js",
      text:
        'export function createBroken(ctx) {\n  const { mystery } = ctx;\n  ctx["other"]();\n  const api = { mystery };\n  return api;\n}',
    },
  ];
  const result = inspectContext(sources);
  assert(result.invalid.includes("broken.js: untracked ctx access"));
  assert(
    result.invalid.includes(
      "broken: unknown or unsupported factory createBroken",
    ),
  );
});

Deno.test("context inspection rejects parenthesized access and aliases", () => {
  for (
    const statement of [
      "(ctx).missing();",
      'ctx["missing"]();',
      "const alias = ctx || {}; alias.missing();",
      "let alias; alias = ctx; alias.missing();",
      "const alias = flag ? ctx : {}; alias.missing();",
      "const box = { target: ctx }; box.target.missing();",
      "consume(42, ctx);",
    ]
  ) {
    const result = inspectContext([{
      name: "app.js",
      text:
        'provide("app", { model });\nprovide("one", createOne(ctx));\nctx.model;\nctx.run;',
    }, {
      name: "one.js",
      text:
        `export function createOne(ctx) {\n  ${statement}\n  return { run };\n}`,
    }]);
    assert(
      result.invalid.includes("one.js: untracked ctx access"),
      `untracked expression accepted: ${statement}`,
    );
  }
  const assembly = inspectContext([{
    name: "app.js",
    text:
      'provide("app", { model });\nconst box = { target: ctx };\nbox.target.missing();',
  }]);
  assert(assembly.invalid.includes("app.js: untracked ctx access"));
});

Deno.test("registry rejects collisions and unknown reads and freezes context", () => {
  const registry = makeRegistry();
  registry.provide("first", { value: 1 });
  assertEquals(Reflect.get(registry.assembling, "value"), 1);
  assertThrows(
    () => registry.provide("second", { other: 2, value: 3 }),
    Error,
    "duplicate ctx.value from first and second",
  );
  assertThrows(
    () => Reflect.get(registry.assembling, "other"),
    Error,
    "unknown ctx.other",
  );
  const ctx = registry.finish();
  assert(Object.isFrozen(ctx));
  assert(Object.isFrozen(registry.assembling));
  assertEquals(Reflect.get(ctx, "value"), 1);
  assertThrows(() => Reflect.get(ctx, "missing"), Error, "unknown ctx.missing");
  assertThrows(
    () => Reflect.get(registry.assembling, "missing"),
    Error,
    "unknown ctx.missing",
  );
  assertThrows(
    () => Reflect.set(ctx, "value", 4),
    TypeError,
    "ctx is read-only",
  );
  assertThrows(() => registry.provide("late", { extra: 1 }), TypeError);
});

Deno.test("incremental events frames move the watermark forward only", () => {
  const model = createModel();
  const loads: string[] = [];
  let cacheClears = 0;
  model.active = "c";
  model.connected = true;
  const state = createStateController({
    model,
    canAutoRead: () => false,
    loadHistory: (chat: string) => loads.push(chat),
    clearHistoryCache: () => cacheClears++,
    reconcilePending: () => {},
    renderMessages: () => {},
    cacheHistoryEvent: () => {},
    loadCachedSnapshot: () => Promise.resolve(null),
    saveCachedSnapshot: () => Promise.resolve(),
    clearAccountCache: () => Promise.resolve(),
    clearAllLocalCache: () => Promise.resolve(),
    clearMediaCache: () => Promise.resolve(),
  });
  const read = (seq: number) => ({ seq, kind: "read", chat: "other" });
  // A first page gets no events, only the ring's last seq.
  state.onFrame({
    web: "events",
    events: { bootId: "boot-a", events: [], seq: 40 },
  });
  assertEquals([model.boot, model.seq, model.eventsSeen], ["boot-a", 40, true]);
  // Old pushes below the watermark are ignored; new ones apply.
  state.onFrame({ boot: "boot-a", event: read(39) });
  assertEquals(model.seq, 40);
  state.onFrame({ boot: "boot-a", event: read(41) });
  assertEquals(model.seq, 41);
  // Reconnect: only the events after 41, and no gap.
  state.onFrame({
    web: "events",
    events: { bootId: "boot-a", events: [read(42), read(43)], seq: 43 },
  });
  assertEquals(model.seq, 43);
  assertEquals(loads, []);
  // A file that lags a live push does not move the watermark back.
  state.onFrame({
    web: "events",
    events: { bootId: "boot-a", events: [], seq: 42 },
  });
  assertEquals(model.seq, 43);
  // A daemon restart starts seqs again at 1 under a new boot: the whole
  // ring applies, and the open chat reloads.
  state.onFrame({
    web: "events",
    events: { bootId: "boot-b", events: [read(1), read(2)], seq: 2 },
  });
  assertEquals([model.boot, model.seq], ["boot-b", 2]);
  assertEquals(cacheClears, 1);
  assertEquals(loads, ["c"]);
});

Deno.test("status rows show only the metadata the state carries", () => {
  const t = (key: string) => key;
  const format = (ms: number) => `t${ms}`;
  assertEquals(statusRows(null, t, format), []);
  assertEquals(statusRows({}, t, format), []);
  assertEquals(
    statusRows(
      {
        updatedAt: 9,
        login: { status: "ok" },
        me: { mid: "u1", displayName: "Me" },
        link: { push: "up", since: 3 },
        refresh: { at: 7, failures: 0 },
      },
      t,
      format,
    ),
    [
      ["statusLogin", "statusLoggedIn (Me)"],
      ["statusPush", "statusPushUp · statusSince t3"],
      ["statusSynced", "t7"],
      ["statusFailures", "0"],
      ["statusUpdated", "t9"],
    ],
  );
  assertEquals(
    statusRows(
      {
        login: { status: "qr" },
        link: { push: "down", since: 0, reason: "restricted", code: "BANNED" },
        refresh: { at: 7, failures: 3, reason: "network" },
      },
      t,
      format,
    ),
    [
      ["statusLogin", "statusLoggingIn"],
      ["statusPush", "statusPushHalted (BANNED)"],
      ["statusSynced", "t7"],
      ["statusFailures", "3 (network)"],
    ],
  );
  // Malformed fields are left out rather than shown wrong.
  assertEquals(
    statusRows(
      {
        login: { status: "" },
        link: { push: "sideways" },
        refresh: { at: "x", failures: -1 },
        updatedAt: "soon",
      },
      t,
      format,
    ),
    [],
  );
});

Deno.test("status times print the clock alone for today", () => {
  const now = new Date(2026, 10, 2, 15, 0);
  const at = (...parts: [number, number, number, number, number]) =>
    new Date(...parts).getTime();
  const today = at(2026, 10, 2, 10, 14);
  const yesterday = at(2026, 10, 1, 22, 5);
  const lastYear = at(2025, 11, 31, 9, 30);
  // ICU picks the exact wording; check what is and is not there.
  for (const locale of ["en-US", "zh-TW"]) {
    const clock = statusTime(today, now, locale);
    assertMatch(clock, /^\D*10:14\D*$/);
    const other = statusTime(yesterday, now, locale);
    assertMatch(other, /11\/1\b.*10:05/);
    assertEquals(/2026|:\d\d:/.test(other), false);
    assertMatch(statusTime(lastYear, now, locale), /2025.*9:30/);
  }
});

Deno.test("waitConnected wakes a pending retry and resolves on first frame or stop", async () => {
  const sockets: {
    readyState: number;
    emit: (type: string, event?: unknown) => void;
    close: () => void;
  }[] = [];
  class FakeSocket {
    static OPEN = 1;
    readyState = 1;
    listeners = new Map<string, ((event?: unknown) => void)[]>();
    constructor() {
      sockets.push(this);
    }
    addEventListener(type: string, fn: (event?: unknown) => void) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    emit(type: string, event: unknown = {}) {
      if (type === "close") this.readyState = 3;
      for (const fn of this.listeners.get(type) ?? []) fn(event);
    }
    send() {}
    close() {
      this.readyState = 3;
    }
  }
  const timers = new Map<number, () => void>();
  let nextTimer = 1;
  const model = createModel();
  const connection = createConnection({
    model,
    url: "ws://box/api/ws",
    WebSocketClass: FakeSocket as never,
    schedule: (fn) => {
      const id = nextTimer++;
      timers.set(id, fn);
      return id;
    },
    cancel: (id) => {
      timers.delete(id);
    },
    network: new EventTarget(),
    visibility: Object.assign(new EventTarget(), {
      visibilityState: "visible",
    }),
  });
  connection.start();
  sockets[0].emit("message", {
    data: JSON.stringify({ web: "state", state: { login: { status: "ok" } } }),
  });
  assertEquals(await connection.waitConnected(5000), true);

  // Drop the socket so a retry timer is armed, then waitConnected should wake
  // it immediately and resolve true once the replacement socket sends a frame.
  sockets[0].emit("close");
  assertEquals(model.connected, false);
  const waiting = connection.waitConnected(5000);
  assertEquals(sockets.length, 2);
  sockets[1].emit("message", {
    data: JSON.stringify({ web: "state", state: { login: { status: "ok" } } }),
  });
  assertEquals(await waiting, true);

  // Stopping while waiting resolves false immediately.
  sockets[1].emit("close");
  const stopped = connection.waitConnected(5000);
  connection.stop();
  assertEquals(await stopped, false);
});

Deno.test("sendFiles waits for reconnect and snapshots multiple mobile photos eagerly", async () => {
  const pngBytes = new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    1,
    2,
    3,
    4,
  ]);
  // Simulate mobile picker File handles that become unreadable once the first
  // upload starts (e.g. after returning from the OS gallery).
  let handlesRevoked = false;
  function mobilePhoto(name: string, payload: Uint8Array) {
    return {
      name,
      type: "image/png",
      size: payload.byteLength,
      lastModified: 1,
      slice(start?: number, end?: number) {
        if (handlesRevoked) throw new Error("NotReadableError");
        return new Blob([payload.slice(start, end)]);
      },
      arrayBuffer() {
        if (handlesRevoked) {
          return Promise.reject(new Error("NotReadableError"));
        }
        return Promise.resolve(payload.slice().buffer);
      },
    };
  }

  const uploaded: { url: string; size: number }[] = [];
  const globals = globalThis as Record<string, unknown>;
  const originalXhr = globals.XMLHttpRequest;
  let uploadIndex = 0;
  let disconnectAfterFirstUpload = false;
  const model = createModel();
  model.account = "u-me";
  model.active = "c-chat";
  model.connected = false;

  class FakeXHR {
    status = 200;
    responseText = "";
    url = "";
    upload = new EventTarget();
    listeners = new Map<string, (() => void)[]>();
    open(_method: string, url: string) {
      this.url = url;
    }
    addEventListener(type: string, fn: () => void) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    send(body: Blob) {
      handlesRevoked = true;
      uploadIndex++;
      uploaded.push({ url: this.url, size: body.size });
      if (uploadIndex === 1 && disconnectAfterFirstUpload) {
        model.connected = false;
      }
      this.responseText = JSON.stringify({
        path: `/tmp/web-uploads/${uploadIndex}/${
          new URL(this.url, "http://box").searchParams.get("name")
        }`,
      });
      queueMicrotask(() => {
        for (const fn of this.listeners.get("load") ?? []) fn();
      });
    }
  }
  (globalThis as Record<string, unknown>).XMLHttpRequest = FakeXHR;

  const sent: {
    chat: string;
    path: string;
    type: string;
    requestId: string;
  }[] = [];
  const errors: string[] = [];
  const toasts: string[] = [];
  const progressUpdates: Array<[string, number]> = [];
  let renderCalls = 0;
  let renderedBeforeConnect = 0;
  let waitCalls = 0;
  const controller = createUploadController({
    model,
    t: (k: string) => k,
    toast: (m: string) => toasts.push(m),
    displayError: (e: Error) => errors.push(e.message),
    showUploadStatus: () => {},
    hideUploadStatus: () => {},
    openFilePicker: () => {},
    forgetPending: () => {},
    sendOriginalPhotos: () => false,
    renderMessages: () => {
      renderCalls++;
    },
    updateUploadProgress: (id: string, pct: number) => {
      progressUpdates.push([id, pct]);
    },
    waitConnected: () => {
      waitCalls++;
      if (waitCalls === 1) renderedBeforeConnect = renderCalls;
      model.connected = true;
      return Promise.resolve(true);
    },
    optimistic: (
      chat: string,
      cmd: string,
      payload: { path: string },
      details: { contentType: string; uploadId?: string; time?: number },
    ) => ({
      requestId: details.uploadId || `req-${sent.length + 1}`,
      time: details.time || 0,
      chat,
      cmd,
      payload,
      contentType: details.contentType,
    }),
    sendOptimistic: (
      chat: string,
      msg: {
        requestId: string;
        payload: { path: string };
        contentType: string;
      },
    ) => {
      sent.push({
        chat,
        path: msg.payload.path,
        type: msg.contentType,
        requestId: msg.requestId,
      });
    },
  });

  try {
    disconnectAfterFirstUpload = true;
    await controller.sendFiles([
      mobilePhoto("photo1.png", pngBytes),
      mobilePhoto("photo2.png", pngBytes),
    ]);
    assertEquals(errors, []);
    assertEquals(toasts, []);
    // Uploading bubbles must render immediately BEFORE waiting for socket/upload.
    assert(renderedBeforeConnect >= 1);
    assertEquals(model.uploads.size, 0);
    // Waited once on initial return from picker, and once after mid-upload blip.
    assertEquals(waitCalls, 2);
    assertEquals(uploaded.length, 2);
    assertEquals(uploaded[0].size, pngBytes.byteLength);
    assertEquals(uploaded[1].size, pngBytes.byteLength);
    assertEquals(sent.map((s) => s.type), ["IMAGE", "IMAGE"]);
    assertEquals(sent[0].path, "/tmp/web-uploads/1/photo1.png");
    assertEquals(sent[1].path, "/tmp/web-uploads/2/photo2.png");

    // Failed retry upload must NOT wipe the original failed pending draft.
    const forgotten: string[] = [];
    class FailXHR extends FakeXHR {
      override send(_body: Blob) {
        queueMicrotask(() => {
          for (const fn of this.listeners.get("error") ?? []) fn();
        });
      }
    }
    (globalThis as Record<string, unknown>).XMLHttpRequest = FailXHR;
    const retryCtrl = createUploadController({
      model,
      t: (k: string) => k,
      toast: () => {},
      displayError: () => {},
      showUploadStatus: () => {},
      hideUploadStatus: () => {},
      openFilePicker: () => {},
      forgetPending: (_c: string, id: string) => forgotten.push(id),
      sendOriginalPhotos: () => false,
      renderMessages: () => {},
      updateUploadProgress: () => {},
      waitConnected: () => Promise.resolve(true),
      optimistic: () => ({}),
      sendOptimistic: () => {},
    });
    model.connected = true;
    (model as { messages: Array<Record<string, unknown>> }).messages = [{
      id: "pending-old-failed-req",
      chat: "c-chat",
      from: "u-me",
      text: "retry.png",
      time: 1,
      contentType: "IMAGE",
      pending: true,
      status: "failed",
      requestId: "old-failed-req",
    }];
    await retryCtrl.sendFiles([mobilePhoto("retry.png", pngBytes)], {
      chat: "c-chat",
      requestId: "old-failed-req",
    });
    assertEquals(forgotten, []);
    assertEquals(model.uploads.size, 0);
    assertEquals(
      model.messages.some((m: { requestId?: string; status?: string }) =>
        m.requestId === "old-failed-req" && m.status === "failed"
      ),
      true,
    );
  } finally {
    (globalThis as Record<string, unknown>).XMLHttpRequest = originalXhr;
  }
});

Deno.test("large compressible photo batch compresses before upload so revoked handles never fail later photos", async () => {
  const model = createModel();
  model.account = "u-me";
  model.active = "c-chat";
  model.connected = true;
  let revoked = false;
  class MobileFile extends File {
    override async arrayBuffer(): Promise<ArrayBuffer> {
      if (revoked) throw new Error("NotReadableError");
      return await super.arrayBuffer();
    }
  }
  const globals = globalThis as Record<string, unknown>;
  const origXhr = globals.XMLHttpRequest;
  const origBitmap = globals.createImageBitmap;
  const origOffscreen = globals.OffscreenCanvas;
  class BatchXHR {
    upload = new EventTarget();
    listeners = new Map<string, Array<() => void>>();
    status = 200;
    responseText = JSON.stringify({ path: "/tmp/media/upload.jpg" });
    open(_m: string, _u: string) {}
    addEventListener(type: string, fn: () => void) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    send(_body: Blob) {
      revoked = true;
      queueMicrotask(() => {
        for (const fn of this.listeners.get("load") ?? []) fn();
      });
    }
  }
  globals.XMLHttpRequest = BatchXHR;
  globals.createImageBitmap = async (file: File) => {
    await file.arrayBuffer();
    return { width: 4000, height: 3000, close() {} };
  };
  globals.OffscreenCanvas = class {
    getContext() {
      return { fillStyle: "", fillRect() {}, drawImage() {} };
    }
    convertToBlob() {
      return Promise.resolve(
        new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0])], {
          type: "image/jpeg",
        }),
      );
    }
  };
  const sent: string[] = [];
  const toasts: string[] = [];
  const errors: string[] = [];
  const ctrl = createUploadController({
    model,
    t: (k: string) => k,
    toast: (m: string) => toasts.push(m),
    displayError: (e: Error) => errors.push(e.message),
    showUploadStatus: () => {},
    hideUploadStatus: () => {},
    openFilePicker: () => {},
    forgetPending: () => {},
    sendOriginalPhotos: () => false,
    renderMessages: () => {},
    updateUploadProgress: () => {},
    waitConnected: () => Promise.resolve(true),
    optimistic: (
      chat: string,
      cmd: string,
      payload: { path: string },
      details: { uploadId?: string },
    ) => ({ chat, cmd, payload, requestId: details.uploadId }),
    sendOptimistic: (_chat: string, msg: { requestId: string }) =>
      sent.push(msg.requestId),
  });
  try {
    const bigJpeg = new Uint8Array(21 * 1024 * 1024);
    bigJpeg.set([0xff, 0xd8, 0xff]);
    await ctrl.sendFiles(
      [1, 2, 3].map((i) =>
        new MobileFile([bigJpeg], `photo${i}.jpg`, { type: "image/jpeg" })
      ),
    );
    assertEquals(sent.length, 3);
    assertEquals(toasts, []);
    assertEquals(errors, []);
  } finally {
    globals.XMLHttpRequest = origXhr;
    globals.createImageBitmap = origBitmap;
    globals.OffscreenCanvas = origOffscreen;
  }
});

Deno.test("sendFile carries original only when the send-original setting is on", async () => {
  const globals = globalThis as Record<string, unknown>;
  const origXhr = globals.XMLHttpRequest;
  class OkXHR {
    upload = new EventTarget();
    listeners = new Map<string, Array<() => void>>();
    status = 200;
    responseText = JSON.stringify({ path: "/tmp/media/upload.heic" });
    open(_m: string, _u: string) {}
    addEventListener(type: string, fn: () => void) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    send(_body: Blob) {
      queueMicrotask(() => {
        for (const fn of this.listeners.get("load") ?? []) fn();
      });
    }
  }
  globals.XMLHttpRequest = OkXHR;
  const payloadFor = async (original: boolean) => {
    const model = createModel();
    model.account = "u-me";
    model.active = "c-chat";
    model.connected = true;
    const payloads: Record<string, unknown>[] = [];
    const ctrl = createUploadController({
      model,
      t: (k: string) => k,
      toast: () => {},
      displayError: () => {},
      showUploadStatus: () => {},
      hideUploadStatus: () => {},
      openFilePicker: () => {},
      forgetPending: () => {},
      sendOriginalPhotos: () => original,
      renderMessages: () => {},
      updateUploadProgress: () => {},
      waitConnected: () => Promise.resolve(true),
      optimistic: (
        chat: string,
        cmd: string,
        payload: Record<string, unknown>,
        details: { uploadId?: string },
      ) => {
        payloads.push(payload);
        return { chat, cmd, payload, requestId: details.uploadId };
      },
      sendOptimistic: () => {},
    });
    const heic = new Uint8Array(64);
    heic.set([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63]);
    await ctrl.sendFiles([new File([heic], "IMG.heic")]);
    return payloads;
  };
  try {
    assertEquals(await payloadFor(true), [{
      path: "/tmp/media/upload.heic",
      original: true,
    }]);
    assertEquals(await payloadFor(false), [{ path: "/tmp/media/upload.heic" }]);
  } finally {
    globals.XMLHttpRequest = origXhr;
  }
});

Deno.test("mediaSignatureFor changes when pending image leaves uploading status so progress bar is removed", () => {
  const uploading = {
    id: "pending-req-1",
    requestId: "req-1",
    pending: true,
    status: "uploading",
    contentType: "IMAGE",
    fileName: "photo.jpg",
    fileSize: 2048,
  };
  const sigUploading = mediaSignatureFor(
    uploading,
    undefined,
    false,
    "blob:1",
  );
  for (const nextStatus of ["sending", "sent", "failed", "uncertain"]) {
    const sigNext = mediaSignatureFor(
      { ...uploading, status: nextStatus },
      undefined,
      false,
      "blob:1",
    );
    assert(
      sigNext !== sigUploading,
      `expected media signature change from uploading to ${nextStatus}`,
    );
  }
});

Deno.test("fileUrl appends thumb=1 only for non-download URLs and localPreviews transfers on IMAGE echo", () => {
  assertEquals(
    fileUrl("/tmp/media/1-preview", false, "", true),
    "/api/file?path=%2Ftmp%2Fmedia%2F1-preview&thumb=1",
  );
  assertEquals(
    fileUrl("/tmp/media/1", true, "pic.jpg", true),
    "/api/file?path=%2Ftmp%2Fmedia%2F1&download=1&name=pic.jpg",
  );

  const model = createModel();
  model.account = "u-me";
  model.localPreviews.set("req-img", "blob:local-img");
  model.localPreviews.set("req-cached", "blob:local-cached");
  const state = createStateController({
    model,
    canAutoRead: () => false,
    loadHistory: () => {},
    clearHistoryCache: () => {},
    cacheHistoryEvent: () => {},
    reconcilePending: () => {},
    renderMessages: () => {},
    renderLogin: () => {},
    renderAccount: () => {},
    renderNotices: () => {},
    renderChats: () => {},
    messageSound: () => {},
    forgetPending: () => {},
    loadCachedSnapshot: () => Promise.resolve(null),
    saveCachedSnapshot: () => Promise.resolve(),
    clearAccountCache: () => Promise.resolve(),
    clearAllLocalCache: () => Promise.resolve(),
    clearMediaCache: () => Promise.resolve(),
  });
  state.onFrame({
    boot: "b1",
    event: {
      seq: 1,
      kind: "message",
      chat: "c1",
      message: {
        id: "msg-99",
        chat: "c1",
        from: "u-me",
        requestId: "req-img",
        contentType: "IMAGE",
      },
    },
  });
  assertEquals(model.localPreviews.has("req-img"), false);
  assertEquals(model.localPreviews.get("msg-99"), "blob:local-img");

  state.onFrame({
    boot: "b1",
    event: {
      seq: 2,
      kind: "message",
      chat: "c1",
      message: {
        id: "msg-100",
        chat: "c1",
        from: "u-me",
        requestId: "req-cached",
        contentType: "IMAGE",
        mediaPath: "/tmp/media/msg-100-preview",
      },
    },
  });
  assertEquals(model.localPreviews.has("req-cached"), false);
  assertEquals(model.localPreviews.has("msg-100"), false);
});

Deno.test("draft lastAccount is isolated per profile so a logged-out profile keeps default drafts", () => {
  const storage = new MemoryStorage();
  const m1 = createModel();
  m1.account = "u-default";
  const d1 = createDraftStore(m1, storage, () => {}, "default");
  d1.setLastAccount("u-default");
  d1.chatDraft("u-default", "c-1", true).text = "keep me";
  d1.saveStorage();

  // Switching to a brand-new logged-out profile clears only that profile's
  // lastAccount, never default's drafts.
  const m2 = createModel();
  const d2 = createDraftStore(m2, storage, () => {}, "work");
  d2.clearLastAccount("");

  const m3 = createModel();
  const d3 = createDraftStore(m3, storage, () => {}, "default");
  assertEquals(d3.chatDraft("u-default", "c-1")?.text, "keep me");
});

Deno.test("autoRead disabled skips markRead on openChat while manual markCurrentRead(true) sends it", async () => {
  const model = createModel();
  model.account = "me";
  const commands: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const ctx = {
    model,
    command: (cmd: string, args: Record<string, unknown> = {}) => {
      commands.push({ cmd, args });
      if (cmd === "history") {
        return Promise.resolve([{ id: "9001", from: "other", text: "hi" }]);
      }
      return Promise.resolve({});
    },
    canAutoRead: () => false,
    autoReadEnabled: () => false,
    saveComposer: () => {},
    closeStickerPicker: () => {},
    showChat: () => {},
    reportFocus: () => {},
    restoreComposer: () => {},
    renderActiveHeader: () => {},
    renderChats: () => {},
    renderMessages: () => {},
    focusComposer: () => {},
    updateMentionPicker: () => {},
    reconcilePending: () => {},
    displayError: () => {},
    loadCachedHistory: () => Promise.resolve(null),
    saveCachedHistory: () => Promise.resolve(),
  };
  const posted: Array<Record<string, unknown>> = [];
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: {
      controller: {
        postMessage: (message: Record<string, unknown>) => posted.push(message),
      },
    },
  });
  try {
    const chat = createChatController(ctx);
    chat.openChat("u1");
    await Promise.resolve();
    await Promise.resolve();
    assertEquals(commands, [{
      cmd: "history",
      args: {
        chat: "u1",
        count: 50,
        markRead: false,
        overtakeSends: true,
      },
    }]);
    // Automatic markCurrentRead respects canAutoRead() === false.
    chat.markCurrentRead();
    assertEquals(commands.length, 1);
    // Explicit manual markCurrentRead(true) sends markRead with force: true.
    chat.markCurrentRead(true);
    assertEquals(commands[1], {
      cmd: "markRead",
      args: { chat: "u1", upTo: "9001", force: true },
    });
    // Opening the chat closes all of its notifications; the read closes
    // those it covers, so one for a later message stays (sw.js).
    assertEquals(
      posted.map(({ type, chat, upTo }) => ({ type, chat, upTo })),
      [
        { type: "clear-chat", chat: "u1", upTo: undefined },
        { type: "clear-chat", chat: "u1", upTo: "9001" },
      ],
    );
  } finally {
    Reflect.deleteProperty(navigator, "serviceWorker");
  }
});

Deno.test("connection reloads once when server asset version changes across reconnect", () => {
  const model = createModel();
  const sockets: FakeSocket[] = [];
  class TrackingSocket extends FakeSocket {
    constructor(url: string) {
      super(url);
      sockets.push(this);
    }
  }
  const origLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  const origSession = Object.getOwnPropertyDescriptor(
    globalThis,
    "sessionStorage",
  );
  let reloads = 0;
  const sessionStore = new Map<string, string>();
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { reload: () => reloads++ },
  });
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => sessionStore.get(k) ?? null,
      setItem: (k: string, v: string) => sessionStore.set(k, v),
    },
  });
  const retries: Array<() => void> = [];
  let unsent = false;
  const waiting: string[] = [];
  try {
    const conn = createConnection({
      model,
      url: "ws://test/api/ws",
      WebSocketClass: TrackingSocket as unknown as typeof WebSocket,
      schedule: (cb: () => void) => {
        retries.push(cb);
        return retries.length;
      },
      cancel: () => {},
      network: new EventTarget(),
      visibility: Object.assign(new EventTarget(), {
        visibilityState: "visible",
      }),
      hasUnsentFiles: () => unsent,
      onUpdateReady: () => waiting.push(model.updateVersion),
    });
    conn.start();
    // Initial version is recorded without reloading.
    sockets[0].emit(
      "message",
      JSON.stringify({ web: "version", version: "aaa111" }),
    );
    assertEquals(model.assetsVersion, "aaa111");
    assertEquals(reloads, 0);
    // Reconnect with same version does not reload.
    sockets[0].emit("close");
    retries.pop()?.();
    sockets[1].emit(
      "message",
      JSON.stringify({ web: "version", version: "aaa111" }),
    );
    assertEquals(reloads, 0);
    // Reconnect with new version reloads once, and guards against reload loop.
    sockets[1].emit("close");
    retries.pop()?.();
    sockets[2].emit(
      "message",
      JSON.stringify({ web: "version", version: "bbb222" }),
    );
    assertEquals(reloads, 1);
    sockets[2].emit(
      "message",
      JSON.stringify({ web: "version", version: "bbb222" }),
    );
    assertEquals(reloads, 1);
    // Unsent files hold a version back until the user asks for it.
    const announce = (version: string) =>
      sockets[2].emit("message", JSON.stringify({ web: "version", version }));
    unsent = true;
    announce("ccc333");
    announce("ccc333");
    assertEquals([reloads, waiting], [1, ["ccc333"]]);
    // A rollback to this page's version leaves nothing to load.
    announce("aaa111");
    conn.reloadForUpdate();
    assertEquals([reloads, waiting], [1, ["ccc333", ""]]);
    announce("ccc333");
    conn.reloadForUpdate();
    assertEquals(reloads, 2);
    // Without files to lose, the next announcement reloads by itself.
    unsent = false;
    announce("ddd444");
    assertEquals(reloads, 3);
    conn.stop();
  } finally {
    if (origLocation) {
      Object.defineProperty(globalThis, "location", origLocation);
    } else delete (globalThis as Record<string, unknown>).location;
    if (origSession) {
      Object.defineProperty(globalThis, "sessionStorage", origSession);
    } else delete (globalThis as Record<string, unknown>).sessionStorage;
  }
});

Deno.test("wake replaces stale half-open socket on resume and retries after cooldown", () => {
  const model = createModel();
  const sockets: FakeSocket[] = [];
  class TrackingSocket extends FakeSocket {
    constructor(url: string) {
      super(url);
      sockets.push(this);
    }
  }
  let clock = 1_000_000;
  const network = new EventTarget();
  const visibility = Object.assign(new EventTarget(), {
    visibilityState: "visible",
  });
  const conn = createConnection({
    model,
    url: "ws://test/api/ws",
    WebSocketClass: TrackingSocket as unknown as typeof WebSocket,
    schedule: () => 1,
    cancel: () => {},
    now: () => clock,
    network,
    visibility,
  });
  conn.start();
  assertEquals(sockets.length, 1);
  sockets[0].emit(
    "message",
    JSON.stringify({ web: "state", state: { updatedAt: clock } }),
  );
  assertEquals(model.connected, true);

  // Within 60s, visibilitychange leaves the live socket alone.
  clock += 60_000;
  visibility.dispatchEvent(new Event("visibilitychange"));
  assertEquals(sockets.length, 1);

  // After > 105s silence (mobile/laptop sleep), visibilitychange replaces the zombie socket.
  clock += 60_000;
  visibility.dispatchEvent(new Event("visibilitychange"));
  assertEquals(sockets.length, 2);
  assertEquals(sockets[0].readyState, 3);

  // If that reconnect fails, burst events within 3s do not storm, but returning after 3s retries.
  sockets[1].close();
  assertEquals(model.connected, false);
  network.dispatchEvent(new Event("online"));
  visibility.dispatchEvent(new Event("visibilitychange"));
  assertEquals(sockets.length, 2);

  clock += 4_000;
  const pageShow = Object.assign(new Event("pageshow"), { persisted: true });
  network.dispatchEvent(pageShow);
  assertEquals(sockets.length, 3);
  conn.stop();
});

Deno.test("history cache enforces LRU eviction, message cap, live events and account isolation", () => {
  const cache = makeHistoryCache(2, 3);
  cache.set("acc-a", "c1", [
    { id: "1", from: "peer", time: 1, text: "old" },
    { id: "2", from: "peer", time: 2, text: "two" },
    { id: "3", from: "peer", time: 3, text: "three" },
    { id: "4", from: "peer", time: 4, text: "four" },
    { id: "p1", pending: true, text: "pending ignored" },
  ]);
  assertEquals(
    cache.get("acc-a", "c1")?.map((m: { id: string }) => m.id),
    ["2", "3", "4"],
  );
  // Touch c1 then add c2 and c3 -> c2 is evicted (c1 was touched more recently? No, c1 touched before c2, so c1 evicted when c3 added).
  cache.set("acc-a", "c2", [{ id: "10", from: "peer", time: 10, text: "c2" }]);
  assertEquals(cache.get("acc-a", "c1")?.length, 3); // c1 is now MRU
  cache.set("acc-a", "c3", [{ id: "20", from: "peer", time: 20, text: "c3" }]);
  assertEquals(cache.size(), 2);
  assertEquals(cache.get("acc-a", "c2"), null);
  assertEquals(cache.get("acc-b", "c1"), null);

  cache.apply("acc-a", "c1", {
    kind: "message",
    message: { id: "5", from: "peer", time: 5, text: "five" },
  });
  assertEquals(
    cache.get("acc-a", "c1")?.map((m: { id: string }) => m.id),
    ["3", "4", "5"],
  );
  cache.clear();
  assertEquals(cache.size(), 0);
});

Deno.test("chat controller renders cached history immediately on reopen and replaces with fresh rows", async () => {
  type Row = { id: string; from: string; time: number; text: string };
  const model: Omit<ReturnType<typeof createModel>, "messages"> & {
    messages: Row[];
  } = { ...createModel(), messages: [] };
  model.account = "me";
  const pendingHistory: Array<(rows: Row[]) => void> = [];
  const focusCalls: boolean[] = [];
  const ctx = {
    model,
    command: (cmd: string) => {
      if (cmd === "history") {
        return new Promise<Row[]>((resolve) => pendingHistory.push(resolve));
      }
      return Promise.resolve([]);
    },
    canAutoRead: () => false,
    autoReadEnabled: () => false,
    saveComposer: () => {},
    closeStickerPicker: () => {},
    setMentionOpen: () => {},
    hideChat: () => {},
    showChat: () => {},
    showChatList: () => {},
    reportFocus: () => {},
    restoreComposer: () => {},
    renderActiveHeader: () => {},
    renderChats: () => {},
    renderMessages: () => {},
    focusComposer: (auto = false) => focusCalls.push(auto),
    updateMentionPicker: () => {},
    reconcilePending: () => {},
    displayError: () => {},
    loadCachedHistory: () => Promise.resolve(null),
    saveCachedHistory: () => Promise.resolve(),
  };
  const chat = createChatController(ctx);
  chat.openChat("u1");
  assertEquals(focusCalls, [true]);
  assertEquals(model.messages, []);
  pendingHistory.shift()!([{ id: "1", from: "peer", time: 1, text: "first" }]);
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(model.messages.map((m) => m.id), ["1"]);

  // Switch away, receive a live background message for u1, then reopen u1.
  chat.openChat("u2");
  pendingHistory.shift()!([{ id: "2", from: "peer", time: 2, text: "other" }]);
  await Promise.resolve();
  await Promise.resolve();

  chat.cacheHistoryEvent("u1", {
    kind: "message",
    message: { id: "3", from: "peer", time: 3, text: "bg" },
  });
  chat.openChat("u1");
  // Cached + background-updated messages are visible immediately before history resolves.
  assertEquals(model.messages.map((m) => m.id), ["1", "3"]);
  // Authoritative history response cleanly replaces the cache-seeded list.
  pendingHistory.shift()!([
    { id: "1", from: "peer", time: 1, text: "first" },
    { id: "3", from: "peer", time: 3, text: "bg" },
    { id: "4", from: "peer", time: 4, text: "fresh" },
  ]);
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(model.messages.map((m) => m.id), ["1", "3", "4"]);

  // Closing the chat (account switch / logout) clears the cache.
  chat.closeChat();
  chat.openChat("u1");
  assertEquals(model.messages, []);
  pendingHistory.shift()!([]);
  await Promise.resolve();
});

Deno.test("failed cached history preserves live messages across a short reconnect resync", async () => {
  type Row = {
    id: string;
    from: string;
    time: number;
    text: string;
    readBy?: { count: number; all: boolean };
  };
  const model: Omit<ReturnType<typeof createModel>, "messages"> & {
    messages: Row[];
  } = { ...createModel(), messages: [] };
  model.account = "me";
  model.boot = "boot";
  const pendingHistory: Array<{
    resolve: (rows: Row[]) => void;
    reject: (err: Error) => void;
  }> = [];
  const ctx = {
    model,
    command: (cmd: string) => {
      if (cmd === "history") {
        return new Promise<Row[]>((resolve, reject) =>
          pendingHistory.push({ resolve, reject })
        );
      }
      return Promise.resolve([]);
    },
    canAutoRead: () => false,
    autoReadEnabled: () => false,
    messageSound: () => {},
    saveComposer: () => {},
    closeStickerPicker: () => {},
    setMentionOpen: () => {},
    hideChat: () => {},
    showChat: () => {},
    showChatList: () => {},
    reportFocus: () => {},
    restoreComposer: () => {},
    renderActiveHeader: () => {},
    renderChats: () => {},
    renderMessages: () => {},
    focusComposer: () => {},
    updateMentionPicker: () => {},
    reconcilePending: () => {},
    displayError: () => {},
    cacheHistoryEvent: (c: string, ev: object) => chat.cacheHistoryEvent(c, ev),
    clearHistoryCache: () => chat.clearHistoryCache(),
    applyEvent: (ev: object, render: boolean) => state.applyEvent(ev, render),
    loadCachedHistory: () => Promise.resolve(null),
    saveCachedHistory: () => Promise.resolve(),
    loadCachedSnapshot: () => Promise.resolve(null),
    saveCachedSnapshot: () => Promise.resolve(),
    clearAccountCache: () => Promise.resolve(),
    clearAllLocalCache: () => Promise.resolve(),
    clearMediaCache: () => Promise.resolve(),
  };
  const state = createStateController(ctx);
  const chat = createChatController(ctx);

  // Seed cache for DM u1 (with own message so we can also test DM read receipt).
  chat.openChat("u1");
  pendingHistory.shift()!.resolve([
    { id: "1", from: "me", time: 1, text: "hi" },
  ]);
  await Promise.resolve();
  await Promise.resolve();

  // Switch away, receive a DM read receipt in background, then reopen u1.
  chat.openChat("u2");
  pendingHistory.shift()!.resolve([
    { id: "2", from: "peer", time: 2, text: "u2" },
  ]);
  await Promise.resolve();
  await Promise.resolve();

  state.onFrame({
    boot: "boot",
    event: { seq: 1, kind: "read", chat: "u1", by: "u1", upTo: "1" },
  });
  chat.openChat("u1");
  assertEquals(model.messages[0]?.readBy, { count: 1, all: true });

  // First history fetch rejects (offline): the cached message remains on screen.
  pendingHistory.shift()!.reject(new Error("offline"));
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(model.loading, false);
  assertEquals(model.messages.map((m) => m.id), ["1"]);

  // A live message arrives while viewing u1.
  state.onFrame({
    boot: "boot",
    event: {
      seq: 2,
      kind: "message",
      chat: "u1",
      message: { id: "10", from: "peer", time: 10, text: "live during outage" },
    },
  });
  assertEquals(model.messages.map((m) => m.id), ["1", "10"]);

  // Reconnect triggers loadHistory which returns only a short head page:
  // the live message must NOT be dropped. The cached row was never confirmed
  // and may have missing messages after it, so the page replaces it.
  const resync = chat.loadHistory("u1", false);
  pendingHistory.shift()!.resolve([
    { id: "11", from: "peer", time: 11, text: "head" },
  ]);
  await resync;
  assertEquals(model.messages.map((m) => m.id), ["10", "11"]);

  // A confirmed replay gap invalidates all pre-gap rows. A failed reload
  // must not re-cache them alongside the next live message.
  const clears: string[] = [];
  let painted = model.messages.map((m) => m.id);
  Object.assign(ctx, {
    clearCachedHistories: (account: string) => clears.push(account),
    clearHistoryCache: chat.clearHistoryCache,
    renderMessages: () => {
      painted = model.messages.map((m) => m.id);
    },
  });
  model.connected = model.hydrated = true;
  state.onFrame({
    web: "events",
    events: {
      bootId: "boot",
      streamId: "s",
      truncated: true,
      reason: "gap",
      events: [],
      seq: 2,
    },
  });
  assertEquals(painted, []);
  assertEquals(pendingHistory.length, 0);
  model.hydrated = false;
  assertEquals(clears, ["me"]);
  const recovery = chat.loadHistory("u1", false);
  state.onFrame({
    boot: "boot",
    event: {
      seq: 3,
      kind: "message",
      chat: "u1",
      message: { id: "12", from: "peer", time: 12, text: "after gap" },
    },
  });
  pendingHistory.shift()!.reject(new Error("offline"));
  await recovery;
  assertEquals(model.messages.map((m) => m.id), ["12"]);
  chat.openChat("u2");
  pendingHistory.shift()!.resolve([]);
  await Promise.resolve();
  chat.openChat("u1");
  assertEquals(model.messages.map((m) => m.id), ["12"]);
  pendingHistory.shift()!.resolve(model.messages.slice());
  await Promise.resolve();

  // A restriction defers recovery, but pre-gap older pages are already stale.
  const older = chat.loadOlder();
  assertEquals(model.loadingOlder, true);
  const pending = {
    id: "local",
    from: "me",
    time: 12,
    text: "unsent",
    chat: "u1",
    pending: true,
    requestId: "r1",
    status: "queued",
  };
  model.queued.set("r1", pending);
  model.messages.push(pending);
  Object.assign(model, {
    state: { link: { reason: "restricted" } },
    connected: true,
  });
  chat.clearHistoryCache(true);
  assertEquals(model.loadingOlder, false);
  pendingHistory.shift()!.resolve([{
    id: "0",
    from: "peer",
    time: 0,
    text: "too late",
  }]);
  await older;
  assertEquals(model.messages.map((m) => m.id), ["local"]);
  state.onFrame({
    boot: "boot",
    event: {
      seq: 4,
      kind: "message",
      chat: "u1",
      message: { id: "13", from: "peer", time: 13, text: "after second gap" },
    },
  });
  // Switching during recovery keeps both visible and buffered post-gap rows.
  Object.assign(model, { state: { link: { push: "up" } } });
  const delayed = chat.loadHistory("u1", false);
  state.onFrame({
    boot: "boot",
    event: {
      seq: 5,
      kind: "message",
      chat: "u1",
      message: { id: "14", from: "peer", time: 14, text: "buffered" },
    },
  });
  chat.openChat("u2");
  pendingHistory.shift()!.resolve([]);
  await delayed;
  pendingHistory.shift()!.reject(new Error("offline"));
  await Promise.resolve();
  assertEquals(model.messages, []);
  chat.openChat("u1");
  assertEquals(model.messages.map((m) => m.id), ["local", "13", "14"]);
  chat.clearHistoryCache(true);
  pendingHistory.shift()!.resolve([{
    id: "11",
    from: "peer",
    time: 11,
    text: "retired",
  }]);
  await Promise.resolve();
  assertEquals(model.messages.map((m) => m.id), ["local"]);
});

Deno.test("visibleChats unreadOnly filter keeps unread chats in priority order and retains active chat", () => {
  const chats = [
    { mid: "c1", name: "Pinned Read", pinned: true, unread: 0 },
    { mid: "c2", name: "Pinned Unread", pinned: true, unread: 2 },
    { mid: "c3", name: "Muted Unread", muted: true, unread: 4 },
    { mid: "c4", name: "Active Unread", unread: 1 },
    { mid: "c5", name: "Normal Read", unread: 0 },
    { mid: "c6", name: "Hidden Unread", hidden: true, unread: 3 },
  ];
  assertEquals(
    visibleChats(chats, "", true).map((c: { mid: string }) => c.mid),
    ["c2", "c4", "c3"],
  );
  assertEquals(
    visibleChats(chats, "", true, "c5").map((c: { mid: string }) => c.mid),
    ["c2", "c4", "c3", "c5"],
  );
  assertEquals(
    visibleChats(chats, "unread", true).map((c: { mid: string }) => c.mid),
    ["c2", "c4", "c3", "c6"],
  );
});

Deno.test("groupChats puts uncategorized official chats in their own group after the rest", () => {
  const chats = [
    { mid: "u1", name: "Shop", official: true, unread: 0 },
    { mid: "u2", name: "Bank", official: true, muted: true, unread: 3 },
    { mid: "u3", name: "Pinned Shop", official: true, pinned: true },
    { mid: "u4", name: "Sorted Shop", official: true, category: "Fun" },
    { mid: "u5", name: "Hidden Shop", official: true, hidden: true },
    { mid: "u6", name: "Friend" },
    { mid: "u7", name: "Not Official", official: false },
  ];
  const mids = (rows: { mid: string }[]) => rows.map((chat) => chat.mid);
  const groups = groupChats(chats, "", false, "", ["Fun"]);
  assertEquals(mids(groups.pinned), ["u3"]);
  assertEquals(groups.sections.map((s: { name: string }) => s.name), ["Fun"]);
  assertEquals(mids(groups.sections[0].chats), ["u4"]);
  assertEquals(mids(groups.rest), ["u6", "u7"]);
  assertEquals(mids(groups.official), ["u1", "u2"]);
  assertEquals(
    mids(visibleChats(chats, "", false, "", ["Fun"])),
    ["u3", "u4", "u6", "u7", "u1", "u2"],
  );
  // A search finds the hidden one last among the rest, ahead of the section.
  assertEquals(
    mids(visibleChats(chats, "shop", false, "", ["Fun"])),
    ["u3", "u4", "u5", "u1"],
  );
  // No official row: the group is empty and the order is as before.
  const plain = chats.filter((chat) => chat.official !== true);
  assertEquals(groupChats(plain, "").official, []);
  assertEquals(mids(visibleChats(plain, "")), ["u6", "u7"]);
});

Deno.test("groupChats lists an unread official chat with the other unread chats", () => {
  const chats = [
    { mid: "u1", name: "Read Shop", official: true },
    { mid: "u2", name: "Friend" },
    { mid: "u3", name: "Bank", official: true, unread: 3 },
    { mid: "u4", name: "Waiting", unread: 1 },
    { mid: "u5", name: "Muted Shop", official: true, muted: true, unread: 5 },
    { mid: "u6", name: "Hidden Shop", official: true, hidden: true, unread: 2 },
  ];
  const mids = (rows: { mid: string }[]) => rows.map((chat) => chat.mid);
  const groups = groupChats(chats, "");
  assertEquals(mids(groups.rest), ["u3", "u4", "u2"]);
  assertEquals(mids(groups.official), ["u1", "u5"]);
  // Once read it goes back, unless it is the open chat that was listed there.
  const read = chats.map((chat) =>
    chat.mid === "u3" ? { ...chat, unread: 0 } : chat
  );
  assertEquals(mids(groupChats(read, "").official), ["u1", "u3", "u5"]);
  const open = groupChats(read, "", false, "u3", [], "u3");
  assertEquals(mids(open.rest), ["u4", "u2", "u3"]);
  assertEquals(mids(open.official), ["u1", "u5"]);
  // Muting the open chat sends it back at once.
  const muted = read.map((chat) =>
    chat.mid === "u3" ? { ...chat, muted: true } : chat
  );
  assertEquals(
    mids(groupChats(muted, "", false, "u3", [], "u3").official),
    ["u1", "u3", "u5"],
  );
});

Deno.test("shouldAutoFocusComposer skips narrow or coarse-pointer viewports", () => {
  const fine = () => ({ matches: false });
  const coarse = () => ({ matches: true });
  assertEquals(shouldAutoFocusComposer(1280, fine), true);
  assertEquals(shouldAutoFocusComposer(700, fine), false);
  assertEquals(shouldAutoFocusComposer(1024, coarse), false);
  assertEquals(shouldAutoFocusComposer(390, coarse), false);
});

Deno.test("updateAppBadge sets count when unread > 0 and clears at 0", () => {
  const calls: Array<[string, number | undefined]> = [];
  const nav = {
    setAppBadge: (n: number) => {
      calls.push(["set", n]);
      return Promise.resolve();
    },
    clearAppBadge: () => {
      calls.push(["clear", undefined]);
      return Promise.resolve();
    },
  };
  updateAppBadge(5, nav);
  updateAppBadge(0, nav);
  updateAppBadge(-1, nav);
  assertEquals(calls, [["set", 5], ["clear", undefined], ["clear", undefined]]);
  // Missing APIs or rejected promises never throw.
  updateAppBadge(3, {});
  updateAppBadge(3, { setAppBadge: () => Promise.reject(new Error("denied")) });
});

type FakeNotification = {
  data: { profile?: string; chat: string; msg: string };
  closed: boolean;
  close: () => void;
};
function fakeNotification(
  chat: string,
  msg: string,
  profile: string | undefined = "default",
): FakeNotification {
  const item: FakeNotification = {
    data: profile === undefined ? { chat, msg } : { profile, chat, msg },
    closed: false,
    close: () => {
      item.closed = true;
    },
  };
  return item;
}
const clearFrame = (id: string, chat: string, upTo: string) =>
  `id: ${id}\nevent: clear\ndata: ${JSON.stringify({ chat, upTo })}\n\n`;
/** The page's reconciler against a scripted /api/notices?kind=clear. */
function clearsHarness(
  { permission = "granted", profile = "default", status = 200 } = {},
) {
  let answer = status;
  let granted = permission;
  const shown: FakeNotification[] = [];
  let lists = 0;
  let workerAnswers = true;
  /** Set: the next closeRead waits for settleClose(). */
  let holdClose = false;
  let settleClose = (_ok: boolean) => {};
  /** The watchdog timers the reconciler armed, in order. */
  const timers: Array<{ fire: () => void; ms: number; live: boolean }> = [];
  /** Runs once, inside the next watchdog cancel. */
  let onCancel: (() => void) | null = null;
  const asked: Array<Array<[string, string]>> = [];
  const waits: number[] = [];
  let releaseWait = () => {};
  const requests: Array<{
    lastId: string;
    aborted: () => boolean;
    write: (text: string) => void;
    end: () => void;
  }> = [];
  const listeners: Array<() => void> = [];
  const workerListeners = new Map<
    string,
    Array<(event: { data?: unknown }) => void>
  >();
  const workerEvent = (type: string, data?: unknown) => {
    for (const listener of workerListeners.get(type) ?? []) listener({ data });
  };
  const page = {
    hidden: false,
    addEventListener: (_type: string, listener: () => void) => {
      listeners.push(listener);
    },
  };
  const encoder = new TextEncoder();
  const reconciler = createNotificationReconciler({
    page,
    worker: {
      addEventListener: (type, listener) => {
        workerListeners.set(type, [
          ...(workerListeners.get(type) ?? []),
          listener,
        ]);
      },
    },
    profile: () => profile,
    permission: () => granted,
    // sw.js "close-read", whose rule server_test.ts pins.
    closeRead: async (cursors) => {
      lists++;
      asked.push(cursors);
      if (holdClose) {
        holdClose = false;
        const ok = await new Promise<boolean>((resolve) => {
          settleClose = resolve;
        });
        if (!ok) throw new Error("no answer");
      }
      if (!workerAnswers) throw new Error("no answer");
      const cleared = new Map(
        cursors.map(([chat, upTo]) => [chat, BigInt(upTo)]),
      );
      let left = false;
      for (const item of shown) {
        if (item.closed) continue;
        const upTo = cleared.get(item.data.chat);
        if (
          /^\d+$/.test(item.data.msg) && upTo !== undefined &&
          BigInt(item.data.msg) <= upTo
        ) item.close();
        else left = true;
      }
      return left;
    },
    fetchClears: (init) => {
      const signal = init.signal as AbortSignal;
      let stream: ReadableStreamDefaultController<Uint8Array> | null = null;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          stream = controller;
        },
      });
      signal.addEventListener("abort", () => {
        try {
          stream?.error(new DOMException("aborted", "AbortError"));
        } catch { /* already closed */ }
      });
      requests.push({
        lastId: (init.headers as Record<string, string>)["Last-Event-ID"],
        aborted: () => signal.aborted,
        write: (text) => stream?.enqueue(encoder.encode(text)),
        end: () => stream?.close(),
      });
      return Promise.resolve(
        answer === 200
          ? new Response(body)
          : new Response(null, { status: answer }),
      );
    },
    wait: (ms) => {
      waits.push(ms);
      return new Promise((resolve) => {
        releaseWait = () => resolve();
      });
    },
    timeout: (fire, ms) => {
      const timer = { fire, ms, live: true };
      timers.push(timer);
      return () => {
        timer.live = false;
        const hook = onCancel;
        onCancel = null;
        hook?.();
      };
    },
  });
  return {
    page,
    shown,
    requests,
    waits,
    reconciler,
    asked,
    lists: () => lists,
    workerAnswers: (next: boolean) => {
      workerAnswers = next;
    },
    permit: (next: string) => {
      granted = next;
    },
    holdClose: () => {
      holdClose = true;
    },
    settleClose: (ok: boolean) => settleClose(ok),
    /** The live watchdog timers' delays. */
    watchdogs: () => timers.filter((t) => t.live).map((t) => t.ms),
    /** No byte for STALL_MS: the live watchdog fires. */
    stall: () => {
      const live = timers.filter((t) => t.live);
      assertEquals(live.length, 1, "one watchdog at a time");
      live[0].live = false;
      live[0].fire();
    },
    /** Runs `hook` once, inside the next watchdog cancel. */
    onNextCancel: (hook: () => void) => {
      onCancel = hook;
    },
    /** A new service worker took control of the page. */
    controllerChange: () => workerEvent("controllerchange"),
    answer: (next: number) => {
      answer = next;
    },
    release: () => releaseWait(),
    visibility: (hidden: boolean) => {
      page.hidden = hidden;
      for (const listener of listeners) listener();
    },
    /** sw.js showed a push: it tells the pages. */
    push: (item: FakeNotification) => {
      shown.push(item);
      workerEvent("message", { type: "notification-shown" });
    },
    open: () =>
      shown.filter((item) => !item.closed).map((item) =>
        `${item.data.chat} ${item.data.msg}`
      ),
  };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

Deno.test("readFrames keeps a frame cut across reads for the next one", () => {
  const first = readFrames(
    `retry: 5000\n\n${clearFrame("b.1", "a", "1")}:hb\n\nid: b.2\nev`,
  );
  assertEquals(first.frames, [
    { id: "", event: "", data: "" },
    { id: "b.1", event: "clear", data: '{"chat":"a","upTo":"1"}' },
    { id: "", event: "", data: "" },
  ]);
  assertEquals(first.rest, "id: b.2\nev");
  const second = readFrames(`${first.rest}ent: clear\ndata: {}\n\n`);
  assertEquals(second.frames, [{ id: "b.2", event: "clear", data: "{}" }]);
  assertEquals(second.rest, "");
});

Deno.test("clears close covered notifications once per batch, and a hidden page drops the stream", async () => {
  const h = clearsHarness();
  h.shown.push(
    fakeNotification("a", "100"),
    fakeNotification("a", "300"),
    fakeNotification("b", "50"),
    fakeNotification("a", "call-1"),
  );
  // Nothing before the daemon's state proves the page is signed in.
  h.visibility(false);
  await settle();
  assertEquals(h.requests.length, 0, "before sign-in");
  h.reconciler.syncNotifications("acct");
  await settle();
  assertEquals(
    h.requests.map((r) => r.lastId),
    ["all"],
    "cold open asks for the ring",
  );

  h.requests[0].write(clearFrame("b.1", "a", "200"));
  await settle();
  assertEquals(h.open(), ["a 300", "b 50", "a call-1"]);
  assertEquals(h.lists(), 1);
  assertEquals(h.asked, [[["a", "200"]]], "the worker gets the cursors");

  h.requests[0].write(
    clearFrame("b.2", "a", "300") + clearFrame("b.3", "b", "40"),
  );
  await settle();
  assertEquals(h.open(), ["b 50", "a call-1"], "b's read stops before 50");
  assertEquals(h.lists(), 2, "one listing for the chunk");

  // A replayed clear moves nothing, and every state frame calls sync: neither
  // lists notifications nor opens another stream.
  h.requests[0].write(clearFrame("b.4", "a", "250"));
  for (let i = 0; i < 50; i++) h.reconciler.syncNotifications("acct");
  await settle();
  assertEquals(h.lists(), 2);
  assertEquals(h.requests.length, 1);

  h.visibility(true);
  await settle();
  assert(h.requests[0].aborted(), "hidden page drops the stream");
  assertEquals(h.requests.length, 1);
  // A push delivered after its clear, while hidden, closes on return; the
  // stream resumes from the last id.
  h.shown.push(fakeNotification("a", "260"));
  h.visibility(false);
  await settle();
  assertEquals(h.open(), ["b 50", "a call-1"]);
  assertEquals(h.requests.map((r) => r.lastId), ["all", "b.4"]);
  assertEquals(h.waits, [], "no retry delay for a page that came back");
});

Deno.test("clears: no stream without permission, off the default profile, or with no ring; drops retry with backoff", async () => {
  for (
    const options of [
      { permission: "default" },
      { permission: "denied" },
      { profile: "work" },
    ]
  ) {
    const h = clearsHarness(options);
    h.reconciler.syncNotifications("acct");
    await settle();
    assertEquals(h.requests.length, 0, JSON.stringify(options));
  }
  for (const status of [403, 404]) {
    const h = clearsHarness({ status });
    h.reconciler.syncNotifications("acct");
    await settle();
    h.visibility(true);
    h.visibility(false);
    h.reconciler.syncNotifications("acct");
    await settle();
    assertEquals(h.requests.length, 1, `${status} stops for good`);
    assertEquals(h.waits, []);
  }
  const busy = clearsHarness({ status: 503 });
  busy.reconciler.syncNotifications("acct");
  await settle();
  busy.release();
  await settle();
  assertEquals(busy.waits, [5000, 10000]);
  assertEquals(busy.requests.length, 2);

  const ended = clearsHarness();
  ended.reconciler.syncNotifications("acct");
  await settle();
  ended.requests[0].write(clearFrame("b.7", "a", "1"));
  ended.requests[0].end();
  await settle();
  assertEquals(ended.waits, [5000], "a stream that ends retries");
  ended.release();
  await settle();
  assertEquals(ended.requests.map((r) => r.lastId), ["all", "b.7"]);
});

Deno.test("clears: a push after its clear closes on arrival; no listing while none can be shown", async () => {
  const h = clearsHarness();
  h.reconciler.syncNotifications("acct");
  await settle();
  // Read in the panel before the push reached the phone.
  h.requests[0].write(clearFrame("b.1", "a", "300"));
  await settle();
  assertEquals(h.lists(), 1);
  // Nothing is shown, so the next reads do not list again.
  h.requests[0].write(clearFrame("b.2", "a", "301"));
  h.requests[0].write(clearFrame("b.3", "c", "5"));
  await settle();
  assertEquals(h.lists(), 1, "no listing while none can be shown");
  h.push(fakeNotification("a", "300"));
  await settle();
  assertEquals(h.open(), [], "closed when the worker shows it");
  // Another chat's notification stays and keeps the listings on.
  h.push(fakeNotification("b", "9"));
  await settle();
  const lists = h.lists();
  h.requests[0].write(clearFrame("b.4", "a", "302"));
  await settle();
  assertEquals(h.open(), ["b 9"]);
  assertEquals(h.lists(), lists + 1);

  // A worker older than the page never answers; the next clear asks again.
  h.workerAnswers(false);
  h.requests[0].write(clearFrame("b.5", "b", "8"));
  await settle();
  h.workerAnswers(true);
  h.requests[0].write(clearFrame("b.6", "b", "9"));
  await settle();
  assertEquals(h.lists(), lists + 3);
  assertEquals(h.open(), []);
});

Deno.test("clears: 401 waits for the next state; return cuts the retry delay; a new account starts over", async () => {
  const h = clearsHarness({ status: 401 });
  h.reconciler.syncNotifications("acct");
  await settle();
  h.visibility(true);
  h.visibility(false);
  await settle();
  assertEquals(h.requests.length, 1, "401 stops");
  assertEquals(h.waits, []);
  h.answer(503);
  h.reconciler.syncNotifications("acct");
  await settle();
  assertEquals(h.requests.length, 2, "the next state starts it again");
  assertEquals(h.waits, [5000]);
  h.release();
  await settle();
  assertEquals(h.waits, [5000, 10000]);
  // State frames do not cut the delay; coming back does.
  h.reconciler.syncNotifications("acct");
  await settle();
  assertEquals(h.requests.length, 3);
  h.answer(200);
  h.visibility(true);
  h.visibility(false);
  await settle();
  assertEquals(
    h.requests.length,
    4,
    "hidden ends the delay; back in front reconnects at once",
  );

  h.requests[3].write(clearFrame("b.1", "a", "200"));
  await settle();
  h.shown.push(fakeNotification("a", "100"));
  h.reconciler.syncNotifications("other");
  await settle();
  assert(h.requests[3].aborted(), "the old account's stream ends");
  assertEquals(
    h.requests.at(-1)?.lastId,
    "all",
    "a new account asks for the ring",
  );
  h.visibility(true);
  h.visibility(false);
  await settle();
  assertEquals(h.open(), ["a 100"], "the old account's reads do not apply");
  h.reconciler.syncNotifications("");
  await settle();
  assert(h.requests.at(-1)?.aborted(), "signed out of LINE ends the stream");
});

Deno.test("clears: a stream quiet past the heartbeat reconnects at once from the last id", async () => {
  const h = clearsHarness();
  h.reconciler.syncNotifications("acct");
  await settle();
  assertEquals(h.watchdogs(), [75000], "armed from the connect");
  h.requests[0].write(clearFrame("b.1", "a", "1") + ":hb\n\n");
  await settle();
  assertEquals(h.watchdogs(), [75000], "each read starts it over");
  // A phone that changed networks keeps a socket that never errors.
  h.stall();
  await settle();
  assert(h.requests[0].aborted());
  assertEquals(h.requests.map((r) => r.lastId), ["all", "b.1"]);
  assertEquals(h.waits, [], "no retry delay");
  h.visibility(true);
  await settle();
  assertEquals(h.watchdogs(), [], "a dropped stream leaves no timer");
});

Deno.test("clears: a new service worker, a failed round and a granted permission each ask again without waiting for a clear", async () => {
  const h = clearsHarness();
  h.controllerChange();
  await settle();
  assertEquals(h.lists(), 0, "nothing before the daemon's state");
  h.shown.push(fakeNotification("a", "100"), fakeNotification("b", "50"));
  h.reconciler.syncNotifications("acct");
  await settle();
  // The page loaded under a worker too old to answer "close-read".
  h.workerAnswers(false);
  h.requests[0].write(clearFrame("b.1", "a", "100"));
  await settle();
  assertEquals(h.open(), ["a 100", "b 50"]);
  h.workerAnswers(true);
  h.controllerChange();
  await settle();
  assertEquals(h.open(), ["b 50"], "the new worker closes it");

  // A clear that lands while a round is out is asked about after it, even
  // when that round fails.
  h.holdClose();
  h.requests[0].write(clearFrame("b.2", "c", "1"));
  await settle();
  const lists = h.lists();
  h.requests[0].write(clearFrame("b.3", "b", "50"));
  await settle();
  assertEquals(h.lists(), lists, "one round at a time");
  h.settleClose(false);
  await settle();
  assertEquals(h.lists(), lists + 1);
  assertEquals(h.open(), []);

  // Turned on in Settings after the state arrived: no wait for the next one.
  const later = clearsHarness({ permission: "default" });
  later.reconciler.refreshNotifications();
  later.permit("granted");
  later.reconciler.refreshNotifications();
  await settle();
  assertEquals(later.requests.length, 0, "not before the daemon's state");
  later.permit("default");
  later.reconciler.syncNotifications("acct");
  await settle();
  assertEquals(later.requests.length, 0);
  later.permit("granted");
  later.reconciler.refreshNotifications();
  await settle();
  assertEquals(later.requests.length, 1);
  later.reconciler.refreshNotifications();
  await settle();
  assertEquals(later.requests.length, 1, "one stream");
});

Deno.test("clears: a state that lands as the loop ends starts the stream again", async () => {
  const h = clearsHarness({ status: 401 });
  // The 401 ends the loop; its last step cancels the watchdog. A state
  // queued from there runs before anything a turn later.
  h.onNextCancel(() =>
    queueMicrotask(() => {
      h.answer(200);
      h.reconciler.syncNotifications("acct");
    })
  );
  h.reconciler.syncNotifications("acct");
  await settle();
  assertEquals(h.requests.length, 2);
});

Deno.test("clears: the worker gets the 2000 most recently read chats, newest last", async () => {
  const h = clearsHarness();
  // A call is never closed by a read, so every batch asks the worker.
  h.shown.push(fakeNotification("z", "call-1"));
  h.reconciler.syncNotifications("acct");
  await settle();
  h.requests[0].write(
    Array.from({ length: 2001 }, (_, i) => clearFrame(`b.${i}`, `c${i}`, "1"))
      .join(""),
  );
  await settle();
  const first = h.asked.at(-1)!;
  assertEquals(first.length, 2000);
  assertEquals([first[0], first.at(-1)], [["c1", "1"], ["c2000", "1"]]);
  h.requests[0].write(clearFrame("b.x", "c1", "2"));
  await settle();
  const next = h.asked.at(-1)!;
  assertEquals(next.length, 2000);
  assertEquals([next[0], next.at(-1)], [["c2", "1"], ["c1", "2"]]);
});

Deno.test("askWorkerToClose posts close-read with a reply port and reads whether any stay", async () => {
  const posted: unknown[] = [];
  const container = (reply: ((port: MessagePort) => void) | null) => ({
    getRegistration: () =>
      Promise.resolve({
        active: {
          postMessage: (message: unknown, transfer: MessagePort[]) => {
            posted.push(message);
            assert(transfer[0] instanceof MessagePort);
            reply?.(transfer[0]);
            setTimeout(() => transfer[0].close(), 30);
          },
        },
      }),
  });
  const cursors: Array<[string, string]> = [["a", "1"]];
  assertEquals(await askWorkerToClose(cursors, undefined), false);
  assertEquals(
    await askWorkerToClose(cursors, {
      getRegistration: () => Promise.resolve(undefined),
    }),
    false,
  );
  assertEquals(
    await askWorkerToClose(cursors, {
      getRegistration: () => Promise.resolve({ active: null }),
    }),
    false,
    "no worker can have shown one",
  );
  assertEquals(posted, []);
  assertEquals(
    await askWorkerToClose(
      cursors,
      container((port) => port.postMessage({ left: false })),
    ),
    false,
  );
  assertEquals(
    await askWorkerToClose(cursors, container((port) => port.postMessage({}))),
    true,
  );
  assertEquals(posted, [
    { type: "close-read", cursors },
    { type: "close-read", cursors },
  ]);
  await assertRejects(
    () => askWorkerToClose(cursors, container(null), 10),
    Error,
    "no answer",
  );
  await new Promise((resolve) => setTimeout(resolve, 40));
});

Deno.test("photo compression skips PNG, small, non-image, animated AVIF/WebP and downscales large camera photos", async () => {
  const jpegHead = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
  const pngHead = new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
  ]);
  const animWebp = new Uint8Array(24);
  const enc = new TextEncoder();
  animWebp.set(enc.encode("RIFF0000WEBPVP8X"), 0);
  animWebp[20] = 0x02;
  const staticWebp = new Uint8Array(24);
  staticWebp.set(enc.encode("RIFF0000WEBPVP8 "), 0);
  const animAvif = new Uint8Array(24);
  animAvif[3] = 24;
  animAvif.set(enc.encode("ftypavis"), 4);
  animAvif.set(enc.encode("mif1avif"), 16);
  const compatAnimAvif = new Uint8Array(24);
  compatAnimAvif[3] = 24;
  compatAnimAvif.set(enc.encode("ftypavif"), 4);
  compatAnimAvif.set(enc.encode("mif1avis"), 16);
  const staticAvif = new Uint8Array(24);
  staticAvif[3] = 24;
  staticAvif.set(enc.encode("ftypavif"), 4);
  staticAvif.set(enc.encode("mif1miaf"), 16);

  assertEquals(
    shouldCompressPhoto("image", COMPRESS_MIN_BYTES, jpegHead),
    false,
  );
  assertEquals(
    shouldCompressPhoto("image", COMPRESS_MIN_BYTES + 1, jpegHead),
    true,
  );
  // PNG screenshots/transparency are never converted to JPEG.
  assertEquals(
    shouldCompressPhoto("image", COMPRESS_MIN_BYTES + 1, pngHead),
    false,
  );
  assertEquals(
    shouldCompressPhoto("image", COMPRESS_MIN_BYTES + 1, staticWebp),
    true,
  );
  assertEquals(
    shouldCompressPhoto("image", COMPRESS_MIN_BYTES + 1, animAvif),
    false,
  );
  assertEquals(
    shouldCompressPhoto("image", COMPRESS_MIN_BYTES + 1, compatAnimAvif),
    false,
  );
  assertEquals(
    shouldCompressPhoto("image", COMPRESS_MIN_BYTES + 1, staticAvif),
    true,
  );
  assertEquals(
    shouldCompressPhoto("gif", COMPRESS_MIN_BYTES + 1, jpegHead),
    false,
  );
  assertEquals(
    shouldCompressPhoto("video", COMPRESS_MIN_BYTES + 1, jpegHead),
    false,
  );
  assertEquals(
    shouldCompressPhoto("image", COMPRESS_MIN_BYTES + 1, animWebp),
    false,
  );

  assertEquals(scaledDimensions(4000, 3000, 2048), {
    width: 2048,
    height: 1536,
  });
  assertEquals(scaledDimensions(1200, 900, 2048), { width: 1200, height: 900 });
  assertEquals(jpegFileName("IMG_001.HEIC"), "IMG_001.jpg");
  assertEquals(jpegFileName("photo.jpeg"), "photo.jpeg");

  const big = new File([new Uint8Array(4096)], "shot.webp", {
    type: "image/webp",
  });
  let closed = false;
  let receivedOptions: unknown = null;
  const compressed = await compressPhoto(big, jpegHead, {
    decode: (_file: File, options?: unknown) => {
      receivedOptions = options;
      return Promise.resolve({
        width: 4000,
        height: 3000,
        close: () => {
          closed = true;
        },
      });
    },
    encode: (_bitmap: unknown, width: number, height: number) => {
      assertEquals([width, height], [2048, 1536]);
      return Promise.resolve(
        new Blob([new Uint8Array(512)], { type: "image/jpeg" }),
      );
    },
  });
  assertEquals(closed, true);
  assertEquals(receivedOptions, { imageOrientation: "from-image" });
  assertEquals(compressed.name, "shot.jpg");
  assertEquals(compressed.type, "image/jpeg");
  assertEquals(compressed.size, 512);

  // If the compressed output is not smaller, keep the original file.
  const kept = await compressPhoto(big, jpegHead, {
    decode: () =>
      Promise.resolve({ width: 2000, height: 1500, close: () => {} }),
    encode: () =>
      Promise.resolve(new Blob([new Uint8Array(5000)], { type: "image/jpeg" })),
  });
  assertEquals(kept, big);
});

Deno.test("connection.reportFocus sends deduplicated focus frames on wss and stays silent on ws", () => {
  const sentWss: string[] = [];
  const sentWs: string[] = [];
  const makeFakeSocket = (sink: string[]) => {
    const listeners = new Map<string, Array<(ev: unknown) => void>>();
    const Sock = class {
      static OPEN = 1;
      readyState = 1;
      send(data: string) {
        sink.push(data);
      }
      close() {
        this.readyState = 3;
      }
      addEventListener(type: string, fn: (ev: unknown) => void) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      }
    };
    const emit = (type: string, ev: unknown) => {
      for (const fn of listeners.get(type) ?? []) fn(ev);
    };
    return { Sock, emit };
  };

  // HTTPS (wss:) reports focused chat on connect, change, heartbeat, pagehide, and visibilitychange.
  const vis = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const net = new EventTarget();
  const timers = new Map<number, { fn: () => void; delay: number }>();
  let nextTimer = 1;
  const wssModel = createModel();
  wssModel.active = "ualice";
  wssModel.chatOpen = true;
  const wss = makeFakeSocket(sentWss);
  const wssConn = createConnection({
    model: wssModel,
    url: "wss://box.tail.ts.net:3441/api/ws",
    WebSocketClass: wss.Sock as never,
    schedule: (fn: () => void, delay: number) => {
      const id = nextTimer++;
      timers.set(id, { fn, delay });
      return id;
    },
    cancel: (id: number) => {
      timers.delete(id);
    },
    visibility: vis,
    network: net,
  });
  wssConn.start();
  wss.emit("message", { data: JSON.stringify({ web: "state", state: {} }) });
  assertEquals(sentWss, ['{"web":"focus","chat":"ualice"}']);
  // Calling reportFocus with the same state deduplicates.
  wssConn.reportFocus();
  assertEquals(sentWss.length, 1);
  // Heartbeat timer refreshes focus while visible so server TTL never expires.
  const hb = [...timers.entries()].find(([, t]) => t.delay === 20000);
  assert(hb);
  timers.delete(hb[0]);
  hb[1].fn();
  assertEquals(sentWss.length, 2);
  assertEquals(sentWss[1], '{"web":"focus","chat":"ualice"}');
  // Switching chat sends the new chat; pagehide and hiding tab clear focus immediately.
  wssModel.active = "ubob";
  wssConn.reportFocus();
  net.dispatchEvent(new Event("pagehide"));
  vis.visibilityState = "hidden";
  vis.dispatchEvent(new Event("visibilitychange"));
  vis.visibilityState = "visible";
  vis.dispatchEvent(new Event("visibilitychange"));
  assertEquals(sentWss, [
    '{"web":"focus","chat":"ualice"}',
    '{"web":"focus","chat":"ualice"}',
    '{"web":"focus","chat":"ubob"}',
    '{"web":"focus","chat":""}',
    '{"web":"focus","chat":"ubob"}',
  ]);
  wssConn.stop();
  assertEquals(timers.size, 0);

  // HTTP (ws:) sends zero focus frames.
  const wsModel = createModel();
  wsModel.active = "ualice";
  wsModel.chatOpen = true;
  const ws = makeFakeSocket(sentWs);
  const wsConn = createConnection({
    model: wsModel,
    url: "ws://100.64.0.1:3440/api/ws",
    WebSocketClass: ws.Sock as never,
    visibility: vis,
    network: new EventTarget(),
  });
  wsConn.start();
  ws.emit("message", { data: JSON.stringify({ web: "state", state: {} }) });
  wsConn.reportFocus();
  assertEquals(sentWs, []);
  wsConn.stop();
});

class FakeConnectionSocket extends EventTarget {
  static OPEN = 1;
  readyState = 0;
  sent: string[] = [];
  constructor() {
    super();
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }
  emit(type: string, data?: string) {
    if (type === "open" || type === "message") this.readyState = 1;
    this.dispatchEvent(
      type === "message" ? new MessageEvent(type, { data }) : new Event(type),
    );
  }
}

function fakeTimers() {
  let nextId = 1;
  const active = new Map<number, { fn: () => void; delay: number }>();
  return {
    active,
    setTimer: (fn: () => void, delay: number) => {
      const id = nextId++;
      active.set(id, { fn, delay });
      return id;
    },
    clearTimer: (id: number) => {
      active.delete(id);
    },
    fireByDelay: (delay: number) => {
      for (const [id, entry] of [...active]) {
        if (entry.delay === delay) {
          active.delete(id);
          entry.fn();
          return true;
        }
      }
      return false;
    },
    hasDelay: (delay: number) =>
      [...active.values()].some((entry) => entry.delay === delay),
  };
}

function reconnectFixture(numbered = false) {
  const sockets: FakeConnectionSocket[] = [];
  class Socket extends FakeConnectionSocket {
    constructor() {
      super();
      sockets.push(this);
    }
  }
  let clock = 100_000;
  const retry = fakeTimers(), timers = fakeTimers();
  const visibility = Object.assign(new EventTarget(), {
    visibilityState: "visible",
  });
  const model = createModel();
  const conn = createConnection({
    model,
    url: "ws://test/api/ws",
    WebSocketClass: Socket as unknown as typeof WebSocket,
    schedule: retry.setTimer,
    cancel: retry.clearTimer,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    network: new EventTarget(),
    visibility,
    now: () => clock,
  });
  function ready() {
    if (numbered) {
      sockets.at(-1)!.emit(
        "message",
        JSON.stringify({ web: "version", version: "fixture", probeIds: true }),
      );
    }
    sockets.at(-1)!.emit(
      "message",
      JSON.stringify({ web: "state", state: { updatedAt: clock } }),
    );
  }
  conn.start();
  sockets[0].open();
  ready();
  return {
    sockets,
    retry,
    timers,
    model,
    conn,
    visibility,
    ready,
    advance(ms: number) {
      clock += ms;
    },
  };
}

Deno.test("numbered probes calibrate each replacement and ignore late pongs", () => {
  const f = reconnectFixture(true);
  const wake = () => f.visibility.dispatchEvent(new Event("resume"));
  const latest = () => JSON.parse(f.sockets.at(-1)!.sent.at(-1)!).probe;
  const pong = (probe: number) =>
    f.sockets.at(-1)!.emit("message", JSON.stringify({ web: "pong", probe }));
  for (let i = 0; i < 3; i++) {
    assertEquals(f.timers.active.size, 0, "a calibration ping is passive");
    const sample = latest();
    assert(Number.isSafeInteger(sample));
    f.advance(20);
    pong(sample);
    wake();
    assert(f.timers.hasDelay(300));
    pong(sample);
    assert(f.timers.hasDelay(300), "an old pong cannot cancel this wake probe");
    f.advance(300);
    assert(f.timers.fireByDelay(300));
    assertEquals(f.sockets.length, i + 2);
    f.sockets.at(-1)!.open();
    f.ready();
  }
  f.advance(1000);
  pong(latest());
  wake();
  assert(f.timers.hasDelay(2000));
  const slow = latest();
  f.ready();
  wake();
  f.advance(10);
  pong(slow);
  assert(f.timers.hasDelay(2000));
  f.advance(90);
  pong(latest());
  wake();
  assert(f.timers.hasDelay(500));
  f.conn.stop();
  assertEquals(f.timers.active.size, 0);
});

Deno.test("a new socket never inherits a short probe budget before calibration", () => {
  const f = reconnectFixture(true);
  const probe = JSON.parse(f.sockets[0].sent[0]).probe;
  f.advance(10);
  f.sockets[0].emit("message", JSON.stringify({ web: "pong", probe }));
  f.sockets[0].close();
  assert(f.retry.fireByDelay(0));
  f.sockets[1].open();
  f.ready();
  f.visibility.dispatchEvent(new Event("resume"));
  assert(f.timers.hasDelay(750));
  assert(!f.timers.hasDelay(300));
  f.conn.stop();
});

Deno.test("a foreground drop retries once immediately, then backs off even on repeated failures", () => {
  const f = reconnectFixture();
  for (const delay of [0, 500, 1000, 2000, 4000, 4000]) {
    f.sockets.at(-1)!.close();
    assertEquals(f.retry.active.size, 1);
    assert(f.retry.fireByDelay(delay));
  }
  f.ready();
  f.sockets.at(-1)!.close();
  assert(f.retry.fireByDelay(1000), "rapid open-close cycles must not spin");
  f.advance(5000);
  f.ready();
  f.sockets.at(-1)!.close();
  assert(f.retry.hasDelay(0));
  f.conn.stop();
  assertEquals(f.retry.active.size, 0);
  assertEquals(f.timers.active.size, 0);
});

Deno.test("resume probes keep a responsive socket and replace a silent one after 750ms", () => {
  const f = reconnectFixture();
  f.visibility.dispatchEvent(new Event("resume"));
  assert(f.timers.hasDelay(750));
  f.sockets[0].emit("message", JSON.stringify({ web: "pong" }));
  assertEquals(f.timers.active.size, 0);
  f.visibility.dispatchEvent(new Event("resume"));
  assert(f.timers.fireByDelay(750));
  assertEquals(f.sockets.length, 2);
  assertEquals(f.sockets[0].readyState, 3);
  assertEquals(f.retry.active.size, 0);
  f.conn.stop();
});

Deno.test("a slow live link gets a longer probe after replacement until pong is fast again", () => {
  const f = reconnectFixture();
  const wake = () => f.visibility.dispatchEvent(new Event("resume"));
  const pong = () =>
    f.sockets.at(-1)!.emit("message", JSON.stringify({ web: "pong" }));
  wake();
  f.advance(750);
  assert(f.timers.fireByDelay(750));
  f.sockets[1].open();
  f.ready();
  for (const rtt of [1000, 1000, 30]) {
    wake();
    assert(f.timers.hasDelay(2000));
    assert(!f.timers.hasDelay(750));
    f.advance(rtt);
    pong();
    assertEquals(f.sockets.length, 2);
    assertEquals(f.timers.active.size, 0);
  }
  wake();
  assert(f.timers.hasDelay(750));
  f.conn.stop();
});

Deno.test("pong and control frames cannot cancel the first snapshot deadline", () => {
  const f = reconnectFixture();
  f.sockets[0].close();
  assert(f.retry.fireByDelay(0));
  const replacement = f.sockets[1];
  replacement.open();
  assert(f.timers.fireByDelay(1000));
  assertEquals(replacement.sent, ['{"web":"ping"}']);
  for (const web of ["pong", "version", "stream", "events"]) {
    replacement.emit("message", JSON.stringify({ web }));
  }
  assertEquals(f.model.connected, false);
  assert(!f.timers.hasDelay(750));
  assert(f.timers.fireByDelay(4000));
  assertEquals(replacement.readyState, 3);
  assert(f.retry.fireByDelay(500));
  // A late open from the retired transport must not clear the new deadline.
  replacement.open();
  assert(f.timers.hasDelay(8000));
  f.sockets[2].open();
  assert(f.timers.fireByDelay(8000));
  assert(!f.timers.hasDelay(750));
  assert(f.timers.hasDelay(2000), "let slow networks recover after a timeout");
  f.sockets[2].emit("message", JSON.stringify({ web: "pong" }));
  f.ready();
  assert(f.model.connected);
  assertEquals(f.timers.active.size, 0);
  f.conn.stop();
});

Deno.test("connection aborts hung CONNECTING on timeout with onRejected, and post-open probes recover blackholes without killing slow snapshots", async () => {
  const sockets: FakeConnectionSocket[] = [];
  class TrackedSocket extends FakeConnectionSocket {
    constructor(_url: string) {
      super();
      sockets.push(this);
    }
  }
  const scheduled: Array<{ fn: () => void; delay: number }> = [];
  const timers = fakeTimers();
  let rejectedChecks = 0;
  const model = createModel();
  const conn = createConnection({
    model,
    url: "wss://box.tail.ts.net:3441/api/ws",
    WebSocketClass: TrackedSocket as unknown as typeof WebSocket,
    schedule: (fn: () => void, delay: number) => {
      scheduled.push({ fn, delay });
      return scheduled.length;
    },
    cancel: () => {},
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    onRejected: () => {
      rejectedChecks++;
      return Promise.resolve(false);
    },
    network: new EventTarget(),
    visibility: Object.assign(new EventTarget(), {
      visibilityState: "visible",
    }),
    connectTimeoutMs: 40,
    probeTimeoutMs: 50,
  });

  // 1. Hung CONNECTING hits connectTimeoutMs -> closes, checks rejected session, backs off.
  const flush = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  };
  conn.start();
  assertEquals(sockets.length, 1);
  assert(timers.hasDelay(40));
  assert(timers.fireByDelay(40));
  await flush();
  assertEquals(sockets[0].readyState, 3);
  assertEquals(rejectedChecks, 1);
  assertEquals(scheduled.map((s) => s.delay), [1000]);

  // 2. Opening clears handshake deadline and arms first-frame ping probe:
  //    a healthy slow snapshot answers pong and stays OPEN without backoff.
  scheduled.shift()!.fn();
  assertEquals(sockets.length, 2);
  sockets[1].open();
  assert(timers.fireByDelay(40));
  assertEquals(sockets[1].readyState, 1);
  assert(sockets[1].sent.includes('{"web":"ping"}'));
  assert(timers.hasDelay(50));
  sockets[1].emit("message", JSON.stringify({ web: "pong" }));
  assertEquals(timers.hasDelay(50), false);
  assertEquals(scheduled.length, 0);

  // 3. Post-open blackhole before first frame fails probeTimeoutMs -> closes,
  //    checks rejected session, and schedules exponential backoff.
  assert(timers.fireByDelay(40) === false); // First-frame check already fired on sockets[1].
  sockets[1].close();
  await flush();
  assertEquals(rejectedChecks, 2);
  scheduled.shift()!.fn();
  assertEquals(sockets.length, 3);
  sockets[2].open();
  assert(timers.fireByDelay(40));
  assert(timers.fireByDelay(50));
  await flush();
  assertEquals(sockets[2].readyState, 3);
  assertEquals(rejectedChecks, 3);
  assertEquals(scheduled.length, 1);
  conn.stop();
});

Deno.test("wake aborts stalled CONNECTING on type change/focus, leaves OPEN slow snapshots alive, and probes blackholed OPEN sockets", () => {
  const sockets: FakeConnectionSocket[] = [];
  class TrackedSocket extends FakeConnectionSocket {
    constructor(_url: string) {
      super();
      sockets.push(this);
    }
  }
  let clock = 100_000;
  const network = new EventTarget();
  const netInfo = Object.assign(new EventTarget(), {
    type: "wifi",
    effectiveType: "4g",
  });
  const visibility = Object.assign(new EventTarget(), {
    visibilityState: "visible",
  });
  const timers = fakeTimers();
  const model = createModel();
  const conn = createConnection({
    model,
    url: "wss://box.tail.ts.net:3441/api/ws",
    WebSocketClass: TrackedSocket as unknown as typeof WebSocket,
    schedule: () => 1,
    cancel: () => {},
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    now: () => clock,
    network,
    visibility,
    netInfo,
    connectTimeoutMs: 0,
    probeTimeoutMs: 50,
  });

  // Fresh CONNECTING (< 3s) survives focus and netInfo bursts; stalled (>= 3s)
  // is replaced even if type/effectiveType did not change (e.g. Tailscale restart).
  conn.start();
  assertEquals(sockets.length, 1);
  network.dispatchEvent(new Event("focus"));
  netInfo.dispatchEvent(new Event("change"));
  assertEquals(sockets.length, 1);
  clock += 3_500;
  model.retryDelay = 2000;
  netInfo.dispatchEvent(new Event("change"));
  assertEquals(sockets.length, 2);
  assertEquals(sockets[0].readyState, 3);
  assertEquals(model.retryDelay, 2000);

  // Already-OPEN socket awaiting first frame: wake probes via ping without killing it;
  // pong keeps it intact, while probe timeout replaces a blackholed socket.
  sockets[1].open();
  clock += 5_000;
  network.dispatchEvent(new Event("focus"));
  netInfo.type = "cellular";
  netInfo.dispatchEvent(new Event("change"));
  assertEquals(sockets.length, 2);
  assertEquals(sockets[1].readyState, 1);
  assert(sockets[1].sent.includes('{"web":"ping"}'));
  sockets[1].emit("message", JSON.stringify({ web: "pong" }));
  assertEquals(timers.hasDelay(50), false);

  clock += 5_000;
  network.dispatchEvent(new Event("online"));
  assert(timers.fireByDelay(50));
  assertEquals(sockets.length, 3);
  assertEquals(sockets[1].readyState, 3);

  // Connected socket ignores same-type rtt/downlink jitter (< 5s), but probes on type change.
  sockets[2].open();
  sockets[2].emit(
    "message",
    JSON.stringify({
      web: "state",
      state: { bootId: "b", login: { status: "ok" }, chats: [] },
    }),
  );
  assertEquals(model.connected, true);
  clock += 1_000;
  netInfo.dispatchEvent(new Event("change"));
  assert(!sockets[2].sent.includes('{"web":"ping"}'));
  netInfo.type = "wifi";
  netInfo.dispatchEvent(new Event("change"));
  assert(sockets[2].sent.includes('{"web":"ping"}'));
  conn.stop();
});

Deno.test("half-open CONNECTED socket probes with ping/pong and replaces on probe timeout", () => {
  const sockets: FakeConnectionSocket[] = [];
  class TrackedSocket extends FakeConnectionSocket {
    constructor(_url: string) {
      super();
      sockets.push(this);
    }
  }
  let clock = 200_000;
  const network = new EventTarget();
  const netInfo = Object.assign(new EventTarget(), {
    type: "wifi",
    effectiveType: "4g",
  });
  const visibility = Object.assign(new EventTarget(), {
    visibilityState: "visible",
  });
  const timers = fakeTimers();
  const model = createModel();
  const conn = createConnection({
    model,
    url: "wss://box.tail.ts.net:3441/api/ws",
    WebSocketClass: TrackedSocket as unknown as typeof WebSocket,
    schedule: () => 1,
    cancel: () => {},
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    now: () => clock,
    network,
    visibility,
    netInfo,
    connectTimeoutMs: 0,
    probeTimeoutMs: 50,
  });

  conn.start();
  sockets[0].emit(
    "message",
    JSON.stringify({ web: "state", state: { updatedAt: clock } }),
  );
  assertEquals(model.connected, true);

  // Quiet >= 5s + wake (even rtt-only netInfo jitter) sends ping; pong clears probe.
  clock += 10_000;
  netInfo.dispatchEvent(new Event("change"));
  assert(sockets[0].sent.includes('{"web":"ping"}'));
  assert(timers.hasDelay(50));
  sockets[0].emit("message", JSON.stringify({ web: "pong" }));
  assertEquals(timers.hasDelay(50), false);
  assertEquals(sockets.length, 1);

  // Quiet >= 5s + resume with no pong -> probe times out and replaces dead socket.
  clock += 10_000;
  visibility.dispatchEvent(new Event("visibilitychange"));
  assert(timers.fireByDelay(50));
  assertEquals(sockets.length, 2);
  assertEquals(sockets[0].readyState, 3);
  conn.stop();
});

Deno.test("reconnectNow aborts active or backed-off socket and resets backoff", () => {
  const sockets: FakeConnectionSocket[] = [];
  class TrackedSocket extends FakeConnectionSocket {
    constructor(_url: string) {
      super();
      sockets.push(this);
    }
  }
  const cancelled: number[] = [];
  const timers = fakeTimers();
  const model = createModel();
  const conn = createConnection({
    model,
    url: "wss://box.tail.ts.net:3441/api/ws",
    WebSocketClass: TrackedSocket as unknown as typeof WebSocket,
    schedule: () => 99,
    cancel: (id: number | null) => {
      if (id != null) cancelled.push(id);
    },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    network: new EventTarget(),
    visibility: Object.assign(new EventTarget(), {
      visibilityState: "visible",
    }),
    connectTimeoutMs: 40,
    probeTimeoutMs: 50,
  });

  conn.start();
  sockets[0].close();
  assertEquals(model.retryDelay, 2000);
  (model as { retryTimer: number | null }).retryTimer = 99;
  conn.reconnectNow();
  assertEquals(cancelled, [99]);
  assertEquals(model.retryDelay, 1000);
  assertEquals(sockets.length, 2);

  sockets[1].open();
  conn.reconnectNow();
  assertEquals(sockets[1].readyState, 3);
  assertEquals(sockets.length, 3);
  assertEquals(model.retryDelay, 1000);
  conn.stop();
});

Deno.test("netInfo change with unchanged type wakes immediately when disconnected and backoff is armed", () => {
  const sockets: FakeConnectionSocket[] = [];
  class TrackedSocket extends FakeConnectionSocket {
    constructor(_url: string) {
      super();
      sockets.push(this);
    }
  }
  const cancelled: number[] = [];
  const timers = fakeTimers();
  const model = createModel();
  const netInfo = Object.assign(new EventTarget(), {
    type: "wifi",
    effectiveType: "4g",
  });
  const conn = createConnection({
    model,
    url: "wss://box.tail.ts.net:3441/api/ws",
    WebSocketClass: TrackedSocket as unknown as typeof WebSocket,
    schedule: () => 99,
    cancel: (id: number | null) => {
      if (id != null) cancelled.push(id);
    },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    now: () => 5000,
    network: new EventTarget(),
    visibility: Object.assign(new EventTarget(), {
      visibilityState: "visible",
    }),
    netInfo,
    connectTimeoutMs: 40,
    probeTimeoutMs: 50,
  });

  conn.start();
  sockets[0].close();
  assertEquals(model.connected, false);
  assertEquals(model.retryTimer, 99);
  assertEquals(model.retryDelay, 2000);

  netInfo.dispatchEvent(new Event("change"));
  assertEquals(cancelled, [99]);
  assertEquals(model.retryTimer, null);
  assertEquals(model.retryDelay, 2000);
  assertEquals(sockets.length, 2);
  conn.stop();
});

Deno.test("beginSession waits on a connecting screen, shows the key form only on 401, and manual signin aborts in-flight beginSession", async () => {
  const globals = globalThis as Record<string, unknown>;
  const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const origLoc = Object.getOwnPropertyDescriptor(globalThis, "location");
  const origFetch = globalThis.fetch;

  const elements = new Map<string, Record<string, unknown>>();
  const makeNode = (id: string) => {
    const target = new EventTarget() as unknown as Record<string, unknown>;
    target.id = id;
    target.hidden = true;
    target.value = "";
    target.textContent = "";
    target.disabled = false;
    target.classList = { toggle: () => {} };
    target.querySelector = () => ({ disabled: false });
    target.replaceChildren = () => {};
    target.append = () => {};
    target.focus = () => {};
    return target;
  };
  for (
    const id of [
      "signin-form",
      "web-signout",
      "line-login-button",
      "line-logout",
      "sync",
      "signin-error",
      "signin-screen",
      "app",
      "web-key",
    ]
  ) elements.set(id, makeNode(id));

  const doc = Object.assign(new EventTarget(), {
    visibilityState: "visible",
    activeElement: null,
    getElementById: (id: string) => {
      if (!elements.has(id)) elements.set(id, makeNode(id));
      return elements.get(id)!;
    },
  });

  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: doc,
  });
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { href: "https://box.tail.ts.net/", reload: () => reloads++ },
  });

  let reloads = 0;
  let sessionMode: "reject" | "redirect" | "401" | "hang" = "reject";
  let releaseHang!: () => void;
  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/session") {
      if (sessionMode === "reject") return Promise.reject(new TypeError("net"));
      if (sessionMode === "redirect") {
        assertEquals(init?.redirect, "manual");
        return Promise.resolve(
          Object.defineProperty(new Response(null), "type", {
            value: "opaqueredirect",
          }),
        );
      }
      if (sessionMode === "401") {
        return Promise.resolve(new Response(null, { status: 401 }));
      }
      return new Promise<Response>((resolve) => {
        releaseHang = () =>
          resolve(
            new Response(JSON.stringify({ signedIn: false }), { status: 200 }),
          );
        init?.signal?.addEventListener(
          "abort",
          () =>
            resolve(
              new Response(JSON.stringify({ signedIn: false }), {
                status: 200,
              }),
            ),
        );
      });
    }
    if (url === "/api/signin") {
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  };

  try {
    const model = createModel();
    let starts = 0;
    const view = createLoginView({
      model,
      t: (k: string) => k,
      english: true,
      renderTitle: () => {},
      hydrateFromCache: () => {},
      clearAllLocalCache: () => Promise.resolve(),
      clearMediaCache: () => Promise.resolve(),
      start: () => {
        model.signedIn = true;
        starts++;
      },
    });

    // 1. Network failure shows the connecting screen, never the key form;
    // the online retry getting 401 is what brings the key form.
    await view.beginSession();
    assertEquals(elements.get("connecting-screen")!.hidden, false);
    assertEquals(elements.get("signin-screen")!.hidden, true);
    assertEquals(elements.get("signin-error")!.hidden, true);
    sessionMode = "redirect";
    globalThis.dispatchEvent(new Event("online"));
    await new Promise((r) => setTimeout(r, 0));
    assertEquals(reloads, 1);
    assertEquals(elements.get("signin-screen")!.hidden, true);
    assertEquals(await view.checkRejectedSession(), true);
    await view.beginSession();
    assertEquals(reloads, 1, "a second redirect does not loop");
    assertEquals(elements.get("gateway-screen")!.hidden, false);
    assertEquals(elements.get("connecting-screen")!.hidden, true);
    (elements.get("gateway-retry") as unknown as EventTarget)
      .dispatchEvent(new Event("click"));
    assertEquals(reloads, 2);
    sessionMode = "401";
    globalThis.dispatchEvent(new Event("online"));
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    assertEquals(elements.get("gateway-screen")!.hidden, true);
    sessionMode = "redirect";
    await view.beginSession();
    assertEquals(reloads, 3, "an answer allows the next reload");
    sessionMode = "401";
    await view.beginSession();
    assertEquals(elements.get("signin-error")!.hidden, true);
    assertEquals(elements.get("signin-screen")!.hidden, false);
    assertEquals(elements.get("connecting-screen")!.hidden, true);

    // 2. Manual signin while beginSession is in-flight aborts beginSession and stays in #app.
    sessionMode = "hang";
    const inflight = view.beginSession();
    const form = elements.get("signin-form") as unknown as EventTarget;
    elements.get("web-key")!.value = "secret-key";
    const ev = new Event("submit", { cancelable: true });
    Object.defineProperty(ev, "currentTarget", {
      value: { querySelector: () => ({ disabled: false }) },
    });
    form.dispatchEvent(ev);
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    releaseHang?.();
    await inflight;
    assertEquals(starts, 1);
    assertEquals(elements.get("app")!.hidden, false);
    assertEquals(elements.get("signin-screen")!.hidden, true);
  } finally {
    globalThis.fetch = origFetch;
    if (origDoc) Object.defineProperty(globalThis, "document", origDoc);
    else delete globals.document;
    if (origLoc) Object.defineProperty(globalThis, "location", origLoc);
    else delete globals.location;
  }
});

Deno.test("connecting screen retries on a backoff timer, keeps caches on 503, and opens the app when the computer answers", async () => {
  const globals = globalThis as Record<string, unknown>;
  const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const origLoc = Object.getOwnPropertyDescriptor(globalThis, "location");
  const origFetch = globalThis.fetch;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;

  const elements = new Map<string, Record<string, unknown>>();
  const makeNode = (id: string) => {
    const target = new EventTarget() as unknown as Record<string, unknown>;
    target.id = id;
    target.hidden = true;
    target.value = "";
    target.textContent = "";
    target.disabled = false;
    target.classList = { toggle: () => {} };
    target.querySelector = () => ({ disabled: false });
    target.replaceChildren = () => {};
    target.append = () => {};
    target.focus = () => {};
    return target;
  };
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: Object.assign(new EventTarget(), {
      visibilityState: "visible",
      activeElement: null,
      getElementById: (id: string) => {
        if (!elements.has(id)) elements.set(id, makeNode(id));
        return elements.get(id)!;
      },
    }),
  });
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { href: "https://box.tail.ts.net/" },
  });

  // Every timer is captured. The 8 s fetch abort is cleared before each
  // beginSession returns, so the one left afterwards is the retry.
  const retries = new Map<number, { delay: number; run: () => void }>();
  let nextTimer = 1_000_000;
  const stub = (name: string, value: unknown) =>
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value,
    });
  stub("setTimeout", (fn: () => void, delay?: number) => {
    const id = nextTimer++;
    retries.set(id, { delay: delay ?? 0, run: fn });
    return id;
  });
  stub("clearTimeout", (id?: number) => {
    if (id !== undefined && retries.delete(id)) return;
    origClearTimeout(id);
  });
  const fireRetry = () => {
    assertEquals(retries.size, 1);
    const [[id, timer]] = [...retries];
    retries.delete(id);
    timer.run();
    return timer.delay;
  };

  let mode: "offline" | "503" | "ok" = "offline";
  let sessionCalls = 0;
  globalThis.fetch = (input: RequestInfo | URL) => {
    if (String(input) === "/api/session") {
      sessionCalls++;
      if (mode === "offline") return Promise.reject(new TypeError("net"));
      if (mode === "503") {
        return Promise.resolve(new Response(null, { status: 503 }));
      }
      return Promise.resolve(
        new Response(JSON.stringify({ signedIn: true }), { status: 200 }),
      );
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  };

  let cleared = 0, started = 0;
  const flush = async () => {
    for (let i = 0; i < 4; i++) {
      await new Promise((r) => origSetTimeout(r, 0));
    }
  };
  try {
    const model = createModel();
    const view = createLoginView({
      model,
      t: (k: string) => k,
      english: true,
      renderTitle: () => {},
      hydrateFromCache: () => {},
      clearAllLocalCache: () => {
        cleared++;
        return Promise.resolve();
      },
      clearMediaCache: () => Promise.resolve(),
      start: () => {
        model.signedIn = true;
        started++;
      },
    });

    await view.beginSession();
    assertEquals(elements.get("connecting-screen")!.hidden, false);
    assertEquals(elements.get("signin-screen")!.hidden, true);
    assertEquals(sessionCalls, 1);

    // The computer stays away: each retry waits longer, up to 30 s.
    const delays = [];
    for (let i = 0; i < 6; i++) {
      delays.push(fireRetry());
      await flush();
    }
    assertEquals(delays, [2000, 4000, 8000, 16000, 30000, 30000]);
    assertEquals(sessionCalls, 7);

    // Tailscale unsure (503) is not a sign-out either.
    mode = "503";
    fireRetry();
    await flush();
    assertEquals(elements.get("connecting-screen")!.hidden, false);
    assertEquals(elements.get("signin-screen")!.hidden, true);
    assertEquals(cleared, 0);

    // "Try now" resets the backoff.
    (elements.get("connecting-retry") as unknown as EventTarget)
      .dispatchEvent(new Event("click"));
    await flush();
    assertEquals([...retries.values()].map((r) => r.delay), [2000]);

    // "Use a web key" leaves the wait for the key form without clearing
    // anything, and later failed retries do not pull the user back.
    (elements.get("connecting-use-key") as unknown as EventTarget)
      .dispatchEvent(new Event("click"));
    assertEquals(elements.get("connecting-screen")!.hidden, true);
    assertEquals(elements.get("signin-screen")!.hidden, false);
    fireRetry();
    await flush();
    assertEquals(elements.get("connecting-screen")!.hidden, true);
    assertEquals(elements.get("signin-screen")!.hidden, false);
    assertEquals(cleared, 0);

    mode = "ok";
    fireRetry();
    await flush();
    assertEquals(started, 1);
    assertEquals(elements.get("connecting-screen")!.hidden, true);
    assertEquals(elements.get("app")!.hidden, false);
    assertEquals(retries.size, 0, "no retry left running after sign-in");
    assertEquals(cleared, 0);
  } finally {
    globalThis.fetch = origFetch;
    stub("setTimeout", origSetTimeout);
    stub("clearTimeout", origClearTimeout);
    if (origDoc) Object.defineProperty(globalThis, "document", origDoc);
    else delete globals.document;
    if (origLoc) Object.defineProperty(globalThis, "location", origLoc);
    else delete globals.location;
  }
});

function makeFakeIndexedDb(beforeHistorySweep?: () => void) {
  const stores = new Map<string, Map<string, Record<string, unknown>>>();
  let getAllCalls = 0;
  const objectStoreNames = {
    contains: (name: string) => stores.has(name),
  };
  const db = {
    objectStoreNames,
    createObjectStore(name: string) {
      if (!stores.has(name)) stores.set(name, new Map());
      return {};
    },
    close() {},
    addEventListener() {},
    transaction(_names: string[], _mode: string) {
      let pending = 0;
      let commitScheduled = false;
      const scheduleCommit = () => {
        if (commitScheduled || pending > 0) return;
        commitScheduled = true;
        queueMicrotask(() => {
          commitScheduled = false;
          if (pending === 0) tx.oncomplete?.();
        });
      };
      const tx: {
        oncomplete: (() => void) | null;
        onerror: (() => void) | null;
        onabort: (() => void) | null;
        error: unknown;
        objectStore: (name: string) => Record<string, unknown>;
      } = {
        oncomplete: null,
        onerror: null,
        onabort: null,
        error: null,
        objectStore(name: string) {
          const store = stores.get(name)!;
          const finishReq = (result: unknown) => {
            pending++;
            const req: {
              result: unknown;
              error: unknown;
              onsuccess: (() => void) | null;
              onerror: (() => void) | null;
            } = {
              result,
              error: null,
              onsuccess: null,
              onerror: null,
            };
            queueMicrotask(() => {
              pending--;
              req.onsuccess?.();
              scheduleCommit();
            });
            return req;
          };
          return {
            get: (key: string) => finishReq(store.get(key)),
            put: (value: Record<string, unknown>) => {
              store.set(String(value.key), structuredClone(value));
              return finishReq(value.key);
            },
            delete: (key: string) => {
              store.delete(key);
              return finishReq(undefined);
            },
            getAllKeys: () => {
              if (name === "histories") beforeHistorySweep?.();
              return finishReq([...store.keys()]);
            },
            getAll: () => {
              getAllCalls++;
              return finishReq(
                [...store.values()].map((v) => structuredClone(v)),
              );
            },
          };
        },
      };
      scheduleCommit();
      return tx;
    },
  };
  return {
    stores,
    getAllCount: () => getAllCalls,
    open() {
      const req: {
        result: unknown;
        error: unknown;
        onupgradeneeded: (() => void) | null;
        onsuccess: (() => void) | null;
        onerror: (() => void) | null;
        onblocked: (() => void) | null;
      } = {
        result: db,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };
      queueMicrotask(() => {
        req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };
}

Deno.test("local-cache persists snapshot and history, enforces caps/isolation, and stays failure-safe", async () => {
  const fakeIdb = makeFakeIndexedDb();
  const defCache = createLocalCache("default", fakeIdb as never);
  const workCache = createLocalCache("work", fakeIdb as never);

  await defCache.saveCachedSnapshot("uA", {
    me: { mid: "uA", displayName: "Alice" },
    chats: [{ mid: "c1", name: "Chat 1", lastTime: 10 }],
    chatList: { total: 1 },
  });
  await workCache.saveCachedSnapshot("uW", {
    me: { mid: "uW", displayName: "Work" },
    chats: [{ mid: "cW", name: "Work Chat", lastTime: 20 }],
    chatList: null,
  });
  assertEquals(await defCache.loadCachedSnapshot(), {
    account: "uA",
    me: { mid: "uA", displayName: "Alice" },
    chats: [{ mid: "c1", name: "Chat 1", lastTime: 10 }],
    chatList: { total: 1 },
  });
  assertEquals((await workCache.loadCachedSnapshot())?.account, "uW");

  // Strips pending messages and caps per-chat messages at MAX_CACHED_MESSAGES (50).
  const manyMsgs = [
    ...Array.from({ length: MAX_CACHED_MESSAGES + 10 }, (_, i) => ({
      id: `m-${i}`,
      from: "peer",
      time: i + 1,
      text: `msg ${i}`,
    })),
    { id: "pending-1", pending: true, status: "sending", text: "unsent" },
  ];
  await defCache.saveCachedHistory("uA", "c1", manyMsgs);
  const loadedC1 = await defCache.loadCachedHistory("uA", "c1");
  assertEquals(loadedC1?.length, MAX_CACHED_MESSAGES);
  assertEquals(loadedC1?.[0]?.id, "m-10");
  assertEquals(loadedC1?.some((m: { pending?: boolean }) => m.pending), false);

  // Account & profile isolation.
  assertEquals(await defCache.loadCachedHistory("uB", "c1"), null);
  assertEquals(await workCache.loadCachedHistory("uA", "c1"), null);

  // LRU chat cap at MAX_CACHED_CHATS (20) per (profile, account).
  for (let i = 2; i <= MAX_CACHED_CHATS + 2; i++) {
    await defCache.saveCachedHistory("uA", `c${i}`, [{
      id: `id-${i}`,
      from: "peer",
      time: i,
      text: "x",
    }]);
  }
  assertEquals(await defCache.loadCachedHistory("uA", "c1"), null);
  assertEquals(await defCache.loadCachedHistory("uA", "c2"), null);
  assertEquals((await defCache.loadCachedHistory("uA", "c3"))?.[0]?.id, "id-3");
  assertEquals(
    (await defCache.loadCachedHistory("uA", `c${MAX_CACHED_CHATS + 2}`))?.[0]
      ?.id,
    `id-${MAX_CACHED_CHATS + 2}`,
  );

  // clearAccountCache wipes only target account while keeping others intact.
  await defCache.saveCachedHistory("uB", "cB", [{
    id: "b-1",
    from: "peer",
    time: 1,
    text: "keep uB",
  }]);
  const sweep = defCache.clearCachedHistories("uA");
  assertEquals(await defCache.loadCachedHistory("uA", "c3"), null);
  await sweep;
  assertEquals((await defCache.loadCachedSnapshot())?.account, "uA");
  assertEquals((await defCache.loadCachedHistory("uB", "cB"))?.[0]?.id, "b-1");
  await defCache.clearAccountCache("uA");
  assertEquals(await defCache.loadCachedSnapshot(), null);
  assertEquals(
    await defCache.loadCachedHistory("uA", `c${MAX_CACHED_CHATS + 2}`),
    null,
  );
  assertEquals((await defCache.loadCachedHistory("uB", "cB"))?.[0]?.id, "b-1");

  // clearAllLocalCache wipes only this profile, and zero getAll() calls occurred.
  await defCache.clearAllLocalCache();
  assertEquals(await defCache.loadCachedHistory("uB", "cB"), null);
  assertEquals((await workCache.loadCachedSnapshot())?.account, "uW");
  assertEquals(fakeIdb.getAllCount(), 0);

  // clearAllProfilesLocalCache wipes snapshots/histories/meta across all profiles.
  await defCache.saveCachedSnapshot("uA", { me: { mid: "uA" }, chats: [] });
  await defCache.clearAllProfilesLocalCache();
  assertEquals(await defCache.loadCachedSnapshot(), null);
  assertEquals(await workCache.loadCachedSnapshot(), null);
  assertEquals(await workCache.loadCachedHistory("uW", "cW"), null);

  // snapshot: coalesce cancellation uses a \0 delimiter ("u1" does not cancel "u10").
  const snap10 = defCache.saveCachedSnapshot("u10", {
    me: { mid: "u10" },
    chats: [],
  });
  await defCache.clearAccountCache("u1");
  await snap10;
  assertEquals((await defCache.loadCachedSnapshot())?.account, "u10");
  await defCache.clearAllProfilesLocalCache();

  // Per-account epoch: clearAccountCache(uA) does not drop concurrent saveCachedHistory(uB).
  const writeB = defCache.saveCachedHistory("uB", "cB-concurrent", [{
    id: "b-concurrent",
    from: "peer",
    time: 2,
    text: "stay",
  }]);
  const clearA = defCache.clearAccountCache("uA");
  await Promise.all([writeB, clearA]);
  assertEquals(
    (await defCache.loadCachedHistory("uB", "cB-concurrent"))?.[0]?.id,
    "b-concurrent",
  );
  await defCache.clearAllLocalCache();

  // Failure-safe when IndexedDB is missing or throws.
  const missingCache = createLocalCache("default", undefined as never);
  assertEquals(await missingCache.loadCachedSnapshot(), null);
  await missingCache.saveCachedSnapshot("uA", { me: null, chats: [] });
  assertEquals(await missingCache.loadCachedHistory("uA", "c1"), null);
  const throwingIdb = {
    open() {
      throw new Error("SecurityError");
    },
  };
  const brokenCache = createLocalCache("default", throwingIdb as never);
  assertEquals(await brokenCache.loadCachedSnapshot(), null);
  await brokenCache.saveCachedHistory("uA", "c1", [{ id: "1" }]);
  await brokenCache.clearAllLocalCache();
  await brokenCache.clearMediaCache();

  // Transaction & request quota errors degrade silently with zero unhandled rejections.
  const unhandled: string[] = [];
  const onUnhandled = (e: Event) => {
    const ev = e as PromiseRejectionEvent;
    unhandled.push(String((ev.reason as Error)?.message || ev.reason));
    e.preventDefault();
  };
  globalThis.addEventListener("unhandledrejection", onUnhandled);
  try {
    const quotaErr = new Error("QuotaExceededError");
    const quotaDb = {
      objectStoreNames: { contains: () => true },
      addEventListener() {},
      transaction() {
        const tx: {
          error: unknown;
          oncomplete: (() => void) | null;
          onerror: (() => void) | null;
          onabort: (() => void) | null;
          objectStore: () => Record<string, unknown>;
        } = {
          error: quotaErr,
          oncomplete: null,
          onerror: null,
          onabort: null,
          objectStore() {
            const failReq = () => {
              const req: {
                error: unknown;
                onsuccess: (() => void) | null;
                onerror: (() => void) | null;
              } = { error: quotaErr, onsuccess: null, onerror: null };
              queueMicrotask(() => {
                req.onerror?.();
                tx.onerror?.();
                tx.onabort?.();
              });
              return req;
            };
            return {
              put: failReq,
              get: failReq,
              delete: failReq,
              getAllKeys: failReq,
              getAll: failReq,
            };
          },
        };
        return tx;
      },
    };
    const quotaIdb = {
      open() {
        const req: { result: unknown; onsuccess: (() => void) | null } = {
          result: quotaDb,
          onsuccess: null,
        };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
    };
    const qCache = createLocalCache("default", quotaIdb as never);
    await qCache.saveCachedSnapshot("user", { chats: [] });
    await qCache.saveCachedHistory("user", "c1", [{ id: "1", text: "hi" }]);
    await new Promise((r) => setTimeout(r, 0));
    assertEquals(unhandled, []);
  } finally {
    globalThis.removeEventListener("unhandledrejection", onUnhandled);
  }
});

Deno.test("a pending sweep survives a reload and another tab cannot repeat a completed sweep", async () => {
  let abort = false;
  const idb = makeFakeIndexedDb(() => {
    if (abort) throw new Error("aborted");
  });
  const markers = new MemoryStorage();
  const open = (profile = "default") =>
    createLocalCache(profile, idb as never, markers as never);
  const first = open();
  await first.saveCachedHistory("a", "one", [{ id: "old" }]);
  await first.saveCachedHistory("b", "one", [{ id: "other" }]);
  await open("work").saveCachedHistory("a", "one", [{ id: "work" }]);
  abort = true;
  await first.clearCachedHistories("a");
  const next = open();
  assertEquals(await next.loadCachedHistory("a", "one"), null);
  assertEquals(await next.loadCachedHistory("b", "one"), [{ id: "other" }]);
  assertEquals(await open("work").loadCachedHistory("a", "one"), [{
    id: "work",
  }]);
  abort = false;
  await next.saveCachedHistory("a", "one", [{ id: "new" }]);
  assertEquals(await first.loadCachedHistory("a", "one"), [{ id: "new" }]);
  assertEquals(markers.length, 0);
});

Deno.test("tabs clearing the same replay position can both persist new histories", async () => {
  const idb = makeFakeIndexedDb();
  const markers = new MemoryStorage();
  const open = () =>
    createLocalCache("default", idb as never, markers as never);
  const a = open(), b = open(), reader = open();
  const position = { boot: "b", streamId: "s", seq: 10 };
  await Promise.all([
    a.clearCachedHistories("a", position),
    b.clearCachedHistories("a", position),
  ]);
  await a.saveCachedHistory("a", "one", [{ id: "1" }]);
  await b.saveCachedHistory("a", "two", [{ id: "2" }]);
  assertEquals(await reader.loadCachedHistory("a", "one"), [{ id: "1" }]);
  assertEquals(await reader.loadCachedHistory("a", "two"), [{ id: "2" }]);
  await Promise.all([
    a.clearCachedHistories("a", position),
    b.clearCachedHistories("a", { ...position, seq: 11 }),
  ]);
  await a.saveCachedHistory("a", "one", [{ id: "stale" }]);
  assertEquals(await reader.loadCachedHistory("a", "one"), null);
});

Deno.test("a completed sweep and a missed marker still let tabs at the same position write", async () => {
  for (const order of ["first", "second", "missed"]) {
    const idb = makeFakeIndexedDb(), storage = new MemoryStorage();
    const open = () =>
      createLocalCache("default", idb as never, storage as never);
    const a = open(), b = open(), reader = open();
    const pos = { boot: "b", streamId: "s", seq: 10 };
    const clearA = () => a.clearCachedHistories("a", pos);
    const clearB = () => b.clearCachedHistories("a", pos);
    if (order === "missed") {
      const pending = clearA();
      storage.values.clear();
      await Promise.all([pending, clearB()]);
    } else if (order === "first") {
      await clearA();
      await clearB();
    } else {
      await clearB();
      await clearA();
    }
    await a.saveCachedHistory("a", "one", [{ id: "one" }]);
    await b.saveCachedHistory("a", "two", [{ id: "two" }]);
    assertEquals(
      await reader.loadCachedHistory("a", "one"),
      [{ id: "one" }],
      order,
    );
    assertEquals(
      await reader.loadCachedHistory("a", "two"),
      [{ id: "two" }],
      order,
    );
    await reader.clearAccountCache("a");
    await reader.saveCachedHistory("a", "one", [{ id: "new" }]);
    await a.saveCachedHistory("a", "one", [{ id: "stale" }]);
    assertEquals(await reader.loadCachedHistory("a", "one"), [{ id: "new" }]);
  }
});

Deno.test("a later redaction fences same-position snapshots from a tab that missed it", async () => {
  for (const kind of ["unsend", "deleteMessage", "deleteChat"]) {
    const idb = makeFakeIndexedDb(), markers = new MemoryStorage();
    const open = () =>
      createLocalCache("default", idb as never, markers as never);
    const a = open(), b = open(), reader = open();
    const pos = { boot: "b", streamId: "s", seq: 10 };
    await a.clearCachedHistories("a", pos);
    await b.clearCachedHistories("a", pos);
    const stale = [{ id: "1", text: "removed" }];
    await b.saveCachedHistory("a", "one", stale);
    const event = { kind, chat: "one", messageId: "1", seq: 11 };
    await b.redactCachedHistory("a", event, pos.boot, pos.streamId);
    await a.saveCachedHistory("a", "one", stale);
    const rows = await reader.loadCachedHistory("a", "one");
    if (kind === "unsend") {
      assertEquals(rows?.[0]?.text, "");
      assertEquals(rows?.[0]?.unsent, true);
    } else assertEquals(rows, null);
    await b.saveCachedHistory("a", "two", [{ id: "fresh" }]);
    assertEquals(await reader.loadCachedHistory("a", "two"), [{ id: "fresh" }]);
    await a.redactCachedHistory("a", event, pos.boot, pos.streamId);
    await a.saveCachedHistory("a", "three", [{ id: "caught-up" }]);
    assertEquals(await reader.loadCachedHistory("a", "three"), [{
      id: "caught-up",
    }]);
  }
});

Deno.test("a failed first history write can retry without a phantom version", async () => {
  let fail = true;
  const cache = createLocalCache(
    "default",
    makeFakeIndexedDb(() => {
      if (fail) throw new Error("quota");
    }) as never,
  );
  await cache.saveCachedHistory("a", "one", [{ id: "failed" }]);
  fail = false;
  await cache.saveCachedHistory("a", "one", [{ id: "fresh" }]);
  assertEquals(await cache.loadCachedHistory("a", "one"), [{ id: "fresh" }]);
});

Deno.test("a failed first writer cannot recreate a cleared account", async () => {
  let fail = true;
  const idb = makeFakeIndexedDb(() => {
    if (fail) throw new Error("quota");
  });
  const markers = new MemoryStorage();
  const open = () =>
    createLocalCache("default", idb as never, markers as never);
  const a = open(), b = open();
  const stale = [{ id: "1", text: "deleted" }];
  await a.saveCachedHistory("a", "one", stale);
  fail = false;
  await b.clearCachedHistories("a", { boot: "b", streamId: "s", seq: 10 });
  await b.saveCachedHistory("a", "one", stale);
  await b.redactCachedHistory(
    "a",
    { kind: "deleteChat", chat: "one", seq: 11 },
    "b",
    "s",
  );
  await b.clearOtherAccountCaches("b");
  await a.saveCachedHistory("a", "one", stale);
  assertEquals(await open().loadCachedHistory("a", "one"), null);
});

Deno.test("an unavailable first open cannot grant a later tab's history version", async () => {
  const idb = makeFakeIndexedDb(), markers = new MemoryStorage();
  let unavailable = true;
  const a = createLocalCache("default", {
    open() {
      if (unavailable) throw new Error("temporarily unavailable");
      return idb.open();
    },
  } as never, markers as never);
  const b = createLocalCache("default", idb as never, markers as never);
  const stale = [{ id: "1", text: "old" }];
  await a.saveCachedHistory("a", "one", stale);
  unavailable = false;
  await b.saveCachedHistory("a", "one", stale);
  await b.redactCachedHistory(
    "a",
    { kind: "deleteChat", chat: "one", seq: 1 },
    "b",
    "s",
  );
  await a.saveCachedHistory("a", "one", stale);
  assertEquals(await b.loadCachedHistory("a", "one"), null);
});

for (const kind of ["unsend", "deleteMessage", "deleteChat"]) {
  Deno.test(`failed first write cannot overwrite another tab's ${kind}`, async () => {
    let fail = true;
    const idb = makeFakeIndexedDb(() => {
      if (fail) throw new Error("quota");
    });
    const markers = new MemoryStorage();
    const open = () =>
      createLocalCache("default", idb as never, markers as never);
    const a = open(), b = open();
    const stale = [{ id: "1", text: "removed" }];
    await a.saveCachedHistory("a", "one", stale);
    fail = false;
    await b.clearCachedHistories("a", { boot: "b", streamId: "s", seq: 10 });
    await b.saveCachedHistory("a", "one", stale);
    await b.redactCachedHistory(
      "a",
      { kind, chat: "one", messageId: "1", seq: 11 },
      "b",
      "s",
    );
    await a.saveCachedHistory("a", "one", stale);
    const rows = await open().loadCachedHistory("a", "one");
    if (kind === "unsend") {
      assertEquals(rows?.[0]?.unsent, true);
      assertEquals(rows?.[0]?.text, "");
    } else assertEquals(rows, null);
  });
}

for (
  const order of ["interleaved", "sequential", "no-boot", "legacy", "restart"]
) {
  Deno.test(`two tabs can save after the same redaction batch (${order})`, async () => {
    const idb = makeFakeIndexedDb(), markers = new MemoryStorage();
    const open = () =>
      createLocalCache("default", idb as never, markers as never);
    const a = open(), b = open();
    const stale = [{ id: "1", text: "old" }, { id: "2", text: "old" }];
    await a.saveCachedHistory("a", "one", stale);
    await b.loadCachedHistory("a", "one");
    const redact = (tab: typeof a, seq: number) =>
      tab.redactCachedHistory(
        "a",
        {
          kind: "unsend",
          chat: "one",
          messageId: String(seq - 10),
          seq,
          at: 1000 + seq,
        },
        order === "no-boot" || order === "legacy"
          ? ""
          : order === "restart" && tab === b
          ? "next"
          : "b",
        order === "legacy" ? "" : "s",
      );
    await redact(a, 11);
    if (order === "interleaved") await redact(b, 11);
    await redact(a, 12);
    if (order !== "interleaved") await redact(b, 11);
    await b.saveCachedHistory("a", "one", stale);
    assertEquals(
      (await open().loadCachedHistory("a", "one"))?.map((
        row: { text: string },
      ) => row.text),
      ["", ""],
    );
    await redact(b, 12);
    await a.saveCachedHistory("a", "two", [{ id: "A" }]);
    await b.saveCachedHistory("a", "three", [{ id: "B" }]);
    const reader = open();
    assertEquals(await reader.loadCachedHistory("a", "two"), [{ id: "A" }]);
    assertEquals(await reader.loadCachedHistory("a", "three"), [{ id: "B" }]);
  });
}

Deno.test("a tab missing the first redaction cannot skip ahead by repeating the second", async () => {
  const idb = makeFakeIndexedDb(), markers = new MemoryStorage();
  const open = () =>
    createLocalCache("default", idb as never, markers as never);
  const a = open(), b = open();
  const stale = [{ id: "1", text: "old" }, { id: "2", text: "old" }];
  await a.saveCachedHistory("a", "one", stale);
  await b.loadCachedHistory("a", "one");
  const redact = (tab: typeof a, id: string, seq: number) =>
    tab.redactCachedHistory(
      "a",
      { kind: "deleteMessage", chat: "one", messageId: id, seq },
      "b",
      "s",
    );
  await redact(a, "1", 1);
  await redact(a, "2", 2);
  await redact(b, "2", 2);
  await b.saveCachedHistory("a", "one", stale);
  assertEquals(await open().loadCachedHistory("a", "one"), null);
});

Deno.test("deleteChat retries transient open failure before the next event projects cached rows", async () => {
  for (const failOpen of [false, true]) {
    const idb = makeFakeIndexedDb(), markers = new MemoryStorage();
    const reader = createLocalCache("default", idb as never, markers as never);
    await reader.saveCachedHistory("a", "one", [{
      id: "old",
      text: "removed",
    }]);
    let fail = failOpen;
    const cache = createLocalCache("default", {
      open() {
        if (fail) {
          fail = false;
          throw new Error("temporary");
        }
        return idb.open();
      },
    } as never, markers as never);
    const model = createModel();
    Object.assign(model, {
      account: "a",
      boot: "b",
      streamId: "s",
      eventsSeen: true,
      seq: 19,
    });
    const chat = createChatController({ model, ...cache });
    const state = createStateController({
      model,
      ...cache,
      ...chat,
      renderChats() {},
      messageSound() {},
    });
    state.onFrame({
      boot: "b",
      streamId: "s",
      event: { seq: 20, kind: "deleteChat", chat: "one" },
    });
    state.onFrame({
      boot: "b",
      streamId: "s",
      event: {
        seq: 21,
        kind: "message",
        chat: "one",
        message: { id: "new", chat: "one", text: "new" },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const rows = await reader.loadCachedHistory("a", "one");
    assertEquals(
      rows?.some((r: { id: string }) => r.id === "old") ?? false,
      false,
    );
  }
});

Deno.test("a persistent redaction failure invalidates cached history across reload", async () => {
  const idb = makeFakeIndexedDb(), markers = new MemoryStorage();
  const open = () =>
    createLocalCache("default", idb as never, markers as never);
  await open().saveCachedHistory("a", "one", [{ id: "old", text: "removed" }]);
  const blocked = createLocalCache("default", {
    open() {
      throw new Error("unavailable");
    },
  } as never, markers as never);
  await blocked.redactCachedHistory(
    "a",
    { kind: "deleteChat", chat: "one", seq: 10 },
    "b",
    "s",
  );
  assertEquals(markers.length, 1);
  assertEquals(await open().loadCachedHistory("a", "one"), null);
  assertEquals(markers.length, 0);
});

Deno.test("replaying evicted recalls cannot lock out a page already past the batch", async () => {
  const idb = makeFakeIndexedDb(), markers = new MemoryStorage();
  const open = () =>
    createLocalCache("default", idb as never, markers as never);
  const a = open(), b = open();
  await a.saveCachedHistory("a", "one", [{ id: "1", text: "old" }]);
  await b.loadCachedHistory("a", "one");
  const redact = (page: typeof a, seq: number) =>
    page.redactCachedHistory(
      "a",
      { chat: "one", kind: "unsend", messageId: String(seq), seq },
      "b",
      "s",
    );
  for (let i = 1; i <= 1001; i++) await redact(a, i);
  await redact(b, 1);
  await a.saveCachedHistory("a", "two", [{ id: "fresh" }]);
  assertEquals(await open().loadCachedHistory("a", "two"), [{ id: "fresh" }]);
  assertEquals(
    (idb.stores.get("meta")?.get("lru:default\0a")?.redactions as unknown[])
      .length,
    1000,
  );
});

Deno.test("a delayed duplicate chat deletion cannot remove history added after revival", async () => {
  for (const laterEvent of [false, true]) {
    const idb = makeFakeIndexedDb(), markers = new MemoryStorage();
    const open = () =>
      createLocalCache("default", idb as never, markers as never);
    const a = open(), b = open();
    await a.saveCachedHistory("a", "one", [{ id: "1" }]);
    await b.loadCachedHistory("a", "one");
    const deletion = { kind: "deleteChat", chat: "one", seq: 20 };
    await a.redactCachedHistory("a", deletion, "b", "s");
    await a.saveCachedHistory("a", "one", [{ id: "new" }]);
    if (laterEvent) {
      await a.redactCachedHistory(
        "a",
        { kind: "unsend", chat: "two", messageId: "2", seq: 21 },
        "b",
        "s",
      );
    }
    const model = createModel();
    Object.assign(model, {
      account: "a",
      boot: "b",
      streamId: "s",
      eventsSeen: true,
      seq: 19,
    });
    const chat = createChatController({ model, ...b });
    let removal = Promise.resolve();
    const state = createStateController({
      model,
      ...b,
      renderChats() {},
      removeChatCache(id: string) {
        removal = chat.removeChatCache(id);
      },
    });
    state.onFrame({ boot: "b", streamId: "s", event: deletion });
    await removal;
    await b.saveCachedHistory("a", "other", [{ id: "catching-up" }]);
    assertEquals(await open().loadCachedHistory("a", "one"), [{ id: "new" }]);
  }
});

Deno.test("a stale tab may redact the current history without republishing its snapshot", async () => {
  const idb = makeFakeIndexedDb();
  const storage = new MemoryStorage();
  const open = () =>
    createLocalCache("default", idb as never, storage as never);
  const oldTab = open(), current = open();
  const old = [{ id: "1", text: "old" }];
  await oldTab.saveCachedHistory("a", "one", old);
  await current.clearCachedHistories("a", { boot: "b", streamId: "s", seq: 9 });
  await current.saveCachedHistory("a", "one", [...old, {
    id: "2",
    text: "new",
  }]);
  const model = createModel();
  Object.assign(model, {
    account: "a",
    boot: "b",
    streamId: "s",
    eventsSeen: true,
    seq: 9,
  });
  let pending = Promise.resolve();
  const controller = createStateController({
    model,
    cacheHistoryEvent() {},
    renderChats() {},
    saveCachedSnapshot() {},
    redactCachedHistory(account: string, event: object) {
      pending = oldTab.redactCachedHistory(account, event);
    },
  });
  let seq = 9;
  for (const kind of ["unsend", "deleteMessage", "deleteChat"]) {
    controller.onFrame({
      boot: "b",
      streamId: "s",
      event: { kind, chat: "one", messageId: "1", seq: ++seq },
    });
    await pending;
    await oldTab.saveCachedHistory("a", "one", old);
    const rows = await open().loadCachedHistory("a", "one");
    if (kind === "unsend") {
      assertEquals(rows?.[0]?.unsent, true);
      assertEquals(rows?.[0]?.text, "");
      assertEquals(rows?.[1]?.text, "new");
    } else if (kind === "deleteMessage") {
      assertEquals(rows, [{ id: "2", text: "new" }]);
    } else assertEquals(rows, null);
  }
});

Deno.test("a pre-gap tab cannot restore invalid rows by saving a stale snapshot", async () => {
  for (const interrupted of [false, true]) {
    let abort = false;
    const idb = makeFakeIndexedDb(() => {
      if (abort) throw new Error("abort");
    });
    const markers = new MemoryStorage();
    const open = () =>
      createLocalCache("default", idb as never, markers as never);
    const first = open(), oldTab = open();
    await first.saveCachedHistory("a", "one", [{ id: "old" }]);
    const stale = await oldTab.loadCachedHistory("a", "one");
    assertEquals(stale, [{ id: "old" }]);
    abort = interrupted;
    await first.clearCachedHistories("a");
    abort = false;
    await oldTab.saveCachedHistory("a", "one", stale);
    assertEquals(await open().loadCachedHistory("a", "one"), null);
    await first.saveCachedHistory("a", "one", [{ id: "fresh" }]);
    await oldTab.saveCachedHistory("a", "one", stale);
    assertEquals(await open().loadCachedHistory("a", "one"), [{ id: "fresh" }]);
  }
});

Deno.test("successful account and profile clearing removes only the matching pending markers", async () => {
  let abort = true;
  const idb = makeFakeIndexedDb(() => {
    if (abort) throw new Error("abort");
  });
  const markers = new MemoryStorage();
  const open = (scope: string) =>
    createLocalCache(scope, idb as never, markers as never);
  const first = open("default"), other = open("work");
  for (const account of ["a", "b", "c"]) {
    await first.clearCachedHistories(account);
  }
  await other.clearCachedHistories("a");
  assertEquals(markers.length, 4);
  abort = false;
  const fresh = open("default");
  await fresh.clearAccountCache("b");
  assertEquals(markers.length, 3);
  await fresh.clearOtherAccountCaches("a");
  assertEquals(markers.length, 2);
  await fresh.clearAllLocalCache();
  assertEquals(markers.length, 1);
  await fresh.clearAllProfilesLocalCache();
  assertEquals(markers.length, 0);
});

Deno.test("a failed history sweep blocks stale reads until a serialized retry succeeds", async () => {
  let failures = 0;
  const idb = makeFakeIndexedDb(() => {
    if (failures > 0) {
      failures--;
      throw new Error("sweep interrupted");
    }
  });
  const cache = createLocalCache("default", idb as never);
  const other = createLocalCache("work", idb as never);
  const seed = async () => {
    await cache.saveCachedHistory("a", "one", [{ id: "old" }]);
    await cache.saveCachedHistory("a", "two", [{ id: "hidden" }]);
  };
  await seed();
  await cache.saveCachedHistory("b", "one", [{ id: "other-account" }]);
  await other.saveCachedHistory("a", "one", [{ id: "other-profile" }]);
  failures = 2;
  await cache.clearCachedHistories("a");
  assertEquals(await cache.loadCachedHistory("a", "one"), null);
  assertEquals(idb.stores.get("histories")?.has("default\0a\0one"), true);
  assertEquals(await cache.loadCachedHistory("a", "two"), null);
  assertEquals(idb.stores.get("histories")?.has("default\0a\0one"), false);
  await seed();
  failures = 1;
  const clear = cache.clearCachedHistories("a");
  const write = cache.saveCachedHistory("a", "one", [{ id: "after" }]);
  const read = cache.loadCachedHistory("a", "one");
  await Promise.all([clear, write]);
  assertEquals(await read, [{ id: "after" }]);
  assertEquals(await cache.loadCachedHistory("a", "two"), null);
  assertEquals(await cache.loadCachedHistory("b", "one"), [{
    id: "other-account",
  }]);
  assertEquals(await other.loadCachedHistory("a", "one"), [{
    id: "other-profile",
  }]);

  let first = true;
  const reopened = createLocalCache("default", {
    open() {
      if (first) {
        first = false;
        throw new Error("storage temporarily unavailable");
      }
      return idb.open();
    },
  } as never);
  await reopened.clearCachedHistories("a");
  assertEquals(idb.stores.get("histories")?.has("default\0a\0one"), true);
  assertEquals(await reopened.loadCachedHistory("a", "one"), null);
  assertEquals(idb.stores.get("histories")?.has("default\0a\0one"), false);
});

Deno.test("a page that learns its account clears other accounts' offline copies once, whether or not it hydrated first", async () => {
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
  };
  async function scenario(
    { seed, live, hydrateFirst }: {
      seed: (cache: ReturnType<typeof createLocalCache>) => Promise<void>;
      live: string;
      hydrateFirst: boolean;
    },
  ) {
    const fakeIdb = makeFakeIndexedDb();
    const cache = createLocalCache("default", fakeIdb as never);
    const work = createLocalCache("work", fakeIdb as never);
    await work.saveCachedSnapshot("u-W", { me: { mid: "u-W" }, chats: [] });
    await work.saveCachedHistory("u-W", "c-W", [{ id: "w1", text: "keep" }]);
    await seed(cache);
    let media = 0;
    let sweeps = 0;
    const cleared: string[] = [];
    const model = createModel();
    const state = createStateController({
      model,
      loadCachedSnapshot: cache.loadCachedSnapshot,
      saveCachedSnapshot: cache.saveCachedSnapshot,
      clearAccountCache: (acct: string) => {
        cleared.push(acct);
        return cache.clearAccountCache(acct);
      },
      clearOtherAccountCaches: (acct: string) => {
        sweeps++;
        return cache.clearOtherAccountCaches(acct);
      },
      clearAllLocalCache: cache.clearAllLocalCache,
      clearMediaCache: () => {
        media++;
        return Promise.resolve();
      },
      renderLogin: () => {},
      renderAccount: () => {},
      renderNotices: () => {},
      renderChats: () => {},
      setLastAccount: () => {},
      clearLastAccount: () => {},
      saveComposer: () => {},
      closeChat: () => {},
      clearHistoryCache: () => {},
      loadHistory: () => {},
      canAutoRead: () => false,
      flushSendQueue: () => {},
    });
    const frame = {
      web: "state",
      state: {
        bootId: "b",
        login: { status: "ok" },
        me: { mid: live },
        chats: [{ mid: `c-${live}` }],
      },
    };
    const hydrate = state.hydrateFromCache();
    if (hydrateFirst) await hydrate;
    state.onFrame(frame);
    await hydrate;
    await settle();
    // A second state frame for the same account does not sweep again.
    state.onFrame(frame);
    await settle();
    assertEquals(sweeps, 1);
    return { model, cache, work, media, cleared };
  }
  const seedA = async (cache: ReturnType<typeof createLocalCache>) => {
    await cache.saveCachedSnapshot("u-A", { me: { mid: "u-A" }, chats: [] });
    await cache.saveCachedHistory("u-A", "c-A", [{ id: "a1", text: "old" }]);
  };

  // Live state for B beats the cached read of A: A's copies and the media
  // cache go; B's new snapshot and the other profile stay.
  const race = await scenario({
    seed: seedA,
    live: "u-B",
    hydrateFirst: false,
  });
  assertEquals(race.model.account, "u-B");
  assertEquals(race.media, 1);
  assertEquals(await race.cache.loadCachedHistory("u-A", "c-A"), null);
  assertEquals((await race.cache.loadCachedSnapshot())?.account, "u-B");
  assertEquals((await race.work.loadCachedSnapshot())?.account, "u-W");
  assertEquals(
    (await race.work.loadCachedHistory("u-W", "c-W"))?.[0]?.id,
    "w1",
  );

  // The cached read wins: the switch clears A once, and the sweep does not
  // clear the media cache a second time.
  const hydrated = await scenario({
    seed: seedA,
    live: "u-B",
    hydrateFirst: true,
  });
  assertEquals(hydrated.cleared, ["u-A"]);
  assertEquals(hydrated.media, 1);
  assertEquals(await hydrated.cache.loadCachedHistory("u-A", "c-A"), null);

  // A reload of the same account, in either order, keeps its copies and the
  // media cache.
  for (const hydrateFirst of [false, true]) {
    const same = await scenario({ seed: seedA, live: "u-A", hydrateFirst });
    assertEquals(same.media, 0);
    assertEquals(same.cleared, []);
    assertEquals(
      (await same.cache.loadCachedHistory("u-A", "c-A"))?.[0]?.id,
      "a1",
    );
  }

  // An earlier page missed the switch: B is the last account, A's copies are
  // left behind. A normal hydrated reload of B finds and clears them.
  const orphan = await scenario({
    seed: async (cache) => {
      await seedA(cache);
      await cache.saveCachedSnapshot("u-B", { me: { mid: "u-B" }, chats: [] });
    },
    live: "u-B",
    hydrateFirst: true,
  });
  assertEquals(orphan.cleared, []);
  assertEquals(orphan.media, 1);
  assertEquals(await orphan.cache.loadCachedHistory("u-A", "c-A"), null);
  assertEquals((await orphan.cache.loadCachedSnapshot())?.account, "u-B");
});

Deno.test("history writes queued for another account do not come back after the sweep deletes its copies", async () => {
  const cache = createLocalCache("default", makeFakeIndexedDb() as never);
  await cache.saveCachedHistory("u-A", "c-0", [{ id: "a0", text: "old" }]);
  const chats = ["c-0", "c-1", "c-2", "c-3", "c-4", "c-5"];
  const writes = chats.slice(1).map((chat) =>
    cache.saveCachedHistory("u-A", chat, [{ id: chat, text: "old" }])
  );
  assertEquals(await cache.clearOtherAccountCaches("u-B"), true);
  await Promise.all(writes);
  for (const chat of chats) {
    assertEquals(await cache.loadCachedHistory("u-A", chat), null, chat);
  }
});

Deno.test("state hydration respects live state race, defers offline RPC until applyState, and clears on logout", async () => {
  // 1. Slow loadCachedSnapshot resolving after live applyState must not overwrite live state.
  let releaseSnap!: (snap: Record<string, unknown> | null) => void;
  const raceModel = createModel();
  const raceState = createStateController({
    model: raceModel,
    loadCachedSnapshot: () => new Promise((resolve) => releaseSnap = resolve),
    saveCachedSnapshot: () => Promise.resolve(),
    clearOtherAccountCaches: () => Promise.resolve(false),
    clearAccountCache: () => Promise.resolve(),
    clearAllLocalCache: () => Promise.resolve(),
    clearMediaCache: () => Promise.resolve(),
    renderLogin: () => {},
    renderAccount: () => {},
    renderNotices: () => {},
    renderChats: () => {},
    setLastAccount: () => {},
    clearLastAccount: () => {},
    saveComposer: () => {},
    closeChat: () => {},
    clearHistoryCache: () => {},
    loadHistory: () => {},
    canAutoRead: () => false,
    flushSendQueue: () => {},
  });
  const pendingHydrate = raceState.hydrateFromCache();
  raceState.onFrame({
    web: "state",
    state: {
      bootId: "live-boot",
      login: { status: "ok" },
      me: { mid: "u-live", displayName: "Live" },
      chats: [{ mid: "c-live", name: "Live Chat" }],
    },
  });
  releaseSnap({
    account: "u-stale",
    me: { mid: "u-stale", displayName: "Stale" },
    chats: [{ mid: "c-stale", name: "Stale Chat" }],
  });
  await pendingHydrate;
  assertEquals(raceModel.account, "u-live");
  assertEquals(raceModel.hydrated, false);
  assertEquals(raceModel.chats.map((c: { mid: string }) => c.mid), ["c-live"]);

  // 1b. Early idle arriving before slow hydrateFromCache clears profile cache too.
  let idleClearedAll = 0;
  let idleClearedMedia = 0;
  let releaseIdleSnap!: (snap: Record<string, unknown> | null) => void;
  const idleModel = createModel();
  const idleBase = {
    saveCachedSnapshot: () => Promise.resolve(),
    clearOtherAccountCaches: () => Promise.resolve(false),
    clearAccountCache: () => Promise.resolve(),
    renderLogin: () => {},
    renderAccount: () => {},
    renderNotices: () => {},
    renderChats: () => {},
    setLastAccount: () => {},
    clearLastAccount: () => {},
    saveComposer: () => {},
    closeChat: () => {},
    clearHistoryCache: () => {},
    loadHistory: () => {},
    canAutoRead: () => false,
    flushSendQueue: () => {},
  };
  const idleState = createStateController({
    ...idleBase,
    model: idleModel,
    loadCachedSnapshot: () =>
      new Promise((resolve) => releaseIdleSnap = resolve),
    clearAllLocalCache: () => {
      idleClearedAll++;
      return Promise.resolve();
    },
    clearMediaCache: () => {
      idleClearedMedia++;
      return Promise.resolve();
    },
  });
  const idleHydrate = idleState.hydrateFromCache();
  idleState.onFrame({
    web: "state",
    state: { bootId: "b-idle", login: { status: "idle" }, chats: [] },
  });
  releaseIdleSnap({
    account: "u-logged-out",
    me: { mid: "u-logged-out" },
    chats: [{ mid: "c-old" }],
  });
  await idleHydrate;
  assertEquals(idleModel.account, "");
  assertEquals([idleClearedAll, idleClearedMedia], [1, 1]);

  // 1c. Transient "starting" frame arriving before slow loadCachedSnapshot still allows hydration (for null or same account), but blocks foreign account or post-logout reads.
  let releaseStartSnap!: (snap: Record<string, unknown> | null) => void;
  const startModel = createModel();
  const startLogins: string[] = [];
  const startState = createStateController({
    ...idleBase,
    model: startModel,
    loadCachedSnapshot: () =>
      new Promise((resolve) => releaseStartSnap = resolve),
    clearAllLocalCache: () => Promise.resolve(),
    clearMediaCache: () => Promise.resolve(),
    renderLogin: (s: { login?: { status?: string } }) =>
      startLogins.push(String(s.login?.status || "")),
  });
  const startHydrate = startState.hydrateFromCache();
  startState.onFrame({
    web: "state",
    state: { bootId: "b-s", login: { status: "starting" }, chats: [] },
  });
  assertEquals(startLogins, ["starting"]);
  releaseStartSnap({
    account: "u-start",
    me: { mid: "u-start", displayName: "Start" },
    chats: [{ mid: "c-s", name: "Cached Start" }],
  });
  await startHydrate;
  assertEquals(startModel.hydrated, true);
  assertEquals(startModel.account, "u-start");
  assertEquals(startModel.chats.length, 1);
  assertEquals(startLogins, ["starting", "ok"]);

  // Foreign account in starting state refuses cached account A.
  let releaseForeignSnap!: (snap: Record<string, unknown> | null) => void;
  const foreignModel = createModel();
  const foreignState = createStateController({
    ...idleBase,
    model: foreignModel,
    loadCachedSnapshot: () =>
      new Promise((resolve) => releaseForeignSnap = resolve),
    clearAllLocalCache: () => Promise.resolve(),
    clearMediaCache: () => Promise.resolve(),
  });
  const foreignHydrate = foreignState.hydrateFromCache();
  foreignState.onFrame({
    web: "state",
    state: {
      bootId: "b-f",
      login: { status: "starting" },
      me: { mid: "u-B" },
      chats: [],
    },
  });
  releaseForeignSnap({
    account: "u-A",
    me: { mid: "u-A" },
    chats: [{ mid: "c-A" }],
  });
  await foreignHydrate;
  assertEquals(foreignModel.hydrated, false);
  assertEquals(foreignModel.account, "u-B");
  assertEquals(foreignModel.chats, []);

  // 2. Offline hydrated boot -> openChat renders IDB history without RPC -> live applyState syncs history + members.
  const model = createModel();
  const commands: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const clearedAccounts: string[] = [];
  let clearedMedia = 0;
  let savedSnaps = 0;
  let savedHistories = 0;
  let rendered = 0;
  let transportReady = true;

  const ctx = {
    model,
    isTransportReady: () => transportReady,
    sync: createSyncEngine(),
    command: (cmd: string, args: Record<string, unknown> = {}) => {
      commands.push({ cmd, args });
      if (cmd === "history") {
        return Promise.resolve([
          { id: "m-fresh", from: "peer", time: 20, text: "fresh" },
        ]);
      }
      if (cmd === "members") {
        return Promise.resolve([{ mid: "u1", name: "Member" }]);
      }
      return Promise.resolve({});
    },
    loadCachedSnapshot: () =>
      Promise.resolve({
        account: "u-me",
        me: { mid: "u-me", displayName: "Me" },
        chats: [{ mid: "c-group", name: "Group" }],
        chatList: null,
      }),
    saveCachedSnapshot: () => {
      savedSnaps++;
      return Promise.resolve();
    },
    loadCachedHistory: (_acct: string, c: string) =>
      c === "c-group"
        ? Promise.resolve([
          { id: "m-cached", from: "peer", time: 10, text: "cached" },
        ])
        : Promise.resolve(null),
    saveCachedHistory: () => {
      savedHistories++;
      return Promise.resolve();
    },
    clearOtherAccountCaches: () => Promise.resolve(false),
    clearAccountCache: (acct: string) => {
      clearedAccounts.push(acct);
      return Promise.resolve();
    },
    clearMediaCache: () => {
      clearedMedia++;
      return Promise.resolve();
    },
    hydrateFromCache: () => state.hydrateFromCache(),
    openChat: (c: string) => chat.openChat(c),
    closeChat: () => chat.closeChat(),
    loadHistory: (c: string, mr: boolean) => chat.loadHistory(c, mr),
    clearHistoryCache: () => chat.clearHistoryCache(),
    cacheHistoryEvent: (c: string, ev: object) => chat.cacheHistoryEvent(c, ev),
    reconcilePending: (c: string, rows: object[]) =>
      state.reconcilePending(c, rows),
    pendingFor: () => [],
    writePending: () => {},
    applyEvent: (ev: object, r: boolean) => state.applyEvent(ev, r),
    canAutoRead: () => true,
    autoReadEnabled: () => true,
    messageSound: () => {},
    saveComposer: () => {},
    closeStickerPicker: () => {},
    setMentionOpen: () => {},
    hideChat: () => {},
    showChat: () => {},
    showChatList: () => {},
    reportFocus: () => {},
    restoreComposer: () => {},
    renderActiveHeader: () => {},
    renderChats: () => {},
    renderMessages: () => {
      rendered++;
    },
    renderLogin: () => {},
    renderAccount: () => {},
    renderNotices: () => {},
    focusComposer: () => {},
    updateMentionPicker: () => {},
    displayError: (e: Error) => {
      throw e;
    },
    setLastAccount: () => {},
    clearLastAccount: () => {},
    renderTitle: () => {},
    start: () => {},
    flushSendQueue: () => {},
  };
  const state = createStateController(ctx);
  const chat = createChatController(ctx);

  await state.hydrateFromCache();
  assertEquals(model.hydrated, true);
  assertEquals(model.account, "u-me");
  assertEquals(model.state, null);
  assertEquals(model.boot, "");
  assertEquals(model.chats.length, 1);

  chat.openChat("c-group");
  await Promise.resolve();
  await Promise.resolve();
  // Offline hydrated open renders cached history without firing history/members RPCs.
  assertEquals(commands, []);
  assertEquals(
    model.messages.map((m: { id?: string }) => m.id),
    ["m-cached"],
  );
  assert(rendered > 0);

  // Live first state frame connects: triggers history + members sync and persists snapshot & history.
  model.connected = true;
  state.onFrame({
    web: "state",
    state: {
      bootId: "b1",
      chatsRevision: 1,
      login: { status: "ok" },
      me: { mid: "u-me", displayName: "Me" },
      chats: [{ mid: "c-group", name: "Group" }],
    },
  });
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(model.hydrated, false);
  assertEquals(commands.map((c) => c.cmd), ["history", "members"]);
  assertEquals(
    model.messages.map((m: { id?: string }) => m.id),
    ["m-fresh"],
  );
  assert(savedSnaps >= 1);
  assert(savedHistories >= 1);

  // Quiet resync keeps the UI connected but cannot accept commands before state.
  commands.length = 0;
  transportReady = false;
  chat.openChat("c-group");
  assertEquals(commands, []);
  transportReady = true;
  const snapshot = {
    web: "state",
    state: {
      bootId: "b1",
      chatsRevision: 2,
      link: { push: "up" },
      login: { status: "ok" },
      me: { mid: "u-me", displayName: "Me" },
      chats: [{ mid: "c-group", name: "Group", unread: 0 }],
    },
  };
  state.onFrame(snapshot, { current: false });
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(commands.map((c) => c.cmd), ["history", "members"]);
  assertEquals(model.members.length, 1);
  commands.length = 0;
  state.onFrame(snapshot, { current: true });
  assertEquals(commands, [], "no reload for a fresh page and unchanged stream");
  state.onFrame(snapshot, { current: false });
  assertEquals(commands.map((c) => c.cmd), ["history"]);
  await Promise.resolve();
  await Promise.resolve();
  commands.length = 0;
  state.onFrame({
    web: "state",
    state: { ...snapshot.state, login: { status: "starting" } },
  }, { current: true });
  assertEquals(commands, []);
  state.onFrame(snapshot);
  await Promise.resolve();
  assertEquals(
    commands.map((c) => c.cmd),
    ["history"],
    "resume after starting still checks history",
  );

  // LINE logout clears account + media caches.
  state.onFrame({
    web: "state",
    state: {
      bootId: "b1",
      login: { status: "idle" },
      chats: [],
    },
  });
  assertEquals(clearedAccounts, ["u-me"]);
  assertEquals(clearedMedia, 1);

  // 3. Connected openChat renders IndexedDB cached history while network history RPC is still in flight.
  const connModel = createModel();
  connModel.account = "u-me";
  connModel.connected = true;
  let resolveSlowHistory!: (rows: Array<Record<string, unknown>>) => void;
  const connChat = createChatController({
    ...ctx,
    model: connModel,
    loadCachedHistory: () =>
      Promise.resolve([{
        id: "idb-1",
        from: "peer",
        time: 5,
        text: "from-idb",
      }]),
    command: (cmd: string) => {
      if (cmd === "history") {
        return new Promise((resolve) => resolveSlowHistory = resolve);
      }
      return Promise.resolve([]);
    },
  });
  connChat.openChat("u-slow");
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(
    connModel.messages.map((m: { id?: string }) => m.id),
    ["idb-1"],
  );
  resolveSlowHistory([{
    id: "net-1",
    from: "peer",
    time: 6,
    text: "from-net",
  }]);
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(
    connModel.messages.map((m: { id?: string }) => m.id),
    ["net-1"],
  );

  // 4. Deep link (model.linkChat) survives hydrated old-account -> live new-account transition.
  const linkModel = createModel();
  linkModel.linkChat = "c-link";
  const openedOnLive: string[] = [];
  const linkCtx = {
    ...ctx,
    model: linkModel,
    loadCachedSnapshot: () =>
      Promise.resolve({
        account: "u-old",
        me: { mid: "u-old", displayName: "Old" },
        chats: [{ mid: "c-link", name: "Link" }],
        chatList: null,
      }),
    openChat: (c: string) => {
      linkModel.active = c;
      openedOnLive.push(`${linkModel.account}:${c}`);
    },
    closeChat: () => {
      linkModel.active = "";
    },
  };
  const linkState = createStateController(linkCtx);
  await linkState.hydrateFromCache();
  assertEquals(linkModel.active, "c-link");
  assertEquals(linkModel.linkChat, "");
  linkState.onFrame({
    web: "state",
    state: {
      bootId: "b2",
      login: { status: "ok" },
      me: { mid: "u-new", displayName: "New" },
      chats: [{ mid: "c-link", name: "Link" }],
    },
  });
  assertEquals(linkModel.linkChat, "");
  assertEquals(linkModel.active, "c-link");
  assertEquals(openedOnLive, ["u-old:c-link", "u-new:c-link"]);

  // 5. Background event for an unloaded chat updates persistent IndexedDB history too.
  let persistedBg: Array<Record<string, unknown>> = [
    { id: "m-secret", from: "peer", time: 1, text: "secret" },
  ];
  const bgModel = createModel();
  bgModel.account = "u-me";
  bgModel.hydrated = true;
  bgModel.connected = false;
  const bgChat = createChatController({
    ...ctx,
    model: bgModel,
    loadCachedHistory: (_acct: string, c: string) =>
      Promise.resolve(
        c === "c-bg" ? persistedBg.map((r) => ({ ...r })) : null,
      ),
    saveCachedHistory: (
      _acct: string,
      c: string,
      rows: Array<Record<string, unknown>>,
    ) => {
      if (c === "c-bg") persistedBg = rows.map((r) => ({ ...r }));
      return Promise.resolve();
    },
  });
  bgChat.cacheHistoryEvent("c-bg", {
    kind: "unsend",
    chat: "c-bg",
    messageId: "m-secret",
  });
  await new Promise((r) => setTimeout(r, 0));
  assertEquals(persistedBg[0]?.unsent, true);
  assertEquals(persistedBg[0]?.text, "");
  bgChat.openChat("c-bg");
  await new Promise((r) => setTimeout(r, 0));
  assertEquals(
    (bgModel.messages as Array<{ unsent?: boolean; text?: string }>)[0]
      ?.unsent,
    true,
  );
  assertEquals(
    (bgModel.messages as Array<{ unsent?: boolean; text?: string }>)[0]?.text,
    "",
  );

  // 6. Switching away while offline loadCachedHistory is still pending must not wipe stored IDB history.
  let releasePendingRead!: (rows: Array<Record<string, unknown>>) => void;
  const savedChats: string[] = [];
  const switchModel = createModel();
  switchModel.account = "u-me";
  switchModel.hydrated = true;
  switchModel.connected = false;
  const switchChat = createChatController({
    ...ctx,
    model: switchModel,
    loadCachedHistory: (_acct: string, c: string) =>
      c === "c-first"
        ? new Promise((resolve) => releasePendingRead = resolve)
        : Promise.resolve([]),
    saveCachedHistory: (_acct: string, c: string) => {
      savedChats.push(c);
      return Promise.resolve();
    },
  });
  switchChat.openChat("c-first");
  switchChat.openChat("c-second");
  releasePendingRead([{ id: "keep-1", from: "peer", time: 1, text: "keep" }]);
  await new Promise((r) => setTimeout(r, 0));
  assertEquals(savedChats, []);

  // 7. Live unsend/message events in the currently open chat immediately persist to IDB without switching chats.
  let savedLiveRows: Array<Record<string, unknown>> = [];
  const liveModel = createModel();
  liveModel.account = "u-me";
  liveModel.boot = "b-live";
  liveModel.connected = true;
  const liveCtx = {
    ...ctx,
    model: liveModel,
    loadCachedHistory: () => Promise.resolve([]),
    saveCachedHistory: (
      _acct: string,
      c: string,
      rows: Array<Record<string, unknown>>,
    ) => {
      if (c === "c-active") savedLiveRows = rows.map((r) => ({ ...r }));
      return Promise.resolve();
    },
    command: (cmd: string) =>
      cmd === "history"
        ? Promise.resolve([{
          id: "m-live-1",
          from: "peer",
          time: 10,
          text: "original",
        }])
        : Promise.resolve([]),
    applyEvent: (ev: object, r: boolean) => liveState.applyEvent(ev, r),
    cacheHistoryEvent: (c: string, ev: object) =>
      liveChat.cacheHistoryEvent(c, ev),
    reconcilePending: (c: string, rows: object[]) =>
      liveState.reconcilePending(c, rows),
  };
  const liveState = createStateController(liveCtx);
  const liveChat = createChatController(liveCtx);
  liveChat.openChat("c-active");
  await new Promise((r) => setTimeout(r, 0));
  assertEquals(savedLiveRows.length, 1);
  liveState.onFrame({
    boot: "b-live",
    event: {
      seq: 1,
      kind: "unsend",
      chat: "c-active",
      messageId: "m-live-1",
    },
  });
  assertEquals(savedLiveRows[0]?.unsent, true);
  assertEquals(savedLiveRows[0]?.text, "");

  // 8. Burst background events serialize behind in-flight slow IDB save so unsend never gets overwritten by older edit.
  let releaseFirstSave!: () => void;
  let seqCalls = 0;
  let finalSeqRows: Array<Record<string, unknown>> = [];
  const seqModel = createModel();
  seqModel.account = "u-me";
  const seqChat = createChatController({
    ...ctx,
    model: seqModel,
    loadCachedHistory: () =>
      Promise.resolve([{ id: "m-seq", from: "peer", time: 1, text: "orig" }]),
    saveCachedHistory: (
      _acct: string,
      _c: string,
      rows: Array<Record<string, unknown>>,
    ) => {
      finalSeqRows = rows.map((r) => ({ ...r }));
      if (++seqCalls === 1) {
        return new Promise<void>((r) => releaseFirstSave = r);
      }
      return Promise.resolve();
    },
  });
  seqChat.cacheHistoryEvent("c-seq", {
    kind: "edit",
    message: { id: "m-seq", from: "peer", time: 1, text: "edit-1" },
  });
  seqChat.cacheHistoryEvent("c-seq", {
    kind: "edit",
    message: { id: "m-seq", from: "peer", time: 1, text: "edit-2" },
  });
  await new Promise((r) => setTimeout(r, 0));
  seqChat.cacheHistoryEvent("c-seq", {
    kind: "unsend",
    chat: "c-seq",
    messageId: "m-seq",
  });
  releaseFirstSave();
  await new Promise((r) => setTimeout(r, 0));
  assertEquals(finalSeqRows[0]?.unsent, true);
  assertEquals(finalSeqRows[0]?.text, "");

  // 9. Events arriving during loadHistory failure + pending IDB hydration are replayed onto restored cache and saved.
  let releaseHydrateRead!: (rows: Array<Record<string, unknown>>) => void;
  let rejectHydrateNet!: (err: Error) => void;
  let savedHydrateRows: Array<Record<string, unknown>> = [];
  const hModel = createModel();
  hModel.account = "u-me";
  hModel.boot = "b-hyd";
  hModel.connected = true;
  const hCtx = {
    ...ctx,
    model: hModel,
    loadCachedHistory: () =>
      new Promise<Array<Record<string, unknown>>>((resolve) =>
        releaseHydrateRead = resolve
      ),
    saveCachedHistory: (
      _acct: string,
      _c: string,
      rows: Array<Record<string, unknown>>,
    ) => {
      savedHydrateRows = rows.map((r) => ({ ...r }));
      return Promise.resolve();
    },
    command: (cmd: string) =>
      cmd === "history"
        ? new Promise((_resolve, reject) => rejectHydrateNet = reject)
        : Promise.resolve([]),
    applyEvent: (ev: object, r: boolean) => hState.applyEvent(ev, r),
    cacheHistoryEvent: (c: string, ev: object) =>
      hChat.cacheHistoryEvent(c, ev),
    reconcilePending: (c: string, r: object[]) => hState.reconcilePending(c, r),
    displayError: () => {},
  };
  const hState = createStateController(hCtx);
  const hChat = createChatController(hCtx);
  hChat.openChat("c-hyd");
  hState.onFrame({
    boot: "b-hyd",
    event: {
      seq: 1,
      kind: "unsend",
      chat: "c-hyd",
      messageId: "m-hyd",
    },
  });
  rejectHydrateNet(new Error("offline"));
  await new Promise((r) => setTimeout(r, 0));
  releaseHydrateRead([{ id: "m-hyd", from: "peer", time: 1, text: "secret" }]);
  await new Promise((r) => setTimeout(r, 0));
  assertEquals(
    (hModel.messages as Array<{ unsent?: boolean; text?: string }>)[0]
      ?.unsent,
    true,
  );
  assertEquals(
    (hModel.messages as Array<{ unsent?: boolean; text?: string }>)[0]?.text,
    "",
  );
  assertEquals(savedHydrateRows[0]?.unsent, true);
  assertEquals(savedHydrateRows[0]?.text, "");
});

Deno.test("login view clears caches only on 401/unauthenticated session or signout, never offline failure", async () => {
  const globals = globalThis as Record<string, unknown>;
  const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const origLoc = Object.getOwnPropertyDescriptor(globalThis, "location");
  const origFetch = globalThis.fetch;

  const elements = new Map<string, Record<string, unknown>>();
  const makeNode = (id: string) => {
    const target = new EventTarget() as unknown as Record<string, unknown>;
    target.id = id;
    target.hidden = true;
    target.value = "";
    target.textContent = "";
    target.disabled = false;
    target.classList = { toggle: () => {} };
    target.querySelector = () => ({ disabled: false });
    target.replaceChildren = () => {};
    target.append = () => {};
    target.focus = () => {};
    return target;
  };
  for (
    const id of [
      "signin-form",
      "web-signout",
      "line-login-button",
      "line-logout",
      "sync",
      "signin-error",
      "signin-screen",
      "app",
      "web-key",
    ]
  ) elements.set(id, makeNode(id));

  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: Object.assign(new EventTarget(), {
      visibilityState: "visible",
      activeElement: null,
      getElementById: (id: string) => {
        if (!elements.has(id)) elements.set(id, makeNode(id));
        return elements.get(id)!;
      },
    }),
  });
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { href: "https://box.tail.ts.net/" },
  });

  let mode: "offline" | "401" | "ok" = "offline";
  globalThis.fetch = (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/session") {
      if (mode === "offline") return Promise.reject(new TypeError("net"));
      if (mode === "401") {
        return Promise.resolve(new Response(null, { status: 401 }));
      }
      return Promise.resolve(
        new Response(JSON.stringify({ signedIn: true }), { status: 200 }),
      );
    }
    if (url === "/api/signout") {
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  };

  let hydrated = 0,
    clearedLocal = 0,
    clearedMedia = 0,
    started = 0,
    stopped = 0;
  try {
    const model = createModel();
    const view = createLoginView({
      model,
      t: (k: string) => k,
      english: true,
      renderTitle: () => {},
      hydrateFromCache: () => {
        hydrated++;
      },
      clearAllLocalCache: () => {
        clearedLocal++;
        return Promise.resolve();
      },
      clearMediaCache: () => {
        clearedMedia++;
        return Promise.resolve();
      },
      start: () => {
        started++;
      },
      stop: () => {
        stopped++;
      },
      displayError: () => {},
    });

    await view.beginSession();
    assertEquals([clearedLocal, clearedMedia, hydrated], [0, 0, 0]);

    mode = "401";
    await view.beginSession();
    assertEquals([clearedLocal, clearedMedia, hydrated], [1, 1, 0]);

    mode = "ok";
    await view.beginSession();
    assertEquals([hydrated, started], [1, 1]);

    (elements.get("web-signout") as unknown as EventTarget).dispatchEvent(
      new Event("click"),
    );
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    assertEquals([clearedLocal, clearedMedia, stopped], [2, 2, 1]);
  } finally {
    globalThis.fetch = origFetch;
    if (origDoc) Object.defineProperty(globalThis, "document", origDoc);
    else delete globals.document;
    if (origLoc) Object.defineProperty(globalThis, "location", origLoc);
    else delete globals.location;
  }
});

Deno.test("submitText queues offline messages in FIFO order, marks timeout failures, and preserves uncertain on mid-flight drop", async () => {
  const storage = new MemoryStorage();
  const model = createModel();
  model.account = "u-me";
  model.active = "c1";
  model.connected = false;
  const store = createDraftStore(model, storage);

  const resolvers: Array<{
    text: string;
    resolve: () => void;
    reject: (err: unknown) => void;
  }> = [];
  const waitQueue: Array<(ok: boolean) => void> = [];
  const waitTimeouts: number[] = [];
  const toasts: string[] = [];
  const send = createSendController({
    model,
    t: (k: string) => k,
    toast: (m: string) => toasts.push(m),
    displayError: () => {},
    sendFiles: () => {},
    openFilePicker: () => {},
    writePending: (c: string, rows: object[], a?: string) =>
      store.writePending(c, rows, a),
    pendingFor: (c?: string, a?: string) => store.pendingFor(c, a),
    forgetPending: (c: string, id: string, a?: string) =>
      store.forgetPending(c, id, a),
    renderMessages: () => {},
    setMentionOpen: () => {},
    clearComposer: () => {},
    saveComposer: () => {},
    focusComposer: () => {},
    waitConnected: (timeoutMs = 10000) => {
      waitTimeouts.push(timeoutMs);
      return new Promise<boolean>((resolve) => waitQueue.push(resolve));
    },
    command: (_cmd: string, args: { text?: string }) =>
      new Promise<void>((resolve, reject) =>
        resolvers.push({ text: String(args.text || ""), resolve, reject })
      ),
  });

  // Queue two messages while offline -> immediate "queued" bubbles, one waitConnected(0).
  send.submitText("first");
  send.submitText("second");
  const rows = () => model.messages as Array<{ text: string; status: string }>;
  assertEquals(rows().map((m) => m.text), [
    "first",
    "second",
  ]);
  assertEquals(rows().map((m) => m.status), ["queued", "queued"]);
  assertEquals(
    store.pendingFor("c1", "u-me").map((m: { status: string }) => m.status),
    ["queued", "queued"],
  );
  assertEquals(resolvers.length, 0);
  assertEquals(waitQueue.length, 1);
  assertEquals(waitTimeouts, [0]);

  // Reconnect -> promotes "first" to "sending" and dispatches ONLY "first" (strict FIFO); "second" stays "queued".
  model.connected = true;
  waitQueue.shift()!(true);
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(resolvers.map((r) => r.text), ["first"]);
  assertEquals(rows()[0].status, "sending");
  assertEquals(rows()[1].status, "queued");

  // Simulate mid-flight socket drop on "first" -> "first" becomes uncertain (no retry), "second" stays queued waiting for reconnect.
  model.connected = false;
  resolvers[0].reject(Object.assign(new Error("offline"), { ambiguous: true }));
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(rows()[0].status, "uncertain");
  assertEquals(rows()[1].status, "queued");
  assertEquals(waitQueue.length, 1);
  assertEquals(waitTimeouts, [0, 0]);

  // Second reconnect delivers "second".
  model.connected = true;
  waitQueue.shift()!(true);
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(resolvers.map((r) => r.text), ["first", "second"]);
  resolvers[1].resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(rows()[1].status, "sent");

  // Reconnect timeout marks queued unsent messages failed and toasts once.
  model.connected = false;
  send.submitText("t1");
  send.submitText("t2");
  assertEquals(waitQueue.length, 1);
  waitQueue.shift()!(false);
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(
    rows().slice(-2).map((m) => m.status),
    ["failed", "failed"],
  );
  assertEquals(toasts, ["offlineAction"]);

  // Queued "sending" message survives loadHistory during reconnect and stays visible until echo.
  const qModel = createModel();
  qModel.account = "u-me";
  qModel.active = "c-q";
  qModel.connected = false;
  const qStore = createDraftStore(qModel, storage);
  let releaseWait!: (ok: boolean) => void;
  let releaseSendCmd!: () => void;
  const qCtx = {
    model: qModel,
    t: (k: string) => k,
    toast: () => {},
    displayError: () => {},
    sendFiles: () => {},
    openFilePicker: () => {},
    writePending: (c: string, rows: object[], a?: string) =>
      qStore.writePending(c, rows, a),
    pendingFor: (c?: string, a?: string) => qStore.pendingFor(c, a),
    forgetPending: (c: string, id: string, a?: string) =>
      qStore.forgetPending(c, id, a),
    reconcilePending: (c: string, r: object[]) => {
      const rem = reconcilePending(qStore.pendingFor(c), r, qModel.account);
      if (rem !== qStore.pendingFor(c)) qStore.writePending(c, rem);
    },
    renderMessages: () => {},
    setMentionOpen: () => {},
    clearComposer: () => {},
    saveComposer: () => {},
    focusComposer: () => {},
    loadCachedHistory: () => Promise.resolve(null),
    saveCachedHistory: () => Promise.resolve(),
    waitConnected: () =>
      new Promise<boolean>((resolve) => releaseWait = resolve),
    command: (cmd: string) => {
      if (cmd === "history") {
        return Promise.resolve([{
          id: "h-1",
          from: "peer",
          time: 1,
          text: "older",
        }]);
      }
      return new Promise<void>((resolve) => releaseSendCmd = resolve);
    },
  };
  const qSend = createSendController(qCtx);
  const qChat = createChatController(qCtx);
  qSend.submitText("queued-during-resync");
  qModel.connected = true;
  releaseWait(true);
  await qChat.loadHistory("c-q", false);
  const qRows = () =>
    qModel.messages as Array<
      { text: string; status?: string; pending?: boolean }
    >;
  assertEquals(
    qRows().some((m) =>
      m.text === "queued-during-resync" && m.status === "sending"
    ),
    true,
  );
  releaseSendCmd();
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(
    qRows().some((m) =>
      m.text === "queued-during-resync" && m.status === "sent"
    ),
    true,
  );

  // Echo arriving before RPC ack holds retirement until the terminal reply so a
  // refusal cannot disappear, and ack then retires queued/sending without
  // leaving a duplicate pending bubble when switching chats.
  const eModel = createModel();
  eModel.account = "u-me";
  eModel.active = "c-e";
  eModel.boot = "b-e";
  eModel.connected = false;
  const eStore = createDraftStore(eModel, storage);
  let releaseEWait!: (ok: boolean) => void;
  let releaseECmd!: () => void;
  const eCtx = {
    ...qCtx,
    model: eModel,
    writePending: (c: string, rows: object[], a?: string) =>
      eStore.writePending(c, rows, a),
    pendingFor: (c?: string, a?: string) => eStore.pendingFor(c, a),
    forgetPending: (c: string, id: string, a?: string) =>
      eStore.forgetPending(c, id, a),
    reconcilePending: (c: string, r: object[]) => eState.reconcilePending(c, r),
    applyEvent: (ev: object, r: boolean) => eState.applyEvent(ev, r),
    cacheHistoryEvent: () => {},
    canAutoRead: () => false,
    autoReadEnabled: () => false,
    messageSound: () => {},
    saveComposer: () => {},
    closeStickerPicker: () => {},
    setMentionOpen: () => {},
    hideChat: () => {},
    showChat: () => {},
    showChatList: () => {},
    reportFocus: () => {},
    restoreComposer: () => {},
    renderActiveHeader: () => {},
    renderChats: () => {},
    updateMentionPicker: () => {},
    waitConnected: () =>
      new Promise<boolean>((resolve) => releaseEWait = resolve),
    command: (cmd: string) => {
      if (cmd === "history") return Promise.resolve([]);
      return new Promise<void>((resolve) => releaseECmd = resolve);
    },
  };
  const eSend = createSendController(eCtx);
  const eState = createStateController(eCtx);
  const eChat = createChatController(eCtx);
  eSend.submitText("echo-before-ack");
  const reqId = (eModel.messages[0] as { requestId: string }).requestId;
  eModel.connected = true;
  releaseEWait(true);
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(eModel.queued.has(reqId), true);
  assertEquals(eModel.sending.has(reqId), true);
  eState.onFrame({
    boot: "b-e",
    event: {
      seq: 1,
      kind: "message",
      chat: "c-e",
      message: {
        id: "srv-1",
        from: "u-me",
        chat: "c-e",
        requestId: reqId,
        time: 9999999999999,
        text: "echo-before-ack",
      },
    },
  });
  assertEquals(eModel.queued.has(reqId), true);
  assertEquals(eModel.sending.has(reqId), true);
  assertEquals(eStore.pendingFor("c-e", "u-me").length, 1);
  assertEquals(eModel.sent.has(reqId), false);
  releaseECmd();
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(eModel.queued.has(reqId), false);
  assertEquals(eModel.sending.has(reqId), false);
  assertEquals(eModel.sent.has(reqId), false);
  assertEquals(eStore.pendingFor("c-e", "u-me"), []);
  eChat.openChat("c-other");
  eChat.openChat("c-e");
  assertEquals(
    (eModel.messages as Array<{ pending?: boolean }>).some((m) => m.pending),
    false,
  );
});

Deno.test("switching away and back while an early-echoed send is still in flight shows a single bubble", async () => {
  const storage = new MemoryStorage();
  const sModel = createModel();
  sModel.account = "u-me";
  sModel.active = "c-s";
  sModel.boot = "b-s";
  sModel.connected = true;
  (sModel as Record<string, unknown>).state = {
    login: { status: "ok" },
    me: { mid: "u-me" },
    chats: [],
  };
  const sStore = createDraftStore(sModel, storage);
  const idb = makeFakeIndexedDb();
  const localCache = createLocalCache("default", idb as never);
  let releaseHistory!: (rows: object[]) => void;
  let releaseCmd!: () => void;
  const sCtx: Record<string, unknown> = {
    model: sModel,
    t: (k: string) => k,
    toast: () => {},
    displayError: () => {},
    sendFiles: () => {},
    openFilePicker: () => {},
    writePending: (c: string, rows: object[], a?: string) =>
      sStore.writePending(c, rows, a),
    pendingFor: (c?: string, a?: string) => sStore.pendingFor(c, a),
    forgetPending: (c: string, id: string, a?: string) =>
      sStore.forgetPending(c, id, a),
    renderMessages: () => {},
    setMentionOpen: () => {},
    clearComposer: () => {},
    saveComposer: () => {},
    focusComposer: () => {},
    closeStickerPicker: () => {},
    hideChat: () => {},
    showChat: () => {},
    showChatList: () => {},
    reportFocus: () => {},
    restoreComposer: () => {},
    renderActiveHeader: () => {},
    renderChats: () => {},
    updateMentionPicker: () => {},
    canAutoRead: () => false,
    autoReadEnabled: () => false,
    messageSound: () => {},
    isTransportReady: () => true,
    loadCachedHistory: (a: string, c: string) =>
      localCache.loadCachedHistory(a, c),
    saveCachedHistory: (a: string, c: string, rows: object[]) =>
      localCache.saveCachedHistory(a, c, rows),
    waitConnected: () => Promise.resolve(true),
    command: (cmd: string, args: { chat?: string } = {}) => {
      if (cmd === "history" && args.chat === "c-s") {
        return new Promise<object[]>((resolve) => releaseHistory = resolve);
      }
      if (cmd === "history" || cmd === "members") return Promise.resolve([]);
      return new Promise<void>((resolve) => releaseCmd = resolve);
    },
  };
  const sChat = createChatController(sCtx as never);
  Object.assign(sCtx, {
    reconcilePending: (c: string, r: object[], replay?: boolean) =>
      sState.reconcilePending(c, r, replay),
    applyEvent: (ev: object, r: boolean) => sState.applyEvent(ev, r),
    cacheHistoryEvent: (c: string, ev: object) =>
      sChat.cacheHistoryEvent(c, ev),
    loadHistory: (c: string, m: boolean, rep: boolean) =>
      sChat.loadHistory(c, m, rep),
    reloadMembers: () => sChat.reloadMembers(),
  });
  const sState = createStateController(sCtx as never);
  const sSend = createSendController(sCtx as never);

  sSend.submitText("hello");
  await Promise.resolve();
  await Promise.resolve();
  const reqId = (sModel.messages[0] as { requestId: string }).requestId;
  assertEquals(sModel.sending.has(reqId), true);

  // Early echo arrives while send RPC is still in flight.
  sState.onFrame({
    boot: "b-s",
    event: {
      seq: 1,
      kind: "message",
      chat: "c-s",
      message: {
        id: "9001",
        from: "u-me",
        chat: "c-s",
        requestId: reqId,
        time: 5000,
        text: "hello",
      },
    },
  });
  assertEquals(
    (sModel.messages as Array<{ id?: string; pending?: boolean }>).map((m) =>
      m.id
    ),
    ["9001"],
  );

  // Switch away (saving M1 in historyStore) and switch back before send or history settles.
  sChat.openChat("c-other");
  await Promise.resolve();
  sChat.openChat("c-s");
  assertEquals(sModel.sending.has(reqId), true);
  assertEquals(
    (sModel.messages as Array<{ id?: string; pending?: boolean }>).map((m) => ({
      id: m.id,
      pending: Boolean(m.pending),
    })),
    [{ id: "9001", pending: false }],
  );

  // Also check syncHydratedMessages when historyStore hydrates M1 from IDB while sending.
  sChat.openChat("c-other");
  releaseHistory([]);
  await new Promise((r) => setTimeout(r, 10));
  sChat.clearHistoryCache();
  await localCache.saveCachedHistory("u-me", "c-s", [{
    id: "9001",
    from: "u-me",
    chat: "c-s",
    requestId: reqId,
    time: 5000,
    text: "hello",
  }]);
  sChat.openChat("c-s");
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(
    (sModel.messages as Array<{ id?: string; pending?: boolean }>).map((m) => ({
      id: m.id,
      pending: Boolean(m.pending),
    })),
    [{ id: "9001", pending: false }],
  );

  releaseHistory([{
    id: "9001",
    from: "u-me",
    chat: "c-s",
    requestId: reqId,
    time: 5000,
    text: "hello",
  }]);
  releaseCmd();
  await new Promise((r) => setTimeout(r, 10));
});

Deno.test("phase 2 starting -> ok hydration transition keeps cached state until login is ready", async () => {
  const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const origLoc = Object.getOwnPropertyDescriptor(globalThis, "location");
  const elements = new Map<string, Record<string, unknown>>();
  const makeNode = (id: string) => {
    const target = new EventTarget() as unknown as Record<string, unknown>;
    target.id = id;
    target.hidden = true;
    target.value = "";
    target.textContent = "";
    target.disabled = false;
    target.classList = { toggle: () => {} };
    target.querySelector = () => ({ disabled: false });
    target.replaceChildren = () => {};
    target.append = () => {};
    target.focus = () => {};
    // renderKeptLine asks whether focus sits inside #logout-kept; a fake
    // node contains only itself.
    target.contains = (node: unknown) => node === target;
    return target;
  };
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: Object.assign(new EventTarget(), {
      visibilityState: "visible",
      activeElement: null,
      getElementById: (id: string) => {
        if (!elements.has(id)) elements.set(id, makeNode(id));
        return elements.get(id)!;
      },
    }),
  });
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { href: "https://box.tail.ts.net/" },
  });
  const flush = async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  };
  try {
    const runScenario = async (openDuringStarting: boolean) => {
      elements.clear();
      const model = createModel();
      const commands: string[] = [];
      const accountUpdates: Array<{ acct: string; name: string }> = [];
      const viewRef: { login?: ReturnType<typeof createLoginView> } = {};
      const ctx = {
        model,
        command: (cmd: string) => {
          commands.push(cmd);
          if (cmd === "history") {
            return Promise.resolve([
              { id: "m-fresh", from: "peer", time: 20, text: "fresh" },
            ]);
          }
          if (cmd === "members") {
            return Promise.resolve([{ mid: "u1", name: "Member" }]);
          }
          return Promise.resolve({});
        },
        loadCachedSnapshot: () =>
          Promise.resolve({
            account: "u-me",
            me: { mid: "u-me", displayName: "Me" },
            chats: [{ mid: "c-group", name: "Group" }],
            chatList: { ok: true, count: 1 },
          }),
        saveCachedSnapshot: () => Promise.resolve(),
        loadCachedHistory: () =>
          Promise.resolve([
            { id: "m-cached", from: "peer", time: 10, text: "cached" },
          ]),
        saveCachedHistory: () => Promise.resolve(),
        clearAllLocalCache: () => Promise.resolve(),
        clearOtherAccountCaches: () => Promise.resolve(false),
        clearAccountCache: () => Promise.resolve(),
        clearMediaCache: () => Promise.resolve(),
        hydrateFromCache: () => state.hydrateFromCache(),
        openChat: (c: string) => chat.openChat(c),
        closeChat: () => chat.closeChat(),
        loadHistory: (c: string, mr: boolean) => chat.loadHistory(c, mr),
        clearHistoryCache: () => chat.clearHistoryCache(),
        cacheHistoryEvent: (c: string, ev: object) =>
          chat.cacheHistoryEvent(c, ev),
        reconcilePending: (c: string, rows: object[]) =>
          state.reconcilePending(c, rows),
        pendingFor: () => [],
        writePending: () => {},
        applyEvent: (ev: object, r: boolean) => state.applyEvent(ev, r),
        canAutoRead: () => true,
        autoReadEnabled: () => true,
        messageSound: () => {},
        saveComposer: () => {},
        closeStickerPicker: () => {},
        setMentionOpen: () => {},
        hideChat: () => {},
        showChat: () => {},
        showChatList: () => {},
        reportFocus: () => {},
        restoreComposer: () => {},
        renderActiveHeader: () => {},
        renderChats: () => {},
        renderMessages: () => {},
        renderLogin: (s: object) => viewRef.login!.renderLogin(s),
        renderAccount: (me: { displayName?: string } | null, acct: string) => {
          accountUpdates.push({
            acct,
            name: String(me?.displayName || acct),
          });
        },
        renderNotices: () => {},
        focusComposer: () => {},
        updateMentionPicker: () => {},
        displayError: (e: Error) => {
          throw e;
        },
        setLastAccount: () => {},
        clearLastAccount: () => {},
        renderTitle: () => {},
        start: () => {},
        stop: () => {},
        flushSendQueue: () => {},
        t: (k: string) => k,
        english: true,
      };
      viewRef.login = createLoginView(ctx);
      const state = createStateController(ctx);
      const chat = createChatController(ctx);

      await state.hydrateFromCache();
      assertEquals(model.hydrated, true);
      assertEquals(model.chats.length, 1);
      assertEquals(elements.get("workspace")!.hidden, false);
      assertEquals(elements.get("line-login")!.hidden, true);
      assertEquals(accountUpdates, [{ acct: "u-me", name: "Me" }]);

      if (!openDuringStarting) {
        chat.openChat("c-group");
        await flush();
        await chat.loadOlder();
        assertEquals(commands, []);
        assertEquals(
          model.messages.map((m: { id?: string }) => m.id),
          ["m-cached"],
        );
      }

      // Transient "starting" frame on live WS keeps #workspace visible and retains cached chats/account.
      model.connected = true;
      state.onFrame({
        web: "state",
        state: {
          bootId: "b-start",
          login: { status: "starting" },
          chats: [],
        },
      });
      await flush();
      assertEquals(model.hydrated, true);
      assertEquals(model.chats.length, 1);
      assertEquals(commands, []);
      assertEquals(elements.get("workspace")!.hidden, false);
      assertEquals(elements.get("line-login")!.hidden, true);
      assertEquals(accountUpdates, [{ acct: "u-me", name: "Me" }]);

      if (openDuringStarting) {
        chat.openChat("c-group");
        await flush();
        state.onFrame({
          web: "events",
          events: { bootId: "b-events", events: [], seq: 1 },
        });
        await flush();
        await chat.loadOlder();
        assertEquals(commands, []);
        assertEquals(
          model.messages.map((m: { id?: string }) => m.id),
          ["m-cached"],
        );
      }

      // Settled "ok" frame on the same bootId clears hydration and syncs history + members.
      state.onFrame({
        web: "state",
        state: {
          bootId: "b-start",
          chatsRevision: 1,
          login: { status: "ok" },
          me: { mid: "u-me", displayName: "Me" },
          chats: [{ mid: "c-group", name: "Group" }],
        },
      });
      await flush();
      assertEquals(model.hydrated, false);
      assertEquals(elements.get("workspace")!.hidden, false);
      assertEquals(commands, ["history", "members"]);
      assertEquals(
        model.messages.map((m: { id?: string }) => m.id),
        ["m-fresh"],
      );

      // Unhydrated "starting" (or "qr" even while hydrated) still shows #line-login and hides #workspace.
      state.onFrame({
        web: "state",
        state: { bootId: "b-start", login: { status: "starting" }, chats: [] },
      });
      assertEquals(elements.get("workspace")!.hidden, true);
      assertEquals(elements.get("line-login")!.hidden, false);

      model.hydrated = true;
      state.onFrame({
        web: "state",
        state: { bootId: "b-start", login: { status: "qr" }, chats: [] },
      });
      assertEquals(elements.get("workspace")!.hidden, true);
      assertEquals(elements.get("line-login")!.hidden, false);
    };

    await runScenario(false);
    await runScenario(true);
  } finally {
    if (origDoc) Object.defineProperty(globalThis, "document", origDoc);
    else delete (globalThis as Record<string, unknown>).document;
    if (origLoc) Object.defineProperty(globalThis, "location", origLoc);
    else delete (globalThis as Record<string, unknown>).location;
  }
});

Deno.test("chat switch during pending IDB hydration or loadHistory persists unsend events", async () => {
  const flush = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  };
  async function runSwitchCase(withLiveLoadInFlight: boolean) {
    const model = createModel();
    model.boot = "b-sw";
    model.account = "u-me";
    model.connected = withLiveLoadInFlight;
    model.hydrated = !withLiveLoadInFlight;
    const saved = new Map<string, Array<Record<string, unknown>>>();
    const idbData = new Map<string, Array<Record<string, unknown>>>([
      ["c-a", [{ id: "m-secret", from: "peer", time: 10, text: "secret" }]],
      ["c-b", [{ id: "m-b", from: "peer", time: 11, text: "hello" }]],
    ]);
    let releaseReadA!: (rows: Array<Record<string, unknown>>) => void;
    let resolveLiveA!: (rows: Array<Record<string, unknown>>) => void;

    const ctx = {
      model,
      command: (cmd: string, args: { chat?: string } = {}) => {
        if (cmd === "history" && args.chat === "c-a") {
          return new Promise<Array<Record<string, unknown>>>((resolve) =>
            resolveLiveA = resolve
          );
        }
        return Promise.resolve([]);
      },
      loadCachedSnapshot: () => Promise.resolve(null),
      saveCachedSnapshot: () => Promise.resolve(),
      loadCachedHistory: (_acct: string, c: string) => {
        if (c === "c-a") {
          return new Promise<Array<Record<string, unknown>>>((resolve) =>
            releaseReadA = resolve
          );
        }
        return Promise.resolve(idbData.get(c) || null);
      },
      saveCachedHistory: (
        _acct: string,
        c: string,
        rows: Array<Record<string, unknown>>,
      ) => {
        saved.set(c, rows);
        idbData.set(c, rows);
        return Promise.resolve();
      },
      clearAllLocalCache: () => Promise.resolve(),
      clearAccountCache: () => Promise.resolve(),
      clearMediaCache: () => Promise.resolve(),
      hydrateFromCache: () => state.hydrateFromCache(),
      openChat: (c: string) => chat.openChat(c),
      closeChat: () => chat.closeChat(),
      loadHistory: (c: string, mr: boolean) => chat.loadHistory(c, mr),
      clearHistoryCache: () => chat.clearHistoryCache(),
      cacheHistoryEvent: (c: string, ev: object) =>
        chat.cacheHistoryEvent(c, ev),
      reconcilePending: (c: string, rows: object[]) =>
        state.reconcilePending(c, rows),
      pendingFor: () => [],
      writePending: () => {},
      applyEvent: (ev: object, r: boolean) => state.applyEvent(ev, r),
      canAutoRead: () => false,
      autoReadEnabled: () => false,
      messageSound: () => {},
      saveComposer: () => {},
      closeStickerPicker: () => {},
      setMentionOpen: () => {},
      hideChat: () => {},
      showChat: () => {},
      showChatList: () => {},
      reportFocus: () => {},
      restoreComposer: () => {},
      renderActiveHeader: () => {},
      renderChats: () => {},
      renderMessages: () => {},
      renderLogin: () => {},
      renderAccount: () => {},
      renderNotices: () => {},
      focusComposer: () => {},
      updateMentionPicker: () => {},
      displayError: (e: Error) => {
        throw e;
      },
      setLastAccount: () => {},
      clearLastAccount: () => {},
      renderTitle: () => {},
      start: () => {},
      flushSendQueue: () => {},
    };
    const state = createStateController(ctx);
    const chat = createChatController(ctx);

    chat.openChat("c-a");
    // Unsend arrives on c-a before c-a's IDB read resolves.
    state.onFrame({
      boot: "b-sw",
      event: { seq: 1, kind: "unsend", chat: "c-a", messageId: "m-secret" },
    });
    // Switch to c-b before IDB read (or live loadHistory) finishes.
    chat.openChat("c-b");
    await flush();

    // Let stale c-a live history (if any) stay ignored, and resolve c-a's pending IDB read.
    if (withLiveLoadInFlight) {
      resolveLiveA([{
        id: "m-secret",
        from: "peer",
        time: 10,
        text: "secret",
      }]);
    }
    releaseReadA(idbData.get("c-a")!);
    await flush();

    const persistedA = saved.get("c-a");
    assert(persistedA && persistedA.length === 1);
    assertEquals(persistedA[0]?.unsent, true);
    assertEquals(persistedA[0]?.text, "");

    // Reopening c-a shows m-secret as unsent rather than stale "secret".
    chat.openChat("c-a");
    await flush();
    const reopened = model.messages as Array<{
      id?: string;
      unsent?: boolean;
      text?: string;
    }>;
    assertEquals(reopened[0]?.unsent, true);
    assertEquals(reopened[0]?.text, "");
  }

  await runSwitchCase(false);
  await runSwitchCase(true);
});

Deno.test("events arriving while hydration saveCachedHistory is in flight are persisted to IDB", async () => {
  const flush = async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  };
  const model = createModel();
  model.boot = "b-save";
  model.account = "u-me";
  model.hydrated = true;
  let releaseRead!: (rows: Array<Record<string, unknown>>) => void;
  let releaseSave!: () => void;
  let saveCalls = 0;
  let lastSaved: Array<Record<string, unknown>> = [];

  const ctx = {
    model,
    command: () => Promise.resolve([]),
    loadCachedSnapshot: () => Promise.resolve(null),
    saveCachedSnapshot: () => Promise.resolve(),
    loadCachedHistory: () =>
      new Promise<Array<Record<string, unknown>>>((resolve) =>
        releaseRead = resolve
      ),
    saveCachedHistory: (
      _acct: string,
      _c: string,
      rows: Array<Record<string, unknown>>,
    ) => {
      saveCalls++;
      lastSaved = rows.map((r) => ({ ...r }));
      if (saveCalls === 1) {
        return new Promise<void>((resolve) => releaseSave = resolve);
      }
      return Promise.resolve();
    },
    clearAllLocalCache: () => Promise.resolve(),
    clearAccountCache: () => Promise.resolve(),
    clearMediaCache: () => Promise.resolve(),
    hydrateFromCache: () => state.hydrateFromCache(),
    openChat: (c: string) => chat.openChat(c),
    closeChat: () => chat.closeChat(),
    loadHistory: (c: string, mr: boolean) => chat.loadHistory(c, mr),
    clearHistoryCache: () => chat.clearHistoryCache(),
    cacheHistoryEvent: (c: string, ev: object) => chat.cacheHistoryEvent(c, ev),
    reconcilePending: (c: string, rows: object[]) =>
      state.reconcilePending(c, rows),
    pendingFor: () => [],
    writePending: () => {},
    applyEvent: (ev: object, r: boolean) => state.applyEvent(ev, r),
    canAutoRead: () => false,
    autoReadEnabled: () => false,
    messageSound: () => {},
    saveComposer: () => {},
    closeStickerPicker: () => {},
    setMentionOpen: () => {},
    hideChat: () => {},
    showChat: () => {},
    showChatList: () => {},
    reportFocus: () => {},
    restoreComposer: () => {},
    renderActiveHeader: () => {},
    renderChats: () => {},
    renderMessages: () => {},
    renderLogin: () => {},
    renderAccount: () => {},
    renderNotices: () => {},
    focusComposer: () => {},
    updateMentionPicker: () => {},
    displayError: (e: Error) => {
      throw e;
    },
    setLastAccount: () => {},
    clearLastAccount: () => {},
    renderTitle: () => {},
    start: () => {},
    flushSendQueue: () => {},
  };
  const state = createStateController(ctx);
  const chat = createChatController(ctx);

  chat.openChat("c1");
  state.onFrame({
    boot: "b-save",
    event: {
      seq: 1,
      kind: "edit",
      chat: "c1",
      message: { id: "m1", from: "peer", time: 1, text: "edited" },
    },
  });
  releaseRead([{ id: "m1", from: "peer", time: 1, text: "secret" }]);
  await flush();
  assertEquals(saveCalls, 1);
  assertEquals(lastSaved[0]?.text, "edited");

  // Unsend arrives while the initial hydration save is still awaiting releaseSave().
  state.onFrame({
    boot: "b-save",
    event: { seq: 2, kind: "unsend", chat: "c1", messageId: "m1" },
  });
  await flush();
  releaseSave();
  await flush();

  assertEquals(saveCalls, 2);
  assertEquals(lastSaved[0]?.unsent, true);
  assertEquals(lastSaved[0]?.text, "");
});

Deno.test("makeHistoryStore serializes cold reads, causal applyEvent ordering, replace supersession, readerCount, and clearMediaPath", async () => {
  const flush = async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  };
  let releaseRead!: (rows: Array<Record<string, unknown>>) => void;
  let releaseFirstSave!: () => void;
  let saveCalls = 0;
  const savedLog: Array<
    { chat: string; rows: Array<Record<string, unknown>> }
  > = [];

  const store = makeHistoryStore({
    loadCachedHistory: (_acct: string, chat: string) => {
      if (chat === "c-cold") {
        return new Promise((resolve) => releaseRead = resolve);
      }
      if (chat === "c-bg") {
        return Promise.resolve([{
          id: "bg1",
          from: "uA",
          time: 1,
          text: "hello",
        }]);
      }
      return Promise.resolve(null);
    },
    saveCachedHistory: (
      _acct: string,
      chat: string,
      rows: Array<Record<string, unknown>>,
    ) => {
      saveCalls++;
      savedLog.push({ chat, rows: rows.map((r) => ({ ...r })) });
      if (saveCalls === 1) {
        return new Promise<void>((resolve) => releaseFirstSave = resolve);
      }
      return Promise.resolve();
    },
  });

  // 1. Unified readerCount applies on background cold read + projection.
  store.setReaderCount("uA", "c-bg", 1);
  const pBg = store.applyEvent("uA", "c-bg", {
    kind: "read",
    chat: "c-bg",
    by: "peer",
    upTo: "bg1",
  });
  await flush();
  assertEquals(
    (store.getSync("uA", "c-bg")?.[0] as {
      readBy?: { count: number; all: boolean };
    })?.readBy,
    { count: 1, all: true },
  );
  // Concurrent warm-cache event arriving while save #1 holds stays ordered in write chain.
  const pBgMsg = store.applyEvent("uA", "c-bg", {
    kind: "message",
    chat: "c-bg",
    message: {
      id: "bg2",
      from: "peer",
      time: 2,
      text: "img",
      mediaPath: "/tmp/old-preview",
    },
  });
  assertEquals(store.getSync("uA", "c-bg")?.length, 2);
  releaseFirstSave();
  await Promise.all([pBg, pBgMsg]);
  assertEquals(savedLog.at(-1)?.rows.length, 2);

  // 2. Synchronous warm fast path on already-loaded chat.
  await store.applyEvent("uA", "c-bg", {
    kind: "edit",
    chat: "c-bg",
    message: {
      id: "bg2",
      from: "peer",
      time: 2,
      text: "img-edited",
      mediaPath: "/tmp/old-preview",
    },
  });
  assertEquals(
    (store.getSync("uA", "c-bg")?.[1] as { text?: string })?.text,
    "img-edited",
  );

  // 3. clearMediaPath clears stale cached mediaPath in memory AND persists to IDB (warm + cold paths).
  await store.clearMediaPath("uA", "c-bg", "bg2", "/tmp/old-preview");
  assertEquals(
    (store.getSync("uA", "c-bg")?.[1] as { mediaPath?: string })?.mediaPath,
    "",
  );
  assertEquals(
    savedLog.at(-1)?.rows[1]?.mediaPath,
    "",
  );
  // Cold IDB-only chat history (not yet in memory cache) also loads, scrubs, and persists.
  let coldSaved: Array<Record<string, unknown>> = [];
  const coldMediaStore = makeHistoryStore({
    loadCachedHistory: () =>
      Promise.resolve([
        {
          id: "m-cold-img",
          from: "peer",
          time: 1,
          mediaPath: "/tmp/swept-preview",
        },
      ]),
    saveCachedHistory: (
      _acct: string,
      _chat: string,
      rows: Array<Record<string, unknown>>,
    ) => {
      coldSaved = rows.map((r) => ({ ...r }));
      return Promise.resolve();
    },
  });
  await coldMediaStore.clearMediaPath(
    "uA",
    "c-cold-media",
    "m-cold-img",
    "/tmp/swept-preview",
  );
  assertEquals(coldSaved[0]?.mediaPath, "");
  assertEquals(
    (coldMediaStore.getSync("uA", "c-cold-media")?.[0] as {
      mediaPath?: string;
    })?.mediaPath,
    "",
  );

  // 4. Cold read + multiple queued events keep strict causal order (hydrate -> edit -> unsend).
  let hydratedRows: Array<Record<string, unknown>> = [];
  const hydP = store.hydrate(
    "uA",
    "c-cold",
    (rows: Array<Record<string, unknown>>) => {
      hydratedRows = rows;
    },
  );
  assertEquals(store.isHydrating("uA", "c-cold"), true);
  const evUpdates: string[] = [];
  const pEdit = store.applyEvent(
    "uA",
    "c-cold",
    {
      kind: "edit",
      chat: "c-cold",
      message: { id: "c1", from: "peer", time: 1, text: "edited" },
    },
    (rows: Array<Record<string, unknown>>) =>
      evUpdates.push(String(rows[0]?.text)),
  );
  const pUnsend = store.applyEvent(
    "uA",
    "c-cold",
    { kind: "unsend", chat: "c-cold", messageId: "c1" },
    (rows: Array<Record<string, unknown>>) =>
      evUpdates.push(rows[0]?.unsent ? "unsent" : String(rows[0]?.text)),
  );
  releaseRead([{ id: "c1", from: "peer", time: 1, text: "secret" }]);
  await Promise.all([hydP, pEdit, pUnsend]);
  assertEquals(hydratedRows[0]?.text, "secret");
  assertEquals(evUpdates, ["edited", "unsent"]);
  assertEquals(
    (store.getSync("uA", "c-cold")?.[0] as { unsent?: boolean })?.unsent,
    true,
  );
  assertEquals(savedLog.at(-1)?.rows[0]?.unsent, true);

  // 5. replace() supersedes pending hydrate() so stale IDB rows are ignored cleanly.
  let releaseStale!: (rows: Array<Record<string, unknown>>) => void;
  const store2 = makeHistoryStore({
    loadCachedHistory: () => new Promise((resolve) => releaseStale = resolve),
    saveCachedHistory: () => Promise.resolve(),
  });
  const pendingH = store2.hydrate("uA", "c-race", () => {
    throw new Error("must not overwrite replace()");
  });
  store2.replace("uA", "c-race", [{
    id: "fresh-1",
    from: "peer",
    time: 9,
    text: "fresh",
  }]);
  releaseStale([{ id: "stale-1", from: "peer", time: 1, text: "stale" }]);
  await pendingH;
  assertEquals(
    (store2.getSync("uA", "c-race")?.[0] as { id?: string })?.id,
    "fresh-1",
  );
});

Deno.test("applyState clears A hydrated cache when B starting frame arrives and gates submitText during hydration", async () => {
  const flush = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  };
  const model = createModel();
  const logins: Array<{ status?: string }> = [];
  const accounts: string[] = [];
  const clearedAccounts: string[] = [];
  let clearedMedia = 0;
  let flushedQueue = 0;
  let closedChat = 0;

  const state = createStateController({
    model,
    loadCachedSnapshot: () =>
      Promise.resolve({
        account: "u-A",
        me: { mid: "u-A", displayName: "Account A" },
        chats: [{ mid: "c-A", name: "Secret Chat A" }],
        chatList: null,
      }),
    saveCachedSnapshot: () => Promise.resolve(),
    clearOtherAccountCaches: () => Promise.resolve(false),
    clearAccountCache: (acct: string) => {
      clearedAccounts.push(acct);
      return Promise.resolve();
    },
    clearAllLocalCache: () => Promise.resolve(),
    clearMediaCache: () => {
      clearedMedia++;
      return Promise.resolve();
    },
    renderLogin: (s: { login?: { status?: string } }) =>
      logins.push({ status: s.login?.status }),
    renderAccount: (_me: unknown, acct: string) => accounts.push(acct),
    renderNotices: () => {},
    renderChats: () => {},
    renderActiveHeader: () => {},
    setLastAccount: () => {},
    clearLastAccount: () => {},
    saveComposer: () => {},
    closeChat: () => {
      closedChat++;
    },
    clearHistoryCache: () => {},
    loadHistory: () => {},
    canAutoRead: () => false,
    flushSendQueue: () => {
      flushedQueue++;
    },
  });

  await state.hydrateFromCache();
  assertEquals(model.hydrated, true);
  assertEquals(model.chats.length, 1);

  model.connected = true;
  model.queued.set("q-A", { requestId: "q-A", from: "u-A", chat: "c-A" });
  state.onFrame({
    web: "state",
    state: {
      bootId: "b-B",
      login: { status: "starting" },
      me: { mid: "u-B", displayName: "Account B" },
      chats: [],
    },
  });
  assertEquals(model.hydrated, false);
  assertEquals(model.account, "u-B");
  assertEquals(model.chats, []);
  assertEquals(model.queued.has("q-A"), false);
  assertEquals(closedChat, 1);
  assertEquals(clearedAccounts, ["u-A"]);
  assertEquals(clearedMedia, 1);
  assertEquals(flushedQueue, 1);
  assertEquals(logins.at(-1)?.status, "starting");
  assertEquals(accounts.at(-1), "u-B");

  // Hydrated send gating: connected + hydrated queues text instead of premature RPC, then dispatches on flushSendQueue().
  const storage = new MemoryStorage();
  const hModel = createModel();
  hModel.account = "u-A";
  hModel.active = "c-A";
  hModel.connected = true;
  hModel.hydrated = true;
  const hStore = createDraftStore(hModel, storage);
  const rpcCalls: string[] = [];
  const hSend = createSendController({
    model: hModel,
    t: (k: string) => k,
    toast: () => {},
    displayError: () => {},
    sendFiles: () => {},
    openFilePicker: () => {},
    writePending: (c: string, rows: object[], a?: string) =>
      hStore.writePending(c, rows, a),
    pendingFor: (c?: string, a?: string) => hStore.pendingFor(c, a),
    forgetPending: (c: string, id: string, a?: string) =>
      hStore.forgetPending(c, id, a),
    renderMessages: () => {},
    setMentionOpen: () => {},
    clearComposer: () => {},
    saveComposer: () => {},
    focusComposer: () => {},
    waitConnected: () => Promise.resolve(true),
    command: (_cmd: string, args: { text?: string }) => {
      rpcCalls.push(String(args.text || ""));
      return Promise.resolve();
    },
  });
  hSend.submitText("during-starting");
  await flush();
  assertEquals(rpcCalls, []);
  assertEquals(
    (hModel.messages as Array<{ status?: string }>)[0]?.status,
    "queued",
  );
  hModel.hydrated = false;
  hSend.flushSendQueue();
  await flush();
  assertEquals(rpcCalls, ["during-starting"]);
  assertEquals(
    (hModel.messages as Array<{ status?: string }>)[0]?.status,
    "sent",
  );

  // Daemon restart without cache hydration (hydrated === false, state.login.status === "starting") also queues until "ok".
  rpcCalls.length = 0;
  (hModel as Record<string, unknown>).state = {
    login: { status: "starting" },
    me: { mid: "u-A" },
  };
  hSend.submitText("during-daemon-restart");
  await flush();
  assertEquals(rpcCalls, []);
  const queuedMsg = (hModel.messages as Array<{
    text?: string;
    status?: string;
  }>).find((m) => m.text === "during-daemon-restart");
  assertEquals(queuedMsg?.status, "queued");
  (hModel as Record<string, unknown>).state = {
    login: { status: "ok" },
    me: { mid: "u-A" },
  };
  hSend.flushSendQueue();
  await flush();
  assertEquals(rpcCalls, ["during-daemon-restart"]);

  // retrySend resets failed message status to "sending" immediately (prevents double-click duplicate requests).
  const failedDraft = {
    id: "pending-old",
    chat: "c-A",
    from: "u-A",
    text: "retry-me",
    time: 100,
    contentType: "NONE",
    pending: true,
    status: "failed",
    requestId: "old-req",
    cmd: "send",
    payload: { text: "retry-me" },
  };
  let releaseRetry!: () => void;
  const retryCmds: string[] = [];
  const rModel = createModel();
  rModel.account = "u-A";
  rModel.active = "c-A";
  rModel.connected = true;
  (rModel as Record<string, unknown>).state = {
    login: { status: "ok" },
    me: { mid: "u-A" },
  };
  const rStore = createDraftStore(rModel, storage);
  rStore.writePending("c-A", [failedDraft], "u-A");
  (rModel as Record<string, unknown>).messages = [failedDraft];
  const rSend = createSendController({
    model: rModel,
    t: (k: string) => k,
    toast: () => {},
    displayError: () => {},
    sendFiles: () => {},
    openFilePicker: () => {},
    writePending: (c: string, rows: object[], a?: string) =>
      rStore.writePending(c, rows, a),
    pendingFor: (c?: string, a?: string) => rStore.pendingFor(c, a),
    forgetPending: (c: string, id: string, a?: string) =>
      rStore.forgetPending(c, id, a),
    renderMessages: () => {},
    setMentionOpen: () => {},
    clearComposer: () => {},
    saveComposer: () => {},
    focusComposer: () => {},
    waitConnected: () => Promise.resolve(true),
    command: (_cmd: string, args: { requestId?: string }) => {
      retryCmds.push(String(args.requestId || ""));
      return new Promise<void>((resolve) => releaseRetry = resolve);
    },
  });
  rSend.retrySend("c-A", failedDraft);
  assertEquals(retryCmds.length, 1);
  assertEquals(retryCmds[0] !== "old-req", true);
  assertEquals(
    (rModel.messages as Array<{ status?: string }>)[0]?.status,
    "sending",
  );
  assertEquals(
    rStore.pendingFor("c-A", "u-A")[0]?.status,
    "sending",
  );
  releaseRetry();
  await flush();

  // Boot change / event gap while hydrated defers clearHistoryCache() until settled "ok" arrives.
  const bModel = createModel();
  let clearHistoryCalls = 0;
  let releaseBgLive!: (rows: Array<Record<string, unknown>>) => void;
  const bCtx = {
    model: bModel,
    command: (cmd: string) => {
      if (cmd === "history") {
        return new Promise((resolve) => releaseBgLive = resolve);
      }
      return Promise.resolve([]);
    },
    loadCachedSnapshot: () =>
      Promise.resolve({
        account: "u-A",
        me: { mid: "u-A", displayName: "A" },
        chats: [
          { mid: "c-bg", name: "BG" },
          { mid: "c-other", name: "Other" },
        ],
        chatList: null,
      }),
    saveCachedSnapshot: () => Promise.resolve(),
    loadCachedHistory: (_acct: string, c: string) =>
      Promise.resolve(
        c === "c-bg"
          ? [{ id: "m-bg-old", from: "peer", time: 1, text: "old-bg" }]
          : c === "c-other"
          ? [{ id: "m-other", from: "peer", time: 2, text: "other" }]
          : null,
      ),
    saveCachedHistory: () => Promise.resolve(),
    clearOtherAccountCaches: () => Promise.resolve(false),
    clearAccountCache: () => Promise.resolve(),
    clearAllLocalCache: () => Promise.resolve(),
    clearMediaCache: () => Promise.resolve(),
    hydrateFromCache: () => bState.hydrateFromCache(),
    openChat: (c: string) => bChat.openChat(c),
    closeChat: () => bChat.closeChat(),
    loadHistory: (c: string, mr: boolean) => bChat.loadHistory(c, mr),
    clearHistoryCache: () => {
      clearHistoryCalls++;
      bChat.clearHistoryCache();
    },
    cacheHistoryEvent: (c: string, ev: object) =>
      bChat.cacheHistoryEvent(c, ev),
    reconcilePending: (c: string, r: object[]) => bState.reconcilePending(c, r),
    pendingFor: () => [],
    writePending: () => {},
    applyEvent: (ev: object, r: boolean) => bState.applyEvent(ev, r),
    canAutoRead: () => false,
    autoReadEnabled: () => false,
    messageSound: () => {},
    saveComposer: () => {},
    closeStickerPicker: () => {},
    setMentionOpen: () => {},
    hideChat: () => {},
    showChat: () => {},
    showChatList: () => {},
    reportFocus: () => {},
    restoreComposer: () => {},
    renderActiveHeader: () => {},
    renderChats: () => {},
    renderMessages: () => {},
    renderLogin: () => {},
    renderAccount: () => {},
    renderNotices: () => {},
    focusComposer: () => {},
    updateMentionPicker: () => {},
    displayError: (e: Error) => {
      throw e;
    },
    setLastAccount: () => {},
    clearLastAccount: () => {},
    renderTitle: () => {},
    start: () => {},
    flushSendQueue: () => {},
  };
  const bState = createStateController(bCtx);
  const bChat = createChatController(bCtx);
  await bState.hydrateFromCache();
  bChat.openChat("c-bg");
  await flush();
  assertEquals(
    (bModel.messages as Array<{ id?: string }>)[0]?.id,
    "m-bg-old",
  );
  bChat.openChat("c-other");
  await flush();

  // Establish initial boot "b-old" during hydration, then restart into "b-new" while still "starting".
  bModel.connected = true;
  bState.onFrame({
    web: "state",
    state: { bootId: "b-old", login: { status: "starting" }, chats: [] },
  });
  bState.onFrame({
    web: "state",
    state: { bootId: "b-new", login: { status: "starting" }, chats: [] },
  });
  bState.onFrame({
    web: "events",
    events: { bootId: "b-new", events: [], seq: 5 },
  });
  assertEquals(clearHistoryCalls, 0);

  // Settled "ok" on the same "b-new" boot clears background chat memory cache before opening c-bg.
  bState.onFrame({
    web: "state",
    state: {
      bootId: "b-new",
      login: { status: "ok" },
      me: { mid: "u-A", displayName: "A" },
      chats: [
        { mid: "c-bg", name: "BG" },
        { mid: "c-other", name: "Other" },
      ],
    },
  });
  assertEquals(clearHistoryCalls, 1);
  // Prevent loadCachedHistory from seeding IDB asynchronously before verifying synchronous memory cache is empty.
  bCtx.loadCachedHistory = () => Promise.resolve(null);
  bChat.openChat("c-bg");
  assertEquals(bModel.messages, []);
  releaseBgLive([{ id: "m-bg-fresh", from: "peer", time: 9, text: "fresh" }]);
  await flush();
  assertEquals(
    (bModel.messages as Array<{ id?: string }>)[0]?.id,
    "m-bg-fresh",
  );

  // Also test event gap (same bootId, jumped seq) during hydration triggers clearHistoryCache on "ok".
  bCtx.loadCachedHistory = (_acct: string, c: string) =>
    Promise.resolve(
      c === "c-bg"
        ? [{ id: "m-bg-old2", from: "peer", time: 1, text: "old2" }]
        : null,
    );
  const gapModel = createModel();
  let gapClears = 0;
  gapModel.boot = "b-gap";
  gapModel.seq = 1;
  gapModel.eventsSeen = true;
  const gapCtx = {
    ...bCtx,
    model: gapModel,
    clearHistoryCache: () => {
      gapClears++;
      gapChat.clearHistoryCache();
    },
    hydrateFromCache: () => gapState.hydrateFromCache(),
    openChat: (c: string) => gapChat.openChat(c),
    closeChat: () => gapChat.closeChat(),
    loadHistory: (c: string, mr: boolean) => gapChat.loadHistory(c, mr),
    cacheHistoryEvent: (c: string, ev: object) =>
      gapChat.cacheHistoryEvent(c, ev),
    reconcilePending: (c: string, r: object[]) =>
      gapState.reconcilePending(c, r),
    applyEvent: (ev: object, r: boolean) => gapState.applyEvent(ev, r),
  };
  const gapState = createStateController(gapCtx);
  const gapChat = createChatController(gapCtx);
  await gapState.hydrateFromCache();
  gapModel.connected = true;
  gapState.onFrame({
    web: "events",
    events: {
      bootId: "b-gap",
      events: [{ seq: 10, kind: "read", chat: "c-other" }],
      seq: 10,
    },
  });
  assertEquals(gapClears, 0);
  gapState.onFrame({
    web: "state",
    state: {
      bootId: "b-gap",
      login: { status: "ok" },
      me: { mid: "u-A", displayName: "A" },
      chats: [{ mid: "c-bg", name: "BG" }],
    },
  });
  assertEquals(gapClears, 1);
});

Deno.test("connection waitConnected(0) waits beyond 10s until reconnect or stop", async () => {
  const sockets: FakeConnectionSocket[] = [];
  class TrackedSocket extends FakeConnectionSocket {
    constructor(_url: string) {
      super();
      sockets.push(this);
    }
  }
  const scheduled = new Map<number, { fn: () => void; delay: number }>();
  let nextId = 1;
  const model = createModel();
  const conn = createConnection({
    model,
    url: "wss://box.tail.ts.net:3441/api/ws",
    WebSocketClass: TrackedSocket as unknown as typeof WebSocket,
    schedule: (fn: () => void, delay: number) => {
      const id = nextId++;
      scheduled.set(id, { fn, delay });
      return id;
    },
    cancel: (id: number) => {
      scheduled.delete(id);
    },
    setTimer: () => nextId++,
    clearTimer: () => {},
    network: new EventTarget(),
    visibility: Object.assign(new EventTarget(), {
      visibilityState: "visible",
    }),
    connectTimeoutMs: 0,
    probeTimeoutMs: 0,
  });

  conn.start();
  let settled: boolean | null = null;
  const p = conn.waitConnected(0).then((ok: boolean) => {
    settled = ok;
    return ok;
  });
  // No timeout timer was scheduled for waitConnected(0).
  assertEquals(scheduled.size, 0);
  await Promise.resolve();
  assertEquals(settled, null);

  sockets[0].readyState = 1;
  sockets[0].dispatchEvent(new Event("open"));
  sockets[0].dispatchEvent(
    Object.assign(
      new MessageEvent("message", {
        data: JSON.stringify({ web: "state", state: {} }),
      }),
    ),
  );
  assertEquals(await p, true);

  // Disconnected -> waitConnected(0) resolves false on stop().
  sockets[0].close();
  assertEquals(model.connected, false);
  const pStop = conn.waitConnected(0);
  conn.stop();
  assertEquals(await pStop, false);
});

Deno.test("requestPreview stalePath persists cleared mediaPath to IndexedDB even when store shares message objects", async () => {
  const model = createModel();
  model.account = "u-A";
  model.active = "c1";
  let persisted: Array<Record<string, unknown>> = [];
  let saveCount = 0;
  const noop = () => {};
  const chat = createChatController({
    model,
    t: (k: string) => k,
    command: (name: string) => {
      if (name === "history") {
        return Promise.resolve([{
          id: "m1",
          type: "image",
          mediaPath: "/stale/path.jpg",
          time: 1,
        }]);
      }
      if (name === "preview") {
        return Promise.resolve({ path: "" });
      }
      return Promise.resolve([]);
    },
    renderMessages: noop,
    renderActiveHeader: noop,
    renderChats: noop,
    showChat: noop,
    hideChat: noop,
    resetComposerUi: noop,
    closeStickerPicker: noop,
    setMentionOpen: noop,
    updateMentionPicker: noop,
    reportFocus: noop,
    displayError: noop,
    updatePreviewRow: noop,
    visiblePreviewIds: () => new Set(),
    deferPreview: noop,
    canAutoRead: () => false,
    reconcilePending: () => [],
    applyEvent: noop,
    loadCachedHistory: () => Promise.resolve(persisted),
    saveCachedHistory: (
      _account: string,
      _chat: string,
      rows: Array<Record<string, unknown>>,
    ) => {
      saveCount++;
      persisted = structuredClone(rows);
      return Promise.resolve();
    },
  });

  await chat.loadHistory("c1", false);
  assertEquals(saveCount, 1);
  assertEquals(persisted[0]?.mediaPath, "/stale/path.jpg");

  chat.requestPreview("m1", "c1", "/stale/path.jpg");
  for (let i = 0; i < 8; i++) await Promise.resolve();

  assertEquals(
    (model.messages as Array<Record<string, unknown>>)[0]?.mediaPath,
    "",
  );
  assertEquals(saveCount, 2);
  assertEquals(persisted[0]?.mediaPath, "");
});

Deno.test("hydrateFromCache consumes linkChat on same account and replays across u-old -> starting -> u-new switch", async () => {
  const makeLinkTest = (cachedAccount: string) => {
    const model = createModel();
    model.linkChat = "c-link";
    const opened: string[] = [];
    const noop = () => {};
    const state = createStateController({
      model,
      t: (k: string) => k,
      loadCachedSnapshot: () =>
        Promise.resolve({
          account: cachedAccount,
          chats: [{ mid: "c-link", name: "L" }],
        }),
      loadCachedHistory: () => Promise.resolve(null),
      saveCachedSnapshot: noop,
      openChat: (c: string) => {
        opened.push(`${model.account}:${c}`);
        model.active = c;
      },
      closeChat: () => {
        model.active = "";
      },
      saveComposer: noop,
      setLastAccount: noop,
      clearLastAccount: noop,
      renderLogin: noop,
      renderAccount: noop,
      renderNotices: noop,
      renderChats: noop,
      renderActiveHeader: noop,
      renderMessages: noop,
      loadHistory: noop,
      cacheHistoryEvent: noop,
      clearHistoryCache: noop,
      clearOtherAccountCaches: () => Promise.resolve(false),
      clearAccountCache: noop,
      clearAllLocalCache: noop,
      clearMediaCache: noop,
      flushSendQueue: noop,
      syncPending: noop,
      reconcilePending: () => [],
      updateAppBadge: noop,
      onBoot: noop,
      onReady: noop,
    });
    return { model, opened, state };
  };

  // Same-account navigation during starting must not be overridden when ok arrives.
  const same = makeLinkTest("u-A");
  await same.state.hydrateFromCache();
  assertEquals(same.opened, ["u-A:c-link"]);
  assertEquals(same.model.linkChat, "");
  same.model.active = "c-user-choice";
  same.state.onFrame({
    web: "state",
    state: {
      bootId: "b-1",
      login: { status: "ok" },
      me: { mid: "u-A", displayName: "A" },
      chats: [
        { mid: "c-link", name: "L" },
        { mid: "c-user-choice", name: "U" },
      ],
    },
  });
  assertEquals(same.opened, ["u-A:c-link"]);
  assertEquals(same.model.active, "c-user-choice");

  // Account switch via transient starting(me: null) -> ok still replays linkChat on u-new.
  const switched = makeLinkTest("u-old");
  await switched.state.hydrateFromCache();
  assertEquals(switched.opened, ["u-old:c-link"]);
  assertEquals(switched.model.linkChat, "");
  switched.state.onFrame({
    web: "state",
    state: { bootId: "b-1", login: { status: "starting" }, chats: [] },
  });
  switched.state.onFrame({
    web: "state",
    state: {
      bootId: "b-2",
      login: { status: "ok" },
      me: { mid: "u-new", displayName: "New" },
      chats: [{ mid: "c-link", name: "L" }],
    },
  });
  assertEquals(switched.opened, ["u-old:c-link", "u-new:c-link"]);
  assertEquals(switched.model.active, "c-link");
  assertEquals(switched.model.linkChat, "");

  // Initial loggedOut after hydration restores linkChat for re-login; post-live logout does not resurrect it.
  const loggedOutCase = makeLinkTest("u-old");
  await loggedOutCase.state.hydrateFromCache();
  assertEquals(loggedOutCase.opened, ["u-old:c-link"]);
  assertEquals(loggedOutCase.model.linkChat, "");
  loggedOutCase.state.onFrame({
    web: "state",
    state: { bootId: "b-1", login: { status: "idle" }, chats: [] },
  });
  assertEquals(loggedOutCase.model.active, "");
  assertEquals(loggedOutCase.model.linkChat, "c-link");
  loggedOutCase.state.onFrame({
    web: "state",
    state: {
      bootId: "b-2",
      login: { status: "ok" },
      me: { mid: "u-old", displayName: "Old" },
      chats: [{ mid: "c-link", name: "L" }],
    },
  });
  assertEquals(loggedOutCase.opened, ["u-old:c-link", "u-old:c-link"]);
  assertEquals(loggedOutCase.model.active, "c-link");
  assertEquals(loggedOutCase.model.linkChat, "");
  loggedOutCase.state.onFrame({
    web: "state",
    state: { bootId: "b-2", login: { status: "idle" }, chats: [] },
  });
  assertEquals(loggedOutCase.model.linkChat, "");
});

Deno.test("foreground retry backoff caps at 4s while hidden backoff caps at 15s", () => {
  for (
    const [visibilityState, expected] of [
      ["visible", [1000, 2000, 4000, 4000]],
      ["hidden", [1000, 2000, 4000, 8000, 15000, 15000]],
    ] as const
  ) {
    const sockets: FakeConnectionSocket[] = [];
    class TrackedSocket extends FakeConnectionSocket {
      constructor() {
        super();
        sockets.push(this);
      }
    }
    const delays: number[] = [];
    const callbacks: Array<() => void> = [];
    const model = createModel();
    const conn = createConnection({
      model,
      url: "wss://box.tail.ts.net:3441/api/ws",
      WebSocketClass: TrackedSocket as unknown as typeof WebSocket,
      schedule: (fn: () => void, delay: number) => {
        callbacks.push(fn);
        delays.push(delay);
        return delays.length;
      },
      cancel: () => {},
      network: new EventTarget(),
      visibility: Object.assign(new EventTarget(), { visibilityState }),
      connectTimeoutMs: 0,
      probeTimeoutMs: 0,
    });
    conn.start();
    for (let i = 0; i < expected.length; i++) {
      sockets[i].close();
      callbacks.shift()?.();
    }
    assertEquals(delays, [...expected]);
    conn.stop();
  }
});

Deno.test("hidden -> visible and resume reset backoff, abort hidden CONNECTING immediately, and emit connecting", () => {
  const sockets: FakeConnectionSocket[] = [];
  class TrackedSocket extends FakeConnectionSocket {
    constructor() {
      super();
      sockets.push(this);
    }
  }
  let clock = 500_000;
  let nextTimer = 1;
  const cancelled: number[] = [];
  const statuses: string[] = [];
  const callbacks: Array<() => void> = [];
  const visibility = Object.assign(new EventTarget(), {
    visibilityState: "hidden",
  });
  const model = createModel();
  const conn = createConnection({
    model,
    url: "wss://box.tail.ts.net:3441/api/ws",
    WebSocketClass: TrackedSocket as unknown as typeof WebSocket,
    schedule: (fn: () => void) => {
      callbacks.push(fn);
      return nextTimer++;
    },
    cancel: (id: number | null) => {
      if (id != null) cancelled.push(id);
    },
    setTimer: () => nextTimer++,
    clearTimer: () => {},
    now: () => clock,
    network: new EventTarget(),
    visibility,
    onStatus: (s: string) => statuses.push(s),
    connectTimeoutMs: 0,
    probeTimeoutMs: 0,
  });

  // 1. Background drops push backoff to 8s, then hidden -> visible resets to 1s and connects as "connecting".
  conn.start();
  sockets[0].emit(
    "message",
    JSON.stringify({ web: "state", state: { updatedAt: clock } }),
  );
  assertEquals(model.everConnected, true);
  sockets[0].close();
  callbacks.shift()?.();
  sockets[1].close();
  callbacks.shift()?.();
  sockets[2].close();
  assertEquals(model.retryDelay, 8000);
  visibility.visibilityState = "visible";
  visibility.dispatchEvent(new Event("visibilitychange"));
  assertEquals(model.retryDelay, 1000);
  assertEquals(sockets.length, 4);
  assert(cancelled.length >= 1);
  assertEquals(statuses.at(-1), "connecting");

  // 2. Socket CONNECTING while hidden is aborted at 0ms on resume without waiting for cooldown.
  visibility.visibilityState = "hidden";
  visibility.dispatchEvent(new Event("visibilitychange"));
  sockets[3].close();
  callbacks.pop()?.();
  assertEquals(sockets.length, 5);
  assertEquals(sockets[4].readyState, 0);
  visibility.visibilityState = "visible";
  visibility.dispatchEvent(new Event("resume"));
  assertEquals(sockets.length, 6);
  assertEquals(sockets[4].readyState, 3);
  assertEquals(statuses.at(-1), "connecting");

  // 3. Stale connected socket (>105s silent) replaced on hidden -> visible also emits "connecting".
  sockets[5].emit(
    "message",
    JSON.stringify({ web: "state", state: { updatedAt: clock } }),
  );
  assertEquals(model.connected, true);
  visibility.visibilityState = "hidden";
  visibility.dispatchEvent(new Event("visibilitychange"));
  clock += 110_000;
  visibility.visibilityState = "visible";
  visibility.dispatchEvent(new Event("visibilitychange"));
  assertEquals(sockets.length, 7);
  assertEquals(sockets[5].readyState, 3);
  assertEquals(statuses.at(-1), "connecting");
  conn.stop();
});

Deno.test("network change suppresses 0ms bursts but wakes backoff and hung CONNECTING after 1s", () => {
  const sockets: FakeConnectionSocket[] = [];
  class TrackedSocket extends FakeConnectionSocket {
    constructor() {
      super();
      sockets.push(this);
    }
  }
  let clock = 10_000;
  let nextTimer = 1;
  const network = new EventTarget();
  const netInfo = Object.assign(new EventTarget(), {
    type: "wifi",
    effectiveType: "4g",
  });
  const visibility = Object.assign(new EventTarget(), {
    visibilityState: "visible",
  });
  const model = createModel();
  const conn = createConnection({
    model,
    url: "wss://box.tail.ts.net:3441/api/ws",
    WebSocketClass: TrackedSocket as unknown as typeof WebSocket,
    schedule: () => nextTimer++,
    cancel: () => {},
    now: () => clock,
    network,
    visibility,
    netInfo,
    connectTimeoutMs: 0,
    probeTimeoutMs: 0,
  });

  // Burst online at 0ms keeps fresh CONNECTING; after >= 1s replaces it.
  conn.start();
  assertEquals(sockets.length, 1);
  network.dispatchEvent(new Event("online"));
  assertEquals(sockets.length, 1);
  clock += 1_000;
  network.dispatchEvent(new Event("online"));
  assertEquals(sockets.length, 2);
  assertEquals(sockets[0].readyState, 3);

  // Backed-off retry timer also wakes after 1s network change instead of waiting 3s.
  sockets[1].close();
  assertEquals(model.connected, false);
  netInfo.type = "cellular";
  clock += 1_000;
  netInfo.dispatchEvent(new Event("change"));
  assertEquals(sockets.length, 3);
  conn.stop();
});

Deno.test("login view stages floating connection pill with grace period, escalation, offline detection, deduplication, and recovery", () => {
  const globals = globalThis as Record<string, unknown>;
  const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const origLoc = Object.getOwnPropertyDescriptor(globalThis, "location");

  const elements = new Map<string, Record<string, unknown>>();
  const makeNode = (tag: string, id = "") => {
    const target = new EventTarget() as unknown as Record<string, unknown>;
    const classes = new Set<string>();
    target.tagName = tag.toUpperCase();
    target.id = id;
    target.hidden = true;
    target.disabled = false;
    target.className = "";
    target.value = "";
    target.textContent = "";
    target.children = [] as unknown[];
    target.classes = classes;
    target.classList = {
      toggle: (name: string, force?: boolean) => {
        if (force === undefined) {
          if (classes.has(name)) classes.delete(name);
          else classes.add(name);
        } else if (force) classes.add(name);
        else classes.delete(name);
      },
      contains: (name: string) => classes.has(name),
    };
    target.setAttribute = () => {};
    target.querySelector = () => ({ disabled: false });
    target.replaceChildren = (...nodes: unknown[]) => {
      target.children = nodes;
    };
    target.append = (...nodes: unknown[]) => {
      (target.children as unknown[]).push(...nodes);
    };
    return target;
  };
  for (
    const id of [
      "signin-form",
      "web-signout",
      "line-login-button",
      "line-logout",
      "sync",
      "notices",
      "connection-pill",
      "connection-pill-text",
      "connection-pill-action",
      "connection",
      "connection-text",
      "corner-connection",
      "corner-connection-text",
    ]
  ) elements.set(id, makeNode("div", id));

  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: Object.assign(new EventTarget(), {
      visibilityState: "visible",
      activeElement: null,
      createElement: (tag: string) => makeNode(tag),
      getElementById: (id: string) => {
        if (!elements.has(id)) elements.set(id, makeNode("div", id));
        return elements.get(id)!;
      },
    }),
  });
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { href: "https://box.tail.ts.net/" },
  });

  try {
    const timers = fakeTimers();
    let onlineNow = true;
    let reconnectCalls = 0;
    const model: Omit<ReturnType<typeof createModel>, "state"> & {
      state: Record<string, unknown> | null;
    } = createModel();
    model.state = { updatedAt: Date.now() };
    model.stateAt = Date.now() - 300_000;
    const view = createLoginView({
      model,
      t: (k: string) => k,
      english: true,
      renderTitle: () => {},
      hydrateFromCache: () => {},
      clearAllLocalCache: () => Promise.resolve(),
      clearAllProfilesLocalCache: () => Promise.resolve(),
      clearMediaCache: () => Promise.resolve(),
      start: () => {},
      stop: () => {},
      reconnectNow: () => {
        reconnectCalls++;
      },
      displayError: () => {},
    }, {
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
      isOnline: () => onlineNow,
    });

    const pill = elements.get("connection-pill")!;
    const pillClasses = pill.classes as Set<string>;
    const pillText = elements.get("connection-pill-text")!;
    const pillBtn = elements.get("connection-pill-action")!;
    const notices = elements.get("notices")!;

    // 1. Connecting suppresses pill even with a stale state.
    view.connectionStatus("connecting");
    assertEquals(notices.hidden, true);
    assertEquals(pill.hidden, true);

    // Once connected, the state's age decides, not the daemon's clock.
    model.connected = true;
    view.connectionStatus("connected");
    assertEquals(pill.hidden, false);
    assertEquals(pillText.textContent, "daemonOffline");
    model.state = { updatedAt: Date.now() - 300_000 };
    model.stateAt = Date.now();
    view.connectionStatus("connected");
    assertEquals(pill.hidden, true);
    model.connected = false;

    // 2. Transient disconnect (< 2.5s) keeps pill hidden and cancels timers on recovery.
    view.connectionStatus("reconnecting");
    assertEquals(pill.hidden, true);
    assertEquals(timers.hasDelay(2500), true);
    assertEquals(timers.hasDelay(8000), true);
    model.connected = true;
    view.connectionStatus("connected");
    assertEquals(pill.hidden, true);
    assertEquals(timers.active.size, 0);

    // 3. Sustained outage triggers reconnecting -> non-flickering manual retry -> warn escalation -> backOnline fade.
    model.connected = false;
    view.connectionStatus("reconnecting");
    assertEquals(timers.fireByDelay(2500), true);
    assertEquals(pill.hidden, false);
    assertEquals(pillText.textContent, "reconnectingShort");
    assertEquals(pillClasses.has("is-reconnecting"), true);
    assertEquals(pillClasses.has("has-action"), true);
    assertEquals(pillBtn.textContent, "retryConnect");
    assertEquals(pillBtn.disabled, false);

    (pillBtn as unknown as EventTarget).dispatchEvent(new Event("click"));
    assertEquals(reconnectCalls, 1);
    assertEquals(pillBtn.disabled, true);
    assertEquals(pillBtn.textContent, "connecting");
    view.connectionStatus("connecting");
    assertEquals(pill.hidden, false);

    view.connectionStatus("reconnecting");
    assertEquals(pillBtn.disabled, false);
    assertEquals(pillBtn.textContent, "retryConnect");
    assertEquals(timers.fireByDelay(8000), true);
    assertEquals(pillClasses.has("is-warn"), true);
    assertEquals(pillText.textContent, "daemonOffline");

    model.connected = true;
    view.connectionStatus("connected");
    assertEquals(pill.hidden, false);
    assertEquals(pillClasses.has("is-ok"), true);
    assertEquals(pillText.textContent, "backOnline");
    assertEquals(pillBtn.hidden, true);
    assertEquals(timers.fireByDelay(1500), true);
    assertEquals(pill.hidden, true);
    assertEquals(timers.active.size, 0);

    // 4. Device offline triggers noInternet immediately without waiting 2.5s.
    onlineNow = false;
    model.connected = false;
    view.networkStatus(false);
    view.connectionStatus("reconnecting");
    assertEquals(pill.hidden, false);
    assertEquals(pillText.textContent, "noInternet");
    assertEquals(pillClasses.has("is-warn"), true);
    assertEquals(timers.active.size, 0);
    onlineNow = true;
    model.connected = true;
    view.networkStatus(true);
    view.connectionStatus("connected");
    assertEquals(timers.fireByDelay(1500), true);

    // 5. High-priority notices stay in #notices without stacking stale/pushDown; stale updatedAt routes to #connection-pill.
    model.state = {
      updatedAt: Date.now(),
      link: { push: "down", reason: "restricted", code: "BANNED" },
      refresh: { failures: 2 },
    };
    view.renderNotices();
    assertEquals(notices.hidden, false);
    assertEquals(pill.hidden, true);

    model.state = {
      updatedAt: Date.now(),
      link: { push: "down" },
      refresh: { failures: 2 },
    };
    view.renderNotices();
    assertEquals(notices.hidden, true);
    assertEquals(pill.hidden, false);
    assertEquals(pillText.textContent, "pushDown");

    model.state = {
      updatedAt: Date.now(),
      link: { push: "ok" },
      refresh: { failures: 2 },
    };
    view.renderNotices();
    assertEquals(pillText.textContent, "stale");

    model.stateAt = Date.now() - 300_000;
    view.renderNotices();
    assertEquals(notices.hidden, true);
    assertEquals(pillClasses.has("is-warn"), true);
    assertEquals(pillText.textContent, "daemonOffline");

    // 6. Reconnecting after >180s outage still shows backOnline once state updates.
    model.connected = false;
    model.state = { updatedAt: Date.now() };
    view.connectionStatus("reconnecting");
    assertEquals(timers.fireByDelay(2500), true);
    model.connected = true;
    view.connectionStatus("connected");
    model.stateAt = Date.now();
    view.renderNotices();
    assertEquals(pill.hidden, false);
    assertEquals(pillText.textContent, "backOnline");
    assertEquals(timers.fireByDelay(1500), true);
    assertEquals(pill.hidden, true);

    // 7. Live probe timeout ("connecting" while offline after everConnected) shows noInternet immediately & clears escalateTimer.
    model.everConnected = true;
    model.connected = false;
    view.connectionStatus("reconnecting");
    assertEquals(timers.hasDelay(8000), true);
    view.connectionStatus("connecting");
    onlineNow = false;
    view.networkStatus(false);
    assertEquals(timers.active.size, 0);
    view.connectionStatus("connecting");
    assertEquals(pill.hidden, false);
    assertEquals(pillClasses.has("is-warn"), true);
    assertEquals(pillText.textContent, "noInternet");

    // Returning online before connected preserves staged 2.5s -> 8s instead of jumping straight to daemonOffline.
    onlineNow = true;
    view.networkStatus(true);
    view.connectionStatus("reconnecting");
    assertEquals(timers.hasDelay(8000), true);
    model.connected = true;
    view.connectionStatus("connected");
    assertEquals(timers.fireByDelay(1500), true);

    // 8. Clicking Retry during staleDaemon preserves warn/daemonOffline instead of flickering to reconnectingShort.
    model.connected = true;
    model.stateAt = Date.now() - 300_000;
    view.renderNotices();
    assertEquals(pillClasses.has("is-warn"), true);
    assertEquals(pillText.textContent, "daemonOffline");
    (pillBtn as unknown as EventTarget).dispatchEvent(new Event("click"));
    model.connected = false;
    view.connectionStatus("connecting");
    assertEquals(pillClasses.has("is-warn"), true);
    assertEquals(pillText.textContent, "daemonOffline");
    assertEquals(pillBtn.disabled, true);
    assertEquals(pillBtn.textContent, "connecting");
    model.connected = true;
    model.state = { updatedAt: Date.now() };
    view.connectionStatus("connected");
    assertEquals(timers.fireByDelay(1500), true);

    // 9. Session expiry clears pill timers and hides pill while showing expiry banner in #notices.
    view.sessionExpired();
    assertEquals(notices.hidden, false);
    assertEquals(pill.hidden, true);
    assertEquals(timers.active.size, 0);
  } finally {
    if (origDoc) Object.defineProperty(globalThis, "document", origDoc);
    else delete globals.document;
    if (origLoc) Object.defineProperty(globalThis, "location", origLoc);
    else delete globals.location;
  }
});

Deno.test("connection emits onNetworkStatus for offline and online events and probes live sockets on offline", () => {
  const sockets: FakeConnectionSocket[] = [];
  class TrackedSocket extends FakeConnectionSocket {
    constructor() {
      super();
      sockets.push(this);
    }
  }
  const timers = fakeTimers();
  const network = new EventTarget();
  const visibility = Object.assign(new EventTarget(), {
    visibilityState: "visible",
  });
  const networkEvents: boolean[] = [];
  const model = createModel();
  const conn = createConnection({
    model,
    url: "wss://box.tail.ts.net:3441/api/ws",
    WebSocketClass: TrackedSocket as unknown as typeof WebSocket,
    schedule: timers.setTimer,
    cancel: timers.clearTimer,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    network,
    visibility,
    onNetworkStatus: (online: boolean) => networkEvents.push(online),
    connectTimeoutMs: 0,
    probeTimeoutMs: 750,
  });

  conn.start();
  sockets[0].emit(
    "message",
    JSON.stringify({ web: "state", state: { updatedAt: Date.now() } }),
  );
  network.dispatchEvent(new Event("offline"));
  assertEquals(networkEvents.includes(false), true);
  assertEquals(sockets[0].sent.includes('{"web":"ping"}'), true);

  network.dispatchEvent(new Event("online"));
  assertEquals(networkEvents.at(-1), true);
  conn.stop();
  assertEquals(timers.active.size, 0);
});

Deno.test("hidden resume and persisted pageshow preserve resumed and forceProbe for following visibilitychange", () => {
  const sockets: FakeConnectionSocket[] = [];
  class TrackedSocket extends FakeConnectionSocket {
    constructor() {
      super();
      sockets.push(this);
    }
  }
  let clock = 700_000;
  let nextTimer = 1;
  const cancelled: number[] = [];
  const statuses: string[] = [];
  const callbacks: Array<() => void> = [];
  const network = new EventTarget();
  const visibility = Object.assign(new EventTarget(), {
    visibilityState: "visible",
  });
  const model = createModel();
  const conn = createConnection({
    model,
    url: "wss://box.tail.ts.net:3441/api/ws",
    WebSocketClass: TrackedSocket as unknown as typeof WebSocket,
    schedule: (fn: () => void) => {
      callbacks.push(fn);
      return nextTimer++;
    },
    cancel: (id: number | null) => {
      if (id != null) cancelled.push(id);
    },
    setTimer: () => nextTimer++,
    clearTimer: () => {},
    now: () => clock,
    network,
    visibility,
    onStatus: (s: string) => statuses.push(s),
    connectTimeoutMs: 0,
    probeTimeoutMs: 50,
  });

  // 1. Connected socket silent only 2s (<5s): resume while hidden, then visibilitychange(visible) probes via ping.
  conn.start();
  sockets[0].emit(
    "message",
    JSON.stringify({ web: "state", state: { updatedAt: clock } }),
  );
  visibility.visibilityState = "hidden";
  visibility.dispatchEvent(new Event("visibilitychange"));
  clock += 2_000;
  visibility.dispatchEvent(new Event("resume"));
  assertEquals(sockets[0].sent.includes('{"web":"ping"}'), false);
  visibility.visibilityState = "visible";
  visibility.dispatchEvent(new Event("visibilitychange"));
  assertEquals(sockets[0].sent.includes('{"web":"ping"}'), true);
  sockets[0].emit("message", JSON.stringify({ web: "pong" }));

  // 2. Backed-off socket while hidden: resume(hidden) -> visibilitychange(visible) resets 8s backoff & connects immediately.
  visibility.visibilityState = "hidden";
  visibility.dispatchEvent(new Event("visibilitychange"));
  sockets[0].close();
  callbacks.shift()?.();
  sockets[1].close();
  callbacks.shift()?.();
  sockets[2].close();
  assertEquals(model.retryDelay, 8000);
  visibility.dispatchEvent(new Event("resume"));
  assertEquals(sockets.length, 3);
  visibility.visibilityState = "visible";
  visibility.dispatchEvent(new Event("visibilitychange"));
  assertEquals(model.retryDelay, 1000);
  assertEquals(sockets.length, 4);
  assertEquals(statuses.at(-1), "connecting");

  // 3. Persisted pageshow while hidden -> visibilitychange(visible) also probes via ping at <1s.
  sockets[3].emit(
    "message",
    JSON.stringify({ web: "state", state: { updatedAt: clock } }),
  );
  visibility.visibilityState = "hidden";
  visibility.dispatchEvent(new Event("visibilitychange"));
  clock += 200;
  network.dispatchEvent(
    Object.assign(new Event("pageshow"), { persisted: true }),
  );
  assertEquals(sockets[3].sent.includes('{"web":"ping"}'), false);
  visibility.visibilityState = "visible";
  visibility.dispatchEvent(new Event("visibilitychange"));
  assertEquals(sockets[3].sent.includes('{"web":"ping"}'), true);
  conn.stop();
});

Deno.test("default connectTimeoutMs escalates 4s -> 8s -> 12s across timeouts and resets on frame or resume", () => {
  const sockets: FakeConnectionSocket[] = [];
  class TrackedSocket extends FakeConnectionSocket {
    constructor() {
      super();
      sockets.push(this);
    }
  }
  const scheduled: Array<{ fn: () => void; delay: number }> = [];
  const connectDelays: number[] = [];
  let nextTimer = 1;
  const activeTimers = new Map<number, { fn: () => void; delay: number }>();
  const visibility = Object.assign(new EventTarget(), {
    visibilityState: "visible",
  });
  const model = createModel();
  const conn = createConnection({
    model,
    url: "wss://box.tail.ts.net:3441/api/ws",
    WebSocketClass: TrackedSocket as unknown as typeof WebSocket,
    schedule: (fn: () => void, delay: number) => {
      scheduled.push({ fn, delay });
      return scheduled.length;
    },
    cancel: () => {},
    setTimer: (fn: () => void, delay: number) => {
      connectDelays.push(delay);
      const id = nextTimer++;
      activeTimers.set(id, { fn, delay });
      return id;
    },
    clearTimer: (id: number) => {
      activeTimers.delete(id);
    },
    network: new EventTarget(),
    visibility,
    probeTimeoutMs: 0,
  });

  const fireTimeout = () => {
    const first = [...activeTimers.entries()][0];
    assert(first);
    activeTimers.delete(first[0]);
    first[1].fn();
  };

  conn.start();
  fireTimeout();
  scheduled.shift()!.fn();
  fireTimeout();
  scheduled.shift()!.fn();
  fireTimeout();
  scheduled.shift()!.fn();
  fireTimeout();
  assertEquals(connectDelays.slice(0, 4), [4000, 8000, 12000, 12000]);

  // Receiving a live frame resets connectTimeoutMs back to 4000.
  scheduled.shift()!.fn();
  sockets.at(-1)!.emit(
    "message",
    JSON.stringify({ web: "state", state: {} }),
  );
  sockets.at(-1)!.close();
  scheduled.shift()!.fn();
  assertEquals(connectDelays.at(-1), 4000);

  // Foreground resume after escalation while hidden resets connectTimeoutMs back to 4000.
  visibility.visibilityState = "hidden";
  visibility.dispatchEvent(new Event("visibilitychange"));
  fireTimeout();
  scheduled.shift()!.fn();
  assertEquals(connectDelays.at(-1), 8000);
  visibility.visibilityState = "visible";
  visibility.dispatchEvent(new Event("visibilitychange"));
  assertEquals(connectDelays.at(-1), 4000);
  conn.stop();
});

Deno.test("replaceLiveSocket preserves resyncing semantics on first-frame state-delta gap", () => {
  const sockets: FakeConnectionSocket[] = [];
  class TrackedSocket extends FakeConnectionSocket {
    constructor() {
      super();
      sockets.push(this);
    }
  }
  let clock = 900_000;
  const scheduled: number[] = [];
  const statuses: string[] = [];
  const visibility = Object.assign(new EventTarget(), {
    visibilityState: "visible",
  });
  const model = createModel();
  const conn = createConnection({
    model,
    url: "wss://box.tail.ts.net:3441/api/ws",
    WebSocketClass: TrackedSocket as unknown as typeof WebSocket,
    schedule: (_fn: () => void, delay: number) => {
      scheduled.push(delay);
      return scheduled.length;
    },
    cancel: () => {},
    now: () => clock,
    network: new EventTarget(),
    visibility,
    onStatus: (s: string) => statuses.push(s),
    connectTimeoutMs: 0,
    probeTimeoutMs: 0,
  });

  conn.start();
  sockets[0].emit(
    "message",
    JSON.stringify({ web: "state", state: { updatedAt: clock } }),
  );
  visibility.visibilityState = "hidden";
  visibility.dispatchEvent(new Event("visibilitychange"));
  clock += 110_000;
  visibility.visibilityState = "visible";
  visibility.dispatchEvent(new Event("visibilitychange"));
  assertEquals(sockets.length, 2);
  assertEquals(statuses.at(-1), "connecting");

  // First frame triggering resync on the replacement socket must close cleanly to backoff (no extra quiet connect).
  sockets[1].emit(
    "message",
    JSON.stringify({ web: "state-delta", generation: "g1", version: 1 }),
  );
  assertEquals(sockets.length, 2);
  assertEquals(sockets[1].readyState, 3);
  assertEquals(scheduled.length, 1);
  assertEquals(statuses.at(-1), "reconnecting");
  conn.stop();
});

Deno.test("durable streamId preserves seq across daemon restarts and truncated events reload cleanly", () => {
  const model = createModel();
  model.active = "u1";
  model.connected = true;
  let cleared = 0;
  let loaded = 0;
  const draftEvents: unknown[] = [];
  const state = createStateController({
    model,
    clearHistoryCache: () => {
      cleared++;
    },
    loadHistory: () => {
      loaded++;
    },
    canAutoRead: () => false,
    renderLogin: () => {},
    renderAccount: () => {},
    renderNotices: () => {},
    renderChats: () => {},
    renderActiveHeader: () => {},
    renderMessages: () => {},
    setLastAccount: () => {},
    clearLastAccount: () => {},
    clearOtherAccountCaches: () => Promise.resolve(false),
    clearAccountCache: () => {},
    clearAllLocalCache: () => {},
    clearMediaCache: () => {},
    flushSendQueue: () => {},
    saveCachedSnapshot: () => {},
    closeChat: () => {},
    cacheHistoryEvent: () => {},
    applyDraftEvent: (ev: unknown) => draftEvents.push(ev),
  });

  state.onFrame({
    web: "events",
    events: {
      bootId: "boot-1",
      streamId: "stream-abc",
      events: [{ seq: 10, kind: "read", chat: "u1", by: "u2", upTo: "50" }],
      seq: 10,
    },
  });
  assertEquals(model.boot, "boot-1");
  assertEquals(model.streamId, "stream-abc");
  assertEquals(model.seq, 10);

  // Across restart with same streamId, bootId changes without resetting seq or clearing cache.
  model.nextStreamId = "stream-abc";
  state.onFrame({
    web: "state",
    state: {
      me: { mid: "u-me" },
      bootId: "boot-2",
      login: { status: "ok" },
      chats: [],
    },
  });
  state.onFrame({
    web: "events",
    events: {
      bootId: "boot-2",
      streamId: "stream-abc",
      events: [{ seq: 11, kind: "draft", chat: "u1", draftAction: "suggest" }],
      seq: 11,
    },
  });
  assertEquals(model.boot, "boot-2");
  assertEquals(model.seq, 11);
  assertEquals(cleared, 0);
  assertEquals(loaded, 0);
  assertEquals(draftEvents.length, 1);

  // Truncated catch-up response triggers full history reload.
  state.onFrame({
    web: "events",
    events: {
      bootId: "boot-2",
      streamId: "stream-abc",
      events: [],
      seq: 25,
      truncated: true,
    },
  });
  assertEquals(cleared, 1);
  assertEquals(loaded, 1);

  // Switching to a different streamId resets watermark even with the same bootId and accepts lower seq.
  state.onFrame({
    web: "events",
    events: {
      bootId: "boot-2",
      streamId: "stream-xyz",
      events: [{ seq: 2, kind: "draft", chat: "u1", draftAction: "clear" }],
      seq: 2,
    },
  });
  assertEquals(model.streamId, "stream-xyz");
  assertEquals(model.seq, 2);
  assertEquals(cleared, 2);
  assertEquals(loaded, 2);
  assertEquals(draftEvents.length, 2);
});

Deno.test("composer controller ignores stale draftsList responses after account switch", async () => {
  const model = createModel();
  model.account = "acc-1";
  model.active = "u1";
  model.connected = true;
  let resolveDrafts!: (val: unknown) => void;
  const draftsPromise = new Promise((r) => resolveDrafts = r);
  const store = createDraftStore(model, {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
  } as unknown as Storage);
  const composer = createComposerController({
    model,
    t: (k: string) => k,
    ...store,
    readComposer: () => ({ text: "", cursor: 0, end: 0 }),
    writeComposer: () => {},
    replaceComposerRange: () => {},
    resizeComposer: () => {},
    updateReply: () => {},
    focusComposer: () => {},
    updateMentionPicker: () => {},
    setMentionVisibility: () => {},
    renderMentionChoices: () => {},
    renderSuggestions: () => {},
    toast: () => {},
    command: () => draftsPromise,
  });

  const pending = composer.refreshDaemonDrafts();
  model.account = "acc-2";
  resolveDrafts({
    drafts: [{ chat: "u1", text: "stale", updatedAt: 1 }],
    suggestions: [{ id: "s-stale", chat: "u1", text: "stale" }],
  });
  await pending;
  assertEquals(model.suggestions.size, 0);
});

Deno.test("composer controller syncs daemon drafts, handles suggestion events, and supports edit/approve/dismiss", async () => {
  const model = createModel();
  model.account = "me";
  model.active = "u1";
  model.connected = true;
  const commands: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  let composerText = "";
  let rendered = 0;
  let replied = 0;
  const toasts: string[] = [];
  const storageData = new Map<string, string>();
  const store = createDraftStore(model, {
    getItem(k: string) {
      return storageData.get(k) ?? null;
    },
    setItem(k: string, v: string) {
      storageData.set(k, v);
    },
    removeItem(k: string) {
      storageData.delete(k);
    },
  } as unknown as Storage);
  const composer = createComposerController({
    model,
    t: (k: string) => k,
    ...store,
    readComposer: () => ({
      text: composerText,
      cursor: composerText.length,
      end: composerText.length,
    }),
    writeComposer: (text: string) => {
      composerText = text;
    },
    replaceComposerRange: () => {},
    resizeComposer: () => {},
    updateReply: () => {
      replied++;
    },
    focusComposer: () => {},
    updateMentionPicker: () => {},
    setMentionVisibility: () => {},
    renderMentionChoices: () => {},
    renderSuggestions: () => {
      rendered++;
    },
    toast: (m: string) => toasts.push(m),
    command: (cmd: string, args: Record<string, unknown>) => {
      commands.push({ cmd, args });
      if (cmd === "draftsList") {
        return Promise.resolve({
          drafts: [{ chat: "u1", text: "Synced from panel", updatedAt: 1 }],
          suggestions: [{
            id: "s1",
            chat: "u1",
            text: "Suggested 1",
            note: "why",
          }],
        });
      }
      return Promise.resolve({});
    },
  });

  await composer.refreshDaemonDrafts();
  assertEquals(composerText, "Synced from panel");
  assertEquals(model.suggestions.get("u1")?.length, 1);
  assertEquals(rendered, 1);

  // Live draft event adds another suggestion without touching typed text.
  composer.applyDraftEvent({
    kind: "draft",
    chat: "u1",
    draftAction: "suggest",
    draftId: "s2",
    suggestion: { id: "s2", chat: "u1", text: "Suggested 2", replyTo: "555" },
  });
  assertEquals(model.suggestions.get("u1")?.length, 2);

  // useSuggestion loads into composer, updates reply, and dismisses s2.
  composer.useSuggestion({
    id: "s2",
    chat: "u1",
    text: "Suggested 2",
    replyTo: "555",
  });
  assertEquals(composerText, "Suggested 2");
  assertEquals((model.reply as { id?: string } | null)?.id, "555");
  assertEquals(replied, 2);
  assertEquals(model.suggestions.get("u1")?.map((s: { id: string }) => s.id), [
    "s1",
  ]);

  // Waiting past the 400ms debounce flushes draftSet with source: "human".
  await new Promise((r) => setTimeout(r, 450));
  assert(
    commands.some((c) =>
      c.cmd === "draftSet" && c.args.chat === "u1" &&
      c.args.text === "Suggested 2" && c.args.replyTo === "555" &&
      c.args.source === "human"
    ),
  );

  // approveSuggestion sends draftApprove and removes s1.
  const btn = { disabled: false };
  await composer.approveSuggestion({
    id: "s1",
    chat: "u1",
    text: "Suggested 1",
  }, btn);
  assertEquals(btn.disabled, true);
  assertEquals(model.suggestions.has("u1"), false);
  assertEquals(toasts, ["suggestionSent"]);
  assert(
    commands.some((c) =>
      c.cmd === "draftApprove" && c.args.chat === "u1" &&
      c.args.draftId === "s1"
    ),
  );
  assert(
    commands.some((c) =>
      c.cmd === "draftDismiss" && c.args.chat === "u1" &&
      c.args.draftId === "s2"
    ),
  );
});

Deno.test("composer controller retries failed shared-draft draftSet and draftClear writes", async () => {
  const model = createModel();
  model.account = "me";
  model.active = "u1";
  model.connected = true;
  let composerText = "";
  let failSet = true;
  let failClear = true;
  const attempts: Array<{ cmd: string; ok: boolean }> = [];
  const storageData = new Map<string, string>();
  const store = createDraftStore(model, {
    getItem(k: string) {
      return storageData.get(k) ?? null;
    },
    setItem(k: string, v: string) {
      storageData.set(k, v);
    },
    removeItem(k: string) {
      storageData.delete(k);
    },
  } as unknown as Storage);
  const composer = createComposerController({
    model,
    t: (k: string) => k,
    ...store,
    readComposer: () => ({
      text: composerText,
      cursor: composerText.length,
      end: composerText.length,
    }),
    writeComposer: (text: string) => {
      composerText = text;
    },
    replaceComposerRange: () => {},
    resizeComposer: () => {},
    updateReply: () => {},
    focusComposer: () => {},
    updateMentionPicker: () => {},
    setMentionVisibility: () => {},
    renderMentionChoices: () => {},
    renderSuggestions: () => {},
    toast: () => {},
    command: (cmd: string) => {
      if (cmd === "draftSet" && failSet) {
        failSet = false;
        attempts.push({ cmd, ok: false });
        return Promise.reject(new Error("transient offline"));
      }
      if (cmd === "draftClear" && failClear) {
        failClear = false;
        attempts.push({ cmd, ok: false });
        return Promise.reject(new Error("transient offline"));
      }
      attempts.push({ cmd, ok: true });
      return Promise.resolve({});
    },
  });

  composerText = "hello retry";
  composer.saveComposer();
  await new Promise((r) => setTimeout(r, 450));
  assertEquals(attempts, [{ cmd: "draftSet", ok: false }]);

  // Saving the exact same draft retries instead of being suppressed by lastSynced.
  composer.saveComposer();
  await new Promise((r) => setTimeout(r, 450));
  assertEquals(attempts, [
    { cmd: "draftSet", ok: false },
    { cmd: "draftSet", ok: true },
  ]);

  // Keep draft row alive via pending entry so saveComposer() re-invokes syncDraftToDaemon on clear.
  const row = store.chatDraft(undefined, undefined, true);
  if (row) (row as Record<string, unknown>).pending = [{ id: "p1" }];

  // Same for draftClear when cleared during a transient failure.
  composerText = "";
  composer.saveComposer();
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(attempts.at(-1), { cmd: "draftClear", ok: false });

  composer.saveComposer();
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(attempts.at(-1), { cmd: "draftClear", ok: true });
});

Deno.test("composer controller does not restore sent text from its own late draftSet echo", async () => {
  const model = createModel();
  model.account = "me";
  model.active = "u1";
  model.connected = true;
  let composerText = "";
  const storageData = new Map<string, string>();
  const store = createDraftStore(model, {
    getItem: (k: string) => storageData.get(k) ?? null,
    setItem: (k: string, v: string) => storageData.set(k, v),
    removeItem: (k: string) => storageData.delete(k),
  } as unknown as Storage);
  const composer = createComposerController({
    model,
    t: (k: string) => k,
    ...store,
    readComposer: () => ({
      text: composerText,
      cursor: composerText.length,
      end: composerText.length,
    }),
    writeComposer: (text: string) => {
      composerText = text;
    },
    replaceComposerRange: () => {},
    resizeComposer: () => {},
    updateReply: () => {},
    focusComposer: () => {},
    updateMentionPicker: () => {},
    setMentionVisibility: () => {},
    renderMentionChoices: () => {},
    renderSuggestions: () => {},
    toast: () => {},
    command: () => Promise.resolve({}),
  });

  composerText = "hello";
  composer.saveComposer();
  await new Promise((r) => setTimeout(r, 450));

  // Message sent and composer cleared before the daemon's "set" echo arrives.
  composerText = "";
  composer.saveComposer();
  composer.applyDraftEvent({
    kind: "draft",
    chat: "u1",
    draftAction: "set",
    draft: { chat: "u1", text: "hello", updatedAt: 1 },
  });
  assertEquals(composerText, "");

  // A draft set by another client still fills the empty composer.
  composer.applyDraftEvent({
    kind: "draft",
    chat: "u1",
    draftAction: "set",
    draft: { chat: "u1", text: "from panel", updatedAt: 2 },
  });
  assertEquals(composerText, "from panel");
});

Deno.test("loadHistory queries daemon for mention-opened newChat with no chat row, rendering stored rows or empty page", async () => {
  const model = createModel();
  model.account = "u-me";
  model.chats = [];
  const commands: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const errors: unknown[] = [];
  const noop = () => {};
  const replies: Record<string, Array<Record<string, unknown>>> = {
    "u-new": [],
    "u-stored": [{ id: "50", from: "u-stored", text: "hi", time: 1000 }],
  };

  const chat = createChatController({
    model,
    t: (k: string) => k,
    command: (cmd: string, args: Record<string, unknown> = {}) => {
      commands.push({ cmd, args });
      if (cmd === "history") {
        return Promise.resolve(replies[String(args.chat ?? "")] ?? []);
      }
      return Promise.resolve({});
    },
    renderMessages: noop,
    renderActiveHeader: noop,
    renderChats: noop,
    showChat: noop,
    hideChat: noop,
    resetComposerUi: noop,
    closeStickerPicker: noop,
    setMentionOpen: noop,
    updateMentionPicker: noop,
    reportFocus: noop,
    displayError: (e: unknown) => errors.push(e),
    updatePreviewRow: noop,
    visiblePreviewIds: () => new Set(),
    deferPreview: noop,
    canAutoRead: () => false,
    reconcilePending: () => [],
    applyEvent: noop,
    loadCachedHistory: () => Promise.resolve(null),
    saveCachedHistory: () => Promise.resolve(),
    saveComposer: noop,
    restoreComposer: noop,
    focusComposer: noop,
    autoReadEnabled: () => false,
  });

  const newChatModel = model as {
    newChat: { mid: string; name: string } | null;
  };
  newChatModel.newChat = { mid: "u-new", name: "New Peer" };
  chat.openChat("u-new");
  for (let i = 0; i < 6; i++) await Promise.resolve();
  assertEquals(
    commands.filter((c) => c.cmd === "history" && c.args.chat === "u-new")
      .length,
    1,
  );
  assertEquals(errors, []);
  assertEquals(model.messages, []);
  assertEquals(model.noOlder, true);

  newChatModel.newChat = { mid: "u-stored", name: "Stored Peer" };
  chat.openChat("u-stored");
  for (let i = 0; i < 6; i++) await Promise.resolve();
  assertEquals(
    commands.filter((c) => c.cmd === "history" && c.args.chat === "u-stored")
      .length,
    1,
  );
  assertEquals(errors, []);
  assertEquals(
    (model.messages as Array<{ id?: string }>).map((m) => m.id),
    ["50"],
  );
  assertEquals(model.noOlder, false);
});

Deno.test("deleteMessage and deleteChat events update messages and delete persistent history entries", async () => {
  const { applyEvent } = await import("./public/js/protocol.js");
  const { makeHistoryStore } = await import("./public/js/history-store.js");
  const rows = [
    { id: "1", from: "u-peer", text: "keep", time: 1000 },
    { id: "2", from: "u-me", text: "drop", time: 2000 },
  ];
  const afterSingle = applyEvent(
    rows,
    { kind: "deleteMessage", chat: "c1", messageId: "2" },
    "u-me",
  );
  assertEquals(afterSingle.map((r: { id: string }) => r.id), ["1"]);
  assertEquals(
    applyEvent(afterSingle, { kind: "deleteChat", chat: "c1" }, "u-me"),
    [],
  );

  const saved: Array<{ chat: string; rows: Array<Record<string, unknown>> }> =
    [];
  const store = makeHistoryStore({
    loadCachedHistory: () => Promise.resolve(rows),
    saveCachedHistory: (
      _account: string,
      chat: string,
      nextRows: Array<Record<string, unknown>>,
    ) => {
      saved.push({ chat, rows: nextRows.slice() });
      return Promise.resolve();
    },
  });
  await store.applyEvent("u-me", "c1", {
    kind: "deleteMessage",
    chat: "c1",
    messageId: "2",
  });
  await store.applyEvent("u-me", "c1", {
    kind: "deleteMessage",
    chat: "c1",
    messageId: "1",
  });
  assertEquals(saved.at(-1), { chat: "c1", rows: [] });
  await store.replace("u-me", "c2", rows);
  await store.removeChat("u-me", "c2");
  assertEquals(saved.at(-1), { chat: "c2", rows: [] });
});

Deno.test("wireErrorFormatter translates structured error codes in English and preserves Chinese fallback", () => {
  const fmtEn = wireErrorFormatter("en-US");
  const fmtZh = wireErrorFormatter("zh-TW");
  assertEquals(fmtEn("NOT_LOGGED_IN", "尚未登入"), "Not logged in");
  assertEquals(fmtZh("NOT_LOGGED_IN", "尚未登入"), "尚未登入");
  assertEquals(
    fmtEn("CATEGORY_FULL", "「家人」已經有 100 間聊天室", {
      name: "家人",
      max: 100,
    }),
    "“家人” already has 100 chats",
  );
  assertEquals(
    fmtEn("SYNC_FAILED", "同步失敗：連不上 LINE，稍後重試", {
      detail: "連不上 LINE，稍後重試",
    }),
    "Sync failed: Can't reach LINE — try again later",
  );
  assertEquals(fmtEn(undefined, "自訂錯誤"), "自訂錯誤");
});

Deno.test("bootstrap state hydration and pre-WS HTTP history fast path respect live WS precedence", async () => {
  const bootstrapChats = [{ mid: "c1", name: "Bootstrap Chat", unread: 0 }];
  const bootModel = createModel();
  bootModel.signedIn = true;
  let chatsRendered = 0;
  const bootState = createStateController({
    model: bootModel,
    loadCachedSnapshot: () => Promise.resolve(null),
    saveCachedSnapshot: () => Promise.resolve(),
    clearOtherAccountCaches: () => Promise.resolve(false),
    clearAccountCache: () => Promise.resolve(),
    clearAllLocalCache: () => Promise.resolve(),
    clearMediaCache: () => Promise.resolve(),
    renderLogin: () => {},
    renderAccount: () => {},
    renderNotices: () => {},
    renderChats: () => {
      chatsRendered++;
    },
    setLastAccount: () => {},
    clearLastAccount: () => {},
    saveComposer: () => {},
    closeChat: () => {},
    clearHistoryCache: () => {},
    loadHistory: () => {},
    canAutoRead: () => false,
    flushSendQueue: () => {},
  }, {
    fetchBootstrap: () =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            state: {
              bootId: "b1",
              login: { status: "ok" },
              me: { mid: "u-me", displayName: "Me" },
              chats: bootstrapChats,
            },
          }),
          { status: 200 },
        ),
      ),
  });
  await bootState.hydrateFromBootstrap();
  assertEquals(bootModel.bootstrapState, true);
  assertEquals(bootModel.chats.length, 1);
  assertEquals(chatsRendered, 1);

  // Live WS state frame clears bootstrapState flag.
  bootState.onFrame({
    web: "state",
    state: {
      bootId: "b1",
      login: { status: "ok" },
      me: { mid: "u-me", displayName: "Me" },
      chats: [{ mid: "c1", name: "Live WS Chat", unread: 1 }],
    },
  });
  assertEquals(bootModel.bootstrapState, false);
  assertEquals(
    (bootModel.chats as Array<{ name?: string }>)[0]?.name,
    "Live WS Chat",
  );

  // Once live WS state arrives before bootstrap finishes, bootstrap cancels its body and becomes a no-op.
  let releaseBoot!: (r: Response) => void;
  let cancelledBootBody = false;
  const cancelledStream = new ReadableStream({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode(JSON.stringify({
          state: {
            bootId: "b1",
            login: { status: "ok" },
            me: { mid: "u-me", displayName: "Me" },
            chats: [{ mid: "c1", name: "Stale Bootstrap", unread: 0 }],
          },
        })),
      );
      controller.close();
    },
    cancel() {
      cancelledBootBody = true;
    },
  });
  const raceModel = createModel();
  raceModel.signedIn = true;
  const raceState = createStateController({
    model: raceModel,
    loadCachedSnapshot: () => Promise.resolve(null),
    saveCachedSnapshot: () => Promise.resolve(),
    clearOtherAccountCaches: () => Promise.resolve(false),
    clearAccountCache: () => Promise.resolve(),
    clearAllLocalCache: () => Promise.resolve(),
    clearMediaCache: () => Promise.resolve(),
    renderLogin: () => {},
    renderAccount: () => {},
    renderNotices: () => {},
    renderChats: () => {},
    setLastAccount: () => {},
    clearLastAccount: () => {},
    saveComposer: () => {},
    closeChat: () => {},
    clearHistoryCache: () => {},
    loadHistory: () => {},
    canAutoRead: () => false,
    flushSendQueue: () => {},
  }, {
    fetchBootstrap: () => new Promise((r) => releaseBoot = r),
  });
  const pendingBoot = raceState.hydrateFromBootstrap();
  raceState.onFrame({
    web: "state",
    state: {
      bootId: "b1",
      login: { status: "ok" },
      me: { mid: "u-me", displayName: "Me" },
      chats: [{ mid: "c2", name: "Already Live", unread: 0 }],
    },
  });
  releaseBoot(new Response(cancelledStream, { status: 200 }));
  await pendingBoot;
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(cancelledBootBody, true);
  assertEquals(raceModel.bootstrapState, false);
  assertEquals(
    (raceModel.chats as Array<{ name?: string }>)[0]?.name,
    "Already Live",
  );

  // Bootstrap state preserved through a transient WS "starting" frame, then refreshes on live "ok".
  const holdModel = createModel();
  holdModel.signedIn = true;
  holdModel.connected = true;
  holdModel.active = "c1";
  const reloadedHistory: string[] = [];
  const holdState = createStateController({
    model: holdModel,
    loadCachedSnapshot: () => Promise.resolve(null),
    saveCachedSnapshot: () => Promise.resolve(),
    clearOtherAccountCaches: () => Promise.resolve(false),
    clearAccountCache: () => Promise.resolve(),
    clearAllLocalCache: () => Promise.resolve(),
    clearMediaCache: () => Promise.resolve(),
    renderLogin: () => {},
    renderAccount: () => {},
    renderNotices: () => {},
    renderChats: () => {},
    renderActiveHeader: () => {},
    setLastAccount: () => {},
    clearLastAccount: () => {},
    saveComposer: () => {},
    closeChat: () => {},
    clearHistoryCache: () => {},
    loadHistory: (chatId: string) => {
      reloadedHistory.push(chatId);
    },
    canAutoRead: () => true,
    flushSendQueue: () => {},
  }, {
    fetchBootstrap: () =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            state: {
              bootId: "b1",
              login: { status: "ok" },
              me: { mid: "u-me", displayName: "Me" },
              chats: [{ mid: "c1", name: "Bootstrap Preserved", unread: 0 }],
            },
          }),
          { status: 200 },
        ),
      ),
  });
  await holdState.hydrateFromBootstrap();
  holdState.onFrame({
    web: "state",
    state: {
      bootId: "b2",
      login: { status: "starting" },
      me: null,
      chats: [],
    },
  });
  assertEquals(holdModel.hydrated, true);
  assertEquals(
    (holdModel.chats as Array<{ name?: string }>)[0]?.name,
    "Bootstrap Preserved",
  );
  holdState.onFrame({
    web: "state",
    state: {
      bootId: "b2",
      login: { status: "ok" },
      me: { mid: "u-me", displayName: "Me" },
      chats: [{ mid: "c1", name: "Live After Starting", unread: 0 }],
    },
  });
  assertEquals(holdModel.hydrated, false);
  assertEquals(reloadedHistory, ["c1"]);

  // Controller-chat uses HTTP history during pre-WS bootstrap, then switches to WS command.
  const chatModel = createModel();
  chatModel.account = "u-me";
  chatModel.bootstrapState = true;
  const wsCalls: string[] = [];
  const httpCalls: string[] = [];
  const chat = createChatController({
    model: chatModel,
    command(cmd: string, args: Record<string, unknown>) {
      wsCalls.push(`${cmd}:${String(args.chat)}`);
      return Promise.resolve([{ id: "ws-1", chat: args.chat, text: "ws" }]);
    },
    loadCachedHistory: () => Promise.resolve(null),
    saveCachedHistory: () => Promise.resolve(),
    canAutoRead: () => false,
    autoReadEnabled: () => true,
    showChat: () => {},
    hideChat: () => {},
    restoreComposer: () => {},
    saveComposer: () => {},
    renderActiveHeader: () => {},
    renderChats: () => {},
    renderMessages: () => {},
    focusComposer: () => {},
    reportFocus: () => {},
    closeStickerPicker: () => {},
    setMentionOpen: () => {},
    updateMentionPicker: () => {},
    reconcilePending: () => {},
    applyEvent: () => {},
    displayError: () => {},
    t: (k: string) => k,
  }, {
    fetchHistory(chatId: string) {
      httpCalls.push(chatId);
      return Promise.resolve(
        new Response(
          JSON.stringify({
            ok: true,
            data: [{ id: "http-1", chat: chatId, text: "http" }],
          }),
          { status: 200 },
        ),
      );
    },
  });
  chat.openChat("u-boot");
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(httpCalls, ["u-boot"]);
  assertEquals(wsCalls, []);
  assertEquals(
    (chatModel.messages as Array<{ id?: string }>)[0]?.id,
    "http-1",
  );

  // Once everConnected becomes true, loadHistory uses WS command.
  chatModel.everConnected = true;
  chatModel.connected = true;
  await chat.loadHistory("u-boot", false);
  assertEquals(httpCalls, ["u-boot"]);
  assertEquals(wsCalls, ["history:u-boot"]);
  assertEquals(
    (chatModel.messages as Array<{ id?: string }>)[0]?.id,
    "ws-1",
  );

  // Order A (integrated state + chat): HTTP resolves BEFORE WS connects -> live WS reloads markRead & members.
  const orderAModel = createModel();
  orderAModel.signedIn = true;
  const orderAWs: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const orderACtx = {
    model: orderAModel,
    command(cmd: string, args: Record<string, unknown>) {
      orderAWs.push({ cmd, args });
      if (cmd === "history") {
        return Promise.resolve([{
          id: "ws-m1",
          chat: args.chat,
          from: "u-other",
          text: "ws",
        }]);
      }
      if (cmd === "members") {
        return Promise.resolve([{ mid: "u-other", displayName: "Other" }]);
      }
      return Promise.resolve({});
    },
    loadCachedSnapshot: () => Promise.resolve(null),
    saveCachedSnapshot: () => Promise.resolve(),
    clearAccountCache: () => Promise.resolve(),
    clearAllLocalCache: () => Promise.resolve(),
    clearMediaCache: () => Promise.resolve(),
    renderLogin: () => {},
    renderAccount: () => {},
    renderNotices: () => {},
    renderChats: () => {},
    renderActiveHeader: () => {},
    renderMessages: () => {},
    renderSuggestions: () => {},
    setLastAccount: () => {},
    clearLastAccount: () => {},
    saveComposer: () => {},
    restoreComposer: () => {},
    closeChat: () => orderAChat.closeChat(),
    clearHistoryCache: () => orderAChat.clearHistoryCache(),
    loadHistory: (c: string, markRead: boolean, replaceLoading?: boolean) =>
      orderAChat.loadHistory(c, markRead, replaceLoading),
    openChat: (c: string) => orderAChat.openChat(c),
    canAutoRead: () => true,
    autoReadEnabled: () => true,
    flushSendQueue: () => {},
    loadCachedHistory: () => Promise.resolve(null),
    saveCachedHistory: () => Promise.resolve(),
    showChat: () => {},
    hideChat: () => {},
    focusComposer: () => {},
    reportFocus: () => {},
    closeStickerPicker: () => {},
    closeAlbums: () => {},
    setMentionOpen: () => {},
    updateMentionPicker: () => {},
    reconcilePending: () => {},
    applyEvent: () => {},
    displayError: () => {},
    t: (k: string) => k,
  };
  const orderAState = createStateController(orderACtx, {
    fetchBootstrap: () =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            state: {
              bootId: "b-a1",
              login: { status: "ok" },
              me: { mid: "u-me", displayName: "Me" },
              chats: [{ mid: "c-group", name: "Group A", unread: 1 }],
            },
          }),
          { status: 200 },
        ),
      ),
  });
  const orderAChat = createChatController(orderACtx, {
    fetchHistory: (c: string) =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            ok: true,
            data: [{
              id: "http-m1",
              chat: c,
              from: "u-other",
              text: "http",
            }],
          }),
          { status: 200 },
        ),
      ),
  });
  await orderAState.hydrateFromBootstrap();
  orderAChat.openChat("c-group");
  await new Promise((r) => setTimeout(r, 15));
  assertEquals(orderAWs, []);
  assertEquals(orderAModel.loading, false);
  assertEquals(
    (orderAModel.messages as Array<{ id?: string }>)[0]?.id,
    "http-m1",
  );
  orderAModel.connected = true;
  orderAModel.everConnected = true;
  orderAState.onFrame({
    web: "state",
    state: {
      bootId: "b-a1",
      login: { status: "ok" },
      me: { mid: "u-me", displayName: "Me" },
      chats: [{ mid: "c-group", name: "Group A", unread: 1 }],
    },
  });
  await new Promise((r) => setTimeout(r, 15));
  assert(
    orderAWs.some((w) =>
      w.cmd === "history" && w.args.chat === "c-group" &&
      w.args.markRead === true
    ),
    `expected WS history with markRead=true, got ${JSON.stringify(orderAWs)}`,
  );
  assert(
    orderAWs.some((w) => w.cmd === "members" && w.args.chat === "c-group"),
    `expected WS members for c-group, got ${JSON.stringify(orderAWs)}`,
  );

  // Order B (integrated state + chat): WS connects while HTTP history is still in flight -> HTTP resolves and sends markRead & members.
  const orderBModel = createModel();
  orderBModel.signedIn = true;
  const orderBWs: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  let releaseHist!: (r: Response) => void;
  const orderBCtx = {
    model: orderBModel,
    command(cmd: string, args: Record<string, unknown>) {
      orderBWs.push({ cmd, args });
      if (cmd === "members") {
        return Promise.resolve([{ mid: "u-other", displayName: "Other" }]);
      }
      return Promise.resolve({});
    },
    loadCachedSnapshot: () => Promise.resolve(null),
    saveCachedSnapshot: () => Promise.resolve(),
    clearAccountCache: () => Promise.resolve(),
    clearAllLocalCache: () => Promise.resolve(),
    clearMediaCache: () => Promise.resolve(),
    renderLogin: () => {},
    renderAccount: () => {},
    renderNotices: () => {},
    renderChats: () => {},
    renderActiveHeader: () => {},
    renderMessages: () => {},
    renderSuggestions: () => {},
    setLastAccount: () => {},
    clearLastAccount: () => {},
    saveComposer: () => {},
    restoreComposer: () => {},
    closeChat: () => orderBChat.closeChat(),
    clearHistoryCache: () => orderBChat.clearHistoryCache(),
    loadHistory: (c: string, markRead: boolean, replaceLoading?: boolean) =>
      orderBChat.loadHistory(c, markRead, replaceLoading),
    openChat: (c: string) => orderBChat.openChat(c),
    canAutoRead: () => true,
    autoReadEnabled: () => true,
    flushSendQueue: () => {},
    loadCachedHistory: () => Promise.resolve(null),
    saveCachedHistory: () => Promise.resolve(),
    showChat: () => {},
    hideChat: () => {},
    focusComposer: () => {},
    reportFocus: () => {},
    closeStickerPicker: () => {},
    closeAlbums: () => {},
    setMentionOpen: () => {},
    updateMentionPicker: () => {},
    reconcilePending: () => {},
    applyEvent: () => {},
    displayError: () => {},
    t: (k: string) => k,
  };
  const orderBState = createStateController(orderBCtx, {
    fetchBootstrap: () =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            state: {
              bootId: "b-b1",
              login: { status: "ok" },
              me: { mid: "u-me", displayName: "Me" },
              chats: [{ mid: "c-group", name: "Group B", unread: 1 }],
            },
          }),
          { status: 200 },
        ),
      ),
  });
  const orderBChat = createChatController(orderBCtx, {
    fetchHistory: () => new Promise((r) => releaseHist = r),
  });
  await orderBState.hydrateFromBootstrap();
  orderBChat.openChat("c-group");
  await new Promise((r) => setTimeout(r, 10));
  orderBModel.connected = true;
  orderBModel.everConnected = true;
  orderBState.onFrame({
    web: "state",
    state: {
      bootId: "b-b1",
      login: { status: "ok" },
      me: { mid: "u-me", displayName: "Me" },
      chats: [{ mid: "c-group", name: "Group B", unread: 1 }],
    },
  });
  releaseHist(
    new Response(
      JSON.stringify({
        ok: true,
        data: [{
          id: "http-m2",
          chat: "c-group",
          from: "u-other",
          text: "http",
        }],
      }),
      { status: 200 },
    ),
  );
  await new Promise((r) => setTimeout(r, 15));
  assert(
    orderBWs.some((w) =>
      w.cmd === "markRead" && w.args.chat === "c-group" &&
      w.args.upTo === "http-m2"
    ),
    `expected WS markRead for http-m2, got ${JSON.stringify(orderBWs)}`,
  );
  assert(
    orderBWs.some((w) => w.cmd === "members" && w.args.chat === "c-group"),
    `expected WS members for c-group, got ${JSON.stringify(orderBWs)}`,
  );
});

Deno.test("restricted state halts automatic markRead, preview, and resync loadHistory", async () => {
  const baseModel = createModel();
  const model: Omit<typeof baseModel, "state" | "messages"> & {
    state: Record<string, unknown>;
    messages: Array<Record<string, unknown>>;
  } = {
    ...baseModel,
    signedIn: true,
    connected: true,
    account: "u-me",
    active: "c-1",
    state: {
      bootId: "b1",
      login: { status: "ok" },
      link: {
        push: "down",
        since: 1,
        reason: "restricted",
        code: "ABUSE_BLOCK",
      },
      me: { mid: "u-me", displayName: "Me" },
      chats: [{ mid: "c-1", name: "Chat 1", unread: 2 }],
    },
    messages: [{ id: "m-1", chat: "c-1", from: "u-other", text: "hi" }],
  };
  const sent: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const ctx: Record<string, unknown> = {
    model,
    command(cmd: string, args: Record<string, unknown>) {
      sent.push({ cmd, args });
      return Promise.resolve({});
    },
    loadCachedSnapshot: () => Promise.resolve(null),
    saveCachedSnapshot: () => Promise.resolve(),
    clearAccountCache: () => Promise.resolve(),
    clearAllLocalCache: () => Promise.resolve(),
    clearMediaCache: () => Promise.resolve(),
    renderLogin: () => {},
    renderAccount: () => {},
    renderNotices: () => {},
    renderChats: () => {},
    renderActiveHeader: () => {},
    renderMessages: () => {},
    renderSuggestions: () => {},
    setLastAccount: () => {},
    clearLastAccount: () => {},
    saveComposer: () => {},
    restoreComposer: () => {},
    showChat: () => {},
    hideChat: () => {},
    focusComposer: () => {},
    reportFocus: () => {},
    closeStickerPicker: () => {},
    closeAlbums: () => {},
    setMentionOpen: () => {},
    updateMentionPicker: () => {},
    reconcilePending: () => {},
    loadCachedHistory: () => Promise.resolve(null),
    saveCachedHistory: () => Promise.resolve(),
    updatePreviewRow: () => {},
    visiblePreviewIds: () => new Set(),
    deferPreview: () => {},
    canAutoRead: () => true,
    autoReadEnabled: () => true,
    flushSendQueue: () => {},
    displayError: () => {},
    t: (k: string) => k,
  };
  const chat = createChatController(ctx);
  const state = createStateController(ctx);
  ctx.closeChat = () => chat.closeChat();
  ctx.clearHistoryCache = () => chat.clearHistoryCache();
  ctx.loadHistory = (c: string, m: boolean, r?: boolean) =>
    chat.loadHistory(c, m, r);
  ctx.openChat = (c: string) => chat.openChat(c);
  ctx.cacheHistoryEvent = (c: string, ev: unknown) =>
    chat.cacheHistoryEvent(c, ev);
  ctx.applyEvent = (ev: unknown, render?: boolean) =>
    state.applyEvent(ev, render);

  chat.markCurrentRead(false);
  chat.requestPreview("m-1", "c-1");
  state.applyEvent({
    kind: "message",
    chat: "c-1",
    message: { id: "m-2", chat: "c-1", from: "u-other", text: "new" },
  });
  state.onFrame({
    web: "events",
    events: { bootId: "b2", events: [{ seq: 1, kind: "noop" }] },
  });
  await new Promise((r) => setTimeout(r, 10));

  assertEquals(sent, []);
  assertEquals(model.previews.has("m-1"), false);
});

Deno.test("in-flight sending messages survive loadHistory and openChat until ack or echo", async () => {
  const model = createModel();
  model.account = "u-me";
  model.signedIn = true;
  model.connected = true;
  const mutable = model as unknown as {
    chats: Array<Record<string, unknown>>;
    messages: Array<Record<string, unknown>>;
  };
  mutable.chats = [{ mid: "u-1", name: "Peer", unread: 0 }];
  const storageData = new Map<string, string>();
  const store = createDraftStore(model, {
    get length() {
      return storageData.size;
    },
    key: (i: number) => [...storageData.keys()][i] ?? null,
    getItem: (k: string) => storageData.get(k) ?? null,
    setItem: (k: string, v: string) => storageData.set(k, v),
    removeItem: (k: string) => storageData.delete(k),
  } as unknown as Storage);
  let resolveSend!: () => void;
  let resolveHist!: (rows: unknown[]) => void;
  const noop = () => {};
  const ctx: Record<string, unknown> = {
    model,
    t: (k: string) => k,
    ...store,
    command: (cmd: string) => {
      if (cmd === "send") {
        return new Promise<void>((resolve) => {
          resolveSend = resolve;
        });
      }
      if (cmd === "history") {
        return new Promise<unknown[]>((resolve) => {
          resolveHist = resolve;
        });
      }
      return Promise.resolve([]);
    },
    isTransportReady: () => true,
    waitConnected: () => Promise.resolve(true),
    canAutoRead: () => false,
    autoReadEnabled: () => false,
    isAtBottom: () => true,
    saveComposer: noop,
    clearComposer: noop,
    restoreComposer: noop,
    renderMessages: noop,
    renderChats: noop,
    renderActiveHeader: noop,
    renderSuggestions: noop,
    updateReply: noop,
    focusComposer: noop,
    clearComposerUi: noop,
    closeStickerPicker: noop,
    setMentionOpen: noop,
    updateMentionPicker: noop,
    hideChat: noop,
    showChat: noop,
    reportFocus: noop,
    displayError: noop,
    toast: noop,
    loadCachedHistory: () => Promise.resolve(null),
    saveCachedHistory: () => Promise.resolve(),
  };
  const chat = createChatController(ctx);
  ctx.reconcilePending = (c: string, rows: unknown[]) => {
    const remaining = reconcilePending(
      store.pendingFor(c),
      rows as Array<Record<string, unknown>>,
      model.account,
    );
    if (remaining !== store.pendingFor(c)) store.writePending(c, remaining);
  };
  const send = createSendController(ctx);

  chat.openChat("u-1");
  resolveHist([{ id: "old-1", from: "u-1", time: 1, text: "old" }]);
  await Promise.resolve();
  await Promise.resolve();

  send.submitText("in-flight");
  assertEquals(model.sending.size, 1);

  // A concurrent history reload without our echo must keep the sending row.
  const reload = chat.loadHistory("u-1", false, true);
  resolveHist([{ id: "old-1", from: "u-1", time: 1, text: "old" }]);
  await reload;
  assert(
    (model.messages as Array<Record<string, unknown>>).some((m) =>
      m.text === "in-flight"
    ),
  );

  // Switching away and reopening must also preserve the in-flight row.
  chat.openChat("u-2");
  resolveHist([]);
  await Promise.resolve();
  await Promise.resolve();
  chat.openChat("u-1");
  assert(
    (model.messages as Array<Record<string, unknown>>).some((m) =>
      m.text === "in-flight" && m.status === "sending"
    ),
  );

  resolveSend();
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(model.sending.size, 0);
});

Deno.test("HTTP bootstrap + WS reconnect closes tail gap with follow-up WS history", async () => {
  const model = createModel();
  model.signedIn = true;
  const wsCmds: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  let releaseHttp!: (res: Response) => void;
  const noop = () => {};
  const ctx: Record<string, unknown> = {
    model,
    t: (k: string) => k,
    command: (cmd: string, args: Record<string, unknown>) => {
      wsCmds.push({ cmd, args });
      if (cmd === "history") {
        return Promise.resolve([
          { id: "http-m2", chat: "c-g", from: "u-other", text: "http" },
          { id: "ws-m3", chat: "c-g", from: "u-other", text: "tail" },
        ]);
      }
      return Promise.resolve([]);
    },
    loadCachedSnapshot: () => Promise.resolve(null),
    saveCachedSnapshot: () => Promise.resolve(),
    loadCachedHistory: () => Promise.resolve(null),
    saveCachedHistory: () => Promise.resolve(),
    clearAccountCache: () => Promise.resolve(),
    clearAllLocalCache: () => Promise.resolve(),
    clearMediaCache: () => Promise.resolve(),
    canAutoRead: () => true,
    autoReadEnabled: () => true,
    renderLogin: noop,
    renderAccount: noop,
    renderNotices: noop,
    renderChats: noop,
    renderActiveHeader: noop,
    renderMessages: noop,
    renderSuggestions: noop,
    setLastAccount: noop,
    clearLastAccount: noop,
    saveComposer: noop,
    clearComposer: noop,
    restoreComposer: noop,
    showChat: noop,
    hideChat: noop,
    focusComposer: noop,
    reportFocus: noop,
    closeStickerPicker: noop,
    setMentionOpen: noop,
    updateMentionPicker: noop,
    reconcilePending: noop,
    flushSendQueue: noop,
    displayError: noop,
  };
  const state = createStateController(ctx, {
    fetchBootstrap: () =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            state: {
              bootId: "b-gap",
              login: { status: "ok" },
              me: { mid: "u-me", displayName: "Me" },
              chats: [{ mid: "c-g", name: "Group", unread: 1 }],
            },
          }),
          { status: 200 },
        ),
      ),
  });
  const chat = createChatController(ctx, {
    fetchHistory: () =>
      new Promise<Response>((r) => {
        releaseHttp = r;
      }),
  });
  ctx.closeChat = () => chat.closeChat();
  ctx.clearHistoryCache = () => chat.clearHistoryCache();
  ctx.loadHistory = (c: string, m: boolean, r?: boolean) =>
    chat.loadHistory(c, m, r);
  ctx.openChat = (c: string) => chat.openChat(c);

  await state.hydrateFromBootstrap();
  chat.openChat("c-g");
  await new Promise((r) => setTimeout(r, 5));

  // WS finishes connecting while HTTP /api/history is still in flight on the same boot.
  model.connected = true;
  model.everConnected = true;
  void chat.loadHistory("c-g", true, true);
  assertEquals(
    wsCmds.filter((w) => w.cmd === "history").length,
    0,
  );

  releaseHttp(
    new Response(
      JSON.stringify({
        ok: true,
        data: [{ id: "http-m2", chat: "c-g", from: "u-other", text: "http" }],
      }),
      { status: 200 },
    ),
  );
  await new Promise((r) => setTimeout(r, 20));
  assert(
    wsCmds.some((w) => w.cmd === "markRead" && w.args.upTo === "http-m2"),
  );
  assert(
    wsCmds.some((w) => w.cmd === "history" && w.args.chat === "c-g"),
  );
  assert(
    (model.messages as Array<Record<string, unknown>>).some((m) =>
      m.id === "ws-m3"
    ),
  );
});

Deno.test("quiet resync keeps connected UI while isTransportReady prevents immediate send and stickers", async () => {
  const model = createModel();
  model.account = "u-me";
  model.active = "u-1";
  (model as unknown as { state: Record<string, unknown> }).state = {
    login: { status: "ok" },
  };
  const sockets: Array<{
    readyState: number;
    send: () => void;
    close: () => void;
    addEventListener: (t: string, fn: (ev?: unknown) => void) => void;
    listeners: Record<string, Array<(ev?: unknown) => void>>;
  }> = [];
  let nextReadyState = 1;
  class FakeConnSocket {
    static OPEN = 1;
    readyState = nextReadyState;
    listeners: Record<string, Array<(ev?: unknown) => void>> = {};
    constructor() {
      sockets.push(this);
    }
    addEventListener(type: string, fn: (ev?: unknown) => void) {
      (this.listeners[type] ??= []).push(fn);
    }
    send() {}
    close() {
      this.readyState = 3;
    }
  }
  const fakeNow = 1000;
  const network = new EventTarget();
  const visibility = Object.assign(new EventTarget(), {
    visibilityState: "visible",
  });
  const conn = createConnection({
    model,
    url: "ws://localhost/api/ws",
    WebSocketClass: FakeConnSocket as unknown as Parameters<
      typeof createConnection
    >[0]["WebSocketClass"],
    now: () => fakeNow,
    probeTimeoutMs: 0,
    connectTimeoutMs: 5000,
    schedule: () => 1,
    cancel: () => {},
    setTimer: () => 2,
    clearTimer: () => {},
    network,
    visibility,
  });
  conn.start();
  sockets[0].listeners.open?.forEach((fn) => fn());
  sockets[0].listeners.message?.forEach((fn) =>
    fn({
      data: JSON.stringify({ web: "state", state: { updatedAt: fakeNow } }),
    })
  );
  assertEquals(conn.isTransportReady(), true);

  // Trigger quiet resync via a state-delta mismatch: model.connected stays true while replacement socket is CONNECTING.
  nextReadyState = 0;
  sockets[0].listeners.message?.forEach((fn) =>
    fn({ data: JSON.stringify({ web: "state-delta", generation: "mismatch" }) })
  );
  assertEquals(model.connected, true);
  assertEquals(conn.isTransportReady(), false);
  sockets[1].readyState = 1;
  sockets[1].listeners.open?.forEach((fn) => fn());
  assertEquals(conn.isTransportReady(), false, "open still needs its snapshot");
  await assertRejects(() => conn.command("send"), Error, "Disconnected");
  const ready = conn.waitConnected(0);

  const sent: string[] = [];
  const toasts: string[] = [];
  const storageData = new Map<string, string>();
  const store = createDraftStore(model, {
    get length() {
      return storageData.size;
    },
    key: (i: number) => [...storageData.keys()][i] ?? null,
    getItem: (k: string) => storageData.get(k) ?? null,
    setItem: (k: string, v: string) => storageData.set(k, v),
    removeItem: (k: string) => storageData.delete(k),
  } as unknown as Storage);
  const sendCtrl = createSendController({
    model,
    t: (k: string) => k,
    ...store,
    command: (cmd: string) => {
      sent.push(cmd);
      return Promise.resolve({});
    },
    isTransportReady: () => conn.isTransportReady(),
    waitConnected: () => Promise.resolve(false),
    renderMessages: () => {},
    renderChats: () => {},
    clearComposer: () => {},
    updateReply: () => {},
    setMentionOpen: () => {},
    saveComposer: () => {},
    focusComposer: () => {},
    displayError: () => {},
    toast: (m: string) => toasts.push(m),
    openFilePicker: () => {},
    reconcilePending: () => {},
  });
  sendCtrl.submitText("queued-during-resync");
  assertEquals(sent.length, 0);
  assertEquals(model.queued.size, 1);

  const stickerCtrl = createStickersController({
    model,
    t: (k: string) => k,
    command: (cmd: string) => {
      sent.push(cmd);
      return Promise.resolve({});
    },
    isTransportReady: () => conn.isTransportReady(),
    toast: (m: string) => toasts.push(m),
    showStickerLoading: () => {},
    renderStickers: () => {},
    showStickerError: () => {},
    closeStickerPicker: () => {},
    renderMessages: () => {},
    renderChats: () => {},
    optimistic: () => ({ requestId: "r1" }),
    sendOptimistic: () => {},
  });
  stickerCtrl.selectSticker("1", "10", "");
  assertEquals(sent.length, 0);
  assertEquals(toasts.includes("offlineAction"), true);
  sockets[1].listeners.message?.forEach((fn) =>
    fn({
      data: JSON.stringify({ web: "state", state: { updatedAt: fakeNow } }),
    })
  );
  assert(await ready);
  assert(conn.isTransportReady());
  conn.stop();
});

Deno.test("offline requestPreview defers cleanly, scroll markCurrentRead respects isAtBottom, and accountSwitch cleans uploads/sending", async () => {
  const baseModel = createModel();
  const model = {
    ...baseModel,
    account: "u-A",
    active: "c-1",
    everConnected: true,
    connected: false,
    messages: [{ id: "m-1", from: "u-2", text: "hi" }] as Array<
      Record<string, unknown>
    >,
    retryFile: null as Record<string, unknown> | null,
  };
  const deferred: string[] = [];
  const cmds: Array<{ cmd: string; args: Record<string, unknown> }> = [];
  const atBottom = false;
  const abortedChats: Array<string | undefined> = [];
  let composerReset = false;
  const noop = () => {};
  const ctx: Record<string, unknown> = {
    model,
    t: (k: string) => k,
    command: (cmd: string, args: Record<string, unknown>) => {
      cmds.push({ cmd, args });
      if (cmd === "preview") {
        return Promise.reject(
          Object.assign(new Error("offline"), { offline: true }),
        );
      }
      return Promise.resolve({});
    },
    deferPreview: (id: string) => deferred.push(id),
    updatePreviewRow: noop,
    visiblePreviewIds: () => new Set(),
    canAutoRead: () => true,
    isAtBottom: () => atBottom,
    loadCachedHistory: () => Promise.resolve(null),
    saveCachedHistory: () => Promise.resolve(),
    loadCachedSnapshot: () => Promise.resolve(null),
    saveCachedSnapshot: () => Promise.resolve(),
    clearOtherAccountCaches: () => Promise.resolve(false),
    clearAccountCache: () => Promise.resolve(),
    clearAllLocalCache: () => Promise.resolve(),
    clearMediaCache: () => Promise.resolve(),
    loadStorage: noop,
    setLastAccount: noop,
    clearLastAccount: noop,
    renderLogin: noop,
    renderAccount: noop,
    renderNotices: noop,
    renderChats: noop,
    renderActiveHeader: noop,
    renderMessages: noop,
    renderSuggestions: noop,
    saveComposer: noop,
    clearComposer: noop,
    restoreComposer: noop,
    showChat: noop,
    hideChat: noop,
    focusComposer: noop,
    reportFocus: noop,
    closeStickerPicker: noop,
    setMentionOpen: noop,
    updateMentionPicker: noop,
    reconcilePending: noop,
    flushSendQueue: noop,
    displayError: noop,
    forgetPending: noop,
    pendingFor: () => [],
    writePending: noop,
    abortUploads: (opts?: { chat?: string }) => abortedChats.push(opts?.chat),
    resetComposerSync: () => {
      composerReset = true;
    },
    removeChatCache: () => Promise.resolve(),
  };
  const chat = createChatController(ctx);
  const state = createStateController(ctx);
  ctx.closeChat = () => chat.closeChat();
  ctx.clearHistoryCache = () => chat.clearHistoryCache();
  ctx.loadHistory = (c: string, m: boolean, r?: boolean) =>
    chat.loadHistory(c, m, r);
  ctx.openChat = (c: string) => chat.openChat(c);
  ctx.applyEvent = (ev: unknown, r?: boolean) => state.applyEvent(ev, r);

  // Offline requestPreview defers without hitting RPC or poisoning model.previews.
  chat.requestPreview("m-1", "c-1");
  assertEquals(deferred, ["m-1"]);
  assertEquals(cmds.length, 0);
  assertEquals(model.previews.has("m-1"), false);

  // Reconnected: RPC rejects with { offline: true } -> no "" poison, defers again.
  model.connected = true;
  chat.requestPreview("m-1", "c-1", "/stale.jpg");
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(model.previews.has("m-1"), false);
  assertEquals(deferred.length, 2);

  // Scrolled up -> automatic markCurrentRead(false) skips; manual force sends.
  chat.markCurrentRead(false);
  assertEquals(cmds.some((c) => c.cmd === "markRead"), false);
  chat.markCurrentRead(true);
  assertEquals(
    cmds.some((c) => c.cmd === "markRead" && c.args.force === true),
    true,
  );

  // deleteChat aborts uploads for that chat, and accountSwitch clears sending/retryFile/files.
  model.sending.set("req-1", { chat: "c-1", account: "u-A", message: {} });
  model.retryFile = { chat: "c-1", requestId: "req-1" };
  model.files.set("req-1", new File(["a"], "a.txt"));
  state.onFrame({
    boot: "b1",
    event: { seq: 1, kind: "deleteChat", chat: "c-1" },
  });
  assertEquals(abortedChats, ["c-1"]);
  state.onFrame({
    web: "state",
    state: {
      bootId: "b1",
      login: { status: "ok" },
      me: { mid: "u-B", displayName: "B" },
      chats: [],
    },
  });
  assertEquals(model.sending.size, 0);
  assertEquals(model.retryFile, null);
  assertEquals(model.files.size, 0);
  assertEquals(composerReset, true);
  assertEquals(abortedChats, ["c-1", undefined]);
});

Deno.test("offline draft clear does not resurrect on draftsList, multi-tab unshared draft is protected, and @Bob @Bob mentions track caret bounds", async () => {
  const model = createModel();
  model.account = "me";
  model.active = "c-1";
  model.connected = false;
  const mutable = model as unknown as {
    mentions: Array<Record<string, unknown>>;
    mentionChoices: Array<Record<string, unknown>>;
  };
  let composerText = "initial";
  let composing = false;
  const storageData = new Map<string, string>();
  const store = createDraftStore(model, {
    get length() {
      return storageData.size;
    },
    key: (i: number) => [...storageData.keys()][i] ?? null,
    getItem: (k: string) => storageData.get(k) ?? null,
    setItem: (k: string, v: string) => storageData.set(k, v),
    removeItem: (k: string) => storageData.delete(k),
  } as unknown as Storage);
  const rpcOrder: string[] = [];
  const composer = createComposerController({
    model,
    t: (k: string) => k,
    ...store,
    readComposer: () => ({
      text: composerText,
      cursor: composerText.length,
      end: composerText.length,
      composing,
    }),
    writeComposer: (text: string) => {
      composerText = text;
    },
    replaceComposerRange: () => {},
    resizeComposer: () => {},
    updateReply: () => {},
    focusComposer: () => {},
    updateMentionPicker: () => {},
    setMentionVisibility: () => {},
    renderMentionChoices: () => {},
    renderSuggestions: () => {},
    toast: () => {},
    command: (cmd: string) => {
      rpcOrder.push(cmd);
      if (cmd === "draftsList") {
        return Promise.resolve({
          drafts: [
            { chat: "c-1", text: "stale-server-draft" },
            { chat: "c-2", text: "other-tab-target" },
          ],
          suggestions: [],
        });
      }
      return Promise.resolve({});
    },
  });

  // Seed shared draft on c-1, then clear it offline -> tombstone must flush draftClear before draftsList.
  const c1Draft = store.chatDraft("me", "c-1", true)!;
  c1Draft.text = "initial";
  c1Draft.fromShared = true;
  store.saveStorage("me", "c-1");
  composerText = "";
  composer.saveComposer();

  // Simulated other tab owns c-2 unshared draft in localStorage.
  storageData.set(
    "enil.web.draft.v2:me:c-2",
    JSON.stringify({ text: "tab2-unsynced", reply: null, fromShared: false }),
  );

  model.connected = true;
  const refreshed = await composer.refreshDaemonDrafts();
  assertEquals(refreshed, true);
  assertEquals(rpcOrder, ["draftClear", "draftsList"]);
  assertEquals(composerText, "");
  assertEquals(store.readStoredEditor("me", "c-2")?.text, "tab2-unsynced");

  // IME composing text is preserved when saveComposer receives { allowComposing: true }.
  composing = true;
  composerText = "中文組字";
  composer.saveComposer({ allowComposing: true });
  assertEquals(store.chatDraft("me", "c-1", false)?.text, "中文組字");
  composer.resetComposerSync();

  // @Bob @Bob caret-bounded mention editing + stale chooseMention guard.
  composing = false;
  model.active = "c-1";
  let boundText = "@Bob hi @Bob";
  let boundCursor = 8;
  const boundComposer = createComposerController({
    model,
    t: (k: string) => k,
    ...store,
    readComposer: () => ({
      text: boundText,
      cursor: boundCursor,
      end: boundCursor,
      composing: false,
    }),
    writeComposer: () => {},
    replaceComposerRange: () => {},
    resizeComposer: () => {},
    updateReply: () => {},
    focusComposer: () => {},
    updateMentionPicker: () => {},
    setMentionVisibility: () => {},
    renderMentionChoices: () => {},
    renderSuggestions: () => {},
    toast: () => {},
    command: () => Promise.resolve({}),
  });
  model.mentionText = "@Bob @Bob";
  mutable.mentions = [
    { start: 0, end: 4, label: "@Bob", mid: "u-bob" },
    { start: 5, end: 9, label: "@Bob", mid: "u-bob" },
  ];
  boundComposer.composerInput();
  assertEquals(model.mentions, [
    { start: 0, end: 4, label: "@Bob", mid: "u-bob" },
    { start: 8, end: 12, label: "@Bob", mid: "u-bob" },
  ]);

  // Stale mentionStart (no longer points at '@') closes picker safely without mutating.
  boundText = "hello";
  boundCursor = 5;
  model.mentionStart = 0;
  mutable.mentionChoices = [{ name: "Bob", mid: "u-bob" }];
  model.mentionOpen = true;
  boundComposer.chooseMention(0);
  assertEquals(model.mentionOpen, false);
  boundComposer.resetComposerSync();
});

Deno.test("isCompressiblePhoto rejects VP8L and alpha VP8X WebP while keeping lossy and opaque VP8X WebP", () => {
  const mkWebp = (chunk: string, flags = 0) => {
    const b = new Uint8Array(32);
    b.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
    b.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
    for (let i = 0; i < 4; i++) b[12 + i] = chunk.charCodeAt(i);
    b[20] = flags;
    return b;
  };
  assertEquals(isCompressiblePhoto(mkWebp("VP8 ")), true);
  assertEquals(isCompressiblePhoto(mkWebp("VP8X", 0x00)), true);
  assertEquals(isCompressiblePhoto(mkWebp("VP8X", 0x02)), false); // animated
  assertEquals(isCompressiblePhoto(mkWebp("VP8X", 0x10)), false); // alpha
  assertEquals(isCompressiblePhoto(mkWebp("VP8L")), false); // lossless
  assertEquals(
    shouldCompressPhoto("image", COMPRESS_MIN_BYTES + 1, mkWebp("VP8X", 0x10)),
    false,
  );
  assertEquals(
    shouldCompressPhoto("image", COMPRESS_MIN_BYTES + 1, mkWebp("VP8X", 0x00)),
    true,
  );
});

Deno.test("splitText stops before CJK punctuation, keeps balanced parens, and ignores nullish mentions", () => {
  const cjk = splitText("看這裡 https://example.com/a，謝謝！");
  assertEquals(cjk.map((s) => [s.text, s.url]), [
    ["看這裡 ", ""],
    ["https://example.com/a", "https://example.com/a"],
    ["，謝謝！", ""],
  ]);

  const wiki = splitText("https://en.wikipedia.org/wiki/Foo_(bar)");
  assertEquals(wiki, [{
    text: "https://en.wikipedia.org/wiki/Foo_(bar)",
    url: "https://en.wikipedia.org/wiki/Foo_(bar)",
    mention: false,
    mid: "",
    sticon: "",
  }]);

  const wrapped = splitText("(https://example.com/a).");
  assertEquals(wrapped.map((s) => [s.text, s.url]), [
    ["(", ""],
    ["https://example.com/a", "https://example.com/a"],
    [").", ""],
  ]);

  const safeMentions = splitText(
    "hi @Bob",
    [null, undefined, { start: 3, end: 7, mid: "u-bob" }] as unknown as [],
  );
  assertEquals(safeMentions, [
    { text: "hi ", url: "", mention: false, mid: "", sticon: "" },
    { text: "@Bob", url: "", mention: true, mid: "u-bob", sticon: "" },
  ]);
});

Deno.test("createTranslator guards prototype keys and wireErrorFormatter uses single-pass params", () => {
  const zh = createTranslator("zh-TW");
  assertEquals(zh("toString"), "toString");
  assertEquals(zh("constructor"), "constructor");
  assert(zh("sessionExpiredNotice").includes("重新登入"));

  const fmtZh = wireErrorFormatter("zh-TW");
  assertEquals(fmtZh("BAD_REQUEST", "bad request"), "請求格式錯誤");
  assertEquals(fmtZh("BAD_REQUEST_ID", "bad request id"), "請求 ID 格式錯誤");
  // Value containing "{max}" must not be re-expanded into a later placeholder.
  const fmtEn = wireErrorFormatter("en");
  assertEquals(
    fmtEn("CATEGORY_FULL", "", { name: "{max}", max: 100 }),
    "“{max}” already has 100 chats",
  );
});

Deno.test("composer keeps pendingSync tombstone while online draftClear is in flight", async () => {
  const model = createModel();
  model.account = "me";
  model.active = "c-1";
  model.connected = true;
  model.hydrated = false;
  const storageData = new Map<string, string>();
  const store = createDraftStore(model, {
    get length() {
      return storageData.size;
    },
    key: (i: number) => [...storageData.keys()][i] ?? null,
    getItem: (k: string) => storageData.get(k) ?? null,
    setItem: (k: string, v: string) => storageData.set(k, v),
    removeItem: (k: string) => storageData.delete(k),
  } as unknown as Storage);
  let composerText = "shared-before-clear";
  let resolveClear: (() => void) | null = null;
  let rejectClear: ((err: Error) => void) | null = null;
  let clearMode: "hold" | "resolve" = "hold";
  const rpcOrder: string[] = [];
  let serverDrafts = [{ chat: "c-1", text: "stale-list" }];
  const composer = createComposerController({
    model,
    t: (k: string) => k,
    ...store,
    readComposer: () => ({
      text: composerText,
      cursor: composerText.length,
      end: composerText.length,
      composing: false,
    }),
    writeComposer: (value: string) => {
      composerText = value;
    },
    replaceComposerRange: () => {},
    resizeComposer: () => {},
    updateReply: () => {},
    focusComposer: () => {},
    updateMentionPicker: () => {},
    setMentionVisibility: () => {},
    renderMentionChoices: () => {},
    renderSuggestions: () => {},
    toast: () => {},
    command: (cmd: string) => {
      rpcOrder.push(cmd);
      if (cmd === "draftClear") {
        if (clearMode === "resolve") {
          serverDrafts = [];
          return Promise.resolve({});
        }
        return new Promise<Record<string, unknown>>((resolve, reject) => {
          resolveClear = () => {
            serverDrafts = [];
            resolve({});
          };
          rejectClear = reject;
        });
      }
      if (cmd === "draftsList") {
        return Promise.resolve({ drafts: serverDrafts, suggestions: [] });
      }
      return Promise.resolve({});
    },
  });

  const draft = store.chatDraft("me", "c-1", true)!;
  draft.text = "shared-before-clear";
  draft.fromShared = true;
  store.saveStorage("me", "c-1");

  // 1. Clear while online and hold draftClear in flight: refreshDaemonDrafts
  // waits for the in-flight draftClear without sending a duplicate, so stale
  // draftsList cannot resurrect the cleared draft.
  composerText = "";
  composer.saveComposer();
  assertEquals(typeof resolveClear, "function");
  const refreshJob = composer.refreshDaemonDrafts();
  await new Promise((r) => setTimeout(r, 0));
  assertEquals(rpcOrder, ["draftClear"]);
  assertEquals(composerText, "");

  resolveClear!();
  assertEquals(await refreshJob, true);
  assertEquals(rpcOrder, ["draftClear", "draftsList"]);
  assertEquals(composerText, "");

  // 2. If online draftClear fails, the non-inFlight tombstone blocks even live
  // remote "set" until flush succeeds, after which a fresh remote draft applies.
  composer.applyDraftEvent({
    kind: "draft",
    chat: "c-1",
    draftAction: "set",
    draft: { chat: "c-1", text: "retry-clear" },
  });
  assertEquals(composerText, "retry-clear");
  composerText = "";
  resolveClear = null;
  rejectClear = null;
  composer.saveComposer();
  assertEquals(typeof rejectClear, "function");
  rejectClear!(new Error("offline blip"));
  await new Promise((r) => setTimeout(r, 0));

  composer.applyDraftEvent({
    kind: "draft",
    chat: "c-1",
    draftAction: "set",
    draft: { chat: "c-1", text: "stale-after-fail" },
  });
  assertEquals(composerText, "");

  clearMode = "resolve";
  assertEquals(await composer.refreshDaemonDrafts(), true);
  composer.applyDraftEvent({
    kind: "draft",
    chat: "c-1",
    draftAction: "set",
    draft: { chat: "c-1", text: "new-remote" },
  });
  assertEquals(composerText, "new-remote");
  composer.resetComposerSync();
});

Deno.test("composer preserves second edit during in-flight draftClear and deduplicates concurrent in-flight draftSet refreshes", async () => {
  const model = createModel();
  model.account = "me";
  model.active = "c-1";
  model.connected = true;
  model.hydrated = false;
  const storageData = new Map<string, string>();
  const store = createDraftStore(model, {
    get length() {
      return storageData.size;
    },
    key: (i: number) => [...storageData.keys()][i] ?? null,
    getItem: (k: string) => storageData.get(k) ?? null,
    setItem: (k: string, v: string) => storageData.set(k, v),
    removeItem: (k: string) => storageData.delete(k),
  } as unknown as Storage);
  let composerText = "initial";
  let resolveClear: (() => void) | null = null;
  let resolveSet: (() => void) | null = null;
  let rejectSet: ((err: Error) => void) | null = null;
  let setCount = 0;
  let clearCount = 0;
  const calls: Array<{ cmd: string; text?: string }> = [];
  const composer = createComposerController({
    model,
    t: (k: string) => k,
    ...store,
    readComposer: () => ({
      text: composerText,
      cursor: composerText.length,
      end: composerText.length,
      composing: false,
    }),
    writeComposer: (value: string) => {
      composerText = value;
    },
    replaceComposerRange: () => {},
    resizeComposer: () => {},
    updateReply: () => {},
    focusComposer: () => {},
    updateMentionPicker: () => {},
    setMentionVisibility: () => {},
    renderMentionChoices: () => {},
    renderSuggestions: () => {},
    toast: () => {},
    command: (cmd: string, args: Record<string, unknown>) => {
      calls.push({
        cmd,
        ...(typeof args.text === "string" ? { text: args.text } : {}),
      });
      if (cmd === "draftClear") {
        clearCount++;
        return new Promise<Record<string, unknown>>((resolve) => {
          resolveClear = () => resolve({});
        });
      }
      if (cmd === "draftSet") {
        setCount++;
        if (setCount === 1 || setCount === 2) {
          return new Promise<Record<string, unknown>>((resolve, reject) => {
            resolveSet = () => resolve({});
            rejectSet = reject;
          });
        }
        return Promise.resolve({});
      }
      if (cmd === "draftsList") {
        return Promise.resolve({ drafts: [], suggestions: [] });
      }
      return Promise.resolve({});
    },
  });

  // 1. Type second edit while online draftClear is still in flight.
  const d1 = store.chatDraft("me", "c-1", true)!;
  d1.text = "initial";
  d1.fromShared = true;
  store.saveStorage("me", "c-1");
  composerText = "";
  composer.saveComposer();
  assertEquals(clearCount, 1);

  composerText = "second edit";
  composer.saveComposer();
  resolveClear!();
  await new Promise((r) => setTimeout(r, 0));

  // Wait past debounce: second edit fires draftSet #1 and holds in flight.
  await new Promise((r) => setTimeout(r, 430));
  assertEquals(setCount, 1);
  assertEquals(typeof resolveSet, "function");

  // 2. Concurrent refreshDaemonDrafts() awaits the single in-flight draftSet.
  const r1 = composer.refreshDaemonDrafts();
  const r2 = composer.refreshDaemonDrafts();
  await new Promise((r) => setTimeout(r, 0));
  assertEquals(setCount, 1);

  // If that draftSet fails, pendingSync retries on next refreshDaemonDrafts().
  rejectSet!(new Error("transient failure"));
  assertEquals(await r1, false);
  assertEquals(await r2, true);
  assertEquals(composerText, "second edit");
  assertEquals(calls.filter((c) => c.cmd === "draftSet").length, 1);

  // Flush again now succeeds with draftSet #2 -> resolve and confirm settled.
  const r3 = composer.refreshDaemonDrafts();
  await new Promise((r) => setTimeout(r, 0));
  assertEquals(setCount, 2);
  resolveSet!();
  assertEquals(await r3, true);
  assertEquals(calls.filter((c) => c.cmd === "draftSet"), [
    { cmd: "draftSet", text: "second edit" },
    { cmd: "draftSet", text: "second edit" },
  ]);
  composer.resetComposerSync();
});

Deno.test("composer does not overwrite newer offline edit when earlier online draftClear rejects", async () => {
  const model = createModel();
  model.account = "me";
  model.active = "c-1";
  model.connected = true;
  model.hydrated = false;
  const storageData = new Map<string, string>();
  const store = createDraftStore(model, {
    get length() {
      return storageData.size;
    },
    key: (i: number) => [...storageData.keys()][i] ?? null,
    getItem: (k: string) => storageData.get(k) ?? null,
    setItem: (k: string, v: string) => storageData.set(k, v),
    removeItem: (k: string) => storageData.delete(k),
  } as unknown as Storage);
  let composerText = "initial";
  let rejectClear: ((err: Error) => void) | null = null;
  const rpcOrder: Array<{ cmd: string; text?: string }> = [];
  const composer = createComposerController({
    model,
    t: (k: string) => k,
    ...store,
    readComposer: () => ({
      text: composerText,
      cursor: composerText.length,
      end: composerText.length,
      composing: false,
    }),
    writeComposer: (value: string) => {
      composerText = value;
    },
    replaceComposerRange: () => {},
    resizeComposer: () => {},
    updateReply: () => {},
    focusComposer: () => {},
    updateMentionPicker: () => {},
    setMentionVisibility: () => {},
    renderMentionChoices: () => {},
    renderSuggestions: () => {},
    toast: () => {},
    command: (cmd: string, args: Record<string, unknown>) => {
      rpcOrder.push({
        cmd,
        ...(typeof args.text === "string" ? { text: args.text } : {}),
      });
      if (cmd === "draftClear") {
        return new Promise<Record<string, unknown>>((_resolve, reject) => {
          rejectClear = reject;
        });
      }
      if (cmd === "draftsList") {
        return Promise.resolve({ drafts: [], suggestions: [] });
      }
      return Promise.resolve({});
    },
  });

  const draft = store.chatDraft("me", "c-1", true)!;
  draft.text = "initial";
  draft.fromShared = true;
  store.saveStorage("me", "c-1");

  // Clear online (held in flight), disconnect, type offline edit, then let clear reject.
  composerText = "";
  composer.saveComposer();
  assertEquals(typeof rejectClear, "function");

  model.connected = false;
  composerText = "newer offline edit";
  composer.saveComposer();

  rejectClear!(new Error("disconnect"));
  await new Promise((r) => setTimeout(r, 0));

  model.connected = true;
  assertEquals(await composer.refreshDaemonDrafts(), true);
  assertEquals(composerText, "newer offline edit");
  assertEquals(rpcOrder, [
    { cmd: "draftClear" },
    { cmd: "draftSet", text: "newer offline edit" },
    { cmd: "draftsList" },
  ]);
  composer.resetComposerSync();
});

Deno.test("probeImageRetry retries 503 with jittered single probes, handles 404/exhaustion, and cancels timers on abort", async () => {
  // 1. 503 Retry-After: 1 -> 503 -> 200 OK issues 3 probes total, drains 200 body, and uses jittered delay.
  const calls: Array<{ url: string; cache?: RequestCache }> = [];
  const delays: number[] = [];
  let drained = false;
  let step = 0;
  const outcome1 = await probeImageRetry(
    "https://box.tail.ts.net/api/file?path=a&thumb=1",
    {
      maxRetries: 2,
      random: () => 0.5,
      schedule: (fn, ms) => {
        delays.push(ms);
        fn();
        return delays.length as unknown as ReturnType<typeof setTimeout>;
      },
      cancelSchedule: () => {},
      fetchImpl: (url: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(url), cache: init?.cache });
        step++;
        if (step < 3) {
          return Promise.resolve({
            ok: false,
            status: 503,
            headers: new Headers({ "retry-after": "1" }),
            body: { cancel: () => Promise.resolve() },
          } as unknown as Response);
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          arrayBuffer: () => {
            drained = true;
            return Promise.resolve(new ArrayBuffer(4));
          },
        } as unknown as Response);
      },
    },
  );
  assertEquals(outcome1, "ready");
  assertEquals(drained, true);
  assertEquals(delays, [1500, 1500]);
  assertEquals(calls, [
    { url: "https://box.tail.ts.net/api/file?path=a&thumb=1", cache: "reload" },
    { url: "https://box.tail.ts.net/api/file?path=a&thumb=1", cache: "reload" },
    { url: "https://box.tail.ts.net/api/file?path=a&thumb=1", cache: "reload" },
  ]);

  // 2. 404 cancels body and stops immediately without retries.
  let fetch404 = 0;
  let canceled404 = false;
  const outcome404 = await probeImageRetry(
    "https://box.tail.ts.net/api/file?path=missing",
    {
      maxRetries: 2,
      fetchImpl: () => {
        fetch404++;
        return Promise.resolve({
          ok: false,
          status: 404,
          headers: new Headers(),
          body: {
            cancel: () => {
              canceled404 = true;
              return Promise.resolve();
            },
          },
        } as unknown as Response);
      },
    },
  );
  assertEquals(outcome404, "not-found");
  assertEquals(fetch404, 1);
  assertEquals(canceled404, true);

  // 3. Aborting during backoff cancels pending scheduled timer cleanly.
  const ac = new AbortController();
  const canceledTimers: unknown[] = [];
  let pendingTimerFn: (() => void) | null = null;
  const abortPromise = probeImageRetry(
    "https://box.tail.ts.net/api/file?path=slow",
    {
      maxRetries: 2,
      signal: ac.signal,
      schedule: (fn) => {
        pendingTimerFn = fn;
        return 42 as unknown as ReturnType<typeof setTimeout>;
      },
      cancelSchedule: (id) => {
        canceledTimers.push(id);
      },
      fetchImpl: () =>
        Promise.resolve({
          ok: false,
          status: 503,
          headers: new Headers({ "retry-after": "2" }),
          body: { cancel: () => Promise.resolve() },
        } as unknown as Response),
    },
  );
  await new Promise((r) => setTimeout(r, 0));
  assertEquals(typeof pendingTimerFn, "function");
  ac.abort();
  assertEquals(await abortPromise, "aborted");
  assertEquals(canceledTimers, [42]);

  // 4. Exhausted 503 retries return "failed".
  let persistentCalls = 0;
  const exhausted = await probeImageRetry(
    "https://box.tail.ts.net/api/file?path=busy",
    {
      maxRetries: 2,
      schedule: (fn) => {
        fn();
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      cancelSchedule: () => {},
      fetchImpl: () => {
        persistentCalls++;
        return Promise.resolve({
          ok: false,
          status: 503,
          headers: new Headers({ "retry-after": "1" }),
          body: { cancel: () => Promise.resolve() },
        } as unknown as Response);
      },
    },
  );
  assertEquals(exhausted, "failed");
  assertEquals(persistentCalls, 3);

  // 5. 200 OK with non-image Content-Type cancels body and returns "failed" without arrayBuffer().
  let octetCanceled = false;
  let octetDrained = false;
  const nonImage = await probeImageRetry(
    "https://box.tail.ts.net/api/file?path=heic",
    {
      fetchImpl: () =>
        Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/octet-stream" }),
          body: {
            cancel: () => {
              octetCanceled = true;
              return Promise.resolve();
            },
          },
          arrayBuffer: () => {
            octetDrained = true;
            return Promise.resolve(new ArrayBuffer(4));
          },
        } as unknown as Response),
    },
  );
  assertEquals(nonImage, "failed");
  assertEquals(octetCanceled, true);
  assertEquals(octetDrained, false);

  // 6. 200 OK with image/jpeg drains arrayBuffer() and returns "ready".
  let imageDrained = false;
  const validImage = await probeImageRetry(
    "https://box.tail.ts.net/api/file?path=img.jpg",
    {
      fetchImpl: () =>
        Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "image/jpeg" }),
          arrayBuffer: () => {
            imageDrained = true;
            return Promise.resolve(new ArrayBuffer(8));
          },
        } as unknown as Response),
    },
  );
  assertEquals(validImage, "ready");
  assertEquals(imageDrained, true);

  // 7. Retry-After: 0 uses 250ms floor, not 1000ms.
  const zeroDelays: number[] = [];
  let zeroAttempt = 0;
  const zeroRetry = await probeImageRetry(
    "https://box.tail.ts.net/api/file?path=z",
    {
      maxRetries: 1,
      random: () => 0,
      schedule: (fn, ms) => {
        zeroDelays.push(ms);
        fn();
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      cancelSchedule: () => {},
      fetchImpl: () => {
        zeroAttempt++;
        if (zeroAttempt === 1) {
          return Promise.resolve({
            ok: false,
            status: 503,
            headers: new Headers({ "retry-after": "0" }),
            body: { cancel: () => Promise.resolve() },
          } as unknown as Response);
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "image/jpeg" }),
          arrayBuffer: () => Promise.resolve(new ArrayBuffer(2)),
        } as unknown as Response);
      },
    },
  );
  assertEquals(zeroRetry, "ready");
  assertEquals(zeroDelays, [250]);

  // 8. isAlive() === false returns "aborted" without fetching; HTTP 500 stops immediately.
  let abortedFetches = 0;
  assertEquals(
    await probeImageRetry("https://box.tail.ts.net/api/file?path=dead", {
      isAlive: () => false,
      fetchImpl: () => {
        abortedFetches++;
        return Promise.resolve(new Response(null, { status: 200 }));
      },
    }),
    "aborted",
  );
  assertEquals(abortedFetches, 0);

  let serverErrCalls = 0;
  let serverErrCanceled = false;
  assertEquals(
    await probeImageRetry("https://box.tail.ts.net/api/file?path=err", {
      fetchImpl: () => {
        serverErrCalls++;
        return Promise.resolve({
          ok: false,
          status: 500,
          headers: new Headers(),
          body: {
            cancel: () => {
              serverErrCanceled = true;
              return Promise.resolve();
            },
          },
        } as unknown as Response);
      },
    }),
    "failed",
  );
  assertEquals(serverErrCalls, 1);
  assertEquals(serverErrCanceled, true);

  // 9. Synchronous schedule does not leave dangling abort listener on signal.
  const syncAc = new AbortController();
  let syncCancelCalled = false;
  assertEquals(
    await probeImageRetry("https://box.tail.ts.net/api/file?path=sync", {
      maxRetries: 1,
      signal: syncAc.signal,
      schedule: (fn) => {
        fn();
        return 7 as unknown as ReturnType<typeof setTimeout>;
      },
      cancelSchedule: () => {
        syncCancelCalled = true;
      },
      fetchImpl: (() => {
        let n = 0;
        return () => {
          n++;
          if (n === 1) {
            return Promise.resolve({
              ok: false,
              status: 503,
              headers: new Headers({ "retry-after": "1" }),
              body: { cancel: () => Promise.resolve() },
            } as unknown as Response);
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            headers: new Headers({ "content-type": "image/png" }),
            arrayBuffer: () => Promise.resolve(new ArrayBuffer(1)),
          } as unknown as Response);
        };
      })(),
    }),
    "ready",
  );
  syncAc.abort();
  assertEquals(syncCancelCalled, false);
});

Deno.test("createMediaView wires preview 404/unobserve abort and lightbox error/retry/close lifecycle", async () => {
  const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const origIO = Object.getOwnPropertyDescriptor(
    globalThis,
    "IntersectionObserver",
  );
  const origFetch = globalThis.fetch;

  type MockEl = EventTarget & {
    id: string;
    hidden: boolean;
    disabled: boolean;
    open: boolean;
    textContent: string;
    isConnected: boolean;
    className: string;
    src: string;
    alt: string;
    loading: string;
    decoding: string;
    dataset: Record<string, string>;
    attributes: Map<string, string>;
    children: MockEl[];
    srcRemovals: number;
    srcAssignments: string[];
    classList: {
      toggle: () => void;
      add: () => void;
      remove: () => void;
      contains: () => boolean;
    };
    setAttribute: (k: string, v: string) => void;
    getAttribute: (k: string) => string | null;
    removeAttribute: (k: string) => void;
    append: (...nodes: MockEl[]) => void;
    replaceChildren: (...nodes: MockEl[]) => void;
    querySelectorAll: (sel: string) => MockEl[];
    closest: () => MockEl | null;
    getBoundingClientRect: () => {
      left: number;
      top: number;
      width: number;
      height: number;
      right: number;
      bottom: number;
    };
    focusCalls: number;
    contains: (node: unknown) => boolean;
    focus: () => void;
    showModal: () => void;
    close: () => void;
    style: Record<string, string>;
  };

  const makeMockEl = (tagOrId: string): MockEl => {
    const attrs = new Map<string, string>();
    const el = new EventTarget() as MockEl;
    el.id = tagOrId;
    el.hidden = true;
    el.disabled = false;
    el.open = false;
    el.textContent = "";
    el.isConnected = true;
    el.className = "";
    el.loading = "";
    el.decoding = "";
    el.dataset = {};
    el.attributes = attrs;
    el.children = [];
    el.style = {};
    el.srcRemovals = 0;
    el.srcAssignments = [];
    let srcVal = "";
    Object.defineProperty(el, "src", {
      get: () => srcVal,
      set: (v: string) => {
        srcVal = String(v);
        attrs.set("src", srcVal);
        el.srcAssignments.push(srcVal);
      },
    });
    el.classList = {
      toggle: () => {},
      add: () => {},
      remove: () => {},
      contains: () => false,
    };
    el.setAttribute = (k: string, v: string) => {
      attrs.set(k, v);
    };
    el.getAttribute = (k: string) => attrs.get(k) ?? null;
    el.removeAttribute = (k: string) => {
      attrs.delete(k);
      if (k === "src") {
        srcVal = "";
        el.srcRemovals++;
      }
    };
    el.append = (...nodes: MockEl[]) => {
      el.children.push(...nodes);
    };
    el.replaceChildren = (...nodes: MockEl[]) => {
      el.children = [...nodes];
    };
    el.querySelectorAll = (sel: string) => {
      const wantImg = sel.includes("img");
      const out: MockEl[] = [];
      const walk = (n: MockEl) => {
        for (const c of n.children) {
          if (
            wantImg && (c.id === "img" || c.className.includes("media-image"))
          ) {
            out.push(c);
          }
          walk(c);
        }
      };
      walk(el);
      return out;
    };
    el.closest = () => null;
    el.getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      width: 100,
      height: 100,
      right: 100,
      bottom: 100,
    });
    el.focusCalls = 0;
    el.focus = () => {
      el.focusCalls++;
    };
    el.contains = (node: unknown) =>
      node === el || el.children.some((c) => c.contains(node));
    el.showModal = () => {
      el.open = true;
    };
    el.close = () => {
      el.open = false;
      el.dispatchEvent(new Event("close"));
    };
    return el;
  };

  const elements = new Map<string, MockEl>();
  const getEl = (id: string) => {
    if (!elements.has(id)) elements.set(id, makeMockEl(id));
    return elements.get(id)!;
  };
  const docMock = Object.assign(new EventTarget(), {
    activeElement: null as MockEl | null,
    body: makeMockEl("body"),
    documentElement: makeMockEl("html"),
    getElementById: getEl,
    createElement: (tag: string) => makeMockEl(tag),
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: docMock,
  });
  Object.defineProperty(globalThis, "IntersectionObserver", {
    configurable: true,
    value: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  });

  const model = createModel();
  model.account = "me";
  model.active = "c-1";
  const requestedPreviews: Array<{ id: string; chat: string; path: string }> =
    [];
  let fetchMode:
    | "404"
    | "503-hang"
    | "503-then-200"
    | "200-octet"
    | "200-image" = "404";
  const observedSignals: AbortSignal[] = [];
  const pending503Resolvers: Array<(res: Response) => void> = [];
  let seqCount = 0;
  let fetchCalls = 0;
  let imageReads = 0;

  const waitUntil = async (
    pred: () => boolean,
    label: string,
    timeoutMs = 1500,
  ) => {
    const deadline = Date.now() + timeoutMs;
    while (!pred() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await new Promise((r) => setTimeout(r, 0));
    assertEquals(pred(), true, label);
  };

  globalThis.fetch = ((_url: RequestInfo | URL, init?: RequestInit) => {
    fetchCalls++;
    if (init?.signal) observedSignals.push(init.signal);
    if (fetchMode === "404") {
      return Promise.resolve({
        ok: false,
        status: 404,
        headers: new Headers(),
        body: { cancel: () => Promise.resolve() },
      } as unknown as Response);
    }
    if (fetchMode === "503-hang") {
      return new Promise<Response>((resolve) => {
        pending503Resolvers.push(resolve);
      });
    }
    if (fetchMode === "200-octet") {
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "application/octet-stream" }),
        body: { cancel: () => Promise.resolve() },
      } as unknown as Response);
    }
    if (fetchMode === "200-image") {
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "image/jpeg" }),
        arrayBuffer: () => {
          imageReads++;
          return Promise.resolve(new ArrayBuffer(2));
        },
      } as unknown as Response);
    }
    seqCount++;
    if (seqCount === 1) {
      return Promise.resolve({
        ok: false,
        status: 503,
        headers: new Headers({ "retry-after": "0" }),
        body: { cancel: () => Promise.resolve() },
      } as unknown as Response);
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "image/jpeg" }),
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(2)),
    } as unknown as Response);
  }) as typeof fetch;

  try {
    const view = createMediaView({
      model,
      t: (k: string) => k,
      displayError: () => {},
      command: () => Promise.resolve({}),
      clearImageCache: () => {},
      downloadFailed: () => {},
      mediaUrl: () => "",
      requestPreview: (id: string, chat: string, path: string) => {
        requestedPreviews.push({ id, chat, path });
      },
    });

    // 1. Preview 404 calls ctx.requestPreview(id, chat, path).
    const row1 = makeMockEl("div");
    view.addMedia(row1, {
      id: "m-404",
      contentType: "IMAGE",
      mediaPath: "/media/m404.jpg",
      previewable: true,
      mediaState: "ok",
    }, "c-1");
    const img404 = row1.querySelectorAll("img.media-image")[0];
    assertEquals(Boolean(img404), true);
    img404.dispatchEvent(new Event("error"));
    await waitUntil(
      () => requestedPreviews.length === 1,
      "preview 404 triggers requestPreview",
    );
    assertEquals(requestedPreviews, [
      { id: "m-404", chat: "c-1", path: "/media/m404.jpg" },
    ]);

    // 2. Preview 503 in-flight probe is aborted cleanly when unobservePreviews(row) runs.
    fetchMode = "503-hang";
    const row2 = makeMockEl("div");
    view.addMedia(row2, {
      id: "m-abort",
      contentType: "IMAGE",
      mediaPath: "/media/abort.jpg",
      previewable: true,
      mediaState: "ok",
    }, "c-1");
    const imgAbort = row2.querySelectorAll("img.media-image")[0];
    imgAbort.dispatchEvent(new Event("error"));
    await new Promise((r) => setTimeout(r, 0));
    const abortSignal = observedSignals.at(-1)!;
    assertEquals(abortSignal.aborted, false);
    view.unobservePreviews(row2);
    assertEquals(abortSignal.aborted, true);
    pending503Resolvers.shift()?.({
      ok: false,
      status: 500,
      headers: new Headers(),
      body: { cancel: () => Promise.resolve() },
    } as unknown as Response);
    await new Promise((r) => setTimeout(r, 0));

    // 3. Lightbox error hides #lightbox-error during 503 retry, reloads on 200 image/jpeg,
    // and shows #lightbox-error on terminal non-image 200; close() aborts active probe.
    fetchMode = "503-then-200";
    seqCount = 0;
    const msgLb = {
      id: "m-lb",
      contentType: "IMAGE",
      hasMedia: true,
      mediaPath: "/media/lb.jpg",
      previewable: true,
      mediaState: "ok",
    };
    const msgLb2 = {
      id: "m-lb2",
      contentType: "IMAGE",
      hasMedia: true,
      mediaPath: "/media/lb2.heic",
      previewable: true,
      mediaState: "ok",
    };
    const msgLb3 = {
      id: "m-lb3",
      contentType: "IMAGE",
      hasMedia: true,
      mediaPath: "/media/lb3.jpg",
      previewable: true,
      mediaState: "ok",
    };
    model.messages = [
      msgLb,
      msgLb2,
      msgLb3,
    ] as unknown as typeof model.messages;
    const row3 = makeMockEl("div");
    view.addMedia(row3, msgLb, "c-1");
    const lbThumb = row3.querySelectorAll("img.media-image")[0];
    lbThumb.dispatchEvent(new Event("click"));
    const lightboxError = getEl("lightbox-error");
    const lightboxImg = getEl("lightbox-image");
    assertEquals(getEl("lightbox").open, true);
    assertEquals(lightboxError.hidden, true);
    const lbSrcBefore = lightboxImg.src;
    const lbRemovalsBefore = lightboxImg.srcRemovals;
    const lbAssignsBefore = lightboxImg.srcAssignments.length;
    lightboxImg.dispatchEvent(new Event("error"));
    // Remains hidden while 503 retry probe is pending.
    assertEquals(lightboxError.hidden, true);
    await waitUntil(
      () =>
        seqCount === 2 &&
        lightboxImg.srcRemovals === lbRemovalsBefore + 1 &&
        lightboxImg.srcAssignments.length === lbAssignsBefore + 1,
      "lightbox 503->200 resets src and reloads image",
    );
    assertEquals(seqCount, 2);
    assertEquals(lightboxImg.src, lbSrcBefore);
    assertEquals(lightboxImg.srcAssignments.at(-1), lbSrcBefore);
    assertEquals(lightboxError.hidden, true);

    // Repeat with non-image 200: lightbox error turns visible once probe fails.
    fetchMode = "200-octet";
    const row4 = makeMockEl("div");
    view.addMedia(row4, msgLb2, "c-1");
    row4.querySelectorAll("img.media-image")[0].dispatchEvent(
      new Event("click"),
    );
    const octetRemovalsBefore = lightboxImg.srcRemovals;
    lightboxImg.dispatchEvent(new Event("error"));
    await waitUntil(
      () => lightboxError.hidden === false,
      "lightbox 200-octet shows error",
    );
    assertEquals(lightboxError.hidden, false);
    assertEquals(lightboxImg.srcRemovals, octetRemovalsBefore);

    // Lightbox close aborts active probe.
    fetchMode = "503-hang";
    const row5 = makeMockEl("div");
    view.addMedia(row5, msgLb3, "c-1");
    row5.querySelectorAll("img.media-image")[0].dispatchEvent(
      new Event("click"),
    );
    lightboxImg.dispatchEvent(new Event("error"));
    await waitUntil(
      () => pending503Resolvers.length > 0,
      "lightbox 503-hang registers pending fetch",
    );
    const lbSignal = observedSignals.at(-1)!;
    assertEquals(lbSignal.aborted, false);
    getEl("lightbox").close();
    assertEquals(lbSignal.aborted, true);
    pending503Resolvers.shift()?.({
      ok: false,
      status: 500,
      headers: new Headers(),
      body: { cancel: () => Promise.resolve() },
    } as unknown as Response);
    await new Promise((r) => setTimeout(r, 0));

    // 4. Preview maxRetries = 0 terminal paths after 200 reload:
    // (a) corrupt 200 image/jpeg reloads once, second error stops without looping.
    fetchMode = "200-image";
    const reqCountBeforeCorrupt = requestedPreviews.length;
    const rowCorrupt = makeMockEl("div");
    view.addMedia(rowCorrupt, {
      id: "m-corrupt",
      contentType: "IMAGE",
      mediaPath: "/media/corrupt.jpg",
      previewable: true,
      mediaState: "ok",
    }, "c-1");
    const imgCorrupt = rowCorrupt.querySelectorAll("img.media-image")[0];
    const corruptSrc = imgCorrupt.src;
    const corruptAssignsBefore = imgCorrupt.srcAssignments.length;
    imgCorrupt.dispatchEvent(new Event("error"));
    await waitUntil(
      () =>
        imgCorrupt.srcRemovals === 1 &&
        imgCorrupt.srcAssignments.length === corruptAssignsBefore + 1,
      "corrupt preview reloads once",
    );
    assertEquals(imgCorrupt.srcAssignments.at(-1), corruptSrc);
    const readsBeforeSecondError = imageReads;
    const callsBeforeSecondError = fetchCalls;
    imgCorrupt.dispatchEvent(new Event("error"));
    await waitUntil(
      () =>
        fetchCalls === callsBeforeSecondError + 1 &&
        imageReads === readsBeforeSecondError + 1,
      "corrupt preview second error completes maxRetries=0 probe",
    );
    assertEquals(imgCorrupt.srcRemovals, 1);
    assertEquals(imgCorrupt.srcAssignments.length, corruptAssignsBefore + 1);
    assertEquals(requestedPreviews.length, reqCountBeforeCorrupt);
    imgCorrupt.dispatchEvent(new Event("error"));
    await new Promise((r) => setTimeout(r, 0));
    assertEquals(fetchCalls, callsBeforeSecondError + 1);

    // (b) 200 image/jpeg reload followed by 404 eviction triggers ctx.requestPreview.
    const rowEvict = makeMockEl("div");
    view.addMedia(rowEvict, {
      id: "m-evict",
      contentType: "IMAGE",
      mediaPath: "/media/evict.jpg",
      previewable: true,
      mediaState: "ok",
    }, "c-1");
    const imgEvict = rowEvict.querySelectorAll("img.media-image")[0];
    const evictAssignsBefore = imgEvict.srcAssignments.length;
    imgEvict.dispatchEvent(new Event("error"));
    await waitUntil(
      () =>
        imgEvict.srcRemovals === 1 &&
        imgEvict.srcAssignments.length === evictAssignsBefore + 1,
      "evictable preview reloads once before 404",
    );
    fetchMode = "404";
    imgEvict.dispatchEvent(new Event("error"));
    await waitUntil(
      () => requestedPreviews.length === reqCountBeforeCorrupt + 1,
      "evictable preview 404 on retry triggers requestPreview",
    );
    assertEquals(requestedPreviews.at(-1), {
      id: "m-evict",
      chat: "c-1",
      path: "/media/evict.jpg",
    });
    assertEquals(imgEvict.srcRemovals, 1);

    // 5. Lightbox close restores focus only if focus is still unset/body/inside lightbox.
    docMock.activeElement = lbThumb;
    lbThumb.dispatchEvent(new Event("click"));
    assertEquals(getEl("lightbox").open, true);
    const focusBefore = lbThumb.focusCalls;
    docMock.activeElement = docMock.body;
    getEl("lightbox").close();
    assertEquals(lbThumb.focusCalls, focusBefore + 1);

    docMock.activeElement = lbThumb;
    lbThumb.dispatchEvent(new Event("click"));
    assertEquals(getEl("lightbox").open, true);
    const otherInput = makeMockEl("message-input");
    docMock.activeElement = otherInput;
    getEl("lightbox").close();
    assertEquals(lbThumb.focusCalls, focusBefore + 1);
    docMock.activeElement = null;
    await new Promise((r) => setTimeout(r, 0));
  } finally {
    globalThis.fetch = origFetch;
    if (origDoc) Object.defineProperty(globalThis, "document", origDoc);
    else delete (globalThis as Record<string, unknown>).document;
    if (origIO) {
      Object.defineProperty(globalThis, "IntersectionObserver", origIO);
    } else {
      delete (globalThis as Record<string, unknown>).IntersectionObserver;
    }
  }
});

Deno.test("an unrelated redaction cannot establish the age of a newly cached chat", async () => {
  const idb = makeFakeIndexedDb(), markers = new MemoryStorage();
  const open = () =>
    createLocalCache("default", idb as never, markers as never);
  const a = open(), b = open();
  await a.saveCachedHistory("a", "other", [{ id: "old" }]);
  await b.loadCachedHistory("a", "other");
  for (let seq = 21; seq <= 1020; seq++) {
    await a.redactCachedHistory(
      "a",
      { kind: "unsend", chat: "other", messageId: String(seq), seq },
      "b",
      "s",
    );
  }
  await a.saveCachedHistory("a", "one", [{ id: "before-deletion" }]);
  await b.redactCachedHistory(
    "a",
    { kind: "deleteChat", chat: "one", seq: 20 },
    "b",
    "s",
  );
  assertEquals(await open().loadCachedHistory("a", "one"), null);
});

Deno.test("evicted deleteChat (>1000 redactions old) preserves revived cache and leading tab across revival timings", async () => {
  for (const writer of ["leader", "peer", "late"]) {
    const reviveAfterEviction = writer === "late";
    const idb = makeFakeIndexedDb();
    const markers = new MemoryStorage();
    const open = () =>
      createLocalCache("default", idb as never, markers as never);
    const a = open();
    const b = open();
    await a.saveCachedHistory("a", "one", [{ id: "old", text: "old" }]);
    await b.loadCachedHistory("a", "one");
    const deletion = { kind: "deleteChat", chat: "one", seq: 20 };
    if (writer === "peer") {
      const leader = open();
      await leader.loadCachedHistory("a", "one");
      await leader.redactCachedHistory("a", deletion, "b", "s");
    }
    await a.redactCachedHistory("a", deletion, "b", "s");
    if (!reviveAfterEviction) {
      await a.saveCachedHistory("a", "one", [{ id: "revived", text: "new" }]);
      await a.saveCachedHistory("a", "one", [
        { id: "revived", text: "new" },
        { id: "revived-2", text: "newer" },
      ]);
    }
    for (let seq = 21; seq <= 1020; seq++) {
      await a.redactCachedHistory(
        "a",
        { kind: "unsend", chat: "two", messageId: String(seq), seq },
        "b",
        "s",
      );
    }
    if (reviveAfterEviction) {
      await a.saveCachedHistory("a", "one", [
        { id: "revived", text: "new" },
        { id: "revived-2", text: "newer" },
      ]);
    }
    await b.redactCachedHistory("a", deletion, "b", "s");
    assertEquals(await open().loadCachedHistory("a", "one"), [
      { id: "revived", text: "new" },
      { id: "revived-2", text: "newer" },
    ]);
    await a.saveCachedHistory("a", "three", [{ id: "still-owner" }]);
    assertEquals(await open().loadCachedHistory("a", "three"), [{
      id: "still-owner",
    }]);
    await b.saveCachedHistory("a", "three", [{ id: "stale-overwrite" }]);
    assertEquals(await open().loadCachedHistory("a", "three"), [{
      id: "still-owner",
    }]);
  }
});

Deno.test("evicted deleteChat from an unobserved lagging tab preserves revived cache and fences that tab", async () => {
  const idb = makeFakeIndexedDb();
  const markers = new MemoryStorage();
  const open = () =>
    createLocalCache("default", idb as never, markers as never);
  const a = open();
  const unseen = open();
  await a.saveCachedHistory("a", "one", [{ id: "old" }]);
  const deletion = { kind: "deleteChat", chat: "one", seq: 20 };
  await a.redactCachedHistory("a", deletion, "b", "s");
  await a.saveCachedHistory("a", "one", [{ id: "revived" }]);
  for (let seq = 21; seq <= 1020; seq++) {
    await a.redactCachedHistory(
      "a",
      { kind: "unsend", chat: "two", messageId: String(seq), seq },
      "b",
      "s",
    );
  }
  await unseen.redactCachedHistory("a", deletion, "b", "s");
  assertEquals(await open().loadCachedHistory("a", "one"), [{ id: "revived" }]);
  await unseen.saveCachedHistory("a", "one", [{ id: "stale" }]);
  assertEquals(await open().loadCachedHistory("a", "one"), [{ id: "revived" }]);
  await a.saveCachedHistory("a", "two", [{ id: "owner-ok" }]);
  assertEquals(await open().loadCachedHistory("a", "two"), [{
    id: "owner-ok",
  }]);
});

Deno.test("evicted deleteChat still deletes un-proven, pre-delete, mismatched-scope or unpositioned rows", async () => {
  // 1. Pre-deleteChat row updated later (hydrated append) must still be deleted.
  {
    const idb = makeFakeIndexedDb();
    const markers = new MemoryStorage();
    const open = () =>
      createLocalCache("default", idb as never, markers as never);
    const a = open();
    const b = open();
    await a.saveCachedHistory("a", "one", [{ id: "secret" }]);
    await b.loadCachedHistory("a", "one");
    for (let seq = 21; seq <= 1020; seq++) {
      await a.redactCachedHistory(
        "a",
        { kind: "unsend", chat: "two", messageId: String(seq), seq },
        "b",
        "s",
      );
    }
    await a.saveCachedHistory("a", "one", [{ id: "secret" }, { id: "later" }]);
    await b.redactCachedHistory(
      "a",
      { kind: "deleteChat", chat: "one", seq: 20 },
      "b",
      "s",
    );
    assertEquals(await open().loadCachedHistory("a", "one"), null);
  }

  // 2. Missed second deleteChat (seq 25) after revival at seq 20 must still delete.
  {
    const idb = makeFakeIndexedDb();
    const markers = new MemoryStorage();
    const open = () =>
      createLocalCache("default", idb as never, markers as never);
    const a = open();
    const b = open();
    await a.saveCachedHistory("a", "one", [{ id: "m1" }]);
    await b.loadCachedHistory("a", "one");
    await a.redactCachedHistory(
      "a",
      { kind: "deleteChat", chat: "one", seq: 20 },
      "b",
      "s",
    );
    await a.saveCachedHistory("a", "one", [{ id: "m2-should-delete" }]);
    for (let seq = 26; seq <= 1025; seq++) {
      await a.redactCachedHistory(
        "a",
        { kind: "unsend", chat: "two", messageId: String(seq), seq },
        "b",
        "s",
      );
    }
    await b.redactCachedHistory(
      "a",
      { kind: "deleteChat", chat: "one", seq: 25 },
      "b",
      "s",
    );
    assertEquals(await open().loadCachedHistory("a", "one"), null);
  }

  // 3. Different live-only boot or missing position must still delete.
  for (const [boot, stream] of [["b2", ""], ["", ""]]) {
    const idb = makeFakeIndexedDb();
    const markers = new MemoryStorage();
    const open = () =>
      createLocalCache("default", idb as never, markers as never);
    const a = open();
    const b = open();
    await a.saveCachedHistory("a", "one", [{ id: "old" }]);
    await b.loadCachedHistory("a", "one");
    await a.redactCachedHistory(
      "a",
      { kind: "deleteChat", chat: "one", seq: 20 },
      "b1",
      "",
    );
    await a.saveCachedHistory("a", "one", [{ id: "revived" }]);
    for (let seq = 21; seq <= 1020; seq++) {
      await a.redactCachedHistory(
        "a",
        { kind: "unsend", chat: "two", messageId: String(seq), seq },
        "b1",
        "",
      );
    }
    await b.redactCachedHistory(
      "a",
      { kind: "deleteChat", chat: "one", seq: 20 },
      boot,
      stream,
    );
    assertEquals(await open().loadCachedHistory("a", "one"), null);
  }
});

Deno.test("clearCachedHistories gap position establishes floor for older evicted deleteChat but not newer missed ones", async () => {
  for (
    const [delSeq, firstRedaction, expected] of [
      [5, 11, [{ id: "post-gap" }]],
      [11, 12, null],
    ] as const
  ) {
    const idb = makeFakeIndexedDb();
    const markers = new MemoryStorage();
    const open = () =>
      createLocalCache("default", idb as never, markers as never);
    const a = open();
    const b = open();
    await a.saveCachedHistory("a", "one", [{ id: "pre-gap" }]);
    await b.loadCachedHistory("a", "one");
    await a.clearCachedHistories("a", { boot: "b", streamId: "s", seq: 10 });
    await a.saveCachedHistory("a", "one", [{ id: "post-gap" }]);
    for (let seq = firstRedaction; seq < firstRedaction + 1000; seq++) {
      await a.redactCachedHistory(
        "a",
        { kind: "unsend", chat: "two", messageId: String(seq), seq },
        "b",
        "s",
      );
    }
    await b.redactCachedHistory(
      "a",
      { kind: "deleteChat", chat: "one", seq: delSeq },
      "b",
      "s",
    );
    assertEquals(await open().loadCachedHistory("a", "one"), expected);
  }
});

Deno.test("unobserved tab cannot hijack ownership or resurrect deleted messages when redactions < 1000", async () => {
  const idb = makeFakeIndexedDb();
  const markers = new MemoryStorage();
  const open = () =>
    createLocalCache("default", idb as never, markers as never);
  const a = open();
  const unseen = open();
  const secret = [{ id: "m-secret", text: "sensitive" }];
  await a.saveCachedHistory("a", "secret", secret);
  await a.saveCachedHistory("a", "other", [{ id: "m-other", text: "x" }]);
  await a.redactCachedHistory(
    "a",
    { kind: "deleteMessage", chat: "secret", messageId: "m-secret", seq: 25 },
    "b",
    "s",
  );
  await unseen.redactCachedHistory(
    "a",
    { kind: "unsend", chat: "other", messageId: "m-20", seq: 20 },
    "b",
    "s",
  );
  await unseen.saveCachedHistory("a", "secret", secret);
  assertEquals(await open().loadCachedHistory("a", "secret"), null);
  await a.saveCachedHistory("a", "keep", [{ id: "still-leader" }]);
  assertEquals(await open().loadCachedHistory("a", "keep"), [{
    id: "still-leader",
  }]);
});

Deno.test("post-gap row floor protects fresh chats with 0 or 1 subsequent redactions", async () => {
  for (const extraRedactions of [0, 1]) {
    for (
      const [delSeq, expected] of [
        [5, [{ id: "post-gap" }]],
        [11, null],
      ] as const
    ) {
      const idb = makeFakeIndexedDb();
      const markers = new MemoryStorage();
      const open = () =>
        createLocalCache("default", idb as never, markers as never);
      const a = open();
      const b = open();
      await a.saveCachedHistory("a", "one", [{ id: "pre-gap" }]);
      await b.loadCachedHistory("a", "one");
      await a.clearCachedHistories("a", { boot: "b", streamId: "s", seq: 10 });
      await a.saveCachedHistory("a", "one", [{ id: "post-gap" }]);
      for (let i = 0; i < extraRedactions; i++) {
        await a.redactCachedHistory(
          "a",
          { kind: "unsend", chat: "two", messageId: String(i), seq: 12 + i },
          "b",
          "s",
        );
      }
      await b.redactCachedHistory(
        "a",
        { kind: "deleteChat", chat: "one", seq: delSeq },
        "b",
        "s",
      );
      assertEquals(await open().loadCachedHistory("a", "one"), expected);
      if (delSeq === 5) {
        await a.saveCachedHistory("a", "two", [{ id: "leader-ok" }]);
        assertEquals(await open().loadCachedHistory("a", "two"), [{
          id: "leader-ok",
        }]);
      }
    }
  }
});

Deno.test("out-of-order redactions before eviction do not let evicted deleteChat erase revived chats", async () => {
  const idb = makeFakeIndexedDb();
  const markers = new MemoryStorage();
  const open = () =>
    createLocalCache("default", idb as never, markers as never);
  const a = open();
  const b = open();
  const lagging = open();
  await a.saveCachedHistory("a", "one", [{ id: "old" }]);
  await a.saveCachedHistory("a", "other", [{ id: "m5", text: "keep" }]);
  await b.loadCachedHistory("a", "one");
  await lagging.loadCachedHistory("a", "one");
  await a.redactCachedHistory(
    "a",
    { kind: "deleteChat", chat: "one", seq: 20 },
    "b",
    "s",
  );
  await a.saveCachedHistory("a", "one", [{ id: "revived" }]);
  // Lagging tab appends an older seq (5) out of order after seq 20.
  await lagging.redactCachedHistory(
    "a",
    { kind: "unsend", chat: "other", messageId: "m5", seq: 5 },
    "b",
    "s",
  );
  const leader = open();
  await leader.loadCachedHistory("a", "one");
  for (let seq = 21; seq <= 1020; seq++) {
    await leader.redactCachedHistory(
      "a",
      { kind: "unsend", chat: "two", messageId: String(seq), seq },
      "b",
      "s",
    );
  }
  await b.redactCachedHistory(
    "a",
    { kind: "deleteChat", chat: "one", seq: 20 },
    "b",
    "s",
  );
  assertEquals(await open().loadCachedHistory("a", "one"), [{ id: "revived" }]);
  await leader.saveCachedHistory("a", "three", [{ id: "leader-ok" }]);
  assertEquals(await open().loadCachedHistory("a", "three"), [{
    id: "leader-ok",
  }]);
});

Deno.test("persisted gap watermark protects uncached chats across saveCachedHistory, stream rollover and log eviction", async () => {
  const idb = makeFakeIndexedDb();
  const markers = new MemoryStorage();
  const open = () =>
    createLocalCache("default", idb as never, markers as never);
  const leader = open();
  const lagging = open();
  await leader.saveCachedHistory("a", "chatA", [{ id: "pre" }]);
  await leader.saveCachedHistory("a", "chatB", [{ id: "preB" }]);
  await lagging.loadCachedHistory("a", "chatB");

  await leader.clearCachedHistories("a", {
    boot: "b1",
    streamId: "s1",
    seq: 10,
  });
  await leader.saveCachedHistory("a", "chatA", [{ id: "postA" }]);
  for (let seq = 1; seq <= 1005; seq++) {
    await leader.redactCachedHistory(
      "a",
      { kind: "unsend", chat: "chatC", messageId: String(seq), seq },
      "b2",
      "s2",
    );
  }

  // Lagging tab and fresh unobserved tab both replay pre-gap redactions against uncached chatB and post-gap chatA.
  const unobserved = open();
  await unobserved.redactCachedHistory(
    "a",
    { kind: "deleteMessage", chat: "chatB", messageId: "m1", seq: 8 },
    "b1",
    "s1",
  );
  await lagging.redactCachedHistory(
    "a",
    { kind: "unsend", chat: "chatA", messageId: "m2", seq: 7 },
    "b1",
    "s1",
  );
  await unobserved.saveCachedHistory("a", "chatA", [{ id: "hijack" }]);
  await leader.saveCachedHistory("a", "chatA", [{ id: "leader-wins" }]);
  assertEquals(await open().loadCachedHistory("a", "chatA"), [{
    id: "leader-wins",
  }]);
});

Deno.test("createDebugLog redacts client secrets, batches within byte limits, drops 413 payloads, and backs off without recursion", async () => {
  const origLoc = Object.getOwnPropertyDescriptor(globalThis, "location");
  const origFetch = globalThis.fetch;
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { pathname: "/" },
  });

  const calls: Array<{ url: string; entries: Array<Record<string, unknown>> }> =
    [];
  let mode: "ok" | "413" | "503" | "throw" = "ok";
  let replyLevel = "info";
  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const parsed = JSON.parse(String(init?.body ?? "{}")) as {
      entries?: Array<Record<string, unknown>>;
    };
    calls.push({ url: String(input), entries: parsed.entries ?? [] });
    if (mode === "throw") return Promise.reject(new TypeError("offline"));
    if (mode === "503") {
      return Promise.resolve(new Response(null, { status: 503 }));
    }
    if (mode === "413") {
      return Promise.resolve(new Response(null, { status: 413 }));
    }
    return Promise.resolve(
      new Response(
        JSON.stringify({ ok: true, data: { level: replyLevel } }),
        { status: 200 },
      ),
    );
  };

  const model = { signedIn: false };
  const dbg = createDebugLog({ model });
  try {
    // 1. Signed-out debug is skipped; info/warn stay local in ring and never invoke fetch.
    dbg.logDebug("boot", "skipped debug at info level");
    dbg.logWarn(
      "auth",
      "bad url https://box.test/?key=k1 Bearer tok2 u0123456789abcdef0123456789abcdef /home/frank/p",
      { profile: "default", token: "secret-x", message: "private" },
    );
    await dbg.flushDebugLogs();
    assertEquals(calls.length, 0);
    const local = dbg.localDebugEntries();
    assertEquals(local.length, 1);
    assertEquals(local[0].msg.includes("k1"), false);
    assertEquals(local[0].msg.includes("tok2"), false);
    assertEquals(
      local[0].msg.includes("u0123456789abcdef0123456789abcdef"),
      false,
    );
    assertEquals(local[0].msg.includes("/home/frank"), false);
    assertEquals(local[0].data, {
      profile: "default",
    });

    // 2. Signed-in batches & clears timer cleanly on explicit flush.
    model.signedIn = true;
    dbg.syncDebugLogLevel("debug", Date.now() + 60_000, "warn");
    dbg.logDebug("upload", "chunk trace", { sizeBytes: 512 });
    dbg.logInfo("ws", "connected");
    replyLevel = "warn";
    await dbg.flushDebugLogs();
    assertEquals(calls.length, 1);
    assertEquals(calls[0].url, "/api/logs");
    assertEquals(calls[0].entries.map((e) => e.scope), ["upload", "ws"]);
    // Adaptive level downgraded from debug -> warn drops subsequent debug entries
    // and clears temporary debugUntil.
    dbg.logDebug("upload", "should be dropped after server warn reply");
    await dbg.flushDebugLogs();
    assertEquals(calls.length, 1);

    // 3. Multi-entry batch > 24 KB splits cleanly into smaller requests.
    dbg.syncDebugLogLevel("info", null, "info");
    for (let i = 0; i < 12; i++) {
      dbg.logInfo("bulk", `bulk-${i}-${"中".repeat(280)}`, {
        profile: "中".repeat(135),
        logLevel: "中".repeat(135),
        reason: "中".repeat(135),
        terminal: "中".repeat(135),
        kind: "中".repeat(135),
        mime: "中".repeat(135),
        cmd: "中".repeat(135),
        errorClass: "中".repeat(135),
        code: "中".repeat(135),
        level: "中".repeat(135),
      });
    }
    await dbg.flushDebugLogs();
    assertEquals(calls.length > 2, true);
    for (const c of calls.slice(1)) {
      const bytes = new TextEncoder().encode(
        JSON.stringify({ entries: c.entries }),
      ).length;
      assertEquals(bytes <= 24_000 || c.entries.length === 1, true);
    }

    // 4. 413 drops unsendable batch cleanly without wedging queue.
    const before413 = calls.length;
    mode = "413";
    dbg.logWarn("bulk", "too big once");
    await dbg.flushDebugLogs();
    assertEquals(calls.length, before413 + 1);
    mode = "ok";
    await dbg.flushDebugLogs();
    assertEquals(calls.length, before413 + 1);

    // 5. 503 backs off and ignores extra flushes during backoff without logging recursively.
    const ringCountBeforeErr = dbg.localDebugEntries().length;
    mode = "503";
    dbg.logError("send", new Error("net error with secret token=abc"));
    await dbg.flushDebugLogs();
    const after503 = calls.length;
    await dbg.flushDebugLogs();
    assertEquals(calls.length, after503);
    assertEquals(dbg.localDebugEntries().length, ringCountBeforeErr + 1);
  } finally {
    model.signedIn = false;
    await dbg.flushDebugLogs();
    globalThis.fetch = origFetch;
    if (origLoc) Object.defineProperty(globalThis, "location", origLoc);
  }
});

Deno.test("createDebugLog redacts global errors, preserves queue items under concurrent overflow, retries automatically, and reverts TTL to baseLevel", async () => {
  const origLoc = Object.getOwnPropertyDescriptor(globalThis, "location");
  const origFetch = globalThis.fetch;
  const origDateNow = Date.now;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const listeners = new Map<string, Array<(ev: unknown) => void>>();
  const origAdd = globalThis.addEventListener;

  let fakeNow = 1_700_000_000_000;
  let nextTimerId = 1;
  const scheduled = new Map<number, { fn: () => void; delay: number }>();

  Date.now = () => fakeNow;
  globalThis.setTimeout = ((fn: () => void, delay = 0) => {
    const id = nextTimerId++;
    scheduled.set(id, { fn, delay });
    return id;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((id?: number) => {
    if (typeof id === "number") scheduled.delete(id);
  }) as unknown as typeof clearTimeout;
  globalThis.addEventListener = ((
    type: string,
    fn: (ev: unknown) => void,
  ) => {
    const arr = listeners.get(type) ?? [];
    arr.push(fn);
    listeners.set(type, arr);
  }) as unknown as typeof globalThis.addEventListener;
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { pathname: "/" },
  });

  const sentMsgs: string[] = [];
  let releaseFirst!: () => void;
  let holdFirst = false;
  let failNext = false;
  let serverLevel = "info";
  let refreshedConfig = 0;

  globalThis.fetch = (_input: RequestInfo | URL, init?: RequestInit) => {
    const parsed = JSON.parse(String(init?.body ?? "{}")) as {
      entries?: Array<{ msg: string }>;
    };
    const batchMsgs = (parsed.entries ?? []).map((e) => e.msg);
    if (holdFirst) {
      holdFirst = false;
      return new Promise<Response>((resolve) => {
        releaseFirst = () => {
          sentMsgs.push(...batchMsgs);
          resolve(
            new Response(
              JSON.stringify({
                ok: true,
                data: {
                  level: serverLevel,
                  baseLevel: serverLevel,
                  debugUntil: null,
                },
              }),
              { status: 200 },
            ),
          );
        };
      });
    }
    if (failNext) {
      failNext = false;
      return Promise.resolve(new Response(null, { status: 503 }));
    }
    sentMsgs.push(...batchMsgs);
    return Promise.resolve(
      new Response(
        JSON.stringify({
          ok: true,
          data: {
            level: serverLevel,
            baseLevel: serverLevel,
            debugUntil: null,
          },
        }),
        { status: 200 },
      ),
    );
  };

  try {
    const model = { signedIn: true };
    const dbg = createDebugLog({
      model,
      refreshDebugLogConfig: () => {
        refreshedConfig++;
      },
    });
    dbg.syncDebugLogLevel("debug", fakeNow + 60_000, "warn");

    // 1. Global error/unhandledrejection omit event.message, privateKey, Windows path (P1-2).
    for (const fn of listeners.get("error") ?? []) {
      fn({
        message: "raw privateKey=secret123 C:\\Users\\bob\\p.txt",
        error: Object.assign(
          new Error("leaked text C:\\Users\\bob\\p.txt"),
          { name: "TypeError", code: "E_FAIL" },
        ),
        lineno: 42,
        colno: 7,
      });
    }
    for (const fn of listeners.get("unhandledrejection") ?? []) {
      fn({ reason: "secret rejection C:\\Users\\alice\\x.key" });
    }
    const localAfterErr = dbg.localDebugEntries();
    assertEquals(
      JSON.stringify(localAfterErr).includes("secret123"),
      false,
    );
    assertEquals(
      JSON.stringify(localAfterErr).includes("alice"),
      false,
    );
    assertEquals(localAfterErr[0].msg, "Unhandled script error");
    assertEquals(localAfterErr[0].data, {
      errorClass: "TypeError",
      code: "E_FAIL",
      lineno: 42,
      colno: 7,
    });
    assertEquals(localAfterErr[1].msg, "Unhandled promise rejection");
    assertEquals(localAfterErr[1].data, { errorClass: "Error" });

    // Drain the immediate error flushes first.
    await dbg.flushDebugLogs();
    sentMsgs.length = 0;
    dbg.syncDebugLogLevel("info", null, "info");

    // 2. Pause 1st batch (1..20), push items 21..140 while in flight -> items 21..40 are NOT deleted (P2-8).
    holdFirst = true;
    for (let i = 1; i <= 20; i++) dbg.logInfo("q", `item-${i}`);
    const firstFlush = dbg.flushDebugLogs();
    for (let i = 21; i <= 140; i++) dbg.logInfo("q", `item-${i}`);
    releaseFirst();
    await firstFlush;
    await dbg.flushDebugLogs();
    assertEquals(sentMsgs.length, 140);
    assertEquals(sentMsgs[0], "item-1");
    assertEquals(sentMsgs[20], "item-21");
    assertEquals(sentMsgs[139], "item-140");

    // 3. Auto retry timer recovers queued record after 503 backoff without new events (P2-9).
    sentMsgs.length = 0;
    scheduled.clear();
    failNext = true;
    dbg.logInfo("retry", "after-503");
    await dbg.flushDebugLogs();
    assertEquals(sentMsgs.length, 0);
    assertEquals(scheduled.size, 1);
    const retryEntry = [...scheduled.values()][0];
    assertEquals(retryEntry.delay, 5_000);
    fakeNow += 5_001;
    retryEntry.fn();
    // Wait a microtask tick for the async flush invoked by retry timer.
    await Promise.resolve();
    await dbg.flushDebugLogs();
    assertEquals(sentMsgs, ["after-503"]);

    // 4. TTL expiry reverts activeLevel back to baseLevel ("warn") and triggers config refresh (P2-11).
    serverLevel = "warn";
    dbg.syncDebugLogLevel("debug", fakeNow + 10_000, "warn");
    fakeNow += 10_001;
    const beforeRefresh = refreshedConfig;
    dbg.logInfo("ttl", "info dropped under warn baseLevel");
    assertEquals(refreshedConfig, beforeRefresh + 1);
    await dbg.flushDebugLogs();
    assertEquals(sentMsgs.includes("info dropped under warn baseLevel"), false);

    // 5. Idle TTL expiry timer reverts UI/level without requiring pushEntry() (P2-I).
    scheduled.clear();
    dbg.syncDebugLogLevel("debug", fakeNow + 5_000, "warn");
    assertEquals(scheduled.size, 1);
    const expiryEntry = [...scheduled.values()][0];
    fakeNow += 5_060;
    expiryEntry.fn();
    assertEquals(refreshedConfig, beforeRefresh + 2);
    dbg.logInfo("ttl", "dropped by idle expiry timer");
    assertEquals(
      dbg.localDebugEntries().some((e) =>
        e.msg === "dropped by idle expiry timer"
      ),
      false,
    );

    // 6. Delayed ingest response with older configEpoch does not overwrite newer toggle change (P2-H).
    scheduled.clear();
    serverLevel = "info";
    dbg.syncDebugLogLevel("info", null, "info");
    holdFirst = true;
    dbg.logInfo("epoch", "first-under-info");
    const staleFlush = dbg.flushDebugLogs();
    dbg.debugLogConfigEpoch(true);
    dbg.syncDebugLogLevel("debug", fakeNow + 30_000, "info");
    releaseFirst();
    await staleFlush;
    dbg.logDebug("epoch", "kept-after-stale-ingest");
    assertEquals(
      dbg.localDebugEntries().some((e) => e.msg === "kept-after-stale-ingest"),
      true,
    );

    // 7. Browser clock ahead of server debugUntil must not trigger 1ms expiry refresh loop (P2-3).
    scheduled.clear();
    const beforeSkewRefresh = refreshedConfig;
    dbg.syncDebugLogLevel("debug", fakeNow - 3_000, "info");
    assertEquals(scheduled.size, 0);
    assertEquals(refreshedConfig, beforeSkewRefresh);
  } finally {
    Date.now = origDateNow;
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    globalThis.addEventListener = origAdd;
    globalThis.fetch = origFetch;
    if (origLoc) Object.defineProperty(globalThis, "location", origLoc);
  }
});

Deno.test("daemon and browser share identical privacy redaction parity across P1-A/B vectors", () => {
  const origLoc = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { pathname: "/" },
  });
  try {
    const dbg = createDebugLog({ model: { signedIn: false } });
    const dangerousStrings = [
      '{"token":"syntheticA","access_token":"syntheticB"}',
      "token=syntheticC",
      '"/home/demo/My Folder/private.pdf"',
      '"/home/O\'Brien/My Folder/report.pdf"',
      "'/home/My \"Doc\"/secret.pdf'",
      'open "/home/My \\"Doc\\"/escaped.pdf" next',
      'open "~/alice/My Folder/secret.pdf" next',
      "open '~/alice/secret.pdf' next",
      'open "file:///home/alice/My Folder/secret.pdf" next',
      'open "C:\\\\Users\\\\alice\\\\" after status=200',
      '"C:\\\\Users\\\\Demo User\\\\private.pdf"',
      "/data/demo/private.pdf",
      "file:///home/alice/fileurl.pdf",
      "https://user:pass@example.com/secret",
      "~/alice/tilde_secret",
      "text=Meet me, bring the documents",
      "text=meet at 12:30 tomorrow",
      "token=a,text=meet at 12:30 tomorrow",
      "token=a,Cookie: sid=private; other=two",
      'token=a,secret="top secret value"',
      'token=a;password="my pass"',
      'token=a,enil_web="cookie val"',
      'token=a,text="b",secret="top secret"',
      'Authorization: Bearer "syntheticAuth"',
      "ENIL_WEB_KEY=syntheticWebKey",
      "ENIL_REMOTE_KEY=syntheticRemoteKey",
      "url=https://example.test/a?foo=one&bar=two",
      "Cookie: session=one; other=two",
      'prefix {"text":"truncatedSecret\\',
    ];
    for (const s of dangerousStrings) {
      dbg.logWarn("u0123456789abcdef0123456789abcdef", s, {
        "co de": "secretCode",
        token: "secretTok",
        profile: "work",
      });
      const daemonText = sanitizeLogText(s);
      for (
        const leak of [
          "syntheticA",
          "syntheticB",
          "syntheticC",
          "syntheticAuth",
          "syntheticWebKey",
          "syntheticRemoteKey",
          "Folder",
          "O'Brien",
          "report.pdf",
          "secret.pdf",
          "escaped.pdf",
          "fileurl.pdf",
          "tilde_secret",
          "Demo User",
          "private.pdf",
          "documents",
          "12:30",
          "tomorrow",
          "bar=two",
          "session",
          "other=two",
          "private",
          "top secret",
          "my pass",
          "cookie val",
          "alice",
          "user:pass",
          "truncatedSecret",
        ]
      ) {
        assertEquals(daemonText.includes(leak), false, `daemon leaked ${leak}`);
      }
      assertEquals(sanitizeScope("u0123456789abcdef0123456789abcdef"), "mid");
      assertEquals(sanitizeScope("token=synthetic"), "token-redacted");
      assertEquals(
        sanitizeScope('"/home/O\'Brien/My Folder/report.pdf"'),
        "path",
      );
      assertEquals(
        sanitizeScope('"file:///home/alice/My Folder/secret.pdf"'),
        "path",
      );
      assertEquals(sanitizeScope("file:///home/alice/fileurl.pdf"), "path");
      assertEquals(sanitizeScope("~/alice/tilde_secret"), "path");
      assertEquals(
        sanitizeLogData({
          "co de": "secretCode",
          token: "secretTok",
          profile: "work",
        }),
        { profile: "work" },
      );
    }
    dbg.logWarn("token=synthetic", "scope-check");
    dbg.logWarn("file:///home/alice/fileurl.pdf", "scope-fileurl");
    dbg.logWarn("~/alice/tilde_secret", "scope-tilde");
    const browserEntries = dbg.localDebugEntries();
    assertEquals(browserEntries.length, dangerousStrings.length + 3);
    assertEquals(
      browserEntries[browserEntries.length - 3].scope,
      "token-redacted",
    );
    assertEquals(browserEntries[browserEntries.length - 2].scope, "path");
    assertEquals(browserEntries[browserEntries.length - 1].scope, "path");
    for (const rec of browserEntries.slice(0, dangerousStrings.length)) {
      assertEquals(rec.scope, "mid");
      assertEquals(rec.data, { profile: "work" });
      for (
        const leak of [
          "syntheticA",
          "syntheticB",
          "syntheticC",
          "syntheticAuth",
          "syntheticWebKey",
          "syntheticRemoteKey",
          "Folder",
          "O'Brien",
          "report.pdf",
          "secret.pdf",
          "escaped.pdf",
          "fileurl.pdf",
          "tilde_secret",
          "Demo User",
          "private.pdf",
          "documents",
          "12:30",
          "tomorrow",
          "bar=two",
          "session",
          "other=two",
          "private",
          "top secret",
          "my pass",
          "cookie val",
          "alice",
          "user:pass",
          "truncatedSecret",
        ]
      ) {
        assertEquals(rec.msg.includes(leak), false, `browser leaked ${leak}`);
      }
    }
  } finally {
    if (origLoc) Object.defineProperty(globalThis, "location", origLoc);
  }
});

Deno.test("createLogsView handles overlapping poll offline recovery (P2-G), export filter snapshot (P2-J), and stalled flush timeout (P2-K)", async () => {
  const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const origLoc = Object.getOwnPropertyDescriptor(globalThis, "location");
  const origFetch = globalThis.fetch;
  const origUrlCreate = URL.createObjectURL;
  const origUrlRevoke = URL.revokeObjectURL;

  const nodes = new Map<string, Record<string, unknown>>();
  let downloadedText = "";
  const makeNode = (id: string) => {
    const n = new EventTarget() as unknown as Record<string, unknown>;
    n.id = id;
    n.open = false;
    n.checked = id === "log-viewer-live";
    n.value = "";
    n.hidden = false;
    n.disabled = false;
    n.textContent = "";
    n.scrollHeight = 100;
    n.clientHeight = 100;
    n.scrollTop = 0;
    n.focus = () => {};
    n.showModal = () => {
      n.open = true;
    };
    n.close = () => {
      n.open = false;
    };
    n.append = (...items: unknown[]) => {
      if (!Array.isArray(n._children)) n._children = [];
      (n._children as unknown[]).push(...items);
    };
    n.replaceChildren = (...children: unknown[]) => {
      n._children = children;
    };
    return n;
  };
  for (
    const id of [
      "debug-log-toggle",
      "debug-log-hint",
      "debug-log-open",
      "debug-log-download",
      "log-viewer",
      "log-viewer-close",
      "log-viewer-query",
      "log-viewer-live",
      "log-viewer-refresh",
      "log-viewer-download",
      "log-viewer-status",
      "log-viewer-list",
    ]
  ) nodes.set(id, makeNode(id));

  const daemonRadio = Object.assign(makeNode("r-daemon"), {
    value: "daemon",
    checked: true,
  });
  const allRadio = Object.assign(makeNode("r-all"), {
    value: "all",
    checked: false,
  });
  const infoRadio = Object.assign(makeNode("r-info"), {
    value: "info",
    checked: true,
  });

  const docStub = Object.assign(new EventTarget(), {
    visibilityState: "visible",
    body: {
      append: () => {},
    },
    getElementById: (id: string) => {
      if (!nodes.has(id)) nodes.set(id, makeNode(id));
      return nodes.get(id)!;
    },
    querySelectorAll: (sel: string) => {
      if (sel.includes("log-source")) return [allRadio, daemonRadio];
      if (sel.includes("log-level")) return [infoRadio];
      return [];
    },
    createElement: (tag: string) => {
      const n = makeNode(tag);
      n.dataset = {};
      n.click = () => {};
      n.remove = () => {};
      n.append = () => {};
      return n;
    },
  });

  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: docStub,
  });
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { pathname: "/" },
  });
  URL.createObjectURL = (blob: Blob) => {
    void blob.text().then((t) => {
      downloadedText = t;
    });
    return "blob:test";
  };
  URL.revokeObjectURL = () => {};

  const requestUrls: string[] = [];
  let rejectExport!: () => void;
  let flushStalled = false;
  let epoch = 0;

  globalThis.fetch = (input: RequestInfo | URL) => {
    const u = String(input);
    requestUrls.push(u);
    if (u.startsWith("/api/logs/export")) {
      return new Promise<Response>((_res, rej) => {
        rejectExport = () => rej(new TypeError("offline export"));
      });
    }
    if (u.startsWith("/api/logs?")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            ok: true,
            data: {
              headSeq: 50,
              entries: [{
                seq: 50,
                ts: 1000,
                level: "info",
                source: "daemon",
                scope: "boot",
                msg: "remote-50",
              }],
            },
          }),
          { status: 200 },
        ),
      );
    }
    return Promise.resolve(
      new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 }),
    );
  };

  try {
    createLogsView({
      t: (k: string) => k,
      model: { signedIn: true },
      toast: () => {},
      syncDebugLogLevel: () => {},
      debugLogConfigEpoch: (b = false) => (b ? ++epoch : epoch),
      localDebugEntries: () => [
        {
          seq: 1,
          ts: 100,
          level: "info",
          source: "daemon",
          scope: "b",
          msg: "d-only",
        },
        {
          seq: 2,
          ts: 200,
          level: "warn",
          source: "web",
          scope: "w",
          msg: "w-only",
        },
      ],
      flushDebugLogs: () =>
        flushStalled ? new Promise<void>(() => {}) : Promise.resolve(),
      logError: () => {},
    });

    // Open viewer (picks Source=daemon), test P2-K stalled flush timeout + P2-J export snapshot.
    flushStalled = true;
    (nodes.get("debug-log-open") as unknown as EventTarget).dispatchEvent(
      new Event("click"),
    );
    (nodes.get("log-viewer-download") as unknown as EventTarget).dispatchEvent(
      new Event("click"),
    );
    // Close viewer WHILE export flush/fetch is pending (P2-J), wait past 1500ms flush cap (P2-K).
    (nodes.get("log-viewer-close") as unknown as EventTarget).dispatchEvent(
      new Event("click"),
    );
    const deadline = Date.now() + 3_000;
    while (!rejectExport && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assertEquals(typeof rejectExport, "function", "stalled flush timed out");
    assertEquals(
      requestUrls.some((u) =>
        u.includes("/api/logs/export") && u.includes("source=daemon")
      ),
      true,
    );
    rejectExport();
    await new Promise((r) => setTimeout(r, 20));
    const parsedOffline = JSON.parse(downloadedText);
    assertEquals(
      parsedOffline.entries.map((e: { source: string }) => e.source),
      ["daemon"],
    );
  } finally {
    URL.createObjectURL = origUrlCreate;
    URL.revokeObjectURL = origUrlRevoke;
    globalThis.fetch = origFetch;
    if (origDoc) Object.defineProperty(globalThis, "document", origDoc);
    if (origLoc) Object.defineProperty(globalThis, "location", origLoc);
  }
});

Deno.test("logs view blocks overlapping poll during flush (P2-6), syncs ingest updates with hint timer (P2-7), and reports env-pinned debug (P2-8)", async () => {
  const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const origLoc = Object.getOwnPropertyDescriptor(globalThis, "location");
  const origFetch = globalThis.fetch;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;

  const nodes = new Map<
    string,
    EventTarget & Record<string, unknown>
  >();
  const makeNode = (id: string) => {
    const n = new EventTarget() as EventTarget & Record<string, unknown>;
    n.id = id;
    n.value = "";
    n.checked = id === "log-viewer-live";
    n.disabled = false;
    n.open = false;
    n.hidden = false;
    n.textContent = "";
    n.dataset = {};
    n.focus = () => {};
    n.showModal = () => {
      n.open = true;
    };
    n.close = () => {
      n.open = false;
    };
    n.append = (...items: unknown[]) => {
      if (!Array.isArray(n._children)) n._children = [];
      (n._children as unknown[]).push(...items);
    };
    n.replaceChildren = (...children: unknown[]) => {
      n._children = children;
    };
    return n;
  };
  for (
    const id of [
      "debug-log-toggle",
      "debug-log-hint",
      "debug-log-open",
      "debug-log-download",
      "log-viewer",
      "log-viewer-close",
      "log-viewer-query",
      "log-viewer-live",
      "log-viewer-refresh",
      "log-viewer-download",
      "log-viewer-status",
      "log-viewer-list",
    ]
  ) nodes.set(id, makeNode(id));

  const allRadio = Object.assign(makeNode("r-all"), {
    value: "all",
    checked: true,
  });
  const infoRadio = Object.assign(makeNode("r-info"), {
    value: "info",
    checked: true,
  });
  const docStub = Object.assign(new EventTarget(), {
    visibilityState: "visible",
    body: { append: () => {} },
    getElementById: (id: string) => {
      if (!nodes.has(id)) nodes.set(id, makeNode(id));
      return nodes.get(id)!;
    },
    querySelectorAll: (sel: string) => {
      if (sel.includes("log-source")) return [allRadio];
      if (sel.includes("log-level")) return [infoRadio];
      return [];
    },
    createElement: (tag: string) => makeNode(tag),
    createDocumentFragment: () => makeNode("fragment"),
  });

  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: docStub,
  });
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { pathname: "/" },
  });

  let nextTimerId = 1;
  const timeouts = new Map<number, () => void>();
  const intervals = new Map<number, () => void>();
  globalThis.setTimeout = ((fn: unknown) => {
    const id = nextTimerId++;
    if (typeof fn === "function") timeouts.set(id, fn as () => void);
    return id;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((id?: number) => {
    if (typeof id === "number") timeouts.delete(id);
  }) as unknown as typeof clearTimeout;
  globalThis.setInterval = ((fn: unknown) => {
    const id = nextTimerId++;
    if (typeof fn === "function") intervals.set(id, fn as () => void);
    return id;
  }) as unknown as typeof setInterval;
  globalThis.clearInterval = ((id?: number) => {
    if (typeof id === "number") intervals.delete(id);
  }) as unknown as typeof clearInterval;

  let getCount = 0;
  const getUrls: string[] = [];
  let restartedMode = false;
  let configReply = {
    level: "debug",
    baseLevel: "info",
    debugUntil: Date.now() + 90_000 as number | null,
  };
  const ingestReply = {
    accepted: 1,
    dropped: 0,
    level: "info",
    baseLevel: "info",
    debugUntil: null as number | null,
  };
  const resetConfigReply = {
    level: "debug",
    baseLevel: "debug",
    debugUntil: null as number | null,
  };
  const toasts: Array<{ msg: string; ok?: boolean }> = [];
  let releaseFlush!: () => void;
  let flushPending = false;

  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const u = String(input);
    if (u === "/api/logs/config" && (!init?.method || init.method === "GET")) {
      return Promise.resolve(
        new Response(JSON.stringify({ ok: true, data: configReply }), {
          status: 200,
        }),
      );
    }
    if (u === "/api/logs/config" && init?.method === "POST") {
      return Promise.resolve(
        new Response(JSON.stringify({ ok: true, data: resetConfigReply }), {
          status: 200,
        }),
      );
    }
    if (u === "/api/logs" && init?.method === "POST") {
      return Promise.resolve(
        new Response(JSON.stringify({ ok: true, data: ingestReply }), {
          status: 200,
        }),
      );
    }
    if (u.startsWith("/api/logs?")) {
      getCount++;
      getUrls.push(u);
      const data = !restartedMode
        ? { headSeq: 10, entries: [] }
        : u.includes("sinceSeq=")
        ? { headSeq: 2, entries: [] }
        : {
          headSeq: 2,
          entries: [{
            seq: 2,
            ts: Date.now(),
            iso: new Date().toISOString(),
            level: "info",
            source: "daemon",
            scope: "boot",
            msg: "restarted-entry",
          }],
        };
      return Promise.resolve(
        new Response(
          JSON.stringify({
            ok: true,
            data,
          }),
          { status: 200 },
        ),
      );
    }
    return Promise.resolve(
      new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 }),
    );
  };

  try {
    const lateCtx: Record<string, unknown> = {
      model: { signedIn: true },
      t: (k: string) => k,
      toast: (msg: string, ok?: boolean) => {
        toasts.push({ msg, ok });
      },
      localDebugEntries: () => [],
    };
    const dbg = createDebugLog(lateCtx);
    Object.assign(lateCtx, dbg, {
      flushDebugLogs: () =>
        flushPending
          ? new Promise<void>((r) => (releaseFlush = r))
          : dbg.flushDebugLogs(),
    });
    const view = createLogsView(lateCtx);
    Object.assign(lateCtx, view);

    // 1. P2-6: polling timer firing while manual refresh is waiting on flush cannot overlap.
    flushPending = true;
    (nodes.get("debug-log-open") as unknown as EventTarget).dispatchEvent(
      new Event("click"),
    );
    await Promise.resolve();
    assertEquals(intervals.size, 1);
    const pollFn = [...intervals.values()][0];
    pollFn();
    assertEquals(getCount, 0);
    flushPending = false;
    releaseFlush();
    await new Promise((r) => origSetTimeout(r, 20));
    assertEquals(getCount, 1);
    (nodes.get("log-viewer-close") as unknown as EventTarget).dispatchEvent(
      new Event("click"),
    );

    // 2. P2-7: GET config arms expiry + hint timers -> POST ingest resets to info -> clears both & stays info.
    timeouts.clear();
    await view.refreshDebugLogConfig();
    assertEquals(nodes.get("debug-log-toggle")!.checked, true);
    assertEquals(timeouts.size, 2);
    const savedTimerFns = [...timeouts.values()];

    dbg.logInfo("sync", "trigger-ingest");
    await dbg.flushDebugLogs();
    assertEquals(nodes.get("debug-log-toggle")!.checked, false);
    assertEquals(nodes.get("debug-log-hint")!.hidden, true);
    assertEquals(timeouts.size, 0);

    // Even if old timer callbacks somehow ran, browser logger debug remains off.
    for (const fn of savedTimerFns) fn();
    dbg.logDebug("sync", "must-stay-dropped");
    assertEquals(
      dbg.localDebugEntries().some((e) => e.msg === "must-stay-dropped"),
      false,
    );

    // 3. P2-8: ENIL_LOG_LEVEL=debug prevents disabling debug and reports env-pinned toast.
    configReply = resetConfigReply;
    await view.refreshDebugLogConfig();
    const toggle = nodes.get("debug-log-toggle")!;
    assertEquals(toggle.checked, true);
    assertEquals(toggle.disabled, true);
    toggle.checked = false;
    (toggle as unknown as EventTarget).dispatchEvent(new Event("change"));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    assertEquals(toggle.checked, true);
    assertEquals(toggle.disabled, true);
    assertEquals(toasts[toasts.length - 1]?.msg, "debugLogEnvPinnedToast");
    assertEquals(
      toasts.some((item) => item.msg === "debugLogDisabledToast"),
      false,
    );

    // 4. HeadSeq regression on incremental poll triggers full reload and closeViewer clears searchTimer.
    timeouts.clear();
    intervals.clear();
    restartedMode = false;
    (nodes.get("debug-log-open") as unknown as EventTarget).dispatchEvent(
      new Event("click"),
    );
    await new Promise((r) => origSetTimeout(r, 20));
    const pollFn2 = [...intervals.values()][0];
    restartedMode = true;
    pollFn2();
    await new Promise((r) => origSetTimeout(r, 25));
    assert(getUrls.some((u) => u.includes("sinceSeq=10")));
    assertEquals(getUrls[getUrls.length - 1].includes("sinceSeq="), false);
    assert(
      JSON.stringify(nodes.get("log-viewer-list")!._children).includes(
        "restarted-entry",
      ),
    );

    const beforeSearchTimeouts = timeouts.size;
    (nodes.get("log-viewer-query") as unknown as EventTarget).dispatchEvent(
      new Event("input"),
    );
    assertEquals(timeouts.size, beforeSearchTimeouts + 1);
    (nodes.get("log-viewer-close") as unknown as EventTarget).dispatchEvent(
      new Event("click"),
    );
    assertEquals(timeouts.size, beforeSearchTimeouts);
  } finally {
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
    globalThis.fetch = origFetch;
    if (origDoc) Object.defineProperty(globalThis, "document", origDoc);
    if (origLoc) Object.defineProperty(globalThis, "location", origLoc);
  }
});
