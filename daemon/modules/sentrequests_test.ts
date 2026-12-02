import { assertEquals } from "@std/assert";
import {
  createSentRequests,
  type SentContent,
  type SentRequestStore,
} from "./sentrequests.ts";

const CHAT = "c" + "1".repeat(32);
const OTHER = "c" + "2".repeat(32);
const TEXT: SentContent = { contentType: "NONE", text: "好" };

async function setup(neverSent?: (error: unknown) => boolean) {
  const dir = await Deno.makeTempDir();
  const path = `${dir}/sent-requests.json`;
  let clock = 1_000_000;
  const now = () => clock;
  // Bindings are written in the background; every store must finish before
  // the directory goes, or the removal races a write still in flight.
  const stores: SentRequestStore[] = [];
  const open = () => {
    const store = createSentRequests(path, now, neverSent);
    stores.push(store);
    return store;
  };
  return {
    path,
    store: open(),
    reopen: open,
    advance(ms: number) {
      clock += ms;
    },
    at: () => clock,
    cleanup: async () => {
      await Promise.all(stores.map((store) => store.flushed()));
      await Deno.remove(dir, { recursive: true });
    },
  };
}

function lineRefusal(code: string): Error {
  return Object.assign(new Error("refused"), { data: { code } });
}

Deno.test("the id LINE returns binds the request and survives a restart", async () => {
  const t = await setup();
  try {
    const sent = await t.store.track(
      CHAT,
      "req-1",
      TEXT,
      () => Promise.resolve({ id: "9001" }),
      (m) => m.id,
    );
    assertEquals(sent, { id: "9001" });
    await t.store.flushed();
    assertEquals(t.reopen().lookup("9001"), "req-1");
    // Ids and tokens only: what was said and to whom never reach the file.
    const file = await Deno.readTextFile(t.path);
    assertEquals(file.includes("好"), false);
    assertEquals(file.includes(CHAT), false);
  } finally {
    await t.cleanup();
  }
});

Deno.test("an echo that overtakes the reply is matched by content, and the reply confirms it", async () => {
  const t = await setup();
  try {
    const ticket = t.store.begin(CHAT, "req-1", TEXT);
    const echo = { id: "9001", time: t.at(), ...TEXT };
    assertEquals(t.store.claim(OTHER, echo), undefined);
    assertEquals(t.store.claim(CHAT, { ...echo, text: "不好" }), undefined);
    assertEquals(t.store.claim(CHAT, echo), "req-1");
    t.store.settle(ticket, { messageId: "9001" });
    assertEquals(t.store.lookup("9001"), "req-1");
  } finally {
    await t.cleanup();
  }
});

Deno.test("the reply takes the token back from a wrongly matched echo", async () => {
  const t = await setup();
  try {
    const ticket = t.store.begin(CHAT, "req-1", TEXT);
    // The phone sent the same word in the same moment.
    assertEquals(
      t.store.claim(CHAT, { id: "9001", time: t.at(), ...TEXT }),
      "req-1",
    );
    t.store.settle(ticket, { messageId: "9002" });
    assertEquals(t.store.lookup("9001"), undefined);
    assertEquals(t.store.lookup("9002"), "req-1");
    // The real echo then arrives and resolves by id, not by content.
    assertEquals(
      t.store.claim(CHAT, { id: "9002", time: t.at(), ...TEXT }),
      "req-1",
    );
  } finally {
    await t.cleanup();
  }
});

Deno.test("a reply that never came leaves the send claimable for a short time", async () => {
  const t = await setup();
  try {
    const first = t.store.begin(CHAT, "req-1", TEXT);
    t.store.settle(first, { error: new Error("timed out") });
    t.advance(30_000);
    assertEquals(
      t.store.claim(CHAT, { id: "9001", time: t.at(), ...TEXT }),
      "req-1",
    );
    const second = t.store.begin(CHAT, "req-2", TEXT);
    t.store.settle(second, { error: new Error("timed out") });
    t.advance(3 * 60_000);
    assertEquals(
      t.store.claim(CHAT, { id: "9002", time: t.at(), ...TEXT }),
      undefined,
    );
  } finally {
    await t.cleanup();
  }
});

Deno.test("a send LINE refused, or one that never left, is never claimed", async () => {
  const t = await setup();
  try {
    const refused = t.store.begin(CHAT, "req-1", TEXT);
    t.store.settle(refused, { error: lineRefusal("E2EE_RECEIVER_DISABLED") });
    const stopped = t.store.begin(CHAT, "req-2", TEXT);
    t.store.settle(stopped, { notSent: true });
    assertEquals(
      t.store.claim(CHAT, { id: "9001", time: t.at(), ...TEXT }),
      undefined,
    );
  } finally {
    await t.cleanup();
  }
});

Deno.test("a retry's echo is not spent on the attempt that failed before it", async () => {
  const t = await setup();
  try {
    const failed = t.store.begin(CHAT, "req-1", TEXT);
    t.store.settle(failed, { error: new Error("socket closed") });
    t.advance(1_000);
    t.store.begin(CHAT, "req-2", TEXT);
    assertEquals(
      t.store.claim(CHAT, { id: "9001", time: t.at(), ...TEXT }),
      "req-2",
    );
  } finally {
    await t.cleanup();
  }
});

Deno.test("two identical sends in flight take their echoes in send order", async () => {
  const t = await setup();
  try {
    t.store.begin(CHAT, "req-1", TEXT);
    t.advance(10);
    t.store.begin(CHAT, "req-2", TEXT);
    assertEquals(
      t.store.claim(CHAT, { id: "9001", time: t.at(), ...TEXT }),
      "req-1",
    );
    assertEquals(
      t.store.claim(CHAT, { id: "9002", time: t.at(), ...TEXT }),
      "req-2",
    );
  } finally {
    await t.cleanup();
  }
});

Deno.test("a message older than the send is not its echo", async () => {
  const t = await setup();
  try {
    t.store.begin(CHAT, "req-1", TEXT);
    assertEquals(
      t.store.claim(CHAT, { id: "9001", time: t.at() - 10 * 60_000, ...TEXT }),
      undefined,
    );
  } finally {
    await t.cleanup();
  }
});

Deno.test("stickers and media match on what the send knows about them", async () => {
  const t = await setup();
  try {
    t.store.begin(CHAT, "req-1", { contentType: "STICKER", sticker: "13" });
    t.store.begin(CHAT, "req-2", { contentType: "IMAGE" });
    const time = t.at();
    assertEquals(
      t.store.claim(CHAT, {
        id: "9001",
        time,
        contentType: "STICKER",
        sticker: "14",
      }),
      undefined,
    );
    assertEquals(
      t.store.claim(CHAT, { id: "9002", time, contentType: "IMAGE" }),
      "req-2",
    );
    assertEquals(
      t.store.claim(CHAT, {
        id: "9003",
        time,
        contentType: "STICKER",
        sticker: "13",
      }),
      "req-1",
    );
  } finally {
    await t.cleanup();
  }
});

Deno.test("a send without a token is not tracked", async () => {
  const t = await setup();
  try {
    assertEquals(t.store.begin(CHAT, "", TEXT), null);
    await t.store.track(
      CHAT,
      "",
      TEXT,
      () => Promise.resolve({ id: "9001" }),
      (m) => m.id,
    );
    assertEquals(t.store.lookup("9001"), undefined);
  } finally {
    await t.cleanup();
  }
});

Deno.test("a damaged file starts empty instead of failing, and is rewritten", async () => {
  const t = await setup();
  try {
    for (const damage of ["{not json", "null", '{"bindings":7}']) {
      await Deno.writeTextFile(t.path, damage);
      const store = t.reopen();
      assertEquals(store.lookup("9001"), undefined);
      await store.flushed();
      assertEquals(JSON.parse(await Deno.readTextFile(t.path)).bindings, []);
    }
  } finally {
    await t.cleanup();
  }
});

Deno.test({
  name: "a file the store cannot read is never written over",
  // Root reads a 0200 file anyway, so the setup would not be unreadable.
  ignore: Deno.uid() === 0,
}, async () => {
  const t = await setup();
  try {
    const sent = await t.store.track(
      CHAT,
      "req-1",
      TEXT,
      () => Promise.resolve({ id: "9001" }),
      (m) => m.id,
    );
    assertEquals(sent, { id: "9001" });
    await t.store.flushed();
    const before = await Deno.readTextFile(t.path);
    await Deno.chmod(t.path, 0o200);
    try {
      const store = t.reopen();
      store.prune();
      await store.track(
        CHAT,
        "req-2",
        TEXT,
        () => Promise.resolve({ id: "9002" }),
        (m) => m.id,
      );
      assertEquals(store.lookup("9002"), "req-2");
      await store.flushed();
    } finally {
      await Deno.chmod(t.path, 0o600);
    }
    assertEquals(await Deno.readTextFile(t.path), before);
    assertEquals(t.reopen().lookup("9001"), "req-1");
  } finally {
    await t.cleanup();
  }
});

Deno.test("a store that was never written does not create its file", async () => {
  const t = await setup();
  try {
    assertEquals(t.store.lookup("9001"), undefined);
    t.store.prune();
    await t.store.flushed();
    let exists = true;
    try {
      await Deno.stat(t.path);
    } catch {
      exists = false;
    }
    assertEquals(exists, false);
  } finally {
    await t.cleanup();
  }
});

Deno.test("prune removes bindings past 30 days from the file of a running store", async () => {
  const t = await setup();
  try {
    const bound = (id: string, requestId: string) =>
      t.store.track(
        CHAT,
        requestId,
        TEXT,
        () => Promise.resolve({ id }),
        (m) => m.id,
      );
    await bound("9001", "req-1");
    t.advance(20 * 24 * 60 * 60 * 1000);
    await bound("9002", "req-2");
    t.advance(11 * 24 * 60 * 60 * 1000);
    t.store.prune();
    await t.store.flushed();
    const file = await Deno.readTextFile(t.path);
    assertEquals(file.includes("9001"), false);
    assertEquals(file.includes("9002"), true);
    assertEquals(t.store.lookup("9002"), "req-2");
  } finally {
    await t.cleanup();
  }
});

Deno.test("a clock set back does not keep expired bindings behind a live one", async () => {
  const t = await setup();
  const DAY = 24 * 60 * 60 * 1000;
  const bindAt = (id: string, requestId: string) =>
    t.store.track(
      CHAT,
      requestId,
      TEXT,
      () => Promise.resolve({ id }),
      (m) => m.id,
    );
  try {
    t.advance(10 * DAY);
    await bindAt("9001", "req-1");
    t.advance(-2 * DAY);
    await bindAt("9002", "req-2");
    // 9001 is 29 days old and live; 9002, bound after it, is 31 days old.
    t.advance(2 * DAY + 29 * DAY);
    t.store.prune();
    await t.store.flushed();
    const ids = () =>
      Deno.readTextFile(t.path).then((text) =>
        JSON.parse(text).bindings.map((row: unknown[]) => row[0])
      );
    assertEquals(await ids(), ["9001"]);
    // A send drops it the same way.
    t.advance(-31 * DAY);
    await bindAt("9003", "req-3");
    t.advance(31 * DAY);
    await bindAt("9004", "req-4");
    await t.store.flushed();
    assertEquals(await ids(), ["9001", "9004"]);
  } finally {
    await t.cleanup();
  }
});

Deno.test("past 2000 bindings the oldest leave first", async () => {
  const t = await setup();
  try {
    for (let i = 0; i <= 2000; i++) {
      t.store.settle(t.store.begin(CHAT, `req-${i}`, TEXT), {
        messageId: String(10_000 + i),
      });
    }
    assertEquals(t.store.lookup("10000"), undefined);
    assertEquals(t.store.lookup("10001"), "req-1");
    assertEquals(t.store.lookup("12000"), "req-2000");
    await t.store.flushed();
    const rows = JSON.parse(await Deno.readTextFile(t.path)).bindings;
    assertEquals(rows.length, 2000);
  } finally {
    await t.cleanup();
  }
});

Deno.test("a send that failed before it reached LINE is never claimed", async () => {
  const stopped = new Error("client closed");
  const t = await setup((error) => error === stopped);
  try {
    const first = t.store.begin(CHAT, "req-1", TEXT);
    t.store.settle(first, { error: stopped });
    assertEquals(
      t.store.claim(CHAT, { id: "9001", time: t.at(), ...TEXT }),
      undefined,
    );
    // Any other failure without an answer still leaves the outcome open.
    const second = t.store.begin(CHAT, "req-2", TEXT);
    t.store.settle(second, { error: new Error("timed out") });
    assertEquals(
      t.store.claim(CHAT, { id: "9002", time: t.at(), ...TEXT }),
      "req-2",
    );
  } finally {
    await t.cleanup();
  }
});

Deno.test("a content match is taken back when LINE then refuses the send", async () => {
  const t = await setup();
  try {
    const ticket = t.store.begin(CHAT, "req-1", TEXT);
    // Another device sent the same word while this send waited for LINE.
    assertEquals(
      t.store.claim(CHAT, { id: "9001", time: t.at(), ...TEXT }),
      "req-1",
    );
    t.store.settle(ticket, { error: lineRefusal("NOT_A_MEMBER") });
    assertEquals(t.store.lookup("9001"), undefined);
    await t.store.flushed();
    assertEquals(t.reopen().lookup("9001"), undefined);
  } finally {
    await t.cleanup();
  }
});

Deno.test("bindings older than 30 days are not returned and leave the file", async () => {
  const t = await setup();
  try {
    await t.store.track(
      CHAT,
      "req-1",
      TEXT,
      () => Promise.resolve({ id: "9001" }),
      (m) => m.id,
    );
    await t.store.flushed();
    t.advance(31 * 24 * 60 * 60 * 1000);
    assertEquals(t.store.lookup("9001"), undefined);
    const later = t.reopen();
    assertEquals(later.lookup("9001"), undefined);
    await later.flushed();
    assertEquals((await Deno.readTextFile(t.path)).includes("9001"), false);
  } finally {
    await t.cleanup();
  }
});

Deno.test("only opaque tokens are tracked, never pasted text", async () => {
  const t = await setup();
  try {
    assertEquals(t.store.begin(CHAT, "hello there", TEXT), null);
    assertEquals(t.store.begin(CHAT, "好", TEXT), null);
    assertEquals(t.store.begin(CHAT, "x".repeat(129), TEXT), null);
    assertEquals(
      t.store.begin(CHAT, crypto.randomUUID(), TEXT)?.requestId.length,
      36,
    );
  } finally {
    await t.cleanup();
  }
});

Deno.test("two plain uploads keep their own echoes when the first finishes before the second", async () => {
  const t = await setup();
  const image = { contentType: "IMAGE" };
  try {
    const first = t.store.begin(CHAT, "req-1", image);
    t.advance(10);
    const second = t.store.begin(CHAT, "req-2", image);
    // LINE took the first upload but named no message; the second still runs.
    t.store.settle(first, { sentWithoutId: true });
    assertEquals(
      t.store.claim(CHAT, { id: "9001", time: t.at(), ...image }),
      "req-1",
    );
    t.store.settle(second, { sentWithoutId: true });
    assertEquals(
      t.store.claim(CHAT, { id: "9002", time: t.at(), ...image }),
      "req-2",
    );
  } finally {
    await t.cleanup();
  }
});

Deno.test("sends still in flight at logout are not echoes of the next account's messages", async () => {
  const t = await setup();
  try {
    const ticket = t.store.begin(CHAT, "req-1", TEXT);
    t.store.forgetInFlight();
    assertEquals(
      t.store.claim(CHAT, { id: "9001", time: t.at(), ...TEXT }),
      undefined,
    );
    // The forgotten send's reply still binds its own message by id.
    t.store.settle(ticket, { messageId: "9002" });
    assertEquals(t.store.lookup("9002"), "req-1");
    // Outcomes that would otherwise keep a send claimable do not revive it.
    const plain = t.store.begin(CHAT, "req-2", TEXT);
    const lost = t.store.begin(CHAT, "req-3", TEXT);
    t.store.forgetInFlight();
    t.store.settle(plain, { sentWithoutId: true });
    t.store.settle(lost, { error: new Error("timed out") });
    assertEquals(
      t.store.claim(CHAT, { id: "9003", time: t.at(), ...TEXT }),
      undefined,
    );
  } finally {
    await t.cleanup();
  }
});

Deno.test("a damaged row leaves the file at the first read", async () => {
  const t = await setup();
  try {
    await Deno.writeTextFile(
      t.path,
      JSON.stringify({ version: 1, bindings: [["9001", "req-1"], "x"] }),
    );
    const store = t.reopen();
    assertEquals(store.lookup("9001"), undefined);
    await store.flushed();
    assertEquals(
      JSON.parse(await Deno.readTextFile(t.path)).bindings,
      [],
    );
  } finally {
    await t.cleanup();
  }
});
