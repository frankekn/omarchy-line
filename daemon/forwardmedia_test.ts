/**
 * `forwardMedia`: what goes out, and everything that must stop it between the
 * fetch and the send. The LINE client is a fake; nothing reaches the network.
 */
import "./statehome_helper.ts";
import { assertEquals } from "@std/assert";
import type { Client, TalkMessage } from "@evex/linejs";
import { cursors, rememberRaw } from "./modules/caches.ts";
import { localDeletes, MEDIA_DIR } from "./modules/env.ts";
import { forwardMedia } from "./modules/forward-media.ts";
import { haltForRestriction, liftRestriction } from "./modules/restriction.ts";
import {
  client,
  sessionGeneration,
  sessionIsCurrent,
  setClient,
} from "./modules/session.ts";
import { me, writeState } from "./modules/state.ts";
import {
  EXPIRED_ERROR,
  RESTRICTED_TEXT,
  UNSENT_ERROR,
} from "./modules/text.ts";

const PNG = new Uint8Array([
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
const CHAT = "c" + "1".repeat(32), TO = "u" + "2".repeat(32);
const ERROR_PAGE = new TextEncoder().encode("<html>404 Not Found</html>");

interface Upload {
  oType: string;
  to: string;
  filename: string;
  bytes: Uint8Array;
}
interface Source {
  contentType?: string;
  meta?: Record<string, string>;
  chunks?: unknown[];
  expiresAt?: number;
  unsent?: boolean;
  /** What the download brings; a picture unless given. */
  fetched?: Uint8Array;
  /** Files already on this machine. */
  original?: Uint8Array;
  preview?: Uint8Array;
}
interface Hooks {
  /** Runs while the original is on its way. */
  fetching?: (id: string) => void;
  /** Runs while the encryption for the target is worked out. */
  negotiating?: () => void;
  uploading?: () => void;
}

let nextId = 1000;

async function forward(source: Source, hooks: Hooks = {}, from = CHAT) {
  const previous = client;
  const id = String(nextId++);
  const uploads: Upload[] = [];
  let fetches = 0;
  const owner = {
    base: {
      push: { conns: [] },
      e2ee: {
        getE2EELocalPublicKey: () => {
          hooks.negotiating?.();
          return Promise.resolve();
        },
        decryptE2EEDataMessage: () =>
          Promise.resolve({ keyMaterial: "synthetic", fileName: "sealed.pdf" }),
      },
      obs: {
        async uploadMediaByE2EE(args: Omit<Upload, "bytes"> & { data: Blob }) {
          uploads.push({
            oType: args.oType,
            to: args.to,
            filename: args.filename,
            bytes: new Uint8Array(await args.data.arrayBuffer()),
          });
          hooks.uploading?.();
          // No chat refresh may run against this fake once it is sent.
          setClient(previous);
          return { id: "9" };
        },
      },
    },
  } as unknown as Client;
  await Deno.mkdir(MEDIA_DIR, { recursive: true });
  const path = `${MEDIA_DIR}/${id}`;
  if (source.original) await Deno.writeFile(path, source.original);
  if (source.preview) await Deno.writeFile(`${path}-preview`, source.preview);
  const contentType = source.contentType ?? "IMAGE";
  cursors.set(id, {
    chat: CHAT,
    messageId: BigInt(id),
    deliveredTime: 1n,
    contentType,
    unsent: source.unsent,
    expiresAt: source.expiresAt,
  });
  rememberRaw(
    id,
    {
      id,
      contentType,
      contentMetadata: source.meta ?? {},
      ...(source.chunks ? { chunks: source.chunks } : {}),
    } as unknown as TalkMessage["raw"],
  );
  setClient(owner);
  const generation = sessionGeneration;
  try {
    const reply = await forwardMedia(
      { chat: from, messageId: id, to: TO, requestId: "req-1" },
      {
        owner,
        generation,
        wrap: (raw) =>
          Promise.resolve({
            raw,
            getData() {
              fetches++;
              hooks.fetching?.(id);
              return Promise.resolve(
                new Blob([(source.fetched ?? PNG) as BlobPart]),
              );
            },
          } as unknown as TalkMessage),
      },
    );
    return { reply, uploads, fetches };
  } finally {
    if (sessionIsCurrent(owner, generation)) setClient(previous);
    liftRestriction();
    await writeState();
  }
}

const halt = () => haltForRestriction(new Error("ABUSE_BLOCK"));

Deno.test("a forward sends the original once, under its own name and type", async () => {
  const photo = await forward({});
  assertEquals([photo.reply, photo.fetches], [{ ok: true }, 1]);
  assertEquals(photo.uploads, [
    { oType: "image", to: TO, filename: "image.jpg", bytes: PNG },
  ]);
  // A picture somebody sent as a file must not turn into a photo.
  const file = await forward({
    contentType: "FILE",
    meta: { FILE_NAME: "scan.png" },
    original: PNG,
  });
  assertEquals(file.fetches, 0);
  assertEquals(file.uploads.map((u) => [u.oType, u.filename]), [
    ["file", "scan.png"],
  ]);
  const sealed = await forward({
    contentType: "FILE",
    chunks: ["x"],
    original: PNG,
  });
  assertEquals(sealed.uploads.map((u) => u.filename), ["sealed.pdf"]);
});

Deno.test("a forward refuses a message of another chat than the one it names", async () => {
  const other = "c" + "3".repeat(32);
  for (const source of [{}, { original: PNG }]) {
    const { reply, uploads, fetches } = await forward(source, {}, other);
    assertEquals(reply, { ok: false, error: "訊息不在這個聊天室" });
    assertEquals([uploads, fetches], [[], 0]);
  }
});

Deno.test("a forward never sends a thumbnail in place of the original", async () => {
  const thumb = new Uint8Array([0xff, 0xd8, 0xff, 1]);
  const plain = await forward({ preview: thumb });
  assertEquals([plain.fetches, plain.uploads[0].bytes], [1, PNG]);
  const gone = await forward({ preview: thumb, expiresAt: 1 });
  assertEquals(gone.reply, { ok: false, error: EXPIRED_ERROR });
  assertEquals(gone.uploads, []);
  // An encrypted picture is kept whole as its own preview.
  const sealed = await forward({
    preview: thumb,
    expiresAt: 1,
    chunks: ["x"],
  });
  assertEquals([sealed.fetches, sealed.uploads[0].bytes], [0, thumb]);
});

Deno.test("a forward refuses what cannot be fetched or forwarded", async () => {
  for (
    const [source, error] of [
      [{ expiresAt: 1 }, EXPIRED_ERROR],
      [{ unsent: true, original: PNG }, UNSENT_ERROR],
      [{ contentType: "AUDIO", original: PNG }, "這種訊息無法轉傳"],
    ] as const
  ) {
    const { reply, uploads, fetches } = await forward(source);
    assertEquals([reply, uploads, fetches], [{ ok: false, error }, [], 0]);
  }
  const offline = await forward({}, {
    fetching() {
      throw new TypeError("connection reset");
    },
  });
  // Nothing was sent, so the answer must not read as an open outcome.
  assertEquals(offline.reply, { ok: false, error: "下載失敗" });
});

Deno.test("an error page saved in place of the media is never forwarded", async () => {
  for (
    const source of [
      { fetched: ERROR_PAGE },
      { original: ERROR_PAGE },
      { contentType: "VIDEO", original: ERROR_PAGE },
      { contentType: "VIDEO", original: PNG },
    ]
  ) {
    const { reply, uploads } = await forward(source);
    assertEquals([reply, uploads], [{ ok: false, error: "下載失敗" }, []]);
  }
  // An old QuickTime movie opens without `ftyp`.
  for (const box of ["moov", "mdat", "wide"]) {
    const original = new Uint8Array([
      ...[0, 0, 0, 8],
      ...new TextEncoder().encode(box),
      ...new Uint8Array(16),
    ]);
    const { reply, uploads } = await forward({
      contentType: "VIDEO",
      original,
    });
    assertEquals([reply, uploads.map((u) => u.oType)], [
      { ok: true },
      ["video"],
    ], box);
  }
  // A file may hold anything, a saved web page included.
  const page = await forward({ contentType: "FILE", original: ERROR_PAGE });
  assertEquals([page.reply.ok, page.uploads.length], [true, 1]);
});

Deno.test("nothing goes out when the session, account or message changes first", async () => {
  const previousMid = me.mid;
  me.mid = "u" + "3".repeat(32);
  // As deleteChat does it: a marker, and the cursors are gone.
  const deleteChat = (id: string) => {
    localDeletes.deleteChat(String(me.mid), CHAT, {
      deletedAt: Date.now(),
      lastId: id,
    });
    cursors.delete(id);
  };
  let current = "";
  const cases: [string, Hooks, string | null][] = [
    ["deleted chat", { fetching: deleteChat }, "訊息不在快取裡"],
    ["late deleted chat", {
      fetching: (id) => void (current = id),
      negotiating: () => deleteChat(current),
    }, "訊息不在快取裡"],
    ["logout", { fetching: () => setClient(null) }, "尚未登入"],
    ["restriction", { fetching: halt }, RESTRICTED_TEXT],
    // Lifting it is not a new confirmation of this forward.
    ["lifted restriction", {
      fetching() {
        halt();
        liftRestriction();
      },
    }, null],
    ["recall", {
      fetching: (id) =>
        void cursors.set(id, { ...cursors.get(id)!, unsent: true }),
    }, UNSENT_ERROR],
    ["late logout", { negotiating: () => setClient(null) }, "尚未登入"],
    ["late restriction", { negotiating: halt }, RESTRICTED_TEXT],
  ];
  for (const [what, hooks, error] of cases) {
    const { reply, uploads } = await forward({}, hooks);
    assertEquals([reply.ok, uploads], [false, []], what);
    if (error) assertEquals(reply.error, error, what);
  }
  me.mid = previousMid;
});

Deno.test("an upload that breaks off is reported as unknown, a refusal as itself", async () => {
  const broken = await forward({ original: PNG }, {
    uploading() {
      throw new Error("LINE 媒體上傳失敗（HTTP 502）");
    },
  });
  assertEquals([broken.reply.ok, broken.reply.error], [false, "傳送失敗"]);
  const refused = await forward({ original: PNG }, {
    uploading() {
      throw Object.assign(new Error("refused"), {
        data: { code: "ILLEGAL_ARGUMENT" },
      });
    },
  }).then(() => "resolved", (error: Error) => error.message);
  assertEquals(refused, "refused");
});
