import { assert, assertEquals, assertMatch } from "@std/assert";
import {
  createDebugLogger,
  errorSummary,
  parseLogTtlMs,
  sanitizeLogData,
  sanitizeLogText,
  sanitizeScope,
} from "./modules/debuglog.ts";
import { handleLogCommand } from "./modules/logcommands.ts";

Deno.test("debuglog redacts mids, JSON secrets, QR URLs, paths, and enforces strict data allowlist", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-dbg-redact-" });
  const logger = createDebugLogger({ dir, baseLevel: "info" });
  try {
    assertEquals(sanitizeScope("u0123456789abcdef0123456789abcdef"), "mid");
    assertEquals(sanitizeScope("token=synthetic"), "token-redacted");
    assertEquals(sanitizeScope("foo_token=synthetic"), "foo_token-redacted");
    assertEquals(
      sanitizeScope('"/home/O\'Brien/My Folder/report.pdf"'),
      "path",
    );
    assertEquals(sanitizeScope("/home/O'Brien/My Folder/report.pdf"), "path");
    assertEquals(sanitizeScope("file:///home/alice/private.pdf"), "path");
    assertEquals(sanitizeScope("~/alice/secret"), "path");
    assertEquals(sanitizeScope("ws://example.test/private"), "url");
    assertEquals(sanitizeScope("a/b/secret.txt"), "a-path");
    assertEquals(sanitizeScope("media-send"), "media-send");

    const cleaned = sanitizeLogText(
      "chat u0123456789abcdef0123456789abcdef url=https://x.test/?key=secretKey&token=tok99&secret=sec1&sig=sig2 " +
        "line://au/q/otherQr qr=line://au/q/secretQr123 Authorization: Bearer abc.def.ghi enil_web=cookie123 enil_push=push456 " +
        '/home/test/private.pdf "/home/demo/My Folder/private.pdf" "C:\\Users\\Demo User\\private.pdf" /data/demo/private.pdf ' +
        '{"token":"syntheticA","access_token":"syntheticB"} token=syntheticC ' +
        'Error: {"text":"synthetic","pin":"123456"}',
    );
    const cleanedExtras = sanitizeLogText(
      "url=https://example.test/a?foo=one&bar=two url=http://[::1]:8080/a?foo=one&bar=two " +
        '"/home/O\'Brien/My Folder/report.pdf" \'/home/My "Doc"/secret.pdf\' ' +
        'failed /home/O\'Brien/raw.pdf Error: {"text":"synthetic","pin":"123456","status":200}',
    );
    assertEquals(cleaned.includes("u0123456789abcdef0123456789abcdef"), false);
    assertEquals(cleaned.includes("<mid>"), true);
    assertEquals(cleaned.includes("otherQr"), false);
    assertEquals(cleaned.includes("secretQr123"), false);
    assertEquals(cleaned.includes("<line-url>"), true);
    assertEquals(cleaned.includes("secretKey"), false);
    assertEquals(cleaned.includes("tok99"), false);
    assertEquals(cleaned.includes("sec1"), false);
    assertEquals(cleaned.includes("sig2"), false);
    assertEquals(cleaned.includes("abc.def.ghi"), false);
    assertEquals(cleaned.includes("cookie123"), false);
    assertEquals(cleaned.includes("push456"), false);
    assertEquals(cleaned.includes("private.pdf"), false);
    assertEquals(cleaned.includes("Folder"), false);
    assertEquals(cleaned.includes("Demo User"), false);
    assertEquals(cleaned.includes("/home/test"), false);
    assertEquals(cleaned.includes("/data/demo"), false);
    assertEquals(cleaned.includes("C:\\Users"), false);
    assertEquals(cleaned.includes("syntheticA"), false);
    assertEquals(cleaned.includes("syntheticB"), false);
    assertEquals(cleaned.includes("syntheticC"), false);
    assertEquals(cleaned.includes("synthetic"), false);
    assertEquals(cleaned.includes("123456"), false);

    assertEquals(cleanedExtras.includes("bar=two"), false);
    assertEquals(cleanedExtras.includes(":8080"), false);
    assertEquals(cleanedExtras.includes("report.pdf"), false);
    assertEquals(cleanedExtras.includes("secret.pdf"), false);
    assertEquals(cleanedExtras.includes("O'Brien"), false);
    assertEquals(cleanedExtras.includes("raw.pdf"), false);
    assertEquals(cleanedExtras.includes("synthetic"), false);
    assertEquals(cleanedExtras.includes("123456"), false);
    assertEquals(cleanedExtras.includes('"status":200'), true);

    for (
      const [msg, leaks] of [
        ["text=Meet me, bring the documents", ["Meet", "documents"]],
        ["text=meet at 12:30 tomorrow", ["12:30", "tomorrow"]],
        ["token=a,text=meet at 12:30 tomorrow", ["12:30", "tomorrow"]],
        ["token=a,Cookie: sid=private; other=two", ["private", "other=two"]],
        ['token=a,text="private text"', ["private"]],
        ['token=a,secret="top secret value"', ["top secret value"]],
        ['token=a;password="my pass"', ["my pass"]],
        ['token=a,enil_web="cookie val"', ["cookie val"]],
        ['token=a,text="b",secret="top secret"', ["top secret"]],
        ['Authorization: Bearer "synthetic"', ["synthetic"]],
        ["Authorization: Basic 'synthetic'", ["synthetic"]],
        ["ENIL_WEB_KEY=synthetic123456789", ["synthetic123456789"]],
        ["ENIL_REMOTE_KEY=syntheticRemoteKey", ["syntheticRemoteKey"]],
        ["https://user:pass@example.com/secret", ["user", "pass"]],
        ['open "/home/My \\"Doc\\"/private.pdf" next', ["Doc", "private.pdf"]],
        ['open "~/alice/My Folder/secret.pdf" next', [
          "alice",
          "Folder",
          "secret.pdf",
        ]],
        ["open '~/alice/secret.pdf' next", ["alice", "secret.pdf"]],
        ['open "file:///home/alice/My Folder/secret.pdf" next', [
          "alice",
          "Folder",
          "secret.pdf",
        ]],
        ["file:///home/alice/private.pdf", ["alice", "private.pdf"]],
        ["~/alice/secret", ["alice", "secret"]],
        ["Cookie: session=one; other=two", ["session", "other=two"]],
        ["Set-Cookie: sid=one; Path=/; HttpOnly", ["sid=one", "HttpOnly"]],
      ] as Array<[string, string[]]>
    ) {
      const out = sanitizeLogText(msg);
      for (const leak of leaks) {
        assertEquals(out.includes(leak), false, `leaked ${leak} in ${out}`);
      }
    }
    assertEquals(
      sanitizeLogText('open "/home/My \\"Doc\\"/private.pdf" next'),
      'open "<path>" next',
    );
    assertEquals(
      sanitizeLogText('open "file:///home/alice/My Folder/secret.pdf" next'),
      'open "<path>" next',
    );
    assertEquals(
      sanitizeLogText('open "C:\\\\Users\\\\alice\\\\" after status=200'),
      'open "<path>" after status=200',
    );
    assertEquals(
      sanitizeScope('"file:///home/alice/My Folder/secret.pdf"'),
      "path",
    );
    assertEquals(sanitizeLogText('GET "/api/logs"'), 'GET "/api/logs"');

    // Trailing backslash before truncation does not defeat quoted secret matching.
    const backslashTrunc = sanitizeLogText('prefix {"text":"abc\\');
    assertEquals(backslashTrunc.includes("abc"), false);
    assertEquals(backslashTrunc.includes("<redacted>"), true);

    // Exact rawKey allowlist lookup rejects whitespace-padded / normalized lookalikes.
    assertEquals(
      sanitizeLogData({
        "co de": "E_BAD",
        " profile": "work",
        profile: "ok",
      }),
      { profile: "ok" },
    );

    // Truncated unclosed JSON string secret is also redacted before length slicing.
    const truncated = sanitizeLogText(
      `prefix {"text":"${"s".repeat(380)}`,
      120,
    );
    assertEquals(truncated.includes("sssss"), false);
    assertEquals(truncated.includes("<redacted>"), true);

    const allowedAndDropped = sanitizeLogData({
      profile: "work",
      kind: "video",
      status: 200,
      sizeBytes: 4096,
      mime: "video/mp4",
      authorization: "opaque",
      privateKey: "example",
      pinCode: "123456",
      enil_web: "dummy",
      content: "synthetic",
      text: "private message",
      displayName: "Frank",
      fileName: "secret.mov",
      path: "/home/frank/secret.mov",
      chat: "c0123456789abcdef0123456789abcdef",
      from: "u0123456789abcdef0123456789abcdef",
      to: "r0123456789abcdef0123456789abcdef",
    });
    assertEquals(allowedAndDropped, {
      profile: "work",
      kind: "video",
      status: 200,
      sizeBytes: 4096,
      mime: "video/mp4",
    });

    assertEquals(
      errorSummary(
        Object.assign(new Error("leaked u0123456789abcdef0123456789abcdef"), {
          name: "RequestError",
          data: { code: "INTERNAL_ERROR" },
        }),
      ),
      { errorClass: "RequestError", code: "INTERNAL_ERROR" },
    );
    assertEquals(errorSummary("raw string with secret"), {
      errorClass: "Error",
    });

    logger.capture(
      "info",
      "u0123456789abcdef0123456789abcdef",
      "uploaded file",
      {
        profile: "default",
        kind: "image",
        chatMid: "c0123456789abcdef0123456789abcdef",
        privateKey: "topsecret",
      },
    );
    const res = await logger.query({ level: "info" });
    assertEquals(res.entries.length, 1);
    assertEquals(res.entries[0].scope, "mid");
    assertEquals(res.entries[0].data, {
      profile: "default",
      kind: "image",
    });
  } finally {
    await logger.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("debuglog filters levels, directs stdout/stderr, validates TTL, and auto-reverts", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-dbg-ttl-" });
  let now = 1_700_000_000_000;
  const out: string[] = [];
  const err: string[] = [];
  const logger = createDebugLogger({
    dir,
    baseLevel: "info",
    now: () => now,
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
  });
  try {
    logger.emit("debug", "refresh", "dropped debug");
    assertEquals(out.length, 0);
    assertEquals(logger.getConfig().headSeq, 0);

    logger.emit("info", "boot", "daemon ready", { profile: "default" });
    logger.emit("warn", "push", "reconnect delay", { attempt: 1 });
    assertEquals(out.length, 1);
    assertEquals(err.length, 1);

    const cfg = logger.setLevel("debug", 60_000);
    assertEquals(cfg.level, "debug");
    assertEquals(cfg.debugUntil, now + 60_000);

    logger.emit("debug", "media", "trace upload");
    assertEquals(out.length, 2);

    now += 60_001;
    assertEquals(logger.effectiveLevel(), "info");
    assertEquals(logger.getConfig().debugUntil, null);
    logger.emit("debug", "media", "dropped after expiry");
    assertEquals(out.length, 2);

    logger.setLevel("debug", 60_000);
    const reset = logger.resetLevel();
    assertEquals(reset.level, "info");
    assertEquals(reset.debugUntil, null);

    assertEquals(parseLogTtlMs(undefined), { ok: true });
    assertEquals(parseLogTtlMs(0).ok, false);
    assertEquals(parseLogTtlMs(-1).ok, false);
    assertEquals(parseLogTtlMs(1.5).ok, false);
    assertEquals(parseLogTtlMs(86_400_001).ok, false);
    assertEquals(parseLogTtlMs("10").ok, false);
  } finally {
    await logger.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("debuglog rotates JSONL files with 0700/0600 permissions and queries across rotation", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-dbg-rot-" });
  const logsDir = `${dir}/logs`;
  const logger = createDebugLogger({
    dir: logsDir,
    baseLevel: "debug",
    maxBytes: 1200,
    maxFiles: 3,
    ringSize: 10,
  });
  try {
    for (let i = 1; i <= 30; i++) {
      logger.capture("info", "rot", `entry-${i} ${"x".repeat(80)}`, {
        count: i,
      });
    }
    await logger.flush();

    const dirStat = await Deno.stat(logsDir);
    assertEquals((dirStat.mode ?? 0) & 0o777, 0o700);
    const activeStat = await Deno.stat(`${logsDir}/debug.jsonl`);
    assertEquals((activeStat.mode ?? 0) & 0o777, 0o600);

    const files = new Set<string>();
    for await (const item of Deno.readDir(logsDir)) files.add(item.name);
    assertEquals(files.has("debug.jsonl"), true);
    assertEquals(files.has("debug.1.jsonl"), true);
    assertEquals(files.has("debug.2.jsonl"), true);
    assertEquals(files.has("debug.3.jsonl"), false);

    const all = await logger.query({ level: "info", limit: 50 });
    assert(all.entries.length > 10, "reads rotated disk records beyond ring");
    assertEquals(all.entries[all.entries.length - 1].data?.count, 30);
  } finally {
    await logger.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("debuglog preserves sequence continuity across restarts, repairs torn tails, and exposes config after ready", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-dbg-seq-" });
  const first = createDebugLogger({ dir, baseLevel: "info" });
  try {
    first.capture("info", "boot", "first-1");
    first.capture("info", "boot", "first-2");
    first.capture("warn", "push", "first-3");
    await first.close();

    // Append an unterminated partial line simulating a mid-write crash (P2-3).
    await Deno.writeTextFile(
      `${dir}/debug.jsonl`,
      '{"seq":99,"ts":1,"level":"info","msg":"partial',
      { append: true },
    );

    const second = createDebugLogger({
      dir,
      baseLevel: "warn",
      flushIntervalMs: 60_000,
    });
    try {
      // First logsConfig awaits ready() and reports recovered headSeq = 3 (P2-2).
      const cfgReply = await handleLogCommand({ cmd: "logsConfig" }, second);
      assertEquals(
        (cfgReply?.data as { headSeq?: number; level?: string })?.headSeq,
        3,
      );
      assertEquals(
        (cfgReply?.data as { level?: string })?.level,
        "warn",
      );

      second.capture("warn", "boot", "second-1");
      second.capture("error", "cmd", "second-2");
      await second.close();
    } finally {
      await second.close();
    }

    // Third logger reads all 5 records without losing seq 4 to a torn tail line.
    const third = createDebugLogger({ dir, baseLevel: "info" });
    try {
      const queried = await third.query({ level: "info", limit: 50 });
      assertEquals(
        queried.entries.map((e) => [e.seq, e.msg]),
        [
          [1, "first-1"],
          [2, "first-2"],
          [3, "first-3"],
          [4, "second-1"],
          [5, "second-2"],
        ],
      );
    } finally {
      await third.close();
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("debuglog query() includes un-flushed in-flight batches when total exceeds ringSize (P2-1)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-dbg-inflight-" });
  const logger = createDebugLogger({
    dir,
    baseLevel: "info",
    ringSize: 20,
    maxQueue: 500,
    maxBytes: 1024 * 1024,
    flushIntervalMs: 60_000,
  });
  try {
    for (let i = 1; i <= 45; i++) {
      logger.capture("info", "boot", `row-${i}`, { count: i });
    }
    // At 32 items #flushBatch() starts asynchronously in the background while
    // items 33..45 sit in #queued and ring only holds 26..45.
    const queried = await logger.query({ level: "info", limit: 100 });
    assertEquals(queried.entries.length, 45);
    assertEquals(queried.entries[0].seq, 1);
    assertEquals(queried.entries[44].seq, 45);
  } finally {
    await logger.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("debuglog stops appending instead of resetting size if rotation fails (P2-4) and close() drains queued records (P2-5)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-dbg-rotfail-" });
  try {
    // Place an occupied directory at debug.1.jsonl AFTER init so rename(debug.jsonl -> debug.1.jsonl) fails.
    const logger = createDebugLogger({
      dir,
      baseLevel: "info",
      maxBytes: 512,
      maxFiles: 3,
      flushIntervalMs: 60_000,
    });
    await logger.ready();
    await Deno.mkdir(`${dir}/debug.1.jsonl/blocker`, { recursive: true });
    for (let i = 1; i <= 15; i++) {
      logger.capture("info", "rot", `line-${i}-${"y".repeat(60)}`);
    }
    await logger.close();
    const activeStat = await Deno.stat(`${dir}/debug.jsonl`);
    assert(
      activeStat.size <= 512,
      `active file size ${activeStat.size} must stay bounded at maxBytes=512`,
    );

    // P2-5: close() drains < 32 queued records without waiting for the flush timer.
    const dirDrain = await Deno.makeTempDir({ prefix: "enil-dbg-drain-" });
    try {
      const l2 = createDebugLogger({
        dir: dirDrain,
        baseLevel: "info",
        flushIntervalMs: 60_000,
      });
      l2.capture("info", "boot", "before-close");
      await l2.close();
      // Subsequent emits after close() do not enqueue disk writes.
      l2.capture("info", "boot", "after-close");
      const l3 = createDebugLogger({ dir: dirDrain, baseLevel: "info" });
      try {
        const res = await l3.query({ level: "info" });
        assertEquals(res.entries.map((e) => e.msg), ["before-close"]);
      } finally {
        await l3.close();
      }
    } finally {
      await Deno.remove(dirDrain, { recursive: true });
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("debuglog ingest enforces batch cap, rate limit, clock bounds, and below-level skipping", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-dbg-ingest-" });
  let now = 1_700_000_000_000;
  const errLines: string[] = [];
  const logger = createDebugLogger({
    dir,
    baseLevel: "info",
    webRateLimit: 32,
    webRateWindowMs: 10_000,
    now: () => now,
    stderr: (line) => errLines.push(line),
  });
  try {
    const lowFiltered = logger.ingest([
      { level: "debug", scope: "page", msg: "ignored debug" },
      { level: "info", scope: "ws", msg: "connected", ts: now - 1000 },
      {
        level: "warn",
        scope: "send",
        msg: "retried",
        ts: now + 60 * 60_000,
      },
    ]);
    assertEquals(lowFiltered, {
      accepted: 2,
      dropped: 0,
      level: "info",
      baseLevel: "info",
      debugUntil: null,
    });
    assertEquals(errLines.length, 1);
    assertMatch(errLines[0], /^\[web-client\]\[send\] retried$/);

    const queried = await logger.query({ source: "web" });
    assertEquals(queried.entries[0].ts, now - 1000);
    assertEquals(queried.entries[1].ts, now);

    const hugeBatch = Array.from({ length: 33 }, (_, i) => ({
      level: "info",
      scope: "ui",
      msg: `item-${i}`,
    }));
    const batchRes = logger.ingest(hugeBatch);
    assertEquals(batchRes, {
      accepted: 30,
      dropped: 3,
      level: "info",
      baseLevel: "info",
      debugUntil: null,
    });

    const rateRes = logger.ingest([
      { level: "error", scope: "ui", msg: "over rate" },
    ]);
    assertEquals(rateRes, {
      accepted: 0,
      dropped: 1,
      level: "info",
      baseLevel: "info",
      debugUntil: null,
    });
    assertEquals(logger.getConfig().droppedWebEvents, 4);

    now += 10_001;
    const recovered = logger.ingest([
      { level: "error", scope: "ui", msg: "recovered" },
    ]);
    assertEquals(recovered, {
      accepted: 1,
      dropped: 0,
      level: "info",
      baseLevel: "info",
      debugUntil: null,
    });
  } finally {
    await logger.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("handleLogCommand dispatches logsQuery, logsConfig, logsIngest and rejects invalid ttlMs", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-dbg-cmd-" });
  const now = 1_700_000_000_000;
  const logger = createDebugLogger({
    dir,
    baseLevel: "info",
    now: () => now,
    stderr: () => {},
  });
  try {
    assertEquals(handleLogCommand({ cmd: "ping" }, logger), null);

    const badIngest = await handleLogCommand(
      { cmd: "logsIngest", entries: "not-array" },
      logger,
    );
    assertEquals(badIngest?.ok, false);

    const badLevel = await handleLogCommand(
      { cmd: "logsConfig", level: "verbose" },
      logger,
    );
    assertEquals(badLevel?.ok, false);

    for (const badTtl of [-1, 0, 1.5, 86_400_001, "10"]) {
      const res = await handleLogCommand(
        { cmd: "logsConfig", level: "debug", ttlMs: badTtl },
        logger,
      );
      assertEquals(res?.ok, false, `rejected invalid ttlMs=${String(badTtl)}`);
    }
    const orphanTtl = await handleLogCommand(
      { cmd: "logsConfig", ttlMs: 30_000 },
      logger,
    );
    assertEquals(orphanTtl?.ok, false);
    const resetWithTtl = await handleLogCommand(
      { cmd: "logsConfig", reset: true, ttlMs: 30_000 },
      logger,
    );
    assertEquals(resetWithTtl?.ok, false);

    const setCfg = await handleLogCommand(
      { cmd: "logsConfig", level: "debug", ttlMs: 30_000 },
      logger,
    );
    assertEquals(setCfg?.ok, true);
    assertEquals(
      (setCfg?.data as { level?: string; debugUntil?: number })?.level,
      "debug",
    );

    const ingest = await handleLogCommand({
      cmd: "logsIngest",
      entries: [
        { level: "debug", scope: "upload", msg: "staging photo" },
        { level: "warn", scope: "ws", msg: "ws closed" },
      ],
    }, logger);
    assertEquals(ingest?.ok, true);
    assertEquals((ingest?.data as { accepted?: number })?.accepted, 2);

    const filtered = await handleLogCommand({
      cmd: "logsQuery",
      source: "web",
      level: "warn",
      query: "closed",
      limit: 10,
    }, logger);
    assertEquals(filtered?.ok, true);
    const entries = (filtered?.data as { entries?: Array<{ msg: string }> })
      ?.entries ?? [];
    assertEquals(entries.map((e) => e.msg), ["ws closed"]);

    const reset = await handleLogCommand(
      { cmd: "logsConfig", reset: true },
      logger,
    );
    assertEquals(reset?.ok, true);
    assertEquals((reset?.data as { level?: string })?.level, "info");
  } finally {
    await logger.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("debuglog preserves valid trailing JSON without newline (P2-B), holds query snapshot across flush (P2-A), gates recovery on diskReady (P2-C), and rolls back partial writes (P2-D)", async () => {
  // 1. P2-B: valid JSON record missing trailing newline is preserved with next seq = 9.
  const dirTail = await Deno.makeTempDir({ prefix: "enil-dbg-validtail-" });
  try {
    await Deno.writeTextFile(
      `${dirTail}/debug.jsonl`,
      '{"seq":7,"ts":1,"iso":"1970-01-01T00:00:00.001Z","level":"info","source":"daemon","scope":"boot","msg":"row7"}\n' +
        '{"seq":8,"ts":2,"iso":"1970-01-01T00:00:00.002Z","level":"info","source":"daemon","scope":"boot","msg":"row8"}',
    );
    const l = createDebugLogger({ dir: dirTail, baseLevel: "info" });
    try {
      const cfg = await handleLogCommand({ cmd: "logsConfig" }, l);
      assertEquals((cfg?.data as { headSeq?: number })?.headSeq, 8);
      l.capture("info", "boot", "row9");
      await l.close();
    } finally {
      await l.close();
    }
    const l2 = createDebugLogger({ dir: dirTail, baseLevel: "info" });
    try {
      const res = await l2.query({ level: "info" });
      assertEquals(
        res.entries.map((e) => [e.seq, e.msg]),
        [[7, "row7"], [8, "row8"], [9, "row9"]],
      );
    } finally {
      await l2.close();
    }
  } finally {
    await Deno.remove(dirTail, { recursive: true });
  }

  // 2. P2-A: flush completing while query() is paused on disk read still returns full 1..15 snapshot.
  const origReadDesc = Object.getOwnPropertyDescriptor(Deno, "readTextFile")!;
  const origOpenDesc = Object.getOwnPropertyDescriptor(Deno, "open")!;
  const dirSnap = await Deno.makeTempDir({ prefix: "enil-dbg-snap-" });
  try {
    const logger = createDebugLogger({
      dir: dirSnap,
      baseLevel: "info",
      ringSize: 10,
      flushIntervalMs: 60_000,
    });
    // Trigger initial empty ready before pausing disk read.
    await logger.ready();
    for (let i = 1; i <= 15; i++) {
      logger.capture("info", "snap", `m-${i}`);
    }
    let releaseRead!: () => void;
    let readHit!: () => void;
    let hitOnce = false;
    const hitPromise = new Promise<void>((r) => (readHit = r));
    Object.defineProperty(Deno, "readTextFile", {
      configurable: true,
      writable: true,
      value: async (path: string | URL) => {
        if (!hitOnce && String(path).startsWith(dirSnap)) {
          hitOnce = true;
          readHit();
          await new Promise<void>((r) => (releaseRead = r));
          return "";
        }
        return await origReadDesc.value(path);
      },
    });
    const qPromise = logger.query({ level: "info", limit: 50 });
    await hitPromise;
    await logger.flush(); // Flushes 1..15 to disk and clears #inFlight while query waits on stale disk read!
    releaseRead();
    const qRes = await qPromise;
    assertEquals(qRes.headSeq, 15);
    assertEquals(
      qRes.entries.map((e) => e.seq),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
    );
    await logger.close();
  } finally {
    Object.defineProperty(Deno, "readTextFile", origReadDesc);
    await Deno.remove(dirSnap, { recursive: true });
  }

  // 3. P2-C: failed initial disk read leaves #diskReady false and retries cleanly on recovery.
  const dirInitFail = await Deno.makeTempDir({ prefix: "enil-dbg-initfail-" });
  try {
    const seed = createDebugLogger({ dir: dirInitFail, baseLevel: "info" });
    for (let i = 1; i <= 15; i++) seed.capture("info", "seed", `s-${i}`);
    await seed.close();

    let failReads = true;
    Object.defineProperty(Deno, "readTextFile", {
      configurable: true,
      writable: true,
      value: async (path: string | URL) => {
        if (failReads && String(path).startsWith(dirInitFail)) {
          throw new Deno.errors.PermissionDenied("transient read err");
        }
        return await origReadDesc.value(path);
      },
    });
    const recovered = createDebugLogger({
      dir: dirInitFail,
      baseLevel: "info",
      flushIntervalMs: 60_000,
    });
    try {
      recovered.capture("info", "boot", "during-outage");
      await recovered.flush();
      // While diskReady is false, file on disk still ends cleanly at seq 15.
      failReads = false;
      const onDiskBeforeRecovery = (await origReadDesc.value(
        `${dirInitFail}/debug.jsonl`,
      )).trim().split("\n");
      assertEquals(onDiskBeforeRecovery.length, 15);

      recovered.capture("info", "boot", "after-recovery");
      await recovered.close();
    } finally {
      Object.defineProperty(Deno, "readTextFile", origReadDesc);
      await recovered.close();
    }
    const verify = createDebugLogger({ dir: dirInitFail, baseLevel: "info" });
    try {
      const q = await verify.query({ level: "info", limit: 50 });
      assertEquals(q.entries.length, 17);
      assertEquals(q.entries[15].seq, 16);
      assertEquals(q.entries[15].msg, "during-outage");
      assertEquals(q.entries[16].seq, 17);
      assertEquals(q.entries[16].msg, "after-recovery");
    } finally {
      await verify.close();
    }
  } finally {
    Object.defineProperty(Deno, "readTextFile", origReadDesc);
    await Deno.remove(dirInitFail, { recursive: true });
  }

  // 4. P2-D: partial write / written<=0 truncates back to startBytes without corrupting next record.
  const dirPartial = await Deno.makeTempDir({ prefix: "enil-dbg-partial-" });
  try {
    const logger = createDebugLogger({
      dir: dirPartial,
      baseLevel: "info",
      flushIntervalMs: 60_000,
    });
    logger.capture("info", "boot", "first-ok");
    await logger.flush();

    let failSecond = true;
    Object.defineProperty(Deno, "open", {
      configurable: true,
      writable: true,
      value: async (
        path: string | URL,
        options?: Deno.OpenOptions,
      ): Promise<Deno.FsFile> => {
        const real: Deno.FsFile = await origOpenDesc.value(path, options);
        if (
          !failSecond || !options?.append ||
          !String(path).startsWith(dirPartial)
        ) {
          return real;
        }
        failSecond = false;
        const wrapped = Object.create(real) as Deno.FsFile;
        Object.defineProperty(wrapped, "write", {
          value: async (p: Uint8Array) => {
            await real.write(p.subarray(0, 10));
            return 0; // Triggers short-write rollback & Deno.truncate(startBytes).
          },
        });
        Object.defineProperty(wrapped, "close", {
          value: () => real.close(),
        });
        return wrapped;
      },
    });
    logger.capture("info", "boot", "second-recovered");
    await logger.flush(); // Partial write rolls back cleanly.
    Object.defineProperty(Deno, "open", origOpenDesc);

    const loggerReopen = createDebugLogger({
      dir: dirPartial,
      baseLevel: "info",
    });
    try {
      loggerReopen.capture("info", "boot", "second-intact");
      await loggerReopen.close();
    } finally {
      await loggerReopen.close();
    }
    const raw = (await Deno.readTextFile(`${dirPartial}/debug.jsonl`)).trim()
      .split("\n");
    assertEquals(raw.length, 2);
    assertEquals(JSON.parse(raw[0]).msg, "first-ok");
    assertEquals(JSON.parse(raw[1]).msg, "second-intact");
    assertEquals(JSON.parse(raw[1]).seq, 2);

    // Same-instance continuation after first write() returning 0 (P2-4).
    const sameInstance = createDebugLogger({
      dir: dirPartial,
      baseLevel: "info",
      flushIntervalMs: 60_000,
    });
    try {
      await sameInstance.ready();
      let failOnceSame = true;
      Object.defineProperty(Deno, "open", {
        configurable: true,
        writable: true,
        value: async (
          path: string | URL,
          options?: Deno.OpenOptions,
        ): Promise<Deno.FsFile> => {
          const real: Deno.FsFile = await origOpenDesc.value(path, options);
          if (
            !failOnceSame || !options?.append ||
            !String(path).startsWith(dirPartial)
          ) {
            return real;
          }
          failOnceSame = false;
          const wrapped = Object.create(real) as Deno.FsFile;
          Object.defineProperty(wrapped, "write", {
            value: async (p: Uint8Array) => {
              await real.write(p.subarray(0, 10));
              return 0;
            },
          });
          Object.defineProperty(wrapped, "close", {
            value: () => real.close(),
          });
          return wrapped;
        },
      });
      sameInstance.capture("info", "boot", "third-fails");
      await sameInstance.flush();
      Object.defineProperty(Deno, "open", origOpenDesc);

      sameInstance.capture("info", "boot", "fourth-ok-same-instance");
      await sameInstance.close();
      const rawSame = (await Deno.readTextFile(`${dirPartial}/debug.jsonl`))
        .trim().split("\n");
      assertEquals(rawSame.length, 4);
      assertEquals(JSON.parse(rawSame[2]).msg, "third-fails");
      assertEquals(JSON.parse(rawSame[3]).msg, "fourth-ok-same-instance");
    } finally {
      Object.defineProperty(Deno, "open", origOpenDesc);
      await sameInstance.close();
    }
    await logger.close();
  } finally {
    Object.defineProperty(Deno, "open", origOpenDesc);
    await Deno.remove(dirPartial, { recursive: true });
  }
});

Deno.test("debuglog resists rotation races during query (P2-1), preserves valid tail on newline write failure (P2-2), and gates stat errors (P2-3)", async () => {
  const origReadDesc = Object.getOwnPropertyDescriptor(Deno, "readTextFile")!;
  const origOpenDesc = Object.getOwnPropertyDescriptor(Deno, "open")!;
  const origStatDesc = Object.getOwnPropertyDescriptor(Deno, "stat")!;

  // 1. P2-1: rotation interleaving while query() reads disk does not lose old active-file records.
  const dirRotRace = await Deno.makeTempDir({ prefix: "enil-dbg-rotrace-" });
  try {
    const logger = createDebugLogger({
      dir: dirRotRace,
      baseLevel: "info",
      maxFiles: 3,
      maxBytes: 2500,
      ringSize: 10,
      flushIntervalMs: 60_000,
    });
    try {
      for (let i = 1; i <= 15; i++) {
        logger.capture("info", "rot", `msg-${i}`);
      }
      await logger.flush();

      let paused = false;
      let hitArchiveRead!: () => void;
      const archiveReadPromise = new Promise<void>((r) => (hitArchiveRead = r));
      let releaseArchiveRead!: () => void;

      Object.defineProperty(Deno, "readTextFile", {
        configurable: true,
        writable: true,
        value: async (path: string | URL) => {
          if (!paused && String(path).endsWith("/debug.1.jsonl")) {
            paused = true;
            hitArchiveRead();
            await new Promise<void>((r) => (releaseArchiveRead = r));
          }
          return await origReadDesc.value(path);
        },
      });

      const qPromise = logger.query({ level: "info", limit: 50 });
      await archiveReadPromise;
      // Push enough new entries while query waits between debug.1.jsonl and debug.jsonl to rotate!
      for (let i = 16; i <= 25; i++) {
        logger.capture("info", "rot", `msg-${i}`);
      }
      await logger.flush();
      releaseArchiveRead();

      const qRes = await qPromise;
      assertEquals(qRes.headSeq, 15);
      assertEquals(
        qRes.entries.map((e) => e.seq),
        [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
      );
    } finally {
      Object.defineProperty(Deno, "readTextFile", origReadDesc);
      await logger.close();
    }
  } finally {
    Object.defineProperty(Deno, "readTextFile", origReadDesc);
    await Deno.remove(dirRotRace, { recursive: true });
  }

  // 2. P2-2: failing newline write on valid non-LF tail does NOT truncate the valid record.
  const dirNlFail = await Deno.makeTempDir({ prefix: "enil-dbg-nlfail-" });
  try {
    const validLine =
      '{"seq":7,"ts":1,"iso":"1970-01-01T00:00:00.001Z","level":"info","source":"daemon","scope":"boot","msg":"keep-seq7"}';
    await Deno.writeTextFile(`${dirNlFail}/debug.jsonl`, validLine);
    let failNewlineWrite = true;
    Object.defineProperty(Deno, "open", {
      configurable: true,
      writable: true,
      value: async (
        path: string | URL,
        options?: Deno.OpenOptions,
      ): Promise<Deno.FsFile> => {
        const real: Deno.FsFile = await origOpenDesc.value(path, options);
        if (
          !failNewlineWrite || !options?.read || !options?.write ||
          !String(path).startsWith(dirNlFail)
        ) {
          return real;
        }
        const wrapped = Object.create(real) as Deno.FsFile;
        Object.defineProperty(wrapped, "write", {
          value: () =>
            Promise.reject(
              new Deno.errors.PermissionDenied("disk full during \\n"),
            ),
        });
        Object.defineProperty(wrapped, "seek", {
          value: (off: number | bigint, whence: Deno.SeekMode) =>
            real.seek(off, whence),
        });
        Object.defineProperty(wrapped, "read", {
          value: (p: Uint8Array) => real.read(p),
        });
        Object.defineProperty(wrapped, "stat", {
          value: () => real.stat(),
        });
        Object.defineProperty(wrapped, "truncate", {
          value: (len?: number) => real.truncate(len),
        });
        Object.defineProperty(wrapped, "close", {
          value: () => real.close(),
        });
        return wrapped;
      },
    });

    const logger = createDebugLogger({ dir: dirNlFail, baseLevel: "info" });
    try {
      await logger.ready();
      const rawStill = await origReadDesc.value(`${dirNlFail}/debug.jsonl`);
      assertEquals(rawStill, validLine);

      failNewlineWrite = false;
      Object.defineProperty(Deno, "open", origOpenDesc);
      const q = await logger.query({ level: "info" });
      assertEquals(q.headSeq, 7);
      assertEquals(q.entries.map((e) => [e.seq, e.msg]), [[7, "keep-seq7"]]);
    } finally {
      Object.defineProperty(Deno, "open", origOpenDesc);
      await logger.close();
    }
  } finally {
    Object.defineProperty(Deno, "open", origOpenDesc);
    await Deno.remove(dirNlFail, { recursive: true });
  }

  // 3. P2-3: non-NotFound stat() error keeps #diskReady false so flush refuses truncating existing logs.
  const dirStatFail = await Deno.makeTempDir({ prefix: "enil-dbg-statfail-" });
  try {
    const seed = createDebugLogger({ dir: dirStatFail, baseLevel: "info" });
    for (let i = 1; i <= 5; i++) seed.capture("info", "seed", `s-${i}`);
    await seed.close();
    const beforeSize = (await origStatDesc.value(`${dirStatFail}/debug.jsonl`))
      .size;

    let failStat = true;
    Object.defineProperty(Deno, "stat", {
      configurable: true,
      writable: true,
      value: async (path: string | URL) => {
        if (failStat && String(path).startsWith(dirStatFail)) {
          throw new Deno.errors.PermissionDenied("stat failed");
        }
        return await origStatDesc.value(path);
      },
    });
    const logger = createDebugLogger({
      dir: dirStatFail,
      baseLevel: "info",
      flushIntervalMs: 60_000,
    });
    try {
      logger.capture("info", "boot", "blocked-by-stat");
      await logger.flush();
      assertEquals(
        (await origStatDesc.value(`${dirStatFail}/debug.jsonl`)).size,
        beforeSize,
      );

      failStat = false;
      Object.defineProperty(Deno, "stat", origStatDesc);
      await logger.flush();
      const lines = (await origReadDesc.value(`${dirStatFail}/debug.jsonl`))
        .trim().split("\n");
      assertEquals(lines.length, 6);
      assertEquals(JSON.parse(lines[5]).seq, 6);
    } finally {
      Object.defineProperty(Deno, "stat", origStatDesc);
      await logger.close();
    }
  } finally {
    Object.defineProperty(Deno, "stat", origStatDesc);
    await Deno.remove(dirStatFail, { recursive: true });
  }
});

Deno.test("debuglog batches opens per flush, preserves archives on partial rotation, requeues up to maxQueue, and supports daemon ingest", async () => {
  const origOpenDesc = Object.getOwnPropertyDescriptor(Deno, "open")!;
  const origChmodDesc = Object.getOwnPropertyDescriptor(Deno, "chmod")!;
  const origRenameDesc = Object.getOwnPropertyDescriptor(Deno, "rename")!;

  // 1. Single Deno.open and Deno.chmod per flushed batch + burst flush coalescing.
  const dirBatch = await Deno.makeTempDir({ prefix: "enil-dbg-batch-" });
  try {
    let openCalls = 0;
    let chmodCalls = 0;
    Object.defineProperty(Deno, "open", {
      configurable: true,
      value: (path: string | URL, opts?: Deno.OpenOptions) => {
        if (
          String(path) === `${dirBatch}/debug.jsonl` &&
          opts?.write &&
          opts?.append
        ) {
          openCalls++;
        }
        return origOpenDesc.value(path, opts);
      },
    });
    Object.defineProperty(Deno, "chmod", {
      configurable: true,
      value: (path: string | URL, mode: number) => {
        if (String(path) === `${dirBatch}/debug.jsonl`) chmodCalls++;
        return origChmodDesc.value(path, mode);
      },
    });
    const batchLogger = createDebugLogger({
      dir: dirBatch,
      baseLevel: "info",
      flushIntervalMs: 60_000,
    });
    try {
      for (let i = 0; i < 10; i++) {
        batchLogger.capture("info", "batch", `entry-${i}`);
      }
      await batchLogger.flush();
      assertEquals(openCalls, 1);
      assertEquals(chmodCalls, 1);

      for (let i = 0; i < 100; i++) {
        batchLogger.capture("info", "burst", `burst-${i}`);
      }
      await batchLogger.flush();
      const lines = (await Deno.readTextFile(`${dirBatch}/debug.jsonl`))
        .trim().split("\n");
      assertEquals(lines.length, 110);
    } finally {
      Object.defineProperty(Deno, "open", origOpenDesc);
      Object.defineProperty(Deno, "chmod", origChmodDesc);
      await batchLogger.close();
    }
  } finally {
    Object.defineProperty(Deno, "open", origOpenDesc);
    Object.defineProperty(Deno, "chmod", origChmodDesc);
    await Deno.remove(dirBatch, { recursive: true });
  }

  // 2. Partial rotation failure leaves .1 vacant; retry preserves .2 (old .1) and requeues pending item.
  const dirRot = await Deno.makeTempDir({ prefix: "enil-dbg-rotvac-" });
  try {
    const mkLine = (msg: string) =>
      JSON.stringify({
        seq: 1,
        ts: 1,
        iso: "2026-01-01T00:00:00.000Z",
        level: "info",
        source: "daemon",
        scope: "boot",
        msg,
      }) + "\n";
    await Deno.writeTextFile(
      `${dirRot}/debug.jsonl`,
      mkLine("active-fill-" + "a".repeat(320)),
    );
    await Deno.writeTextFile(
      `${dirRot}/debug.1.jsonl`,
      mkLine("old-archive-1"),
    );
    await Deno.writeTextFile(
      `${dirRot}/debug.2.jsonl`,
      mkLine("old-archive-2"),
    );

    let failActiveRename = true;
    Object.defineProperty(Deno, "rename", {
      configurable: true,
      value: (oldPath: string | URL, newPath: string | URL) => {
        if (
          failActiveRename && String(oldPath) === `${dirRot}/debug.jsonl` &&
          String(newPath) === `${dirRot}/debug.1.jsonl`
        ) {
          return Promise.reject(new Deno.errors.PermissionDenied("busy"));
        }
        return origRenameDesc.value(oldPath, newPath);
      },
    });
    const rotLogger = createDebugLogger({
      dir: dirRot,
      baseLevel: "info",
      maxBytes: 512,
      maxFiles: 3,
      flushIntervalMs: 60_000,
    });
    try {
      rotLogger.capture("info", "boot", "post-rot-requeued-" + "b".repeat(80));
      await rotLogger.flush();
      assert(
        JSON.parse(await Deno.readTextFile(`${dirRot}/debug.2.jsonl`)).msg ===
          "old-archive-1",
      );

      failActiveRename = false;
      Object.defineProperty(Deno, "rename", origRenameDesc);
      await rotLogger.flush();

      const archive2 = JSON.parse(
        (await Deno.readTextFile(`${dirRot}/debug.2.jsonl`)).trim(),
      );
      const archive1 = JSON.parse(
        (await Deno.readTextFile(`${dirRot}/debug.1.jsonl`)).trim(),
      );
      const active = JSON.parse(
        (await Deno.readTextFile(`${dirRot}/debug.jsonl`)).trim(),
      );
      assertEquals(archive2.msg, "old-archive-1");
      assert(archive1.msg.startsWith("active-fill-"));
      assert(active.msg.startsWith("post-rot-requeued-"));
    } finally {
      Object.defineProperty(Deno, "rename", origRenameDesc);
      await rotLogger.close();
    }
  } finally {
    Object.defineProperty(Deno, "rename", origRenameDesc);
    await Deno.remove(dirRot, { recursive: true });
  }

  // 3. Requeued batch on failed write is bounded by maxQueue (minimum 64).
  const dirCap = await Deno.makeTempDir({ prefix: "enil-dbg-cap-" });
  try {
    let blockOpen = true;
    Object.defineProperty(Deno, "open", {
      configurable: true,
      value: (path: string | URL, opts?: Deno.OpenOptions) => {
        if (blockOpen && String(path) === `${dirCap}/debug.jsonl`) {
          return Promise.reject(new Deno.errors.PermissionDenied("disk ro"));
        }
        return origOpenDesc.value(path, opts);
      },
    });
    const capLogger = createDebugLogger({
      dir: dirCap,
      baseLevel: "info",
      maxQueue: 64,
      flushIntervalMs: 60_000,
    });
    try {
      for (let i = 0; i < 70; i++) {
        capLogger.capture("info", "cap", `m-${i}`);
      }
      await capLogger.flush();
      blockOpen = false;
      Object.defineProperty(Deno, "open", origOpenDesc);
      await capLogger.flush();
      const lines = (await Deno.readTextFile(`${dirCap}/debug.jsonl`))
        .trim().split("\n");
      assertEquals(lines.length, 64);
      assertEquals(JSON.parse(lines[0]).msg, "m-6");
      assertEquals(JSON.parse(lines[63]).msg, "m-69");
    } finally {
      Object.defineProperty(Deno, "open", origOpenDesc);
      await capLogger.close();
    }
  } finally {
    Object.defineProperty(Deno, "open", origOpenDesc);
    await Deno.remove(dirCap, { recursive: true });
  }

  // 4. Daemon-source ingest bypasses web rate limit & droppedWebEvents while web stays enforced.
  const dirSrc = await Deno.makeTempDir({ prefix: "enil-dbg-src-" });
  const stderrLines: string[] = [];
  const srcLogger = createDebugLogger({
    dir: dirSrc,
    baseLevel: "info",
    webRateLimit: 1,
    stderr: (line) => stderrLines.push(line),
  });
  try {
    const dRes = srcLogger.ingest([
      { level: "info", scope: "web", msg: "child-1" },
      { level: "warn", scope: "web", msg: "child-2" },
      { level: "info", scope: "web", msg: "child-3" },
    ], "daemon");
    assertEquals(dRes.accepted, 3);
    assertEquals(dRes.dropped, 0);
    assertEquals(srcLogger.getConfig().droppedWebEvents, 0);
    assertEquals(stderrLines.length, 1);
    assert(stderrLines[0].startsWith("[warn][web] child-2"));

    const cmdRes = await handleLogCommand(
      {
        id: "c1",
        cmd: "logsIngest",
        source: "daemon",
        entries: [{ level: "info", scope: "ctl", msg: "cmd-daemon" }],
      },
      srcLogger,
    );
    assert(cmdRes !== null);
    assertEquals(cmdRes.ok, true);

    const wRes = srcLogger.ingest([
      { level: "info", scope: "ui", msg: "w1" },
      { level: "info", scope: "ui", msg: "w2" },
    ]);
    assertEquals(wRes.accepted, 1);
    assertEquals(wRes.dropped, 1);
    assertEquals(srcLogger.getConfig().droppedWebEvents, 1);

    const qDaemon = await srcLogger.query({ source: "daemon" });
    assertEquals(qDaemon.entries.length, 4);
    assert(qDaemon.entries.every((e) => e.source === "daemon"));
  } finally {
    await srcLogger.close();
    await Deno.remove(dirSrc, { recursive: true });
  }
});
