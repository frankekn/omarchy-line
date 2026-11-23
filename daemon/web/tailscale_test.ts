import { assertEquals } from "@std/assert";
import {
  ownsAddress,
  tailnetIp,
  TailscaleAuth,
  WHOIS_NONE,
  WHOIS_NOT_FOUND,
  whoisResult,
} from "./tailscale.ts";
import { createWeb } from "./server.ts";

const LOGIN = "owner@example.com";
const IP = "100.64.0.2";
const ADDR = "100.64.0.1:3440";
const req = (path = "/api/session", headers: HeadersInit = {}) =>
  new Request(`http://${ADDR}${path}`, { headers });
const identity = (login = LOGIN, ip = IP) => ({
  Node: { Addresses: [`${ip}/32`], MachineAuthorized: true },
  UserProfile: { LoginName: login },
});
const SELF = "100.64.0.1";

Deno.test("Tailscale identity accepts only native tailnet IPs and the named owner's node", () => {
  for (
    const ip of [
      "127.0.0.1",
      "192.168.1.1",
      "100.63.255.255",
      "100.128.0.1",
      "::1",
      "::ffff:100.64.0.2",
      "fd00::1",
      "host",
      "100.64.0.2;id",
    ]
  ) assertEquals(tailnetIp(ip), null, ip);
  assertEquals(tailnetIp(IP), IP);
  assertEquals(tailnetIp("FD7A:115C:A1E0:0:0:0:0:2"), "fd7a:115c:a1e0::2");
  assertEquals(ownsAddress(identity(), IP, LOGIN), true);
  assertEquals(
    ownsAddress(
      { ...identity(), Node: { ...identity().Node, Sharer: 0 } },
      IP,
      LOGIN,
    ),
    true,
  );
  assertEquals(ownsAddress(identity("other@example.com"), IP, LOGIN), false);
  assertEquals(ownsAddress(identity(), "100.64.0.3", LOGIN), false);
  for (
    const value of [null, {}, { Node: {}, UserProfile: { LoginName: LOGIN } }]
  ) {
    assertEquals(ownsAddress(value, IP, LOGIN), false);
  }
  for (
    const node of [
      { Tags: ["tag:server"] },
      { Tags: "tag:server" },
      { IsTagged: true },
      { MachineAuthorized: false },
      { Sharer: 42 },
      { Addresses: [`${IP}/24`] },
    ]
  ) {
    const value = identity();
    assertEquals(
      ownsAddress({ ...value, Node: { ...value.Node, ...node } }, IP, LOGIN),
      false,
    );
  }
});

Deno.test("Tailscale auth ignores claimed identities and proxy addresses", async () => {
  let calls = 0;
  const auth = new TailscaleAuth(LOGIN, () => {
    calls++;
    return Promise.resolve(identity());
  });
  assertEquals(await auth.signedIn(req()), false);
  assertEquals(await auth.signedIn(req(), "127.0.0.1"), false);
  for (const name of ["forwarded", "x-forwarded-for", "tailscale-user-login"]) {
    assertEquals(
      await auth.signedIn(req("/api/session", { [name]: LOGIN }), IP),
      false,
    );
  }
  assertEquals(calls, 0);
  assertEquals(await auth.signedIn(req(), IP), true);
  assertEquals(calls, 1);
  const disabled = new TailscaleAuth("", () => {
    throw new Error("disabled auth must not query");
  });
  assertEquals(await disabled.signedIn(req(), IP), false);
});

Deno.test("Tailscale auth coalesces lookups, expires decisions and fails closed", async () => {
  let calls = 0, now = 0;
  let answer: unknown = identity();
  const auth = new TailscaleAuth(LOGIN, () => {
    calls++;
    return Promise.resolve(answer);
  }, () => now);
  assertEquals(
    await Promise.all([auth.signedIn(req(), IP), auth.signedIn(req(), IP)]),
    [true, true],
  );
  assertEquals(calls, 1);
  answer = identity("other@example.com");
  now = 14_999;
  assertEquals(await auth.signedIn(req(), IP), true);
  now = 15_000;
  assertEquals(await auth.signedIn(req(), IP), false);
  assertEquals(calls, 2);
  const failed = new TailscaleAuth(
    LOGIN,
    () => Promise.reject(new Error("offline")),
  );
  assertEquals(await failed.signedIn(req(), IP), false);
});

Deno.test("Tailscale lookups have a concurrent request cap", async () => {
  let finish: (value: unknown) => void = () => {};
  const answer = new Promise<unknown>((resolve) => finish = resolve);
  const auth = new TailscaleAuth(LOGIN, () => answer);
  const pending = Array.from(
    { length: 8 },
    (_, i) => auth.signedIn(req(), `100.64.0.${i + 2}`),
  );
  assertEquals(await auth.signedIn(req(), "100.64.0.20"), false);
  finish(null);
  assertEquals(await Promise.all(pending), Array(8).fill(false));
});

Deno.test("web routes accept verified peers, keep key fallback and enforce Host/origin", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "enil-tailnet-" });
  let calls = 0;
  const web = await createWeb({
    addr: ADDR,
    key: "test-key-0123456789abcdef",
    stateDir,
    tailscaleLogin: LOGIN,
    tailscaleLookup: () => {
      calls++;
      return Promise.resolve(identity());
    },
    log: () => {},
  });
  try {
    const session = await web.handle(req(), IP);
    assertEquals(await session.json(), { signedIn: true });
    assertEquals(
      session.headers.has("set-cookie"),
      false,
      "no transferable cookie minted",
    );
    assertEquals(await (await web.handle(req())).json(), { signedIn: false });
    assertEquals(
      (await web.handle(req("/api/file?path=storage.json"), IP)).status,
      404,
    );
    assertEquals(
      (await web.handle(req("/api/file?path=storage.json"), "100.64.0.3"))
        .status,
      401,
    );
    const before = calls;
    assertEquals(
      (await web.handle(req("/api/session", { host: "evil.test" }), IP)).status,
      421,
    );
    assertEquals(
      (await web.handle(
        new Request(`http://${ADDR}/api/upload`, {
          method: "POST",
          headers: { origin: "https://evil.test" },
          body: "x",
        }),
        IP,
      )).status,
      403,
    );
    assertEquals(calls, before, "bad Host/origin rejected before lookup");
    const signin = await web.handle(
      new Request(`http://${ADDR}/api/signin`, {
        method: "POST",
        body: JSON.stringify({ key: web.key }),
      }),
    );
    assertEquals(signin.status, 204);
    const cookie = signin.headers.get("set-cookie")?.split(";")[0] ?? "";
    assertEquals(
      await (await web.handle(req("/api/session", { cookie }))).json(),
      { signedIn: true },
    );
    const disabled = await createWeb({
      addr: ADDR,
      key: web.key,
      stateDir,
      tailscaleLogin: "off",
      tailscaleLookup: () => {
        throw new Error("disabled auth must not query");
      },
      log: () => {},
    });
    try {
      assertEquals(await (await disabled.handle(req(), IP)).json(), {
        signedIn: false,
      });
    } finally {
      disabled.close();
    }
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("default Tailscale owner is the account that owns this server's node", async () => {
  const asked: string[] = [];
  const auth = new TailscaleAuth(
    "",
    (ip) => {
      asked.push(ip);
      if (ip === SELF) return Promise.resolve(identity(LOGIN, SELF));
      if (ip === IP) return Promise.resolve(identity());
      return Promise.resolve(identity("other@example.com", ip));
    },
    Date.now,
    SELF,
  );
  assertEquals(auth.enabled, true);
  assertEquals(await auth.verdict(req(), IP), "owner");
  assertEquals(await auth.verdict(req(), "100.64.0.9"), "other");
  assertEquals(asked, [SELF, IP, "100.64.0.9"], "owner resolved once");

  for (const off of ["off", " OFF "]) {
    const disabled = new TailscaleAuth(
      off,
      () => {
        throw new Error("off must not query");
      },
      Date.now,
      SELF,
    );
    assertEquals(disabled.enabled, false);
    assertEquals(await disabled.verdict(req(), IP), "other");
  }
  const noTailnet = new TailscaleAuth(
    "",
    () => {
      throw new Error("no tailnet address, nothing to ask");
    },
    Date.now,
    "127.0.0.1",
  );
  assertEquals(noTailnet.enabled, false);
  assertEquals(await noTailnet.verdict(req(), IP), "other");
});

Deno.test("default Tailscale owner fails closed on a tagged server and retries when Tailscale is down", async () => {
  let peerCalls = 0;
  const tagged = new TailscaleAuth(
    "",
    (ip) => {
      if (ip !== SELF) peerCalls++;
      return Promise.resolve({
        Node: { Addresses: [`${SELF}/32`], Tags: ["tag:server"] },
        UserProfile: { LoginName: "tagged-devices" },
      });
    },
    Date.now,
    SELF,
  );
  assertEquals(await tagged.verdict(req(), IP), "other");
  assertEquals(peerCalls, 0);

  let now = 0, up = false, selfCalls = 0;
  const starting = new TailscaleAuth(
    "",
    (ip) => {
      if (ip === SELF) selfCalls++;
      if (!up) return Promise.resolve(null);
      return Promise.resolve(identity(LOGIN, ip));
    },
    () => now,
    SELF,
  );
  assertEquals(await starting.verdict(req(), IP), "unknown");
  assertEquals(await starting.signedIn(req(), IP), false);
  assertEquals(selfCalls, 1, "failure cooldown holds back the next lookup");
  up = true;
  now = 2_000;
  assertEquals(await starting.verdict(req(), IP), "owner");
  assertEquals(selfCalls, 2, "a failed lookup is never kept as an answer");
});

Deno.test("a failed peer lookup is unknown, not a stranger, and is not cached", async () => {
  let answer: unknown = null;
  const auth = new TailscaleAuth(LOGIN, () => Promise.resolve(answer));
  assertEquals(await auth.verdict(req(), IP), "unknown");
  answer = identity();
  assertEquals(await auth.verdict(req(), IP), "owner");
});

Deno.test("web answers 503, not 401, while Tailscale cannot say who the browser is", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "enil-tailnet-" });
  let up = false;
  const web = await createWeb({
    addr: ADDR,
    key: "test-key-0123456789abcdef",
    stateDir,
    tailscaleLookup: (ip) =>
      Promise.resolve(up ? identity(LOGIN, ip === SELF ? SELF : ip) : null),
    log: () => {},
  });
  try {
    assertEquals((await web.handle(req(), IP)).status, 503);
    assertEquals(
      (await web.handle(req("/api/file?path=storage.json"), IP)).status,
      503,
    );
    assertEquals(
      await (await web.handle(req())).json(),
      { signedIn: false },
      "no Tailscale address: the key form, as before",
    );
    up = true;
    await new Promise((r) => setTimeout(r, 2_050));
    assertEquals(await (await web.handle(req(), IP)).json(), {
      signedIn: true,
    });
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("whois separates a lasting 'cannot tell' from a daemon that is not answering yet", () => {
  const res = (r: Partial<Parameters<typeof whoisResult>[0]>) =>
    whoisResult({ ok: false, stdout: "", stderr: "", ...r });
  assertEquals(res({ spawnFailed: true, stderr: "No such file" }), WHOIS_NONE);
  assertEquals(res({ stderr: "peer not found" }), WHOIS_NOT_FOUND);
  assertEquals(res({ stderr: "no match for IP:port" }), WHOIS_NOT_FOUND);
  assertEquals(res({ stderr: "Access denied: local API" }), WHOIS_NONE);
  assertEquals(res({ ok: true, stdout: "not json" }), WHOIS_NONE);
  assertEquals(res({ timedOut: true, stderr: "timed out after 2000ms" }), null);
  assertEquals(
    res({
      stderr:
        "failed to connect to local tailscaled; it doesn't appear to be running",
    }),
    null,
  );
  assertEquals(res({ ok: true, stdout: '{"Node":{}}' }), { Node: {} });
});

Deno.test("a host without a usable Tailscale CLI falls back to the key, logs it once, and an unknown peer is a stranger", async () => {
  const lines: string[] = [];
  const noCli = new TailscaleAuth(
    "",
    () => Promise.resolve(WHOIS_NONE),
    Date.now,
    SELF,
    (line) => lines.push(line),
  );
  assertEquals(await noCli.verdict(req(), IP), "other");
  assertEquals(await noCli.verdict(req(), "100.64.0.3"), "other");
  assertEquals(lines.length, 1);
  assertEquals(lines[0].includes("tailscale CLI unavailable"), true);

  const named = new TailscaleAuth(
    LOGIN,
    (ip) => Promise.resolve(ip === IP ? WHOIS_NONE : identity(LOGIN, ip)),
  );
  assertEquals(await named.verdict(req(), IP), "other");

  const stateDir = await Deno.makeTempDir({ prefix: "enil-tailnet-" });
  const web = await createWeb({
    addr: ADDR,
    key: "test-key-0123456789abcdef",
    stateDir,
    tailscaleLookup: () => Promise.resolve(WHOIS_NONE),
    log: () => {},
  });
  try {
    const response = await web.handle(req(), IP);
    assertEquals(response.status, 200);
    assertEquals(await response.json(), { signedIn: false });
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("a netmap without this daemon's own node waits instead of turning keyless sign-in off", async () => {
  const lines: string[] = [];
  let clock = 1_000_000;
  let netmapLoaded = false;
  const auth = new TailscaleAuth(
    "",
    (ip) =>
      Promise.resolve(
        !netmapLoaded || ip === "100.64.0.9"
          ? WHOIS_NOT_FOUND
          : identity(LOGIN, ip),
      ),
    () => clock,
    SELF,
    (line) => lines.push(line),
  );
  // Tailscale stopped or still starting: not a sign-out.
  assertEquals(await auth.verdict(req(), IP), "unknown");
  netmapLoaded = true;
  clock += 2_001;
  // Recovers after the short cooldown, not after the no-owner TTL.
  assertEquals(await auth.verdict(req(), IP), "owner");
  // An address the netmap does not know is still a stranger.
  assertEquals(await auth.verdict(req(), "100.64.0.9"), "other");
  assertEquals(lines, [
    "[web] tailscale keyless sign-in: waiting for the local Tailscale daemon",
    `[web] tailscale keyless sign-in: owner ${LOGIN}`,
  ]);
});

Deno.test("the effective keyless owner is logged once when it resolves", async () => {
  const lines: string[] = [];
  const auth = new TailscaleAuth(
    "",
    (ip) => Promise.resolve(identity(LOGIN, ip)),
    Date.now,
    SELF,
    (line) => lines.push(line),
  );
  assertEquals(await auth.verdict(req(), IP), "owner");
  assertEquals(await auth.verdict(req(), "100.64.0.3"), "owner");
  assertEquals(lines, [`[web] tailscale keyless sign-in: owner ${LOGIN}`]);
});
