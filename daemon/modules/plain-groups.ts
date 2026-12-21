/**
 * Operator allowlist of groups verified as never sealed (`plain-groups.json`
 * in the profile state dir: a JSON array of group MIDs). Missing, unreadable
 * or malformed means empty, which keeps every group strict. linejs still
 * re-checks each listed group with LINE on every send.
 */
const GROUP_MID = /^c[0-9a-f]{32}$/;

/** Logs why a present file was ignored, never its content or MIDs. */
function ignored(reason: string): Set<string> {
  console.error(`[e2ee] plain-groups.json ignored: ${reason}`);
  return new Set();
}

export function parsePlainGroups(raw: string | undefined): Set<string> {
  if (!raw) return new Set();
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return ignored("invalid JSON");
  }
  if (!Array.isArray(value)) return ignored("not a JSON array");
  return new Set(
    value.filter((m): m is string =>
      typeof m === "string" && GROUP_MID.test(m)
    ),
  );
}

/** Synchronous so onLoggedIn gains no await point before its first request. */
export function loadPlainGroups(stateDir: string): Set<string> {
  let raw: string;
  try {
    raw = Deno.readTextFileSync(`${stateDir}/plain-groups.json`);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return new Set();
    return ignored(e instanceof Error ? e.name : "unreadable");
  }
  return parsePlainGroups(raw);
}
