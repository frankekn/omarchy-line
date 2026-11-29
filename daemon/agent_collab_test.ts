import { assert, assertEquals, assertThrows } from "@std/assert";
import { TextLineStream } from "@std/streams/text-line-stream";
import {
  createSendRateLimiter,
  isMentioningMe,
  subscribeSocketEvents,
  validateLocalWebhookUrl,
  type WatchFrame,
} from "./ctl-core.ts";
import {
  createDraftStore,
  DRAFT_SUGGESTIONS_PER_CHAT_MAX,
} from "./modules/drafts.ts";
import { parseReadReceiptMode, shouldSendReadReceipt } from "./modules/env.ts";
import { createMessageIndex } from "./modules/index.ts";
import { searchArgs } from "./modules/search.ts";
import { createMessageStore } from "./modules/store.ts";

const ME = "u" + "0".repeat(31) + "1";
const PEER = "u" + "a".repeat(31) + "2";
const CHAT_A = "c" + "a".repeat(31);
const CHAT_B = "c" + "b".repeat(31);

Deno.test("createDraftStore manages drafts, suggested-draft queue, validation, caps, and atomic 0600 persistence", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-drafts-" });
  try {
    const path = `${dir}/drafts.json`;
    const store = createDraftStore(path);
    await store.load();
    assertEquals(store.list(), { drafts: [], suggestions: [] });

    // Validation failures
    const badChat = store.setDraft("../bad", "hi");
    assert(badChat && "error" in badChat);
    const badReply = store.setDraft(CHAT_A, "hi", { replyTo: "not-a-num" });
    assert(badReply && "error" in badReply);
    assert("error" in store.suggest({ chat: CHAT_A, text: "   " }));

    // Set human/agent drafts
    const d1 = store.setDraft(CHAT_A, "unfinished note", {
      replyTo: "12345",
      source: "human",
    });
    assert(d1 && !("error" in d1));
    assertEquals(d1.chat, CHAT_A);
    assertEquals(d1.replyTo, "12345");
    assertEquals(d1.source, "human");

    // Empty text without replyTo deletes draft
    assertEquals(store.setDraft(CHAT_A, "", {}), null);
    assertEquals(store.list(CHAT_A).drafts, []);

    const d2 = store.setDraft(CHAT_A, "agent draft", { source: "agent" });
    assert(d2 && !("error" in d2));

    // Suggested draft queue cap (20 per chat)
    const ids: string[] = [];
    for (let i = 0; i < DRAFT_SUGGESTIONS_PER_CHAT_MAX + 3; i++) {
      const s = store.suggest({
        chat: CHAT_A,
        text: `suggestion ${i}`,
        note: i === 22 ? "latest rationale" : undefined,
        by: "triage-bot",
      });
      assert(!("error" in s));
      ids.push(s.id);
    }
    const listA = store.list(CHAT_A);
    assertEquals(listA.suggestions.length, DRAFT_SUGGESTIONS_PER_CHAT_MAX);
    assertEquals(listA.suggestions[0].text, "suggestion 3");
    assertEquals(
      listA.suggestions[DRAFT_SUGGESTIONS_PER_CHAT_MAX - 1].note,
      "latest rationale",
    );

    const lastId = ids[ids.length - 1];
    assertEquals(store.getSuggestion(CHAT_A, lastId)?.text, "suggestion 22");

    await store.save();
    const st = await Deno.stat(path);
    assertEquals((st.mode ?? 0) & 0o777, 0o600);

    // Reload in fresh instance
    const reloaded = createDraftStore(path);
    await reloaded.load();
    assertEquals(reloaded.list(CHAT_A).drafts.length, 1);
    assertEquals(
      reloaded.list(CHAT_A).suggestions.length,
      DRAFT_SUGGESTIONS_PER_CHAT_MAX,
    );

    // Dismiss removes item
    const dismissed = reloaded.dismiss(CHAT_A, lastId);
    assertEquals(dismissed?.id, lastId);
    assertEquals(reloaded.getSuggestion(CHAT_A, lastId), null);
    assertEquals(reloaded.dismiss(CHAT_A, "missing-id"), null);

    // Corrupt file recovery starts empty cleanly
    await Deno.writeTextFile(path, "{corrupt json");
    const recovered = createDraftStore(path);
    await recovered.load();
    assertEquals(recovered.list(), { drafts: [], suggestions: [] });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("read-receipt mode policy handles default, manual, and off cleanly", () => {
  assertEquals(parseReadReceiptMode(undefined), "default");
  assertEquals(parseReadReceiptMode("default"), "default");
  assertEquals(parseReadReceiptMode("manual"), "manual");
  assertEquals(parseReadReceiptMode("off"), "off");
  assertEquals(parseReadReceiptMode("bogus"), "default");

  assertEquals(shouldSendReadReceipt("default", "history", false), true);
  assertEquals(shouldSendReadReceipt("default", "markRead", false), true);

  assertEquals(shouldSendReadReceipt("manual", "history", false), false);
  assertEquals(shouldSendReadReceipt("manual", "history", true), false);
  assertEquals(shouldSendReadReceipt("manual", "markRead", false), false);
  assertEquals(shouldSendReadReceipt("manual", "markRead", true), true);

  assertEquals(shouldSendReadReceipt("off", "history", true), false);
  assertEquals(shouldSendReadReceipt("off", "markRead", true), false);
});

Deno.test("messageIndex.listRecalled inspects pre-recall content while search() still excludes recalled rows", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-recalled-" });
  try {
    const messagesDir = `${dir}/messages`;
    const dbPath = `${dir}/index.db`;
    const index = createMessageIndex(dbPath);
    try {
      const store = createMessageStore(messagesDir, {
        onWrite: index.storeObserver,
      });
      store.append(ME, CHAT_A, [
        {
          id: "100",
          from: PEER,
          to: CHAT_A,
          createdTime: 1_700_000_000_100,
          contentType: "NONE",
          text: "secret code 9941",
        },
        {
          id: "101",
          from: PEER,
          to: CHAT_A,
          createdTime: 1_700_000_000_200,
          contentType: "NONE",
          text: "normal visible message",
        },
      ]);
      store.append(ME, CHAT_B, [
        {
          id: "200",
          from: PEER,
          to: CHAT_B,
          createdTime: 1_700_000_000_300,
          contentType: "FILE",
          contentMetadata: { FILE_NAME: "recalled-contract.pdf" },
        },
      ]);
      store.tombstone(ME, CHAT_A, "100");
      store.tombstone(ME, CHAT_B, "200");
      await store.flush();

      // Standard search must NOT expose recalled text
      const regularArgs = searchArgs({ q: "secret" });
      assert(!("error" in regularArgs));
      assertEquals(index.search(ME, regularArgs, () => false).hits.length, 0);

      // Opt-in listRecalled returns newest first and respects filters
      const all = index.listRecalled(ME);
      assertEquals(all.length, 2);
      assertEquals(all[0].chat, CHAT_B);
      assertEquals(all[0].id, "200");
      assertEquals(all[0].recalledText, "recalled-contract.pdf");
      assertEquals(all[1].chat, CHAT_A);
      assertEquals(all[1].id, "100");
      assertEquals(all[1].recalledText, "secret code 9941");

      assertEquals(
        index.listRecalled(ME, { chat: CHAT_A, messageId: "100" }).map((r) =>
          r.recalledText
        ),
        ["secret code 9941"],
      );

      // Fresh index rebuild from JSONL retains recalled records accurately
      index.close();
      await Deno.remove(dbPath);
      const rebuilt = createMessageIndex(dbPath);
      try {
        await rebuilt.syncAccount(ME, messagesDir);
        assertEquals(
          rebuilt.listRecalled(ME, { chat: CHAT_A }).map((r) => r.recalledText),
          ["secret code 9941"],
        );
      } finally {
        rebuilt.close();
      }
    } finally {
      index.close();
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("validateLocalWebhookUrl restricts webhooks to loopback HTTP/HTTPS", () => {
  assertEquals(
    validateLocalWebhookUrl("http://127.0.0.1:8080/hook").hostname,
    "127.0.0.1",
  );
  assertEquals(
    validateLocalWebhookUrl("http://localhost:3000/events").hostname,
    "localhost",
  );
  assertEquals(
    validateLocalWebhookUrl("https://[::1]:8443/hook").hostname,
    "[::1]",
  );
  assertThrows(
    () => validateLocalWebhookUrl("https://example.com/hook"),
    Error,
    "loopback",
  );
  assertThrows(
    () => validateLocalWebhookUrl("file:///tmp/hook"),
    Error,
    "http:",
  );
  assertThrows(() => validateLocalWebhookUrl("not a url"), Error, "Invalid");
});

Deno.test("isMentioningMe matches direct mid or all=true mentions only on message events", () => {
  assertEquals(
    isMentioningMe({
      kind: "message",
      message: { mentions: [{ mid: ME, start: 0, end: 4 }] },
    }, ME),
    true,
  );
  assertEquals(
    isMentioningMe({
      kind: "message",
      message: { mentions: [{ all: true, start: 0, end: 4 }] },
    }, ME),
    true,
  );
  assertEquals(
    isMentioningMe({
      kind: "message",
      message: { mentions: [{ mid: PEER, start: 0, end: 4 }] },
    }, ME),
    false,
  );
  assertEquals(
    isMentioningMe({
      kind: "reaction",
      message: { mentions: [{ all: true }] },
    }, ME),
    false,
  );
});

Deno.test("createSendRateLimiter enforces sliding 60-second window", () => {
  let clock = 500_000;
  const limiter = createSendRateLimiter(2, () => clock);
  limiter.consume("send");
  clock += 10_000;
  limiter.consume("send");
  assertThrows(() => limiter.consume("send"), Error, "ENIL_AGENT_RATE_LIMIT");
  // After 50s (total 60s since first send), first slot frees up
  clock += 50_000;
  limiter.consume("send");
  assertThrows(() => limiter.consume("send"), Error, "ENIL_AGENT_RATE_LIMIT");
});

Deno.test("subscribeSocketEvents replays missed events, deduplicates overlapping push, and aborts cleanly", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-watch-" });
  const sockPath = `${dir}/sock`;
  const listener = Deno.listen({ transport: "unix", path: sockPath });
  const received: WatchFrame[] = [];
  const ctrl = new AbortController();

  const serverTask = (async () => {
    const conn = await listener.accept();
    try {
      const lines = conn.readable
        .pipeThrough(new TextDecoderStream())
        .pipeThrough(new TextLineStream());
      for await (const line of lines) {
        if (!line.trim()) continue;
        const req = JSON.parse(line) as { id: string; cmd: string };
        assertEquals(req.cmd, "subscribe");
        const enc = new TextEncoder();
        // Catch-up reply with seq 2
        const reply = JSON.stringify({
          id: req.id,
          ok: true,
          data: {
            bootId: "b1",
            streamId: "s1",
            events: [{ seq: 2, kind: "message", chat: CHAT_A }],
          },
        }) + "\n";
        await conn.write(enc.encode(reply));
        // Duplicate push seq 2 (should be deduplicated) followed by new seq 3
        await conn.write(
          enc.encode(
            JSON.stringify({
              event: { seq: 2, kind: "message", chat: CHAT_A },
              boot: "b1",
              streamId: "s1",
            }) + "\n",
          ),
        );
        await conn.write(
          enc.encode(
            JSON.stringify({
              event: { seq: 3, kind: "draft", chat: CHAT_A },
              boot: "b1",
              streamId: "s1",
            }) + "\n",
          ),
        );
        break;
      }
    } finally {
      try {
        conn.close();
      } catch { /* closed */ }
    }
  })();

  try {
    await subscribeSocketEvents(
      sockPath,
      { sinceSeq: 1, chat: CHAT_A },
      (frame) => {
        received.push(frame);
        if (received.length === 2) ctrl.abort();
      },
      ctrl.signal,
    );
    await serverTask;
    assertEquals(received.length, 2);
    assertEquals(
      "event" in received[0] ? received[0].event.seq : -1,
      2,
    );
    assertEquals(
      "event" in received[1] ? received[1].event.seq : -1,
      3,
    );
  } finally {
    try {
      listener.close();
    } catch { /* closed */ }
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("socket.ts declares approvingDrafts lock at module scope before handle()", async () => {
  const src = await Deno.readTextFile(
    new URL("./modules/socket.ts", import.meta.url),
  );
  const lockAt = src.indexOf("const approvingDrafts = new Set<string>();");
  const handleAt = src.indexOf("async function handle(");
  assertEquals(lockAt > 0 && handleAt > lockAt, true);
  assertEquals(
    src.indexOf("const approvingDrafts = new Set<string>();", lockAt + 1),
    -1,
  );
});

Deno.test("draftStore binds ownerMid, clears on logout or account switch, and preserves same owner", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-drafts-owner-" });
  try {
    const path = `${dir}/drafts.json`;
    // Legacy file without ownerMid is adopted by the first logged-in account.
    await Deno.writeTextFile(
      path,
      JSON.stringify({
        version: 1,
        drafts: [{
          chat: CHAT_A,
          text: "legacy",
          updatedAt: 1,
          source: "human",
        }],
        suggestions: [],
      }),
    );
    const store = createDraftStore(path);
    await store.load();
    assertEquals(store.bindOwner(ME), true);
    assertEquals(store.list(CHAT_A).drafts.length, 1);
    store.suggest({ chat: CHAT_A, text: "for ME" });
    await store.save();

    // Reload as same owner preserves drafts & suggestions.
    const same = createDraftStore(path);
    await same.load();
    assertEquals(same.bindOwner(ME), false);
    assertEquals(same.list(CHAT_A).drafts.length, 1);
    assertEquals(same.list(CHAT_A).suggestions.length, 1);

    // Switching to another account clears previous owner's drafts & suggestions.
    assertEquals(same.bindOwner(PEER), true);
    assertEquals(same.list(), { drafts: [], suggestions: [] });
    same.setDraft(CHAT_B, "for PEER");
    await same.save();

    // clearAll() clears everything on logout.
    assertEquals(same.clearAll(), true);
    await same.save();
    const afterLogout = createDraftStore(path);
    await afterLogout.load();
    assertEquals(afterLogout.list(), { drafts: [], suggestions: [] });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("createSendRateLimiter persists sliding window across separate processes/instances", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-ratelimit-" });
  try {
    const statePath = `${dir}/agent-rate-limit.json`;
    let clock = 1_000_000;
    const cli1 = createSendRateLimiter(2, () => clock, { statePath });
    const cli2 = createSendRateLimiter(2, () => clock, { statePath });
    const mcp = createSendRateLimiter(2, () => clock, { statePath });

    cli1.consume("send");
    clock += 10_000;
    cli2.consume("reply");
    assertThrows(
      () => mcp.consume("send_message"),
      Error,
      "ENIL_AGENT_RATE_LIMIT",
    );

    clock += 50_000;
    mcp.consume("send_message");
    assertThrows(() => cli1.consume("send"), Error, "ENIL_AGENT_RATE_LIMIT");

    const st = await Deno.stat(statePath);
    assertEquals((st.mode ?? 0) & 0o777, 0o600);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("createSendRateLimiter fails closed when persisted state is corrupt, malformed, or unreadable", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-ratelimit-failclosed-" });
  try {
    const statePath = `${dir}/agent-rate-limit.json`;
    const limiter = createSendRateLimiter(5, () => 1_000_000, { statePath });

    await Deno.writeTextFile(statePath, "{not-json", { mode: 0o600 });
    assertThrows(() => limiter.consume("send"), Error, "ENIL_AGENT_RATE_LIMIT");
    assertEquals(await Deno.readTextFile(statePath), "{not-json");

    for (
      const bad of [
        "{}",
        "null",
        JSON.stringify({ timestamps: "nope" }),
        JSON.stringify({ timestamps: [1_000_000, "bad"] }),
      ]
    ) {
      await Deno.writeTextFile(statePath, bad, { mode: 0o600 });
      assertThrows(
        () => limiter.consume("send"),
        Error,
        "ENIL_AGENT_RATE_LIMIT",
      );
    }

    const dirStatePath = `${dir}/state-is-a-dir`;
    await Deno.mkdir(dirStatePath, { mode: 0o700 });
    const dirLimiter = createSendRateLimiter(5, () => 1_000_000, {
      statePath: dirStatePath,
    });
    assertThrows(
      () => dirLimiter.consume("send"),
      Error,
      "ENIL_AGENT_RATE_LIMIT",
    );

    if (Deno.uid() !== 0) {
      await Deno.writeTextFile(statePath, JSON.stringify({ timestamps: [] }), {
        mode: 0o600,
      });
      await Deno.chmod(statePath, 0o000);
      try {
        assertThrows(
          () => limiter.consume("send"),
          Error,
          "ENIL_AGENT_RATE_LIMIT",
        );
      } finally {
        await Deno.chmod(statePath, 0o600);
      }
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("socket.ts gates events and draft dispatch behind logged-in client check", async () => {
  const src = await Deno.readTextFile(
    new URL("./modules/socket.ts", import.meta.url),
  );
  const authGateAt = src.indexOf(
    'if (!client) return { ok: false, error: "尚未登入" };',
  );
  assert(authGateAt > 0);
  const eventDispatchAt = src.indexOf(
    "const eventReply = handleEventCommand(",
  );
  assert(
    eventDispatchAt > authGateAt,
    "event commands must come after !client gate",
  );
  const draftDispatchAt = src.indexOf(
    "const draftReply = handleDraftCommand(",
  );
  assert(
    draftDispatchAt > authGateAt,
    "draft commands must come after !client gate",
  );
});

Deno.test("logoutClaimed preserves persisted drafts on transient failure and clears on terminal logout", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-login-drafts-" });
  const daemonDir = new URL(".", import.meta.url).pathname;
  const script = `
    import { draftStore, eventLog, messageIndex, STATE_DIR } from "./modules/env.ts";
    import { logoutClaimed } from "./modules/login.ts";
    await Deno.mkdir(STATE_DIR, { recursive: true, mode: 0o700 });
    draftStore.bindOwner("${ME}");
    draftStore.setDraft("${CHAT_A}", "keep across transient failure");
    await draftStore.save();
    await logoutClaimed(false, false, null);
    const transientMem = draftStore.list("${CHAT_A}").drafts.length;
    const transientDisk = JSON.parse(await Deno.readTextFile(\`\${STATE_DIR}/drafts.json\`)).drafts.length;
    await logoutClaimed(true, true, null);
    const terminalMem = draftStore.list("${CHAT_A}").drafts.length;
    const terminalDisk = JSON.parse(await Deno.readTextFile(\`\${STATE_DIR}/drafts.json\`)).drafts.length;
    eventLog.close();
    messageIndex.close();
    console.log(JSON.stringify({ transientMem, transientDisk, terminalMem, terminalDisk }));
  `;
  try {
    const out = await new Deno.Command(Deno.execPath(), {
      cwd: daemonDir,
      args: ["eval", "--config=deno.json", script],
      env: { ...Deno.env.toObject(), XDG_STATE_HOME: dir },
      stdout: "piped",
      stderr: "piped",
    }).output();
    const stderr = new TextDecoder().decode(out.stderr);
    const stdout = new TextDecoder().decode(out.stdout).trim();
    assertEquals(out.success, true, stderr);
    const lastLine = stdout.split("\n").pop() ?? "";
    assertEquals(JSON.parse(lastLine), {
      transientMem: 1,
      transientDisk: 1,
      terminalMem: 0,
      terminalDisk: 0,
    });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("createDraftStore.save coalesces burst saves and preserves mid-flight follow-up writes", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-draft-coalesce-" });
  try {
    const path = `${dir}/drafts.json`;
    const store = createDraftStore(path);

    // Same-tick burst of 20 saves coalesces into one queued promise.
    const burst: Promise<void>[] = [];
    for (let i = 0; i < 20; i++) {
      store.setDraft(CHAT_A, `burst-${i}`);
      burst.push(store.save());
    }
    assert(burst.every((p) => p === burst[0]));

    // Yield one microtask so the first save begins writing, then trigger a follow-up.
    await Promise.resolve();
    store.setDraft(CHAT_B, "mid-flight-follow-up");
    const followUp = store.save();
    assert(followUp !== burst[0]);

    await Promise.all([...burst, followUp]);

    const onDisk = JSON.parse(await Deno.readTextFile(path)) as {
      drafts: Array<{ chat: string; text: string }>;
    };
    const byChat = new Map(onDisk.drafts.map((d) => [d.chat, d.text]));
    assertEquals(byChat.get(CHAT_A), "burst-19");
    assertEquals(byChat.get(CHAT_B), "mid-flight-follow-up");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
