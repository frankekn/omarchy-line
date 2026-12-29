import "./statehome_helper.ts";
import { assertEquals } from "@std/assert";
import type { Client } from "@evex/linejs";
import { cursors } from "./modules/caches.ts";
import { messageStore } from "./modules/env.ts";
import { setClient } from "./modules/session.ts";
import { handle } from "./modules/socket.ts";
import { setMe } from "./modules/state.ts";

Deno.test("a forced markRead takes only a message of that chat", async () => {
  const me = "u" + "0".repeat(32);
  const chat = "u" + "1".repeat(32), other = "u" + "2".repeat(32);
  let asked = 0;
  const owner = {
    base: {
      push: { conns: [] },
      getReqseq: () => {
        asked++;
        return Promise.reject(new Error("synthetic"));
      },
    },
  } as unknown as Client;
  const row = (id: string, to: string) => ({
    id,
    from: to,
    to: me,
    createdTime: 1700000000000,
    contentType: "NONE",
    text: "synthetic",
  });
  setMe({ mid: me, displayName: "Me" });
  setClient(owner);
  try {
    messageStore.append(me, chat, [row("101", chat)]);
    messageStore.append(me, other, [row("202", other), row("203", other)]);
    await messageStore.flush();
    cursors.set("202", {
      chat: other,
      messageId: 202n,
      deliveredTime: 1700000000000n,
    });
    const mark = (upTo: string, force = true) =>
      handle({ cmd: "markRead", chat, upTo, force });
    const refused = async (upTo: string) => {
      const { ok, error } = await mark(upTo);
      return [ok, error, asked];
    };
    assertEquals(await refused("202"), [false, "訊息不在這個聊天室", 0]);
    assertEquals(await refused("203"), [false, "訊息不在快取裡", 0]);
    assertEquals(await refused("9".repeat(18)), [false, "訊息不在快取裡", 0]);
    assertEquals(await mark("101"), { ok: true, data: { marked: false } });
    assertEquals(asked, 1);
    await mark("9".repeat(18), false);
    assertEquals(asked, 2);
  } finally {
    setClient(null);
    cursors.clear();
  }
});
