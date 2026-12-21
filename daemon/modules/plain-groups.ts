/**
 * Operator allowlist of groups verified as never sealed (`plain-groups.json`
 * in the profile state dir: a JSON array of group MIDs). Missing, unreadable
 * or malformed means empty, which keeps every group strict. linejs still
 * re-checks each listed group with LINE on every send.
 */
const GROUP_MID = /^c[0-9a-f]{32}$/;

export function parsePlainGroups(raw: string | undefined): Set<string> {
  if (!raw) return new Set();
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return new Set();
    return new Set(
      value.filter((m): m is string =>
        typeof m === "string" && GROUP_MID.test(m)
      ),
    );
  } catch {
    return new Set();
  }
}

/** Synchronous so onLoggedIn gains no await point before its first request. */
export function loadPlainGroups(stateDir: string): Set<string> {
  try {
    return parsePlainGroups(
      Deno.readTextFileSync(`${stateDir}/plain-groups.json`),
    );
  } catch {
    return new Set();
  }
}
