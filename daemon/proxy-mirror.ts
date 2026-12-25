/**
 * Local `state.json` and `events.json` mirror state, revision monotonicity,
 * debounced disk persistence, and media-path rewriting for `proxy.ts`.
 */
import type { Client } from "@evex/linejs";
import { writeAtomic } from "./atomicfile.ts";
import { errorLine } from "./modules/text.ts";
import { pooledMap } from "./pool.ts";
import { asObject, type Json } from "./proxy-config.ts";
import { MAX_BG_DOWNLOADS, type RemoteMediaCache } from "./proxy-media.ts";

const MAX_EVENTS_RING = 200;
const STATE_REWRITE_DEBOUNCE_MS = 200;
const EVENTS_WRITE_DEBOUNCE_MS = 150;

export async function writeJsonAtomic(
  path: string,
  data: unknown,
): Promise<void> {
  await writeAtomic(path, JSON.stringify(data), 0o600);
}

export interface ProxyMirrorDeps {
  statePath: string;
  eventsPath: string;
  log: (line: string) => void;
  retireClipboardStages: (owner: Client, generation: number) => void;
}

export interface ProxySessionState {
  owner: Client;
  generation: number;
  accountMid: string;
}

export interface ProxyMirror {
  setMediaCache(cache: RemoteMediaCache): void;
  sessionState(): ProxySessionState;
  scheduleStateRewrite(): void;
  queueStateWrite(fn: () => Promise<void>): void;
  rewriteReplyData(cmd: string, data: unknown): Promise<unknown>;
  applyStateFrame(stateObj: Json): void;
  applyChatPatchFrame(frame: Json): Json | null;
  applyOrderedStreamFrame(
    frame: Json,
    broadcast: (out: Json) => void,
  ): Promise<void>;
  eventsResumeProtocol(): string | null;
  close(): Promise<void>;
}

/**
 * Create the proxy's local mirror state owner for `state.json`, `events.json`,
 * account session generation, and remote-to-local media path rewriting.
 */
export function createProxyMirror(deps: ProxyMirrorDeps): ProxyMirror {
  const { statePath, eventsPath, log, retireClipboardStages } = deps;
  let mediaCache: RemoteMediaCache | null = null;
  let closed = false;

  // Proxy session sentinel for clipboard stage bindings; retires on account change.
  let proxySessionGen = 1;
  const proxyOwner = {} as Client;
  let lastAccountMid = "";

  let stateRewriteTimer: ReturnType<typeof setTimeout> | null = null;
  let eventsWriteTimer: ReturnType<typeof setTimeout> | null = null;

  let latestRawState: Json | null = null;
  let remoteChatBoot = "";
  let lastRemoteChatRevision = -1;
  let localChatRevision = 0;
  let eventsBoot = "";
  let eventsSeq = 0;
  let eventsSeen = false;
  let eventsRing: Json[] = [];

  let stateWriteChain: Promise<void> = Promise.resolve();

  const cachedOrQueue = (remotePath: string): string =>
    mediaCache ? mediaCache.cachedOrQueue(remotePath) : "";

  const fetchLocal = async (
    remotePath: string,
    cacheKey?: string,
  ): Promise<string | null> =>
    mediaCache ? await mediaCache.fetchLocal(remotePath, cacheKey) : null;

  const queueStateWrite = (fn: () => Promise<void>) => {
    stateWriteChain = stateWriteChain.then(fn).catch((e) => {
      if (!closed) log(`[proxy] state write failed: ${errorLine(e)}`);
    });
  };

  const advanceChatRevision = (
    boot: string,
    remoteRev: unknown,
    bumpLocal: boolean,
  ): number | null => {
    const rev = typeof remoteRev === "number" && Number.isFinite(remoteRev)
      ? remoteRev
      : null;
    if (boot !== remoteChatBoot) {
      remoteChatBoot = boot;
      lastRemoteChatRevision = -1;
      localChatRevision = 0;
    }
    if (rev !== null && rev > lastRemoteChatRevision) {
      lastRemoteChatRevision = rev;
      localChatRevision = Math.max(localChatRevision + 1, rev);
    } else if (bumpLocal && rev !== null) {
      localChatRevision++;
    }
    return rev !== null ? localChatRevision : null;
  };

  const rewriteChatRow = (row: Json): Json => {
    const avatar = row.avatarPath;
    if (typeof avatar !== "string" || !avatar) return row;
    const local = cachedOrQueue(avatar);
    return local ? { ...row, avatarPath: local } : { ...row, avatarPath: "" };
  };

  const MEDIA_FIELDS = ["mediaPath", "fromAvatar"] as const;

  const rewriteMessageRowWithMap = (
    msg: Json,
    resolved: Map<string, string | null>,
  ): Json => {
    const copy = { ...msg };
    for (const field of MEDIA_FIELDS) {
      const remote = msg[field];
      if (typeof remote !== "string" || !remote) continue;
      const local = resolved.get(remote);
      if (local) copy[field] = local;
      else delete copy[field];
    }
    return copy;
  };

  // A message carries two host paths: its media and the sender's avatar. Each
  // is fetched into the local cache or dropped, so the panel never gets a path
  // that only exists on the host.
  const rewriteMessageRow = async (msg: Json): Promise<Json> => {
    const unique = new Set<string>();
    for (const field of MEDIA_FIELDS) {
      const remote = msg[field];
      if (typeof remote === "string" && remote) unique.add(remote);
    }
    if (!unique.size) return { ...msg };
    const entries = await Promise.all(
      [...unique].map(async (remote) =>
        [remote, await fetchLocal(remote)] as const
      ),
    );
    return rewriteMessageRowWithMap(msg, new Map(entries));
  };

  const rewriteMessageRows = async (rows: unknown[]): Promise<unknown[]> => {
    const unique = new Set<string>();
    for (const item of rows) {
      const row = asObject(item);
      if (!row) continue;
      for (const field of MEDIA_FIELDS) {
        const remote = row[field];
        if (typeof remote === "string" && remote) unique.add(remote);
      }
    }
    if (!unique.size) {
      return rows.map((item) => {
        const row = asObject(item);
        return row ? { ...row } : item;
      });
    }
    const entries = await pooledMap(
      [...unique],
      MAX_BG_DOWNLOADS,
      async (remote) => [remote, await fetchLocal(remote)] as const,
    );
    const resolved = new Map(entries ?? []);
    return rows.map((item) => {
      const row = asObject(item);
      return row ? rewriteMessageRowWithMap(row, resolved) : item;
    });
  };

  const rewriteEvent = async (ev: Json): Promise<Json> => {
    let next = ev;
    const msg = asObject(ev.message);
    if (msg) {
      next = { ...next, message: await rewriteMessageRow(msg) };
    }
    if (Array.isArray(ev.messages)) {
      next = { ...next, messages: await rewriteMessageRows(ev.messages) };
    }
    return next;
  };

  const syncAccountFromState = (rawState: Json): void => {
    const me = asObject(rawState.me);
    const nextMid = typeof me?.mid === "string" ? me.mid : "";
    if (nextMid !== lastAccountMid) {
      lastAccountMid = nextMid;
      proxySessionGen++;
      retireClipboardStages(proxyOwner, proxySessionGen - 1);
    }
  };

  const writeMirroredState = async (
    rawState: Json,
    bumpRevision = false,
  ): Promise<void> => {
    if (closed) return;
    const next: Json = { ...rawState };
    const me = asObject(rawState.me);
    syncAccountFromState(rawState);
    const boot = typeof rawState.bootId === "string" ? rawState.bootId : "";
    const stampedRev = advanceChatRevision(
      boot,
      rawState.chatsRevision,
      bumpRevision,
    );
    if (stampedRev !== null) next.chatsRevision = stampedRev;
    if (me && typeof me.avatarPath === "string" && me.avatarPath) {
      const local = cachedOrQueue(me.avatarPath);
      next.me = { ...me, avatarPath: local };
    }
    const login = asObject(rawState.login);
    if (login && typeof login.qrPng === "string" && login.qrPng) {
      const qrKey = `${login.qrPng}#${String(login.qrUrl ?? "")}`;
      const localQr = await fetchLocal(login.qrPng, qrKey);
      next.login = { ...login, qrPng: localQr ?? "" };
    }
    if (Array.isArray(rawState.chats)) {
      next.chats = rawState.chats.map((item) => {
        const row = asObject(item);
        return row ? rewriteChatRow(row) : item;
      });
    }
    await writeJsonAtomic(statePath, next);
  };

  const scheduleStateRewrite = () => {
    if (closed || !latestRawState || stateRewriteTimer !== null) return;
    stateRewriteTimer = setTimeout(() => {
      stateRewriteTimer = null;
      if (!closed && latestRawState) {
        const snapshot = latestRawState;
        queueStateWrite(() => writeMirroredState(snapshot, true));
      }
    }, STATE_REWRITE_DEBOUNCE_MS);
  };

  const scheduleEventsWrite = () => {
    if (closed || eventsWriteTimer !== null) return;
    eventsWriteTimer = setTimeout(() => {
      eventsWriteTimer = null;
      if (closed) return;
      void writeJsonAtomic(eventsPath, {
        bootId: eventsBoot,
        events: eventsRing,
      }).catch((e) => {
        if (!closed) log(`[proxy] events write failed: ${errorLine(e)}`);
      });
    }, EVENTS_WRITE_DEBOUNCE_MS);
  };

  const rewriteReplyData = async (
    cmd: string,
    data: unknown,
  ): Promise<unknown> => {
    if (cmd === "preview" || cmd === "download" || cmd === "albumPhoto") {
      const obj = asObject(data);
      if (obj && typeof obj.path === "string" && obj.path) {
        const local = await fetchLocal(obj.path);
        if (!local) return null;
        return { ...obj, path: local };
      }
      return data;
    }
    if (cmd === "history" && Array.isArray(data)) {
      return await rewriteMessageRows(data);
    }
    if (cmd === "chatMedia") {
      const page = asObject(data);
      return page && Array.isArray(page.items)
        ? { ...page, items: await rewriteMessageRows(page.items) }
        : data;
    }
    if ((cmd === "members" || cmd === "reactions") && Array.isArray(data)) {
      return data.map((item) => {
        const row = asObject(item);
        if (!row || typeof row.avatarPath !== "string" || !row.avatarPath) {
          return item;
        }
        return { ...row, avatarPath: cachedOrQueue(row.avatarPath) };
      });
    }
    if (cmd === "events") {
      const obj = asObject(data);
      if (obj && Array.isArray(obj.events)) {
        const rewritten = await pooledMap(
          obj.events,
          MAX_BG_DOWNLOADS,
          async (item) => {
            const ev = asObject(item);
            return ev ? await rewriteEvent(ev) : item;
          },
        ) ?? obj.events;
        return { ...obj, events: rewritten };
      }
      return data;
    }
    if (
      cmd === "send" || cmd === "reply" || cmd === "sendFile" ||
      cmd === "forwardMedia" || cmd === "sendSticker"
    ) {
      const row = asObject(data);
      if (row) return await rewriteMessageRow(row);
    }
    return data;
  };

  const applyStateFrame = (stateObj: Json): void => {
    syncAccountFromState(stateObj);
    latestRawState = stateObj;
    queueStateWrite(() => writeMirroredState(stateObj));
  };

  const applyChatPatchFrame = (frame: Json): Json | null => {
    const row = asObject(frame.chat);
    if (!row) return null;
    const boot = typeof frame.boot === "string" ? frame.boot : remoteChatBoot;
    const stampedRev = advanceChatRevision(
      boot,
      frame.chatsRevision,
      false,
    );
    return {
      ...frame,
      chat: rewriteChatRow(row),
      ...(stampedRev !== null ? { chatsRevision: stampedRev } : {}),
    };
  };

  const applyOrderedStreamFrame = async (
    frame: Json,
    broadcast: (out: Json) => void,
  ): Promise<void> => {
    if (frame.web === "events") {
      const payload = asObject(frame.events);
      if (!payload) return;
      const wasReconnect = eventsSeen;
      const boot = typeof payload.bootId === "string" ? payload.bootId : "";
      if (boot && boot !== eventsBoot) {
        eventsBoot = boot;
        eventsSeq = 0;
        eventsRing = [];
      }
      const list = Array.isArray(payload.events) ? payload.events : [];
      const caughtUp: Json[] = [];
      for (const rawEv of list) {
        const ev = asObject(rawEv);
        if (!ev) continue;
        const seq = Number(ev.seq);
        if (Number.isSafeInteger(seq) && seq > eventsSeq) {
          eventsSeq = seq;
          const rewritten = await rewriteEvent(ev);
          eventsRing.push(rewritten);
          if (wasReconnect) caughtUp.push(rewritten);
        }
      }
      const lastSeq = Number(payload.seq);
      if (Number.isSafeInteger(lastSeq) && lastSeq > eventsSeq) {
        eventsSeq = lastSeq;
      }
      if (eventsRing.length > MAX_EVENTS_RING) {
        eventsRing = eventsRing.slice(-MAX_EVENTS_RING);
      }
      eventsSeen = true;
      await writeJsonAtomic(eventsPath, {
        bootId: eventsBoot,
        events: eventsRing,
      }).catch((e) => {
        if (!closed) log(`[proxy] events write failed: ${errorLine(e)}`);
      });
      // Re-deliver events missed while upstream WS was disconnected to any
      // local panel/client that stayed connected to the local socket.
      for (const ev of caughtUp) {
        broadcast({ boot: eventsBoot, event: ev });
      }
      return;
    }

    // Live push event from daemon.
    if (frame.event) {
      const ev = asObject(frame.event);
      if (!ev) return;
      const boot = typeof frame.boot === "string" ? frame.boot : eventsBoot;
      if (boot && boot !== eventsBoot) {
        eventsBoot = boot;
        eventsSeq = 0;
        eventsRing = [];
      }
      const rewrittenEv = await rewriteEvent(ev);
      const seq = Number(rewrittenEv.seq);
      if (Number.isSafeInteger(seq) && seq > eventsSeq) {
        eventsSeq = seq;
        eventsRing.push(rewrittenEv);
        if (eventsRing.length > MAX_EVENTS_RING) {
          eventsRing = eventsRing.slice(-MAX_EVENTS_RING);
        }
        eventsSeen = true;
        scheduleEventsWrite();
      }
      broadcast({ ...frame, event: rewrittenEv });
    }
  };

  return {
    setMediaCache(cache: RemoteMediaCache) {
      mediaCache = cache;
    },
    sessionState(): ProxySessionState {
      return {
        owner: proxyOwner,
        generation: proxySessionGen,
        accountMid: lastAccountMid,
      };
    },
    scheduleStateRewrite,
    queueStateWrite,
    rewriteReplyData,
    applyStateFrame,
    applyChatPatchFrame,
    applyOrderedStreamFrame,
    eventsResumeProtocol(): string | null {
      if (
        eventsSeen && /^[A-Za-z0-9_-]{1,128}$/.test(eventsBoot) &&
        Number.isSafeInteger(eventsSeq) && eventsSeq >= 0
      ) {
        return `enil-events-v1.${eventsBoot}.${eventsSeq}`;
      }
      return null;
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      if (stateRewriteTimer !== null) {
        clearTimeout(stateRewriteTimer);
        stateRewriteTimer = null;
      }
      if (eventsWriteTimer !== null) {
        clearTimeout(eventsWriteTimer);
        eventsWriteTimer = null;
      }
      await stateWriteChain.catch(() => {});
    },
  };
}
