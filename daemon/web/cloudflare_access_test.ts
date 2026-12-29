import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  type AccessVerdict,
  CloudflareAccess,
  parseAccessConfig,
} from "./cloudflare-access.ts";
import { base64urlEncode } from "./push-crypto.ts";
import type { McpFiles } from "./mcp.ts";
import { createWeb } from "./server.ts";
import { withHeifSlot } from "./transcode.ts";

const TEAM = "example-team";
const AUD = "a".repeat(64);
const ISSUER = `https://${TEAM}.cloudflareaccess.com`;
const KEY = "test-key-0123456789abcdef";
const LOCAL = "127.0.0.1:3440";
const PUBLIC_HOST = "line.example.com";
const PUBLIC_ORIGIN = `https://${PUBLIC_HOST}`;
const ALGORITHM = {
  name: "RSASSA-PKCS1-v1_5",
  hash: "SHA-256",
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
};

const signer = await crypto.subtle.generateKey(ALGORITHM, true, [
  "sign",
  "verify",
]);
const stranger = await crypto.subtle.generateKey(ALGORITHM, true, [
  "sign",
  "verify",
]);
const publicJwk = await crypto.subtle.exportKey("jwk", signer.publicKey);

const encode = (value: unknown) =>
  base64urlEncode(new TextEncoder().encode(JSON.stringify(value)));

async function token(
  claims: Record<string, unknown> = {},
  header: Record<string, unknown> = {},
  key = signer.privateKey,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const signed = `${encode({ alg: "RS256", kid: "k1", ...header })}.${
    encode({
      iss: ISSUER,
      aud: [AUD],
      email: "owner@example.com",
      sub: "user-1",
      iat: now,
      nbf: now,
      exp: now + 3600,
      ...claims,
    })
  }`;
  const signature = await crypto.subtle.sign(
    ALGORITHM.name,
    key,
    new TextEncoder().encode(signed),
  );
  return `${signed}.${base64urlEncode(new Uint8Array(signature))}`;
}

const withToken = (jwt: string) =>
  new Request(`http://${PUBLIC_HOST}/api/session`, {
    headers: { "cf-access-jwt-assertion": jwt },
  });

function certs(kids = ["k1"]) {
  const state = {
    calls: 0,
    up: true,
    hang: false,
    kids,
    urls: [] as string[],
    redirects: [] as (RequestRedirect | undefined)[],
  };
  const fetchKeys: typeof fetch = (input, init) => {
    state.calls++;
    state.urls.push(String(input));
    state.redirects.push(init?.redirect);
    if (state.hang) return new Promise(() => {});
    if (!state.up) {
      return Promise.resolve(new Response(null, { status: 502 }));
    }
    const keys = state.kids.map((kid) => ({ ...publicJwk, kid }));
    return Promise.resolve(Response.json({ keys }));
  };
  return { state, fetchKeys };
}

function verifier(fetchKeys: typeof fetch, now?: () => number) {
  const config = parseAccessConfig(TEAM, AUD);
  assert(config);
  const logs: string[] = [];
  return {
    access: new CloudflareAccess(
      config,
      (line) => logs.push(line),
      fetchKeys,
      now,
    ),
    logs,
  };
}

async function inTenSeconds(run: Promise<void>) {
  const late = Promise.withResolvers<never>();
  const timer = setTimeout(() => late.reject(new Error("timed out")), 10_000);
  try {
    await Promise.race([run, late.promise]);
  } finally {
    clearTimeout(timer);
  }
}

Deno.test("parseAccessConfig needs a bare team name and a full AUD tag", () => {
  assertEquals(parseAccessConfig(` ${TEAM.toUpperCase()} `, AUD), {
    issuer: ISSUER,
    auds: [AUD],
  });
  assertEquals(parseAccessConfig(TEAM, `${AUD}, ${"B".repeat(64)}`), {
    issuer: ISSUER,
    auds: [AUD, "b".repeat(64)],
  });
  for (
    const [team, aud] of [
      [undefined, AUD],
      [TEAM, undefined],
      ["", AUD],
      [TEAM, ""],
      [`${TEAM}.cloudflareaccess.com`, AUD],
      ["evil.example/", AUD],
      ["-team", AUD],
      [TEAM, "abc"],
      [TEAM, "g".repeat(64)],
      [TEAM, `${AUD},`],
      [TEAM, `${AUD},abc`],
    ]
  ) assertEquals(parseAccessConfig(team, aud), null, `${team} ${aud}`);
});

Deno.test("only a current user token signed for this application gets in", async () => {
  const { state, fetchKeys } = certs();
  const { access } = verifier(fetchKeys);
  const now = Math.floor(Date.now() / 1000);
  const good = await token();
  assertEquals(await access.verdict(withToken(good)), "in");
  assertEquals(state.urls, [`${ISSUER}/cdn-cgi/access/certs`]);
  assertEquals(state.redirects, ["error"]);

  const [head, , signature] = good.split(".");
  const refused: Record<string, string> = {
    "not a token": "x.y.z",
    "two parts": "a.b",
    "another key": await token({}, {}, stranger.privateKey),
    "swapped claims": `${head}.${
      encode({
        iss: ISSUER,
        aud: [AUD],
        email: "other@example.com",
        nbf: now,
        exp: now + 3600,
      })
    }.${signature}`,
    "alg none": await token({}, { alg: "none" }),
    "alg HS256": await token({}, { alg: "HS256" }),
    "no kid": await token({}, { kid: undefined }),
    "another application": await token({ aud: ["b".repeat(64)] }),
    "aud as text": await token({ aud: AUD }),
    "another team": await token({ iss: "https://evil.cloudflareaccess.com" }),
    "expired": await token({ exp: now - 120 }),
    "no expiry": await token({ exp: undefined }),
    "not yet valid": await token({ nbf: now + 120 }),
    "service token": await token({ email: undefined, common_name: "x.access" }),
    "empty email": await token({ email: "" }),
  };
  for (const [name, jwt] of Object.entries(refused)) {
    assertEquals(await access.verdict(withToken(jwt)), "out", name);
  }
  assertEquals(
    await access.verdict(
      new Request(`http://${PUBLIC_HOST}/`, {
        headers: {
          cookie: `CF_Authorization=${good}`,
          "cf-access-authenticated-user-email": "owner@example.com",
        },
      }),
    ),
    "out",
    "only the signed header counts",
  );
});

Deno.test("signing keys are shared, refreshed, rotated and never guessed", async () => {
  const start = Date.now();
  let now = start;
  const { state, fetchKeys } = certs();
  const { access, logs } = verifier(fetchKeys, () => now);
  const ask = async (kid = "k1"): Promise<AccessVerdict> =>
    await access.verdict(
      withToken(await token({ exp: start / 1000 + 86400 }, { kid })),
    );

  state.up = false;
  assertEquals(await Promise.all([ask(), ask()]), ["unknown", "unknown"]);
  assertEquals(state.calls, 1, "one lookup for concurrent requests");
  now += 5_000;
  assertEquals(await ask(), "unknown");
  assertEquals(state.calls, 2);
  assertEquals(logs.length, 1, "an outage is logged once");

  state.up = true;
  now += 5_000;
  assertEquals(await ask(), "in");
  assertEquals(await ask("k2"), "out", "an unknown key does not refetch yet");
  assertEquals(state.calls, 3);
  state.kids = ["k1", "k2"];
  now += 30_000;
  assertEquals(await ask("k2"), "in", "a rotated key is picked up");
  assertEquals(state.calls, 4);

  state.up = false;
  now += 60 * 60 * 1000;
  assertEquals(await ask("k1"), "in", "an outage keeps the keys it has");
  assertEquals(state.calls, 5);
  assertEquals(await ask("k3"), "unknown");
  assertEquals(await Promise.all([ask("k3"), ask("k1")]), ["unknown", "in"]);

  state.up = true;
  state.kids = ["k2"];
  now += 5_000;
  assertEquals(await ask("k1"), "in", "a held key never waits for a refresh");
  assertEquals(await ask("k3"), "out");
  assertEquals(await ask("k1"), "out", "a retired key stops working");
  assertEquals(state.calls, 6);

  state.hang = true;
  now += 60 * 60 * 1000;
  assertEquals(await ask("k2"), "in", "a stalled refresh delays nobody");
  assertEquals(await ask("k2"), "in");
  assertEquals(state.calls, 7);
});

async function withWeb(
  extra: Partial<Parameters<typeof createWeb>[0]>,
  run: (
    web: Awaited<ReturnType<typeof createWeb>>,
    logs: string[],
    stateDir: string,
  ) => Promise<void>,
) {
  const stateDir = await Deno.makeTempDir({ prefix: "enil-web-access-" });
  const logs: string[] = [];
  const web = await createWeb({
    addr: LOCAL,
    key: KEY,
    stateDir,
    https: false,
    publicOrigin: PUBLIC_ORIGIN,
    accessTeam: TEAM,
    accessAud: AUD,
    log: (line) => logs.push(line),
    ...extra,
  });
  try {
    await run(web, logs, stateDir);
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
}

function request(
  host: string,
  path: string,
  headers: Record<string, string>,
  method = "GET",
): Request {
  return new Request(`http://${host}${path}`, {
    method,
    headers: { host, ...headers },
  });
}

Deno.test("a verified Access user needs no web key, on the public origin only", async () => {
  const { fetchKeys } = certs();
  const jwt = { "cf-access-jwt-assertion": await token() };
  await withWeb({ accessFetch: fetchKeys }, async (web, logs) => {
    assert(logs.includes("[web] cloudflare access sign-in: on"));
    const session = await web.handle(
      request(PUBLIC_HOST, "/api/session", jwt),
    );
    assertEquals(await session.json(), { signedIn: true });
    assertEquals(session.headers.has("set-cookie"), false);
    const ws = (headers: Record<string, string>) =>
      web.handle(request(PUBLIC_HOST, "/api/ws", headers));
    assertEquals((await ws({ ...jwt, origin: PUBLIC_ORIGIN })).status, 400);
    assertEquals(
      (await ws({ ...jwt, origin: "https://evil.example" })).status,
      403,
    );
    assertEquals((await ws({ origin: PUBLIC_ORIGIN })).status, 401);
    assertEquals(
      (await web.handle(
        request(PUBLIC_HOST, "/api/signout", {
          ...jwt,
          origin: "https://evil.example",
        }, "POST"),
      )).status,
      403,
    );
    const own = await web.handle(request(LOCAL, "/api/session", jwt));
    assertEquals(await own.json(), { signedIn: false });
    const httpsHost = "box.example.ts.net:3441";
    for (const path of ["/api/session", "/api/ws", "/api/profiles"]) {
      const res = await web.handle(
        new Request(`https://${httpsHost}${path}`, {
          headers: { host: httpsHost, ...jwt },
        }),
        undefined,
        httpsHost,
      );
      if (path === "/api/session") {
        assertEquals(await res.json(), { signedIn: false });
      } else assertEquals(res.status, 401, path);
    }
    const forged = await web.handle(
      request(PUBLIC_HOST, "/api/session", {
        "cf-access-jwt-assertion": await token({}, {}, stranger.privateKey),
      }),
    );
    assertEquals(await forged.json(), { signedIn: false });
    const signin = await web.handle(
      new Request(`http://${PUBLIC_HOST}/api/signin`, {
        method: "POST",
        headers: { host: PUBLIC_HOST, origin: PUBLIC_ORIGIN },
        body: JSON.stringify({ key: KEY }),
      }),
    );
    assertEquals(signin.status, 204, "the web key still works");
  });
});

Deno.test("a token for any listed application signs in, and one for another does not", async () => {
  const { fetchKeys } = certs();
  const other = "b".repeat(64);
  await withWeb(
    { accessFetch: fetchKeys, accessAud: `${AUD},${other}` },
    async (web) => {
      for (
        const [aud, signedIn] of [[AUD, true], [other, true], [
          "c".repeat(64),
          false,
        ]] as const
      ) {
        const res = await web.handle(
          request(PUBLIC_HOST, "/api/session", {
            "cf-access-jwt-assertion": await token({ aud: [aud] }),
          }),
        );
        assertEquals(await res.json(), { signedIn }, aud);
      }
    },
  );
});

Deno.test("/mcp answers whoever Access signed in, and nobody else", async () => {
  const { state, fetchKeys } = certs();
  const jwt = { "cf-access-jwt-assertion": await token() };
  const seen: unknown[] = [];
  const mcp = {
    protocolVersions: ["2025-11-25"],
    handle: (message: Record<string, unknown>) => {
      seen.push(message.method);
      return Promise.resolve({ jsonrpc: "2.0", id: message.id, result: {} });
    },
  };
  const post = (
    headers: Record<string, string>,
    body: unknown = { jsonrpc: "2.0", id: 1, method: "ping" },
  ) =>
    new Request(`http://${PUBLIC_HOST}/mcp`, {
      method: "POST",
      headers: {
        host: PUBLIC_HOST,
        "content-type": "application/json",
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  await withWeb({ accessFetch: fetchKeys, mcp }, async (web) => {
    const code = async (req: Request) => {
      const res = await web.handle(req);
      await res.body?.cancel();
      return res.status;
    };
    const ok = await web.handle(
      post({ ...jwt, "mcp-protocol-version": "2025-11-25" }),
    );
    assertEquals(ok.status, 200);
    assert(ok.headers.get("content-type")?.startsWith("application/json"));
    assertEquals(await ok.json(), { jsonrpc: "2.0", id: 1, result: {} });
    assertEquals(await code(post({ ...jwt, origin: PUBLIC_ORIGIN })), 200);
    assertEquals(seen.length, 2);

    assertEquals(await code(post({})), 401);
    const evil = { ...jwt, origin: "https://evil.example" };
    assertEquals(await code(post(evil)), 403);
    assertEquals(
      await code(post({ ...jwt, "content-type": "text/plain" })),
      415,
    );
    assertEquals(
      await code(post({ ...jwt, "mcp-protocol-version": "1999-01-01" })),
      400,
    );
    assertEquals(await code(post(jwt, "{")), 400);
    assertEquals(await code(post(jwt, [])), 400);
    assertEquals(await code(post(jwt, { id: 1, method: "ping" })), 400);
    assertEquals(await code(post(jwt, `"${"x".repeat(262_144)}"`)), 413);
    assertEquals(
      await code(post(jwt, { jsonrpc: "2.0", method: "tools/call" })),
      202,
    );
    assertEquals(
      await code(post(jwt, { jsonrpc: "2.0", id: 1, result: {} })),
      202,
    );
    assertEquals(await code(request(PUBLIC_HOST, "/mcp", jwt)), 405);
    assertEquals(await code(request(PUBLIC_HOST, "/mcp", jwt, "DELETE")), 405);
    assertEquals(seen.length, 2, "no refused request reached the handler");
  });
  await withWeb({ accessFetch: fetchKeys }, async (web) => {
    assertEquals((await web.handle(post(jwt))).status, 404);
  });
  state.up = false;
  await withWeb({ accessFetch: fetchKeys, mcp }, async (web) => {
    assertEquals((await web.handle(post(jwt))).status, 503);
  });
});

Deno.test("the page learns how an agent signs in only when /mcp has a client", async () => {
  const { fetchKeys } = certs();
  const jwt = { "cf-access-jwt-assertion": await token() };
  const mcp = {
    protocolVersions: ["2025-11-25"],
    handle: () => Promise.resolve(null),
  };
  const ask = (headers: Record<string, string>) =>
    request(PUBLIC_HOST, "/api/agent", headers);
  const connectOff = (cause: string) =>
    `[web] connect an AI: off (missing or invalid: ${cause})`;
  const on = { accessFetch: fetchKeys, mcp, mcpClientId: " client-1 " };
  await withWeb(on, async (web, logs) => {
    const res = await web.handle(ask(jwt));
    assertEquals(await res.json(), {
      agent: {
        url: `${PUBLIC_ORIGIN}/mcp`,
        clientId: "client-1",
        authorizeUrl: `${ISSUER}/cdn-cgi/access/oauth/authorization`,
        tokenUrl: `${ISSUER}/cdn-cgi/access/oauth/token`,
      },
    });
    assertEquals((await web.handle(ask({}))).status, 401);
    assertEquals(
      (await web.handle(ask({ ...jwt, "sec-fetch-site": "cross-site" })))
        .status,
      403,
    );
    assertEquals(logs.some((line) => line.includes("connect an AI")), false);
  });
  for (
    const [off, cause] of [
      [{ mcpClientId: undefined }, null],
      [{ mcpClientId: "two words" }, "ENIL_WEB_MCP_CLIENT_ID"],
      [{ mcp: undefined }, "/mcp"],
    ] as const
  ) {
    await withWeb({ ...on, ...off }, async (web, logs) => {
      const res = await web.handle(ask(jwt));
      assertEquals(await res.json(), { agent: null });
      assertEquals(
        logs.filter((line) => line.includes("connect an AI")),
        cause ? [connectOff(cause)] : [],
      );
    });
  }
  await withWeb({ ...on, accessTeam: undefined }, async (web, logs) => {
    assertEquals((await web.handle(ask(jwt))).status, 401);
    assert(
      logs.includes(
        connectOff("ENIL_WEB_ACCESS_TEAM with ENIL_WEB_ACCESS_AUD"),
      ),
    );
  });
  await withWeb({
    ...on,
    publicOrigin: undefined,
    mcp: undefined,
    mcpClientId: "two words",
  }, (_web, logs) => {
    assert(
      logs.includes(
        connectOff("ENIL_WEB_PUBLIC_ORIGIN, /mcp, ENIL_WEB_MCP_CLIENT_ID"),
      ),
    );
    return Promise.resolve();
  });
});

Deno.test("/mcp refuses the 33rd request at once and recovers afterwards", async () => {
  const { fetchKeys } = certs();
  const headers = {
    host: PUBLIC_HOST,
    "content-type": "application/json",
    "cf-access-jwt-assertion": await token(),
  };
  const gate = Promise.withResolvers<void>();
  const mcp = {
    protocolVersions: [],
    handle: async (message: Record<string, unknown>) => {
      await gate.promise;
      return { jsonrpc: "2.0", id: message.id, result: {} };
    },
  };
  await withWeb({ accessFetch: fetchKeys, mcp }, async (web) => {
    const post = async () => {
      const res = await web.handle(
        new Request(`http://${PUBLIC_HOST}/mcp`, {
          method: "POST",
          headers,
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
        }),
      );
      await res.body?.cancel();
      return res.status;
    };
    const requests = Array.from({ length: 33 }, post);
    assertEquals(await Promise.race(requests), 503);
    gate.resolve();
    const codes = await Promise.all(requests);
    assertEquals(codes.filter((code) => code === 200).length, 32);
    assertEquals(await post(), 200);
  });
});

Deno.test("/mcp takes files up to 8 MB, four at a time, and keeps them inside media", async () => {
  const { fetchKeys } = certs();
  const headers = {
    host: PUBLIC_HOST,
    "content-type": "application/json",
    "cf-access-jwt-assertion": await token(),
  };
  const gate = Promise.withResolvers<void>();
  let files: McpFiles | undefined;
  const mcp = {
    protocolVersions: [],
    handle: async (message: Record<string, unknown>, given: McpFiles) => {
      files = given;
      await gate.promise;
      return { jsonrpc: "2.0", id: message.id, result: {} };
    },
  };
  await withWeb({ accessFetch: fetchKeys, mcp }, async (web, _logs, dir) => {
    const post = async (size: number, declared = true) => {
      const body = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "x".repeat(size),
      });
      const res = await web.handle(
        new Request(`http://${PUBLIC_HOST}/mcp`, {
          method: "POST",
          headers: declared
            ? { ...headers, "content-length": String(body.length) }
            : headers,
          body,
        }),
      );
      await res.body?.cancel();
      return res.status;
    };
    assertEquals(await post(8 * 1024 * 1024), 413);
    assertEquals(await post(300_000, false), 413);
    const large = Array.from({ length: 5 }, () => post(300_000));
    assertEquals(await Promise.race(large), 503);
    const small = post(10);
    gate.resolve();
    assertEquals(await small, 200);
    assertEquals((await Promise.all(large)).sort(), [200, 200, 200, 200, 503]);
    assertEquals(await post(300_000), 200);

    assert(files);
    const { read, send } = files;
    let stored = "";
    const reply = await send(
      "default",
      "../名單.csv",
      new TextEncoder().encode("a,b"),
      async (path) => {
        stored = path;
        assertEquals(await Deno.readTextFile(path), "a,b");
        return "sent";
      },
    );
    assertEquals(reply, "sent");
    assert(stored.startsWith(await Deno.realPath(`${dir}/media/web-uploads`)));
    assert(stored.endsWith("名單.csv"));
    await assertRejects(() => Deno.stat(stored), Deno.errors.NotFound);
    for (
      const [error, kept] of [
        [new Deno.errors.ConnectionRefused("offline"), false],
        [new Deno.errors.NotFound("no socket"), false],
        [new Error("no reply"), true],
      ] as const
    ) {
      await assertRejects(
        () =>
          send("default", "a.txt", new Uint8Array(1), (path) => {
            stored = path;
            return Promise.reject(error);
          }),
        Error,
        error.message,
      );
      const left = await Deno.stat(stored).then(() => true, () => false);
      assertEquals(left, kept, error.message);
    }
    await assertRejects(
      () => send("nobody", "a", new Uint8Array(1), () => Promise.resolve()),
      Error,
      'Profile "nobody" is not available',
    );

    await Deno.writeTextFile(`${dir}/storage.json`, "{}");
    await Deno.writeTextFile(`${dir}/media/note.txt`, "hi");
    await Deno.symlink(`${dir}/storage.json`, `${dir}/media/link`);
    assertEquals(
      new TextDecoder().decode(
        (await read("default", `${dir}/media/note.txt`)).bytes,
      ),
      "hi",
    );
    for (
      const path of [`${dir}/storage.json`, `${dir}/media/link`, "/etc/passwd"]
    ) {
      await assertRejects(
        () => read("default", path),
        Error,
        "could not read the file",
      );
    }
  });
});

Deno.test("/mcp builds four file replies at a time and lets the rest wait", async () => {
  const { fetchKeys } = certs();
  const headers = {
    host: PUBLIC_HOST,
    "content-type": "application/json",
    "cf-access-jwt-assertion": await token(),
  };
  const gate = Promise.withResolvers<void>();
  let dir = "", read = 0;
  const mcp = {
    protocolVersions: [],
    handle: async (message: Record<string, unknown>, files: McpFiles) => {
      await files.read("default", `${dir}/media/note.txt`);
      read++;
      await gate.promise;
      return { jsonrpc: "2.0", id: message.id, result: {} };
    },
  };
  const run = withWeb(
    { accessFetch: fetchKeys, mcp },
    async (web, _logs, state) => {
      dir = state;
      await Deno.writeTextFile(`${dir}/media/note.txt`, "hi");
      const replies = Array.from({ length: 6 }, async () => {
        const res = await web.handle(
          new Request(`http://${PUBLIC_HOST}/mcp`, {
            method: "POST",
            headers,
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
          }),
        );
        await res.body?.cancel();
        return res.status;
      });
      for (let i = 0; i < 200 && read < 4; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
      assertEquals(read, 4);
      gate.resolve();
      assertEquals(await Promise.all(replies), [200, 200, 200, 200, 200, 200]);
      assertEquals(read, 6);
    },
  );
  await inTenSeconds(run);
});

Deno.test("/mcp frees a file place when the reader leaves or the tool fails, and one request needs only one", async () => {
  const { fetchKeys } = certs();
  const headers = {
    host: PUBLIC_HOST,
    "content-type": "application/json",
    "cf-access-jwt-assertion": await token(),
  };
  let dir = "";
  const gate = Promise.withResolvers<void>();
  const log: string[] = [];
  const mcp = {
    protocolVersions: [],
    handle: async (message: Record<string, unknown>, files: McpFiles) => {
      const method = String(message.method);
      const note = `${dir}/media/note.txt`;
      try {
        await Promise.all([
          files.read("default", note),
          files.read("default", note),
        ]);
        await files.read("default", note);
      } catch (error) {
        log.push(`${method} ${(error as Error).name}`);
        throw error;
      }
      log.push(`${method} read`);
      if (method === "hold") await gate.promise;
      if (method === "fail") throw new Error("tool failed");
      return { jsonrpc: "2.0", id: message.id, result: {} };
    },
  };
  const run = withWeb(
    { accessFetch: fetchKeys, mcp },
    async (web, _logs, state) => {
      dir = state;
      await Deno.writeTextFile(`${dir}/media/note.txt`, "hi");
      const post = async (method: string, signal?: AbortSignal) => {
        const res = await web.handle(
          new Request(`http://${PUBLIC_HOST}/mcp`, {
            method: "POST",
            headers,
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }),
            signal,
          }),
        );
        await res.body?.cancel();
        return res.status;
      };
      const logged = async (count: number) => {
        while (log.length < count) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        return log.splice(0);
      };
      const four = (method: string) =>
        Array.from({ length: 4 }, () => post(method).catch(() => 500));

      await Promise.all(four("fail"));
      assertEquals(await logged(4), Array(4).fill("fail read"));

      const held = four("hold");
      assertEquals(await logged(4), Array(4).fill("hold read"));
      const gone = new AbortController();
      const left = post("left", gone.signal).catch(() => 500);
      const next = post("next");
      await new Promise((resolve) => setTimeout(resolve, 50));
      assertEquals(log, []);
      gone.abort();
      await left;
      assertEquals(await logged(1), ["left AbortError"]);
      gate.resolve();
      assertEquals(await Promise.all(held), [200, 200, 200, 200]);
      assertEquals(await next, 200);
      assertEquals(log, ["next read"]);
    },
  );
  await inTenSeconds(run);
});

Deno.test("/mcp stops waiting for a picture conversion when the reader leaves", async () => {
  const { fetchKeys } = certs();
  const headers = {
    host: PUBLIC_HOST,
    "content-type": "application/json",
    "cf-access-jwt-assertion": await token(),
  };
  const release = Promise.withResolvers<void>();
  const busy = [1, 2].map(() => withHeifSlot(() => release.promise));
  const failed = Promise.withResolvers<string>();
  const reading = Promise.withResolvers<void>();
  let dir = "";
  const mcp = {
    protocolVersions: [],
    handle: async (message: Record<string, unknown>, files: McpFiles) => {
      try {
        reading.resolve();
        await files.read("default", `${dir}/media/large.png`);
      } catch (error) {
        failed.resolve((error as Error).name);
        throw error;
      }
      failed.resolve("read");
      return { jsonrpc: "2.0", id: message.id, result: {} };
    },
  };
  const run = withWeb(
    { accessFetch: fetchKeys, mcp },
    async (web, _logs, state) => {
      dir = state;
      const png = new Uint8Array(2 * 1024 * 1024);
      png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      await Deno.writeFile(`${dir}/media/large.png`, png);
      const gone = new AbortController();
      const reply = web.handle(
        new Request(`http://${PUBLIC_HOST}/mcp`, {
          method: "POST",
          headers,
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
          signal: gone.signal,
        }),
      ).then((res) => res.body?.cancel(), () => {});
      await reading.promise;
      await new Promise((resolve) => setTimeout(resolve, 50));
      gone.abort();
      assertEquals(await failed.promise, "AbortError");
      await reply;
    },
  );
  try {
    await inTenSeconds(run);
  } finally {
    release.resolve();
    await Promise.all(busy);
  }
});

Deno.test("web answers 503, not the key form, while Cloudflare's keys are unavailable", async () => {
  const { state, fetchKeys } = certs();
  state.up = false;
  const jwt = { "cf-access-jwt-assertion": await token() };
  await withWeb({ accessFetch: fetchKeys }, async (web) => {
    for (const path of ["/api/session", "/api/ws"]) {
      const res = await web.handle(request(PUBLIC_HOST, path, jwt));
      assertEquals(res.status, 503, path);
    }
  });
});

Deno.test("incomplete Access settings leave the web key required", async () => {
  const jwt = { "cf-access-jwt-assertion": await token() };
  const never: typeof fetch = () => {
    throw new Error("must not fetch keys");
  };
  for (
    const extra of [
      { accessTeam: undefined },
      { accessAud: undefined },
      { accessAud: "short" },
    ]
  ) {
    await withWeb({ ...extra, accessFetch: never }, async (web, logs) => {
      assert(
        logs.some((line) => line.includes("cloudflare access sign-in: off")),
      );
      const res = await web.handle(request(PUBLIC_HOST, "/api/session", jwt));
      assertEquals(await res.json(), { signedIn: false });
    });
  }
  await withWeb(
    { publicOrigin: undefined, accessFetch: never },
    async (web, logs) => {
      assert(
        logs.some((line) => line.includes("cloudflare access sign-in: off")),
      );
      const res = await web.handle(request(LOCAL, "/api/session", jwt));
      assertEquals(await res.json(), { signedIn: false });
    },
  );
});
