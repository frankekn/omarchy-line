import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  discoverTailscaleCertDomain,
  ensureTailscaleCert,
  parseCertDomain,
  parseHttpsSetting,
  type TailscaleRunner,
} from "./tls.ts";
import { createWeb, startTailscaleHttps } from "./server.ts";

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
