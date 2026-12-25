/**
 * Companion Tailscale HTTPS listener & certificate renewal loop for `web/server.ts`.
 *
 * Dependency direction: imports ./http.ts and ./tls.ts.
 */
import { status } from "./http.ts";
import {
  CERT_RENEW_INTERVAL_MS,
  discoverTailscaleCertDomain,
  ensureTailscaleCert,
  type TailscaleRunner,
} from "./tls.ts";

export const BIND_RETRY_MS = 10_000;

export interface HttpsWebHandler {
  handle(
    req: Request,
    remoteAddress?: string,
    expectedHost?: string,
  ): Promise<Response>;
  key: string;
  setPushSubject?(subjectOrDomain: string): void;
  closeHttpsConnections?(): void;
}

export interface HttpsWebOptions {
  addr?: string;
  key?: string;
  stateDir: string;
  httpsPort?: number;
  tlsRunner?: TailscaleRunner;
}

export function startTailscaleHttps(
  where: { hostname: string; port: number },
  web: HttpsWebHandler,
  opts: HttpsWebOptions,
  minted: boolean,
  log: (line: string) => void,
  timing?: {
    initDelayMs?: number;
    renewIntervalMs?: number;
    rotateGraceMs?: number;
    rotateDrainMs?: number;
    bindRetryMs?: number;
  },
): () => void {
  const httpsPort = opts.httpsPort ??
    (where.port < 65535 ? where.port + 1 : 3441);
  const renewIntervalMs = timing?.renewIntervalMs ?? CERT_RENEW_INTERVAL_MS;
  const bindRetryMs = timing?.bindRetryMs ?? BIND_RETRY_MS;
  let stopped = false;
  let activeServer: Deno.HttpServer<Deno.NetAddr> | null = null;
  const drainingServers = new Set<Deno.HttpServer<Deno.NetAddr>>();
  let wakeServer: {
    server: Deno.HttpServer<Deno.NetAddr>;
    wake: () => void;
  } | null = null;
  let renewTimer: ReturnType<typeof setInterval> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let wakeRetry: (() => void) | null = null;
  let clearRotationTimers: (() => void) | null = null;
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      wakeRetry = resolve;
      retryTimer = setTimeout(() => {
        wakeRetry = null;
        resolve();
      }, ms);
    });

  void (async () => {
    const tlsDir = `${opts.stateDir}/tls`;
    let domain: string | null = null;
    let tls: { domain: string; cert: string; key: string } | null = null;
    let initDelayMs = timing?.initDelayMs ?? 15_000;
    let lastWaitReason = "";
    while (!stopped && !tls) {
      let reason = "";
      const found = await discoverTailscaleCertDomain(opts.tlsRunner);
      if (stopped) return;
      if (found.ok) {
        domain = found.value;
        const issued = await ensureTailscaleCert(
          domain,
          tlsDir,
          opts.tlsRunner,
        );
        if (stopped) return;
        if (issued.ok) tls = issued.value;
        else reason = issued.reason;
      } else {
        reason = found.reason;
      }
      if (!tls) {
        if (reason !== lastWaitReason) {
          lastWaitReason = reason;
          log(`[web] https waiting: ${reason} (will retry)`);
        }
        await sleep(initDelayMs);
        initDelayMs = Math.min(initDelayMs * 2, 60 * 60 * 1000);
      }
    }
    if (stopped || !domain || !tls) return;
    web.setPushSubject?.(domain);
    let boundPort = httpsPort;
    let pendingTls: typeof tls | null = null;
    let lastRenewReason = "";
    let rotating = false;
    let activeGraceTimer: ReturnType<typeof setTimeout> | undefined;
    let activeDrainTimer: ReturnType<typeof setTimeout> | undefined;
    let wakeDrain: (() => void) | null = null;
    renewTimer = setInterval(async () => {
      if (stopped || !domain || rotating || pendingTls) return;
      rotating = true;
      try {
        const next = await ensureTailscaleCert(domain, tlsDir, opts.tlsRunner);
        if (stopped) return;
        if (!next.ok) {
          if (next.reason !== lastRenewReason) {
            lastRenewReason = next.reason;
            log(`[web] https renewal failed: ${next.reason}`);
          }
          return;
        }
        lastRenewReason = "";
        if (
          tls && (next.value.cert !== tls.cert || next.value.key !== tls.key)
        ) {
          pendingTls = next.value;
          log(`[web] https certificate rotated for ${next.value.domain}`);
          const server = activeServer;
          if (server) {
            const graceMs = timing?.rotateGraceMs ?? 2_000;
            const drainMs = timing?.rotateDrainMs ?? 1_000;
            let settled = false;
            try {
              drainingServers.add(server);
              const shutting = server.shutdown()
                .catch(() => {})
                .finally(() => {
                  drainingServers.delete(server);
                });
              if (graceMs > 0) {
                activeGraceTimer = setTimeout(() => {
                  if (!settled && !stopped) web.closeHttpsConnections?.();
                }, graceMs);
              } else if (!stopped) {
                web.closeHttpsConnections?.();
              }
              const drained = new Promise<void>((resolve) => {
                wakeDrain = resolve;
                activeDrainTimer = setTimeout(
                  resolve,
                  Math.max(graceMs, 0) + drainMs,
                );
              });
              clearRotationTimers = () => {
                clearTimeout(activeGraceTimer);
                clearTimeout(activeDrainTimer);
                activeGraceTimer = undefined;
                activeDrainTimer = undefined;
                wakeDrain?.();
                wakeDrain = null;
              };
              await Promise.race([shutting, drained]);
            } finally {
              settled = true;
              clearTimeout(activeGraceTimer);
              clearTimeout(activeDrainTimer);
              activeGraceTimer = undefined;
              activeDrainTimer = undefined;
              wakeDrain = null;
              clearRotationTimers = null;
            }
            if (!stopped && wakeServer?.server === server) wakeServer.wake();
          }
        }
      } finally {
        rotating = false;
      }
    }, renewIntervalMs);

    while (!stopped) {
      if (pendingTls) {
        tls = pendingTls;
        pendingTls = null;
      }
      try {
        let httpsHost = boundPort === 443
          ? tls.domain
          : `${tls.domain}:${boundPort}`;
        let rotated = false;
        let wake = () => {};
        const rotatePromise = new Promise<void>((resolve) => {
          wake = () => {
            rotated = true;
            resolve();
          };
        });
        const server = Deno.serve({
          hostname: where.hostname,
          port: boundPort,
          cert: tls.cert,
          key: tls.key,
          onListen: ({ port }) => {
            boundPort = port;
            httpsHost = port === 443 ? tls!.domain : `${tls!.domain}:${port}`;
            const httpsUrl = `https://${httpsHost}/` +
              (minted ? `?key=${web.key}` : "");
            log(`[web] https: ${httpsUrl}`);
          },
          onError: (e) => {
            console.error(
              `[web] https: ${e instanceof Error ? e.message : String(e)}`,
            );
            return status(500);
          },
        }, (req, info) => web.handle(req, info.remoteAddr.hostname, httpsHost));
        activeServer = server;
        wakeServer = { server, wake };
        // A failed accept, such as one out of descriptors, ends the listener.
        const failure = await Promise.race([
          server.finished.then(() => null, (error: unknown) => ({ error })),
          rotatePromise.then(() => null),
        ]);
        if (wakeServer?.server === server) wakeServer = null;
        if (activeServer === server) activeServer = null;
        if (failure && !stopped && !pendingTls && !rotated) throw failure.error;
        if (stopped || (!pendingTls && !rotated)) return;
      } catch (e) {
        wakeServer = null;
        activeServer = null;
        if (stopped) return;
        console.error(
          `[web] cannot serve https ${where.hostname}:${boundPort} (${
            e instanceof Error ? e.message : String(e)
          }); retrying in ${bindRetryMs / 1000}s`,
        );
        await sleep(bindRetryMs);
      }
    }
  })().catch((e) => {
    console.error(
      `[web] https failed: ${e instanceof Error ? e.message : String(e)}`,
    );
  });

  return () => {
    stopped = true;
    clearInterval(renewTimer);
    clearTimeout(retryTimer);
    wakeRetry?.();
    wakeRetry = null;
    clearRotationTimers?.();
    clearRotationTimers = null;
    wakeServer?.wake();
    wakeServer = null;
    web.closeHttpsConnections?.();
    void activeServer?.shutdown().catch(() => {});
    for (const s of [...drainingServers]) {
      void s.shutdown().catch(() => {});
    }
  };
}
