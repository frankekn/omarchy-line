import { assertEquals, assertThrows } from "@std/assert";
import {
  assertWritable,
  listChatsLocal,
  policyFromEnv,
  resolveProfile,
} from "./ctl-core.ts";
import { createMcpHandler, mcpTools } from "./enil-mcp.ts";

function fakeEnv(entries: Record<string, string>) {
  return { get: (k: string) => entries[k] };
}

Deno.test("policyFromEnv, resolveProfile, and assertWritable enforce lock and readonly guardrails", () => {
  const open = policyFromEnv(fakeEnv({}));
  assertEquals(open, { lockedProfile: null, readOnly: false });
  assertEquals(resolveProfile(undefined, open, "stella"), "stella");
  assertEquals(resolveProfile("default", open, "stella"), "default");

  const locked = policyFromEnv(
    fakeEnv({ ENIL_LOCK_PROFILE: "stella", ENIL_READONLY: "1" }),
  );
  assertEquals(locked, { lockedProfile: "stella", readOnly: true });
  assertEquals(resolveProfile(undefined, locked, "default"), "stella");
  assertEquals(resolveProfile("stella", locked, "default"), "stella");
  assertThrows(() => resolveProfile("default", locked), Error, "locked");
  assertThrows(() => assertWritable(locked, "send"), Error, "ENIL_READONLY");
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
          { mid: "u2", name: "Bob", unread: 0, lastText: "see you" },
          { mid: "u3", name: "Hidden", unread: 5, hidden: true },
          { mid: "c1", name: "Team Ops", unread: 1, lastText: "deploy ok" },
        ],
      }),
    );

    const all = await listChatsLocal(base, "stella");
    assertEquals(all.total, 3);
    assertEquals(all.chats.map((c) => c.mid), ["u1", "u2", "c1"]);

    const unread = await listChatsLocal(base, "stella", { unreadOnly: true });
    assertEquals(unread.chats.map((c) => c.mid), ["u1", "c1"]);

    const searched = await listChatsLocal(base, "stella", {
      query: "INVOICE",
      limit: 1,
    });
    assertEquals(searched.chats.map((c) => c.mid), ["u1"]);
  } finally {
    await Deno.remove(base, { recursive: true });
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
      policy: { lockedProfile: "stella", readOnly: true },
      sendCommand: (sock, payload) => {
        calls.push({ sock, payload });
        return Promise.resolve({ ok: true, data: [] });
      },
    });

    // Readonly + locked hides list_profiles, send_message, send_file
    assertEquals(
      mcpTools({ lockedProfile: "stella", readOnly: true }).map((t) => t.name),
      ["list_chats", "read_history", "download_media"],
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

    // Attempting to override profile or send_message in readonly returns isError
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
      policy: { lockedProfile: null, readOnly: false },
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
