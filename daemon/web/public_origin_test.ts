import { assert, assertEquals } from "@std/assert";
import { base64urlDecode, base64urlEncode } from "./push-crypto.ts";
import { createWeb, parsePublicOrigin } from "./server.ts";

const KEY = "test-key-0123456789abcdef";
const LOCAL = "127.0.0.1:3440";
const PUBLIC_HOST = "line.example.com";
const PUBLIC_ORIGIN = `https://${PUBLIC_HOST}`;

type Options = Parameters<typeof createWeb>[0];

async function fixture(extra: Partial<Options> = {}) {
  const stateDir = await Deno.makeTempDir({ prefix: "enil-web-public-" });
  await Deno.mkdir(`${stateDir}/media`, { recursive: true });
  await Deno.writeTextFile(
    `${stateDir}/state.json`,
    JSON.stringify({ login: { status: "ok" }, chats: [] }),
  );
  const logs: string[] = [];
  const web = await createWeb({
    addr: LOCAL,
    key: KEY,
    stateDir,
    https: false,
    log: (line) => logs.push(line),
    ...extra,
  });
  return { stateDir, web, logs };
}

/**
 * What a tunnel hands the daemon: TLS ended upstream, so the request URL is
 * plain HTTP on the public name, while the browser's Origin stays https.
 */
function tunneled(
  path: string,
  init: RequestInit = {},
  host = PUBLIC_HOST,
): Request {
  const headers = new Headers(init.headers);
  if (!headers.has("host")) headers.set("host", host);
  return new Request(`http://${host}${path}`, { ...init, headers });
}

function local(path: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  if (!headers.has("host")) headers.set("host", LOCAL);
  return new Request(`http://${LOCAL}${path}`, { ...init, headers });
}

async function publicCookie(
  web: Awaited<ReturnType<typeof createWeb>>,
): Promise<string> {
  const res = await web.handle(tunneled("/api/signin", {
    method: "POST",
    headers: { origin: PUBLIC_ORIGIN },
    body: JSON.stringify({ key: KEY }),
  }));
  assertEquals(res.status, 204);
  return (res.headers.get("set-cookie") ?? "").split(";")[0];
}

Deno.test("parsePublicOrigin accepts only a bare https origin", () => {
  assertEquals(parsePublicOrigin("https://line.example.com"), {
    origin: "https://line.example.com",
    host: "line.example.com",
  });
  assertEquals(parsePublicOrigin(" https://LINE.example.com:443/ "), {
    origin: "https://line.example.com",
    host: "line.example.com",
  });
  assertEquals(parsePublicOrigin("https://line.example.com:8443"), {
    origin: "https://line.example.com:8443",
    host: "line.example.com:8443",
  });
  // An IPv4-mapped literal folds to the IPv4 host an incoming Host folds to.
  assertEquals(parsePublicOrigin("https://[::ffff:127.0.0.1]:3440"), {
    origin: "https://127.0.0.1:3440",
    host: "127.0.0.1:3440",
  });
  for (
    const bad of [
      undefined,
      "",
      "line.example.com",
      "https://line.example.com/.",
      "https://line.example.com/a/..",
      "https://line.example.com\\x",
      "https://@line.example.com",
      "https://line.example.com:0",
      "https://line.example.com //x",
      "http://line.example.com",
      "https://line.example.com/app",
      "https://line.example.com/?x=1",
      "https://line.example.com/#x",
      "https://user@line.example.com",
      "https://user:pw@line.example.com",
      "wss://line.example.com",
      "https://",
    ]
  ) {
    assertEquals(parsePublicOrigin(bad), null, String(bad));
  }
});

Deno.test("without a public origin the public Host and Origin are refused", async () => {
  const { stateDir, web } = await fixture();
  try {
    const page = await web.handle(tunneled("/"));
    assertEquals(page.status, 421);
    const signin = await web.handle(tunneled("/api/signin", {
      method: "POST",
      headers: { origin: PUBLIC_ORIGIN },
      body: JSON.stringify({ key: KEY }),
    }));
    assertEquals(signin.status, 421);
    // The listener's own address keeps today's rule for a foreign Origin.
    const foreign = await web.handle(local("/api/signin", {
      method: "POST",
      headers: { origin: PUBLIC_ORIGIN },
      body: JSON.stringify({ key: KEY }),
    }));
    assertEquals(foreign.status, 403);
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("a public origin serves the page, signs in with a Secure cookie and passes the socket check", async () => {
  const { stateDir, web, logs } = await fixture({
    publicOrigin: PUBLIC_ORIGIN,
  });
  try {
    assert(
      logs.some((line) =>
        line.includes(`[web] public origin: ${PUBLIC_ORIGIN}`)
      ),
    );
    const page = await web.handle(tunneled("/"));
    assertEquals(page.status, 200);
    await page.body?.cancel();
    // An explicit default port is the same host.
    const withPort = await web.handle(
      tunneled("/", {}, `${PUBLIC_HOST}:443`),
    );
    assertEquals(withPort.status, 200);
    await withPort.body?.cancel();

    const signin = await web.handle(tunneled("/api/signin", {
      method: "POST",
      headers: { origin: PUBLIC_ORIGIN },
      body: JSON.stringify({ key: KEY }),
    }));
    assertEquals(signin.status, 204);
    const setCookie = signin.headers.get("set-cookie") ?? "";
    assert(setCookie.includes("; Secure;"), setCookie);
    assert(setCookie.includes("HttpOnly") && setCookie.includes("SameSite"));
    const cookie = setCookie.split(";")[0];

    const session = await web.handle(
      tunneled("/api/session", { headers: { cookie } }),
    );
    assertEquals(await session.json(), { signedIn: true });

    // 400 means the Host, Origin and sign-in checks passed and only the
    // upgrade header is missing; a real handshake is covered on the wire below.
    const ws = await web.handle(
      tunneled("/api/ws", { headers: { cookie, origin: PUBLIC_ORIGIN } }),
    );
    assertEquals(ws.status, 400);

    const link = await web.handle(tunneled(`/?key=${KEY}`));
    assertEquals(link.status, 303);
    assert((link.headers.get("set-cookie") ?? "").includes("; Secure;"));

    const signout = await web.handle(tunneled("/api/signout", {
      method: "POST",
      headers: { cookie, origin: PUBLIC_ORIGIN },
    }));
    assertEquals(signout.status, 204);
    assert((signout.headers.get("set-cookie") ?? "").includes("; Secure;"));
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("a public origin does not widen which hosts or origins are accepted", async () => {
  const { stateDir, web } = await fixture({ publicOrigin: PUBLIC_ORIGIN });
  try {
    const cookie = await publicCookie(web);
    for (
      const host of [
        "evil.example",
        `${PUBLIC_HOST}:8443`,
        `${PUBLIC_HOST}:80`,
        `sub.${PUBLIC_HOST}`,
        "localhost:3440",
      ]
    ) {
      for (const path of ["/", "/api/session", "/api/ws"]) {
        const res = await web.handle(
          tunneled(
            path,
            { headers: { cookie, origin: `https://${host}` } },
            host,
          ),
        );
        assertEquals(res.status, 421, `${host} ${path}`);
      }
    }
    for (
      const origin of [
        "https://evil.example",
        `http://${PUBLIC_HOST}`,
        `https://${PUBLIC_HOST}:8443`,
        `http://${LOCAL}`,
        "null",
      ]
    ) {
      const post = await web.handle(tunneled("/api/signout", {
        method: "POST",
        headers: { cookie, origin },
      }));
      assertEquals(post.status, 403, `POST ${origin}`);
      const ws = await web.handle(
        tunneled("/api/ws", { headers: { cookie, origin } }),
      );
      assertEquals(ws.status, 403, `ws ${origin}`);
    }
    // The public Origin is not valid for the listener's own address.
    const mixed = await web.handle(local("/api/signout", {
      method: "POST",
      headers: { cookie, origin: PUBLIC_ORIGIN },
    }));
    assertEquals(mixed.status, 403);
    // The listener's own address still works as before, without Secure.
    const own = await web.handle(local("/api/signin", {
      method: "POST",
      headers: { origin: `http://${LOCAL}` },
      body: JSON.stringify({ key: KEY }),
    }));
    assertEquals(own.status, 204);
    assert(!(own.headers.get("set-cookie") ?? "").includes("Secure"));
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("an unusable public origin is ignored, logged once, and still turns keyless sign-in off", async () => {
  const tailnet = "100.64.0.1:3440";
  const owner = {
    Node: { Addresses: ["100.64.0.2/32"], MachineAuthorized: true },
    UserProfile: { LoginName: "owner@example.com" },
  };
  for (
    const bad of [
      "line.example.com",
      "http://line.example.com",
      "https://line.example.com/x",
      // The listener's own address is not a public origin, however written.
      `https://${tailnet}`,
      "https://[::ffff:100.64.0.1]:3440",
    ]
  ) {
    const { stateDir, web, logs } = await fixture({
      addr: tailnet,
      tailscaleLogin: "owner@example.com",
      tailscaleLookup: () => Promise.resolve(owner),
      publicOrigin: bad,
    });
    try {
      assertEquals(
        logs.filter((line) => line.includes("ENIL_WEB_PUBLIC_ORIGIN ignored"))
          .length,
        1,
        bad,
      );
      // The log names the rule, never the value.
      assert(!logs.some((line) => line.includes(bad)), bad);
      assert(!logs.some((line) => line.includes("[web] public origin:")));
      const page = await web.handle(tunneled("/"));
      assertEquals(page.status, 421, bad);
      // A tunnel was intended, so the owner's own address is not a way in.
      assert(
        logs.some((line) => line.includes("tailscale keyless sign-in: off")),
        bad,
      );
      const session = await web.handle(
        new Request(`http://${tailnet}/api/session`, {
          headers: { host: tailnet },
        }),
        "100.64.0.2",
      );
      assertEquals(await session.json(), { signedIn: false }, bad);
    } finally {
      web.close();
      await Deno.remove(stateDir, { recursive: true });
    }
  }
});

Deno.test("the public Host is refused on the companion HTTPS listener and accepted without a Host header", async () => {
  const { stateDir, web } = await fixture({ publicOrigin: PUBLIC_ORIGIN });
  try {
    const companion = "box.tail1.ts.net:3441";
    // The companion listener serves its own name only.
    for (
      const req of [
        new Request(`https://${PUBLIC_HOST}/`, {
          headers: { host: PUBLIC_HOST },
        }),
        tunneled("/"),
      ]
    ) {
      const res = await web.handle(req, undefined, companion);
      assertEquals(res.status, 421);
    }
    // An https request URL on the plain listener is not the tunnel's shape.
    const httpsUrl = await web.handle(
      new Request(`https://${PUBLIC_HOST}/`, {
        headers: { host: PUBLIC_HOST },
      }),
    );
    assertEquals(httpsUrl.status, 421);

    // HTTP/2 carries :authority instead of Host; the URL names the host.
    const noHost = await web.handle(
      new Request(`http://${PUBLIC_HOST}/api/signin`, {
        method: "POST",
        headers: { origin: PUBLIC_ORIGIN },
        body: JSON.stringify({ key: KEY }),
      }),
    );
    assertEquals(noHost.status, 204);
    assert((noHost.headers.get("set-cookie") ?? "").includes("; Secure;"));
    const noHostForeign = await web.handle(
      new Request(`http://${PUBLIC_HOST}/api/signin`, {
        method: "POST",
        headers: { origin: "https://evil.example" },
        body: JSON.stringify({ key: KEY }),
      }),
    );
    assertEquals(noHostForeign.status, 403);
    const noHostOther = await web.handle(
      new Request("http://evil.example/", {}),
    );
    assertEquals(noHostOther.status, 421);
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("Web Push signs with the public origin as its VAPID subject", async () => {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  );
  const subscription = JSON.stringify({
    endpoint: "https://fcm.googleapis.com/fcm/send/public-origin-test",
    keys: {
      p256dh: base64urlEncode(
        new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)),
      ),
      auth: base64urlEncode(crypto.getRandomValues(new Uint8Array(16))),
    },
    profile: "default",
  });
  // The `sub` claim of the VAPID token on a test push to a new subscription,
  // after the Tailscale HTTPS listener has offered its own name.
  const subject = async (extra: Partial<Options>, viaPublic: boolean) => {
    const sent: string[] = [];
    const { stateDir, web } = await fixture({
      ...extra,
      pushFetch: (_input, init) => {
        sent.push(new Headers(init?.headers).get("authorization") ?? "");
        return Promise.resolve(new Response(null, { status: 201 }));
      },
    });
    try {
      const request = viaPublic ? tunneled : local;
      const origin = viaPublic ? PUBLIC_ORIGIN : `http://${LOCAL}`;
      const signin = await web.handle(request("/api/signin", {
        method: "POST",
        headers: { origin },
        body: JSON.stringify({ key: KEY }),
      }));
      assertEquals(signin.status, 204);
      const cookie = (signin.headers.get("set-cookie") ?? "").split(";")[0];
      for (const path of ["/api/push/subscribe", "/api/push/test"]) {
        const res = await web.handle(request(path, {
          method: "POST",
          headers: { cookie, origin },
          body: subscription,
        }));
        assertEquals(res.status, 200, path);
        await res.body?.cancel();
        if (path === "/api/push/subscribe") {
          const pushCookie = res.headers.get("set-cookie") ?? "";
          assertEquals(pushCookie.includes("; Secure"), viaPublic);
          web.setPushSubject?.("box.tail1.ts.net");
        }
      }
      assertEquals(sent.length, 1);
      const claims = /^vapid t=[^.]+\.([^.]+)\./.exec(sent[0])?.[1] ?? "";
      return JSON.parse(new TextDecoder().decode(base64urlDecode(claims)!)).sub;
    } finally {
      web.close();
      await Deno.remove(stateDir, { recursive: true });
    }
  };
  // Control: without the setting the tailnet name becomes the subject.
  assertEquals(await subject({}, false), "https://box.tail1.ts.net");
  assertEquals(
    await subject({ publicOrigin: PUBLIC_ORIGIN }, true),
    PUBLIC_ORIGIN,
  );
});

Deno.test("with a public origin a proxied request for the listener's own Host is refused", async () => {
  const forwarded: Record<string, string>[] = [
    { "x-forwarded-for": "203.0.113.7" },
    { "x-forwarded-proto": "https" },
    { "x-forwarded-host": PUBLIC_HOST },
    { forwarded: "for=203.0.113.7;proto=https" },
  ];
  // What a tunnel that rewrote Host to the daemon's address would send.
  const rewritten = (headers: Record<string, string>) => [
    local(`/?key=${KEY}`, {
      headers: { ...headers, "sec-fetch-site": "none" },
    }),
    local("/", { headers }),
    local("/api/session", { headers }),
    local("/api/signin", {
      method: "POST",
      headers,
      body: JSON.stringify({ key: KEY }),
    }),
  ];
  const statuses = async (
    web: Awaited<ReturnType<typeof createWeb>>,
    requests: Request[],
  ) => {
    const seen: [number, boolean][] = [];
    for (const req of requests) {
      const res = await web.handle(req, "127.0.0.1");
      await res.body?.cancel();
      seen.push([res.status, res.headers.has("set-cookie")]);
    }
    return seen;
  };
  const served: [number, boolean][] = [
    [303, true],
    [200, false],
    [200, false],
    [204, true],
  ];
  const refused: [number, boolean][] = Array(4).fill([421, false]);

  const { stateDir, web, logs } = await fixture({
    publicOrigin: PUBLIC_ORIGIN,
  });
  try {
    // Control: the same requests without a proxy's headers are local ones.
    assertEquals(await statuses(web, rewritten({})), served);
    for (const headers of forwarded) {
      assertEquals(
        await statuses(web, rewritten(headers)),
        refused,
        JSON.stringify(headers),
      );
    }
    // The header value never reaches the log, and the line appears once.
    const lines = logs.filter((line) => line.includes("refused a proxied"));
    assertEquals(lines.length, 1);
    assert(!lines[0].includes("203.0.113.7"));

    // Control: a tunnel that keeps the public Host sends these headers too.
    const signin = await web.handle(tunneled("/api/signin", {
      method: "POST",
      headers: {
        origin: PUBLIC_ORIGIN,
        "x-forwarded-for": "203.0.113.7",
        "x-forwarded-proto": "https",
      },
      body: JSON.stringify({ key: KEY }),
    }));
    assertEquals(signin.status, 204);
    assert((signin.headers.get("set-cookie") ?? "").includes("; Secure;"));
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }

  // Control: without the setting the headers change nothing.
  const unset = await fixture();
  try {
    assertEquals(
      await statuses(unset.web, rewritten(forwarded[0])),
      served,
    );
  } finally {
    unset.web.close();
    await Deno.remove(unset.stateDir, { recursive: true });
  }

  // A value that could not be used still says a tunnel was intended.
  const invalid = await fixture({ publicOrigin: "http://line.example.com" });
  try {
    assertEquals(
      await statuses(invalid.web, rewritten(forwarded[0])),
      refused,
    );
  } finally {
    invalid.web.close();
    await Deno.remove(invalid.stateDir, { recursive: true });
  }
});

Deno.test("the page sends HSTS only through a public origin on the default port", async () => {
  const hsts = async (
    web: Awaited<ReturnType<typeof createWeb>>,
    req: Request,
    expectedHost?: string,
  ) => {
    const res = await web.handle(req, undefined, expectedHost);
    assertEquals(res.status, 200);
    await res.body?.cancel();
    return res.headers.get("strict-transport-security");
  };
  const companion = "box.tail1.ts.net:3441";
  const { stateDir, web } = await fixture({ publicOrigin: PUBLIC_ORIGIN });
  try {
    assertEquals(await hsts(web, tunneled("/")), "max-age=31536000");
    // The header binds the whole host, so no other name or listener sends it.
    assertEquals(await hsts(web, local("/")), null);
    assertEquals(
      await hsts(
        web,
        new Request(`https://${companion}/`, { headers: { host: companion } }),
        companion,
      ),
      null,
    );
    // A revalidated page still carries it.
    const first = await web.handle(tunneled("/"));
    await first.body?.cancel();
    const etag = first.headers.get("etag") ?? "";
    const cached = await web.handle(
      tunneled("/", { headers: { "if-none-match": etag } }),
    );
    assertEquals(cached.status, 304);
    assertEquals(
      cached.headers.get("strict-transport-security"),
      "max-age=31536000",
    );
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }

  // On another port the header would force HTTPS on the host's other ports.
  const host = `${PUBLIC_HOST}:8443`;
  const other = await fixture({ publicOrigin: `https://${host}` });
  try {
    assertEquals(await hsts(other.web, tunneled("/", {}, host)), null);
  } finally {
    other.web.close();
    await Deno.remove(other.stateDir, { recursive: true });
  }
});

Deno.test("the listener decides the scheme, not the request URL", async () => {
  const { stateDir, web } = await fixture();
  const companion = "box.tail1.ts.net:3441";
  const signin = (url: string, host: string, expectedHost?: string) =>
    web.handle(
      new Request(url, {
        method: "POST",
        headers: { host, origin: new URL(url).origin },
        body: JSON.stringify({ key: KEY }),
      }),
      undefined,
      expectedHost,
    );
  try {
    // Controls: each listener serves its own scheme.
    const plain = await signin(`http://${LOCAL}/api/signin`, LOCAL);
    assertEquals(plain.status, 204);
    assert(!(plain.headers.get("set-cookie") ?? "").includes("Secure"));
    const tls = await signin(
      `https://${companion}/api/signin`,
      companion,
      companion,
    );
    assertEquals(tls.status, 204);
    assert((tls.headers.get("set-cookie") ?? "").includes("; Secure;"));

    // An https URL does not make the plain listener an HTTPS one.
    const httpsOnPlain = await signin(`https://${LOCAL}/api/signin`, LOCAL);
    assertEquals(httpsOnPlain.status, 421);
    assertEquals(httpsOnPlain.headers.get("set-cookie"), null);
    // An http URL does not make the HTTPS listener a plain one.
    const httpOnTls = await signin(
      `http://${companion}/api/signin`,
      companion,
      companion,
    );
    assertEquals(httpOnTls.status, 421);
    assertEquals(httpOnTls.headers.get("set-cookie"), null);
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("closing the companion HTTPS listener's connections leaves public-origin streams open", async () => {
  const listeners = new Set<(entry: { id: string; kind: string }) => void>();
  const { stateDir, web } = await fixture({
    publicOrigin: PUBLIC_ORIGIN,
    notices: {
      since: () => ({ entries: [], gap: false }),
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  });
  const decoder = new TextDecoder();
  const companion = "box.tail1.ts.net:3441";
  try {
    const cookie = await publicCookie(web);
    const viaPublic = await web.handle(
      tunneled("/api/notices", { headers: { cookie } }),
    );
    assertEquals(viaPublic.status, 200);
    const viaCompanion = await web.handle(
      new Request(`https://${companion}/api/notices`, {
        headers: { cookie, host: companion },
      }),
      undefined,
      companion,
    );
    assertEquals(viaCompanion.status, 200);
    const publicReader = viaPublic.body!.getReader();
    const companionReader = viaCompanion.body!.getReader();
    assert(
      decoder.decode((await publicReader.read()).value).includes("retry:"),
    );
    assert(
      decoder.decode((await companionReader.read()).value).includes("retry:"),
    );
    assertEquals(listeners.size, 2);

    web.closeHttpsConnections?.();

    // Control: the stream that came through the companion listener ends.
    assertEquals((await companionReader.read()).done, true);
    assertEquals(listeners.size, 1);
    // The public stream is still subscribed and still delivers.
    for (const listener of listeners) listener({ id: "n1", kind: "notice" });
    const next = await publicReader.read();
    assertEquals(next.done, false);
    assert(decoder.decode(next.value).includes("id: n1"));
    await publicReader.cancel();
    assertEquals(listeners.size, 0);
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("closing the companion HTTPS listener's connections leaves a public-origin file stream and socket open", async () => {
  let handle = (_req: Request) =>
    Promise.resolve(new Response(null, { status: 503 }));
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen: () => {} },
    (req) => handle(req),
  );
  const { stateDir, web } = await fixture({
    addr: `127.0.0.1:${server.addr.port}`,
    publicOrigin: PUBLIC_ORIGIN,
  });
  handle = (req) => web.handle(req, "127.0.0.1");
  const companion = "box.tail1.ts.net:3441";
  const size = 2 * 1024 * 1024;
  const media = `${stateDir}/media/video.bin`;
  await Deno.writeFile(media, new Uint8Array(size).fill(0x41));
  // The socket bridge needs a daemon to stay open; this one answers every line.
  const daemon = Deno.listen({ transport: "unix", path: `${stateDir}/sock` });
  (async () => {
    for await (const peer of daemon) {
      (async () => {
        const lines = peer.readable.pipeThrough(new TextDecoderStream());
        let rest = "";
        for await (const chunk of lines) {
          const parts = (rest + chunk).split("\n");
          rest = parts.pop() ?? "";
          for (const line of parts.filter(Boolean)) {
            const reply = JSON.stringify({ id: JSON.parse(line).id, ok: true });
            await peer.write(new TextEncoder().encode(reply + "\n"));
          }
        }
      })().catch(() => {});
    }
  })().catch(() => {});
  const conn = await Deno.connect({
    hostname: "127.0.0.1",
    port: server.addr.port,
  });
  let webClosed = false;
  try {
    const cookie = await publicCookie(web);
    const file = (req: Request, expectedHost?: string) =>
      web.handle(req, undefined, expectedHost);
    const path = `/api/file?path=${encodeURIComponent(media)}`;
    const headers = { cookie, range: "bytes=0-" };
    const viaPublic = await file(tunneled(path, { headers }));
    const viaCompanion = await file(
      new Request(`https://${companion}${path}`, {
        headers: { ...headers, host: companion },
      }),
      companion,
    );
    assertEquals([viaPublic.status, viaCompanion.status], [206, 206]);
    const publicReader = viaPublic.body!.getReader();
    const companionReader = viaCompanion.body!.getReader();
    let publicBytes = (await publicReader.read()).value?.byteLength ?? 0;
    let companionBytes = (await companionReader.read()).value?.byteLength ?? 0;

    await conn.write(new TextEncoder().encode(
      `GET /api/ws HTTP/1.1\r\nHost: ${PUBLIC_HOST}\r\n` +
        `Origin: ${PUBLIC_ORIGIN}\r\nCookie: ${cookie}\r\n` +
        "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
        "Sec-WebSocket-Version: 13\r\n" +
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
    ));
    const bytes = new Uint8Array(8192);
    const upgraded = await conn.read(bytes);
    assert(
      new TextDecoder().decode(bytes.subarray(0, upgraded ?? 0)).startsWith(
        "HTTP/1.1 101",
      ),
    );
    // Whether the server sends or closes within `ms`; the read stays pending.
    const within = async (read: Promise<number | null>, ms: number) => {
      const stop = new AbortController();
      const quiet = new Promise<false>((resolve) => {
        const timer = setTimeout(() => resolve(false), ms);
        stop.signal.addEventListener("abort", () => clearTimeout(timer));
      });
      const result = await Promise.race([read.then(() => true), quiet]);
      stop.abort();
      return result;
    };
    let pending = conn.read(bytes);
    while (await within(pending, 200)) pending = conn.read(bytes);

    web.closeHttpsConnections?.();

    // Control: the file stream that came through the companion listener is cut.
    try {
      for (;;) {
        const chunk = await companionReader.read();
        if (chunk.done) break;
        companionBytes += chunk.value.byteLength;
      }
    } catch {
      // The cut arrives as a stream error.
    }
    assert(companionBytes < size, `companion read ${companionBytes}`);
    // The public file stream runs to its end, and the public socket stays up.
    for (;;) {
      const chunk = await publicReader.read();
      if (chunk.done) break;
      publicBytes += chunk.value.byteLength;
    }
    assertEquals(publicBytes, size);
    assertEquals(await within(pending, 300), false, "public socket closed");
    // Control: the same read does see the socket close with the page.
    webClosed = true;
    web.close();
    assertEquals(await within(pending, 2000), true, "close not seen");
  } finally {
    conn.close();
    daemon.close();
    if (!webClosed) web.close();
    await server.shutdown();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("signed-in GET routes on the public origin keep the same-origin rule", async () => {
  const { stateDir, web } = await fixture({ publicOrigin: PUBLIC_ORIGIN });
  try {
    const cookie = await publicCookie(web);
    const profiles = (headers: Record<string, string>) =>
      web.handle(
        tunneled("/api/profiles", { headers: { cookie, ...headers } }),
      );
    for (
      const [headers, expected] of [
        [{}, 200],
        [{ origin: PUBLIC_ORIGIN }, 200],
        [{ origin: PUBLIC_ORIGIN, "sec-fetch-site": "same-origin" }, 200],
        [{ origin: `http://${PUBLIC_HOST}` }, 403],
        [{ origin: "https://evil.example" }, 403],
        [{ origin: PUBLIC_ORIGIN, "sec-fetch-site": "cross-site" }, 403],
        [{ "sec-fetch-site": "same-site" }, 403],
      ] as const
    ) {
      const res = await profiles(headers);
      assertEquals(res.status, expected, JSON.stringify(headers));
      await res.body?.cancel();
    }
    const link = await web.handle(
      tunneled(`/?key=${KEY}`, { headers: { "sec-fetch-site": "cross-site" } }),
    );
    assertEquals(link.status, 403);
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("a public origin on another port matches that port only", async () => {
  const origin = `https://${PUBLIC_HOST}:8443`;
  const host = `${PUBLIC_HOST}:8443`;
  const { stateDir, web } = await fixture({ publicOrigin: origin });
  try {
    const signin = await web.handle(tunneled("/api/signin", {
      method: "POST",
      headers: { origin },
      body: JSON.stringify({ key: KEY }),
    }, host));
    assertEquals(signin.status, 204);
    const setCookie = signin.headers.get("set-cookie") ?? "";
    assert(setCookie.includes("; Secure;"));
    const cookie = setCookie.split(";")[0];
    const ws = await web.handle(
      tunneled("/api/ws", { headers: { cookie, origin } }, host),
    );
    assertEquals(ws.status, 400);
    for (const other of [PUBLIC_HOST, `${PUBLIC_HOST}:443`]) {
      const res = await web.handle(tunneled("/", {}, other));
      assertEquals(res.status, 421, other);
    }
    const wrongOrigin = await web.handle(tunneled("/api/signout", {
      method: "POST",
      headers: { cookie, origin: PUBLIC_ORIGIN },
    }, host));
    assertEquals(wrongOrigin.status, 403);
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }

  // The default port written out is the same origin as without it.
  const plain = await fixture({ publicOrigin: PUBLIC_ORIGIN });
  try {
    const signin = await plain.web.handle(tunneled("/api/signin", {
      method: "POST",
      headers: { origin: PUBLIC_ORIGIN },
      body: JSON.stringify({ key: KEY }),
    }, `${PUBLIC_HOST}:443`));
    assertEquals(signin.status, 204);
  } finally {
    plain.web.close();
    await Deno.remove(plain.stateDir, { recursive: true });
  }
});

Deno.test("with a public origin nobody signs in without the key, whatever the source address", async () => {
  const tailnet = "100.64.0.1:3440";
  const owner = {
    Node: { Addresses: ["100.64.0.2/32"], MachineAuthorized: true },
    UserProfile: { LoginName: "owner@example.com" },
  };
  const options = {
    addr: tailnet,
    tailscaleLogin: "owner@example.com",
    tailscaleLookup: () => Promise.resolve(owner),
  };
  const tailnetReq = (path: string) =>
    new Request(`http://${tailnet}${path}`, { headers: { host: tailnet } });

  // Control: without a public origin this source address signs in keyless.
  const control = await fixture(options);
  try {
    const res = await control.web.handle(
      tailnetReq("/api/session"),
      "100.64.0.2",
    );
    assertEquals(await res.json(), { signedIn: true });
  } finally {
    control.web.close();
    await Deno.remove(control.stateDir, { recursive: true });
  }

  const { stateDir, web, logs } = await fixture({
    ...options,
    publicOrigin: PUBLIC_ORIGIN,
  });
  try {
    assert(
      logs.some((line) => line.includes("tailscale keyless sign-in: off")),
      logs.join("\n"),
    );
    // A tunnel on this machine that adds no forwarding header reaches the
    // listener from the owner's own tailnet address.
    for (
      const req of [
        () => tunneled("/api/session"),
        () => tailnetReq("/api/session"),
      ]
    ) {
      const res = await web.handle(req(), "100.64.0.2");
      assertEquals(await res.json(), { signedIn: false });
    }
    const gated = await web.handle(tunneled("/api/bootstrap"), "100.64.0.2");
    assertEquals(gated.status, 401);
    const cookie = await publicCookie(web);
    const session = await web.handle(
      tunneled("/api/session", { headers: { cookie } }),
      "100.64.0.2",
    );
    assertEquals(await session.json(), { signedIn: true });
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("a public Host on the wire signs in and upgrades the socket", async () => {
  let handle = (_req: Request) =>
    Promise.resolve(new Response(null, { status: 503 }));
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen: () => {} },
    (req) => handle(req),
  );
  const { stateDir, web } = await fixture({
    addr: `127.0.0.1:${server.addr.port}`,
    publicOrigin: PUBLIC_ORIGIN,
  });
  handle = (req) => web.handle(req, "127.0.0.1");
  const exchange = async (request: string) => {
    const conn = await Deno.connect({
      hostname: "127.0.0.1",
      port: server.addr.port,
    });
    try {
      await conn.write(new TextEncoder().encode(request));
      const bytes = new Uint8Array(8192);
      const size = await conn.read(bytes);
      return new TextDecoder().decode(bytes.subarray(0, size ?? 0));
    } finally {
      conn.close();
    }
  };
  try {
    const body = JSON.stringify({ key: KEY });
    const signin = await exchange(
      `POST /api/signin HTTP/1.1\r\nHost: ${PUBLIC_HOST}\r\n` +
        `Origin: ${PUBLIC_ORIGIN}\r\nContent-Type: application/json\r\n` +
        `Content-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
    );
    assert(signin.startsWith("HTTP/1.1 204"), signin.split("\r\n")[0]);
    const setCookie = /set-cookie: ([^;\r\n]+)[^\r\n]*/i.exec(signin);
    assert(setCookie && setCookie[0].includes("; Secure;"), signin);
    const upgrade = (origin: string) =>
      exchange(
        `GET /api/ws HTTP/1.1\r\nHost: ${PUBLIC_HOST}\r\n` +
          `Origin: ${origin}\r\nCookie: ${setCookie[1]}\r\n` +
          "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
          "Sec-WebSocket-Version: 13\r\n" +
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
      );
    assert(
      (await upgrade(PUBLIC_ORIGIN)).startsWith("HTTP/1.1 101"),
      "public origin upgrades",
    );
    assert(
      (await upgrade("https://evil.example")).startsWith("HTTP/1.1 403"),
      "foreign origin is refused",
    );
    assert(
      (await exchange(
        "GET / HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n",
      )).startsWith("HTTP/1.1 421"),
      "another host is refused",
    );
    // An absolute-form request line names its own scheme. The plain listener
    // serves the http form and refuses the https one, for both of its names.
    const own = `127.0.0.1:${server.addr.port}`;
    const absolute = (target: string, host: string) =>
      exchange(
        `GET ${target} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`,
      );
    assert(
      (await absolute(`http://${own}/`, own)).startsWith("HTTP/1.1 200"),
      "absolute-form http on the own host is served",
    );
    assert(
      (await absolute(`https://${own}/`, own)).startsWith("HTTP/1.1 421"),
      "absolute-form https on the own host is refused",
    );
    assert(
      (await absolute(`https://${PUBLIC_HOST}/`, PUBLIC_HOST)).startsWith(
        "HTTP/1.1 421",
      ),
      "absolute-form https on the public host is refused",
    );
    for (const host of [own, PUBLIC_HOST]) {
      assert(
        (await absolute(`ftp://${host}/`, host)).startsWith("HTTP/1.1 421"),
        `absolute-form ftp on ${host} is refused`,
      );
    }
  } finally {
    web.close();
    await server.shutdown();
    await Deno.remove(stateDir, { recursive: true });
  }
});
