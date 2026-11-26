/**
 * The type-only contract between the daemon's command bus and the Web
 * adapter.
 *
 * This file deliberately has no imports.  The Web server can run against a
 * stub or a Unix socket without importing daemon modules, while the daemon
 * socket implementation can satisfy the in-process bus without depending on
 * Web adapter implementation.
 */

/** Where a Web page's event cursor stands. */
export type EventsCursor = "tail" | {
  boot: string;
  seq: number;
  streamId?: string;
};

/** The in-process bus exposed by the daemon to the embedded Web adapter. */
export interface LocalBridgeBus {
  dispatch(
    req: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>>;
  subscribe(send: (line: string) => void): () => void;
  eventsFrame(cursor: EventsCursor | null): string | null;
  streamId?(): string;
  onConnect?(): () => void;
}
