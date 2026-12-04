/**
 * GET /api/notices: the phone app's notification stream, as server-sent
 * events. The page reads its clears too, to close the Web Push
 * notifications of chats read elsewhere (public/js/notifications.js). The
 * daemon hands its ring in through WebOptions.notices (modules/notices.ts);
 * a server running alone has none and answers 404.
 *
 * Frames:
 *   id: <bootId>.<seq>
 *   event: notice | clear
 *   data: {"chat",...}          one JSON line, the ring entry minus id
 *   event: reset                the client is further behind than the ring;
 *   data: {}                    no id, so its Last-Event-ID stays put
 *   :hb                         every `hb` seconds, so a dead link shows
 * A reconnect sends Last-Event-ID and gets what it missed; one from an
 * earlier boot gets the whole ring, deduped by the client on message id.
 *
 * `?kind=notice|clear` sends only that kind, live and backlog; the page
 * takes clears only, so a cold open does not fetch the ring's message text.
 *
 * `?hb=` picks the heartbeat (15-600 s) so the interval can be measured on a
 * phone without a redeploy; the default is a placeholder until it is
 * (frankekn/omarchy-line-android, docs/plan.zh-TW.md §2, item 4).
 *
 * Dependency direction: imports ./http.ts; nothing from the daemon.
 */
import { securityHeaders, status } from "./http.ts";

/** A ring entry; everything but the id and kind goes out as its data. */
export interface NoticeEntry {
  id: string;
  kind: string;
  [field: string]: unknown;
}

export interface NoticeFeed {
  since(lastId: string | null): { entries: NoticeEntry[]; gap: boolean };
  subscribe(listener: (entry: NoticeEntry) => void): () => void;
}

export const HEARTBEAT_DEFAULT_S = 120;
const HEARTBEAT_MIN_S = 15;
const HEARTBEAT_MAX_S = 600;
/** A phone this far behind is dropped; it reconnects with Last-Event-ID. */
const MAX_QUEUED = 400;

export function heartbeatSeconds(value: string | null): number | null {
  if (value === null) return HEARTBEAT_DEFAULT_S;
  if (!/^\d{1,4}$/.test(value)) return null;
  const s = Number(value);
  return s >= HEARTBEAT_MIN_S && s <= HEARTBEAT_MAX_S ? s : null;
}

export function noticeFrame(entry: NoticeEntry): string {
  const { id, kind, ...data } = entry;
  return `id: ${id}\nevent: ${kind}\ndata: ${JSON.stringify(data)}\n\n`;
}

export function noticesResponse(
  req: Request,
  feed: NoticeFeed,
  connections: Set<() => void>,
  extraConnections?: Set<() => void>,
): Response {
  const params = new URL(req.url).searchParams;
  const hb = heartbeatSeconds(params.get("hb"));
  if (hb === null) return status(400);
  const kind = params.get("kind");
  if (kind !== null && kind !== "notice" && kind !== "clear") {
    return status(400);
  }
  const wanted = (entry: NoticeEntry) => kind === null || entry.kind === kind;
  const encoder = new TextEncoder();
  let stop = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let open = true;
      const send = (text: string) => {
        if (!open) return;
        if ((controller.desiredSize ?? 0) < -MAX_QUEUED) return stop();
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          stop();
        }
      };
      const timer = setInterval(() => send(":hb\n\n"), hb * 1000);
      // start() runs to the end before anything else can publish, so the
      // backlog and the live entries cannot overlap or leave a gap.
      const unsubscribe = feed.subscribe((entry) => {
        if (wanted(entry)) send(noticeFrame(entry));
      });
      stop = () => {
        if (!open) return;
        open = false;
        unsubscribe();
        clearInterval(timer);
        connections.delete(stop);
        extraConnections?.delete(stop);
        try {
          controller.close();
        } catch { /* already closed */ }
      };
      // A phone that drops off cancels the body; Deno.serve passes that on.
      connections.add(stop);
      extraConnections?.add(stop);
      // The retry hint keeps a browser's EventSource from hammering a
      // restarting daemon; the app has its own backoff.
      send("retry: 5000\n\n");
      const missed = feed.since(req.headers.get("last-event-id"));
      if (missed.gap) send("event: reset\ndata: {}\n\n");
      for (const entry of missed.entries) {
        if (wanted(entry)) send(noticeFrame(entry));
      }
    },
    cancel() {
      stop();
    },
  }, { highWaterMark: 1 });
  const headers = securityHeaders({
    "Content-Type": "text/event-stream; charset=utf-8",
  });
  return new Response(body, { headers });
}
