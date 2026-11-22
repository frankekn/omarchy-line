// Bounded in-memory LRU cache of recent chat histories for instant chat switching.
// No browser or application dependencies.
import { applyEvent } from "./protocol.js";

export const HISTORY_CACHE_MAX_CHATS = 10;
export const HISTORY_CACHE_MAX_MESSAGES = 50;

function cacheKey(account, chat) {
  return `${account}\0${chat}`;
}

export function makeHistoryCache(
  maxChats = HISTORY_CACHE_MAX_CHATS,
  maxMessages = HISTORY_CACHE_MAX_MESSAGES,
) {
  const entries = new Map();

  function get(account, chat) {
    if (!account || !chat) return null;
    const key = cacheKey(account, chat);
    const rows = entries.get(key);
    if (!rows) return null;
    entries.delete(key);
    entries.set(key, rows);
    return rows.slice();
  }

  function set(account, chat, messages) {
    if (!account || !chat || !Array.isArray(messages)) return;
    const key = cacheKey(account, chat);
    const confirmed = messages.filter((m) => m && !m.pending);
    if (!confirmed.length) {
      entries.delete(key);
      return;
    }
    const trimmed = confirmed.slice(-maxMessages);
    entries.delete(key);
    entries.set(key, trimmed);
    while (entries.size > maxChats) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
  }

  function apply(account, chat, event, readerCount = 0) {
    if (!account || !chat || !event) return null;
    const key = cacheKey(account, chat);
    const rows = entries.get(key);
    if (!rows) return null;
    const updated = applyEvent(rows, event, account, readerCount)
      .filter((m) => m && !m.pending)
      .slice(-maxMessages);
    if (updated.length) {
      entries.set(key, updated);
      return updated.slice();
    }
    entries.delete(key);
    return null;
  }

  function clear() {
    entries.clear();
  }

  function size() {
    return entries.size;
  }

  return { get, set, apply, clear, size };
}
