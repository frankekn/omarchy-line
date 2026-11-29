/**
 * Daemon-owned shared drafts and agent suggested-draft queue.
 *
 * Persisted atomically in `${STATE_DIR}/drafts.json` (mode `0600`) so QML,
 * Web UI, mobile PWA, and Agents see the same collaborative state without
 * touching LINE until explicitly approved and sent.
 *
 * Dependency direction: leaf module importing only `../atomicfile.ts`,
 * `./text.ts` (`errorLine`), and `./types.ts`.
 */
import { writeAtomic } from "../atomicfile.ts";
import { errorLine } from "./text.ts";
import type { ChatDraft, DraftSuggestion } from "./types.ts";

export const DRAFT_TEXT_MAX = 10_000;
export const DRAFT_NOTE_MAX = 500;
export const DRAFT_BY_MAX = 64;
export const DRAFT_CHATS_MAX = 500;
export const DRAFT_SUGGESTIONS_PER_CHAT_MAX = 20;

const CHAT_MID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MSG_ID_RE = /^\d{1,30}$/;
const DRAFT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface DraftStore {
  load(path?: string): Promise<void>;
  save(path?: string): Promise<void>;
  bindOwner(mid: string): boolean;
  clearAll(): boolean;
  list(chat?: string): { drafts: ChatDraft[]; suggestions: DraftSuggestion[] };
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
  getSuggestion(chat: string, id: string): DraftSuggestion | null;
  dismiss(chat: string, id: string): DraftSuggestion | null;
}

function evictOldestKey<V>(map: Map<string, V>, max: number): void {
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function validOptionalReplyTo(raw: string | undefined): string | undefined | {
  error: string;
} {
  if (raw === undefined || raw === "") return undefined;
  if (!MSG_ID_RE.test(raw)) return { error: "訊息 id 不對" };
  return raw;
}

export function createDraftStore(defaultPath: string): DraftStore {
  const drafts = new Map<string, ChatDraft>();
  const suggestions = new Map<string, DraftSuggestion[]>();
  let ownerMid = "";
  let writing: Promise<void> = Promise.resolve();
  const queued = new Map<string, Promise<void>>();

  function putDraft(draft: ChatDraft): void {
    drafts.delete(draft.chat);
    drafts.set(draft.chat, draft);
    evictOldestKey(drafts, DRAFT_CHATS_MAX);
  }

  function putSuggestion(item: DraftSuggestion): void {
    const existing = suggestions.get(item.chat) ?? [];
    suggestions.delete(item.chat);
    const next = existing.filter((s) => s.id !== item.id);
    next.push(item);
    suggestions.set(
      item.chat,
      next.length > DRAFT_SUGGESTIONS_PER_CHAT_MAX
        ? next.slice(-DRAFT_SUGGESTIONS_PER_CHAT_MAX)
        : next,
    );
    evictOldestKey(suggestions, DRAFT_CHATS_MAX);
  }

  return {
    async load(path = defaultPath): Promise<void> {
      let raw: string;
      try {
        raw = await Deno.readTextFile(path);
      } catch (e) {
        if (e instanceof Deno.errors.NotFound) return;
        console.error("[drafts] read failed:", errorLine(e));
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (e) {
        console.error("[drafts] unreadable file:", errorLine(e));
        return;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return;
      }
      drafts.clear();
      suggestions.clear();
      ownerMid = "";
      const obj = parsed as {
        ownerMid?: unknown;
        drafts?: unknown;
        suggestions?: unknown;
      };
      if (typeof obj.ownerMid === "string" && CHAT_MID_RE.test(obj.ownerMid)) {
        ownerMid = obj.ownerMid;
      }
      if (Array.isArray(obj.drafts)) {
        for (const item of obj.drafts) {
          if (!item || typeof item !== "object" || Array.isArray(item)) {
            continue;
          }
          const rec = item as Record<string, unknown>;
          const chat = typeof rec.chat === "string" ? rec.chat : "";
          const text = typeof rec.text === "string" ? rec.text : "";
          if (!CHAT_MID_RE.test(chat) || text.length > DRAFT_TEXT_MAX) continue;
          const replyCheck = validOptionalReplyTo(
            typeof rec.replyTo === "string" ? rec.replyTo : undefined,
          );
          if (typeof replyCheck === "object") continue;
          if (text === "" && !replyCheck) continue;
          putDraft({
            chat,
            text,
            ...(replyCheck ? { replyTo: replyCheck } : {}),
            updatedAt: typeof rec.updatedAt === "number" &&
                Number.isFinite(rec.updatedAt)
              ? Math.trunc(rec.updatedAt)
              : 0,
            source: rec.source === "agent" ? "agent" : "human",
          });
        }
      }
      if (Array.isArray(obj.suggestions)) {
        for (const item of obj.suggestions) {
          if (!item || typeof item !== "object" || Array.isArray(item)) {
            continue;
          }
          const rec = item as Record<string, unknown>;
          const id = typeof rec.id === "string" ? rec.id : "";
          const chat = typeof rec.chat === "string" ? rec.chat : "";
          const text = typeof rec.text === "string" ? rec.text : "";
          if (
            !DRAFT_ID_RE.test(id) || !CHAT_MID_RE.test(chat) ||
            !text.trim() || text.length > DRAFT_TEXT_MAX
          ) continue;
          const replyCheck = validOptionalReplyTo(
            typeof rec.replyTo === "string" ? rec.replyTo : undefined,
          );
          if (typeof replyCheck === "object") continue;
          const note = typeof rec.note === "string"
            ? rec.note.trim().slice(0, DRAFT_NOTE_MAX)
            : "";
          const by = typeof rec.by === "string"
            ? rec.by.trim().slice(0, DRAFT_BY_MAX)
            : "";
          putSuggestion({
            id,
            chat,
            text,
            ...(replyCheck ? { replyTo: replyCheck } : {}),
            ...(note ? { note } : {}),
            ...(by ? { by } : {}),
            createdAt: typeof rec.createdAt === "number" &&
                Number.isFinite(rec.createdAt)
              ? Math.trunc(rec.createdAt)
              : 0,
          });
        }
      }
    },

    save(path = defaultPath): Promise<void> {
      const pending = queued.get(path);
      if (pending) return pending;
      const p = writing.then(() => {
        queued.delete(path);
        return writeAtomic(
          path,
          JSON.stringify({
            version: 1,
            ...(ownerMid ? { ownerMid } : {}),
            drafts: [...drafts.values()],
            suggestions: [...suggestions.values()].flat(),
          }),
        );
      }).catch((e) => {
        queued.delete(path);
        console.error("[drafts] write failed:", errorLine(e));
      });
      queued.set(path, p);
      writing = p;
      return p;
    },

    bindOwner(mid: string): boolean {
      if (!CHAT_MID_RE.test(mid)) return false;
      if (ownerMid && ownerMid !== mid) {
        drafts.clear();
        suggestions.clear();
        ownerMid = mid;
        return true;
      }
      if (!ownerMid) {
        ownerMid = mid;
        return drafts.size > 0 || suggestions.size > 0;
      }
      return false;
    },

    clearAll(): boolean {
      const had = drafts.size > 0 || suggestions.size > 0 || ownerMid !== "";
      drafts.clear();
      suggestions.clear();
      ownerMid = "";
      return had;
    },

    list(chat?: string): {
      drafts: ChatDraft[];
      suggestions: DraftSuggestion[];
    } {
      if (chat !== undefined && chat !== "") {
        const d = drafts.get(chat);
        const s = suggestions.get(chat) ?? [];
        return {
          drafts: d ? [{ ...d }] : [],
          suggestions: s.map((item) => ({ ...item })),
        };
      }
      return {
        drafts: [...drafts.values()].map((item) => ({ ...item })),
        suggestions: [...suggestions.values()].flat().map((item) => ({
          ...item,
        })),
      };
    },

    setDraft(
      chat: string,
      text: string,
      opts: { replyTo?: string; source?: "human" | "agent" } = {},
    ): ChatDraft | null | { error: string } {
      if (!CHAT_MID_RE.test(chat)) return { error: "不支援的聊天室" };
      if (text.length > DRAFT_TEXT_MAX) return { error: "草稿內容過長" };
      const replyCheck = validOptionalReplyTo(opts.replyTo);
      if (typeof replyCheck === "object") return replyCheck;
      if (text === "" && !replyCheck) {
        drafts.delete(chat);
        return null;
      }
      const next: ChatDraft = {
        chat,
        text,
        ...(replyCheck ? { replyTo: replyCheck } : {}),
        updatedAt: Date.now(),
        source: opts.source === "agent" ? "agent" : "human",
      };
      putDraft(next);
      return { ...next };
    },

    clearDraft(chat: string): boolean {
      return drafts.delete(chat);
    },

    suggest(input: {
      chat: string;
      text: string;
      replyTo?: string;
      note?: string;
      by?: string;
    }): DraftSuggestion | { error: string } {
      if (!CHAT_MID_RE.test(input.chat)) return { error: "不支援的聊天室" };
      if (!input.text.trim()) return { error: "建議草稿內容不可空白" };
      if (input.text.length > DRAFT_TEXT_MAX) {
        return { error: "草稿內容過長" };
      }
      const replyCheck = validOptionalReplyTo(input.replyTo);
      if (typeof replyCheck === "object") return replyCheck;
      const note = typeof input.note === "string"
        ? input.note.trim().slice(0, DRAFT_NOTE_MAX)
        : "";
      const by = typeof input.by === "string"
        ? input.by.trim().slice(0, DRAFT_BY_MAX)
        : "";
      const next: DraftSuggestion = {
        id: crypto.randomUUID(),
        chat: input.chat,
        text: input.text,
        ...(replyCheck ? { replyTo: replyCheck } : {}),
        ...(note ? { note } : {}),
        ...(by ? { by } : {}),
        createdAt: Date.now(),
      };
      putSuggestion(next);
      return { ...next };
    },

    getSuggestion(chat: string, id: string): DraftSuggestion | null {
      if (!CHAT_MID_RE.test(chat) || !DRAFT_ID_RE.test(id)) return null;
      const hit = suggestions.get(chat)?.find((item) => item.id === id);
      return hit ? { ...hit } : null;
    },

    dismiss(chat: string, id: string): DraftSuggestion | null {
      if (!CHAT_MID_RE.test(chat) || !DRAFT_ID_RE.test(id)) return null;
      const list = suggestions.get(chat);
      if (!list) return null;
      const idx = list.findIndex((item) => item.id === id);
      if (idx < 0) return null;
      const [removed] = list.splice(idx, 1);
      if (list.length === 0) suggestions.delete(chat);
      return { ...removed };
    },
  };
}
