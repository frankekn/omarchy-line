import { assertEquals } from "@std/assert";
import type { ChatDraft, DraftSuggestion, Json, PluginEvent } from "./types.ts";
import { type DraftCommandStore, handleDraftCommand } from "./draftcommands.ts";

function store(
  overrides: Partial<DraftCommandStore> = {},
): DraftCommandStore {
  return {
    list: () => ({ drafts: [], suggestions: [] }),
    setDraft: () => null,
    clearDraft: () => false,
    suggest: () => ({
      id: "s1",
      chat: "u1",
      text: "suggested",
      createdAt: 1,
    }),
    dismiss: () => null,
    save: () => Promise.resolve(),
    ...overrides,
  };
}

const validChat = (mid: string): boolean => mid === "u1";

type DraftEvent = Omit<PluginEvent, "seq" | "at">;

function eventSink(events: PluginEvent[]): (event: DraftEvent) => void {
  return (event) => events.push({ ...event, seq: 0, at: 0 });
}

Deno.test("draft handler leaves approval and unrelated commands to socket", () => {
  const target = store();
  assertEquals(
    handleDraftCommand(
      { cmd: "draftApprove" },
      target,
      validChat,
      () => {},
    ),
    null,
  );
});

Deno.test("draft handler validates list and preserves list response", async () => {
  const drafts: ChatDraft = {
    chat: "u1",
    text: "hello",
    updatedAt: 1,
    source: "human",
  };
  const suggestions: DraftSuggestion = {
    id: "s1",
    chat: "u1",
    text: "suggested",
    createdAt: 2,
  };
  const target = store({
    list: () => ({ drafts: [drafts], suggestions: [suggestions] }),
  });

  assertEquals(
    await handleDraftCommand(
      { cmd: "draftsList", chat: "bad" },
      target,
      validChat,
      () => {},
    ),
    { ok: false, error: "不支援的聊天室" },
  );
  assertEquals(
    await handleDraftCommand(
      { cmd: "draftsList", chat: "u1" },
      target,
      validChat,
      () => {},
    ),
    { ok: true, data: { drafts: [drafts], suggestions: [suggestions] } },
  );
});

Deno.test("draft handler saves and publishes set, suggest, clear, and dismiss", async () => {
  const saved: string[] = [];
  const events: PluginEvent[] = [];
  const draft: ChatDraft = {
    chat: "u1",
    text: "hello",
    updatedAt: 1,
    source: "agent",
  };
  const suggestion: DraftSuggestion = {
    id: "s1",
    chat: "u1",
    text: "suggested",
    createdAt: 2,
  };
  const target = store({
    setDraft: (chat, text, opts) => {
      saved.push(`set:${chat}:${text}:${opts?.source ?? ""}`);
      return draft;
    },
    clearDraft: () => {
      saved.push("clear");
      return true;
    },
    suggest: (input) => {
      saved.push(`suggest:${input.by ?? ""}`);
      return suggestion;
    },
    dismiss: (chat, id) => {
      saved.push(`dismiss:${chat}:${id}`);
      return suggestion;
    },
    save: () => {
      saved.push("save");
      return Promise.resolve();
    },
  });

  const dispatch = (req: Json) =>
    handleDraftCommand(req, target, validChat, eventSink(events));

  assertEquals(
    await dispatch({
      cmd: "draftSet",
      chat: "u1",
      text: "hello",
      source: "agent",
    }),
    { ok: true, data: { draft } },
  );
  assertEquals(
    await dispatch({
      cmd: "draftSuggest",
      chat: "u1",
      text: "suggested",
      by: "agent",
    }),
    { ok: true, data: { suggestion } },
  );
  assertEquals(
    await dispatch({ cmd: "draftClear", chat: "u1" }),
    { ok: true, data: { cleared: true } },
  );
  assertEquals(
    await dispatch({ cmd: "draftDismiss", chat: "u1", draftId: "s1" }),
    { ok: true, data: { dismissed: suggestion } },
  );
  assertEquals(saved, [
    "set:u1:hello:agent",
    "save",
    "suggest:agent",
    "save",
    "clear",
    "save",
    "dismiss:u1:s1",
    "save",
  ]);
  assertEquals(events.map(({ seq: _seq, at: _at, ...event }) => event), [
    { kind: "draft", chat: "u1", draftAction: "set", draft },
    {
      kind: "draft",
      chat: "u1",
      draftAction: "suggest",
      draftId: "s1",
      suggestion,
    },
    { kind: "draft", chat: "u1", draftAction: "clear" },
    { kind: "draft", chat: "u1", draftAction: "dismiss", draftId: "s1" },
  ]);
});
