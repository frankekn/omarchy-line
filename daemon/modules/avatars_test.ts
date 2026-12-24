import "../statehome_helper.ts";
import { assertEquals } from "@std/assert";
import type { Client } from "@evex/linejs";
import {
  avatarNow,
  noteAvatar,
  resetAvatarSession,
  resolveAvatar,
} from "./avatars.ts";
import { AVATAR_DIR } from "./env.ts";
import { sessionGeneration, setClient } from "./session.ts";

const html = () =>
  Promise.resolve(
    new Response("<html></html>", { headers: { "content-type": "text/html" } }),
  );
const picture = () =>
  Promise.resolve(
    new Response(new Uint8Array(8), {
      headers: { "content-type": "image/jpeg" },
    }),
  );
const timeout = () => Promise.reject(new DOMException("late", "TimeoutError"));
const status = (code: number) => () =>
  Promise.resolve(new Response("busy", { status: code }));
const brokenBody = () => {
  let sent = false;
  return Promise.resolve(
    new Response(
      new ReadableStream<Uint8Array>({
        pull(c) {
          if (sent) c.error(new DOMException("late", "TimeoutError"));
          else c.enqueue(new Uint8Array(8));
          sent = true;
        },
      }),
      { headers: { "content-type": "image/jpeg" } },
    ),
  );
};

async function withAvatars(
  body: (net: {
    answer: (...replies: (() => Promise<Response>)[]) => void;
    asked: () => number;
    resolve: (mid: string) => Promise<string | undefined>;
    now: (mid: string) => string | undefined;
    restart: (mid: string) => void;
    advance: (ms: number) => void;
  }) => Promise<void>,
): Promise<void> {
  const owner = {} as Client;
  const realFetch = globalThis.fetch;
  const realNow = Date.now;
  const realError = console.error;
  const realLog = console.log;
  let replies: (() => Promise<Response>)[] = [];
  let asked = 0;
  let skew = 0;
  await Deno.mkdir(AVATAR_DIR, { recursive: true });
  setClient(owner);
  Date.now = () => realNow() + skew;
  console.error = () => {};
  console.log = () => {};
  globalThis.fetch = () => {
    asked++;
    return (replies.length > 1 ? replies.shift()! : replies[0])();
  };
  try {
    await body({
      answer: (...next) => {
        replies = next;
        asked = 0;
      },
      asked: () => asked,
      resolve: (mid) => resolveAvatar(mid, "0hAbc", owner, sessionGeneration),
      now: (mid) => avatarNow(mid, owner, sessionGeneration),
      restart: (mid) => {
        resetAvatarSession();
        noteAvatar(mid, { picturePath: "0hAbc" });
      },
      advance: (ms) => skew += ms,
    });
  } finally {
    globalThis.fetch = realFetch;
    Date.now = realNow;
    console.error = realError;
    console.log = realLog;
    resetAvatarSession();
    setClient(null);
  }
}

Deno.test("a picture nobody has is never asked for again", async () => {
  await withAvatars(async (net) => {
    const mid = "u" + "1".repeat(32);
    net.restart(mid);
    net.answer(html);
    assertEquals(await net.resolve(mid), undefined);
    assertEquals(net.asked(), 4);
    net.restart(mid);
    assertEquals(await net.resolve(mid), undefined);
    assertEquals(net.asked(), 4);
  });
});

for (
  const [digit, name, failure] of [
    ["4", "no answer", timeout],
    ["5", "a body that breaks off", brokenBody],
    ["6", "a 429", status(429)],
    ["7", "a 503", status(503)],
  ] as const
) {
  Deno.test(`${name} is not recorded as a missing picture`, async () => {
    await withAvatars(async (net) => {
      const mid = "u" + digit.repeat(32);
      net.restart(mid);
      net.answer(failure, html);
      assertEquals(await net.resolve(mid), undefined);
      assertEquals(net.asked(), 4);
      net.restart(mid);
      net.answer(picture);
      assertEquals((await Deno.stat((await net.resolve(mid))!)).size, 8);
    });
  });
}

Deno.test(
  "a failed download waits before the next try, then recovers",
  async () => {
    await withAvatars(async (net) => {
      const mid = "u" + "3".repeat(32);
      net.restart(mid);
      net.answer(timeout);
      assertEquals(await net.resolve(mid), undefined);
      net.answer(picture);
      assertEquals(net.now(mid), undefined);
      assertEquals(await net.resolve(mid), undefined);
      assertEquals(net.asked(), 0);
      net.advance(5 * 60_000);
      const path = await net.resolve(mid);
      assertEquals(net.asked(), 1);
      assertEquals(net.now(mid), path);
    });
  },
);
