/**
 * Remote thin proxy: turns a client machine into a pure client of a remote
 * enil Host Daemon (e.g. a Mac mini over Tailscale) while preserving the exact
 * local panel contract:
 *
 *   ~/.local/state/enil/state.json   mirrored atomically from remote /api/ws
 *   ~/.local/state/enil/events.json  mirrored atomically from remote /api/ws
 *   ~/.local/state/enil/sock         local Unix socket multiplexing commands
 *   ~/.local/state/enil/media/remote on-demand local cache of /api/file
 *
 * Panel.qml, DaemonSupervisor.qml, enil-ctl and enil-mcp work unmodified
 * without hosting a second LINE session on the client machine. Local-only
 * capabilities (Wayland clipboard staging, external HTTPS image previews,
 * local file uploads) run locally and stream uploads to /api/upload.
 */
import { TextLineStream } from "@std/streams/text-line-stream";
import { createClipboardStages } from "./clipboard.ts";
import { ImageCache } from "./imagecache.ts";
import { errorLine } from "./modules/text.ts";
import { parseProfileName, profileStateDir } from "./profiles.ts";
import {
  createLocalCommandHandler,
  type LocalClient,
  matchesPushFilter,
} from "./proxy-commands.ts";
import {
  asObject,
  type Json,
  makeStateDecoder,
  parseRemoteTarget,
  readRemoteConfig,
  REMOTE_CONFIG_FILE,
  type RemoteConfig,
  resolveRemoteStartup,
} from "./proxy-config.ts";
import { RemoteAuth, RemoteMediaCache } from "./proxy-media.ts";
import { createProxyMirror, writeJsonAtomic } from "./proxy-mirror.ts";
import { enrichWireError } from "./wire-errors.ts";

export {
  makeStateDecoder,
  parseRemoteTarget,
  readRemoteConfig,
  REMOTE_CONFIG_FILE,
  type RemoteConfig,
  resolveRemoteStartup,
};

const STATE_DELTA_PROTOCOL = "enil-state-delta-v1";
const MAX_LINE_BYTES = 1024 * 1024;
const MAX_PENDING_UPSTREAM = 256;
const MAX_SUBSCRIBE_BUFFER = 2_000;
const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 15_000;
const SWEEP_INTERVAL_MS = 3600 * 1000;
const MEDIA_FETCH_TIMEOUT_MS = 20_000;

export interface RemoteProxyOptions {
  /** Base URL of the remote Host Daemon web gateway, e.g. http://100.x.y.z:3440. */
  remoteUrl: string;
  /** Optional ENIL_WEB_KEY when not using Tailscale owner auto-auth. */
  remoteKey?: string;
  /** Profile name to mirror (defaults to "default"). */
  profile?: string;
  /** Local state directory where state.json, events.json, sock, and media live. */
  stateDir: string;
  sockPath?: string;
  statePath?: string;
  eventsPath?: string;
  log?: (line: string) => void;
  /** Override media sweep interval (0 disables periodic sweep in tests). */
  sweepIntervalMs?: number;
  /** Override per-file remote media fetch timeout in ms (defaults to 20s). */
  mediaFetchTimeoutMs?: number;
}

export interface RemoteProxyHandle {
  close(): Promise<void>;
  waitConnected(timeoutMs?: number): Promise<boolean>;
}

interface PendingUpstream {
  client: LocalClient;
  localId: unknown;
  cmd: string;
}

/**
 * Start the local thin proxy that mirrors a remote enil Host Daemon into
 * `opts.stateDir`.
 */
export async function startRemoteProxy(
  opts: RemoteProxyOptions,
): Promise<RemoteProxyHandle> {
  const log = opts.log ?? ((line: string) => console.log(line));
  const target = parseRemoteTarget(opts.remoteUrl, opts.profile);
  const profile = target.profile;
  const stateDir = opts.stateDir;
  const sockPath = opts.sockPath ?? `${stateDir}/sock`;
  const statePath = opts.statePath ?? `${stateDir}/state.json`;
  const eventsPath = opts.eventsPath ?? `${stateDir}/events.json`;
  const mediaDir = `${stateDir}/media`;
  const remoteMediaDir = `${mediaDir}/remote`;
  const imageDir = `${mediaDir}/public-images`;

  await Deno.mkdir(stateDir, { recursive: true, mode: 0o700 });
  await Deno.mkdir(remoteMediaDir, { recursive: true, mode: 0o700 });
  await Deno.mkdir(imageDir, { recursive: true, mode: 0o700 });
  await Deno.chmod(stateDir, 0o700).catch(() => {});

  const auth = new RemoteAuth(target.signinUrl, (opts.remoteKey ?? "").trim());
  const imageCache = new ImageCache(imageDir);
  const clipboard = createClipboardStages({ errorLine, mediaDir });
  await clipboard.recoverClipboardStages().catch((e) =>
    log(`[proxy] clipboard recovery failed: ${errorLine(e)}`)
  );

  const mirror = createProxyMirror({
    statePath,
    eventsPath,
    log,
    retireClipboardStages: clipboard.retireClipboardStages,
  });
  const mediaCache = new RemoteMediaCache(
    remoteMediaDir,
    target.fileUrl,
    auth,
    mirror.scheduleStateRewrite,
    log,
    opts.mediaFetchTimeoutMs ?? MEDIA_FETCH_TIMEOUT_MS,
  );
  mirror.setMediaCache(mediaCache);

  let closed = false;
  let upstreamWs: WebSocket | null = null;
  let upstreamConnected = false;
  let retryDelay = RETRY_BASE_MS;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let sweepTimer: ReturnType<typeof setInterval> | null = null;

  let nextUpstreamId = 0;
  const pending = new Map<number, PendingUpstream>();
  const clients = new Set<LocalClient>();
  const connectedWaiters = new Set<(ok: boolean) => void>();

  const resolveConnected = (ok: boolean) => {
    for (const fn of [...connectedWaiters]) {
      connectedWaiters.delete(fn);
      fn(ok);
    }
  };

  const broadcastToClients = (frame: Json) => {
    let line: string | null = null;
    for (const client of clients) {
      if (client.subscribingCount > 0) {
        if (client.subscribeBuffer.length >= MAX_SUBSCRIBE_BUFFER) {
          client.subscribeBuffer.shift();
        }
        client.subscribeBuffer.push(frame);
        continue;
      }
      if (!matchesPushFilter(client.filter, frame)) continue;
      line ??= JSON.stringify(frame);
      client.sendLine(line);
    }
  };

  const failPendingUpstream = (error: string) => {
    for (const [id, item] of pending) {
      pending.delete(id);
      if (!item.client.closed) {
        item.client.sendLine(
          JSON.stringify(enrichWireError({
            id: item.localId,
            ok: false,
            error,
          })),
        );
      }
    }
  };

  const sendUpstream = (
    client: LocalClient,
    localId: unknown,
    cmd: string,
    payload: Json,
  ): void => {
    const ws = upstreamWs;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      if (cmd === "sync") reconnectNow();
      client.sendLine(
        JSON.stringify(enrichWireError({
          id: localId,
          ok: false,
          error: "遠端 daemon 尚未連線",
        })),
      );
      return;
    }
    if (pending.size >= MAX_PENDING_UPSTREAM) {
      client.sendLine(
        JSON.stringify(enrichWireError({
          id: localId,
          ok: false,
          error: "遠端佇列已滿，請稍後再試",
        })),
      );
      return;
    }
    const upstreamId = ++nextUpstreamId;
    pending.set(upstreamId, { client, localId, cmd });
    try {
      ws.send(JSON.stringify({ ...payload, id: upstreamId }));
    } catch {
      pending.delete(upstreamId);
      client.sendLine(
        JSON.stringify(enrichWireError({
          id: localId,
          ok: false,
          error: "遠端 daemon 連線中斷",
        })),
      );
    }
  };

  /** Internal helper to send an upstream command and await its reply directly. */
  const sendUpstreamAndWait = (cmd: string, payload: Json): Promise<Json> => {
    return new Promise((resolve) => {
      const fakeClient: LocalClient = {
        conn: null as unknown as Deno.UnixConn,
        closed: false,
        filter: null,
        subscribingCount: 0,
        subscribeBuffer: [],
        sendLine(line: string) {
          try {
            const parsed = asObject(JSON.parse(line));
            if (parsed) {
              delete parsed.id;
              resolve(parsed);
              return;
            }
          } catch { /* fall through */ }
          resolve({ ok: false, error: "遠端回應格式錯誤" });
        },
        close() {},
      };
      sendUpstream(fakeClient, "internal", cmd, payload);
    });
  };

  const handleLocalCommand = createLocalCommandHandler({
    profile,
    mediaDir,
    target,
    auth,
    imageCache,
    clipboard,
    sessionState: mirror.sessionState,
    sendUpstream,
    sendUpstreamAndWait,
    log,
  });

  const handleReplyFrame = async (
    item: PendingUpstream,
    frame: Json,
  ): Promise<void> => {
    if (item.client.closed) return;
    if (frame.ok === true && "data" in frame) {
      const rewritten = await mirror.rewriteReplyData(item.cmd, frame.data);
      if (item.client.closed) return;
      if (
        rewritten === null &&
        (item.cmd === "preview" || item.cmd === "download")
      ) {
        item.client.sendLine(
          JSON.stringify(enrichWireError({
            id: item.localId,
            ok: false,
            error: "遠端媒體下載失敗",
          })),
        );
        return;
      }
      item.client.sendLine(JSON.stringify({
        ...frame,
        id: item.localId,
        data: rewritten,
      }));
    } else {
      item.client.sendLine(
        JSON.stringify(enrichWireError({
          ...frame,
          id: item.localId,
        })),
      );
    }
  };

  const scheduleReconnect = () => {
    if (closed || retryTimer !== null) return;
    const delay = retryDelay;
    retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!closed) void connectUpstream();
    }, delay);
  };

  /** A manual sync does not wait out the backoff. */
  const reconnectNow = () => {
    if (closed || retryTimer === null) return;
    clearTimeout(retryTimer);
    retryTimer = null;
    retryDelay = RETRY_BASE_MS;
    void connectUpstream();
  };

  const connectUpstream = async (resyncing = false): Promise<void> => {
    if (closed) return;
    let cookie: string | null = null;
    if (auth.hasKey) {
      try {
        cookie = await auth.cookieHeader();
      } catch (e) {
        log(`[proxy] sign-in failed: ${errorLine(e)}`);
        scheduleReconnect();
        return;
      }
      if (!cookie) {
        log("[proxy] remote sign-in refused (check ENIL_REMOTE_KEY)");
        scheduleReconnect();
        return;
      }
    }
    if (closed) return;

    const protocols = [STATE_DELTA_PROTOCOL];
    const resumeProto = mirror.eventsResumeProtocol();
    if (resumeProto) protocols.push(resumeProto);
    const headers: Record<string, string> = {};
    if (cookie) headers.cookie = cookie;

    let ws: WebSocket;
    try {
      ws = new WebSocket(target.wsUrl, { protocols, headers });
    } catch (e) {
      log(`[proxy] websocket connect error: ${errorLine(e)}`);
      scheduleReconnect();
      return;
    }
    upstreamWs = ws;
    const decodeState = makeStateDecoder();
    let gotFrame = false;
    let eventChain: Promise<void> = Promise.resolve();

    ws.onmessage = (ev) => {
      if (closed || upstreamWs !== ws || typeof ev.data !== "string") return;
      let parsed: Json | null = null;
      try {
        parsed = asObject(JSON.parse(ev.data));
      } catch {
        return;
      }
      if (!parsed) return;
      const decoded = decodeState(parsed);
      if (decoded.resync) {
        if (resyncing) {
          ws.close();
          return;
        }
        upstreamWs = null;
        upstreamConnected = false;
        failPendingUpstream("遠端狀態重新同步中");
        try {
          ws.close();
        } catch { /* ignore */ }
        void connectUpstream(true);
        return;
      }
      if (!decoded.frame) return;
      const frame = decoded.frame;
      if (!gotFrame && frame.web !== "version") {
        gotFrame = true;
        upstreamConnected = true;
        retryDelay = RETRY_BASE_MS;
        resolveConnected(true);
      }
      if (frame.web === "version") return;
      // State frames update account session immediately so in-flight uploads
      // observe an account switch before forwarding sendFile.
      if (frame.web === "state") {
        const stateObj = asObject(frame.state);
        if (stateObj) mirror.applyStateFrame(stateObj);
        return;
      }
      // Live chat patches do not await media I/O: broadcast immediately.
      if (frame.chat) {
        const out = mirror.applyChatPatchFrame(frame);
        if (out) broadcastToClients(out);
        return;
      }
      // Command replies run independently so a slow preview/download fetch
      // never stalls unrelated commands (sync, send, markRead, etc.).
      if (typeof frame.id === "number" && pending.has(frame.id)) {
        const item = pending.get(frame.id)!;
        pending.delete(frame.id);
        void handleReplyFrame(item, frame).catch((e) => {
          if (!closed) log(`[proxy] reply handling error: ${errorLine(e)}`);
        });
        return;
      }
      if (frame.web === "events" || frame.event) {
        eventChain = eventChain
          .then(() => mirror.applyOrderedStreamFrame(frame, broadcastToClients))
          .catch((e) => {
            if (!closed) log(`[proxy] event handling error: ${errorLine(e)}`);
          });
      }
    };

    ws.onerror = () => {
      // onclose handles teardown & retry.
    };

    ws.onclose = () => {
      if (upstreamWs !== ws) return;
      upstreamWs = null;
      upstreamConnected = false;
      failPendingUpstream("遠端 daemon 連線中斷");
      if (!gotFrame && auth.hasKey) auth.invalidate();
      if (!closed) scheduleReconnect();
    };
  };

  // Write initial connecting state before opening the socket so QML does not
  // mistake startup for a logged-out state.
  await writeJsonAtomic(statePath, {
    version: 1,
    updatedAt: Date.now(),
    login: { status: "starting", attempt: "resume" },
    chats: [],
  });

  await Deno.remove(sockPath).catch(() => {});
  const listener = Deno.listen({ transport: "unix", path: sockPath });
  const encoder = new TextEncoder();

  const serveLocalClient = async (conn: Deno.UnixConn): Promise<void> => {
    let writeChain: Promise<void> = Promise.resolve();
    const client: LocalClient = {
      conn,
      closed: false,
      filter: null,
      subscribingCount: 0,
      subscribeBuffer: [],
      sendLine(line: string) {
        if (this.closed) return;
        const bytes = encoder.encode(line + "\n");
        writeChain = writeChain.then(async () => {
          if (this.closed) return;
          let off = 0;
          while (off < bytes.length) {
            off += await conn.write(bytes.subarray(off));
          }
        }).catch(() => {
          this.close();
        });
      },
      close() {
        if (this.closed) return;
        this.closed = true;
        this.subscribeBuffer.length = 0;
        clients.delete(this);
        try {
          conn.close();
        } catch { /* already closed */ }
      },
    };
    clients.add(client);
    try {
      const lines = conn.readable
        .pipeThrough(new TextDecoderStream())
        .pipeThrough(new TextLineStream());
      for await (const line of lines) {
        if (closed || client.closed) break;
        if (!line.trim()) continue;
        if (line.length > MAX_LINE_BYTES) {
          client.close();
          break;
        }
        let req: Json | null = null;
        try {
          req = asObject(JSON.parse(line));
        } catch {
          continue;
        }
        if (!req) continue;
        void handleLocalCommand(client, req).catch((e) => {
          log(`[proxy] command failed: ${errorLine(e)}`);
        });
      }
    } catch {
      // client disconnected
    } finally {
      client.close();
    }
  };

  const acceptLoop = (async () => {
    while (!closed) {
      try {
        for await (const conn of listener) {
          if (closed) {
            try {
              conn.close();
            } catch { /* ignore */ }
            break;
          }
          void serveLocalClient(conn);
        }
        return;
      } catch (e) {
        if (closed) return;
        log(`[proxy] accept failed: ${errorLine(e)}`);
        await new Promise((r) => setTimeout(r, 1_000));
      }
    }
  })();

  void mediaCache.sweep().catch(() => {});
  const sweepMs = opts.sweepIntervalMs ?? SWEEP_INTERVAL_MS;
  if (sweepMs > 0) {
    sweepTimer = setInterval(() => {
      void mediaCache.sweep().catch(() => {});
    }, sweepMs);
  }

  log(`enil-proxy: ${statePath} + ${sockPath} -> ${target.wsUrl}`);
  void connectUpstream();

  const close = async () => {
    if (closed) return;
    closed = true;
    resolveConnected(false);
    mediaCache.close();
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (sweepTimer !== null) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
    failPendingUpstream("proxy stopped");
    const ws = upstreamWs;
    upstreamWs = null;
    if (ws && ws.readyState < WebSocket.CLOSING) {
      try {
        ws.close(1000, "proxy stopped");
      } catch { /* ignore */ }
    }
    for (const client of [...clients]) client.close();
    try {
      listener.close();
    } catch { /* already closed */ }
    await acceptLoop.catch(() => {});
    await mirror.close();
    await Deno.remove(sockPath).catch(() => {});
  };

  const waitConnected = (timeoutMs = 5_000): Promise<boolean> => {
    if (upstreamConnected) return Promise.resolve(true);
    if (closed) return Promise.resolve(false);
    return new Promise((resolve) => {
      const done = (ok: boolean) => {
        clearTimeout(timer);
        resolve(ok);
      };
      const timer = setTimeout(() => {
        connectedWaiters.delete(done);
        resolve(false);
      }, timeoutMs);
      connectedWaiters.add(done);
    });
  };

  return { close, waitConnected };
}

/** Run the remote thin proxy until SIGINT/SIGTERM (used by daemon.ts & CLI). */
export async function runRemoteProxy(opts: RemoteProxyOptions): Promise<void> {
  const handle = await startRemoteProxy(opts);
  await new Promise<void>((resolve) => {
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      Deno.removeSignalListener("SIGINT", stop);
      Deno.removeSignalListener("SIGTERM", stop);
      void handle.close().finally(resolve);
    };
    Deno.addSignalListener("SIGINT", stop);
    Deno.addSignalListener("SIGTERM", stop);
  });
}

if (import.meta.main) {
  const remoteUrl = Deno.env.get("ENIL_REMOTE_URL")?.trim() ?? "";
  if (!remoteUrl) {
    console.error("enil-proxy: set ENIL_REMOTE_URL=http://<host>:3440");
    Deno.exit(2);
  }
  const home = Deno.env.get("HOME") ?? "";
  const baseStateDir = `${
    Deno.env.get("XDG_STATE_HOME") || `${home}/.local/state`
  }/enil`;
  const profile = parseProfileName(Deno.env.get("ENIL_PROFILE"));
  const stateDir = profileStateDir(baseStateDir, profile);
  await runRemoteProxy({
    remoteUrl,
    remoteKey: Deno.env.get("ENIL_REMOTE_KEY")?.trim() ?? "",
    profile,
    stateDir,
  });
}
