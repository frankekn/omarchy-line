import { assert, assertEquals, assertRejects } from "@std/assert";
import type { Client, TalkMessage } from "@evex/linejs";
import {
  cursors,
  rememberRaw,
  unsentBeforePublication,
} from "./modules/caches.ts";
import { MEDIA_DIR, messageStore } from "./modules/env.ts";
import { mediaSource } from "./modules/media-backfill.ts";
import { handleMediaCommand } from "./modules/mediacommands.ts";
import { liftRestriction, restriction } from "./modules/restriction.ts";
import {
  bumpSessionGeneration,
  inPushWork,
  sessionGeneration,
  setClient,
} from "./modules/session.ts";
import { writeState } from "./modules/state.ts";
import { RESTRICTED_TEXT } from "./modules/text.ts";

// The real halt persists state. Only exercise it in a child with an isolated
// state directory and no network permission.
Deno.test("manual transfers reserve preview capacity and recheck queued work before LINE", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const result = await new Deno.Command(Deno.execPath(), {
      cwd: new URL(".", import.meta.url),
      args: [
        "run",
        "--cached-only",
        "--allow-env",
        "--allow-read",
        `--allow-write=${dir}`,
        "mediacommands_test.ts",
        dir,
      ],
      env: { XDG_STATE_HOME: dir, ENIL_PROFILE: "" },
    }).output();
    assert(result.success, new TextDecoder().decode(result.stderr));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

if (import.meta.main) {
  assert(Deno.args[0] && MEDIA_DIR.startsWith(`${Deno.args[0]}/enil/`));
  await Deno.mkdir(MEDIA_DIR, { recursive: true });
  let history = 0;
  const owner = {
    base: {
      push: { conns: [] },
      talk: {
        getPreviousMessagesV2WithRequest() {
          history++;
          throw new Error("unexpected history fetch");
        },
      },
    },
  } as unknown as Client;
  setClient(owner);
  const starts: string[] = [];
  let gate = Promise.withResolvers<void>();
  const send = (id: string, cmd = "preview", signal?: AbortSignal) => {
    cursors.set(id, {
      chat: "test",
      messageId: BigInt(id),
      deliveredTime: 1n,
      contentType: "VIDEO",
    });
    rememberRaw(
      id,
      { id, contentType: "VIDEO" } as unknown as TalkMessage["raw"],
    );
    return handleMediaCommand({
      cmd,
      messageId: id,
      chat: "test",
      invalidate: true,
    }, {
      owner,
      generation: sessionGeneration,
      signal,
      async wrap(raw) {
        starts.push(id);
        if (id === "10") {
          await gate.promise;
          throw { data: { code: "ABUSE_BLOCK" } };
        }
        return {
          raw,
          async getData() {
            if (id !== "4") await gate.promise;
            assert(
              inPushWork(),
              "metadata fetch must inherit the restriction guard",
            );
            if (id === "20") throw new Error("EXCESSIVE_ACCESS");
            return new Blob(["x"]);
          },
        } as unknown as TalkMessage;
      },
    });
  };
  const downloads = ["1", "2", "3"].map((id) => send(id, "download"));
  for (let i = 0; i < 100 && starts.length < 2; i++) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assertEquals(starts.length, 2);
  assertEquals((await send("4"))?.ok, true);
  assertEquals(starts.length, 3);
  gate.resolve();
  assertEquals((await Promise.all(downloads)).map((r) => r?.ok), [
    true,
    true,
    true,
  ]);

  for (const first of [10, 20, 30, 40]) {
    gate = Promise.withResolvers<void>();
    const running = [0, 1, 2].map((n) => send(String(first + n)));
    const waiting = send(String(first + 3));
    const abort = new AbortController();
    const cancelled = send(String(first + 4), "preview", abort.signal);
    abort.abort();
    await assertRejects(() => cancelled, DOMException);
    if (first === 30) unsentBeforePublication.set("33", true);
    if (first === 40) bumpSessionGeneration();
    gate.resolve();
    const results = await Promise.all(running);
    assertEquals((await waiting)?.ok, false);
    assert(
      !starts.includes(String(first + 3)) &&
        !starts.includes(String(first + 4)),
    );
    if (first < 30) {
      assertEquals(results[0]?.error, RESTRICTED_TEXT);
      assert(restriction);
      liftRestriction();
    }
  }
  const disk = Promise.withResolvers<null>();
  const cursor = cursors.get("1")!;
  const pending = mediaSource("99", cursor, owner, sessionGeneration, {
    get: () => disk.promise,
    append: messageStore.append.bind(messageStore),
  }, () => {
    throw new Error("unexpected wrap");
  });
  bumpSessionGeneration();
  disk.resolve(null);
  assertEquals(await pending, { error: "尚未登入" });
  assertEquals(history, 0);

  await Deno.writeTextFile(`${MEDIA_DIR}/70-preview`, "small");
  cursors.set("70", {
    chat: "test",
    messageId: 70n,
    deliveredTime: 1n,
    contentType: "IMAGE",
  });
  rememberRaw(
    "70",
    { id: "70", contentType: "IMAGE" } as unknown as TalkMessage["raw"],
  );
  const download = async (original?: boolean) => {
    const reply = await handleMediaCommand(
      { cmd: "download", messageId: "70", chat: "test", original },
      {
        owner,
        generation: sessionGeneration,
        wrap: (raw) =>
          Promise.resolve(
            {
              raw,
              getData: () => Promise.resolve(new Blob(["full size"])),
            } as unknown as TalkMessage,
          ),
      },
    );
    assert(reply?.ok, String(reply?.error));
    return await Deno.readTextFile((reply.data as { path: string }).path);
  };
  assertEquals(await download(), "small");
  assertEquals(await download(true), "full size");
  await writeState();
}
