import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  assertCanDraft,
  assertCanSend,
  assertCanUseRaw,
  assertWritable,
  createSendRateLimiter,
  filterProfilesReply,
  listChatsLocal,
  policyFromEnv,
  rateLimitStatePath,
  resolveProfile,
  sendSocketCommand,
  shouldRefundSendQuota,
  writeAll,
} from "./ctl-core.ts";
import {
  CHAT_ACTIONS,
  createMcpHandler,
  MCP_PROTOCOL_VERSIONS,
  type McpHandler,
  mcpTools,
} from "./enil-mcp.ts";
import { buildMentionMeta } from "./modules/protocol.ts";

function fakeEnv(entries: Record<string, string>) {
  return { get: (k: string) => entries[k] };
}

Deno.test("policyFromEnv, resolveProfile, and guardrail assertions enforce lock, readonly, draft-only, and allowChats", () => {
  const open = policyFromEnv(fakeEnv({}));
  assertEquals(open, {
    lockedProfile: null,
    readOnly: false,
    draftOnly: false,
    allowChats: null,
    rateLimitPerMin: 0,
  });
  assertEquals(resolveProfile(undefined, open, "stella"), "stella");
  assertEquals(resolveProfile("default", open, "stella"), "default");

  const locked = policyFromEnv(
    fakeEnv({ ENIL_LOCK_PROFILE: "stella", ENIL_READONLY: "1" }),
  );
  assertEquals(locked, {
    lockedProfile: "stella",
    readOnly: true,
    draftOnly: false,
    allowChats: null,
    rateLimitPerMin: 0,
  });
  assertEquals(resolveProfile(undefined, locked, "default"), "stella");
  assertEquals(resolveProfile("stella", locked, "default"), "stella");
  assertThrows(() => resolveProfile("default", locked), Error, "locked");
  assertThrows(() => assertWritable(locked, "send"), Error, "ENIL_READONLY");

  const guarded = policyFromEnv(
    fakeEnv({
      ENIL_LOCK_PROFILE: "stella",
      ENIL_AGENT_DRAFT_ONLY: "1",
      ENIL_ALLOW_CHATS: "u1, c1, u1",
      ENIL_AGENT_RATE_LIMIT: "10",
    }),
  );
  assertEquals(guarded, {
    lockedProfile: "stella",
    readOnly: false,
    draftOnly: true,
    allowChats: ["u1", "c1"],
    rateLimitPerMin: 10,
  });
  assertCanDraft(guarded, "suggest_draft", "u1");
  assertThrows(
    () => assertCanDraft(guarded, "suggest_draft", "u9"),
    Error,
    "ENIL_ALLOW_CHATS",
  );
  assertThrows(
    () => assertCanSend(guarded, "send", "u1"),
    Error,
    "ENIL_AGENT_DRAFT_ONLY",
  );
  assertThrows(
    () => policyFromEnv(fakeEnv({ ENIL_ALLOW_CHATS: "bad/mid" })),
    Error,
    "ENIL_ALLOW_CHATS",
  );
  assertThrows(
    () => policyFromEnv(fakeEnv({ ENIL_AGENT_RATE_LIMIT: "-1" })),
    Error,
    "ENIL_AGENT_RATE_LIMIT",
  );
});

Deno.test("listChatsLocal filters hidden, unread, query, and limit without socket access", async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-ctl-chats-" });
  try {
    const dir = `${base}/profiles/stella`;
    await Deno.mkdir(dir, { recursive: true });
    await Deno.writeTextFile(
      `${dir}/state.json`,
      JSON.stringify({
        chats: [
          { mid: "u1", name: "Alice", unread: 3, lastText: "invoice ready" },
          {
            mid: "u2",
            name: "Bob",
            unread: 0,
            lastText: "see you",
            official: true,
            category: "Work",
          },
          { mid: "u3", name: "Hidden", unread: 5, hidden: true },
          { mid: "c1", name: "Team Ops", unread: 1, lastText: "deploy ok" },
        ],
      }),
    );

    const all = await listChatsLocal(base, "stella");
    assertEquals(all.total, 3);
    assertEquals(all.chats.map((c) => c.mid), ["u1", "u2", "c1"]);

    const hidden = await listChatsLocal(base, "stella", { hidden: true });
    assertEquals(hidden.chats.map((c) => c.mid), ["u3"]);

    const unread = await listChatsLocal(base, "stella", { unreadOnly: true });
    assertEquals(unread.chats.map((c) => c.mid), ["u1", "c1"]);

    const searched = await listChatsLocal(base, "stella", {
      query: "INVOICE",
      limit: 1,
    });
    assertEquals(searched.chats.map((c) => c.mid), ["u1"]);
    const official = all.chats.find((c) => c.mid === "u2");
    assertEquals(official?.official, true);
    assertEquals(official?.category, "Work");
    assertEquals(all.chats.find((c) => c.mid === "u1")?.official, undefined);
  } finally {
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("MCP without host files never takes or returns a host path", async () => {
  const policy = {
    lockedProfile: null,
    readOnly: false,
    draftOnly: false,
    allowChats: null,
    rateLimitPerMin: 0,
  };
  const calls: unknown[] = [];
  const handle = createMcpHandler({
    baseDir: "/nonexistent",
    policy,
    hostFiles: false,
    sendCommand: (_sock, payload) => {
      calls.push(payload);
      return Promise.resolve({
        ok: true,
        id: "m1",
        avatarPath: "/nonexistent/media/a.jpg",
        note: "open '/nonexistent/drafts.json'",
      });
    },
  });
  const list = await handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const tools = (list?.result as {
    tools: { name: string; inputSchema: { properties: object } }[];
  }).tools;
  assertEquals(
    tools.map((tool) => tool.name),
    mcpTools(policy).map((tool) => tool.name),
  );
  for (const tool of tools) {
    assertEquals("path" in tool.inputSchema.properties, false, tool.name);
  }
  const call = (name: string) =>
    handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name,
        arguments: { chat: "u1", path: "/etc/passwd", text: "hi" },
      },
    });
  const refused = await call("send_file");
  assertEquals((refused?.result as { isError?: boolean }).isError, true);
  assertEquals(calls, []);
  const text = (reply: Record<string, unknown> | null) =>
    (reply?.result as { content: { text: string }[] }).content[0].text;
  assertEquals(JSON.parse(text(await call("send_message"))), {
    ok: true,
    id: "m1",
    note: "open '<state>/drafts.json'",
  });
  assertEquals(calls, [{ cmd: "send", chat: "u1", text: "hi" }]);
  const missing = text(await call("list_chats"));
  assertEquals(missing.includes("/nonexistent"), false, missing);
});

Deno.test("remote MCP hides the state directory behind a symlink too", async () => {
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: "enil-" }));
  const real = `${dir}/on-another-disk`;
  try {
    await Deno.mkdir(real, { recursive: true });
    await Deno.symlink(real, `${dir}/link`);
    for (const baseDir of [`${dir}/link`, real]) {
      const run = async (
        sendCommand: () => Promise<Record<string, unknown>>,
      ) => {
        const reply = await createMcpHandler({
          baseDir,
          policy: policyFromEnv(fakeEnv({})),
          hostFiles: false,
          sendCommand,
        })({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "send_message",
            arguments: { chat: "u1", text: "hi" },
          },
        });
        return (reply?.result as { content: { text: string }[] }).content[0]
          .text;
      };
      assertEquals(
        JSON.parse(
          await run(() =>
            Promise.resolve({
              ok: false,
              error: `找不到檔案: ${real}/media/a.csv`,
              avatarPath: `${real}/media/a.jpg`,
              stage: `${baseDir}/media/b.jpg`,
            })
          ),
        ),
        { ok: false, error: "找不到檔案: <state>/media/a.csv" },
      );
      assertEquals(
        await run(() => Promise.reject(new Error(`open '${real}/enil.sock'`))),
        "open '<state>/enil.sock'",
      );
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("remote MCP carries file content in its messages", async () => {
  const sent: { profile: string; name: string; text: string }[] = [];
  const calls: Record<string, unknown>[] = [];
  const stored: Record<string, { mimeType: string; bytes: Uint8Array }> = {
    "/state/media/p.jpg": {
      mimeType: "image/jpeg",
      bytes: new Uint8Array([255, 216, 0]),
    },
    "/state/media/note": {
      mimeType: "application/octet-stream",
      bytes: new TextEncoder().encode("第一行"),
    },
    "/state/media/pdf": {
      mimeType: "application/pdf",
      bytes: new TextEncoder().encode("%PDF-1.4"),
    },
    "/state/media/zip": {
      mimeType: "application/octet-stream",
      bytes: new Uint8Array([80, 75, 0, 1]),
    },
  };
  let path = "/state/media/p.jpg";
  let ok = true;
  const handle = createMcpHandler({
    baseDir: "/state",
    policy: {
      lockedProfile: null,
      readOnly: false,
      draftOnly: false,
      allowChats: null,
      rateLimitPerMin: 0,
    },
    hostFiles: false,
    sendCommand: (_sock, payload) => {
      calls.push(payload);
      return Promise.resolve(
        ok ? { ok, data: { path } } : { ok, error: "expired" },
      );
    },
  });
  const files = {
    read: (_profile: string, path: string) => Promise.resolve(stored[path]),
    send: <T>(
      profile: string,
      name: string,
      bytes: Uint8Array<ArrayBuffer>,
      send: (path: string) => Promise<T>,
    ) => {
      sent.push({ profile, name, text: new TextDecoder().decode(bytes) });
      return send("/state/media/web-uploads/x");
    },
  };
  const call = async (name: string, args: Record<string, unknown>) => {
    calls.length = 0;
    sent.length = 0;
    const reply = await handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: { chat: "u1", ...args } },
    }, files);
    return reply?.result as {
      isError?: boolean;
      content: Record<string, unknown>[];
    };
  };

  for (
    const [args, text] of [
      [{ text: "a,b" }, "a,b"],
      [{ data: "aGk=", original: true }, "hi"],
      [{ text: "" }, ""],
    ] as const
  ) {
    const reply = await call("send_file", { name: "a.csv", ...args });
    assertEquals(reply.isError, undefined);
    assertEquals(sent, [{ profile: "default", name: "a.csv", text }]);
    assertEquals(calls, [
      {
        cmd: "sendFile",
        chat: "u1",
        path: "/state/media/web-uploads/x",
        ...("original" in args ? { original: true } : {}),
      },
    ]);
    assertEquals(JSON.stringify(reply).includes("/state"), false);
  }
  for (
    const args of [
      {},
      { text: "a", data: "aGk=" },
      { data: "not base64!" },
      { path: "/etc/passwd" },
    ]
  ) {
    const reply = await call("send_file", { name: "a.csv", ...args });
    assertEquals(reply.isError, true, JSON.stringify(args));
    assertEquals([sent, calls], [[], []]);
  }

  const image = await call("download_media", { messageId: "7" });
  assertEquals(calls, [
    { cmd: "download", chat: "u1", messageId: "7", original: true },
  ]);
  assertEquals(image.content.slice(1), [
    { type: "image", data: "/9gA", mimeType: "image/jpeg" },
  ]);
  assertEquals(JSON.stringify(image).includes("/state"), false);
  await call("download_media", { messageId: "7", thumbnail: true });
  assertEquals(calls, [{ cmd: "preview", chat: "u1", messageId: "7" }]);
  path = "/state/media/note";
  assertEquals(
    (await call("download_media", { messageId: "8" })).content.slice(1),
    [{
      type: "resource",
      resource: {
        uri: "line:message/8",
        mimeType: "text/plain",
        text: "第一行",
      },
    }],
  );
  path = "/state/media/zip";
  assertEquals(
    (await call("download_album_photo", { albumId: "a", oid: "o1" })).content
      .slice(1),
    [{
      type: "resource",
      resource: {
        uri: "line:album-photo/o1",
        mimeType: "application/octet-stream",
        blob: "UEsAAQ==",
      },
    }],
  );
  path = "/state/media/pdf";
  assertEquals(
    (await call("download_media", { messageId: "10" })).content[1].resource,
    {
      uri: "line:message/10",
      mimeType: "application/pdf",
      blob: "JVBERi0xLjQ=",
    },
  );
  ok = false;
  assertEquals(
    (await call("download_media", { messageId: "9" })).content.length,
    1,
  );
});

Deno.test("a command the daemon took but did not answer warns against repeating it", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-ctl-timeout-" });
  const listener = Deno.listen({ transport: "unix", path: `${dir}/sock` });
  const send = (timeoutMs: number) =>
    assertRejects(
      () => sendSocketCommand(`${dir}/sock`, { cmd: "send" }, timeoutMs),
      Error,
      "may still take effect",
    );
  try {
    const silent = listener.accept();
    const late = await send(50);
    assertEquals(late.message.startsWith("No reply from the daemon"), true);
    assert(late.cause instanceof Error);
    (await silent).close();
    const dropped = listener.accept().then(async (conn) => {
      await conn.read(new Uint8Array(1024));
      conn.close();
    });
    const closed = await send(5_000);
    assertEquals(closed.message.startsWith("The daemon closed"), true);
    await dropped;
  } finally {
    listener.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("MCP initialize answers the newest version up to the client's, never 2025-03-26, whose batches /mcp refuses", async () => {
  assertEquals(
    MCP_PROTOCOL_VERSIONS,
    [...MCP_PROTOCOL_VERSIONS].sort().reverse(),
  );
  assertEquals(MCP_PROTOCOL_VERSIONS.includes("2025-03-26"), false);
  const handle = createMcpHandler({
    baseDir: "/nonexistent",
    policy: {
      lockedProfile: null,
      readOnly: false,
      draftOnly: false,
      allowChats: null,
      rateLimitPerMin: 0,
    },
  });
  for (
    const [asked, answered] of [
      ["2024-11-05", "2024-11-05"],
      ["2025-03-26", "2024-11-05"],
      ["2025-06-18", "2025-06-18"],
      ["2099-01-01", "2025-11-25"],
      ["1999-01-01", "2025-11-25"],
      [undefined, "2025-11-25"],
    ]
  ) {
    const reply = await handle({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: asked },
    });
    assertEquals(
      (reply?.result as { protocolVersion: string }).protocolVersion,
      answered,
    );
  }
});

Deno.test("MCP handler enforces locked profile, readonly mode, and markRead=false on read_history", async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-mcp-test-" });
  try {
    const dir = `${base}/profiles/stella`;
    await Deno.mkdir(dir, { recursive: true });
    await Deno.writeTextFile(
      `${dir}/state.json`,
      JSON.stringify({
        chats: [{ mid: "u1", name: "Alice", unread: 2, lastText: "hi" }],
      }),
    );

    const calls: { sock: string; payload: Record<string, unknown> }[] = [];
    const handle = createMcpHandler({
      baseDir: base,
      policy: {
        lockedProfile: "stella",
        readOnly: true,
        draftOnly: false,
        allowChats: null,
        rateLimitPerMin: 0,
      },
      sendCommand: (sock, payload) => {
        calls.push({ sock, payload });
        return Promise.resolve({ ok: true, data: [] });
      },
    });

    // Readonly + locked hides list_profiles, suggest_draft, send_message, send_file
    assertEquals(
      mcpTools({
        lockedProfile: "stella",
        readOnly: true,
        draftOnly: false,
        allowChats: null,
        rateLimitPerMin: 0,
      }).map((t) => t.name),
      [
        "list_chats",
        "read_history",
        "search_messages",
        "get_events",
        "list_drafts",
        "get_recalled",
        "download_media",
        "list_albums",
        "list_album_photos",
        "download_album_photo",
        "list_categories",
        "list_stickers",
        "list_emoji",
        "list_media",
        "list_members",
        "list_reactions",
      ],
    );

    const init = await handle({ jsonrpc: "2.0", id: 1, method: "initialize" });
    assertEquals(
      (init?.result as { serverInfo?: { name?: string } })?.serverInfo?.name,
      "enil-mcp",
    );

    // Notifications produce no response
    assertEquals(
      await handle({ jsonrpc: "2.0", method: "notifications/initialized" }),
      null,
    );

    // list_chats reads local state.json for locked profile without socket calls
    const chatsRes = await handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "list_chats", arguments: { unread: true } },
    });
    const parsedChats = JSON.parse(
      (chatsRes?.result as { content: { text: string }[] }).content[0].text,
    );
    assertEquals(parsedChats.profile, "stella");
    assertEquals(parsedChats.chats.length, 1);
    assertEquals(calls.length, 0);

    // read_history always passes markRead: false to stella's socket
    await handle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "read_history",
        arguments: { chat: "u1", limit: 10 },
      },
    });
    assertEquals(calls.length, 1);
    assertEquals(calls[0].sock, `${dir}/sock`);
    assertEquals(calls[0].payload, {
      cmd: "history",
      chat: "u1",
      markRead: false,
      count: 10,
    });

    // search_messages works in readonly mode and forwards filters
    await handle({
      jsonrpc: "2.0",
      id: 30,
      method: "tools/call",
      params: {
        name: "search_messages",
        arguments: { query: "invoice", contentType: "FILE", limit: 10 },
      },
    });
    assertEquals(calls.length, 2);
    assertEquals(calls[1].sock, `${dir}/sock`);
    assertEquals(calls[1].payload, {
      cmd: "search",
      q: "invoice",
      contentType: "FILE",
      limit: 10,
    });

    // get_events, list_drafts, and get_recalled work in readonly mode
    await handle({
      jsonrpc: "2.0",
      id: 31,
      method: "tools/call",
      params: {
        name: "get_events",
        arguments: { sinceSeq: 12, chat: "u1", kinds: ["message"], limit: 50 },
      },
    });
    assertEquals(calls[2].payload, {
      cmd: "events",
      sinceSeq: 12,
      chat: "u1",
      kinds: ["message"],
      limit: 50,
    });

    await handle({
      jsonrpc: "2.0",
      id: 32,
      method: "tools/call",
      params: { name: "list_drafts", arguments: { chat: "u1" } },
    });
    assertEquals(calls[3].payload, { cmd: "draftsList", chat: "u1" });

    await handle({
      jsonrpc: "2.0",
      id: 33,
      method: "tools/call",
      params: {
        name: "get_recalled",
        arguments: { chat: "u1", messageId: "99", limit: 5 },
      },
    });
    assertEquals(calls[4].payload, {
      cmd: "recalled",
      chat: "u1",
      messageId: "99",
      limit: 5,
    });

    // Attempting to override profile, suggest_draft, or send_message in readonly returns isError
    const blockedProfile = await handle({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "list_chats", arguments: { profile: "default" } },
    });
    assertEquals(
      (blockedProfile?.result as { isError?: boolean }).isError,
      true,
    );

    const blockedSuggest = await handle({
      jsonrpc: "2.0",
      id: 40,
      method: "tools/call",
      params: {
        name: "suggest_draft",
        arguments: { chat: "u1", text: "draft" },
      },
    });
    assertEquals(
      (blockedSuggest?.result as { isError?: boolean }).isError,
      true,
    );

    const blockedSend = await handle({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "send_message",
        arguments: { chat: "u1", text: "nope" },
      },
    });
    assertEquals((blockedSend?.result as { isError?: boolean }).isError, true);

    // Daemon { ok: false } replies must surface as MCP isError: true
    const errHandle = createMcpHandler({
      baseDir: base,
      policy: {
        lockedProfile: null,
        readOnly: false,
        draftOnly: false,
        allowChats: null,
        rateLimitPerMin: 0,
      },
      sendCommand: () => Promise.resolve({ ok: false, error: "尚未登入" }),
    });
    const failedCall = await errHandle({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "send_message",
        arguments: { chat: "u1", text: "hello" },
      },
    });
    assertEquals((failedCall?.result as { isError?: boolean }).isError, true);
  } finally {
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("MCP handler enforces draftOnly, allowChats, and rateLimitPerMin guardrails", async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-mcp-guard-" });
  try {
    const dir = `${base}/profiles/stella`;
    await Deno.mkdir(dir, { recursive: true });
    await Deno.writeTextFile(
      `${dir}/state.json`,
      JSON.stringify({ chats: [] }),
    );

    assertEquals(
      mcpTools({
        lockedProfile: "stella",
        readOnly: false,
        draftOnly: true,
        allowChats: ["u1"],
        rateLimitPerMin: 0,
      }).map((t) => t.name),
      [
        "list_chats",
        "read_history",
        "search_messages",
        "get_events",
        "list_drafts",
        "get_recalled",
        "download_media",
        "list_albums",
        "list_album_photos",
        "download_album_photo",
        "list_categories",
        "list_stickers",
        "list_emoji",
        "list_media",
        "list_members",
        "list_reactions",
        "suggest_draft",
      ],
    );

    const calls: Record<string, unknown>[] = [];
    const draftOnlyHandle = createMcpHandler({
      baseDir: base,
      policy: {
        lockedProfile: "stella",
        readOnly: false,
        draftOnly: true,
        allowChats: ["u1"],
        rateLimitPerMin: 0,
      },
      sendCommand: (_sock, payload) => {
        calls.push(payload);
        return Promise.resolve({ ok: true, data: {} });
      },
    });

    const okDraft = await draftOnlyHandle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "suggest_draft",
        arguments: { chat: "u1", text: "Reply text", note: "urgent" },
      },
    });
    assertEquals(
      (okDraft?.result as { isError?: boolean }).isError,
      undefined,
    );
    assertEquals(calls[0], {
      cmd: "draftSuggest",
      chat: "u1",
      text: "Reply text",
      by: "agent",
      note: "urgent",
    });

    const blockedChatDraft = await draftOnlyHandle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "suggest_draft",
        arguments: { chat: "u2", text: "Not allowed" },
      },
    });
    assertEquals(
      (blockedChatDraft?.result as { isError?: boolean }).isError,
      true,
    );

    const blockedSendInDraftMode = await draftOnlyHandle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "send_message",
        arguments: { chat: "u1", text: "direct" },
      },
    });
    assertEquals(
      (blockedSendInDraftMode?.result as { isError?: boolean }).isError,
      true,
    );

    const blockedDeleteInDraftMode = await draftOnlyHandle({
      jsonrpc: "2.0",
      id: 31,
      method: "tools/call",
      params: {
        name: "delete_message",
        arguments: { chat: "u1", messageId: "m1" },
      },
    });
    assertEquals(
      (blockedDeleteInDraftMode?.result as { isError?: boolean }).isError,
      true,
    );

    // Read-only album tools succeed even in draftOnly mode.
    await draftOnlyHandle({
      jsonrpc: "2.0",
      id: 32,
      method: "tools/call",
      params: {
        name: "list_albums",
        arguments: { chat: "u1", refresh: true, cursor: "c-next" },
      },
    });
    assertEquals(calls[1], {
      cmd: "albumsList",
      chat: "u1",
      refresh: true,
      cursor: "c-next",
    });

    await draftOnlyHandle({
      jsonrpc: "2.0",
      id: 33,
      method: "tools/call",
      params: {
        name: "list_album_photos",
        arguments: { chat: "u1", albumId: "101", cursor: "p-next", limit: 25 },
      },
    });
    assertEquals(calls[2], {
      cmd: "albumPhotos",
      chat: "u1",
      albumId: "101",
      cursor: "p-next",
      limit: 25,
    });

    await draftOnlyHandle({
      jsonrpc: "2.0",
      id: 34,
      method: "tools/call",
      params: {
        name: "download_album_photo",
        arguments: {
          chat: "u1",
          albumId: "101",
          oid: "oid-1",
          sid: "v",
        },
      },
    });
    assertEquals(calls[3], {
      cmd: "albumPhoto",
      chat: "u1",
      albumId: "101",
      oid: "oid-1",
      sid: "v",
    });

    // Guarded delete_message / delete_chat forward exact payloads and honor allowChats.
    const writeCalls: Record<string, unknown>[] = [];
    const writeHandle = createMcpHandler({
      baseDir: base,
      policy: {
        lockedProfile: "stella",
        readOnly: false,
        draftOnly: false,
        allowChats: ["u1"],
        rateLimitPerMin: 0,
      },
      sendCommand: (_sock, payload) => {
        writeCalls.push(payload);
        return Promise.resolve({ ok: true });
      },
    });
    assertEquals(
      ((await writeHandle({
        jsonrpc: "2.0",
        id: 35,
        method: "tools/call",
        params: {
          name: "delete_message",
          arguments: { chat: "u1", messageId: "m1" },
        },
      }))?.result as { isError?: boolean }).isError,
      undefined,
    );
    assertEquals(
      ((await writeHandle({
        jsonrpc: "2.0",
        id: 36,
        method: "tools/call",
        params: {
          name: "delete_chat",
          arguments: { chat: "u1" },
        },
      }))?.result as { isError?: boolean }).isError,
      undefined,
    );
    assertEquals(writeCalls, [
      { cmd: "deleteMessage", chat: "u1", messageId: "m1" },
      { cmd: "deleteChat", chat: "u1" },
    ]);
    assertEquals(
      ((await writeHandle({
        jsonrpc: "2.0",
        id: 37,
        method: "tools/call",
        params: { name: "delete_chat", arguments: { chat: "u2" } },
      }))?.result as { isError?: boolean }).isError,
      true,
    );

    // Rate limit enforcement with controllable clock
    let clock = 1_000_000;
    const rateHandle = createMcpHandler({
      baseDir: base,
      policy: {
        lockedProfile: "stella",
        readOnly: false,
        draftOnly: false,
        allowChats: ["u1"],
        rateLimitPerMin: 2,
      },
      now: () => clock,
      sendCommand: () => Promise.resolve({ ok: true }),
    });
    const send = (id: number, chat = "u1") =>
      rateHandle({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "send_message", arguments: { chat, text: "hi" } },
      });
    assertEquals(
      ((await send(10))?.result as { isError?: boolean }).isError,
      undefined,
    );
    assertEquals(
      ((await send(11))?.result as { isError?: boolean }).isError,
      undefined,
    );
    assertEquals(
      ((await send(12))?.result as { isError?: boolean }).isError,
      true,
    );
    clock += 60_000;
    assertEquals(
      ((await send(13))?.result as { isError?: boolean }).isError,
      undefined,
    );
  } finally {
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("MCP message actions send the page's commands within the limits", async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-mcp-actions-" });
  try {
    const open = {
      lockedProfile: null,
      readOnly: false,
      draftOnly: false,
      allowChats: null as string[] | null,
      rateLimitPerMin: 0,
    };
    const calls: Record<string, unknown>[] = [];
    const run = async (
      policy: Partial<typeof open>,
      name: string,
      args: Record<string, unknown>,
    ) => {
      const reply = await createMcpHandler({
        baseDir: base,
        policy: { ...open, ...policy },
        hostFiles: false,
        sendCommand: (_sock, payload) => {
          calls.push(payload);
          return Promise.resolve({ ok: true });
        },
      })({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      });
      return (reply?.result as { isError?: boolean }).isError === true;
    };
    const actions: [
      string,
      Record<string, string>,
      Record<string, unknown>,
    ][] = [
      [
        "approve_draft",
        { chat: "u1", draftId: "d1" },
        { cmd: "draftApprove", chat: "u1", draftId: "d1" },
      ],
      [
        "send_sticker",
        { chat: "u1", packageId: "11537", stickerId: "52002734", replyTo: "9" },
        {
          cmd: "sendSticker",
          chat: "u1",
          packageId: "11537",
          stickerId: "52002734",
          replyTo: "9",
        },
      ],
      [
        "forward_media",
        { chat: "u2", messageId: "10", to: "u1" },
        { cmd: "forwardMedia", chat: "u2", messageId: "10", to: "u1" },
      ],
      [
        "react",
        { chat: "u1", messageId: "10", type: "LOVE" },
        { cmd: "react", chat: "u1", messageId: "10", type: "LOVE" },
      ],
      [
        "unsend_message",
        { chat: "u1", messageId: "10" },
        { cmd: "unsend", chat: "u1", messageId: "10" },
      ],
      [
        "mark_read",
        { chat: "u1", messageId: "10" },
        { cmd: "markRead", chat: "u1", upTo: "10", force: true },
      ],
      [
        "update_chat",
        { chat: "u1", action: "unhide" },
        { cmd: "unhide", chat: "u1" },
      ],
      [
        "set_draft",
        { chat: "u1", text: "" },
        { cmd: "draftSet", chat: "u1", text: "", source: "agent" },
      ],
      [
        "dismiss_draft",
        { chat: "u1", draftId: "d1" },
        { cmd: "draftDismiss", chat: "u1", draftId: "d1" },
      ],
    ];
    const shown = (policy: typeof open) =>
      mcpTools(policy, false).map((tool) => tool.name);
    for (const [name, args, payload] of actions) {
      calls.length = 0;
      assertEquals(await run({ allowChats: ["u1"] }, name, args), false, name);
      assertEquals(calls, [payload]);
      calls.length = 0;
      for (
        const policy of [
          { readOnly: true },
          { draftOnly: true },
          { allowChats: ["u2"] },
        ]
      ) assertEquals(await run(policy, name, args), true, name);
      assertEquals(calls, []);
      assertEquals(shown(open).includes(name), true, name);
      assertEquals(shown({ ...open, readOnly: true }).includes(name), false);
      assertEquals(shown({ ...open, draftOnly: true }).includes(name), false);
    }
    for (const [name, args] of actions.slice(0, 5)) {
      await Deno.remove(`${base}/agent-rate-limit.json`).catch(() => {});
      assertEquals(await run({ rateLimitPerMin: 1 }, name, args), false, name);
      assertEquals(await run({ rateLimitPerMin: 1 }, name, args), true, name);
    }
  } finally {
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("MCP account-wide actions are refused under any write limit", async () => {
  const open = policyFromEnv(fakeEnv({}));
  const actions: [string, Record<string, unknown>, Record<string, unknown>][] =
    [
      ["rename_category", { name: "工作", to: "客戶" }, {
        cmd: "renameCategory",
        name: "工作",
        to: "客戶",
      }],
      ["delete_category", { name: "工作" }, {
        cmd: "deleteCategory",
        name: "工作",
      }],
      ["move_category", { name: "工作", index: 0 }, {
        cmd: "moveCategory",
        name: "工作",
        index: 0,
      }],
      ["sync", {}, { cmd: "sync", keepRestriction: true }],
      ["add_profile", { name: "work" }, { cmd: "profilesAdd", name: "work" }],
      ["remove_profile", { name: "work" }, {
        cmd: "profilesRemove",
        name: "work",
      }],
      ["log_in", {}, { cmd: "login", keepRestriction: true }],
      ["log_out", {}, { cmd: "logout", keepRestriction: true }],
    ];
  const calls: Record<string, unknown>[] = [];
  const failed = async (
    policy: Partial<typeof open>,
    name: string,
    args: Record<string, unknown>,
  ) => {
    const reply = await createMcpHandler({
      baseDir: "/nonexistent",
      policy: { ...open, ...policy },
      sendCommand: (_sock, payload) => {
        calls.push(payload);
        return Promise.resolve({ ok: true });
      },
    })({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    });
    return (reply?.result as { isError?: boolean }).isError === true;
  };
  for (const [name, args, payload] of actions) {
    calls.length = 0;
    assertEquals(await failed({}, name, args), false, name);
    assertEquals(calls, [payload]);
    for (
      const policy of [
        { readOnly: true },
        { draftOnly: true },
        { allowChats: ["u1"] },
      ]
    ) assertEquals(await failed(policy, name, args), true, name);
    assertEquals(calls.length, 1);
  }
  for (const name of ["add_profile", "remove_profile"]) {
    assertEquals(
      await failed({ lockedProfile: "work" }, name, { name: "other" }),
      true,
    );
  }
  assertEquals(
    await failed({}, "update_chat", { chat: "u1", action: "logout" }),
    true,
  );
  assertEquals(calls.length, 1);
});

Deno.test("every page command has an MCP tool", async () => {
  const read = (path: string) =>
    Deno.readTextFile(new URL(path, import.meta.url));
  const allowed = (await read("./web/bridge.ts"))
    .match(/const ALLOWED_CMDS = new Set\(\[([\s\S]*?)\]\)/)![1]
    .replace(/\/\/.*/g, "");
  const mcp = await read("./enil-mcp.ts");
  const sent = new Set([
    ...CHAT_ACTIONS,
    ...[...mcp.matchAll(/cmd: "(\w+)"/g)].map((m) => m[1]),
  ]);
  const missing = [
    ...[...allowed.matchAll(/"(\w+)"/g)].map((m) => m[1]),
    "profilesAdd",
    "profilesRemove",
  ]
    .filter((cmd) => !sent.has(cmd));
  assertEquals(missing, ["draftClear"]);
});

Deno.test("send_message turns mention labels into the ranges LINE takes", async () => {
  const calls: Record<string, unknown>[] = [];
  const send = async (args: Record<string, unknown>) => {
    const reply = await createMcpHandler({
      baseDir: "/nonexistent",
      policy: policyFromEnv(fakeEnv({})),
      sendCommand: (_sock, payload) => {
        calls.push(payload);
        return Promise.resolve({ ok: true });
      },
    })({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "send_message", arguments: { chat: "c1", ...args } },
    });
    return (reply?.result as { isError?: boolean }).isError === true;
  };
  const a = "u" + "a".repeat(32), b = "u" + "b".repeat(32);
  const text = "🙂 @王 @王 @All";
  const mentions = [
    { label: "@王", mid: a },
    { label: "@王", mid: b },
    { label: "@All", all: true },
  ];
  assertEquals(await send({ text, mentions, replyTo: "9" }), false);
  assertEquals(calls, [{
    cmd: "reply",
    chat: "c1",
    replyTo: "9",
    text,
    mentions: [
      { start: 3, end: 5, mid: a },
      { start: 6, end: 8, mid: b },
      { start: 9, end: 13, all: true },
    ],
  }]);
  assertEquals(
    JSON.parse(buildMentionMeta(calls[0].mentions, text)!.MENTION).MENTIONEES
      .length,
    3,
  );
  for (
    const bad of [
      "@王",
      [{ label: "@李", mid: a }],
      [{ label: "@王" }],
      [{ label: "@王", mid: "王" }],
      [{ label: "@王", mid: a, all: true }],
      [null],
    ]
  ) assertEquals(await send({ text, mentions: bad }), true);
  assertEquals(calls.length, 1);
});

Deno.test("remote MCP sends nothing when it cannot resolve the state directory", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-" });
  try {
    await Deno.symlink(`${dir}/loop`, `${dir}/loop`);
    let sent = 0;
    const handle = createMcpHandler({
      baseDir: `${dir}/loop`,
      policy: policyFromEnv(fakeEnv({})),
      hostFiles: false,
      sendCommand: () => {
        sent++;
        return Promise.resolve({ ok: true });
      },
    });
    await assertRejects(() =>
      handle({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "send_message", arguments: { chat: "u1", text: "hi" } },
      })
    );
    assertEquals(sent, 0);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("list_stickers answers with the packs, then with the stickers of one", async () => {
  const ask = async (
    packageId: string | undefined,
    answer: Record<string, unknown>,
    refresh?: boolean,
  ) => {
    const reply = await createMcpHandler({
      baseDir: "/nonexistent",
      policy: policyFromEnv(fakeEnv({ ENIL_READONLY: "1" })),
      sendCommand: (_sock, payload) => {
        assertEquals(payload, {
          cmd: "stickers",
          ...(refresh ? { refresh } : {}),
        });
        return Promise.resolve(answer);
      },
    })({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "list_stickers", arguments: { packageId, refresh } },
    });
    const { isError, content } = reply?.result as {
      isError?: boolean;
      content: { text: string }[];
    };
    return isError ? content[0].text : JSON.parse(content[0].text);
  };
  const sticker = (id: string) => ({
    id,
    url: `https://stickers.example/${id}.png`,
    animated: false,
  });
  const packs = {
    id: "ctl-1",
    ok: true,
    data: {
      packages: [
        {
          id: "1",
          name: "Moon",
          version: 3,
          iconUrl: "https://stickers.example/tab.png",
          stickers: [sticker("11"), sticker("12")],
        },
        { id: "2", name: "Unread", version: 1, stickers: [] },
      ],
    },
  };
  assertEquals(await ask(undefined, packs), {
    ok: true,
    data: {
      packages: [
        { id: "1", name: "Moon", count: 2 },
        { id: "2", name: "Unread", count: 0 },
      ],
    },
  });
  assertEquals(await ask("1", packs, true), {
    ok: true,
    data: {
      id: "1",
      name: "Moon",
      stickers: [
        { id: "11", url: "https://stickers.example/11.png" },
        { id: "12", url: "https://stickers.example/12.png" },
      ],
    },
  });
  assertEquals(
    await ask("3", packs),
    'This account has no sticker pack "3"',
  );
  assertEquals(
    JSON.parse(await ask(undefined, { ok: false, error: "尚未登入" })),
    { ok: false, error: "尚未登入" },
  );
});

Deno.test("list_emoji passes on why the packs can be incomplete", async () => {
  const sent: unknown[] = [];
  const ask = async (packageId?: string, refresh?: unknown) => {
    const reply = await createMcpHandler({
      baseDir: "/nonexistent",
      policy: policyFromEnv(fakeEnv({})),
      sendCommand: (_sock, payload) => {
        sent.push(payload);
        return Promise.resolve({
          ok: true,
          data: { packages: [], error: "LINE 表情貼清單讀不到" },
        });
      },
    })({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "list_emoji", arguments: { packageId, refresh } },
    });
    return (reply?.result as { content: { text: string }[] }).content[0].text;
  };
  assertEquals(JSON.parse(await ask()), {
    ok: true,
    data: { packages: [], error: "LINE 表情貼清單讀不到" },
  });
  assertEquals(await ask("9"), "LINE 表情貼清單讀不到");
  await ask(undefined, true);
  await ask(undefined, "true");
  assertEquals(sent, [
    { cmd: "sticons" },
    { cmd: "sticons" },
    { cmd: "sticons", refresh: true },
    { cmd: "sticons" },
  ]);
});

Deno.test("policyFromEnv parses explicit booleans and fails closed on typos", () => {
  const enabled = policyFromEnv(fakeEnv({
    ENIL_READONLY: "yes",
    ENIL_AGENT_DRAFT_ONLY: "true",
  }));
  assertEquals(enabled.readOnly, true);
  assertEquals(enabled.draftOnly, true);

  const disabled = policyFromEnv(fakeEnv({
    ENIL_READONLY: "0",
    ENIL_AGENT_DRAFT_ONLY: "no",
  }));
  assertEquals(disabled.readOnly, false);
  assertEquals(disabled.draftOnly, false);

  assertThrows(
    () => policyFromEnv(fakeEnv({ ENIL_READONLY: "ture" })),
    Error,
    "ENIL_READONLY",
  );
  assertThrows(
    () => policyFromEnv(fakeEnv({ ENIL_AGENT_DRAFT_ONLY: "ye" })),
    Error,
    "ENIL_AGENT_DRAFT_ONLY",
  );
});

Deno.test("assertCanUseRaw refuses when any restrictive policy is set and MCP instances share persisted rate limit", async () => {
  assertCanUseRaw({
    lockedProfile: null,
    readOnly: false,
    draftOnly: false,
    allowChats: null,
    rateLimitPerMin: 0,
  });
  assertThrows(
    () =>
      assertCanUseRaw({
        lockedProfile: "default",
        readOnly: false,
        draftOnly: false,
        allowChats: null,
        rateLimitPerMin: 0,
      }),
    Error,
    "ENIL_LOCK_PROFILE",
  );
  assertThrows(
    () =>
      assertCanUseRaw({
        lockedProfile: null,
        readOnly: false,
        draftOnly: false,
        allowChats: ["u1"],
        rateLimitPerMin: 0,
      }),
    Error,
    "ENIL_ALLOW_CHATS",
  );
  assertThrows(
    () =>
      assertCanUseRaw({
        lockedProfile: null,
        readOnly: false,
        draftOnly: false,
        allowChats: null,
        rateLimitPerMin: 5,
      }),
    Error,
    "ENIL_AGENT_RATE_LIMIT",
  );

  const base = await Deno.makeTempDir({ prefix: "enil-mcp-shared-rate-" });
  try {
    const policy = {
      lockedProfile: "default",
      readOnly: false,
      draftOnly: false,
      allowChats: ["u1"],
      rateLimitPerMin: 1,
    };
    const h1 = createMcpHandler({
      baseDir: base,
      policy,
      now: () => 2_000_000,
      sendCommand: () => Promise.resolve({ ok: true }),
    });
    const h2 = createMcpHandler({
      baseDir: base,
      policy,
      now: () => 2_000_100,
      sendCommand: () => Promise.resolve({ ok: true }),
    });
    const r1 = await h1({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "send_message", arguments: { chat: "u1", text: "hi" } },
    });
    assertEquals((r1?.result as { isError?: boolean }).isError, undefined);
    const r2 = await h2({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "send_message", arguments: { chat: "u1", text: "hi2" } },
    });
    assertEquals((r2?.result as { isError?: boolean }).isError, true);
  } finally {
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("categories: list_categories filters to allowChats and set_chat_category follows delete_chat guards", async () => {
  const base = await Deno.makeTempDir();
  try {
    const calls: Record<string, unknown>[] = [];
    const mk = (
      over: {
        readOnly?: boolean;
        draftOnly?: boolean;
        allow?: string[] | null;
      },
    ) =>
      createMcpHandler({
        baseDir: base,
        policy: {
          lockedProfile: "stella",
          readOnly: over.readOnly ?? false,
          draftOnly: over.draftOnly ?? false,
          allowChats: over.allow === undefined ? ["u1"] : over.allow,
          rateLimitPerMin: 0,
        },
        sendCommand: (_sock, payload) => {
          calls.push(payload);
          return Promise.resolve(
            payload.cmd === "categories"
              ? {
                ok: true,
                data: {
                  categories: [
                    { name: "工作", chats: ["u1", "u2"] },
                    { name: "家人", chats: ["u2"] },
                  ],
                },
              }
              : { ok: true },
          );
        },
      });
    const call = (
      h: McpHandler,
      name: string,
      args: Record<string, unknown>,
    ) =>
      h({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }) as Promise<
        { result: { isError?: boolean; content: { text: string }[] } }
      >;

    // Allowlist set: chat ids filtered, category names kept, order preserved.
    const filtered = await call(mk({}), "list_categories", {});
    assertEquals(filtered.result.isError, undefined);
    assertEquals(JSON.parse(filtered.result.content[0].text).data, {
      categories: [
        { name: "工作", chats: ["u1"] },
        { name: "家人", chats: [] },
      ],
    });
    // No allowlist: reply passes through untouched.
    const open = await call(mk({ allow: null }), "list_categories", {});
    assertEquals(
      JSON.parse(open.result.content[0].text).data.categories[0].chats,
      ["u1", "u2"],
    );
    // Read-only mode still lists.
    assertEquals(
      (await call(mk({ readOnly: true }), "list_categories", {})).result
        .isError,
      undefined,
    );

    // Allowed write forwards exact payloads; blank/omitted category clears.
    calls.length = 0;
    const writer = mk({});
    await call(writer, "set_chat_category", { chat: "u1", category: "工作" });
    await call(writer, "set_chat_category", { chat: "u1" });
    await call(writer, "set_chat_category", { chat: "u1", category: "  " });
    assertEquals(calls, [
      { cmd: "setCategory", chat: "u1", category: "工作" },
      { cmd: "setCategory", chat: "u1" },
      { cmd: "setCategory", chat: "u1" },
    ]);

    // Refused: chat outside allowlist, ENIL_READONLY, ENIL_AGENT_DRAFT_ONLY.
    calls.length = 0;
    for (
      const [h, chat] of [
        [mk({}), "u2"],
        [mk({ readOnly: true }), "u1"],
        [mk({ draftOnly: true }), "u1"],
      ] as const
    ) {
      const res = await call(h, "set_chat_category", { chat, category: "x" });
      assertEquals(res.result.isError, true);
    }
    assertEquals(calls, []);

    // Tool visibility mirrors delete_chat.
    const names = (o: { readOnly?: boolean; draftOnly?: boolean }) =>
      mcpTools({
        lockedProfile: "stella",
        readOnly: o.readOnly ?? false,
        draftOnly: o.draftOnly ?? false,
        allowChats: null,
        rateLimitPerMin: 0,
      }).map((t) => t.name);
    assertEquals(names({}).includes("set_chat_category"), true);
    assertEquals(
      names({ draftOnly: true }).includes("set_chat_category"),
      false,
    );
    assertEquals(
      names({ readOnly: true }).includes("set_chat_category"),
      false,
    );
    assertEquals(names({ readOnly: true }).includes("list_categories"), true);
  } finally {
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("ctl-core helpers: filterProfilesReply and writeAll partial writes", async () => {
  const locked = policyFromEnv(fakeEnv({ ENIL_LOCK_PROFILE: "stella" }));
  assertEquals(
    filterProfilesReply(locked, {
      ok: true,
      data: { profiles: [{ name: "default" }, { name: "stella" }] },
    }),
    {
      ok: true,
      data: { profiles: [{ name: "stella" }] },
    },
  );

  const chunks: number[][] = [];
  const full = new TextEncoder().encode("abcdef");
  await writeAll({
    async write(p: Uint8Array): Promise<number> {
      const take = Math.min(2, p.length);
      chunks.push([...p.subarray(0, take)]);
      return await Promise.resolve(take);
    },
  }, full);
  assertEquals(chunks.flat(), [...full]);
});

Deno.test("enil-ctl categories exits 1 when daemon replies ok: false", async () => {
  const stateHome = await Deno.makeTempDir({ prefix: "enil-ctl-cat-" });
  const sockDir = `${stateHome}/enil`;
  await Deno.mkdir(sockDir, { recursive: true });
  const listener = Deno.listen({ transport: "unix", path: `${sockDir}/sock` });
  const serveOnce = (async () => {
    for await (const conn of listener) {
      const buf = new Uint8Array(1024);
      const n = await conn.read(buf);
      const req = JSON.parse(new TextDecoder().decode(buf.subarray(0, n ?? 0)));
      const reply = JSON.stringify({
        id: req.id,
        ok: false,
        error: "not logged in",
      }) + "\n";
      await writeAll(conn, new TextEncoder().encode(reply));
      conn.close();
      break;
    }
  })();

  try {
    const out = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--allow-read",
        "--allow-write",
        "--allow-net",
        "--allow-env",
        new URL("./enil-ctl.ts", import.meta.url).pathname,
        "categories",
      ],
      env: { XDG_STATE_HOME: stateHome },
    }).output();
    await serveOnce;
    assertEquals(out.code, 1);
    const parsed = JSON.parse(new TextDecoder().decode(out.stdout));
    assertEquals(parsed.ok, false);
  } finally {
    try {
      listener.close();
    } catch { /* closed */ }
    await Deno.remove(stateHome, { recursive: true });
  }
});

Deno.test("MCP refuses list_profiles when ENIL_LOCK_PROFILE is set", async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-mcp-lock-list-" });
  let called = 0;
  try {
    const handle = createMcpHandler({
      baseDir: base,
      policy: policyFromEnv(fakeEnv({ ENIL_LOCK_PROFILE: "stella" })),
      sendCommand: () => {
        called++;
        return Promise.resolve({ ok: true, data: { profiles: [] } });
      },
    });
    const res = await handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "list_profiles", arguments: {} },
    });
    const out = res?.result as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    assertEquals(out.isError, true);
    assertEquals(
      out.content[0].text.includes("stella") &&
        out.content[0].text.includes("list_profiles"),
      true,
    );
    assertEquals(called, 0);
  } finally {
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("withQuota refunds ok:false and offline errors but stays fail-closed on ok:true and ambiguous errors", async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-rate-refund-" });
  try {
    const cases = [
      { label: "memory", statePath: undefined },
      { label: "file", statePath: rateLimitStatePath(base, "default") },
    ];
    for (const c of cases) {
      let tick = 10_000;
      const limiter = createSendRateLimiter(1, () => tick, {
        statePath: c.statePath,
      });

      // 1. Daemon refused { ok: false } -> refunded.
      const refused = await limiter.withQuota(
        "send",
        () => Promise.resolve({ ok: false, error: "not logged in" }),
        shouldRefundSendQuota,
      );
      assertEquals(refused.ok, false, c.label);

      // 2. Socket missing (NotFound) -> refunded.
      await assertRejects(
        () =>
          limiter.withQuota(
            "send",
            () => Promise.reject(new Deno.errors.NotFound("no socket")),
            shouldRefundSendQuota,
          ),
        Deno.errors.NotFound,
      );

      // 3. Connection refused -> refunded.
      await assertRejects(
        () =>
          limiter.withQuota(
            "send",
            () =>
              Promise.reject(
                new Deno.errors.ConnectionRefused("daemon down"),
              ),
            shouldRefundSendQuota,
          ),
        Deno.errors.ConnectionRefused,
      );

      // 4. Ambiguous mid-flight error -> NOT refunded (fail-closed).
      await assertRejects(
        () =>
          limiter.withQuota(
            "send",
            () =>
              Promise.reject(new Error("daemon closed socket before replying")),
            shouldRefundSendQuota,
          ),
        Error,
        "before replying",
      );
      await assertRejects(
        () =>
          limiter.withQuota(
            "send",
            () => Promise.resolve({ ok: true }),
            shouldRefundSendQuota,
          ),
        Error,
        "ENIL_AGENT_RATE_LIMIT",
      );

      // Next window passes on { ok: true } and consumes the slot.
      tick += 61_000;
      const sent = await limiter.withQuota(
        "send",
        () => Promise.resolve({ ok: true }),
        shouldRefundSendQuota,
      );
      assertEquals(sent.ok, true, c.label);
      await assertRejects(
        () =>
          limiter.withQuota(
            "send",
            () => Promise.resolve({ ok: true }),
            shouldRefundSendQuota,
          ),
        Error,
        "ENIL_AGENT_RATE_LIMIT",
      );
    }
  } finally {
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("MCP send_message refunds quota on ok:false and enforces limit after ok:true", async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-mcp-refund-" });
  try {
    let nextOk = false;
    const handle = createMcpHandler({
      baseDir: base,
      now: () => 50_000,
      policy: policyFromEnv(fakeEnv({ ENIL_AGENT_RATE_LIMIT: "1" })),
      sendCommand: () =>
        Promise.resolve(
          nextOk
            ? { ok: true, data: { id: "m1" } }
            : { ok: false, error: "bad" },
        ),
    });

    const r1 = await handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "send_message",
        arguments: { chat: "u1", text: "first" },
      },
    });
    assertEquals((r1?.result as { isError?: boolean }).isError, true);

    nextOk = true;
    const r2 = await handle({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "send_message",
        arguments: { chat: "u1", text: "second" },
      },
    });
    assertEquals((r2?.result as { isError?: boolean }).isError, undefined);

    const r3 = await handle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "send_message",
        arguments: { chat: "u1", text: "third" },
      },
    });
    const r3Out = r3?.result as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    assertEquals(r3Out.isError, true);
    assertEquals(r3Out.content[0].text.includes("ENIL_AGENT_RATE_LIMIT"), true);
  } finally {
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("enil-ctl logs queries, exports, formats plain output, and guards logs level mutations", async () => {
  const stateHome = await Deno.makeTempDir({ prefix: "enil-ctl-logs-" });
  const sockDir = `${stateHome}/enil`;
  await Deno.mkdir(sockDir, { recursive: true });
  const listener = Deno.listen({ transport: "unix", path: `${sockDir}/sock` });
  const received: Array<Record<string, unknown>> = [];
  const conns = new Set<Deno.UnixConn>();
  const sampleEntries = [
    {
      seq: 6,
      ts: 1_700_000_000_000,
      iso: "2023-11-14T22:13:20.000Z",
      level: "warn",
      source: "web",
      scope: "upload",
      msg: "upload failed",
      data: { status: 413 },
    },
  ];
  const acceptLoop = (async () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    for await (const conn of listener) {
      conns.add(conn);
      void (async () => {
        try {
          const buf = new Uint8Array(16_384);
          let text = "";
          for (;;) {
            const n = await conn.read(buf);
            if (n === null) break;
            text += decoder.decode(buf.subarray(0, n), { stream: true });
            let nl: number;
            while ((nl = text.indexOf("\n")) >= 0) {
              const raw = text.slice(0, nl).trim();
              text = text.slice(nl + 1);
              if (!raw) continue;
              const req = JSON.parse(raw) as Record<string, unknown>;
              received.push(req);
              const data = req.cmd === "logsQuery"
                ? {
                  config: {
                    level: "info",
                    baseLevel: "info",
                    debugUntil: null,
                    maxBytes: 4_194_304,
                    maxFiles: 3,
                    headSeq: 6,
                    droppedWebEvents: 0,
                  },
                  headSeq: 6,
                  truncated: false,
                  entries: sampleEntries,
                }
                : {
                  level: req.reset === true
                    ? "info"
                    : typeof req.level === "string"
                    ? req.level
                    : "info",
                  baseLevel: "info",
                  debugUntil: typeof req.ttlMs === "number"
                    ? 1_700_000_900_000
                    : null,
                  maxBytes: 4_194_304,
                  maxFiles: 3,
                  headSeq: 6,
                  droppedWebEvents: 0,
                };
              await writeAll(
                conn,
                encoder.encode(
                  JSON.stringify({ id: req.id, ok: true, data }) + "\n",
                ),
              );
            }
          }
        } catch {
          /* listener closed */
        } finally {
          conns.delete(conn);
          try {
            conn.close();
          } catch { /* closed */ }
        }
      })();
    }
  })();

  const runCtl = async (
    args: string[],
    extraEnv: Record<string, string> = {},
  ) => {
    const out = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--allow-read",
        "--allow-write",
        "--allow-net",
        "--allow-env",
        new URL("./enil-ctl.ts", import.meta.url).pathname,
        ...args,
      ],
      env: { XDG_STATE_HOME: stateHome, ...extraEnv },
    }).output();
    return {
      code: out.code,
      stdout: new TextDecoder().decode(out.stdout),
      stderr: new TextDecoder().decode(out.stderr),
    };
  };

  try {
    const queryJson = await runCtl([
      "logs",
      "--level",
      "warn",
      "--source",
      "web",
      "--scope",
      "upload",
      "-q",
      "failed",
      "--since",
      "5",
      "--limit",
      "10",
    ]);
    assertEquals(queryJson.code, 0);
    const parsedQuery = JSON.parse(queryJson.stdout);
    assertEquals(parsedQuery.ok, true);
    assertEquals(parsedQuery.data.entries.length, 1);

    const queryPlain = await runCtl(["logs", "--plain"]);
    assertEquals(queryPlain.code, 0);
    assertEquals(
      queryPlain.stdout.includes(
        '2023-11-14T22:13:20.000Z [WARN] [web:upload] upload failed {"status":413}',
      ),
      true,
    );

    const readConfig = await runCtl(["logs", "level"], { ENIL_READONLY: "1" });
    assertEquals(readConfig.code, 0);

    const roQuery = await runCtl(["logs", "--level", "info"], {
      ENIL_READONLY: "1",
    });
    assertEquals(roQuery.code, 0);

    const roBlocked = await runCtl(["logs", "level", "debug"], {
      ENIL_READONLY: "1",
    });
    assertEquals(roBlocked.code, 1);
    assertEquals(roBlocked.stderr.includes("ENIL_READONLY"), true);

    const roResetBlocked = await runCtl(["logs", "level", "reset"], {
      ENIL_READONLY: "1",
    });
    assertEquals(roResetBlocked.code, 1);
    assertEquals(roResetBlocked.stderr.includes("ENIL_READONLY"), true);

    for (
      const badArg of ["abc", "0.000001", "0.00001", "1440.000001", "1e308"]
    ) {
      const badTtl = await runCtl(["logs", "level", "debug", "--ttl", badArg]);
      assertEquals(badTtl.code, 2, `--ttl ${badArg}`);
      assertEquals(badTtl.stderr.includes("Invalid --ttl"), true);
    }

    const resetWithTtl = await runCtl([
      "logs",
      "level",
      "reset",
      "--ttl",
      "30",
    ]);
    assertEquals(resetWithTtl.code, 2);
    assertEquals(resetWithTtl.stderr.includes("--ttl"), true);

    const setTtl = await runCtl(["logs", "level", "debug", "--ttl", "15"]);
    assertEquals(setTtl.code, 0);

    const resetLevel = await runCtl(["logs", "level", "reset"]);
    assertEquals(resetLevel.code, 0);

    const exported = await runCtl(["logs", "export", "--level", "warn"]);
    assertEquals(exported.code, 0);
    const parsedExport = JSON.parse(exported.stdout);
    assertEquals(parsedExport.format, "enil-debug-v1");
    assertEquals(parsedExport.profile, "default");
    assertEquals(parsedExport.count, 1);
    assertEquals(parsedExport.entries[0].msg, "upload failed");

    assertEquals(
      received.map((r) => r.cmd),
      [
        "logsQuery",
        "logsQuery",
        "logsConfig",
        "logsQuery",
        "logsConfig",
        "logsConfig",
        "logsQuery",
      ],
    );
    const stripId = ({ id, ...rest }: Record<string, unknown>) => {
      assertEquals(typeof id === "string" && id.startsWith("ctl-"), true);
      return rest;
    };
    assertEquals(stripId(received[0]), {
      cmd: "logsQuery",
      level: "warn",
      source: "web",
      scope: "upload",
      query: "failed",
      sinceSeq: 5,
      limit: 10,
    });
    assertEquals(stripId(received[4]), {
      cmd: "logsConfig",
      level: "debug",
      ttlMs: 900_000,
    });
    assertEquals(stripId(received[5]), { cmd: "logsConfig", reset: true });
    assertEquals(stripId(received[6]), {
      cmd: "logsQuery",
      limit: 500,
      level: "warn",
    });

    for (
      const badArgs of [
        ["logs", "--limit", "0"],
        ["logs", "-n", "abc"],
        ["logs", "--limit"],
        ["logs", "--since", "-1"],
        ["logs", "--since", ""],
        ["logs", "--since"],
      ]
    ) {
      const bad = await runCtl(badArgs);
      assertEquals(bad.code, 2, badArgs.join(" "));
    }
    assertEquals(received.length, 7);
  } finally {
    try {
      listener.close();
    } catch { /* closed */ }
    for (const c of conns) {
      try {
        c.close();
      } catch { /* closed */ }
    }
    await acceptLoop.catch(() => {});
    await Deno.remove(stateHome, { recursive: true });
  }
});
