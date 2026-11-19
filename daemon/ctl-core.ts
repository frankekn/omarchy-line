/**
 * Shared agent-facing control helpers for both `enil-ctl.ts` (CLI) and
 * `enil-mcp.ts` (stdio MCP server).
 *
 * Read-heavy queries (chat list, state) read local files directly with zero
 * socket or network overhead; actions (`history`, `send`, `reply`, `sendFile`,
 * `download`) talk over each profile's Unix socket (`markRead` is always false
 * so agents never steal read receipts from desktop/mobile LINE).
 */
import { TextLineStream } from "@std/streams/text-line-stream";
import {
  DEFAULT_PROFILE,
  parseProfileName,
  profileStateDir,
} from "./profiles.ts";

export interface ControlPolicy {
  /** When set, every request is locked to this single profile. */
  lockedProfile: string | null;
  /** When true, mutating operations (send, reply, sendFile, profile edits) fail closed. */
  readOnly: boolean;
}

export interface ChatListOptions {
  unreadOnly?: boolean;
  query?: string;
  /** Maximum rows to return; 0 means unlimited. Defaults to 50. */
  limit?: number;
}

export interface ChatSummaryRow {
  mid: string;
  name?: string;
  kind?: string;
  unread?: number;
  lastText?: string;
  lastFrom?: string;
  lastTime?: number;
  pinned?: boolean;
  muted?: boolean;
  hidden?: boolean;
}

export function baseStateDir(
  env: { get(key: string): string | undefined } = Deno.env,
): string {
  const home = env.get("HOME") ?? "";
  return `${env.get("XDG_STATE_HOME") || `${home}/.local/state`}/enil`;
}

export function policyFromEnv(
  env: { get(key: string): string | undefined } = Deno.env,
): ControlPolicy {
  const rawLock = env.get("ENIL_LOCK_PROFILE");
  const lockedProfile = rawLock !== undefined && rawLock !== ""
    ? parseProfileName(rawLock)
    : null;
  const ro = (env.get("ENIL_READONLY") ?? "").trim().toLowerCase();
  const readOnly = ro === "1" || ro === "true" || ro === "yes";
  return { lockedProfile, readOnly };
}

export function resolveProfile(
  requested: string | undefined,
  policy: ControlPolicy,
  envProfile?: string,
): string {
  const target = requested !== undefined && requested !== ""
    ? parseProfileName(requested)
    : policy.lockedProfile ?? parseProfileName(envProfile);
  if (policy.lockedProfile && target !== policy.lockedProfile) {
    throw new Error(
      `Profile access locked to "${policy.lockedProfile}" (refused "${target}")`,
    );
  }
  return target;
}

export function assertWritable(policy: ControlPolicy, action: string): void {
  if (policy.readOnly) {
    throw new Error(`ENIL_READONLY is enabled (refused "${action}")`);
  }
}

export async function sendSocketCommand(
  sockPath: string,
  payload: Record<string, unknown>,
  timeoutMs = 30_000,
): Promise<Record<string, unknown>> {
  const conn = await Deno.connect({ transport: "unix", path: sockPath });
  const id = `ctl-${crypto.randomUUID()}`;
  const req = JSON.stringify({ id, ...payload }) + "\n";
  const timer = setTimeout(() => {
    try {
      conn.close();
    } catch { /* closed */ }
  }, timeoutMs);
  try {
    const bytes = new TextEncoder().encode(req);
    let off = 0;
    while (off < bytes.length) off += await conn.write(bytes.subarray(off));
    const lines = conn.readable
      .pipeThrough(new TextDecoderStream())
      .pipeThrough(new TextLineStream());
    for await (const line of lines) {
      if (!line.trim()) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (parsed.id === id) return parsed;
    }
    throw new Error("daemon closed socket before replying");
  } finally {
    clearTimeout(timer);
    try {
      conn.close();
    } catch { /* already closed */ }
  }
}

export function defaultSockPath(baseDir: string): string {
  return `${profileStateDir(baseDir, DEFAULT_PROFILE)}/sock`;
}

export function profilePaths(baseDir: string, profile: string): {
  dir: string;
  sock: string;
  statePath: string;
  eventsPath: string;
} {
  const dir = profileStateDir(baseDir, profile);
  return {
    dir,
    sock: `${dir}/sock`,
    statePath: `${dir}/state.json`,
    eventsPath: `${dir}/events.json`,
  };
}

export async function listChatsLocal(
  baseDir: string,
  profile: string,
  opts: ChatListOptions = {},
): Promise<{
  profile: string;
  total: number;
  returned: number;
  chats: ChatSummaryRow[];
}> {
  const { statePath } = profilePaths(baseDir, profile);
  const raw = JSON.parse(await Deno.readTextFile(statePath)) as {
    chats?: unknown[];
  };
  const all = Array.isArray(raw.chats) ? raw.chats as ChatSummaryRow[] : [];
  const q = (opts.query ?? "").trim().toLowerCase();
  let filtered = all.filter((row) => !row.hidden);
  if (opts.unreadOnly) {
    filtered = filtered.filter((row) => Number(row.unread ?? 0) > 0);
  }
  if (q) {
    filtered = filtered.filter((row) =>
      String(row.name ?? "").toLowerCase().includes(q) ||
      String(row.lastText ?? "").toLowerCase().includes(q) ||
      String(row.lastFrom ?? "").toLowerCase().includes(q) ||
      String(row.mid ?? "").toLowerCase().includes(q)
    );
  }
  const limit = opts.limit === undefined ? 50 : opts.limit;
  const chats = limit > 0 ? filtered.slice(0, limit) : filtered;
  return {
    profile,
    total: filtered.length,
    returned: chats.length,
    chats,
  };
}
