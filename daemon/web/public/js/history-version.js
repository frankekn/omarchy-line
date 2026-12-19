// Pure Web history version ownership and bounded replay redaction policy.
// At most one bridge replay page of version transitions, never bodies.
export const MAX_REDACTIONS = 1_000;
export const UNOBSERVED = Symbol("history metadata unavailable");

const REDACTION_KINDS = new Set(["unsend", "deleteMessage", "deleteChat"]);

export function isRedactionKind(kind) {
  return REDACTION_KINDS.has(kind);
}

// A missing metadata row is itself a baseline, distinct from a legacy
// row with an empty version and from a version minted by a failed put.
export function diskVersion(lru) {
  return lru ? lru.version ?? "" : null;
}

export function gapPrefix(position) {
  return position?.boot && position.streamId &&
      Number.isSafeInteger(position.seq)
    ? JSON.stringify([position.boot, position.streamId, position.seq]) + ":"
    : "";
}

// Durable events can be replayed under a later boot. Live-only events
// have no durable stream and may reuse a sequence after a restart.
export function redactionPosition(event, boot = "", stream = "") {
  if (!Number.isSafeInteger(event?.seq) || event.seq <= 0) return null;
  if (stream) return JSON.stringify(["stream", stream, event.seq]);
  if (boot) return JSON.stringify(["boot", boot, event.seq]);
  return Number.isSafeInteger(event.at)
    ? JSON.stringify(["legacy", event.at, event.seq])
    : null;
}

export function parsePosition(position) {
  if (typeof position !== "string" || !position) return null;
  try {
    const parsed = JSON.parse(position);
    if (!Array.isArray(parsed) || parsed.length !== 3) return null;
    const [source, scopeId, seq] = parsed;
    if (source !== "stream" && source !== "boot" && source !== "legacy") {
      return null;
    }
    const validScope = source === "legacy"
      ? Number.isSafeInteger(scopeId)
      : typeof scopeId === "string" && scopeId.length > 0;
    if (!validScope || !Number.isSafeInteger(seq) || seq <= 0) return null;
    return [source, scopeId, seq];
  } catch {
    return null;
  }
}

function parseGapStreamPosition(version) {
  if (typeof version !== "string" || !version) return null;
  const sep = version.lastIndexOf(":");
  if (sep <= 0) return null;
  try {
    const parsed = JSON.parse(version.slice(0, sep));
    if (!Array.isArray(parsed) || parsed.length !== 3) return null;
    const [boot, streamId, seq] = parsed;
    if (
      typeof boot !== "string" || !boot ||
      typeof streamId !== "string" || !streamId ||
      !Number.isSafeInteger(seq) || seq <= 0
    ) return null;
    return ["stream", streamId, seq];
  } catch {
    return null;
  }
}

function normalizeGapPosition(entry) {
  if (!Array.isArray(entry) || entry.length !== 3) return null;
  const [source, scopeId, seq] = entry;
  if (
    source !== "stream" || typeof scopeId !== "string" || !scopeId ||
    !Number.isSafeInteger(seq) || seq <= 0
  ) {
    return null;
  }
  return [source, scopeId, seq];
}

export function lruGapPosition(lru, fallbackVersion = "") {
  let best;
  for (
    const candidate of [
      normalizeGapPosition(lru?.gap),
      parseGapStreamPosition(lru?.version),
      parseGapStreamPosition(fallbackVersion),
    ]
  ) {
    if (!candidate) continue;
    if (!best || candidate[1] !== best[1] || candidate[2] > best[2]) {
      best = candidate;
    }
  }
  return best;
}

export function redactionLog(lru) {
  if (Array.isArray(lru?.redactions)) return lru.redactions;
  // Upgrade the single [boot, stream, seq] position stored by older pages.
  const last = lru?.redaction;
  if (!last?.position) return [];
  try {
    const [boot, stream, seq] = JSON.parse(last.position);
    const position = redactionPosition({ seq }, boot, stream);
    if (position) {
      return [{ position, previous: last.previous, version: lru.version }];
    }
  } catch { /* An invalid legacy position cannot grant write access. */ }
  return [];
}

function normalizeFloor(floor) {
  if (!Array.isArray(floor) || !floor.length) return undefined;
  const valid = [];
  for (const entry of floor) {
    if (!Array.isArray(entry) || entry.length !== 3) continue;
    const [source, scopeId, seq] = entry;
    if (
      (source !== "stream" && source !== "boot") ||
      typeof scopeId !== "string" || !scopeId ||
      !Number.isSafeInteger(seq) || seq <= 0
    ) continue;
    valid.push([source, scopeId, seq]);
  }
  return valid.length ? valid : undefined;
}

export function isRowBornAtOrAfter(row, parsedPosition) {
  if (!parsedPosition) return false;
  const [source, scopeId, seq] = parsedPosition;
  if (source !== "stream" && source !== "boot") return false;
  const floor = normalizeFloor(row?.floor);
  if (!floor) return false;
  return floor.some(([fSource, fScope, fSeq]) =>
    fSource === source && fScope === scopeId && seq <= fSeq
  );
}

export function matchesOwnedVersion(owned, gapPrefixStr, version) {
  if (owned === undefined || owned === UNOBSERVED) return false;
  return owned === version || Boolean(
    gapPrefixStr && typeof owned === "string" &&
      owned.startsWith(gapPrefixStr) &&
      typeof version === "string" && version.startsWith(gapPrefixStr),
  );
}

function maxSeqForScope(log, source, scopeId) {
  let max = null;
  for (const entry of log) {
    const parsed = parsePosition(entry?.position);
    if (
      parsed && parsed[0] === source && parsed[1] === scopeId &&
      (max === null || parsed[2] > max)
    ) {
      max = parsed[2];
    }
  }
  return max;
}

function diskGapSeqForScope(lru, previous, log, source, scopeId) {
  if (source !== "stream") return null;
  let max = null;
  for (
    const parsed of [
      normalizeGapPosition(lru?.gap),
      parseGapStreamPosition(previous),
      parseGapStreamPosition(log[0]?.previous),
    ]
  ) {
    if (
      parsed && parsed[1] === scopeId && (max === null || parsed[2] > max)
    ) {
      max = parsed[2];
    }
  }
  return max;
}

function isEvictedRedactionObsolete(event, parsedPosition, row) {
  if (!Array.isArray(row?.messages) || !row.messages.length) return true;
  if (event.kind === "deleteChat") {
    return isRowBornAtOrAfter(row, parsedPosition);
  }
  return !row.messages.some((m) =>
    String(m.id) === String(event.messageId) &&
    (event.kind !== "unsend" || !m.unsent)
  );
}

/**
 * @returns {{
 *   action: "apply" | "skip",
 *   hasOwnedUpdate: boolean,
 *   nextOwned?: symbol | string,
 *   version?: string,
 *   redactions?: Array<{ position: string, previous: string | null, version: string }>,
 *   gap?: [string, string, number],
 * }}
 */
export function decideRedaction({
  hasBaseline,
  owned,
  gapPrefix: gapPrefixStr = "",
  lru,
  row,
  event,
  boot = "",
  stream = "",
  mintVersion,
  maxRedactions = MAX_REDACTIONS,
}) {
  const position = redactionPosition(event, boot, stream);
  const log = redactionLog(lru);
  const duplicate = position
    ? log.find((entry) => entry.position === position)
    : null;
  if (duplicate) {
    // A peer may already have applied the entire batch. Advance exactly
    // one link, without re-deleting a chat that has since been revived.
    if (
      hasBaseline &&
      matchesOwnedVersion(owned, gapPrefixStr, duplicate.previous)
    ) {
      return {
        action: "skip",
        hasOwnedUpdate: true,
        nextOwned: duplicate.version,
      };
    }
    if (!hasBaseline) {
      // With no prior baseline, seeing one duplicate proves nothing
      // about which other redactions this page has already applied.
      return {
        action: "skip",
        hasOwnedUpdate: true,
        nextOwned: UNOBSERVED,
      };
    }
    return { action: "skip", hasOwnedUpdate: false };
  }
  const previous = diskVersion(lru);
  const matchesDisk = hasBaseline &&
    matchesOwnedVersion(owned, gapPrefixStr, previous);
  const parsedPosition = parsePosition(position);
  const maxSeq = parsedPosition
    ? maxSeqForScope(log, parsedPosition[0], parsedPosition[1])
    : null;
  const gapSeq = parsedPosition
    ? diskGapSeqForScope(
      lru,
      previous,
      log,
      parsedPosition[0],
      parsedPosition[1],
    )
    : null;
  const isOlderThanDisk = Boolean(
    parsedPosition && !matchesDisk && (
      (maxSeq !== null && parsedPosition[2] < maxSeq) ||
      (gapSeq !== null && parsedPosition[2] <= gapSeq) ||
      isRowBornAtOrAfter(row, parsedPosition)
    ),
  );
  // An older page can lag beyond our bounded replay window or a gap sweep.
  // An already removed target or provably post-deleteChat revival must not
  // revoke the leading page's write permission.
  if (
    isOlderThanDisk && isEvictedRedactionObsolete(event, parsedPosition, row)
  ) {
    return !hasBaseline
      ? { action: "skip", hasOwnedUpdate: true, nextOwned: UNOBSERVED }
      : { action: "skip", hasOwnedUpdate: false };
  }
  const version = mintVersion();
  const kept = maxRedactions > 1 ? log.slice(1 - maxRedactions) : [];
  const redactions = position
    ? [...kept, { position, previous, version }]
    : log;
  const gap = lruGapPosition(lru);
  const apply = (hasOwnedUpdate, nextOwned) => ({
    action: "apply",
    version,
    redactions,
    ...(gap ? { gap } : {}),
    hasOwnedUpdate,
    ...(nextOwned !== undefined ? { nextOwned } : {}),
  });
  const unseenCanAdopt = !hasBaseline &&
    (previous === null || (Boolean(position) && !isOlderThanDisk));
  if (matchesDisk || unseenCanAdopt) return apply(true, version);
  if (!hasBaseline) return apply(true, UNOBSERVED);
  return apply(false);
}

export function makeHistoryVersionTracker(maxRedactions = MAX_REDACTIONS) {
  const ownedVersions = new Map();
  // Only a committed deletion of this chat or a confirmed account sweep
  // proves that a later snapshot was created after the deletion. Never use
  // another chat's watermark to exempt an old row from a privacy operation.
  const clearedAt = new Map();
  function nextRowFloor(acct, chat, existingRow) {
    if (existingRow?.messages?.length) return normalizeFloor(existingRow.floor);
    const observed = clearedAt.get(acct);
    if (!observed) return undefined;
    return normalizeFloor([observed.get(""), observed.get(chat)]);
  }

  function observeRead(acct, lru, row) {
    if ((lru || row) && !ownedVersions.has(acct)) {
      ownedVersions.set(acct, diskVersion(lru) ?? UNOBSERVED);
    }
  }

  function beginFirstWrite(acct) {
    if (ownedVersions.has(acct)) return false;
    ownedVersions.set(acct, UNOBSERVED);
    return true;
  }

  function adopt(acct, version) {
    ownedVersions.set(acct, version);
  }

  function recordGap(acct, version) {
    ownedVersions.set(acct, version ?? UNOBSERVED);
    const position = parseGapStreamPosition(version);
    clearedAt.delete(acct);
    if (position) clearedAt.set(acct, new Map([["", position]]));
  }

  function writableVersion(acct, gapPrefixStr, lru) {
    const version = diskVersion(lru);
    if (
      version === null || !ownedVersions.has(acct) ||
      !matchesOwnedVersion(ownedVersions.get(acct), gapPrefixStr, version)
    ) {
      return null;
    }
    return version;
  }

  function planRedaction(acct, gapPrefixStr, params) {
    return decideRedaction({
      ...params,
      hasBaseline: ownedVersions.has(acct),
      owned: ownedVersions.get(acct),
      gapPrefix: gapPrefixStr,
      maxRedactions,
    });
  }

  function commitDecision(acct, decision, event, boot, stream) {
    // A peer advancing through the exact committed transition has the same
    // evidence as its writer. An unobserved or lagging tab does not.
    const advanced = decision.hasOwnedUpdate &&
      decision.nextOwned !== UNOBSERVED;
    if (advanced && event?.kind === "deleteChat") {
      const positions = clearedAt.get(acct) ?? new Map();
      positions.delete(event.chat);
      const position = parsePosition(redactionPosition(event, boot, stream));
      if (position) positions.set(event.chat, position);
      const sweep = positions.has("");
      if (positions.size > maxRedactions + Number(sweep)) {
        const keys = positions.keys();
        if (sweep) keys.next(); // recordGap always installs the sweep first.
        positions.delete(keys.next().value);
      }
      clearedAt.set(acct, positions);
    }
    if (decision?.hasOwnedUpdate) {
      ownedVersions.set(acct, decision.nextOwned);
    }
  }

  function forget(matches) {
    for (const acct of ownedVersions.keys()) {
      if (matches(acct)) {
        ownedVersions.delete(acct);
        clearedAt.delete(acct);
      }
    }
  }

  return {
    nextRowFloor,
    observeRead,
    beginFirstWrite,
    adopt,
    recordGap,
    writableVersion,
    planRedaction,
    commitDecision,
    forget,
  };
}
