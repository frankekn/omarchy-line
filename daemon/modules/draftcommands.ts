/**
 * Local shared-draft command handlers.
 *
 * The socket keeps the logged-in admission gate and the draftApprove path,
 * whose send/refresh ordering is part of the message command contract.  This
 * module owns the local list/set/clear/suggest/dismiss operations only.
 */
import type { ChatDraft, DraftSuggestion, Json, PluginEvent } from "./types.ts";

export interface DraftCommandStore {
  list(chat?: string): {
    drafts: ChatDraft[];
    suggestions: DraftSuggestion[];
  };
  setDraft(
    chat: string,
    text: string,
    opts?: { replyTo?: string; source?: "human" | "agent" },
  ): ChatDraft | null | { error: string };
  clearDraft(chat: string): boolean;
  suggest(input: {
    chat: string;
    text: string;
    replyTo?: string;
    note?: string;
    by?: string;
  }): DraftSuggestion | { error: string };
  dismiss(chat: string, id: string): DraftSuggestion | null;
  save(): Promise<void>;
}

type DraftEvent = Omit<PluginEvent, "seq" | "at">;
type DraftEventSink = (event: DraftEvent) => void;

const DRAFT_COMMANDS = new Set([
  "draftsList",
  "draftSet",
  "draftClear",
  "draftSuggest",
  "draftDismiss",
]);

function commandName(req: Json): string {
  return String(req.cmd ?? "");
}

/**
 * Returns null for draftApprove and all unrelated commands so the socket can
 * preserve its existing admission order and send-specific handling.
 */
export function handleDraftCommand(
  req: Json,
  store: DraftCommandStore,
  isChatMid: (mid: string) => boolean,
  pushEvent: DraftEventSink,
): Promise<Json> | null {
  const cmd = commandName(req);
  if (!DRAFT_COMMANDS.has(cmd)) return null;

  if (cmd === "draftsList") {
    let chat: string | undefined;
    if (req.chat !== undefined && req.chat !== null && req.chat !== "") {
      const mid = String(req.chat);
      if (!isChatMid(mid)) {
        return Promise.resolve({
          ok: false,
          error: "不支援的聊天室",
        });
      }
      chat = mid;
    }
    return Promise.resolve({ ok: true, data: store.list(chat) });
  }

  if (cmd === "draftSet") {
    const chat = String(req.chat ?? "");
    const replyTo = typeof req.replyTo === "string" ? req.replyTo : undefined;
    const source = req.source === "agent" ? "agent" : "human";
    const saved = store.setDraft(chat, String(req.text ?? ""), {
      replyTo,
      source,
    });
    if (saved && "error" in saved) {
      return Promise.resolve({ ok: false, error: saved.error });
    }
    return store.save().then(() => {
      pushEvent({
        kind: "draft",
        chat,
        draftAction: saved ? "set" : "clear",
        ...(saved ? { draft: saved } : {}),
      });
      return { ok: true, data: { draft: saved } };
    });
  }

  if (cmd === "draftClear") {
    const chat = String(req.chat ?? "");
    if (!isChatMid(chat)) {
      return Promise.resolve({ ok: false, error: "不支援的聊天室" });
    }
    const cleared = store.clearDraft(chat);
    if (!cleared) return Promise.resolve({ ok: true, data: { cleared } });
    return store.save().then(() => {
      pushEvent({ kind: "draft", chat, draftAction: "clear" });
      return { ok: true, data: { cleared } };
    });
  }

  if (cmd === "draftSuggest") {
    const suggestion = store.suggest({
      chat: String(req.chat ?? ""),
      text: String(req.text ?? ""),
      replyTo: typeof req.replyTo === "string" ? req.replyTo : undefined,
      note: typeof req.note === "string" ? req.note : undefined,
      by: typeof req.by === "string" ? req.by : undefined,
    });
    if ("error" in suggestion) {
      return Promise.resolve({ ok: false, error: suggestion.error });
    }
    return store.save().then(() => {
      pushEvent({
        kind: "draft",
        chat: suggestion.chat,
        draftAction: "suggest",
        draftId: suggestion.id,
        suggestion,
      });
      return { ok: true, data: { suggestion } };
    });
  }

  const chat = String(req.chat ?? "");
  if (!isChatMid(chat)) {
    return Promise.resolve({ ok: false, error: "不支援的聊天室" });
  }
  const draftId = String(req.draftId ?? "");
  const dismissed = store.dismiss(chat, draftId);
  if (!dismissed) {
    return Promise.resolve({ ok: false, error: "找不到這個建議草稿" });
  }
  return store.save().then(() => {
    pushEvent({ kind: "draft", chat, draftAction: "dismiss", draftId });
    return { ok: true, data: { dismissed } };
  });
}
