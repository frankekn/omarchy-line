/**
 * Chat categories: user-made groups of chats ("工作", "家人"), shared by every
 * client through categories.json, state.json and the socket.
 *
 * LINE's own chat categories cannot be used: the protocol has no call or
 * struct for them (the desktop apps appear to keep custom categories on the
 * machine), so this is a daemon preference like pinned.json and nothing is
 * sent to LINE. The limits follow LINE's desktop app: 10 categories, 100 chats
 * each. A chat belongs to at most one category; an emptied category stays
 * until it is deleted, as in LINE.
 *
 * Dependency direction: imports the atomic writer, text helpers and types
 * only, so state.ts and socket.ts can both use it.
 */
import { writeAtomic } from "../atomicfile.ts";
import { errorLine } from "./text.ts";
import type { Json } from "./types.ts";

export const CATEGORY_MAX = 10;
export const CATEGORY_CHATS_MAX = 100;
export const CATEGORY_NAME_MAX = 20;

/**
 * Names clients use for their automatic sections (LINE's default categories,
 * the TUI's 群組 / 一對一 and the pinned section). A category with one of
 * these names would put two same-named sections on a list.
 */
export const RESERVED_CATEGORY_NAMES: readonly string[] = [
  "全部",
  "好友",
  "群組",
  "社群",
  "AI",
  "官方帳號",
  "一對一",
  "釘選",
  "★ 釘選",
];

export interface Category {
  name: string;
  chats: string[];
}

export interface CategoryStore {
  /** Categories in display order. */
  list(): Category[];
  names(): string[];
  /** The category a chat is in, if any. */
  of(mid: string): string | undefined;
  /** Puts a chat into `name` (created when missing) or, with null, out of any. */
  assign(mid: string, name: string | null): boolean | { error: string };
  rename(name: string, to: string): boolean | { error: string };
  /** Deleting a missing category is not an error: the end state is the same. */
  remove(name: string): boolean;
  move(name: string, index: number): boolean | { error: string };
  /** Drops a chat from its category (local chat delete). */
  forget(mid: string): boolean;
  save(path?: string): Promise<void>;
  load(path?: string): Promise<void>;
}

/** The trimmed name, or the reason it cannot be one. */
export function categoryName(raw: unknown): string | { error: string } {
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name) return { error: "分類名稱不能是空的" };
  if (/\p{Cc}/u.test(name)) return { error: "分類名稱不能有控制字元" };
  if ([...name].length > CATEGORY_NAME_MAX) {
    return { error: `分類名稱最多 ${CATEGORY_NAME_MAX} 個字` };
  }
  if (RESERVED_CATEGORY_NAMES.includes(name)) {
    return { error: `「${name}」是保留的分區名稱` };
  }
  return name;
}

export function createCategoryStore(
  defaultPath: string,
  isChatMid: (mid: string) => boolean,
): CategoryStore {
  let categories: Category[] = [];
  const byChat = new Map<string, Category>();
  let writing = Promise.resolve();

  const find = (name: string) => categories.find((c) => c.name === name);
  const unassign = (mid: string): boolean => {
    const current = byChat.get(mid);
    if (!current) return false;
    current.chats = current.chats.filter((m) => m !== mid);
    byChat.delete(mid);
    return true;
  };

  return {
    list: () => categories.map((c) => ({ name: c.name, chats: [...c.chats] })),
    names: () => categories.map((c) => c.name),
    of: (mid) => byChat.get(mid)?.name,
    assign(mid, raw) {
      if (raw === null) return unassign(mid);
      const name = categoryName(raw);
      if (typeof name !== "string") return name;
      if (byChat.get(mid)?.name === name) return false;
      let target = find(name);
      if (!target) {
        if (categories.length >= CATEGORY_MAX) {
          return { error: `最多 ${CATEGORY_MAX} 個分類` };
        }
      } else if (target.chats.length >= CATEGORY_CHATS_MAX) {
        return { error: `「${name}」已經有 ${CATEGORY_CHATS_MAX} 間聊天室` };
      }
      unassign(mid);
      if (!target) {
        target = { name, chats: [] };
        categories.push(target);
      }
      target.chats.push(mid);
      byChat.set(mid, target);
      return true;
    },
    rename(name, raw) {
      const target = find(name);
      if (!target) return { error: "沒有這個分類" };
      const to = categoryName(raw);
      if (typeof to !== "string") return to;
      if (to === name) return false;
      if (find(to)) return { error: `已經有「${to}」這個分類` };
      target.name = to;
      return true;
    },
    remove(name) {
      const target = find(name);
      if (!target) return false;
      for (const mid of target.chats) byChat.delete(mid);
      categories = categories.filter((c) => c !== target);
      return true;
    },
    move(name, index) {
      const from = categories.findIndex((c) => c.name === name);
      if (from < 0) return { error: "沒有這個分類" };
      const to = Math.max(0, Math.min(categories.length - 1, index));
      if (to === from) return false;
      const [moved] = categories.splice(from, 1);
      categories.splice(to, 0, moved);
      return true;
    },
    forget: unassign,
    save(path = defaultPath) {
      // Serialised, and the list is read inside the queue: a queued write
      // carries the categories as they are now, like the chat preferences.
      writing = writing.then(() =>
        writeAtomic(
          path,
          JSON.stringify({
            v: 1,
            categories: categories.map((c) => ({
              name: c.name,
              chats: c.chats,
            })),
          }),
        )
      ).catch((e) => {
        // Losing the file costs the user sorting chats again, never a message.
        console.error("[categories] write failed:", errorLine(e));
      });
      return writing;
    },
    async load(path = defaultPath) {
      let text: string;
      try {
        text = await Deno.readTextFile(path);
      } catch {
        return; // no file yet: no categories
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (e) {
        console.error("[categories] unreadable file:", errorLine(e));
        return;
      }
      const list = (parsed as { categories?: unknown } | null)?.categories;
      if (!Array.isArray(list)) return;
      categories = [];
      byChat.clear();
      // The same limits a command enforces, so a hand-edited file cannot put
      // the store somewhere no command could have taken it.
      for (const entry of list) {
        if (categories.length >= CATEGORY_MAX) break;
        const rec = entry as { name?: unknown; chats?: unknown } | null;
        const name = categoryName(rec?.name);
        if (typeof name !== "string" || find(name)) continue;
        const category: Category = { name, chats: [] };
        for (const mid of Array.isArray(rec?.chats) ? rec.chats : []) {
          if (category.chats.length >= CATEGORY_CHATS_MAX) break;
          if (typeof mid !== "string" || !isChatMid(mid) || byChat.has(mid)) {
            continue;
          }
          category.chats.push(mid);
          byChat.set(mid, category);
        }
        categories.push(category);
      }
    },
  };
}

/**
 * `category` on the rows that have one, stamped on copies at write time like
 * `pinned`: the chat-summary cache hands the same row objects back, so a
 * stored field would go stale the moment a chat moved.
 */
export function categoryStamped<T extends { mid: string }>(
  list: T[],
  store: CategoryStore,
): T[] {
  return list.map((c) => {
    const category = store.of(c.mid);
    return category ? { ...c, category } : c;
  });
}

const CATEGORY_COMMANDS = new Set([
  "categories",
  "setCategory",
  "renameCategory",
  "deleteCategory",
  "moveCategory",
]);

/**
 * Category commands, answered without a LINE session like pin/unpin. Returns
 * null for any other command. `changed` runs after a change, before the
 * reply: it saves the file and republishes state.json.
 */
export function handleCategoryCommand(
  req: Json,
  store: CategoryStore,
  isChatMid: (mid: string) => boolean,
  changed: () => Promise<void>,
): Promise<Json> | null {
  const cmd = String(req.cmd ?? "");
  if (!CATEGORY_COMMANDS.has(cmd)) return null;
  if (cmd === "categories") {
    return Promise.resolve({ ok: true, data: { categories: store.list() } });
  }
  let result: boolean | { error: string };
  if (cmd === "setCategory") {
    const mid = String(req.chat ?? "");
    if (!mid) {
      return Promise.resolve({ ok: false, error: "沒有指定是哪一間聊天室" });
    }
    if (!isChatMid(mid)) {
      return Promise.resolve({ ok: false, error: "不支援的聊天室" });
    }
    const category = req.category;
    const clear = category === undefined || category === null ||
      (typeof category === "string" && !category.trim());
    result = store.assign(mid, clear ? null : String(category));
  } else if (cmd === "renameCategory") {
    result = store.rename(String(req.name ?? ""), String(req.to ?? ""));
  } else if (cmd === "deleteCategory") {
    result = store.remove(String(req.name ?? ""));
  } else {
    const index = req.index;
    if (typeof index !== "number" || !Number.isInteger(index)) {
      return Promise.resolve({ ok: false, error: "index 必須是整數" });
    }
    result = store.move(String(req.name ?? ""), index);
  }
  if (typeof result === "object") {
    return Promise.resolve({ ok: false, error: result.error });
  }
  if (!result) return Promise.resolve({ ok: true });
  return changed().then(() => ({ ok: true }));
}
