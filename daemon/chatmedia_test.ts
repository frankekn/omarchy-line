import { assertEquals } from "@std/assert";

const ME = "u" + "0".repeat(31) + "1";
const CHAT = "c" + "a".repeat(31);
const OTHER = "c" + "b".repeat(31);
const PEER = "u" + "2".repeat(32);

/** Runs a script against the real command handler, with LINE refusing all. */
async function run(body: string): Promise<unknown> {
  const dir = await Deno.makeTempDir({ prefix: "enil-chatmedia-" });
  const script = `
    import type { Client } from "@evex/linejs";
    import { cursors, nameCache, unsentBeforePublication } from "./modules/caches.ts";
    import { eventLog, MEDIA_DIR, messageIndex, messageStore, STATE_DIR } from "./modules/env.ts";
    import { setClient } from "./modules/session.ts";
    import { setMe } from "./modules/state.ts";
    import { handle } from "./modules/socket.ts";

    const ME = "${ME}", CHAT = "${CHAT}", OTHER = "${OTHER}", PEER = "${PEER}";
    await Deno.mkdir(STATE_DIR, { recursive: true, mode: 0o700 });
    await Deno.mkdir(MEDIA_DIR, { recursive: true, mode: 0o700 });
    setMe({ mid: ME, displayName: "Me" });
    let asked = 0;
    const refuse = () => { asked++; throw new Error("LINE was asked"); };
    setClient({ base: new Proxy({}, { get: refuse }) } as unknown as Client);
    nameCache.set(PEER, "Peer");
    const row = (id: number, time: number, contentType = "IMAGE", extra = {}) => ({
      id: String(id), from: PEER, to: CHAT, createdTime: time,
      deliveredTime: time, contentType, contentMetadata: {}, ...extra,
    });
    type Page = { items: Array<Record<string, unknown>>; nextCursor: string | null };
    const page = async (args = {}) =>
      (await handle({ cmd: "chatMedia", chat: CHAT, ...args })).data as Page;
    let result: unknown;
    ${body}
    await messageStore.flush();
    setClient(null);
    eventLog.close();
    messageIndex.close();
    console.log(JSON.stringify({ result, asked }));
  `;
  try {
    const out = await new Deno.Command(Deno.execPath(), {
      cwd: new URL(".", import.meta.url).pathname,
      args: ["eval", "--config=deno.json", script],
      env: { ...Deno.env.toObject(), XDG_STATE_HOME: dir },
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(out.success, true, new TextDecoder().decode(out.stderr));
    const answer = JSON.parse(
      new TextDecoder().decode(out.stdout).trim().split("\n").pop() ?? "",
    );
    assertEquals(answer.asked, 0, "no LINE request");
    return answer.result;
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("chatMedia pages one chat newest first, through equal times, without recalled or deleted rows", async () => {
  assertEquals(
    await run(`
      messageStore.append(ME, CHAT, [
        row(9, 100), row(10, 100), row(11, 100, "VIDEO"),
        row(12, 200, "NONE", { text: "words" }), row(13, 200, "FILE"),
        row(14, 300), row(15, 300), row(16, 400),
      ]);
      messageStore.append(ME, OTHER, [row(50, 150)]);
      messageStore.tombstone(ME, CHAT, "14");
      await handle({ cmd: "deleteMessage", chat: CHAT, messageId: "15" });
      const seen = [];
      let before: string | null = "";
      do {
        const next: Page = await page({ limit: 2, ...(before ? { before } : {}) });
        seen.push(next.items.map((item) => item.id));
        before = next.nextCursor;
        // Recalled after the first page, and before the page that held it.
        if (seen.length === 1) messageStore.tombstone(ME, CHAT, "10");
      } while (before);
      result = seen;
    `),
    [["16", "11"], ["9"]],
  );
});

Deno.test("chatMedia marks expired media, except what is already on disk", async () => {
  assertEquals(
    await run(`
      const past = { FILE_EXPIRE_TIMESTAMP: "1000" };
      messageStore.append(ME, CHAT, [
        row(1, 1, "IMAGE", { contentMetadata: past }),
        row(2, 2, "IMAGE", { contentMetadata: { ...past, FILE_NAME: "kept.jpg", FILE_SIZE: "12" } }),
        row(3, 3, "VIDEO", { chunks: ["a"], from: ME }),
      ]);
      await Deno.writeTextFile(MEDIA_DIR + "/2", "kept");
      const { items } = await page();
      for (const item of items) {
        if (item.mediaPath) item.mediaPath = String(item.mediaPath).slice(MEDIA_DIR.length);
      }
      result = items;
    `),
    [
      {
        id: "3",
        time: 3,
        fromName: "Me",
        contentType: "VIDEO",
        mediaState: "ok",
      },
      {
        id: "2",
        time: 2,
        fromName: "Peer",
        contentType: "IMAGE",
        mediaState: "ok",
        previewable: true,
        mediaPath: "/2",
        mediaCached: true,
        fileName: "kept.jpg",
        fileSize: 12,
      },
      {
        id: "1",
        time: 1,
        fromName: "Peer",
        contentType: "IMAGE",
        mediaState: "expired",
      },
    ],
  );
});

Deno.test("preview and download open an archived picture no history page has loaded", async () => {
  assertEquals(
    await run(`
      messageStore.append(ME, CHAT, [row(1, 1), row(2, 2), row(3, 3)]);
      messageStore.tombstone(ME, CHAT, "2");
      await Deno.writeTextFile(MEDIA_DIR + "/1", "original");
      await Deno.writeTextFile(MEDIA_DIR + "/2", "recalled");
      await Deno.writeTextFile(MEDIA_DIR + "/3", "original");
      const ask = async (cmd: string, id: string, chat = CHAT) => {
        const reply = await handle({ cmd, chat, messageId: id });
        return reply.ok ? "opened" : reply.error;
      };
      const before = cursors.size;
      const answers = [
        before,
        await ask("preview", "1"), await ask("download", "1"),
        await ask("preview", "2"), await ask("download", "2"),
        await ask("download", "3", OTHER),
      ];
      // A recall that reached memory first wins over the archived row.
      unsentBeforePublication.set("3", true);
      answers.push(await ask("download", "3"));
      result = answers;
    `),
    [
      0,
      "opened",
      "opened",
      "縮圖不可用",
      "訊息已收回",
      "訊息不在快取裡",
      "訊息已收回",
    ],
  );
});
