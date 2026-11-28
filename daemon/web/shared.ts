/**
 * Dependency-free shared constants and low-level helpers used across `daemon/web/`.
 *
 * Dependency direction: a leaf; imports nothing.
 */

export const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const CHAT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function asObject(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

export function fileStatKey(info: Deno.FileInfo): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtime?.getTime()}`;
}

export async function realOrNull(path: string): Promise<string | null> {
  try {
    return await Deno.realPath(path);
  } catch {
    return null;
  }
}

/** Inside `realDir` after symlinks resolve; `realDir` must already be real. */
export function insideDir(realDir: string, realPath: string): boolean {
  return realPath.startsWith(realDir + "/");
}
