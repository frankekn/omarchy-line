import { assert, assertEquals } from "@std/assert";
import {
  discoverTailscaleCertDomain,
  ensureTailscaleCert,
  parseCertDomain,
  type TailscaleRunner,
} from "./tls.ts";

const FAKE_CERT =
  "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";
const FAKE_KEY =
  "-----BEGIN PRIVATE KEY-----\nMIGE\n-----END PRIVATE KEY-----\n";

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

Deno.test("discoverTailscaleCertDomain handles valid JSON and CLI failures", async () => {
  const ok: TailscaleRunner = () =>
    Promise.resolve({
      ok: true,
      stdout: JSON.stringify({ CertDomains: ["mac.tail1.ts.net"] }),
    });
  assertEquals(await discoverTailscaleCertDomain(ok), "mac.tail1.ts.net");

  const fail: TailscaleRunner = () =>
    Promise.resolve({ ok: false, stdout: "" });
  assertEquals(await discoverTailscaleCertDomain(fail), null);

  const badJson: TailscaleRunner = () =>
    Promise.resolve({ ok: true, stdout: "not json" });
  assertEquals(await discoverTailscaleCertDomain(badJson), null);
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
      return { ok: true, stdout: "" };
    };

    const got = await ensureTailscaleCert("Mac.Tail1.ts.net.", tlsDir, runner);
    assert(got);
    assertEquals(got.domain, "mac.tail1.ts.net");
    assertEquals(got.cert, FAKE_CERT);
    assertEquals(got.key, FAKE_KEY);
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
      return { ok: true, stdout: "" };
    };
    assertEquals(
      await ensureTailscaleCert("mac.tail1.ts.net", tlsDir, badRunner),
      null,
    );
    const afterEntries: string[] = [];
    for await (const e of Deno.readDir(tlsDir)) afterEntries.push(e.name);
    assertEquals(afterEntries.sort(), ["cert.pem", "key.pem"]);

    // Non-ts.net domains are rejected before invoking the CLI.
    assertEquals(
      await ensureTailscaleCert("evil.example.com", tlsDir, runner),
      null,
    );

    // An unwritable tlsDir (e.g. an existing regular file) returns null rather
    // than throwing an unhandled rejection.
    const blocker = `${dir}/not-a-dir`;
    await Deno.writeTextFile(blocker, "file");
    assertEquals(
      await ensureTailscaleCert("mac.tail1.ts.net", blocker, runner),
      null,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
