/**
 * The per-request ceiling: what it bounds (time to the response headers), what
 * it must never bound (a body that streams for hours), and that a timeout is
 * reported as the kind of failure the rest of the daemon acts on.
 *
 * The real `enil:loginerror` block is loaded underneath rather than a copy of
 * its regex, because "the abort reason classifies as network" is the whole
 * contract between this block and the reconnect/retry paths.
 *
 * globalThis.fetch is stubbed, or a loopback server answers: this suite must
 * never touch the outside network.
 *
 *   deno test -A fetchguard_test.ts
 */
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  createGuardedFetch,
  headerTimeoutMs as rawHeaderTimeoutMs,
} from "./modules/config.ts";
import { classifyLoginError } from "./modules/text.ts";

function loadModule(timeoutMs = 30) {
  const requestTimeoutMs = timeoutMs;
  const uploadTimeoutMs = timeoutMs * 100;
  return Promise.resolve({
    REQUEST_TIMEOUT_MS: requestTimeoutMs,
    UPLOAD_TIMEOUT_MS: uploadTimeoutMs,
    guardedFetch: createGuardedFetch(requestTimeoutMs, uploadTimeoutMs),
    headerTimeoutMs: (req: Request) =>
      rawHeaderTimeoutMs(req, requestTimeoutMs, uploadTimeoutMs),
    classifyLoginError,
  });
}

/** Restores the real fetch even when the assertion in between throws. */
async function withFetch(
  stub: typeof globalThis.fetch,
  body: () => Promise<void>,
): Promise<void> {
  const real = globalThis.fetch;
  globalThis.fetch = stub;
  try {
    await body();
  } finally {
    globalThis.fetch = real;
  }
}

Deno.test("a request that never answers fails as a network error", async () => {
  const m = await loadModule();
  await withFetch(
    // A hung request as Deno reports one: nothing ever comes back, and the
    // rejection is the abort reason itself.
    (input) =>
      new Promise<Response>((_resolve, reject) => {
        const s = (input as Request).signal;
        s.addEventListener("abort", () => reject(s.reason));
      }),
    async () => {
      const e = await assertRejects(() =>
        m.guardedFetch("https://gw.line.naver.jp/enc")
      );
      // Deno rejects with the abort reason itself, which is why the reason is
      // an Error and not a string: the panel's advice hangs off this.
      assertEquals(
        m.classifyLoginError(e),
        "network",
        `classified as ${m.classifyLoginError(e)}`,
      );
    },
  );
});

Deno.test("headers arriving in time leave the body streaming past the timeout", async () => {
  const m = await loadModule(20);
  let push!: (chunk: Uint8Array) => void;
  let done!: () => void;
  await withFetch(
    (input) => {
      // A real Deno response body errors when the request's signal aborts, so
      // the stub must too -- otherwise a guard that forgot to clear its timer
      // would still pass this test.
      const s = (input as Request).signal;
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          push = (chunk) => c.enqueue(chunk);
          done = () => c.close();
          s.addEventListener("abort", () => c.error(s.reason));
        },
      });
      return Promise.resolve(new Response(stream));
    },
    async () => {
      const res = await m.guardedFetch("https://gw.line.naver.jp/enc");
      // The push stream holds its body open for hours; cutting it at the
      // header ceiling would kill the very link this guard exists to protect.
      await new Promise((r) => setTimeout(r, 80));
      push(new Uint8Array([1, 2, 3]));
      done();
      const bytes = new Uint8Array(await res.arrayBuffer());
      assertEquals(bytes.length, 3, "body was cut by the header timeout");
    },
  );
});

Deno.test("the caller's own abort still propagates", async () => {
  const m = await loadModule(10_000);
  const caller = new AbortController();
  await withFetch(
    (input) =>
      new Promise<Response>((_resolve, reject) => {
        const s = (input as Request).signal;
        s.addEventListener("abort", () => reject(s.reason));
      }),
    async () => {
      const p = m.guardedFetch("https://gw.line.naver.jp/enc", {
        signal: caller.signal,
      });
      caller.abort(new Error("listen() stopped"));
      const e = await assertRejects(() => p) as Error;
      assertEquals(e.message, "listen() stopped");
    },
  );
});

Deno.test("only the media host gets the upload ceiling", async () => {
  const m = await loadModule();
  assertEquals(
    m.headerTimeoutMs(
      new Request("https://obs.line-apps.com/talk/m/upload.nhn"),
    ),
    m.UPLOAD_TIMEOUT_MS,
  );
  assertEquals(
    m.headerTimeoutMs(new Request("https://gw.line.naver.jp/enc")),
    m.REQUEST_TIMEOUT_MS,
  );
  assertEquals(
    m.headerTimeoutMs(new Request("https://legy-jp-long.line.naver.jp/S4")),
    m.REQUEST_TIMEOUT_MS,
  );
});

Deno.test("a login long poll is held for its x-lst, not the talk ceiling", async () => {
  const m = await loadModule(30_000);
  const poll = (lst: string) =>
    new Request("https://legy.line-apps.com/acct/lp/lgn/sq/v1", {
      headers: { "x-lst": lst },
    });
  // LINE asked for 150s holds in 2026-10; a 30s ceiling ended the QR login
  // after two polls, before the phone could scan.
  const held = m.headerTimeoutMs(poll("150000"));
  assert(held > 150_000 + 5_000, `ceiling ${held}ms cuts the poll first`);
  // A hold shorter than the talk ceiling never lowers it.
  assertEquals(m.headerTimeoutMs(poll("1000")), m.REQUEST_TIMEOUT_MS);
  // Garbage in the header falls back to the talk ceiling.
  assertEquals(m.headerTimeoutMs(poll("soon")), m.REQUEST_TIMEOUT_MS);
  assertEquals(m.headerTimeoutMs(poll("-5")), m.REQUEST_TIMEOUT_MS);
});

Deno.test("a long poll answering after the talk ceiling still resolves", async () => {
  const m = await loadModule(20);
  await withFetch(
    (input) =>
      new Promise<Response>((resolve, reject) => {
        const s = (input as Request).signal;
        s.addEventListener("abort", () => reject(s.reason));
        // The phone scans after the 20ms talk ceiling but inside the hold.
        setTimeout(() => resolve(new Response("ok")), 80);
      }),
    async () => {
      const res = await m.guardedFetch(
        "https://legy.line-apps.com/acct/lp/lgn/sq/v1",
        { headers: { "x-lst": "200" } },
      );
      assertEquals(await res.text(), "ok");
    },
  );
});

Deno.test("the timer is cleared on resolve and on reject", async () => {
  const m = await loadModule(10_000);
  // A 10s timer still pending when the test ends is exactly what deno test's
  // timer sanitizer fails on, so reaching the end of this test is the
  // assertion. Both exits are taken.
  await withFetch(
    () => Promise.resolve(new Response("ok")),
    async () => {
      const res = await m.guardedFetch("https://gw.line.naver.jp/enc");
      await res.text();
    },
  );
  await withFetch(
    () => Promise.reject(new TypeError("fetch failed")),
    async () => {
      const e = await assertRejects(() =>
        m.guardedFetch("https://gw.line.naver.jp/enc")
      );
      assert(m.classifyLoginError(e) === "network");
    },
  );
});

async function withBlackhole(
  body: (net: {
    guardedFetch: typeof fetch;
    url: string;
    connections: () => number;
    requests: () => number;
    blackhole: () => void;
    clients: Deno.HttpClient[];
  }) => Promise<void>,
  requestTimeoutMs = 10_000,
): Promise<void> {
  let requests = 0;
  const origin = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (req) => {
      requests++;
      const path = new URL(req.url).pathname;
      if (path === "/hang") {
        await new Promise((r) =>
          req.signal.addEventListener("abort", r, { once: true })
        );
      }
      if (path === "/redirect") {
        await new Promise((r) => setTimeout(r, 300));
        return new Response(null, { status: 302, headers: { location: "/" } });
      }
      if (path === "/stream") {
        const chunks = ["a", "b", "c", "d"];
        return new Response(
          new ReadableStream<Uint8Array>({
            async pull(c) {
              await new Promise((r) => setTimeout(r, 100));
              const chunk = chunks.shift();
              if (chunk) c.enqueue(new TextEncoder().encode(chunk));
              else c.close();
            },
          }),
        );
      }
      return new Response("ok");
    },
  );
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const sockets: Deno.Conn[] = [];
  const pumps: Promise<void>[] = [];
  const dead = new Set<number>();
  let connections = 0;
  const pump = async (from: Deno.Conn, to: Deno.Conn, id: number) => {
    const buf = new Uint8Array(65_536);
    try {
      for (;;) {
        const n = await from.read(buf);
        if (n === null) break;
        if (dead.has(id)) continue;
        for (let sent = 0; sent < n;) {
          sent += await to.write(buf.subarray(sent, n));
        }
      }
    } catch (e) {
      if (
        !(e instanceof Deno.errors.BadResource ||
          e instanceof Deno.errors.Interrupted ||
          e instanceof Deno.errors.BrokenPipe ||
          e instanceof Deno.errors.ConnectionReset)
      ) throw e;
    }
  };
  const accepting = (async () => {
    for await (const near of listener) {
      const id = ++connections;
      const far = await Deno.connect({
        hostname: "127.0.0.1",
        port: origin.addr.port,
      });
      sockets.push(near, far);
      pumps.push(pump(near, far, id), pump(far, near, id));
    }
  })();
  const clients: Deno.HttpClient[] = [];
  try {
    await body({
      guardedFetch: createGuardedFetch(
        requestTimeoutMs,
        requestTimeoutMs,
        undefined,
        () => {
          const client = Deno.createHttpClient({ http1: false });
          clients.push(client);
          return client;
        },
      ),
      url: `http://127.0.0.1:${listener.addr.port}`,
      connections: () => connections,
      requests: () => requests,
      blackhole: () => dead.add(connections),
      clients,
    });
  } finally {
    clients.at(-1)?.close();
    listener.close();
    await accepting;
    for (const socket of sockets) socket.close();
    await Promise.all(pumps);
    await origin.shutdown();
  }
}

Deno.test("a caller timeout on a dead connection moves the next request to a new one", async () => {
  await withBlackhole(async (net) => {
    assertEquals(await (await net.guardedFetch(net.url)).text(), "ok");
    net.blackhole();
    const seen = net.requests();
    const results = await Promise.allSettled(
      [1, 2, 3].map(() =>
        net.guardedFetch(net.url, {
          method: "POST",
          body: "send",
          signal: AbortSignal.timeout(200),
        })
      ),
    );
    assertEquals(
      results.map((r) => r.status === "rejected" && r.reason.name),
      Array(3).fill("TimeoutError"),
    );
    assertEquals(net.requests(), seen, "a timed out request was sent again");
    assertEquals(net.connections(), 1);
    const next = await Promise.all([
      net.guardedFetch(net.url, { signal: AbortSignal.timeout(2_000) }),
      net.guardedFetch(net.url, { signal: AbortSignal.timeout(2_000) }),
    ]);
    assertEquals(await Promise.all(next.map((r) => r.text())), ["ok", "ok"]);
    assertEquals(net.requests(), seen + 2);
  });
});

Deno.test("the guard's own header timeout also replaces the dead connection", async () => {
  await withBlackhole(async (net) => {
    assertEquals(await (await net.guardedFetch(net.url)).text(), "ok");
    net.blackhole();
    await assertRejects(
      () => net.guardedFetch(net.url),
      Error,
      "timed out waiting for response headers",
    );
    assertEquals(await (await net.guardedFetch(net.url)).text(), "ok");
    assertEquals(net.connections(), 2);
  }, 300);
});

Deno.test("a deliberate abort keeps the connection", async () => {
  await withBlackhole(async (net) => {
    assertEquals(await (await net.guardedFetch(net.url)).text(), "ok");
    const caller = new AbortController();
    const hung = net.guardedFetch(`${net.url}/hang`, {
      signal: caller.signal,
    });
    setTimeout(() => caller.abort(new Error("listen() stopped")), 50);
    await assertRejects(() => hung, Error, "listen() stopped");
    assertEquals(await (await net.guardedFetch(net.url)).text(), "ok");
    assertEquals(net.connections(), 1);
  });
});

Deno.test("replacing the connection leaves an open stream running", async () => {
  await withBlackhole(async (net) => {
    const stream = await net.guardedFetch(`${net.url}/stream`);
    await assertRejects(() =>
      net.guardedFetch(`${net.url}/hang`, { signal: AbortSignal.timeout(100) })
    );
    assertEquals(await (await net.guardedFetch(net.url)).text(), "ok");
    assertEquals(net.connections(), 2);
    assertEquals(await stream.text(), "abcd");
  });
});

Deno.test("a late timeout on the old connection leaves its replacement alone", async () => {
  await withBlackhole(async (net) => {
    const hang = (ms: number) =>
      assertRejects(() =>
        net.guardedFetch(`${net.url}/hang`, { signal: AbortSignal.timeout(ms) })
      );
    const late = hang(400);
    await hang(100);
    assertEquals(await (await net.guardedFetch(net.url)).text(), "ok");
    await late;
    assertEquals(await (await net.guardedFetch(net.url)).text(), "ok");
    assertEquals(net.connections(), 2);
  });
});

Deno.test("another request's timeout does not break a redirect in progress", async () => {
  await withBlackhole(async (net) => {
    const redirected = net.guardedFetch(`${net.url}/redirect`);
    await assertRejects(() =>
      net.guardedFetch(`${net.url}/hang`, { signal: AbortSignal.timeout(100) })
    );
    assertEquals(await (await net.guardedFetch(net.url)).text(), "ok");
    assertEquals(await (await redirected).text(), "ok");
    assertThrows(() => net.clients[0].close(), Deno.errors.BadResource);
  });
});
