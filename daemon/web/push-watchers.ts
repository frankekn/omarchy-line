/**
 * Tail-only `notices.json` watchers for subscribed non-default profiles.
 *
 * Dependency direction: imports ./notices.ts (type-only) and ./shared.ts.
 */
import type { NoticeEntry } from "./notices.ts";
import { asObject, fileStatKey } from "./shared.ts";

const RESTART_RECENT_WINDOW_MS = 60_000;

export interface ProfileWatcher {
  profile: string;
  noticesPath: string;
  startedAt: number;
  initialized: boolean;
  fileKey: string;
  bootId: string;
  lastSeq: number;
  polling: Promise<void> | null;
  timer: ReturnType<typeof setInterval>;
}

export function noticeSeq(id: unknown, bootId: string): number {
  if (typeof id !== "string" || !bootId) return 0;
  const prefix = `${bootId}.`;
  if (!id.startsWith(prefix)) return 0;
  const tail = id.slice(prefix.length);
  return /^\d{1,15}$/.test(tail) ? Number(tail) : 0;
}

export async function pollProfileNotices(
  watcher: ProfileWatcher,
  isClosed: () => boolean,
  now: () => number,
  onNotice: (profile: string, entry: NoticeEntry) => void,
): Promise<void> {
  if (isClosed()) return;
  const info = await Deno.stat(watcher.noticesPath).catch(() => null);
  if (!info) {
    // Mark initialized so the first notice written later is treated as new.
    watcher.initialized = true;
    return;
  }
  const key = fileStatKey(info);
  if (key === watcher.fileKey) return;

  const text = await Deno.readTextFile(watcher.noticesPath).catch(() => "");
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = asObject(JSON.parse(text));
  } catch {
    return;
  }
  if (!parsed || !Array.isArray(parsed.notices)) return;
  watcher.fileKey = key;

  const bootId = typeof parsed.bootId === "string" ? parsed.bootId : "";
  const entries: NoticeEntry[] = [];
  let maxSeq = 0;
  for (const item of parsed.notices) {
    const obj = asObject(item);
    if (!obj || typeof obj.id !== "string" || typeof obj.kind !== "string") {
      continue;
    }
    const seq = noticeSeq(obj.id, bootId);
    if (seq > maxSeq) maxSeq = seq;
    entries.push(obj as NoticeEntry);
  }

  if (!watcher.initialized) {
    // Tail-only on initial attach: never replay historical notices.
    watcher.initialized = true;
    watcher.bootId = bootId;
    watcher.lastSeq = maxSeq;
    return;
  }

  const ts = now();
  let fresh: NoticeEntry[];
  if (bootId && bootId === watcher.bootId) {
    fresh = entries.filter((entry) =>
      noticeSeq(entry.id, bootId) > watcher.lastSeq
    );
  } else {
    // Child daemon booted or first notices.json appeared after attach.
    const cutoff = Math.max(
      watcher.startedAt,
      ts - RESTART_RECENT_WINDOW_MS,
    );
    fresh = entries.filter((entry) => {
      const at = typeof entry.at === "number" && Number.isFinite(entry.at)
        ? entry.at
        : ts;
      return at >= cutoff;
    });
  }
  watcher.bootId = bootId;
  watcher.lastSeq = maxSeq;

  for (const entry of fresh) {
    if (entry.kind !== "notice") continue;
    onNotice(watcher.profile, entry);
  }
}
