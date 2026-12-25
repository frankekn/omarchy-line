import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  discoverTailscaleCertDomain,
  ensureTailscaleCert,
  parseCertDomain,
  parseHttpsSetting,
  type TailscaleRunner,
} from "./tls.ts";
import { createWeb, startTailscaleHttps } from "./server.ts";
import { base64urlEncode } from "./push-crypto.ts";

const FAKE_CERT =
  "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";
const FAKE_KEY =
  "-----BEGIN EC PRIVATE KEY-----\nMHcC\n-----END EC PRIVATE KEY-----\n";

async function runOpenssl(args: string[]): Promise<void> {
  const out = await new Deno.Command("openssl", {
    args,
    stdin: "null",
    stdout: "null",
    stderr: "piped",
  }).output();
  assert(
    out.success,
    `openssl ${args[0]} failed: ${new TextDecoder().decode(out.stderr)}`,
  );
}

async function testCertPair(
  dir: string,
  tag: string,
): Promise<{ ca: string; cert: string; key: string }> {
  const caKey = `${dir}/ca-${tag}.key`;
  const caCert = `${dir}/ca-${tag}.crt`;
  const keyPath = `${dir}/leaf-${tag}.key`;
  const csrPath = `${dir}/leaf-${tag}.csr`;
  const certPath = `${dir}/leaf-${tag}.crt`;
  const extPath = `${dir}/leaf-${tag}.ext`;
  await runOpenssl([
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:prime256v1",
    "-nodes",
    "-keyout",
    caKey,
    "-out",
    caCert,
    "-days",
    "1",
    "-subj",
    `/CN=Test CA ${tag}`,
    "-addext",
    "basicConstraints=critical,CA:TRUE",
    "-addext",
    "keyUsage=critical,keyCertSign,cRLSign",
  ]);
  await runOpenssl([
    "req",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:prime256v1",
    "-nodes",
    "-keyout",
    keyPath,
    "-out",
    csrPath,
    "-subj",
    "/CN=box.tail1.ts.net",
  ]);
  await Deno.writeTextFile(
    extPath,
    "basicConstraints=CA:FALSE\n" +
      "keyUsage=digitalSignature\n" +
      "extendedKeyUsage=serverAuth\n" +
      "subjectAltName=IP:127.0.0.1,DNS:box.tail1.ts.net\n",
  );
  await runOpenssl([
    "x509",
    "-req",
    "-in",
    csrPath,
    "-CA",
    caCert,
    "-CAkey",
    caKey,
    "-CAcreateserial",
    "-out",
    certPath,
    "-days",
    "1",
    "-extfile",
    extPath,
  ]);
  const [ca, cert, key] = await Promise.all([
    Deno.readTextFile(caCert),
    Deno.readTextFile(certPath),
    Deno.readTextFile(keyPath),
  ]);
  return { ca, cert, key };
}

async function waitFor(
  check: () => boolean,
  label: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

Deno.test("parseHttpsSetting parses disable flags, default, port override and fails closed", () => {
  assertEquals(parseHttpsSetting(undefined), { enabled: true });
  assertEquals(parseHttpsSetting("1"), { enabled: true });
  assertEquals(parseHttpsSetting("true"), { enabled: true });
  assertEquals(parseHttpsSetting("on"), { enabled: true });
  assertEquals(parseHttpsSetting("0"), { enabled: false });
  assertEquals(parseHttpsSetting("false"), { enabled: false });
  assertEquals(parseHttpsSetting("off"), { enabled: false });
  assertEquals(parseHttpsSetting("no"), { enabled: false });
  assertEquals(parseHttpsSetting("disabled"), { enabled: false });
  assertEquals(parseHttpsSetting("8443"), { enabled: true, port: 8443 });
  assertEquals(parseHttpsSetting("99999"), { enabled: false, invalid: true });
  assertEquals(parseHttpsSetting("typo"), { enabled: false, invalid: true });
});

Deno.test("parseCertDomain extracts normalized ts.net domain only", () => {
  assertEquals(
    parseCertDomain({ CertDomains: ["Box.Tail123.TS.NET."] }),
    "box.tail123.ts.net",
  );
  assertEquals(
    parseCertDomain({
      CertDomains: ["not-tailscale.example.com", "a.b.ts.net"],
    }),
    "a.b.ts.net",
  );
  assertEquals(parseCertDomain({ CertDomains: ["../bad.ts.net"] }), null);
  assertEquals(parseCertDomain({ CertDomains: [] }), null);
  assertEquals(parseCertDomain(null), null);
});

Deno.test("discoverTailscaleCertDomain surfaces stderr on CLI failure", async () => {
  const ok: TailscaleRunner = () =>
    Promise.resolve({
      ok: true,
      stdout: JSON.stringify({ CertDomains: ["mac.tail1.ts.net"] }),
      stderr: "",
    });
  assertEquals(await discoverTailscaleCertDomain(ok), {
    ok: true,
    value: "mac.tail1.ts.net",
  });

  const fail: TailscaleRunner = () =>
    Promise.resolve({
      ok: false,
      stdout: "",
      stderr:
        "permission denied: run tailscale set --operator=$USER\nextra line",
    });
  assertEquals(await discoverTailscaleCertDomain(fail), {
    ok: false,
    reason: "permission denied: run tailscale set --operator=$USER",
  });

  const badJson: TailscaleRunner = () =>
    Promise.resolve({ ok: true, stdout: "not json", stderr: "" });
  assertEquals(await discoverTailscaleCertDomain(badJson), {
    ok: false,
    reason: "invalid tailscale status JSON",
  });
});

Deno.test("ensureTailscaleCert writes atomic PEM files with 0600 key and cleans up on failure", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-tls-test-" });
  try {
    const tlsDir = `${dir}/tls`;
    let seenArgs: string[] = [];
    const runner: TailscaleRunner = async (args) => {
      seenArgs = args;
      const certIdx = args.indexOf("--cert-file");
      const keyIdx = args.indexOf("--key-file");
      await Deno.writeTextFile(args[certIdx + 1], FAKE_CERT);
      await Deno.writeTextFile(args[keyIdx + 1], FAKE_KEY);
      return { ok: true, stdout: "", stderr: "" };
    };

    const got = await ensureTailscaleCert("Mac.Tail1.ts.net.", tlsDir, runner);
    assert(got.ok);
    assertEquals(got.value.domain, "mac.tail1.ts.net");
    assertEquals(got.value.cert, FAKE_CERT);
    assertEquals(got.value.key, FAKE_KEY);
    assert(seenArgs.includes("--min-validity"));
    assertEquals(seenArgs[seenArgs.length - 1], "mac.tail1.ts.net");

    const keyStat = await Deno.stat(`${tlsDir}/key.pem`);
    assertEquals((keyStat.mode ?? 0) & 0o777, 0o600);
    const entries: string[] = [];
    for await (const e of Deno.readDir(tlsDir)) entries.push(e.name);
    assertEquals(entries.sort(), ["cert.pem", "key.pem"]);

    // Invalid PEM output is rejected and temporary files are removed.
    const badRunner: TailscaleRunner = async (args) => {
      const certIdx = args.indexOf("--cert-file");
      const keyIdx = args.indexOf("--key-file");
      await Deno.writeTextFile(args[certIdx + 1], "not a pem");
      await Deno.writeTextFile(args[keyIdx + 1], "not a key");
      return { ok: true, stdout: "", stderr: "" };
    };
    const bad = await ensureTailscaleCert(
      "mac.tail1.ts.net",
      tlsDir,
      badRunner,
    );
    assertEquals(bad, { ok: false, reason: "invalid PEM certificate output" });
    const afterEntries: string[] = [];
    for await (const e of Deno.readDir(tlsDir)) afterEntries.push(e.name);
    assertEquals(afterEntries.sort(), ["cert.pem", "key.pem"]);

    // Non-ts.net domains are rejected before invoking the CLI.
    const rejected = await ensureTailscaleCert(
      "evil.example.com",
      tlsDir,
      runner,
    );
    assertEquals(rejected, { ok: false, reason: "invalid Tailscale domain" });

    // An unwritable tlsDir (e.g. an existing regular file) returns failure
    // rather than throwing an unhandled rejection.
    const blocker = `${dir}/not-a-dir`;
    await Deno.writeTextFile(blocker, "file");
    const blocked = await ensureTailscaleCert(
      "mac.tail1.ts.net",
      blocker,
      runner,
    );
    assertEquals(blocked.ok, false);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

async function tlsGetStatus(
  port: number,
  caCert: string,
  hostHeader: string,
): Promise<number> {
  const conn = await Deno.connectTls({
    hostname: "127.0.0.1",
    port,
    caCerts: [caCert],
  });
  try {
    await conn.write(
      new TextEncoder().encode(
        `GET /sw.js HTTP/1.1\r\nHost: ${hostHeader}\r\nConnection: close\r\n\r\n`,
      ),
    );
    const buf = new Uint8Array(1024);
    const n = await conn.read(buf);
    const head = new TextDecoder().decode(buf.subarray(0, n ?? 0));
    const m = /^HTTP\/1\.\d (\d{3})/.exec(head);
    return m ? Number(m[1]) : 0;
  } finally {
    try {
      conn.close();
    } catch { /* already closed */ }
  }
}

Deno.test("startTailscaleHttps retries initial failure, rotates live cert, and cleans up on stop", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-https-lifecycle-" });
  const stateDir = `${dir}/state`;
  await Deno.mkdir(`${stateDir}/media`, { recursive: true });
  await Deno.writeTextFile(
    `${stateDir}/state.json`,
    JSON.stringify({ login: { status: "ok" }, chats: [] }),
  );
  const web = await createWeb({
    addr: "127.0.0.1:3440",
    key: "test-key-0123456789abcdef",
    stateDir,
    log: () => {},
  });
  let stop = () => {};
  try {
    const [pair1, pair2] = await Promise.all([
      testCertPair(dir, "one"),
      testCertPair(dir, "two"),
    ]);
    let statusAttempts = 0;
    let certCalls = 0;
    let activePair = pair1;
    const logs: string[] = [];
    const runner: TailscaleRunner = async (args) => {
      if (args[0] === "status") {
        statusAttempts++;
        if (statusAttempts === 1) {
          return {
            ok: false,
            stdout: "",
            stderr: "tailscaled not ready yet",
          };
        }
        return {
          ok: true,
          stdout: JSON.stringify({ CertDomains: ["box.tail1.ts.net"] }),
          stderr: "",
        };
      }
      certCalls++;
      const certIdx = args.indexOf("--cert-file");
      const keyIdx = args.indexOf("--key-file");
      await Deno.writeTextFile(args[certIdx + 1], activePair.cert);
      await Deno.writeTextFile(args[keyIdx + 1], activePair.key);
      return { ok: true, stdout: "", stderr: "" };
    };

    stop = startTailscaleHttps(
      { hostname: "127.0.0.1", port: 3440 },
      web,
      {
        addr: "127.0.0.1:3440",
        key: web.key,
        stateDir,
        httpsPort: 0,
        tlsRunner: runner,
      },
      false,
      (line) => logs.push(line),
      { initDelayMs: 25, renewIntervalMs: 80 },
    );

    // (b) Initial failure surfaces stderr reason and retries until HTTPS listens.
    await waitFor(
      () =>
        logs.some((l) =>
          l.startsWith("[web] https: https://box.tail1.ts.net:")
        ),
      "initial HTTPS listen",
    );
    assert(
      logs.some((l) => l.includes("tailscaled not ready yet")),
      logs.join("\n"),
    );
    const listenLine = logs.find((l) =>
      l.startsWith("[web] https: https://box.tail1.ts.net:")
    )!;
    const port = Number(listenLine.match(/:(\d+)\/$/)?.[1]);
    assert(port > 0, listenLine);

    // Verify the live listener serves pair1 and enforces HTTPS Host isolation.
    assertEquals(
      await tlsGetStatus(port, pair1.ca, `box.tail1.ts.net:${port}`),
      200,
    );
    assertEquals(
      await tlsGetStatus(port, pair1.ca, `127.0.0.1:${port}`),
      421,
    );

    // (a) Certificate rotation triggers shutdown and rebind with pair2.
    const listensBeforeRotate = logs.filter((l) =>
      l.startsWith("[web] https: https://")
    ).length;
    activePair = pair2;
    await waitFor(
      () =>
        logs.some((l) => l.includes("certificate rotated")) &&
        logs.filter((l) => l.startsWith("[web] https: https://")).length >
          listensBeforeRotate,
      "HTTPS certificate rotation",
    );

    // Verify the rebound listener now presents pair2 (verified against pair2 CA).
    assertEquals(
      await tlsGetStatus(port, pair2.ca, `box.tail1.ts.net:${port}`),
      200,
    );

    // (c) stop() closes the live listener, clears timers and stops spawning tailscale.
    stop();
    await new Promise((r) => setTimeout(r, 40));
    await assertRejects(() =>
      tlsGetStatus(port, pair2.ca, `box.tail1.ts.net:${port}`)
    );
    const callsAtStop = certCalls;
    await new Promise((r) => setTimeout(r, 200));
    assertEquals(certCalls, callsAtStop);
  } finally {
    stop();
    web.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("TLS HTTPS HTTP/2 POST requests without Host header pass originAllowed and complete Web Push subscribe/status", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-https-h2-" });
  const stateDir = `${dir}/state`;
  await Deno.mkdir(`${stateDir}/media`, { recursive: true });
  await Deno.writeTextFile(
    `${stateDir}/state.json`,
    JSON.stringify({ login: { status: "ok" }, chats: [] }),
  );
  const pair = await testCertPair(dir, "h2");
  const web = await createWeb({
    addr: "127.0.0.1:3440",
    key: "test-key-0123456789abcdef",
    stateDir,
    log: () => {},
  });
  let expectedHost = "";
  let sawHttp2PostWithoutHost = false;
  const server = Deno.serve(
    {
      hostname: "127.0.0.1",
      port: 0,
      cert: pair.cert,
      key: pair.key,
      onListen: () => {},
    },
    (req, info) => {
      if (req.method === "POST" && req.headers.get("host") === null) {
        sawHttp2PostWithoutHost = true;
      }
      return web.handle(req, info.remoteAddr.hostname, expectedHost);
    },
  );
  expectedHost = `127.0.0.1:${server.addr.port}`;
  const baseUrl = `https://${expectedHost}`;
  const client = Deno.createHttpClient({ caCerts: [pair.ca] });
  try {
    const signin = await fetch(`${baseUrl}/api/signin`, {
      method: "POST",
      client,
      headers: {
        origin: baseUrl,
        "content-type": "application/json",
      },
      body: JSON.stringify({ key: web.key }),
    });
    assertEquals(signin.status, 204);
    const authCookie = (signin.headers.get("set-cookie") ?? "").split(";")[0];
    assert(authCookie.startsWith("enil_web="));
    await signin.body?.cancel();

    const keyRes = await fetch(`${baseUrl}/api/push/key`, {
      client,
      headers: { cookie: authCookie, origin: baseUrl },
    });
    assertEquals(keyRes.status, 200);
    const { publicKey } = await keyRes.json();
    assert(typeof publicKey === "string" && publicKey.length > 80);

    const ecdh = await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    );
    const p256dh = base64urlEncode(
      new Uint8Array(await crypto.subtle.exportKey("raw", ecdh.publicKey)),
    );
    const auth = base64urlEncode(crypto.getRandomValues(new Uint8Array(16)));
    const endpoint = "https://fcm.googleapis.com/fcm/send/h2-live-test";

    const subRes = await fetch(`${baseUrl}/api/push/subscribe`, {
      method: "POST",
      client,
      headers: {
        cookie: authCookie,
        origin: baseUrl,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        endpoint,
        keys: { p256dh, auth },
        profile: "default",
      }),
    });
    assertEquals(subRes.status, 200);
    const subSetCookie = subRes.headers.get("set-cookie") ?? "";
    assert(subSetCookie.includes("enil_push="));
    assert(subSetCookie.includes("Secure"));
    assertEquals(await subRes.json(), { ok: true });

    const pushCookie = subSetCookie.split(";")[0];
    const statusRes = await fetch(`${baseUrl}/api/push/status`, {
      method: "POST",
      client,
      headers: {
        cookie: `${authCookie}; ${pushCookie}`,
        origin: baseUrl,
        "content-type": "application/json",
      },
      body: JSON.stringify({ endpoint, profile: "default" }),
    });
    assertEquals(statusRes.status, 200);
    assertEquals(await statusRes.json(), {
      subscribed: true,
      hidePreview: false,
      publicKey,
    });

    const crossRes = await fetch(`${baseUrl}/api/push/subscribe`, {
      method: "POST",
      client,
      headers: {
        cookie: authCookie,
        origin: "https://evil.example",
        "content-type": "application/json",
      },
      body: "{}",
    });
    assertEquals(crossRes.status, 403);
    await crossRes.body?.cancel();

    assertEquals(sawHttp2PostWithoutHost, true);
  } finally {
    client.close();
    await server.shutdown();
    web.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("startTailscaleHttps serves again after its listener fails", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-https-failed-" });
  const pair = await testCertPair(dir, "one");
  const serve = Deno.serve;
  const errors: unknown[] = [];
  const consoleError = console.error;
  let served = 0;
  let stop = () => {};
  try {
    console.error = (line) => errors.push(line);
    Object.defineProperty(Deno, "serve", {
      configurable: true,
      writable: true,
      value: () => {
        served++;
        return {
          finished: served === 1
            ? Promise.reject(new Error("accept failed"))
            : new Promise(() => {}),
          shutdown: () => Promise.resolve(),
        };
      },
    });
    stop = startTailscaleHttps(
      { hostname: "127.0.0.1", port: 3440 },
      { key: "k", handle: () => Promise.resolve(new Response()) },
      {
        stateDir: dir,
        httpsPort: 0,
        tlsRunner: async (args) => {
          if (args[0] === "status") {
            return {
              ok: true,
              stdout: JSON.stringify({ CertDomains: ["box.tail1.ts.net"] }),
              stderr: "",
            };
          }
          await Deno.writeTextFile(
            args[args.indexOf("--cert-file") + 1],
            pair.cert,
          );
          await Deno.writeTextFile(
            args[args.indexOf("--key-file") + 1],
            pair.key,
          );
          return { ok: true, stdout: "", stderr: "" };
        },
      },
      false,
      () => {},
      { bindRetryMs: 10 },
    );
    await waitFor(() => served === 2, "listener restarted");
    assertEquals(errors.length, 1);
    assert(String(errors[0]).includes("accept failed"));
  } finally {
    stop();
    console.error = consoleError;
    Object.defineProperty(Deno, "serve", {
      configurable: true,
      writable: true,
      value: serve,
    });
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("startTailscaleHttps closes lingering SSE connections to complete cert rotation", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-https-sse-rotate-" });
  const stateDir = `${dir}/state`;
  await Deno.mkdir(`${stateDir}/media`, { recursive: true });
  await Deno.writeTextFile(
    `${stateDir}/state.json`,
    JSON.stringify({ login: { status: "ok" }, chats: [] }),
  );
  const web = await createWeb({
    addr: "127.0.0.1:3440",
    key: "test-key-0123456789abcdef",
    stateDir,
    notices: {
      since: () => ({ entries: [], gap: false }),
      subscribe: () => () => {},
    },
    log: () => {},
  });
  let stop = () => {};
  let sseConn: Deno.TlsConn | null = null;
  try {
    const [pair1, pair2] = await Promise.all([
      testCertPair(dir, "sse1"),
      testCertPair(dir, "sse2"),
    ]);
    let activePair = pair1;
    const logs: string[] = [];
    const runner: TailscaleRunner = async (args) => {
      if (args[0] === "status") {
        return {
          ok: true,
          stdout: JSON.stringify({ CertDomains: ["box.tail1.ts.net"] }),
          stderr: "",
        };
      }
      const certIdx = args.indexOf("--cert-file");
      const keyIdx = args.indexOf("--key-file");
      await Deno.writeTextFile(args[certIdx + 1], activePair.cert);
      await Deno.writeTextFile(args[keyIdx + 1], activePair.key);
      return { ok: true, stdout: "", stderr: "" };
    };
    stop = startTailscaleHttps(
      { hostname: "127.0.0.1", port: 3440 },
      web,
      {
        addr: "127.0.0.1:3440",
        key: web.key,
        stateDir,
        httpsPort: 0,
        tlsRunner: runner,
      },
      false,
      (line) => logs.push(line),
      {
        initDelayMs: 20,
        renewIntervalMs: 80,
        rotateGraceMs: 40,
        rotateDrainMs: 60,
      },
    );
    await waitFor(
      () =>
        logs.some((l) =>
          l.startsWith("[web] https: https://box.tail1.ts.net:")
        ),
      "initial HTTPS listen",
    );
    const listenLine = logs.find((l) =>
      l.startsWith("[web] https: https://box.tail1.ts.net:")
    )!;
    const port = Number(listenLine.match(/:(\d+)\/$/)?.[1]);
    const signin = await web.handle(
      new Request(`https://box.tail1.ts.net:${port}/?key=${web.key}`, {
        headers: { host: `box.tail1.ts.net:${port}` },
      }),
      "127.0.0.1",
      `box.tail1.ts.net:${port}`,
    );
    const cookie = (signin.headers.get("set-cookie") ?? "").split(";")[0];
    await signin.body?.cancel();

    sseConn = await Deno.connectTls({
      hostname: "127.0.0.1",
      port,
      caCerts: [pair1.ca],
    });
    await sseConn.write(
      new TextEncoder().encode(
        `GET /api/notices HTTP/1.1\r\nHost: box.tail1.ts.net:${port}\r\nCookie: ${cookie}\r\n\r\n`,
      ),
    );
    const buf = new Uint8Array(1024);
    const n = await sseConn.read(buf);
    const head = new TextDecoder().decode(buf.subarray(0, n ?? 0));
    assert(head.includes("200 OK"), head);

    const listensBefore = logs.filter((l) =>
      l.startsWith("[web] https: https://")
    ).length;
    activePair = pair2;
    await waitFor(
      () =>
        logs.some((l) => l.includes("certificate rotated")) &&
        logs.filter((l) => l.startsWith("[web] https: https://")).length >
          listensBefore,
      "HTTPS rotation while SSE open",
    );
    assertEquals(
      await tlsGetStatus(port, pair2.ca, `box.tail1.ts.net:${port}`),
      200,
    );
  } finally {
    try {
      sseConn?.close();
    } catch { /* closed */ }
    stop();
    web.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("startTailscaleHttps rotates certificate even when an open /api/file Range stream stops reading", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-tls-range-test-" });
  const stateDir = `${dir}/state`;
  const mediaDir = `${stateDir}/media`;
  const mediaPath = `${mediaDir}/video.bin`;
  await Deno.mkdir(mediaDir, { recursive: true });
  await Deno.writeFile(mediaPath, new Uint8Array(2 * 1024 * 1024).fill(0x41));
  await Deno.writeTextFile(
    `${stateDir}/state.json`,
    JSON.stringify({ login: { status: "ok" }, chats: [] }),
  );
  const web = await createWeb({
    addr: "127.0.0.1:3440",
    key: "test-key-0123456789abcdef",
    stateDir,
    log: () => {},
  });
  let stop = () => {};
  let rangeConn: Deno.TlsConn | null = null;
  try {
    const [pair1, pair2] = await Promise.all([
      testCertPair(dir, "range1"),
      testCertPair(dir, "range2"),
    ]);
    let activePair = pair1;
    const logs: string[] = [];
    const runner: TailscaleRunner = async (args) => {
      if (args[0] === "status") {
        return {
          ok: true,
          stdout: JSON.stringify({ CertDomains: ["box.tail1.ts.net"] }),
          stderr: "",
        };
      }
      const certIdx = args.indexOf("--cert-file");
      const keyIdx = args.indexOf("--key-file");
      await Deno.writeTextFile(args[certIdx + 1], activePair.cert);
      await Deno.writeTextFile(args[keyIdx + 1], activePair.key);
      return { ok: true, stdout: "", stderr: "" };
    };
    stop = startTailscaleHttps(
      { hostname: "127.0.0.1", port: 3440 },
      web,
      {
        addr: "127.0.0.1:3440",
        key: web.key,
        stateDir,
        httpsPort: 0,
        tlsRunner: runner,
      },
      false,
      (line) => logs.push(line),
      {
        initDelayMs: 20,
        renewIntervalMs: 80,
        rotateGraceMs: 40,
        rotateDrainMs: 60,
      },
    );
    await waitFor(
      () =>
        logs.some((l) =>
          l.startsWith("[web] https: https://box.tail1.ts.net:")
        ),
      "initial HTTPS listen",
    );
    const listenLine = logs.find((l) =>
      l.startsWith("[web] https: https://box.tail1.ts.net:")
    )!;
    const port = Number(listenLine.match(/:(\d+)\/$/)?.[1]);
    const signin = await web.handle(
      new Request(`https://box.tail1.ts.net:${port}/?key=${web.key}`, {
        headers: { host: `box.tail1.ts.net:${port}` },
      }),
      "127.0.0.1",
      `box.tail1.ts.net:${port}`,
    );
    const cookie = (signin.headers.get("set-cookie") ?? "").split(";")[0];
    await signin.body?.cancel();

    rangeConn = await Deno.connectTls({
      hostname: "127.0.0.1",
      port,
      caCerts: [pair1.ca],
    });
    await rangeConn.write(
      new TextEncoder().encode(
        `GET /api/file?path=${
          encodeURIComponent(mediaPath)
        } HTTP/1.1\r\nHost: box.tail1.ts.net:${port}\r\nCookie: ${cookie}\r\nRange: bytes=0-\r\n\r\n`,
      ),
    );
    const buf = new Uint8Array(1024);
    const n = await rangeConn.read(buf);
    const head = new TextDecoder().decode(buf.subarray(0, n ?? 0));
    assert(head.includes("206 Partial Content"), head);

    const listensBefore = logs.filter((l) =>
      l.startsWith("[web] https: https://")
    ).length;
    activePair = pair2;
    await waitFor(
      () =>
        logs.some((l) => l.includes("certificate rotated")) &&
        logs.filter((l) => l.startsWith("[web] https: https://")).length >
          listensBefore,
      "HTTPS rotation while Range stream open",
    );
    assertEquals(
      await tlsGetStatus(port, pair2.ca, `box.tail1.ts.net:${port}`),
      200,
    );
  } finally {
    try {
      rangeConn?.close();
    } catch { /* closed */ }
    stop();
    web.close();
    await new Promise((r) => setTimeout(r, 30));
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("startTailscaleHttps guards renewal reentrancy and clears rotation timers on stop", async () => {
  // Part A: overlapping renewal ticks (25ms < 40ms + 60ms) log one rotation and keep post-rotation SSE open.
  const dir1 = await Deno.makeTempDir({ prefix: "enil-tls-reenter-" });
  const stateDir1 = `${dir1}/state`;
  await Deno.mkdir(`${stateDir1}/media`, { recursive: true });
  await Deno.writeFile(
    `${stateDir1}/media/blob.bin`,
    new Uint8Array(2 * 1024 * 1024).fill(0x42),
  );
  await Deno.writeTextFile(
    `${stateDir1}/state.json`,
    JSON.stringify({ login: { status: "ok" }, chats: [] }),
  );
  const web1 = await createWeb({
    addr: "127.0.0.1:3440",
    key: "test-key-0123456789abcdef",
    stateDir: stateDir1,
    notices: {
      since: () => ({ entries: [], gap: false }),
      subscribe: () => () => {},
    },
    log: () => {},
  });
  let stop1 = () => {};
  let rangeConn1: Deno.TlsConn | null = null;
  let sseAfter: Deno.TlsConn | null = null;
  try {
    const [pair1, pair2] = await Promise.all([
      testCertPair(dir1, "reenter1"),
      testCertPair(dir1, "reenter2"),
    ]);
    let activePair = pair1;
    const logs: string[] = [];
    const runner: TailscaleRunner = async (args) => {
      if (args[0] === "status") {
        return {
          ok: true,
          stdout: JSON.stringify({ CertDomains: ["box.tail1.ts.net"] }),
          stderr: "",
        };
      }
      const certIdx = args.indexOf("--cert-file");
      const keyIdx = args.indexOf("--key-file");
      await Deno.writeTextFile(args[certIdx + 1], activePair.cert);
      await Deno.writeTextFile(args[keyIdx + 1], activePair.key);
      return { ok: true, stdout: "", stderr: "" };
    };
    stop1 = startTailscaleHttps(
      { hostname: "127.0.0.1", port: 3440 },
      web1,
      {
        addr: "127.0.0.1:3440",
        key: web1.key,
        stateDir: stateDir1,
        httpsPort: 0,
        tlsRunner: runner,
      },
      false,
      (line) => logs.push(line),
      {
        initDelayMs: 20,
        renewIntervalMs: 25,
        rotateGraceMs: 40,
        rotateDrainMs: 60,
      },
    );
    await waitFor(
      () =>
        logs.some((l) =>
          l.startsWith("[web] https: https://box.tail1.ts.net:")
        ),
      "initial HTTPS listen",
    );
    const listenLine = logs.find((l) =>
      l.startsWith("[web] https: https://box.tail1.ts.net:")
    )!;
    const port = Number(listenLine.match(/:(\d+)\/$/)?.[1]);
    const signin = await web1.handle(
      new Request(`https://box.tail1.ts.net:${port}/?key=${web1.key}`, {
        headers: { host: `box.tail1.ts.net:${port}` },
      }),
      "127.0.0.1",
      `box.tail1.ts.net:${port}`,
    );
    const cookie = (signin.headers.get("set-cookie") ?? "").split(";")[0];
    await signin.body?.cancel();

    rangeConn1 = await Deno.connectTls({
      hostname: "127.0.0.1",
      port,
      caCerts: [pair1.ca],
    });
    await rangeConn1.write(
      new TextEncoder().encode(
        `GET /api/file?path=${
          encodeURIComponent(`${stateDir1}/media/blob.bin`)
        } HTTP/1.1\r\nHost: box.tail1.ts.net:${port}\r\nCookie: ${cookie}\r\nRange: bytes=0-\r\n\r\n`,
      ),
    );
    const buf1 = new Uint8Array(1024);
    const n1 = await rangeConn1.read(buf1);
    assert(
      new TextDecoder().decode(buf1.subarray(0, n1 ?? 0)).includes(
        "206 Partial Content",
      ),
    );

    const listensBefore = logs.filter((l) =>
      l.startsWith("[web] https: https://")
    ).length;
    activePair = pair2;
    await waitFor(
      () =>
        logs.filter((l) => l.startsWith("[web] https: https://")).length >
          listensBefore,
      "single rotated rebind",
    );
    assertEquals(
      logs.filter((l) => l.includes("certificate rotated")).length,
      1,
    );

    // Post-rotation SSE stays open past 150ms without getting closed by a duplicate timer.
    sseAfter = await Deno.connectTls({
      hostname: "127.0.0.1",
      port,
      caCerts: [pair2.ca],
    });
    await sseAfter.write(
      new TextEncoder().encode(
        `GET /api/notices HTTP/1.1\r\nHost: box.tail1.ts.net:${port}\r\nCookie: ${cookie}\r\n\r\n`,
      ),
    );
    const buf2 = new Uint8Array(1024);
    const n2 = await sseAfter.read(buf2);
    assert(
      new TextDecoder().decode(buf2.subarray(0, n2 ?? 0)).includes("200 OK"),
    );
    const eofProbe = await Promise.race([
      sseAfter.read(new Uint8Array(64)).then((n) => n === null),
      new Promise<boolean>((r) => setTimeout(() => r(false), 150)),
    ]);
    assertEquals(eofProbe, false);
  } finally {
    try {
      sseAfter?.close();
    } catch { /* closed */ }
    try {
      rangeConn1?.close();
    } catch { /* closed */ }
    stop1();
    web1.close();
    await new Promise((r) => setTimeout(r, 30));
    await Deno.remove(dir1, { recursive: true });
  }

  // Part B: stop() mid-rotation clears long graceTimer/drainTimer without timer leaks.
  const dir2 = await Deno.makeTempDir({ prefix: "enil-tls-stop-mid-" });
  const stateDir2 = `${dir2}/state`;
  await Deno.mkdir(`${stateDir2}/media`, { recursive: true });
  await Deno.writeFile(
    `${stateDir2}/media/blob.bin`,
    new Uint8Array(2 * 1024 * 1024).fill(0x43),
  );
  await Deno.writeTextFile(
    `${stateDir2}/state.json`,
    JSON.stringify({ login: { status: "ok" }, chats: [] }),
  );
  const web2 = await createWeb({
    addr: "127.0.0.1:3440",
    key: "test-key-0123456789abcdef",
    stateDir: stateDir2,
    log: () => {},
  });
  let stop2 = () => {};
  let rangeConn2: Deno.TlsConn | null = null;
  try {
    const [pair1, pair2] = await Promise.all([
      testCertPair(dir2, "stop1"),
      testCertPair(dir2, "stop2"),
    ]);
    let activePair = pair1;
    const logs: string[] = [];
    const runner: TailscaleRunner = async (args) => {
      if (args[0] === "status") {
        return {
          ok: true,
          stdout: JSON.stringify({ CertDomains: ["box.tail1.ts.net"] }),
          stderr: "",
        };
      }
      const certIdx = args.indexOf("--cert-file");
      const keyIdx = args.indexOf("--key-file");
      await Deno.writeTextFile(args[certIdx + 1], activePair.cert);
      await Deno.writeTextFile(args[keyIdx + 1], activePair.key);
      return { ok: true, stdout: "", stderr: "" };
    };
    stop2 = startTailscaleHttps(
      { hostname: "127.0.0.1", port: 3440 },
      web2,
      {
        addr: "127.0.0.1:3440",
        key: web2.key,
        stateDir: stateDir2,
        httpsPort: 0,
        tlsRunner: runner,
      },
      false,
      (line) => logs.push(line),
      {
        initDelayMs: 20,
        renewIntervalMs: 30,
        rotateGraceMs: 5_000,
        rotateDrainMs: 5_000,
      },
    );
    await waitFor(
      () =>
        logs.some((l) =>
          l.startsWith("[web] https: https://box.tail1.ts.net:")
        ),
      "initial HTTPS listen",
    );
    const listenLine = logs.find((l) =>
      l.startsWith("[web] https: https://box.tail1.ts.net:")
    )!;
    const port = Number(listenLine.match(/:(\d+)\/$/)?.[1]);
    const signin = await web2.handle(
      new Request(`https://box.tail1.ts.net:${port}/?key=${web2.key}`, {
        headers: { host: `box.tail1.ts.net:${port}` },
      }),
      "127.0.0.1",
      `box.tail1.ts.net:${port}`,
    );
    const cookie = (signin.headers.get("set-cookie") ?? "").split(";")[0];
    await signin.body?.cancel();

    rangeConn2 = await Deno.connectTls({
      hostname: "127.0.0.1",
      port,
      caCerts: [pair1.ca],
    });
    await rangeConn2.write(
      new TextEncoder().encode(
        `GET /api/file?path=${
          encodeURIComponent(`${stateDir2}/media/blob.bin`)
        } HTTP/1.1\r\nHost: box.tail1.ts.net:${port}\r\nCookie: ${cookie}\r\nRange: bytes=0-\r\n\r\n`,
      ),
    );
    const buf = new Uint8Array(1024);
    const n = await rangeConn2.read(buf);
    assert(
      new TextDecoder().decode(buf.subarray(0, n ?? 0)).includes(
        "206 Partial Content",
      ),
    );

    activePair = pair2;
    await waitFor(
      () => logs.some((l) => l.includes("certificate rotated")),
      "rotation started",
    );
  } finally {
    try {
      rangeConn2?.close();
    } catch { /* closed */ }
    stop2();
    web2.close();
    await new Promise((r) => setTimeout(r, 30));
    await Deno.remove(dir2, { recursive: true });
  }
});
