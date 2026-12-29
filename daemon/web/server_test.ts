import { assert, assertEquals, assertRejects } from "@std/assert";
import { TextLineStream } from "@std/streams/text-line-stream";
import { pathToFileURL } from "node:url";
import {
  type Asset,
  loadAssets,
  pickCoding,
  prewarmAssets,
  versionAssets,
} from "./assets.ts";
import { originAllowed, WebAuth } from "./auth.ts";
import {
  downloadName,
  heifTranscodeArgs,
  readMedia,
  serveFile,
  sniffAlphaImage,
  sniffHeif,
  sniffInline,
  sniffOpenType,
  thumbTranscodeArgs,
  uploadName,
  Uploads,
} from "./files.ts";
import { PDF_OPEN_CSP } from "./http.ts";
import { queryHistory, StateFeed } from "./bridge.ts";
import {
  defaultHeifTranscode,
  ensureCachedJpeg,
  makeSlot,
  THUMB_SKIP_BYTES,
  TRANSCODE_BUSY,
  vipsTranscodeArgs,
} from "./transcode.ts";
import { base64urlEncode } from "./push-crypto.ts";
import { canonicalHost, createWeb, parseAddr } from "./server.ts";
import {
  BRIDGE_MEDIA_QUEUE_MAX,
  BRIDGE_MEMBERS_QUEUE_MAX,
  BRIDGE_ORDINARY_QUEUE_MAX,
} from "../bridge-contract.ts";

const KEY = "test-key-0123456789abcdef";
const TEST_PORT = Number(Deno.env.get("ENIL_WEB_TEST_PORT") ?? "0");
const ADDR = "100.64.0.1:3440";

async function fixture(addr = ADDR) {
  const stateDir = await Deno.makeTempDir({ prefix: "enil-web-" });
  await Deno.mkdir(`${stateDir}/media`, { recursive: true });
  await Deno.writeTextFile(`${stateDir}/storage.json`, '{"secret":1}');
  await Deno.writeTextFile(
    `${stateDir}/state.json`,
    JSON.stringify({ login: { status: "ok" }, chats: [] }),
  );
  const web = await createWeb({
    addr,
    key: KEY,
    stateDir,
    log: () => {},
  });
  return { stateDir, web };
}

/** A fixture behind a real listener, configured with the port it got. */
async function served() {
  let handle = (_req: Request) =>
    Promise.resolve(new Response(null, { status: 503 }));
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: TEST_PORT, onListen: () => {} },
    (req) => handle(req),
  );
  const addr = `127.0.0.1:${server.addr.port}`;
  const { stateDir, web } = await fixture(addr);
  handle = web.handle;
  return { stateDir, web, server, addr };
}

function get(path: string, init: RequestInit = {}, addr = ADDR): Request {
  return new Request(`http://${addr}${path}`, init);
}

async function signedInCookie(
  web: Awaited<ReturnType<typeof createWeb>>,
  addr = ADDR,
): Promise<string> {
  const res = await web.handle(
    get("/api/signin", {
      method: "POST",
      body: JSON.stringify({ key: KEY }),
      headers: { origin: `http://${addr}`, host: addr },
    }, addr),
  );
  assertEquals(res.status, 204);
  const set = res.headers.get("set-cookie") ?? "";
  assert(set.includes("HttpOnly") && set.includes("SameSite=Strict"));
  return set.split(";")[0];
}

Deno.test("parseAddr takes host:port and [v6]:port only", () => {
  assertEquals(parseAddr("100.64.0.1:3440"), {
    hostname: "100.64.0.1",
    port: 3440,
  });
  assertEquals(parseAddr("[fd7a::1]:80"), { hostname: "fd7a::1", port: 80 });
  assertEquals(parseAddr("3440"), null);
  assertEquals(parseAddr("host:99999"), null);
});

Deno.test("an upload name is one safe path component", () => {
  assertEquals(uploadName("../../etc/passwd"), "passwd");
  assertEquals(uploadName("a\\b\u0000c.png"), "bc.png");
  assertEquals(uploadName(".."), "file");
  assertEquals(uploadName(null), "file");
});

Deno.test("a long upload name is cut by UTF-8 bytes and keeps its type", async () => {
  const bytes = (s: string) => new TextEncoder().encode(s).length;
  const cjk = uploadName("照".repeat(90) + ".txt");
  assertEquals(cjk, "照".repeat(65) + ".txt");
  assert(bytes(cjk) <= 200);
  // Four-byte code points are never split into a lone surrogate.
  for (const raw of ["😀".repeat(60), "a" + "😀".repeat(60) + ".png"]) {
    const name = uploadName(raw);
    assert(bytes(name) <= 200 && name.isWellFormed(), name);
  }
  assert(uploadName("a" + "😀".repeat(60) + ".png").endsWith(".png"));
  // An extension that cannot fit is cut with the rest of the name.
  assertEquals(uploadName("a." + "b".repeat(300)), "a." + "b".repeat(198));
  assertEquals(uploadName("a".repeat(300)), "a".repeat(200));

  const stateDir = await Deno.makeTempDir({ prefix: "enil-web-name-" });
  const uploads = await Uploads.open(stateDir);
  try {
    const name = "照".repeat(90) + ".txt";
    const res = await uploads.receive(
      new Request("http://box/api/upload", { method: "POST", body: "x" }),
      new URL(`http://box/api/upload?name=${encodeURIComponent(name)}`),
    );
    assertEquals(res.status, 200);
    const { path } = await res.json();
    assertEquals(path.split("/").pop(), cjk);
    assertEquals(await Deno.readTextFile(path), "x");
  } finally {
    uploads.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("an upload can be claimed once, until it is discarded", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "enil-web-claim-" });
  const uploads = await Uploads.open(stateDir);
  const upload = async () => {
    const res = await uploads.receive(
      new Request("http://box/api/upload", { method: "POST", body: "x" }),
      new URL("http://box/api/upload?name=test"),
    );
    return (await res.json()).path as string;
  };
  try {
    const one = await upload(), two = await upload();
    assertEquals(uploads.claim(one), true);
    assertEquals(uploads.claim(one), false);
    assertEquals(uploads.claim(two), true, "claims are per upload");
    assertEquals(uploads.claim(`${stateDir}/storage.json`), false);
    await uploads.discard(one);
    assertEquals(await uploads.owned(one), null);
  } finally {
    uploads.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("DELETE /api/upload frees only an unclaimed upload", async () => {
  const { stateDir, web, server, addr } = await served();
  const origin = `http://127.0.0.1:${server.addr.port}`;
  try {
    const cookie = await signedInCookie(web, addr);
    const remove = async (path: string, headers: Record<string, string>) => {
      const res = await fetch(
        `${origin}/api/upload?path=${encodeURIComponent(path)}`,
        { method: "DELETE", headers },
      );
      await res.body?.cancel();
      return res.status;
    };
    const uploaded = await fetch(`${origin}/api/upload?name=a.txt`, {
      method: "POST",
      headers: { cookie, origin },
      body: "x",
    });
    const { path } = await uploaded.json();
    assertEquals(await remove(path, { origin }), 401);
    assertEquals(
      await remove(path, { cookie, origin: "http://evil.example" }),
      403,
    );
    const secret = `${stateDir}/storage.json`;
    await Deno.writeTextFile(secret, "{}");
    assertEquals(await remove(secret, { cookie, origin }), 404);
    assertEquals(await Deno.readTextFile(secret), "{}");
    assertEquals(await Deno.readTextFile(path), "x");
    assertEquals(await remove(path, { cookie, origin }), 204);
    assertEquals(await remove(path, { cookie, origin }), 404);
  } finally {
    web.close();
    await server.shutdown();
    await Deno.remove(stateDir, { recursive: true });
  }

  const dir = await Deno.makeTempDir({ prefix: "enil-web-release-" });
  const uploads = await Uploads.open(dir);
  try {
    const res = await uploads.receive(
      new Request("http://box/api/upload", { method: "POST", body: "x" }),
      new URL("http://box/api/upload?name=test"),
    );
    const { path } = await res.json();
    uploads.claim(path);
    const url = new URL("http://box/api/upload");
    url.searchParams.set("path", path);
    assertEquals((await uploads.release(url)).status, 409);
    assertEquals(await Deno.readTextFile(path), "x");
  } finally {
    uploads.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("only images and mp4 are served inline", () => {
  assertEquals(
    sniffInline(new Uint8Array([0xff, 0xd8, 0xff, 0, 0, 0, 0, 0, 0, 0, 0, 0])),
    "image/jpeg",
  );
  const ftyp = (brand: string) =>
    new Uint8Array([
      0,
      0,
      0,
      24,
      0x66,
      0x74,
      0x79,
      0x70,
      ...new TextEncoder().encode(brand),
    ]);
  assertEquals(sniffInline(ftyp("isom")), "video/mp4");
  assertEquals(sniffInline(ftyp("M4A ")), "video/mp4");
  assertEquals(sniffInline(ftyp("avif")), "image/avif");
  assertEquals(sniffInline(ftyp("heic")), null);
  assertEquals(sniffInline(ftyp("mif1")), null);
  assertEquals(sniffInline(new TextEncoder().encode("<html><script>")), null);
});

Deno.test("sniffOpenType validates whitelisted formats against magic bytes", () => {
  const enc = new TextEncoder();
  const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]);
  const ole = new Uint8Array([
    0xd0,
    0xcf,
    0x11,
    0xe0,
    0xa1,
    0xb1,
    0x1a,
    0xe1,
  ]);
  const pdf = enc.encode("%PDF-1.7\n");
  assertEquals(sniffOpenType(pdf, "doc"), "application/pdf");
  assertEquals(
    sniffOpenType(zip, "4.docx"),
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  );
  assertEquals(
    sniffOpenType(zip, "budget.xlsx"),
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  );
  assertEquals(
    sniffOpenType(zip, "deck.pptx"),
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  );
  assertEquals(sniffOpenType(zip, "archive.zip"), null);
  assertEquals(sniffOpenType(ole, "legacy.doc"), "application/msword");
  assertEquals(sniffOpenType(ole, "legacy.xls"), "application/vnd.ms-excel");
  assertEquals(
    sniffOpenType(ole, "legacy.ppt"),
    "application/vnd.ms-powerpoint",
  );
  assertEquals(
    sniffOpenType(new Uint8Array([0x49, 0x44, 0x33, 3, 0]), "song.mp3"),
    "audio/mpeg",
  );
  assertEquals(
    sniffOpenType(
      enc.encode("RIFF\x00\x00\x00\x00WAVE"),
      "sound.wav",
    ),
    "audio/wav",
  );
  assertEquals(
    sniffOpenType(enc.encode("OggS\x00\x02"), "clip.ogg"),
    "audio/ogg",
  );
  assertEquals(
    sniffOpenType(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0]), "clip.webm"),
    "video/webm",
  );
  assertEquals(
    sniffOpenType(enc.encode("build ok\n"), "build.log"),
    "text/plain; charset=utf-8",
  );
  // Active formats and spoofed bytes must stay rejected.
  assertEquals(
    sniffOpenType(enc.encode("<html><script>alert(1)</script>"), "page.html"),
    null,
  );
  assertEquals(
    sniffOpenType(enc.encode("<svg onload=alert(1)>"), "vec.svg"),
    null,
  );
  assertEquals(sniffOpenType(enc.encode("<html>"), "fake.docx"), null);
  assertEquals(
    sniffOpenType(new Uint8Array([0x41, 0x00, 0x42]), "bin.txt"),
    null,
  );
});

Deno.test("sign-in: wrong key, right key, then too many tries", async () => {
  const { stateDir, web } = await fixture();
  try {
    const session = async (init: RequestInit = {}) =>
      (await (await web.handle(get("/api/session", init))).json()).signedIn;
    assertEquals(await session(), false);
    assertEquals((await web.handle(get("/api/file?path=/x"))).status, 401);
    const wrong = () =>
      web.handle(get("/api/signin", {
        method: "POST",
        body: JSON.stringify({ key: "nope" }),
      }));
    assertEquals((await wrong()).status, 401);
    const cookie = await signedInCookie(web);
    assertEquals(await session({ headers: { cookie } }), true);
    const viaLink = await web.handle(get(`/?key=${KEY}`));
    assertEquals(viaLink.status, 303);
    for (let i = 0; i < 9; i++) await wrong();
    assertEquals((await wrong()).status, 429);
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("wrong keys age out of each sign-in bucket independently", async () => {
  let now = 0;
  const auth = await WebAuth.create(KEY, () => now);
  for (let i = 0; i < 10; i++) {
    assertEquals(auth.signin("nope", "link"), "wrong");
  }
  assertEquals(auth.signin(KEY, "link"), "blocked");
  assertEquals(auth.signin(KEY, "form"), "ok");
  now = 5 * 60 * 1000;
  for (let i = 0; i < 10; i++) {
    assertEquals(auth.signin("nope", "form"), "wrong");
  }
  assertEquals(auth.signin(KEY, "form"), "blocked");
  now = 10 * 60 * 1000;
  assertEquals(auth.signin(KEY, "link"), "blocked");
  now++;
  assertEquals(auth.signin(KEY, "link"), "ok");
  assertEquals(auth.signin(KEY, "form"), "blocked");
  now = 15 * 60 * 1000 + 1;
  assertEquals(auth.signin(KEY, "form"), "ok");
});

Deno.test("sign-in buckets isolate link and form failures across connections", async () => {
  const { stateDir, web, server } = await served();
  try {
    const base = `http://127.0.0.1:${server.addr.port}`;
    const guesses = await Promise.all(
      Array.from(
        { length: 10 },
        (_, i) =>
          i % 2 === 0
            ? fetch(`${base}/?key=wrong`, { headers: { connection: "close" } })
            : fetch(`${base}/api/signin`, {
              method: "POST",
              headers: { connection: "close" },
              body: JSON.stringify({ key: "wrong" }),
            }),
      ),
    );
    assertEquals(guesses.map((r) => r.status), Array(10).fill(401));
    for (const response of guesses) await response.body?.cancel();
    const link = await fetch(`${base}/?key=${KEY}`);
    const post = await fetch(`${base}/api/signin`, {
      method: "POST",
      body: JSON.stringify({ key: KEY }),
    });
    assertEquals([link.status, post.status], [200, 204]);
    await link.body?.cancel();
    for (let i = 0; i < 5; i++) {
      const wrongLink = await fetch(`${base}/?key=wrong`);
      const wrongPost = await fetch(`${base}/api/signin`, {
        method: "POST",
        body: JSON.stringify({ key: "wrong" }),
      });
      assertEquals([wrongLink.status, wrongPost.status], [401, 401]);
      await wrongLink.body?.cancel();
      await wrongPost.body?.cancel();
    }
    const blockedLink = await fetch(`${base}/?key=${KEY}`);
    const blockedPost = await fetch(`${base}/api/signin`, {
      method: "POST",
      body: JSON.stringify({ key: KEY }),
    });
    assertEquals([blockedLink.status, blockedPost.status], [429, 429]);
    await blockedLink.body?.cancel();
    await blockedPost.body?.cancel();
  } finally {
    web.close();
    await server.shutdown();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("sign-in buckets keep the form usable after link lockout", async () => {
  const { stateDir, web } = await fixture();
  try {
    for (let i = 0; i < 10; i++) {
      assertEquals((await web.handle(get("/?key=wrong"))).status, 401);
    }
    const blocked = await web.handle(get(`/?key=${KEY}`, {
      headers: { "if-none-match": "*" },
    }));
    assertEquals(blocked.status, 429);
    assertEquals(blocked.headers.get("cache-control"), "no-store");
    assert(blocked.headers.get("content-type")?.startsWith("text/html"));
    assert((await blocked.text()).includes('id="signin-form"'));
    assertEquals(blocked.headers.get("set-cookie"), null);
    assert((await signedInCookie(web)).startsWith("enil_web="));
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("sign-in buckets keep links usable after form lockout", async () => {
  const { stateDir, web } = await fixture();
  try {
    for (let i = 0; i < 10; i++) {
      const wrong = await web.handle(get("/api/signin", {
        method: "POST",
        body: JSON.stringify({ key: "wrong" }),
      }));
      assertEquals(wrong.status, 401);
    }
    const blocked = await web.handle(get("/api/signin", {
      method: "POST",
      body: JSON.stringify({ key: KEY }),
    }));
    assertEquals(blocked.status, 429);
    const link = await web.handle(get(`/?key=${KEY}`));
    assertEquals(link.status, 303);
    assertEquals(link.headers.get("location"), "/");
    assert(link.headers.get("set-cookie")?.startsWith("enil_web="));
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("sign-in bounds unauthenticated request bodies and waiters", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "enil-web-signin-" });
  const web = await createWeb({
    addr: ADDR,
    key: KEY,
    stateDir,
    signinTimeoutMs: 30,
    log: () => {},
  });
  try {
    const large = await web.handle(get("/api/signin", {
      method: "POST",
      body: "x".repeat(8193),
    }));
    assertEquals(large.status, 413);
    const pending = Array.from(
      { length: 16 },
      () =>
        web.handle(get("/api/signin", {
          method: "POST",
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"key":"'));
            },
          }),
        })),
    );
    const extra = await web.handle(get("/api/signin", {
      method: "POST",
      body: JSON.stringify({ key: KEY }),
    }));
    assertEquals(extra.status, 503);
    assertEquals(
      (await Promise.all(pending)).map((r) => r.status),
      Array(16).fill(408),
    );
    const cookie = await signedInCookie(web);
    assert(cookie.startsWith("enil_web="));
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("an unusable key is replaced by a minted one", async () => {
  const auth = await WebAuth.create("short");
  assert(auth.key !== "short" && auth.key.length >= 16);
});

/** The standalone server's log up to its sign-in line, then stop it. */
async function signInLog(key: string | undefined): Promise<string[]> {
  const stateHome = await Deno.makeTempDir({ prefix: "enil-web-log-" });
  // The server refuses port 0, so borrow a free port when none is given.
  let port = TEST_PORT;
  if (!port) {
    const probe = Deno.listen({ hostname: "127.0.0.1", port: 0 });
    port = probe.addr.port;
    probe.close();
  }
  const env: Record<string, string> = {
    HOME: Deno.env.get("HOME") ?? "/",
    XDG_STATE_HOME: stateHome,
    ENIL_WEB_ADDR: `127.0.0.1:${port}`,
  };
  const denoDir = Deno.env.get("DENO_DIR");
  if (denoDir) env.DENO_DIR = denoDir;
  if (key !== undefined) env.ENIL_WEB_KEY = key;
  const child = new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", new URL("./server.ts", import.meta.url).pathname],
    clearEnv: true,
    env,
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).spawn();
  const lines: string[] = [];
  const reader = child.stdout.pipeThrough(new TextDecoderStream())
    .pipeThrough(new TextLineStream()).getReader();
  const timer = setTimeout(() => child.kill("SIGTERM"), 30_000);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      lines.push(value);
      if (value.startsWith("[web] sign in: ")) break;
    }
  } finally {
    clearTimeout(timer);
    try {
      child.kill("SIGTERM");
    } catch { /* already gone */ }
    await child.status;
    await reader.cancel().catch(() => {});
    await Deno.remove(stateHome, { recursive: true });
  }
  return lines;
}

Deno.test("the log prints only the address for a configured key", async () => {
  const lines = await signInLog(KEY);
  const signIn = lines.find((l) => l.startsWith("[web] sign in: "));
  assert(signIn, lines.join("\n"));
  assert(/^\[web\] sign in: http:\/\/127\.0\.0\.1:\d+\/$/.test(signIn), signIn);
  assert(!lines.some((l) => l.includes(KEY)), "the key reached the log");
});

Deno.test("the log carries a minted key, since nothing else does", async () => {
  const lines = await signInLog(undefined);
  assert(lines.some((l) => l.startsWith("[web] no usable ENIL_WEB_KEY")));
  const signIn = lines.find((l) => l.startsWith("[web] sign in: "));
  assert(signIn, lines.join("\n"));
  assert(
    /^\[web\] sign in: http:\/\/127\.0\.0\.1:\d+\/\?key=[A-Za-z0-9._~-]{16,}$/
      .test(signIn),
    signIn,
  );
});

Deno.test("only the page's own files are served", async () => {
  const { stateDir, web } = await fixture();
  try {
    const page = await web.handle(get("/"));
    assertEquals(page.status, 200);
    const policy = page.headers.get("content-security-policy")!.split("; ");
    assert(policy.includes("default-src 'self'"));
    // Of all other hosts, only LINE's sticker CDN may play a sound.
    assertEquals(
      policy.filter((rule) => rule.startsWith("media-src")),
      ["media-src 'self' blob: https://stickershop.line-scdn.net"],
    );
    await page.body?.cancel();
    const js = await web.handle(get("/js/app.js"));
    assertEquals(
      js.headers.get("content-type"),
      "text/javascript; charset=utf-8",
    );
    await js.body?.cancel();
    // Android installs from the manifest, fetched without the cookie.
    const manifest = await web.handle(get("/manifest.webmanifest"));
    assertEquals(manifest.status, 200);
    assertEquals(
      manifest.headers.get("content-type"),
      "application/manifest+json",
    );
    const { icons } = await manifest.json();
    for (const { src } of icons) {
      const icon = await web.handle(
        get(src, { headers: { "accept-encoding": "gzip" } }),
      );
      assertEquals(icon.status, 200, src);
      assertEquals(icon.headers.get("content-type"), "image/png", src);
      assertEquals(icon.headers.get("content-encoding"), null, src);
      await icon.body?.cancel();
    }
    // The page font is self-hosted for the CSP and sent as stored.
    const font = await web.handle(
      get("/geist.woff2", { headers: { "accept-encoding": "br, gzip" } }),
    );
    assertEquals(font.status, 200);
    assertEquals(font.headers.get("content-type"), "font/woff2");
    assertEquals(font.headers.get("content-encoding"), null);
    await font.body?.cancel();
    for (const path of ["/server.ts", "/js/../server.ts", "/js/a/b.js"]) {
      const res = await web.handle(get(path));
      await res.body?.cancel();
      assertEquals(res.status, 404, path);
    }
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("static assets revalidate against content after a restart", async () => {
  const temp = await Deno.makeTempDir({ prefix: "enil-web-assets-" });
  const stateDir = `${temp}/state`;
  const publicPath = `${temp}/public`;
  await Deno.mkdir(`${publicPath}/js`, { recursive: true });
  await Deno.writeTextFile(`${publicPath}/index.html`, "<html>first</html>");
  await Deno.writeTextFile(`${publicPath}/app.css`, "body { color: red; }");
  await Deno.writeTextFile(`${publicPath}/js/test.js`, "export const n = 1;");
  const options = {
    addr: ADDR,
    key: KEY,
    stateDir,
    publicDir: pathToFileURL(`${publicPath}/`),
    log: () => {},
  };
  let web = await createWeb(options);
  try {
    for (const path of ["/", "/app.css", "/js/test.js"]) {
      const response = await web.handle(get(path));
      assertEquals(response.status, 200, path);
      assertEquals(response.headers.get("cache-control"), "no-cache");
      assertEquals(response.headers.get("x-content-type-options"), "nosniff");
      assert(
        response.headers.get("content-security-policy")?.includes("'self'"),
      );
      const body = await response.arrayBuffer();
      assertEquals(
        Number(response.headers.get("content-length")),
        body.byteLength,
      );
      const tag = response.headers.get("etag");
      assert(tag);
      assert(tag.startsWith('"') && tag.endsWith('"'));
      for (const value of [tag, `W/${tag}`, `"other", ${tag}`, "*"]) {
        const cached = await web.handle(get(path, {
          headers: { "if-none-match": value },
        }));
        assertEquals(cached.status, 304, `${path}: ${value}`);
        assertEquals(cached.headers.get("etag"), tag);
        assertEquals(cached.headers.get("cache-control"), "no-cache");
        assertEquals(cached.headers.get("x-content-type-options"), "nosniff");
        assertEquals(
          cached.headers.get("content-security-policy"),
          response.headers.get("content-security-policy"),
        );
        assertEquals(await cached.text(), "");
      }
    }
    const before = await web.handle(get("/js/test.js"));
    const oldTag = before.headers.get("etag");
    await before.body?.cancel();
    assert(oldTag);
    const original = await Deno.stat(`${publicPath}/js/test.js`);
    assert(original.mtime);
    await Deno.writeTextFile(`${publicPath}/js/test.js`, "export const n = 2;");
    await Deno.utime(
      `${publicPath}/js/test.js`,
      original.atime ?? original.mtime,
      original.mtime,
    );
    assertEquals(
      (await Deno.stat(`${publicPath}/js/test.js`)).mtime?.getTime(),
      original.mtime.getTime(),
    );
    web.close();
    web = await createWeb(options);
    const changed = await web.handle(get("/js/test.js", {
      headers: { "if-none-match": oldTag },
    }));
    assertEquals(changed.status, 200);
    assert(changed.headers.get("etag") !== oldTag);
    assertEquals(await changed.text(), "export const n = 2;");
  } finally {
    web.close();
    await Deno.remove(temp, { recursive: true });
  }
});

Deno.test("API responses stay no-store; signed-in media is private", async () => {
  const { stateDir, web } = await fixture();
  try {
    const session = await web.handle(get("/api/session", {
      headers: { "if-none-match": "*" },
    }));
    assertEquals(session.status, 200);
    assertEquals(session.headers.get("cache-control"), "no-store");
    assertEquals(await session.json(), { signedIn: false });
    const denied = await web.handle(get("/api/file?path=/x"));
    assertEquals(denied.status, 401);
    assertEquals(denied.headers.get("cache-control"), "no-store");
    const socket = await web.handle(get("/api/ws"));
    assertEquals(socket.status, 401);
    assertEquals(socket.headers.get("cache-control"), "no-store");
    const upload = await web.handle(get("/api/upload", { method: "POST" }));
    assertEquals(upload.status, 401);
    assertEquals(upload.headers.get("cache-control"), "no-store");
    const redirect = await web.handle(get(`/?key=${KEY}`));
    assertEquals(redirect.status, 303);
    assertEquals(redirect.headers.get("cache-control"), "no-store");
    const cookie = await signedInCookie(web);
    await Deno.writeTextFile(`${stateDir}/media/test.txt`, "private media");
    const media = await web.handle(get(
      `/api/file?path=${encodeURIComponent(`${stateDir}/media/test.txt`)}`,
      { headers: { cookie, "if-none-match": "*" } },
    ));
    assertEquals(media.status, 200);
    assertEquals(
      media.headers.get("cache-control"),
      "private, max-age=86400",
    );
    assertEquals(
      media.headers.get("content-security-policy"),
      "default-src 'none'; sandbox",
    );
    assertEquals(await media.text(), "private media");
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("page responses preload the private session on 200 and 304", async () => {
  const { stateDir, web } = await fixture();
  try {
    const cookie = await signedInCookie(web);
    const page = await web.handle(get("/"));
    const tag = page.headers.get("etag");
    assert(tag);
    const signedOutLink = "</api/session>; rel=preload; as=fetch; crossorigin";
    const signedInLink =
      "</api/session>; rel=preload; as=fetch; crossorigin, </api/bootstrap>; rel=preload; as=fetch; crossorigin";
    assertEquals(page.headers.get("link"), signedOutLink);
    const html = await page.text();
    const signedIn = await web.handle(get("/", { headers: { cookie } }));
    assertEquals(signedIn.headers.get("etag"), tag);
    assertEquals(signedIn.headers.get("link"), signedInLink);
    assertEquals(await signedIn.text(), html);
    const cached = await web.handle(get("/", {
      headers: { cookie, "if-none-match": tag },
    }));
    assertEquals(cached.status, 304);
    assertEquals(cached.headers.get("link"), signedInLink);
    assertEquals(cached.headers.get("cache-control"), "no-cache");
    const stylesheet = await web.handle(get("/app.css"));
    assertEquals(stylesheet.headers.get("link"), null);
    await stylesheet.body?.cancel();
    const redirect = await web.handle(get(`/?key=${KEY}`));
    assertEquals(redirect.status, 303);
    assertEquals(redirect.headers.get("link"), null);
    const session = await web.handle(
      get("/api/session", { headers: { cookie } }),
    );
    assertEquals(session.headers.get("cache-control"), "no-store");
    assertEquals(await session.json(), { signedIn: true });
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("assets are compressed per coding with their own tags", async () => {
  const { stateDir, web } = await fixture();
  try {
    for (const path of ["/", "/app.css", "/js/app.js"]) {
      const plain = await web.handle(get(path));
      const tag = plain.headers.get("etag");
      const body = await plain.text();
      assert(tag);
      assertEquals(plain.headers.get("content-encoding"), null);
      assertEquals(plain.headers.get("vary"), "Accept-Encoding");
      const tags = new Set([tag]);
      for (
        const [accept, coding, format] of [
          ["gzip, br", "br", "brotli"],
          ["gzip, deflate", "gzip", "gzip"],
          ["br;q=0, gzip;q=0.5", "gzip", "gzip"],
        ] as const
      ) {
        const response = await web.handle(get(path, {
          headers: { "accept-encoding": accept },
        }));
        assertEquals(response.status, 200);
        assertEquals(response.headers.get("content-encoding"), coding);
        assertEquals(response.headers.get("vary"), "Accept-Encoding");
        assertEquals(
          response.headers.get("cache-control"),
          plain.headers.get("cache-control"),
        );
        assertEquals(
          response.headers.get("content-security-policy"),
          plain.headers.get("content-security-policy"),
        );
        const coded = new Uint8Array(await response.arrayBuffer());
        assertEquals(
          Number(response.headers.get("content-length")),
          coded.byteLength,
        );
        assert(coded.byteLength < new TextEncoder().encode(body).byteLength);
        const decoded = await new Response(
          new Blob([coded]).stream().pipeThrough(
            new DecompressionStream(format),
          ),
        ).text();
        assertEquals(decoded, body);
        const codedTag = response.headers.get("etag");
        assert(codedTag && codedTag !== tag);
        tags.add(codedTag);
        const cached = await web.handle(get(path, {
          headers: { "accept-encoding": accept, "if-none-match": codedTag },
        }));
        assertEquals(cached.status, 304);
        assertEquals(cached.headers.get("etag"), codedTag);
        assertEquals(cached.headers.get("vary"), "Accept-Encoding");
        // The plain tag does not validate the compressed copy.
        const stale = await web.handle(get(path, {
          headers: { "accept-encoding": accept, "if-none-match": tag },
        }));
        assertEquals(stale.status, 200);
        await stale.body?.cancel();
      }
      assertEquals(tags.size, 3);
      for (const accept of ["identity", "br;q=0, gzip;q=0", "*;q=0"]) {
        const none = await web.handle(get(path, {
          headers: { "accept-encoding": accept },
        }));
        assertEquals(none.headers.get("content-encoding"), null, accept);
        assertEquals(none.headers.get("etag"), tag);
        assertEquals(await none.text(), body);
      }
    }
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("without brotli support a client that offers it gets gzip", () => {
  assertEquals(pickCoding("gzip, deflate, br", false), "gzip");
  assertEquals(pickCoding("br", false), null);
  assertEquals(pickCoding("gzip, deflate, br", true), "br");
});

Deno.test("media from /api/file is never recompressed", async () => {
  const { stateDir, web } = await fixture();
  try {
    const cookie = await signedInCookie(web);
    await Deno.writeTextFile(`${stateDir}/media/test.txt`, "x".repeat(4096));
    const media = await web.handle(get(
      `/api/file?path=${encodeURIComponent(`${stateDir}/media/test.txt`)}`,
      { headers: { cookie, "accept-encoding": "gzip, br" } },
    ));
    assertEquals(media.status, 200);
    assertEquals(media.headers.get("content-encoding"), null);
    assertEquals((await media.text()).length, 4096);
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("modulepreload lists the entrypoint's runtime import graph", async () => {
  const publicDir = new URL("./public/", import.meta.url);
  const html = await Deno.readTextFile(new URL("index.html", publicDir));
  const entries = [...html.matchAll(
    /<script type="module" src="(\/js\/[^\"]+)">/g,
  )];
  assertEquals(entries.length, 1, "expected exactly one module entrypoint");
  const entry = new URL(entries[0][1].slice(1), publicDir).href;
  const preloads = [...html.matchAll(
    /<link rel="modulepreload" href="(\/js\/[^\"]+)">/g,
  )].map((match) => match[1]);
  assertEquals(new Set(preloads).size, preloads.length, "duplicate preload");
  const result = await new Deno.Command(Deno.execPath(), {
    args: ["info", "--frozen", "--json", entry],
    stdout: "piped",
    stderr: "piped",
  }).output();
  assert(result.success, new TextDecoder().decode(result.stderr));
  const graph = JSON.parse(new TextDecoder().decode(result.stdout)) as {
    modules: Array<{
      specifier: string;
      dependencies?: Array<{ code?: { specifier: string } }>;
    }>;
  };
  const modules = new Map(graph.modules.map((item) => [item.specifier, item]));
  const visited = new Set<string>();
  function visit(specifier: string) {
    if (visited.has(specifier)) return;
    const module = modules.get(specifier);
    assert(module, `missing import ${specifier}`);
    assert(specifier.startsWith(new URL("js/", publicDir).href), specifier);
    visited.add(specifier);
    for (const dependency of module.dependencies ?? []) {
      if (dependency.code) visit(dependency.code.specifier);
    }
  }
  visit(entry);
  visited.delete(entry);
  const paths = [...visited].map((url) => `/js/${url.split("/").pop()}`);
  assertEquals(preloads.sort(), paths.sort());
});

Deno.test("boot script runs synchronously before the stylesheet", async () => {
  const publicDir = new URL("./public/", import.meta.url);
  const html = await Deno.readTextFile(new URL("index.html", publicDir));
  const head = html.slice(0, html.indexOf("</head>"));
  const boot = head.indexOf('<script src="/js/boot.js"></script>');
  assert(boot > 0, "boot.js is a classic script in <head>");
  assert(boot < head.indexOf('<link rel="stylesheet"'));
  // A module or deferred boot script would run after the first paint.
  assertEquals([...head.matchAll(/<script\b/g)].length, 2);
  const source = await Deno.readTextFile(new URL("js/boot.js", publicDir));
  assert(!/^\s*(?:import|export)\b/m.test(source), "boot.js is not a module");
});

Deno.test("a POST from another origin is refused", async () => {
  const { stateDir, web } = await fixture();
  try {
    const res = await web.handle(get("/api/signin", {
      method: "POST",
      body: JSON.stringify({ key: KEY }),
      headers: { origin: "https://evil.example", host: "100.64.0.1:3440" },
    }));
    assertEquals(res.status, 403);
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("canonicalHost folds the forms of one address together", () => {
  assertEquals(canonicalHost("100.64.0.1:3440"), "100.64.0.1:3440");
  assertEquals(canonicalHost("[::ffff:7f00:1]:3440"), "127.0.0.1:3440");
  assertEquals(canonicalHost("[::FFFF:127.0.0.1]:3440"), "127.0.0.1:3440");
  assertEquals(canonicalHost("[FD7A:0::1]:3440"), "[fd7a::1]:3440");
  assertEquals(canonicalHost("100.64.0.1:80"), "100.64.0.1");
  assertEquals(canonicalHost("Box:3440"), "box:3440");
  assertEquals(canonicalHost("evil@100.64.0.1:3440"), null);
  assertEquals(canonicalHost("100.64.0.1:3440/x"), null);
  assertEquals(canonicalHost("100.64.0.1:99999"), null);
});

Deno.test("only the configured Host reaches any route", async () => {
  const { stateDir, web } = await fixture("127.0.0.1:3440");
  try {
    for (const host of ["127.0.0.1:3440", "[::ffff:7f00:1]:3440"]) {
      const page = await web.handle(
        get("/", { headers: { host } }, "127.0.0.1:3440"),
      );
      assertEquals(page.status, 200, host);
      await page.body?.cancel();
    }
    const cookie = await signedInCookie(web, "127.0.0.1:3440");
    for (const host of ["localhost:3440", "127.0.0.1:3441", "[::1]:3440"]) {
      for (
        const [method, path] of [
          ["GET", "/"],
          ["GET", "/app.css"],
          ["GET", "/js/app.js"],
          ["GET", "/api/session"],
          ["GET", "/api/file?path=/x"],
          ["GET", "/api/ws"],
          ["POST", "/api/signout"],
        ]
      ) {
        const res = await web.handle(
          new Request(`http://${host}${path}`, {
            method,
            headers: {
              host,
              cookie,
              origin: `http://${host}`,
              upgrade: "websocket",
            },
          }),
        );
        assertEquals(res.status, 421, `${host} ${method} ${path}`);
      }
    }
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("a rebound or cross-site sign-in cannot lock out the key", async () => {
  const { stateDir, web } = await fixture();
  try {
    const rebound = "rebind.example:3440";
    for (let i = 0; i < 12; i++) {
      const headers = { host: rebound, origin: `http://${rebound}` };
      const link = await web.handle(
        new Request(`http://${rebound}/?key=wrong`, { headers }),
      );
      const post = await web.handle(
        new Request(`http://${rebound}/api/signin`, {
          method: "POST",
          headers,
          body: JSON.stringify({ key: "wrong" }),
        }),
      );
      assertEquals([link.status, post.status], [421, 421]);
    }
    for (const site of ["cross-site", "same-site"]) {
      for (let i = 0; i < 12; i++) {
        const link = await web.handle(get("/?key=wrong", {
          headers: { "sec-fetch-site": site },
        }));
        const post = await web.handle(get("/api/signin", {
          method: "POST",
          headers: { "sec-fetch-site": site },
          body: JSON.stringify({ key: "wrong" }),
        }));
        assertEquals([link.status, post.status], [403, 403], site);
      }
      const right = await web.handle(get(`/?key=${KEY}`, {
        headers: { "sec-fetch-site": site },
      }));
      assertEquals(right.status, 403, site);
    }
    for (let i = 0; i < 12; i++) {
      const post = await web.handle(get("/api/signin", {
        method: "POST",
        headers: { origin: "http://other.example" },
        body: JSON.stringify({ key: "wrong" }),
      }));
      assertEquals(post.status, 403);
    }
    for (const site of ["none", "same-origin"]) {
      const link = await web.handle(get(`/?key=${KEY}`, {
        headers: { "sec-fetch-site": site },
      }));
      assertEquals(link.status, 303, site);
    }
    const viaLink = await web.handle(get(`/?key=${KEY}`));
    assertEquals(viaLink.status, 303);
    assert((await signedInCookie(web)).startsWith("enil_web="));
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("a served request names its Host on the wire", async () => {
  const { stateDir, web, server, addr } = await served();
  try {
    const exchange = async (host: string) => {
      const conn = await Deno.connect({
        hostname: "127.0.0.1",
        port: server.addr.port,
      });
      try {
        await conn.write(new TextEncoder().encode(
          `GET /?key=wrong HTTP/1.1\r\nHost: ${host}\r\n` +
            "Connection: close\r\n\r\n",
        ));
        const bytes = new Uint8Array(4096);
        const size = await conn.read(bytes);
        return new TextDecoder().decode(bytes.subarray(0, size ?? 0));
      } finally {
        conn.close();
      }
    };
    for (let i = 0; i < 12; i++) {
      assert((await exchange(`rebind.example:${server.addr.port}`))
        .startsWith("HTTP/1.1 421"));
    }
    assert((await exchange(addr)).startsWith("HTTP/1.1 401"));
    const right = await fetch(`http://${addr}/?key=${KEY}`, {
      redirect: "manual",
    });
    await right.body?.cancel();
    assertEquals(right.status, 303);
  } finally {
    web.close();
    await server.shutdown();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("POST and WebSocket origins include scheme and normalize host case", async () => {
  const addr = "box:3440";
  const { stateDir, web } = await fixture(addr);
  try {
    const cookie = await signedInCookie(web, addr);
    for (
      const [origin, host, expected] of [
        ["null", "box:3440", 403],
        ["https://box:3440", "box:3440", 403],
        ["http://evil:3440", "evil:3440", 421],
        ["http://BOX:3440", "BOX:3440", 204],
      ] as const
    ) {
      const headers = { cookie, origin, host };
      const post = await web.handle(get("/api/signout", {
        method: "POST",
        headers,
      }, addr));
      const ws = await web.handle(get("/api/ws", { headers }, addr));
      assertEquals(post.status, expected);
      assertEquals(ws.status, expected === 204 ? 400 : expected);
    }
    const withoutOrigin = { cookie, host: "box:3440" };
    assertEquals(
      (await web.handle(get("/api/signout", {
        method: "POST",
        headers: withoutOrigin,
      }, addr))).status,
      204,
    );
    assertEquals(
      (await web.handle(get("/api/ws", {
        headers: withoutOrigin,
      }, addr))).status,
      400,
    );
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("/api/file serves media and the QR, never storage.json", async () => {
  const { stateDir, web } = await fixture();
  try {
    const cookie = await signedInCookie(web);
    const file = async (path: string) => {
      const res = await web.handle(
        get(`/api/file?path=${encodeURIComponent(path)}`, {
          headers: { cookie },
        }),
      );
      await res.body?.cancel();
      return res;
    };
    await Deno.symlink(
      `${stateDir}/storage.json`,
      `${stateDir}/media/link.jpg`,
    );
    await Deno.writeFile(
      `${stateDir}/qr-1.png`,
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0]),
    );
    await Deno.writeTextFile(
      `${stateDir}/media/page.jpg`,
      "<html><script>alert(1)</script></html>",
    );
    assertEquals((await file(`${stateDir}/storage.json`)).status, 404);
    assertEquals((await file(`${stateDir}/media/link.jpg`)).status, 404);
    assertEquals(
      (await file(`${stateDir}/media/../storage.json`)).status,
      404,
    );
    const qr = await file(`${stateDir}/qr-1.png`);
    assertEquals(qr.status, 200);
    assertEquals(qr.headers.get("content-type"), "image/png");
    const page = await file(`${stateDir}/media/page.jpg`);
    assertEquals(page.headers.get("content-type"), "application/octet-stream");
    assert(page.headers.get("content-disposition")?.startsWith("attachment"));
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("a download name is one path component with a proven type", () => {
  assertEquals(downloadName(null, "123", "image/png"), "123");
  assertEquals(downloadName("", "123", null), "123");
  assertEquals(downloadName("line-123", "123", "image/png"), "line-123.png");
  assertEquals(downloadName("voice.m4a", "123", "video/mp4"), "voice.m4a");
  assertEquals(downloadName("../../etc/passwd", "1", null), "passwd");
  assertEquals(downloadName("a\u0000b.txt", "1", null), "ab.txt");
  assertEquals(downloadName(".env", "1", "image/jpeg"), ".env.jpg");
});

Deno.test("/api/file names a download as the page asks", async () => {
  const { stateDir, web } = await fixture();
  try {
    const cookie = await signedInCookie(web);
    const path = `${stateDir}/media/9001`;
    await Deno.writeFile(
      path,
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0]),
    );
    const res = await web.handle(
      get(
        `/api/file?path=${encodeURIComponent(path)}&download=1&name=${
          encodeURIComponent("照片")
        }`,
        { headers: { cookie } },
      ),
    );
    await res.body?.cancel();
    assertEquals(res.status, 200);
    assertEquals(
      res.headers.get("content-disposition"),
      `attachment; filename="__.png"; filename*=UTF-8''${
        encodeURIComponent("照片.png")
      }`,
    );
    const denied = await web.handle(
      get(`/api/file?path=${encodeURIComponent(path)}&download=1&name=x`),
    );
    await denied.body?.cancel();
    assertEquals(denied.status, 401);
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("/api/open serves whitelisted files inline and keeps download/CSRF guards", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "enil-open-" });
  await Deno.mkdir(`${stateDir}/media`, { recursive: true });
  await Deno.writeTextFile(
    `${stateDir}/state.json`,
    JSON.stringify({ login: { status: "ok" }, chats: [] }),
  );
  const docxPath = `${stateDir}/media/m-docx`;
  const pdfPath = `${stateDir}/media/m-pdf`;
  const fakeDocxPath = `${stateDir}/media/m-fake`;
  await Deno.writeFile(
    docxPath,
    new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0, 0, 0]),
  );
  await Deno.writeFile(pdfPath, new TextEncoder().encode("%PDF-1.7\n"));
  await Deno.writeTextFile(
    fakeDocxPath,
    "<html><script>alert(1)</script></html>",
  );
  const paths = new Map([
    ["m-docx", docxPath],
    ["m-pdf", pdfPath],
    ["m-fake", fakeDocxPath],
  ]);
  let releaseSlow: (() => void) | undefined;
  const slowGate = new Promise<void>((resolve) => {
    releaseSlow = resolve;
  });
  const web = await createWeb({
    addr: ADDR,
    key: KEY,
    stateDir,
    log: () => {},
    localBus: {
      dispatch: async (req) => {
        if (req.cmd === "download") {
          const id = String(req.messageId || "");
          if (id === "m-expired") {
            return {
              ok: false,
              error: "檔案已過期（LINE 只保留 7 天）",
              errorCode: "FILE_EXPIRED",
            };
          }
          if (id === "m-unsent") {
            return {
              ok: false,
              error: "訊息已收回",
              errorCode: "MESSAGE_ALREADY_UNSENT",
            };
          }
          if (id === "m-slow") {
            await slowGate;
            return { ok: true, data: { path: docxPath } };
          }
          const p = paths.get(id);
          return p ? { ok: true, data: { path: p } } : {
            ok: false,
            error: "訊息不在快取裡",
            errorCode: "MESSAGE_NOT_IN_CACHE",
          };
        }
        return { ok: true, data: {} };
      },
      subscribe: () => () => {},
      eventsFrame: () => null,
    },
  });
  try {
    const cookie = await signedInCookie(web);
    assertEquals(
      (await web.handle(get("/api/open?chat=c1&messageId=m-docx"))).status,
      401,
    );
    const cross = await web.handle(
      get("/api/open?chat=c1&messageId=m-docx", {
        headers: { cookie, "sec-fetch-site": "cross-site" },
      }),
    );
    await cross.body?.cancel();
    assertEquals(cross.status, 403);
    const bad = await web.handle(
      get("/api/open?chat=bad/chat&messageId=m-docx", { headers: { cookie } }),
    );
    await bad.body?.cancel();
    assertEquals(bad.status, 400);

    const docxRes = await web.handle(
      get(
        `/api/open?chat=c1&messageId=m-docx&name=${
          encodeURIComponent("報告4.docx")
        }`,
        { headers: { cookie, "sec-fetch-site": "same-origin" } },
      ),
    );
    await docxRes.body?.cancel();
    assertEquals(docxRes.status, 200);
    assertEquals(
      docxRes.headers.get("content-type"),
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    assert(docxRes.headers.get("content-disposition")?.startsWith("inline;"));

    const pdfRes = await web.handle(
      get("/api/open?chat=c1&messageId=m-pdf&name=report.pdf", {
        headers: { cookie },
      }),
    );
    await pdfRes.body?.cancel();
    assertEquals(pdfRes.status, 200);
    assertEquals(pdfRes.headers.get("content-type"), "application/pdf");
    assertEquals(pdfRes.headers.get("content-security-policy"), PDF_OPEN_CSP);
    assert(pdfRes.headers.get("content-disposition")?.startsWith("inline;"));

    const pdfNoExtRes = await web.handle(
      get("/api/open?chat=c1&messageId=m-pdf&name=report", {
        headers: { cookie },
      }),
    );
    await pdfNoExtRes.body?.cancel();
    assertEquals(pdfNoExtRes.status, 200);
    assertEquals(pdfNoExtRes.headers.get("content-type"), "application/pdf");
    assertEquals(
      pdfNoExtRes.headers.get("content-disposition"),
      `inline; filename="report.pdf"; filename*=UTF-8''report.pdf`,
    );

    const fakeRes = await web.handle(
      get("/api/open?chat=c1&messageId=m-fake&name=fake.docx", {
        headers: { cookie },
      }),
    );
    await fakeRes.body?.cancel();
    assertEquals(fakeRes.status, 200);
    assertEquals(
      fakeRes.headers.get("content-type"),
      "application/octet-stream",
    );
    assert(
      fakeRes.headers.get("content-disposition")?.startsWith("attachment;"),
    );

    const dlRes = await web.handle(
      get("/api/open?chat=c1&messageId=m-docx&name=4.docx&download=1", {
        headers: { cookie },
      }),
    );
    await dlRes.body?.cancel();
    assertEquals(dlRes.status, 200);
    assert(dlRes.headers.get("content-disposition")?.startsWith("attachment;"));

    const missingRes = await web.handle(
      get("/api/open?chat=c1&messageId=m-missing", { headers: { cookie } }),
    );
    await missingRes.body?.cancel();
    assertEquals(missingRes.status, 404);

    const unsentRes = await web.handle(
      get("/api/open?chat=c1&messageId=m-unsent", { headers: { cookie } }),
    );
    await unsentRes.body?.cancel();
    assertEquals(unsentRes.status, 404);

    const expiredRes = await web.handle(
      get("/api/open?chat=c1&messageId=m-expired", { headers: { cookie } }),
    );
    await expiredRes.body?.cancel();
    assertEquals(expiredRes.status, 410);

    const slowRequests = Array.from(
      { length: 8 },
      () =>
        web.handle(
          get("/api/open?chat=c1&messageId=m-slow&name=slow.docx", {
            headers: { cookie },
          }),
        ),
    );
    await Promise.resolve();
    const busyRes = await web.handle(
      get("/api/open?chat=c1&messageId=m-docx&name=busy.docx", {
        headers: { cookie },
      }),
    );
    await busyRes.body?.cancel();
    assertEquals(busyRes.status, 503);
    releaseSlow?.();
    const slowResponses = await Promise.all(slowRequests);
    for (const r of slowResponses) {
      await r.body?.cancel();
      assertEquals(r.status, 200);
    }
  } finally {
    releaseSlow?.();
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("file reads reject hard links and a file swapped before open", async () => {
  const { stateDir, web } = await fixture();
  const secret = `${stateDir}/storage.json`;
  const linked = `${stateDir}/media/hard-link`;
  const target = `${stateDir}/media/race`;
  const open = Deno.open;
  try {
    const cookie = await signedInCookie(web);
    const request = (path: string) =>
      web.handle(get(`/api/file?path=${encodeURIComponent(path)}`, {
        headers: { cookie },
      }));
    await Deno.link(secret, linked);
    assertEquals((await request(linked)).status, 404);
    await Deno.remove(linked);
    await Deno.writeTextFile(target, "public media");
    Object.defineProperty(Deno, "open", {
      configurable: true,
      value: async (path: string | URL, options?: Deno.OpenOptions) => {
        if (path === target) {
          await Deno.remove(target);
          await Deno.symlink(secret, target);
        }
        return await open(path, options);
      },
    });
    assertEquals((await request(target)).status, 404);
  } finally {
    Object.defineProperty(Deno, "open", { configurable: true, value: open });
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("uploads share a quota across restarts and concurrent requests", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "enil-web-quota-" });
  const old = `${stateDir}/media/web-uploads/old`;
  await Deno.mkdir(old, { recursive: true });
  const sparse = await Deno.open(`${old}/large`, { write: true, create: true });
  await sparse.truncate(1024 * 1024 * 1024 - 3);
  sparse.close();
  const uploads = await Uploads.open(stateDir);
  const upload = (body: Uint8Array<ArrayBuffer>) =>
    uploads.receive(
      new Request("http://box/api/upload", { method: "POST", body }),
      new URL("http://box/api/upload?name=test"),
    );
  try {
    const results = await Promise.all([
      upload(new Uint8Array([1, 2])),
      upload(new Uint8Array([3, 4])),
    ]);
    assertEquals(results.map((r) => r.status).sort(), [200, 507]);
    const success = results.find((r) => r.status === 200)!;
    const { path } = await success.json();
    await uploads.discard(path);
    const retry = await upload(new Uint8Array([5, 6]));
    assertEquals(retry.status, 200);
    await retry.body?.cancel();
  } finally {
    uploads.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("uploads cap active streams and remove interrupted files", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "enil-web-stream-" });
  const uploads = await Uploads.open(stateDir);
  const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
  const upload = () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controllers.push(controller);
        controller.enqueue(new Uint8Array([1]));
      },
    });
    return uploads.receive(
      new Request("http://box/api/upload", { method: "POST", body }),
      new URL("http://box/api/upload?name=test"),
    );
  };
  try {
    const pending = Array.from({ length: 4 }, upload);
    assertEquals((await upload()).status, 503);
    for (const controller of controllers) controller.error(new Error("closed"));
    assertEquals((await Promise.all(pending)).map((r) => r.status), [
      400,
      400,
      400,
      400,
    ]);
    const entries = [];
    for await (const entry of Deno.readDir(uploads.dir)) {
      entries.push(entry.name);
    }
    assertEquals(entries, []);
    const declared = await uploads.receive(
      new Request("http://box/api/upload", {
        method: "POST",
        body: "x",
        headers: { "content-length": "1073741825" },
      }),
      new URL("http://box/api/upload?name=test"),
    );
    assertEquals(declared.status, 413);
  } finally {
    uploads.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("idle uploads time out and closing cancels active uploads", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "enil-web-idle-" });
  const uploads = await Uploads.open(stateDir, 20, 60);
  const upload = () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1]));
      },
    });
    return uploads.receive(
      new Request("http://box/api/upload", { method: "POST", body }),
      new URL("http://box/api/upload?name=test"),
    );
  };
  try {
    assertEquals((await upload()).status, 408);
    let timer: ReturnType<typeof setInterval> | undefined;
    const trickle = new ReadableStream<Uint8Array>({
      start(controller) {
        timer = setInterval(() => controller.enqueue(new Uint8Array([1])), 5);
      },
      cancel() {
        clearInterval(timer);
      },
    });
    assertEquals(
      (await uploads.receive(
        new Request("http://box/api/upload", { method: "POST", body: trickle }),
        new URL("http://box/api/upload?name=test"),
      )).status,
      408,
    );
    clearInterval(timer);
    const pending = upload();
    uploads.close();
    assertEquals((await pending).status, 400);
    const entries = [];
    for await (const entry of Deno.readDir(uploads.dir)) {
      entries.push(entry.name);
    }
    assertEquals(entries, []);
  } finally {
    uploads.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("the WebSocket bridge relays, and refuses what a browser may not ask", async () => {
  const { stateDir, web, server, addr } = await served();
  const seen: string[] = [];
  let daemonClosed = false;
  const daemon = Deno.listen({ transport: "unix", path: `${stateDir}/sock` });
  (async () => {
    for await (const conn of daemon) {
      (async () => {
        const lines = conn.readable.pipeThrough(new TextDecoderStream())
          .pipeThrough(new TextLineStream());
        const enc = new TextEncoder();
        try {
          for await (const line of lines) {
            seen.push(line);
            const req = JSON.parse(line);
            await conn.write(
              enc.encode(JSON.stringify({ id: req.id, ok: true }) + "\n"),
            );
          }
        } finally {
          daemonClosed = true;
        }
      })().catch(() => {});
    }
  })().catch(() => {});
  try {
    const cookie = await signedInCookie(web, addr);
    const port = server.addr.port;
    const upload = await web.handle(
      get("/api/upload?name=a.txt", {
        method: "POST",
        body: "hello",
        headers: { cookie },
      }, addr),
    );
    const { path } = await upload.json();
    assert(path.startsWith(await Deno.realPath(`${stateDir}/media`)));

    // A browser on another site cannot open it with the user's cookie.
    const evil = await fetch(`http://127.0.0.1:${port}/api/ws`, {
      headers: {
        cookie,
        origin: "https://evil.example",
        upgrade: "websocket",
        connection: "upgrade",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        "sec-websocket-version": "13",
      },
    });
    await evil.body?.cancel();
    assertEquals(evil.status, 403);

    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws`, {
      headers: { cookie, origin: `http://127.0.0.1:${port}` },
    });
    const frames: Record<string, unknown>[] = [];
    const wantId = (id: number) =>
      new Promise<Record<string, unknown>>((resolve) => {
        const check = () => {
          const hit = frames.find((f) => f.id === id);
          if (hit) resolve(hit);
          else setTimeout(check, 10);
        };
        check();
      });
    ws.onmessage = (ev) => frames.push(JSON.parse(ev.data));
    await new Promise((r) => ws.onopen = r);
    ws.send(JSON.stringify({ id: 1, cmd: "probeClipboardImage", chat: "c" }));
    ws.send(
      JSON.stringify({
        id: 2,
        cmd: "sendFile",
        chat: "c",
        path: `${stateDir}/storage.json`,
      }),
    );
    ws.send(JSON.stringify({ id: 3, cmd: "sendFile", chat: "c", path }));
    ws.send(JSON.stringify({ id: 4, cmd: "history", chat: "c" }));
    assertEquals((await wantId(1)).ok, false);
    assertEquals((await wantId(2)).ok, false);
    assertEquals((await wantId(3)).ok, true);
    assertEquals((await wantId(4)).ok, true);
    assert(frames.some((f) => f.web === "state"));
    assertEquals(seen.map((l) => JSON.parse(l).id), [3, 4]);
    // The daemon has answered the send, so the upload is gone.
    await Deno.stat(path).then(
      () => Promise.reject(new Error("upload kept")),
      () => {},
    );
    const closed = new Promise<CloseEvent>((r) => ws.onclose = r);
    web.close();
    assertEquals((await closed).code, 1001);
    assertEquals((await web.handle(get("/api/session"))).status, 503);
    for (let i = 0; i < 100 && !daemonClosed; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert(daemonClosed);
  } finally {
    web.close();
    daemon.close();
    await server.shutdown();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("the bridge caps concurrent daemon connections and frees slots", async () => {
  const { stateDir, web, server, addr } = await served();
  const daemon = Deno.listen({ transport: "unix", path: `${stateDir}/sock` });
  const peers: Deno.UnixConn[] = [];
  const accept = (async () => {
    for await (const conn of daemon) peers.push(conn);
  })().catch(() => {});
  const sockets: WebSocket[] = [];
  try {
    const cookie = await signedInCookie(web, addr);
    const port = server.addr.port;
    const open = async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws`, {
        headers: { cookie, origin: `http://127.0.0.1:${port}` },
      });
      sockets.push(ws);
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = () => reject(new Error("WebSocket did not open"));
      });
      return ws;
    };
    for (let i = 0; i < 32; i++) await open();
    const refused = await fetch(`http://127.0.0.1:${port}/api/ws`, {
      headers: {
        cookie,
        origin: `http://127.0.0.1:${port}`,
        upgrade: "websocket",
        connection: "upgrade",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        "sec-websocket-version": "13",
      },
    });
    assertEquals(refused.status, 503);
    await refused.body?.cancel();
    const firstClosed = new Promise<void>((r) =>
      sockets[0].onclose = () => r()
    );
    sockets[0].close();
    await firstClosed;
    await open();
  } finally {
    web.close();
    for (const ws of sockets) {
      if (ws.readyState === WebSocket.OPEN) ws.close();
    }
    daemon.close();
    await accept;
    for (const peer of peers) {
      try {
        peer.close();
      } catch { /* already closed */ }
    }
    await server.shutdown();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("the bridge bounds frames and the queue behind a slow daemon", async () => {
  const { stateDir, web, server, addr } = await served();
  const daemon = Deno.listen({ transport: "unix", path: `${stateDir}/sock` });
  const peers: Deno.UnixConn[] = [];
  const accept = (async () => {
    for await (const conn of daemon) peers.push(conn);
  })().catch(() => {});
  const sockets: WebSocket[] = [];
  try {
    const cookie = await signedInCookie(web, addr);
    const port = server.addr.port;
    const open = async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws`, {
        headers: { cookie, origin: `http://127.0.0.1:${port}` },
      });
      sockets.push(ws);
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = () => reject(new Error("WebSocket did not open"));
      });
      return ws;
    };
    const large = await open();
    const largeClosed = new Promise<CloseEvent>((r) => large.onclose = r);
    large.send(new Uint8Array([1, 2, 3]));
    large.send(JSON.stringify({ cmd: "history", x: "x".repeat(1024 * 1024) }));
    assertEquals((await largeClosed).code, 4003);

    const connect = Deno.connect;
    let release!: () => void;
    const waitForDaemon = new Promise<void>((r) => release = r);
    Object.defineProperty(Deno, "connect", {
      configurable: true,
      value: async (options: Deno.UnixConnectOptions) => {
        await waitForDaemon;
        return await connect(options);
      },
    });
    try {
      const slow = await open();
      const slowClosed = new Promise<CloseEvent>((r) => slow.onclose = r);
      const frame = JSON.stringify({ cmd: "history" });
      const acceptedFrames = BRIDGE_ORDINARY_QUEUE_MAX +
        BRIDGE_MEDIA_QUEUE_MAX + BRIDGE_MEMBERS_QUEUE_MAX;
      for (let i = 0; i < acceptedFrames + 1; i++) slow.send(frame);
      assertEquals((await slowClosed).code, 4004);
    } finally {
      release();
      Object.defineProperty(Deno, "connect", {
        configurable: true,
        value: connect,
      });
    }
  } finally {
    web.close();
    for (const ws of sockets) {
      if (ws.readyState === WebSocket.OPEN) ws.close();
    }
    daemon.close();
    await accept;
    for (const peer of peers) {
      try {
        peer.close();
      } catch { /* already closed */ }
    }
    await server.shutdown();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("duplicate request IDs cannot release an upload on another reply", async () => {
  const { stateDir, web, server, addr } = await served();
  const daemon = Deno.listen({ transport: "unix", path: `${stateDir}/sock` });
  let peer: Deno.UnixConn | undefined;
  try {
    const cookie = await signedInCookie(web, addr);
    const upload = await web.handle(get("/api/upload?name=test", {
      method: "POST",
      headers: { cookie },
      body: "hello",
    }, addr));
    const { path } = await upload.json();
    const port = server.addr.port;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws`, {
      headers: { cookie, origin: `http://127.0.0.1:${port}` },
    });
    const opened = new Promise<void>((r) => ws.onopen = () => r());
    peer = await daemon.accept();
    const reader = peer.readable.pipeThrough(new TextDecoderStream())
      .pipeThrough(new TextLineStream()).getReader();
    await opened;
    ws.send(JSON.stringify({ id: 123, cmd: "history" }));
    assertEquals(JSON.parse((await reader.read()).value!).cmd, "history");
    const closed = new Promise<CloseEvent>((r) => ws.onclose = r);
    ws.send(JSON.stringify({ id: 123, cmd: "sendFile", path, chat: "c" }));
    assertEquals((await closed).code, 4004);
    assert((await Deno.stat(path)).isFile);
    assertEquals((await reader.read()).done, true);
    reader.releaseLock();
  } finally {
    web.close();
    try {
      peer?.close();
    } catch { /* already closed */ }
    daemon.close();
    await server.shutdown();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("an upload is claimed by one sendFile across connections", async () => {
  const { stateDir, web, server, addr } = await served();
  const seen: Record<string, unknown>[] = [];
  let answerSend!: (ok: boolean) => void;
  const daemon = Deno.listen({ transport: "unix", path: `${stateDir}/sock` });
  const peers: Deno.UnixConn[] = [];
  const accept = (async () => {
    for await (const conn of daemon) {
      peers.push(conn);
      (async () => {
        const lines = conn.readable.pipeThrough(new TextDecoderStream())
          .pipeThrough(new TextLineStream());
        const enc = new TextEncoder();
        for await (const line of lines) {
          const req = JSON.parse(line);
          seen.push(req);
          // A send is held until the test answers it, like a slow upload.
          const ok = req.cmd === "sendFile"
            ? await new Promise<boolean>((r) => answerSend = r)
            : true;
          await conn.write(
            enc.encode(JSON.stringify({ id: req.id, ok }) + "\n"),
          );
        }
      })().catch(() => {});
    }
  })().catch(() => {});
  const sockets: WebSocket[] = [];
  try {
    const cookie = await signedInCookie(web, addr);
    const port = server.addr.port;
    const uploadFile = async () => {
      const res = await web.handle(get("/api/upload?name=a.txt", {
        method: "POST",
        headers: { cookie },
        body: "hello",
      }, addr));
      return (await res.json()).path as string;
    };
    const open = async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws`, {
        headers: { cookie, origin: `http://127.0.0.1:${port}` },
      });
      sockets.push(ws);
      const frames: Record<string, unknown>[] = [];
      ws.onmessage = (ev) => frames.push(JSON.parse(ev.data));
      await new Promise((r) => ws.onopen = r);
      const reply = (id: number) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          const deadline = Date.now() + 5_000;
          const check = () => {
            const hit = frames.find((f) => f.id === id);
            if (hit) resolve(hit);
            else if (Date.now() > deadline) reject(new Error(`no reply ${id}`));
            else setTimeout(check, 10);
          };
          check();
        });
      const sendFile = (id: number, path: string) => {
        ws.send(JSON.stringify({ id, cmd: "sendFile", chat: "c", path }));
        return reply(id);
      };
      return { ws, reply, sendFile };
    };
    const sends = () => seen.filter((r) => r.cmd === "sendFile").length;
    const waitForSends = async (n: number) => {
      for (let i = 0; i < 200 && sends() < n; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assertEquals(sends(), n);
    };

    const path = await uploadFile();
    const a = await open(), b = await open();
    const first = a.sendFile(1, path);
    await waitForSends(1);
    // Another connection, and the same connection again, are both refused,
    // and neither refusal removes the file the first send is reading.
    const refused = {
      ok: false,
      code: "WEB_UPLOAD_ALREADY_SENT",
      error: "每個從網頁上傳的檔案只能傳送一次",
    };
    assertEquals(await b.sendFile(1, path), { id: 1, ...refused });
    assertEquals(await a.sendFile(2, path), { id: 2, ...refused });
    assert((await Deno.stat(path)).isFile);
    assertEquals(sends(), 1);

    // The holder's failed send still discards the upload, as before; the
    // page retries by uploading the file again, and that upload can be sent.
    answerSend(false);
    assertEquals((await first).ok, false);
    await Deno.stat(path).then(
      () => Promise.reject(new Error("upload kept")),
      () => {},
    );
    const retry = await uploadFile();
    assert(retry !== path);
    const second = b.sendFile(2, retry);
    await waitForSends(2);
    answerSend(true);
    assertEquals((await second).ok, true);
    await Deno.stat(retry).then(
      () => Promise.reject(new Error("upload kept")),
      () => {},
    );
  } finally {
    web.close();
    for (const ws of sockets) {
      if (ws.readyState === WebSocket.OPEN) ws.close();
    }
    daemon.close();
    await accept;
    for (const peer of peers) {
      try {
        peer.close();
      } catch { /* already closed */ }
    }
    await server.shutdown();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("the bridge forwards only the commands the page sends", async () => {
  const { stateDir, web, server, addr } = await served();
  const seen: string[] = [];
  const daemon = Deno.listen({ transport: "unix", path: `${stateDir}/sock` });
  const peers: Deno.UnixConn[] = [];
  const accept = (async () => {
    for await (const conn of daemon) {
      peers.push(conn);
      (async () => {
        const lines = conn.readable.pipeThrough(new TextDecoderStream())
          .pipeThrough(new TextLineStream());
        const enc = new TextEncoder();
        for await (const line of lines) {
          const req = JSON.parse(line);
          seen.push(req.cmd);
          await conn.write(
            enc.encode(JSON.stringify({ id: req.id, ok: true }) + "\n"),
          );
        }
      })().catch(() => {});
    }
  })().catch(() => {});
  let ws: WebSocket | undefined;
  try {
    const cookie = await signedInCookie(web, addr);
    const port = server.addr.port;
    ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws`, {
      headers: { cookie, origin: `http://127.0.0.1:${port}` },
    });
    const frames: Record<string, unknown>[] = [];
    ws.onmessage = (ev) => frames.push(JSON.parse(ev.data));
    await new Promise((r) => ws!.onopen = r);
    // Every command in public/js. sendFile is left out: it needs an upload,
    // and its own tests cover it.
    const page = [
      "categories",
      "chatMedia",
      "download",
      "draftSuggest",
      "events",
      "forwardMedia",
      "hide",
      "history",
      "login",
      "logout",
      "markRead",
      "members",
      "preview",
      "react",
      "reactions",
      "recalled",
      "reply",
      "search",
      "send",
      "sendSticker",
      "stickers",
      "sticons",
      "deleteCategory",
      "moveCategory",
      "renameCategory",
      "setCategory",
      "sync",
      "unhide",
      "unsend",
      "mute",
      "pin",
      "unmute",
      "unpin",
    ];
    // Real daemon commands the page never sends, and one it does not know.
    const other = ["image", "poke", "readFile", "subscribe", "toString"];
    const all = [...other, ...page];
    all.forEach((cmd, id) => ws!.send(JSON.stringify({ id, cmd, chat: "c" })));
    for (
      let i = 0;
      i < 200 && frames.filter((f) => "id" in f).length <
        all.length;
      i++
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }
    for (const [id, cmd] of other.entries()) {
      assertEquals(frames.find((f) => f.id === id), {
        id,
        ok: false,
        code: "WEB_UNSUPPORTED_CMD",
        error: "網頁版不支援這個指令",
      }, cmd);
    }
    assertEquals(seen, page);
  } finally {
    web.close();
    if (ws?.readyState === WebSocket.OPEN) ws.close();
    daemon.close();
    await accept;
    for (const peer of peers) {
      try {
        peer.close();
      } catch { /* already closed */ }
    }
    await server.shutdown();
    await Deno.remove(stateDir, { recursive: true });
  }
});

type EventsWire = {
  web: string;
  events: { bootId: string; seq: number; events: { seq: number }[] };
};

Deno.test("the bridge sends only the events after the page's position", async () => {
  const { stateDir, web, server, addr } = await served();
  const daemon = Deno.listen({ transport: "unix", path: `${stateDir}/sock` });
  const conns: Deno.Conn[] = [];
  (async () => {
    for await (const conn of daemon) conns.push(conn);
  })().catch(() => {});
  const ring = (bootId: string, seqs: number[]) =>
    JSON.stringify({
      bootId,
      updatedAt: 1,
      events: seqs.map((seq) => ({ seq, at: seq, kind: "read", chat: "c" })),
    });
  try {
    const cookie = await signedInCookie(web, addr);
    const port = server.addr.port;
    const eventsFrame = async (protocols?: string[]) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws`, {
        headers: { cookie, origin: `http://127.0.0.1:${port}` },
        ...(protocols ? { protocols } : {}),
      });
      try {
        return await new Promise<{ raw: string; frame: EventsWire }>(
          (resolve, reject) => {
            ws.onmessage = (ev) => {
              const frame = JSON.parse(ev.data);
              if (frame.web === "events") resolve({ raw: ev.data, frame });
            };
            ws.onclose = () => reject(new Error("closed before events"));
          },
        );
      } finally {
        ws.onclose = null;
        ws.close();
      }
    };
    const seqs = (frame: EventsWire) =>
      frame.events.events.map((event) => event.seq);
    const file = ring("boot-a", [1, 2, 3]);
    await Deno.writeTextFile(`${stateDir}/events.json`, file);

    // A page that names no position gets the file verbatim, as before.
    const legacy = await eventsFrame();
    assertEquals(legacy.raw, `{"web":"events","events":${file}}`);

    // A first page gets only the watermark.
    const tail = await eventsFrame([
      "enil-state-delta-v1",
      "enil-events-v1.tail",
    ]);
    assertEquals(seqs(tail.frame), []);
    assertEquals(tail.frame.events.seq, 3);
    assertEquals(tail.frame.events.bootId, "boot-a");

    // A reconnecting page gets only what it has not seen.
    const resumed = await eventsFrame([
      "enil-state-delta-v1",
      "enil-events-v1.boot-a.2",
    ]);
    assertEquals(seqs(resumed.frame), [3]);
    assert(resumed.raw.length < legacy.raw.length);

    // The daemon restarted: its seqs began again at 1 under a new boot, so
    // the old position means nothing and the whole ring is sent.
    await Deno.writeTextFile(`${stateDir}/events.json`, ring("boot-b", [1, 2]));
    const restarted = await eventsFrame([
      "enil-state-delta-v1",
      "enil-events-v1.boot-a.3",
    ]);
    assertEquals(seqs(restarted.frame), [1, 2]);
    assertEquals(restarted.frame.events.bootId, "boot-b");
  } finally {
    for (const conn of conns) {
      try {
        conn.close();
      } catch { /* closed by the bridge */ }
    }
    web.close();
    daemon.close();
    await server.shutdown();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("/api/file transcodes HEIC inline with cache while keeping raw HEIC for downloads", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "enil-web-heic-" });
  try {
    await Deno.mkdir(`${stateDir}/media`, { recursive: true });
    const heicBytes = new Uint8Array([
      0,
      0,
      0,
      24,
      0x66,
      0x74,
      0x79,
      0x70,
      ...new TextEncoder().encode("heic"),
      0,
      0,
      0,
      0,
      ...new TextEncoder().encode("mif1heic"),
    ]);
    const fakeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x01, 0xff, 0xd9]);
    const path = `${stateDir}/media/641579806206722594-preview`;
    await Deno.writeFile(path, heicBytes);

    assertEquals(sniffHeif(heicBytes), true);
    assertEquals(sniffHeif(fakeJpeg), false);
    assertEquals(downloadName("photo", "641579", null, true), "photo.heic");
    const args = heifTranscodeArgs("/in.heic", "/out.jpg");
    assert(args.includes("-filter_complex"));
    assert(!args.includes("-vf"));

    let transcodes = 0;
    const transcoder = async (_input: string, output: string) => {
      transcodes++;
      await Deno.writeFile(output, fakeJpeg);
      return true;
    };

    // First inline request transcodes and caches .web.jpg.
    const first = await serveFile(
      stateDir,
      new URL(`http://box/api/file?path=${encodeURIComponent(path)}`),
      transcoder,
    );
    assertEquals(first.status, 200);
    assertEquals(first.headers.get("content-type"), "image/jpeg");
    assertEquals(first.headers.get("content-disposition"), null);
    assertEquals(new Uint8Array(await first.arrayBuffer()), fakeJpeg);
    assertEquals(transcodes, 1);

    // Second inline request hits the cached .web.jpg without re-running ffmpeg.
    const second = await serveFile(
      stateDir,
      new URL(`http://box/api/file?path=${encodeURIComponent(path)}`),
      transcoder,
    );
    assertEquals(second.status, 200);
    assertEquals(second.headers.get("content-type"), "image/jpeg");
    assertEquals(new Uint8Array(await second.arrayBuffer()), fakeJpeg);
    assertEquals(transcodes, 1);

    // Explicit download skips transcoding and serves the untouched raw HEIC.
    const dl = await serveFile(
      stateDir,
      new URL(
        `http://box/api/file?path=${
          encodeURIComponent(path)
        }&download=1&name=photo`,
      ),
      transcoder,
    );
    assertEquals(dl.status, 200);
    assertEquals(dl.headers.get("content-type"), "application/octet-stream");
    assert(
      dl.headers.get("content-disposition")?.includes('filename="photo.heic"'),
    );
    assertEquals(new Uint8Array(await dl.arrayBuffer()), heicBytes);
    assertEquals(transcodes, 1);

    // A newer source file invalidates the stale .web.jpg cache.
    const future = new Date(Date.now() + 60_000);
    await Deno.utime(path, future, future);
    const refreshed = await serveFile(
      stateDir,
      new URL(`http://box/api/file?path=${encodeURIComponent(path)}`),
      transcoder,
    );
    assertEquals(refreshed.status, 200);
    assertEquals(refreshed.headers.get("content-type"), "image/jpeg");
    await refreshed.body?.cancel();
    assertEquals(transcodes, 2);

    // When transcoding fails, serveFile falls back cleanly to raw attachment
    // and negative-caches the failure for that path+mtime.
    const uncached = `${stateDir}/media/641579806206722595-preview`;
    await Deno.writeFile(uncached, heicBytes);
    let failAttempts = 0;
    const failing = () => {
      failAttempts++;
      return Promise.resolve(false);
    };
    const fallback = await serveFile(
      stateDir,
      new URL(`http://box/api/file?path=${encodeURIComponent(uncached)}`),
      failing,
    );
    assertEquals(fallback.status, 200);
    assertEquals(
      fallback.headers.get("content-type"),
      "application/octet-stream",
    );
    assert(
      fallback.headers.get("content-disposition")?.startsWith("attachment"),
    );
    assertEquals(new Uint8Array(await fallback.arrayBuffer()), heicBytes);
    assertEquals(failAttempts, 1);

    // Repeat request hits negative cache without invoking ffmpeg again.
    const cachedFail = await serveFile(
      stateDir,
      new URL(`http://box/api/file?path=${encodeURIComponent(uncached)}`),
      failing,
    );
    assertEquals(cachedFail.status, 200);
    await cachedFail.body?.cancel();
    assertEquals(failAttempts, 1);

    // Updating mtime clears the negative cache entry and retries transcoding.
    const retryTime = new Date(Date.now() + 120_000);
    await Deno.utime(uncached, retryTime, retryTime);
    const retried = await serveFile(
      stateDir,
      new URL(`http://box/api/file?path=${encodeURIComponent(uncached)}`),
      transcoder,
    );
    assertEquals(retried.status, 200);
    assertEquals(retried.headers.get("content-type"), "image/jpeg");
    await retried.body?.cancel();
    assertEquals(transcodes, 3);
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

const hasVips = await (async () => {
  const out = await new Deno.Command("vips", { args: ["--version"] }).output();
  return out.success;
})().catch(() => false);

Deno.test("vips fills transparent areas with white", () => {
  assertEquals(
    vipsTranscodeArgs("/in.png", "/out.jpg", 2048, 85)[2],
    "/out.jpg[Q=85,background=255]",
  );
});

Deno.test({
  name: "a transparent picture turns white, not black, as a JPEG",
  ignore: !hasVips,
  async fn() {
    const dir = await Deno.makeTempDir({ prefix: "enil-alpha-" });
    const vips = async (...args: string[]) => {
      const out = await new Deno.Command("vips", { args }).output();
      assert(out.success, new TextDecoder().decode(out.stderr));
      return new TextDecoder().decode(out.stdout);
    };
    try {
      await vips("black", `${dir}/clear.png`, "64", "64", "--bands", "4");
      assert(await defaultHeifTranscode(`${dir}/clear.png`, `${dir}/out.jpg`));
      assertEquals(Number(await vips("avg", `${dir}/out.jpg`)), 255);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});

const hasFfmpeg = await (async () => {
  const out = await new Deno.Command("ffmpeg", { args: ["-version"] }).output();
  return out.success;
})().catch(() => false);

Deno.test({
  name: "ffmpeg fills transparent areas with white and keeps the colors",
  ignore: !hasFfmpeg,
  async fn() {
    const dir = await Deno.makeTempDir({ prefix: "enil-alpha-" });
    const ffmpeg = async (...args: string[]) => {
      const out = await new Deno.Command("ffmpeg", {
        args: ["-v", "error", "-y", ...args],
      }).output();
      assert(out.success, new TextDecoder().decode(out.stderr));
      return out.stdout;
    };
    const picture = async (color: string) => {
      const source = `color=c=${color}:s=63x41,format=rgba`;
      const path = `${dir}/in.png`;
      await ffmpeg("-f", "lavfi", "-i", source, "-frames:v", "1", path);
      const pixels = [];
      for (const args of [heifTranscodeArgs, thumbTranscodeArgs]) {
        await ffmpeg(...args(path, `${dir}/out.jpg`));
        const raw = ["-f", "rawvideo", "-pix_fmt", "rgb24", "-"];
        const rgb = await ffmpeg("-i", `${dir}/out.jpg`, ...raw);
        assertEquals(rgb.length, 63 * 41 * 3);
        pixels.push(rgb);
      }
      return pixels;
    };
    try {
      for (const rgb of await picture("black@0")) {
        assert(rgb.every((value) => value >= 250), String(Math.min(...rgb)));
      }
      for (const rgb of await picture("red")) {
        for (let i = 0; i < rgb.length; i += 3) {
          assert(rgb[i] > 245 && rgb[i + 1] < 10 && rgb[i + 2] < 10);
        }
      }
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test("readMedia stops waiting when the reader has gone", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "enil-read-gone-" });
  const release = Promise.withResolvers<void>();
  try {
    await Deno.mkdir(`${stateDir}/media`);
    const reads: string[] = [];
    const slow = async (input: string) => {
      reads.push(input.slice(-1));
      await release.promise;
      return false;
    };
    const png = new Uint8Array(2 * 1024 * 1024);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const heic = new Uint8Array(2_000);
    heic.set([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63]);
    const gone = new AbortController();
    const results = [];
    for (
      const [name, bytes] of [["1", png], ["2", heic], ["3", png]] as const
    ) {
      const path = `${stateDir}/media/${name}`;
      await Deno.writeFile(path, bytes);
      results.push(
        assertRejects(
          () => readMedia(stateDir, path, slow, gone.signal),
          DOMException,
          "aborted",
        ),
      );
      while (reads.length < Math.min(results.length, 2)) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    gone.abort();
    await Promise.all(results);
    release.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assertEquals(reads, ["1", "2"]);
  } finally {
    release.resolve();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("readMedia shrinks large pictures, converts HEIC and refuses files over 5 MB", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "enil-read-media-" });
  try {
    const media = `${stateDir}/media`;
    await Deno.mkdir(media, { recursive: true });
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0xff, 0xd9]);
    let transcodes = 0;
    const transcoder = async (_input: string, output: string) => {
      transcodes++;
      await Deno.writeFile(output, jpeg);
      return true;
    };
    const write = async (name: string, head: number[], size: number) => {
      const bytes = new Uint8Array(size);
      bytes.set(head);
      await Deno.writeFile(`${media}/${name}`, bytes);
      return `${media}/${name}`;
    };
    const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    const heic = [0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63];
    const read = async (path: string, transcode = transcoder) => {
      const { mimeType, bytes } = await readMedia(stateDir, path, transcode);
      return [mimeType, bytes.length];
    };
    assertEquals(await read(await write("small", png, 2_000)), [
      "image/png",
      2_000,
    ]);
    assertEquals(transcodes, 0);
    const large = await write("large", png, 6 * 1024 * 1024);
    assertEquals(await read(large), ["image/jpeg", jpeg.length]);
    assertEquals(await read(await write("heic", heic, 2_000)), [
      "image/jpeg",
      jpeg.length,
    ]);
    assertEquals(transcodes, 2);
    const broken = () => Promise.resolve(false);
    assertEquals(
      await read(await write("odd", png, 2 * 1024 * 1024), broken),
      ["image/png", 2 * 1024 * 1024],
    );
    for (const name of ["huge", "clip"]) {
      const path = await write(
        name,
        name === "huge" ? png : [],
        5 * 1024 * 1024 + 1,
      );
      await assertRejects(
        () => read(path, broken),
        Error,
        "larger than 5 MB",
      );
    }
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("/api/file generates cached thumb=1 JPEGs for large/HEIC images, skips small/GIF, and keeps QR no-store", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "enil-thumb-" });
  try {
    await Deno.mkdir(`${stateDir}/media`, { recursive: true });
    const fakeThumbJpeg = new Uint8Array([
      0xff,
      0xd8,
      0xff,
      0xe0,
      0x02,
      0xff,
      0xd9,
    ]);
    const args = thumbTranscodeArgs("/in.png", "/out.jpg");
    assert(args.includes("-filter_complex"));
    assert(args.some((a) => a.includes("640")));

    // Large PNG (> 150 KB) transcodes to .thumb.jpg, caches, and serves immutable.
    const bigPng = new Uint8Array(160 * 1024);
    bigPng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const bigPngPath = `${stateDir}/media/big-preview`;
    await Deno.writeFile(bigPngPath, bigPng);

    // Small PNG (<= 150 KB) skips transcoder and serves original inline.
    const smallPng = new Uint8Array([
      0x89,
      0x50,
      0x4e,
      0x47,
      0x0d,
      0x0a,
      0x1a,
      0x0a,
      1,
      2,
      3,
      4,
    ]);
    const smallPngPath = `${stateDir}/media/small-preview`;
    await Deno.writeFile(smallPngPath, smallPng);

    // Large GIF (> 150 KB) skips transcoder to preserve animation.
    const bigGif = new Uint8Array(160 * 1024);
    bigGif.set([
      0x47,
      0x49,
      0x46,
      0x38,
      0x39,
      0x61,
      1,
      0,
      1,
      0,
      0,
      0,
    ]);
    const bigGifPath = `${stateDir}/media/anim-preview`;
    await Deno.writeFile(bigGifPath, bigGif);

    // Login QR stays no-store even when served inline.
    const qrPath = `${stateDir}/qr-12345.png`;
    await Deno.writeFile(qrPath, smallPng);

    let thumbRuns = 0;
    const thumbCoder = async (_input: string, output: string) => {
      thumbRuns++;
      await Deno.writeFile(output, fakeThumbJpeg);
      return true;
    };

    const t1 = await serveFile(
      stateDir,
      new URL(
        `http://box/api/file?path=${encodeURIComponent(bigPngPath)}&thumb=1`,
      ),
      undefined,
      thumbCoder,
    );
    assertEquals(t1.status, 200);
    assertEquals(t1.headers.get("content-type"), "image/jpeg");
    assertEquals(
      t1.headers.get("cache-control"),
      "private, max-age=604800, immutable",
    );
    assertEquals(new Uint8Array(await t1.arrayBuffer()), fakeThumbJpeg);
    assertEquals(thumbRuns, 1);

    // Second request hits cached .thumb.jpg without invoking transcoder.
    const t2 = await serveFile(
      stateDir,
      new URL(
        `http://box/api/file?path=${encodeURIComponent(bigPngPath)}&thumb=1`,
      ),
      undefined,
      thumbCoder,
    );
    assertEquals(t2.status, 200);
    assertEquals(new Uint8Array(await t2.arrayBuffer()), fakeThumbJpeg);
    assertEquals(thumbRuns, 1);

    // Small PNG and animated GIF skip transcoding and serve with fallback headers (revalidatable after 1 day).
    const smallRes = await serveFile(
      stateDir,
      new URL(
        `http://box/api/file?path=${encodeURIComponent(smallPngPath)}&thumb=1`,
      ),
      undefined,
      thumbCoder,
    );
    assertEquals(smallRes.headers.get("content-type"), "image/png");
    assertEquals(
      smallRes.headers.get("cache-control"),
      "private, max-age=86400",
    );
    await smallRes.body?.cancel();

    const gifRes = await serveFile(
      stateDir,
      new URL(
        `http://box/api/file?path=${encodeURIComponent(bigGifPath)}&thumb=1`,
      ),
      undefined,
      thumbCoder,
    );
    assertEquals(gifRes.headers.get("content-type"), "image/gif");
    assertEquals(
      gifRes.headers.get("cache-control"),
      "private, max-age=86400",
    );
    await gifRes.body?.cancel();
    assertEquals(thumbRuns, 1);

    // APNG (> 150 KB, with acTL chunk before IDAT) and animated WebP also skip transcoding.
    const apng = new Uint8Array(160 * 1024);
    apng.set([
      0x89,
      0x50,
      0x4e,
      0x47,
      0x0d,
      0x0a,
      0x1a,
      0x0a,
      0,
      0,
      0,
      13,
      0x49,
      0x48,
      0x44,
      0x52,
      ...new Array(17).fill(0),
      0,
      0,
      0,
      8,
      0x61,
      0x63,
      0x54,
      0x4c,
    ]);
    const apngPath = `${stateDir}/media/apng-preview`;
    await Deno.writeFile(apngPath, apng);
    const apngRes = await serveFile(
      stateDir,
      new URL(
        `http://box/api/file?path=${encodeURIComponent(apngPath)}&thumb=1`,
      ),
      undefined,
      thumbCoder,
    );
    assertEquals(apngRes.headers.get("content-type"), "image/png");
    await apngRes.body?.cancel();

    // APNG with > 1 KB iCCP metadata before acTL must still be recognized as animated.
    const bigMetaApng = new Uint8Array(170 * 1024);
    bigMetaApng.set([
      0x89,
      0x50,
      0x4e,
      0x47,
      0x0d,
      0x0a,
      0x1a,
      0x0a,
      0,
      0,
      0,
      13,
      0x49,
      0x48,
      0x44,
      0x52,
    ]);
    const dv = new DataView(bigMetaApng.buffer);
    // IHDR(13) ends at 8 + 25 = 33. Write 2000-byte iCCP chunk, then acTL.
    dv.setUint32(33, 2000);
    bigMetaApng.set([0x69, 0x43, 0x43, 0x50], 37);
    const actlAt = 33 + 12 + 2000;
    dv.setUint32(actlAt, 8);
    bigMetaApng.set([0x61, 0x63, 0x54, 0x4c], actlAt + 4);
    const apngBigMetaPath = `${stateDir}/media/apng-bigmeta-preview`;
    await Deno.writeFile(apngBigMetaPath, bigMetaApng);
    const apngBigMetaRes = await serveFile(
      stateDir,
      new URL(
        `http://box/api/file?path=${
          encodeURIComponent(apngBigMetaPath)
        }&thumb=1`,
      ),
      undefined,
      thumbCoder,
    );
    assertEquals(apngBigMetaRes.headers.get("content-type"), "image/png");
    await apngBigMetaRes.body?.cancel();

    const animWebp = new Uint8Array(160 * 1024);
    animWebp.set([
      0x52,
      0x49,
      0x46,
      0x46,
      0,
      0,
      0,
      0,
      0x57,
      0x45,
      0x42,
      0x50,
      0x56,
      0x50,
      0x38,
      0x58,
      10,
      0,
      0,
      0,
      0x02,
    ]);
    const webpPath = `${stateDir}/media/webp-preview`;
    await Deno.writeFile(webpPath, animWebp);
    const webpRes = await serveFile(
      stateDir,
      new URL(
        `http://box/api/file?path=${encodeURIComponent(webpPath)}&thumb=1`,
      ),
      undefined,
      thumbCoder,
    );
    assertEquals(webpRes.headers.get("content-type"), "image/webp");
    await webpRes.body?.cancel();
    assertEquals(thumbRuns, 1);

    // Failed thumbnail generation falls back cleanly to original inline PNG without immutable header.
    const failPath = `${stateDir}/media/fail-thumb-preview`;
    await Deno.writeFile(failPath, bigPng);
    const failRes = await serveFile(
      stateDir,
      new URL(
        `http://box/api/file?path=${encodeURIComponent(failPath)}&thumb=1`,
      ),
      undefined,
      () => Promise.resolve(false),
    );
    assertEquals(failRes.status, 200);
    assertEquals(failRes.headers.get("content-type"), "image/png");
    assertEquals(
      failRes.headers.get("cache-control"),
      "private, max-age=86400",
    );
    assertEquals(new Uint8Array(await failRes.arrayBuffer()), bigPng);

    // Transparent PNG (RGBA colorType 6, or indexed colorType 3 + tRNS after iCCP)
    // and alpha WebP (VP8X/VP8L alpha bits) skip JPEG thumbnail transcoding so
    // transparency does not collapse into black in chat bubbles.
    const rgbaPng = new Uint8Array(160 * 1024);
    rgbaPng.set([
      0x89,
      0x50,
      0x4e,
      0x47,
      0x0d,
      0x0a,
      0x1a,
      0x0a,
      0,
      0,
      0,
      13,
      0x49,
      0x48,
      0x44,
      0x52,
    ]);
    rgbaPng[25] = 6;
    assertEquals(sniffAlphaImage(rgbaPng, "image/png"), true);
    const rgbaPath = `${stateDir}/media/rgba-preview`;
    await Deno.writeFile(rgbaPath, rgbaPng);
    const rgbaRes = await serveFile(
      stateDir,
      new URL(
        `http://box/api/file?path=${encodeURIComponent(rgbaPath)}&thumb=1`,
      ),
      undefined,
      thumbCoder,
    );
    assertEquals(rgbaRes.headers.get("content-type"), "image/png");
    assertEquals(
      rgbaRes.headers.get("cache-control"),
      "private, max-age=86400",
    );
    await rgbaRes.body?.cancel();

    const trnsPng = new Uint8Array(170 * 1024);
    trnsPng.set([
      0x89,
      0x50,
      0x4e,
      0x47,
      0x0d,
      0x0a,
      0x1a,
      0x0a,
      0,
      0,
      0,
      13,
      0x49,
      0x48,
      0x44,
      0x52,
    ]);
    trnsPng[25] = 3;
    const trnsDv = new DataView(trnsPng.buffer);
    trnsDv.setUint32(33, 2000);
    trnsPng.set([0x69, 0x43, 0x43, 0x50], 37);
    const trnsAt = 33 + 12 + 2000;
    trnsDv.setUint32(trnsAt, 4);
    trnsPng.set([0x74, 0x52, 0x4e, 0x53], trnsAt + 4);
    const trnsPath = `${stateDir}/media/trns-preview`;
    await Deno.writeFile(trnsPath, trnsPng);
    const trnsRes = await serveFile(
      stateDir,
      new URL(
        `http://box/api/file?path=${encodeURIComponent(trnsPath)}&thumb=1`,
      ),
      undefined,
      thumbCoder,
    );
    assertEquals(trnsRes.headers.get("content-type"), "image/png");
    await trnsRes.body?.cancel();

    const alphaWebpX = new Uint8Array(160 * 1024);
    alphaWebpX.set([
      0x52,
      0x49,
      0x46,
      0x46,
      0,
      0,
      0,
      0,
      0x57,
      0x45,
      0x42,
      0x50,
      0x56,
      0x50,
      0x38,
      0x58,
      10,
      0,
      0,
      0,
      0x10,
    ]);
    assertEquals(sniffAlphaImage(alphaWebpX, "image/webp"), true);
    const webpAlphaPath = `${stateDir}/media/webp-alpha-preview`;
    await Deno.writeFile(webpAlphaPath, alphaWebpX);
    const webpAlphaRes = await serveFile(
      stateDir,
      new URL(
        `http://box/api/file?path=${encodeURIComponent(webpAlphaPath)}&thumb=1`,
      ),
      undefined,
      thumbCoder,
    );
    assertEquals(webpAlphaRes.headers.get("content-type"), "image/webp");
    await webpAlphaRes.body?.cancel();

    const alphaWebpL = new Uint8Array(160 * 1024);
    alphaWebpL.set([
      0x52,
      0x49,
      0x46,
      0x46,
      0,
      0,
      0,
      0,
      0x57,
      0x45,
      0x42,
      0x50,
      0x56,
      0x50,
      0x38,
      0x4c,
      10,
      0,
      0,
      0,
      0x2f,
      0,
      0,
      0,
      0x10,
    ]);
    assertEquals(sniffAlphaImage(alphaWebpL, "image/webp"), true);
    assertEquals(thumbRuns, 1);

    // Opaque RGB PNG (colorType 2, no tRNS) still transcodes to .thumb.jpg with immutable caching.
    const rgbPng = new Uint8Array(160 * 1024);
    rgbPng.set([
      0x89,
      0x50,
      0x4e,
      0x47,
      0x0d,
      0x0a,
      0x1a,
      0x0a,
      0,
      0,
      0,
      13,
      0x49,
      0x48,
      0x44,
      0x52,
    ]);
    rgbPng[25] = 2;
    assertEquals(sniffAlphaImage(rgbPng, "image/png"), false);
    const rgbPath = `${stateDir}/media/rgb-preview`;
    await Deno.writeFile(rgbPath, rgbPng);
    const rgbRes = await serveFile(
      stateDir,
      new URL(
        `http://box/api/file?path=${encodeURIComponent(rgbPath)}&thumb=1`,
      ),
      undefined,
      thumbCoder,
    );
    assertEquals(rgbRes.headers.get("content-type"), "image/jpeg");
    assertEquals(
      rgbRes.headers.get("cache-control"),
      "private, max-age=604800, immutable",
    );
    await rgbRes.body?.cancel();
    assertEquals(thumbRuns, 2);

    // AVIF with auxiliary:alpha past ftyp (both in meta < 1 KB and meta > 1 KB) skips thumb transcoding;
    // opaque AVIF with meta lacking auxiliary:alpha still transcodes to .thumb.jpg.
    const avifWithMeta = (metaBody: Uint8Array, freePadding = 0) => {
      const ftypLen = 20;
      const freeLen = freePadding > 0 ? 8 + freePadding : 0;
      const metaLen = 8 + metaBody.length;
      const total = Math.max(ftypLen + freeLen + metaLen, 160 * 1024);
      const buf = new Uint8Array(total);
      const dvAvif = new DataView(buf.buffer);
      dvAvif.setUint32(0, ftypLen);
      buf.set([0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66], 4);
      let off = ftypLen;
      if (freePadding > 0) {
        dvAvif.setUint32(off, freeLen);
        buf.set([0x66, 0x72, 0x65, 0x65], off + 4);
        off += freeLen;
      }
      dvAvif.setUint32(off, metaLen);
      buf.set([0x6d, 0x65, 0x74, 0x61], off + 4);
      buf.set(metaBody, off + 8);
      if (off + metaLen < total) {
        dvAvif.setUint32(off + metaLen, total - (off + metaLen));
        buf.set([0x6d, 0x64, 0x61, 0x74], off + metaLen + 4);
      }
      return buf;
    };
    const alphaUrn = new TextEncoder().encode(
      "\0\0\0\0urn:mpeg:mpegB:cicp:systems:auxiliary:alpha\0",
    );
    const nearAlphaAvif = avifWithMeta(alphaUrn, 0);
    assertEquals(
      sniffAlphaImage(nearAlphaAvif.subarray(0, 256), "image/avif"),
      true,
    );
    const farAlphaAvif = avifWithMeta(alphaUrn, 2000);
    const farAlphaAvifPath = `${stateDir}/media/alpha-far-avif-preview`;
    await Deno.writeFile(farAlphaAvifPath, farAlphaAvif);
    const farAvifRes = await serveFile(
      stateDir,
      new URL(
        `http://box/api/file?path=${
          encodeURIComponent(farAlphaAvifPath)
        }&thumb=1`,
      ),
      undefined,
      thumbCoder,
    );
    assertEquals(farAvifRes.headers.get("content-type"), "image/avif");
    assertEquals(
      farAvifRes.headers.get("cache-control"),
      "private, max-age=86400",
    );
    await farAvifRes.body?.cancel();
    assertEquals(thumbRuns, 2);

    const opaqueAvif = avifWithMeta(new Uint8Array(32), 0);
    assertEquals(
      sniffAlphaImage(opaqueAvif.subarray(0, 256), "image/avif"),
      false,
    );
    const opaqueAvifPath = `${stateDir}/media/opaque-avif-preview`;
    await Deno.writeFile(opaqueAvifPath, opaqueAvif);
    const opaqueAvifRes = await serveFile(
      stateDir,
      new URL(
        `http://box/api/file?path=${
          encodeURIComponent(opaqueAvifPath)
        }&thumb=1`,
      ),
      undefined,
      thumbCoder,
    );
    assertEquals(opaqueAvifRes.headers.get("content-type"), "image/jpeg");
    assertEquals(
      opaqueAvifRes.headers.get("cache-control"),
      "private, max-age=604800, immutable",
    );
    await opaqueAvifRes.body?.cancel();
    assertEquals(thumbRuns, 3);

    // QR codes are never cached.
    const qrRes = await serveFile(
      stateDir,
      new URL(`http://box/api/file?path=${encodeURIComponent(qrPath)}`),
    );
    assertEquals(qrRes.status, 200);
    assertEquals(qrRes.headers.get("cache-control"), "no-store");
    await qrRes.body?.cancel();
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("PWA service worker is served publicly and HTTPS isolates Host and marks cookies Secure", async () => {
  const { stateDir, web } = await fixture();
  try {
    const sw = await web.handle(get("/sw.js"));
    assertEquals(sw.status, 200);
    assertEquals(
      sw.headers.get("content-type"),
      "text/javascript; charset=utf-8",
    );
    assertEquals(sw.headers.get("cache-control"), "no-cache");
    assert(
      sw.headers.get("content-security-policy")?.includes("worker-src 'self'"),
    );
    await sw.body?.cancel();

    const httpsHost = "box.tail1.ts.net:3441";
    const httpsReq = (path: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      if (!headers.has("host")) headers.set("host", httpsHost);
      return new Request(`https://${httpsHost}${path}`, { ...init, headers });
    };

    // HTTPS expectedHost accepts matching host and rejects the HTTP listener host.
    const okPage = await web.handle(httpsReq("/"), undefined, httpsHost);
    assertEquals(okPage.status, 200);
    await okPage.body?.cancel();
    const wrongHost = await web.handle(get("/"), undefined, httpsHost);
    assertEquals(wrongHost.status, 421);
    await wrongHost.body?.cancel();

    // HTTPS sign-in and sign-out cookies carry the Secure attribute.
    const signin = await web.handle(
      httpsReq("/api/signin", {
        method: "POST",
        headers: { origin: `https://${httpsHost}` },
        body: JSON.stringify({ key: KEY }),
      }),
      undefined,
      httpsHost,
    );
    assertEquals(signin.status, 204);
    const setCookie = signin.headers.get("set-cookie") ?? "";
    assert(setCookie.includes("; Secure;"));
    const cookie = setCookie.split(";")[0];

    const signout = await web.handle(
      httpsReq("/api/signout", {
        method: "POST",
        headers: { origin: `https://${httpsHost}`, cookie },
      }),
      undefined,
      httpsHost,
    );
    assertEquals(signout.status, 204);
    assert((signout.headers.get("set-cookie") ?? "").includes("; Secure;"));
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("Web Push API enforces auth and origin checks and handles subscribe/status/test/unsubscribe", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "enil-web-push-" });
  let pushCalls = 0;
  const web = await createWeb({
    addr: ADDR,
    key: KEY,
    stateDir,
    log: () => {},
    pushFetch: () => {
      pushCalls++;
      return Promise.resolve(new Response(null, { status: 201 }));
    },
  });
  const postJson = (
    path: string,
    body: string,
    headers: Record<string, string> = {},
  ) =>
    get(path, {
      method: "POST",
      headers: { host: ADDR, origin: `http://${ADDR}`, ...headers },
      body,
    });
  try {
    // Unauthenticated requests are rejected with 401.
    for (
      const req of [
        get("/api/push/key"),
        postJson("/api/push/status", "{}"),
        postJson("/api/push/subscribe", "{}"),
        postJson("/api/push/unsubscribe", "{}"),
        postJson("/api/push/rotate", "{}"),
        postJson("/api/push/test", "{}"),
      ]
    ) {
      const res = await web.handle(req);
      assertEquals(res.status, 401);
      await res.body?.cancel();
    }

    const cookie = await signedInCookie(web);
    // Cross-origin requests are refused with 403.
    const crossKey = await web.handle(
      get("/api/push/key", {
        headers: { cookie, host: ADDR, origin: "https://evil.example" },
      }),
    );
    assertEquals(crossKey.status, 403);
    await crossKey.body?.cancel();
    const crossSub = await web.handle(
      postJson("/api/push/subscribe", "{}", {
        cookie,
        origin: "https://evil.example",
      }),
    );
    assertEquals(crossSub.status, 403);
    await crossSub.body?.cancel();

    // Authenticated GET /api/push/key returns VAPID public key.
    const keyRes = await web.handle(
      get("/api/push/key", { headers: { cookie, host: ADDR } }),
    );
    assertEquals(keyRes.status, 200);
    const { publicKey } = await keyRes.json();
    assert(typeof publicKey === "string" && publicKey.length > 80);

    // Invalid/SSRF endpoint is rejected with 400.
    const pair = await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    );
    const p256dh = base64urlEncode(
      new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)),
    );
    const auth = base64urlEncode(
      crypto.getRandomValues(new Uint8Array(16)),
    );
    const badEp = await web.handle(
      postJson(
        "/api/push/subscribe",
        JSON.stringify({
          endpoint: "https://127.0.0.1/push",
          keys: { p256dh, auth },
          profile: "default",
        }),
        { cookie },
      ),
    );
    assertEquals(badEp.status, 400);
    await badEp.body?.cancel();

    // Happy path: subscribe -> status -> test -> unsubscribe -> status -> 404 test.
    const endpoint = "https://fcm.googleapis.com/fcm/send/server-test-1";
    const subRes = await web.handle(
      postJson(
        "/api/push/subscribe",
        JSON.stringify({
          endpoint,
          keys: { p256dh, auth },
          profile: "default",
          hidePreview: true,
        }),
        { cookie },
      ),
    );
    assertEquals(subRes.status, 200);
    assertEquals(await subRes.json(), { ok: true });

    const statusOn = await web.handle(
      postJson(
        "/api/push/status",
        JSON.stringify({ endpoint, profile: "default" }),
        { cookie },
      ),
    );
    assertEquals(statusOn.status, 200);
    assertEquals(await statusOn.json(), {
      subscribed: true,
      hidePreview: true,
      publicKey,
    });

    const testOk = await web.handle(
      postJson(
        "/api/push/test",
        JSON.stringify({ endpoint, profile: "default" }),
        { cookie },
      ),
    );
    assertEquals(testOk.status, 200);
    assertEquals(await testOk.json(), { ok: true });
    assertEquals(pushCalls, 1);

    const unsubRes = await web.handle(
      postJson(
        "/api/push/unsubscribe",
        JSON.stringify({ endpoint, profile: "default" }),
        { cookie },
      ),
    );
    assertEquals(unsubRes.status, 200);
    assertEquals(await unsubRes.json(), { ok: true });

    const statusOff = await web.handle(
      postJson(
        "/api/push/status",
        JSON.stringify({ endpoint, profile: "default" }),
        { cookie },
      ),
    );
    assertEquals(statusOff.status, 200);
    assertEquals(await statusOff.json(), {
      subscribed: false,
      hidePreview: false,
      publicKey,
    });

    const testMissing = await web.handle(
      postJson(
        "/api/push/test",
        JSON.stringify({ endpoint, profile: "default" }),
        { cookie },
      ),
    );
    assertEquals(testMissing.status, 404);
    await testMissing.body?.cancel();

    // Sign-out revokes this browser's subscription via enil_push cookie (even with empty body)
    // while leaving another device's subscription intact.
    const otherEndpoint = "https://web.push.apple.com/Qother-device";
    const subA = await web.handle(
      postJson(
        "/api/push/subscribe",
        JSON.stringify({
          endpoint,
          keys: { p256dh, auth },
          profile: "default",
        }),
        { cookie },
      ),
    );
    assertEquals(subA.status, 200);
    const pushCookie = (subA.headers.get("set-cookie") ?? "").split(";")[0];
    assert(pushCookie.startsWith("enil_push="));
    await subA.body?.cancel();

    const subB = await web.handle(
      postJson(
        "/api/push/subscribe",
        JSON.stringify({
          endpoint: otherEndpoint,
          keys: { p256dh, auth },
          profile: "default",
        }),
        { cookie },
      ),
    );
    assertEquals(subB.status, 200);
    await subB.body?.cancel();

    const signout = await web.handle(
      postJson("/api/signout", "", { cookie: `${cookie}; ${pushCookie}` }),
    );
    assertEquals(signout.status, 204);
    assert((signout.headers.get("set-cookie") ?? "").includes("enil_push=;"));

    // Browser A is now unsubscribed; Device B remains subscribed.
    const statusA = await web.handle(
      postJson(
        "/api/push/status",
        JSON.stringify({ endpoint, profile: "default" }),
        { cookie },
      ),
    );
    assertEquals((await statusA.json()).subscribed, false);
    const statusB = await web.handle(
      postJson(
        "/api/push/status",
        JSON.stringify({ endpoint: otherEndpoint, profile: "default" }),
        { cookie },
      ),
    );
    assertEquals((await statusB.json()).subscribed, true);

    // Sign-out with explicit { endpoint } in body also revokes Device B (e.g. Tailscale auto-login).
    const signoutB = await web.handle(
      postJson(
        "/api/signout",
        JSON.stringify({ endpoint: otherEndpoint }),
        { cookie },
      ),
    );
    assertEquals(signoutB.status, 204);
    const statusBAfter = await web.handle(
      postJson(
        "/api/push/status",
        JSON.stringify({ endpoint: otherEndpoint, profile: "default" }),
        { cookie },
      ),
    );
    assertEquals((await statusBAfter.json()).subscribed, false);

    // /api/push/rotate updates endpoint via enil_push cookie and returns 404 when not subscribed.
    const rotateMiss = await web.handle(
      postJson(
        "/api/push/rotate",
        JSON.stringify({
          oldEndpoint: endpoint,
          endpoint: otherEndpoint,
          keys: { p256dh, auth },
        }),
        { cookie },
      ),
    );
    assertEquals(rotateMiss.status, 404);
    await rotateMiss.body?.cancel();

    const subRotate = await web.handle(
      postJson(
        "/api/push/subscribe",
        JSON.stringify({
          endpoint,
          keys: { p256dh, auth },
          profile: "default",
          hidePreview: true,
        }),
        { cookie },
      ),
    );
    assertEquals(subRotate.status, 200);
    const rotateCookie = (subRotate.headers.get("set-cookie") ?? "").split(
      ";",
    )[0];
    await subRotate.body?.cancel();

    const rotated = await web.handle(
      postJson(
        "/api/push/rotate",
        JSON.stringify({
          endpoint: otherEndpoint,
          keys: { p256dh, auth },
        }),
        { cookie: `${cookie}; ${rotateCookie}` },
      ),
    );
    assertEquals(rotated.status, 200);
    await rotated.body?.cancel();

    const statusRotated = await web.handle(
      postJson(
        "/api/push/status",
        JSON.stringify({ endpoint: otherEndpoint, profile: "default" }),
        { cookie },
      ),
    );
    assertEquals(await statusRotated.json(), {
      subscribed: true,
      hidePreview: true,
      publicKey,
    });
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("WebSocket focus frame suppresses foreground push for the focused device only", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "enil-web-focus-" });
  await Deno.writeTextFile(
    `${stateDir}/state.json`,
    JSON.stringify({ login: { status: "ok" }, chats: [] }),
  );
  const sockPath = `${stateDir}/sock`;
  const unix = Deno.listen({ transport: "unix", path: sockPath });
  const acceptLoop = (async () => {
    try {
      for await (const conn of unix) {
        void (async () => {
          try {
            const buf = new Uint8Array(1024);
            while ((await conn.read(buf)) !== null) { /* hold open */ }
          } catch { /* closed */ }
        })();
      }
    } catch { /* listener closed */ }
  })();

  const listeners = new Set<
    (entry: {
      id: string;
      kind: string;
      [field: string]: unknown;
    }) => void
  >();
  let sentCount = 0;
  let handle = (_req: Request) =>
    Promise.resolve(new Response(null, { status: 503 }));
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen: () => {} },
    (req) => handle(req),
  );
  const addr = `127.0.0.1:${server.addr.port}`;
  const web = await createWeb({
    addr,
    key: KEY,
    stateDir,
    log: () => {},
    notices: {
      since: () => ({ entries: [], gap: false }),
      subscribe(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    },
    pushFetch: () => {
      sentCount++;
      return Promise.resolve(new Response(null, { status: 201 }));
    },
  });
  handle = web.handle;

  try {
    const cookie = await signedInCookie(web, addr);
    const pair = await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    );
    const p256dh = base64urlEncode(
      new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)),
    );
    const auth = base64urlEncode(crypto.getRandomValues(new Uint8Array(16)));
    const subRes = await web.handle(
      get("/api/push/subscribe", {
        method: "POST",
        headers: { cookie, host: addr, origin: `http://${addr}` },
        body: JSON.stringify({
          endpoint: "https://web.push.apple.com/Qfocus-device",
          keys: { p256dh, auth },
          profile: "default",
        }),
      }, addr),
    );
    assertEquals(subRes.status, 200);
    const pushCookie = (subRes.headers.get("set-cookie") ?? "").split(";")[0];
    await subRes.body?.cancel();

    // Open a real WebSocket carrying the enil_push cookie.
    const ws = new WebSocket(`ws://${addr}/api/ws`, {
      headers: { cookie: `${cookie}; ${pushCookie}`, origin: `http://${addr}` },
    } as unknown as string[]);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("ws error")), {
        once: true,
      });
    });
    // Wait for initial state frame so the bridge is ready.
    await new Promise<void>((resolve) => {
      ws.addEventListener("message", () => resolve(), { once: true });
    });

    // Ping/pong liveness probe works directly through the bridge.
    const pong = new Promise<Record<string, unknown>>((resolve) => {
      const onMsg = (ev: MessageEvent) => {
        const frame = JSON.parse(String(ev.data)) as Record<string, unknown>;
        if (frame.web === "pong") {
          ws.removeEventListener("message", onMsg);
          resolve(frame);
        }
      };
      ws.addEventListener("message", onMsg);
    });
    ws.send(JSON.stringify({ web: "ping" }));
    assertEquals(await pong, { web: "pong" });
    ws.send(JSON.stringify({ web: "focus", chat: "ualice" }));
    await new Promise((r) => setTimeout(r, 30));
    for (const fn of listeners) {
      fn({
        id: "b.1",
        kind: "notice",
        chat: "ualice",
        msg: "1",
        title: "Alice",
        body: "suppressed",
      });
    }
    await new Promise((r) => setTimeout(r, 40));
    assertEquals(sentCount, 0);

    for (const fn of listeners) {
      fn({
        id: "b.2",
        kind: "notice",
        chat: "ubob",
        msg: "2",
        title: "Bob",
        body: "delivered",
      });
    }
    await new Promise((r) => setTimeout(r, 40));
    assertEquals(sentCount, 1);

    // Closing the WebSocket clears focus -> next notice for ualice pushes.
    ws.close();
    await new Promise((r) => setTimeout(r, 40));
    for (const fn of listeners) {
      fn({
        id: "b.3",
        kind: "notice",
        chat: "ualice",
        msg: "3",
        title: "Alice",
        body: "after close",
      });
    }
    await new Promise((r) => setTimeout(r, 40));
    assertEquals(sentCount, 2);

    // A WebSocket opened WITHOUT enil_push cookie (first-time subscribe) still
    // suppresses foreground push via the endpoint field in the focus frame.
    const wsNoCookie = new WebSocket(`ws://${addr}/api/ws`, {
      headers: { cookie, origin: `http://${addr}` },
    } as unknown as string[]);
    await new Promise<void>((resolve, reject) => {
      wsNoCookie.addEventListener("open", () => resolve(), { once: true });
      wsNoCookie.addEventListener(
        "error",
        () => reject(new Error("ws error")),
        { once: true },
      );
    });
    await new Promise<void>((resolve) => {
      wsNoCookie.addEventListener("message", () => resolve(), { once: true });
    });
    wsNoCookie.send(JSON.stringify({
      web: "focus",
      chat: "ualice",
      endpoint: "https://web.push.apple.com/Qfocus-device",
    }));
    await new Promise((r) => setTimeout(r, 30));
    for (const fn of listeners) {
      fn({
        id: "b.4",
        kind: "notice",
        chat: "ualice",
        msg: "4",
        title: "Alice",
        body: "suppressed without cookie",
      });
    }
    await new Promise((r) => setTimeout(r, 40));
    assertEquals(sentCount, 2);
    wsNoCookie.close();
    await new Promise((r) => setTimeout(r, 30));
  } finally {
    web.close();
    await server.shutdown();
    unix.close();
    await acceptLoop;
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("bridge ping bypasses inbound queue without head-of-line blocking", async () => {
  const { stateDir, web, server, addr } = await served();
  const daemon = Deno.listen({ transport: "unix", path: `${stateDir}/sock` });
  const peers: Deno.UnixConn[] = [];
  const accept = (async () => {
    for await (const conn of daemon) peers.push(conn);
  })().catch(() => {});
  const connect = Deno.connect;
  let release!: () => void;
  const held = new Promise<void>((r) => release = r);
  Object.defineProperty(Deno, "connect", {
    configurable: true,
    value: async (options: Deno.UnixConnectOptions) => {
      await held;
      return await connect(options);
    },
  });
  let ws: WebSocket | undefined;
  try {
    const cookie = await signedInCookie(web, addr);
    const port = server.addr.port;
    ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws`, {
      headers: { cookie, origin: `http://127.0.0.1:${port}` },
    } as unknown as string[]);
    await new Promise<void>((resolve, reject) => {
      ws!.onopen = () => resolve();
      ws!.onerror = () => reject(new Error("WebSocket did not open"));
    });
    const pong = new Promise<string>((resolve) => {
      ws!.addEventListener("message", (ev) => {
        if (String(ev.data) === '{"web":"pong"}') resolve(String(ev.data));
      });
    });
    // Fill inbound queue behind blocked ready(); ping must still answer immediately.
    for (let i = 0; i < 10; i++) {
      ws.send(JSON.stringify({ id: i + 1, cmd: "history", chat: "c" }));
    }
    ws.send('{"web":"ping"}');
    assertEquals(await pong, '{"web":"pong"}');
    const numbered = Promise.withResolvers<string>();
    ws.addEventListener("message", (ev) => numbered.resolve(String(ev.data)), {
      once: true,
    });
    ws.send('{"web":"ping","probe":23}');
    assertEquals(await numbered.promise, '{"web":"pong","probe":23}');
  } finally {
    release();
    Object.defineProperty(Deno, "connect", {
      configurable: true,
      value: connect,
    });
    if (ws && ws.readyState === WebSocket.OPEN) ws.close();
    web.close();
    daemon.close();
    await accept;
    for (const peer of peers) {
      try {
        peer.close();
      } catch { /* already closed */ }
    }
    await server.shutdown();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("sw.js navigation fallback serves cached shell cohort without version mix", async () => {
  const swSource = await Deno.readTextFile(
    new URL("./public/sw.js", import.meta.url),
  );
  const store = new Map<string, Map<string, Response>>();
  const cacheObj = (name: string) => {
    if (!store.has(name)) store.set(name, new Map());
    const entries = store.get(name)!;
    return {
      match(req: Request | string) {
        const key = typeof req === "string" ? req : new URL(req.url).pathname;
        return Promise.resolve(entries.get(key)?.clone());
      },
      put(req: Request | string, res: Response) {
        const key = typeof req === "string" ? req : new URL(req.url).pathname;
        entries.set(key, res);
        return Promise.resolve();
      },
    };
  };
  await cacheObj("enil-shell-v1").put("/", new Response("cached-html-v1"));
  await cacheObj("enil-shell-v1").put(
    "/js/connection.js",
    new Response("cached-conn-v1"),
  );

  const listeners = new Map<string, (ev: unknown) => void>();
  const fakeSelf = {
    location: { origin: "https://box.tail.ts.net" },
    skipWaiting() {},
    clients: { claim: () => Promise.resolve() },
    registration: {},
    addEventListener(type: string, fn: (ev: unknown) => void) {
      listeners.set(type, fn);
    },
  };
  let failNav = true;
  let assetFetches = 0;
  const fakeFetch = (req: Request) => {
    const u = new URL(req.url);
    if (u.pathname === "/" && failNav) {
      return Promise.reject(new TypeError("slow nav"));
    }
    if (u.pathname === "/js/connection.js") {
      assetFetches++;
      return Promise.resolve(new Response("fresh-conn-v2"));
    }
    return Promise.resolve(new Response("fresh-html-v2"));
  };
  const fakeCaches = {
    open: (name: string) => Promise.resolve(cacheObj(name)),
    keys: () => Promise.resolve([...store.keys()]),
    delete: (name: string) => Promise.resolve(store.delete(name)),
  };

  new Function("self", "caches", "fetch", "Request", swSource)(
    fakeSelf,
    fakeCaches,
    fakeFetch,
    class extends Request {
      constructor(input: RequestInfo | URL, init?: RequestInit) {
        super(
          typeof input === "string" && input.startsWith("/")
            ? `https://box.tail.ts.net${input}`
            : input,
          init,
        );
      }
    },
  );
  const onFetch = listeners.get("fetch")!;
  const dispatchFetch = (url: string, mode = "cors") => {
    let out!: Promise<Response>;
    onFetch({
      request: { url, method: "GET", mode, headers: new Headers() },
      respondWith(p: Promise<Response>) {
        out = p;
      },
      waitUntil() {},
    });
    return out;
  };

  // Navigation fails with cached shell -> serves cached HTML and pins cohort for assets.
  const nav1 = await dispatchFetch("https://box.tail.ts.net/", "navigate");
  assertEquals(await nav1.text(), "cached-html-v1");
  const asset1 = await dispatchFetch(
    "https://box.tail.ts.net/js/connection.js",
  );
  assertEquals(await asset1.text(), "cached-conn-v1");
  assertEquals(assetFetches, 0);

  // Subsequent online navigation clears fallback mode and fetches fresh assets again.
  failNav = false;
  const nav2 = await dispatchFetch("https://box.tail.ts.net/", "navigate");
  assertEquals(await nav2.text(), "fresh-html-v2");
  const asset2 = await dispatchFetch(
    "https://box.tail.ts.net/js/connection.js",
  );
  assertEquals(await asset2.text(), "fresh-conn-v2");
  assertEquals(assetFetches, 1);
});

Deno.test("sw.js caches thumb=1 and avatar images with bounded 200 LRU and purges on 401 or clear-media-cache", async () => {
  const swSource = await Deno.readTextFile(
    new URL("./public/sw.js", import.meta.url),
  );
  const store = new Map<string, Map<string, Response>>();
  const ensureBucket = (name: string) => {
    let bucket = store.get(name);
    if (!bucket) {
      bucket = new Map();
      store.set(name, bucket);
    }
    return bucket;
  };
  const cachesStub = {
    open(name: string) {
      const bucket = ensureBucket(name);
      const keyOf = (req: Request | string) =>
        typeof req === "string" ? req : req.url;
      return Promise.resolve({
        match: (req: Request | string) =>
          Promise.resolve(bucket.get(keyOf(req))?.clone()),
        put: (req: Request | string, res: Response) => {
          const k = keyOf(req);
          bucket.delete(k);
          bucket.set(k, res.clone());
          return Promise.resolve();
        },
        delete: (req: Request | string) =>
          Promise.resolve(bucket.delete(keyOf(req))),
        keys: () =>
          Promise.resolve([...bucket.keys()].map((u) => new Request(u))),
      });
    },
    delete(name: string) {
      return Promise.resolve(store.delete(name));
    },
    keys() {
      return Promise.resolve([...store.keys()]);
    },
  };

  const listeners = new Map<string, Array<(ev: unknown) => void>>();
  let networkCalls = 0;
  let sessionCalls = 0;
  let sessionMode: "ok" | "signedOut" | "401" | "error" = "ok";
  let sessionGate: Promise<void> | null = null;
  let nextStatus = 200;
  let nextContentType = "image/jpeg";
  let nextCacheControl = "private, max-age=604800, immutable";
  let pendingFetchGate: Promise<void> | null = null;
  const selfStub = {
    location: { origin: "https://box.tail.ts.net" },
    skipWaiting() {},
    clients: {
      claim: () => Promise.resolve(),
      matchAll: () => Promise.resolve([]),
    },
    registration: { getNotifications: () => Promise.resolve([]) },
    addEventListener(type: string, fn: (ev: unknown) => void) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
  };
  const fetchStub = async (req: Request | string) => {
    const url = typeof req === "string" ? req : req.url;
    if (new URL(url).pathname === "/api/session") {
      sessionCalls++;
      if (sessionGate) await sessionGate;
      if (sessionMode === "error") throw new TypeError("offline");
      if (sessionMode === "401") return new Response(null, { status: 401 });
      return new Response(
        JSON.stringify({ signedIn: sessionMode === "ok" }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    }
    networkCalls++;
    if (pendingFetchGate) await pendingFetchGate;
    const body = new TextEncoder().encode(`img:${url}:${networkCalls}`);
    return new Response(body, {
      status: nextStatus,
      headers: {
        "content-type": nextContentType,
        "cache-control": nextCacheControl,
      },
    });
  };

  const runSw = new Function("self", "caches", "fetch", swSource);
  runSw(selfStub, cachesStub, fetchStub);

  const dispatchFetch = async (
    url: string,
    mode?: string,
  ): Promise<{ intercepted: boolean; response: Response | null }> => {
    let responsePromise: Promise<Response> | null = null;
    const waits: Promise<unknown>[] = [];
    const req = new Request(url, { method: "GET" });
    if (mode) Object.defineProperty(req, "mode", { value: mode });
    const ev = {
      request: req,
      respondWith(p: Promise<Response>) {
        responsePromise = p;
      },
      waitUntil(p: Promise<unknown>) {
        waits.push(p);
      },
    };
    for (const fn of listeners.get("fetch") ?? []) fn(ev);
    if (!responsePromise) return { intercepted: false, response: null };
    const response = await (responsePromise as Promise<Response>);
    await Promise.allSettled(waits);
    return { intercepted: true, response };
  };

  const origin = "https://box.tail.ts.net";
  // Navigate requests to /api/file bypass cacheFirstMedia directly.
  assertEquals(
    (await dispatchFetch(
      `${origin}/api/file?path=%2Ftmp%2Fmedia%2F1-preview&thumb=1`,
      "navigate",
    )).intercepted,
    false,
  );

  const thumbUrl = `${origin}/api/file?path=%2Ftmp%2Fmedia%2F1-preview&thumb=1`;
  const dispatchMessage = async (data: unknown) => {
    const waits: Promise<unknown>[] = [];
    for (const fn of listeners.get("message") ?? []) {
      fn({ data, waitUntil: (p: Promise<unknown>) => waits.push(p) });
    }
    await Promise.allSettled(waits);
  };
  const origNow = Date.now;
  let fakeNow = 1_000_000;
  Date.now = () => fakeNow;
  try {
    // Cache-first for thumb=1, profile-prefixed thumb=1, and /media/avatars/ (session-verified).
    const r1 = await dispatchFetch(thumbUrl);
    assertEquals(r1.intercepted, true);
    assertEquals(networkCalls, 1);
    assertEquals(sessionCalls, 0);
    const r2 = await dispatchFetch(thumbUrl);
    assertEquals(r2.intercepted, true);
    assertEquals(networkCalls, 1, "cache hit skips /api/file network");
    assertEquals(sessionCalls, 1, "cache hit validates /api/session");
    assertEquals(await r2.response!.text(), await r1.response!.text());
    const r3 = await dispatchFetch(thumbUrl);
    assertEquals(r3.intercepted, true);
    assertEquals(
      networkCalls,
      1,
      "LRU refresh keeps entry cached after consuming previous hit body",
    );
    assertEquals(
      sessionCalls,
      1,
      "cache hit within 30s TTL reuses verified /api/session",
    );
    assertEquals(await r3.response!.text(), `img:${thumbUrl}:1`);

    // Post-30s TTL expiry triggers one coalesced /api/session check for concurrent hits.
    fakeNow += 31_000;
    const callsBeforeBurst = sessionCalls;
    let releaseSession!: () => void;
    sessionGate = new Promise<void>((r) => releaseSession = r);
    const burst = Promise.all([
      dispatchFetch(thumbUrl),
      dispatchFetch(thumbUrl),
    ]);
    await Promise.resolve();
    await Promise.resolve();
    releaseSession();
    sessionGate = null;
    const burstRes = await burst;
    assertEquals(burstRes.every((r) => r.response?.status === 200), true);
    assertEquals(networkCalls, 1);
    assertEquals(sessionCalls - callsBeforeBurst, 1);
    await dispatchFetch(thumbUrl);
    assertEquals(
      sessionCalls - callsBeforeBurst,
      1,
      "subsequent hit reuses refreshed 30s TTL",
    );

    // Revoked session after TTL expiry purges cache and falls through to server 401; never caches unauth.
    fakeNow += 31_000;
    sessionMode = "signedOut";
    nextStatus = 401;
    const revokedRes = await dispatchFetch(thumbUrl);
    assertEquals(revokedRes.response?.status, 401);
    assertEquals(store.has("enil-media-v1"), false);
    assertEquals(networkCalls, 2);

    // Re-populate cache, then test /api/session offline error fails closed without caching error.
    sessionMode = "ok";
    nextStatus = 200;
    await dispatchFetch(thumbUrl);
    assertEquals(store.get("enil-media-v1")?.size, 1);
    sessionMode = "error";
    nextStatus = 503;
    const errRes = await dispatchFetch(thumbUrl);
    assertEquals(errRes.response?.status, 503);
    assertEquals(networkCalls, 4);

    // Warm 30s TTL is invalidated immediately by clear-media-cache message.
    sessionMode = "ok";
    nextStatus = 200;
    const warmed = await dispatchFetch(thumbUrl);
    assertEquals(warmed.response?.status, 200);
    const callsBeforeClear = sessionCalls;
    await dispatchMessage({ type: "clear-media-cache" });
    assertEquals(store.has("enil-media-v1"), false);
    await dispatchFetch(thumbUrl);
    const afterClearHit = await dispatchFetch(thumbUrl);
    assertEquals(afterClearHit.response?.status, 200);
    assertEquals(
      sessionCalls - callsBeforeClear,
      1,
      "clear-media-cache resets 30s session TTL immediately",
    );
  } finally {
    Date.now = origNow;
  }
  sessionMode = "ok";
  nextStatus = 200;
  const callsBeforeProfile = networkCalls;

  const profileThumbUrl =
    `${origin}/p/work/api/file?path=%2Ftmp%2Fmedia%2F2-preview&thumb=1`;
  const rp = await dispatchFetch(profileThumbUrl);
  assertEquals(rp.intercepted, true);
  assertEquals(networkCalls, callsBeforeProfile + 1);

  const avatarUrl =
    `${origin}/api/file?path=%2Ftmp%2Fmedia%2Favatars%2Fabc.jpg`;
  const ra1 = await dispatchFetch(avatarUrl);
  const ra2 = await dispatchFetch(avatarUrl);
  assertEquals(ra1.intercepted, true);
  assertEquals(ra2.intercepted, true);
  assertEquals(networkCalls, callsBeforeProfile + 2);

  // Never intercepts download=1, qr-*.png, or full non-thumb images.
  assertEquals(
    (await dispatchFetch(
      `${origin}/api/file?path=%2Ftmp%2Fmedia%2F1&download=1`,
    )).intercepted,
    false,
  );
  assertEquals(
    (await dispatchFetch(
      `${origin}/api/file?path=%2Ftmp%2Fqr-123.png&thumb=1`,
    )).intercepted,
    false,
  );
  assertEquals(
    (await dispatchFetch(`${origin}/api/file?path=%2Ftmp%2Fmedia%2F1`))
      .intercepted,
    false,
  );

  // no-store and non-image content-type responses are not cached.
  nextCacheControl = "no-store";
  await dispatchFetch(`${origin}/api/file?path=%2Ftmp%2Fmedia%2Fns&thumb=1`);
  assertEquals(
    store.get("enil-media-v1")?.has(
      `${origin}/api/file?path=%2Ftmp%2Fmedia%2Fns&thumb=1`,
    ),
    false,
  );
  nextCacheControl = "private, max-age=604800, immutable";
  nextContentType = "application/octet-stream";
  await dispatchFetch(`${origin}/api/file?path=%2Ftmp%2Fmedia%2Fbin&thumb=1`);
  assertEquals(
    store.get("enil-media-v1")?.has(
      `${origin}/api/file?path=%2Ftmp%2Fmedia%2Fbin&thumb=1`,
    ),
    false,
  );
  nextContentType = "image/jpeg";

  // LRU eviction caps enil-media-v1 at 200 entries.
  for (let i = 0; i < 205; i++) {
    await dispatchFetch(`${origin}/api/file?path=%2Ftmp%2Fm-${i}&thumb=1`);
  }
  assertEquals(store.get("enil-media-v1")?.size, 200);
  assertEquals(store.get("enil-media-v1")?.has(thumbUrl), false);

  // 401 purges enil-media-v1.
  nextStatus = 401;
  await dispatchFetch(`${origin}/api/file?path=%2Ftmp%2Fm-auth&thumb=1`);
  assertEquals(store.has("enil-media-v1"), false);
  nextStatus = 200;

  // clear-media-cache message purges enil-media-v1.
  await dispatchFetch(thumbUrl);
  assertEquals(store.get("enil-media-v1")?.size, 1);
  await dispatchMessage({ type: "clear-media-cache" });
  assertEquals(store.has("enil-media-v1"), false);

  // In-flight fetch started before clear-media-cache must not repopulate cache.
  let releaseSlowFetch!: () => void;
  pendingFetchGate = new Promise<void>((r) => releaseSlowFetch = r);
  const slowFetch = dispatchFetch(thumbUrl);
  await Promise.resolve();
  await dispatchMessage({ type: "clear-media-cache" });
  pendingFetchGate = null;
  releaseSlowFetch();
  await slowFetch;
  assertEquals(store.has("enil-media-v1"), false);

  // activate cleans old enil-shell-* and enil-media-* versions.
  store.set("enil-shell-v0", new Map());
  store.set("enil-media-v0", new Map());
  const actWaits: Promise<unknown>[] = [];
  for (const fn of listeners.get("activate") ?? []) {
    fn({ waitUntil: (p: Promise<unknown>) => actWaits.push(p) });
  }
  await Promise.allSettled(actWaits);
  assertEquals(store.has("enil-shell-v0"), false);
  assertEquals(store.has("enil-media-v0"), false);
});

Deno.test("originAllowed accepts HTTP/2 :authority requests without a Host header and rejects invalid Host/Origin", async () => {
  assertEquals(
    originAllowed(
      new Request("https://box.tail.ts.net:3441/api/push/status", {
        method: "POST",
        headers: { origin: "https://box.tail.ts.net:3441" },
      }),
    ),
    true,
  );
  assertEquals(
    originAllowed(
      new Request("http://box:3440/api/signin", {
        method: "POST",
        headers: { origin: "http://box:3440" },
      }),
    ),
    true,
  );
  assertEquals(
    originAllowed(
      new Request("https://box.tail.ts.net:3441/api/push/status", {
        method: "POST",
        headers: {
          origin: "https://box.tail.ts.net:3441",
          host: "box.tail.ts.net:3441",
        },
      }),
    ),
    true,
  );
  for (
    const req of [
      new Request("https://box.tail.ts.net:3441/api/push/status", {
        method: "POST",
        headers: { origin: "https://evil.example" },
      }),
      new Request("https://box.tail.ts.net:3441/api/push/status", {
        method: "POST",
        headers: { origin: "null" },
      }),
      new Request("https://box.tail.ts.net:3441/api/push/status", {
        method: "POST",
        headers: { origin: "https://box.tail.ts.net:3441", host: "" },
      }),
      new Request("https://box.tail.ts.net:3441/api/push/status", {
        method: "POST",
        headers: { origin: "https://box.tail.ts.net:3441", host: "other:3441" },
      }),
      new Request("https://box.tail.ts.net:3441/api/push/status", {
        method: "POST",
        headers: {
          origin: "https://box.tail.ts.net:3441",
          host: "user@box.tail.ts.net:3441",
        },
      }),
      new Request("https://box.tail.ts.net:3441/api/push/status", {
        method: "POST",
        headers: {
          origin: "https://box.tail.ts.net:3441",
          host: "box.tail.ts.net:3441/x",
        },
      }),
      new Request("https://box.tail.ts.net:3441/api/push/status", {
        method: "POST",
        headers: {
          origin: "https://box.tail.ts.net:3441",
          host: "box.tail.ts.net:3441?a=1",
        },
      }),
      new Request("https://box.tail.ts.net:3441/api/push/status", {
        method: "POST",
        headers: { origin: "https://box.tail.ts.net:3441/path" },
      }),
      new Request("https://box.tail.ts.net:3441/api/push/status", {
        method: "POST",
        headers: { origin: "https://user@box.tail.ts.net:3441" },
      }),
      new Request("ftp://box.tail.ts.net/file", {
        method: "POST",
        headers: { origin: "ftp://box.tail.ts.net" },
      }),
    ]
  ) {
    assertEquals(originAllowed(req), false, req.url);
  }

  const httpsHost = "100.64.0.1:3441";
  const httpsOrigin = `https://${httpsHost}`;
  const { stateDir, web } = await fixture();
  try {
    const signin = await web.handle(
      new Request(`${httpsOrigin}/api/signin`, {
        method: "POST",
        headers: { origin: httpsOrigin },
        body: JSON.stringify({ key: KEY }),
      }),
      undefined,
      httpsHost,
    );
    assertEquals(signin.status, 204);
    const cookie = (signin.headers.get("set-cookie") ?? "").split(";")[0];
    assert(cookie.startsWith("enil_web="));
    await signin.body?.cancel();

    const crossRes = await web.handle(
      new Request(`${httpsOrigin}/api/push/subscribe`, {
        method: "POST",
        headers: { cookie, origin: "https://evil.example" },
        body: "{}",
      }),
      undefined,
      httpsHost,
    );
    assertEquals(crossRes.status, 403);
    await crossRes.body?.cancel();

    const nullOriginRes = await web.handle(
      new Request(`${httpsOrigin}/api/push/status`, {
        method: "POST",
        headers: { cookie, origin: "null" },
        body: "{}",
      }),
      undefined,
      httpsHost,
    );
    assertEquals(nullOriginRes.status, 403);
    await nullOriginRes.body?.cancel();

    const emptyHostRes = await web.handle(
      new Request(`${httpsOrigin}/api/push/status`, {
        method: "POST",
        headers: { cookie, origin: httpsOrigin, host: "" },
        body: "{}",
      }),
      undefined,
      httpsHost,
    );
    assertEquals(emptyHostRes.status, 421);
    await emptyHostRes.body?.cancel();
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("versioned static assets serve immutable responses and bundled HTML strips modulepreload and font preload", async () => {
  const bundleOut = await new Deno.Command("sh", {
    args: ["./enil-bundle.sh", "--if-stale", "--deno", Deno.execPath()],
    cwd: new URL("../", import.meta.url).pathname,
    stdout: "piped",
    stderr: "piped",
  }).output();
  assert(
    bundleOut.success,
    new TextDecoder().decode(bundleOut.stderr),
  );
  const { stateDir, web } = await fixture();
  try {
    const htmlRes = await web.handle(get("/"));
    assertEquals(htmlRes.status, 200);
    assertEquals(htmlRes.headers.get("cache-control"), "no-cache");
    const htmlTag = htmlRes.headers.get("etag");
    assert(htmlTag);
    const html = await htmlRes.text();

    const verMatch = /\/a\/([0-9a-f]{12})\/js\/app-bundle\.js/.exec(html);
    assert(
      verMatch,
      "HTML must rewrite entrypoint to /a/<version>/js/app-bundle.js",
    );
    const version = verMatch[1];
    assert(html.includes(`<script src="/a/${version}/js/boot.js"></script>`));
    assert(
      html.includes(`<link rel="stylesheet" href="/a/${version}/app.css">`),
    );
    assert(!html.includes('rel="modulepreload"'));
    assert(!html.includes("geist.woff2"));
    assertEquals(
      html.match(/\b(?:href|src)="\/(?:app\.css|js\/[a-z][a-z0-9-]*\.js)"/g),
      null,
      "every CSS/JS reference in index.html must be versioned",
    );

    const html304 = await web.handle(
      get("/", { headers: { "if-none-match": htmlTag } }),
    );
    assertEquals(html304.status, 304);
    assertEquals(html304.headers.get("cache-control"), "no-cache");

    for (
      const p of [
        `/a/${version}/app.css`,
        `/a/${version}/js/app-bundle.js`,
        `/a/${version}/js/app-bundle.js.map`,
        `/a/${version}/geist.woff2`,
      ]
    ) {
      const res = await web.handle(get(p));
      assertEquals(res.status, 200, p);
      if (p.endsWith(".map")) {
        assertEquals(
          res.headers.get("content-type"),
          "application/json; charset=utf-8",
          p,
        );
      }
      assertEquals(
        res.headers.get("cache-control"),
        "public, max-age=31536000, immutable",
        p,
      );
      const tag = res.headers.get("etag");
      assert(tag, p);
      await res.body?.cancel();

      const res304 = await web.handle(
        get(p, { headers: { "if-none-match": tag } }),
      );
      assertEquals(res304.status, 304, p);
      assertEquals(
        res304.headers.get("cache-control"),
        "public, max-age=31536000, immutable",
        p,
      );
    }

    const wrongVersion = await web.handle(get("/a/000000000000/app.css"));
    assertEquals(wrongVersion.status, 404);
    await wrongVersion.body?.cancel();

    for (const legacy of ["/app.css", "/js/app.js", "/js/app-bundle.js"]) {
      const res = await web.handle(get(legacy));
      assertEquals(res.status, 200, legacy);
      assertEquals(res.headers.get("cache-control"), "no-cache", legacy);
      await res.body?.cancel();
    }
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("createWeb unbundled option serves versioned individual ES modules with modulepreload", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "enil-web-unbundled-" });
  const web = await createWeb({
    addr: ADDR,
    key: KEY,
    stateDir,
    log: () => {},
    unbundled: true,
  });
  try {
    const html = await (await web.handle(get("/"))).text();
    const verMatch = /\/a\/([0-9a-f]{12})\/js\/app\.js/.exec(html);
    assert(verMatch, "unbundled HTML must reference /a/<version>/js/app.js");
    const version = verMatch[1];
    assert(
      html.includes(
        `<link rel="modulepreload" href="/a/${version}/js/connection.js">`,
      ),
    );
    assert(!html.includes("app-bundle.js"));
    assertEquals(
      html.match(/\b(?:href|src)="\/(?:app\.css|js\/[a-z][a-z0-9-]*\.js)"/g),
      null,
      "every unbundled CSS/JS reference in index.html must be versioned",
    );
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("web:bundle produces valid browser bundle and linked sourcemap", async () => {
  const daemonDir = new URL("../", import.meta.url).pathname;
  const jsDir = new URL("./public/js/", import.meta.url);
  const bundleOut = await new Deno.Command("sh", {
    args: ["./enil-bundle.sh", "--deno", Deno.execPath()],
    cwd: daemonDir,
    stdout: "piped",
    stderr: "piped",
  }).output();
  assert(bundleOut.success, new TextDecoder().decode(bundleOut.stderr));
  const js = await Deno.readTextFile(new URL("app-bundle.js", jsDir));
  assert(js.length > 0);
  assertEquals(
    js.trimEnd().split("\n").at(-1),
    "//# sourceMappingURL=app-bundle.js.map",
  );
  const map = JSON.parse(
    await Deno.readTextFile(new URL("app-bundle.js.map", jsDir)),
  ) as {
    version?: number;
    sources?: string[];
    sourcesContent?: unknown[];
  };
  assertEquals(map.version, 3);
  assert(Array.isArray(map.sources) && map.sources.length >= 2);
  assert(map.sources.includes("app.js"), `sources: ${map.sources}`);
  assert(
    map.sources.includes("connection.js"),
    `sources: ${map.sources}`,
  );
  for (const src of map.sources) {
    assert(
      !src.startsWith("../") && !src.startsWith("/"),
      `sourcemap source escaped web/public/js/: ${src}`,
    );
    await Deno.stat(new URL(src, jsDir));
  }
  assertEquals(map.sourcesContent?.length, map.sources.length);
  const leftover = [...Deno.readDirSync(jsDir)].filter((entry) =>
    entry.name.startsWith(".enil-bundle.")
  );
  assertEquals(leftover, []);
});

Deno.test("versionAssets strips modulepreload regardless of attribute order and falls back when bundle is absent", async () => {
  const enc = (text: string) =>
    new TextEncoder().encode(text) as Uint8Array<ArrayBuffer>;
  const makeAsset = (text: string, type = "text/javascript; charset=utf-8") =>
    ({
      body: enc(text),
      etag: '"tag"',
      type,
      coded: new Map(),
    }) satisfies Asset;
  const html = [
    "<!doctype html><html><head>",
    '<link rel="stylesheet" href="/app.css">',
    '<link href="/js/connection.js" rel="modulepreload">',
    '<link rel="modulepreload" crossorigin href="/js/dom.js">',
    '<script type="module" src="/js/app.js"></script>',
    "</head><body></body></html>",
  ].join("\n");

  const bundled = new Map<string, Asset>([
    ["/index.html", makeAsset(html, "text/html; charset=utf-8")],
    ["/app.css", makeAsset("body{}", "text/css; charset=utf-8")],
    ["/js/connection.js", makeAsset("export {};")],
    ["/js/dom.js", makeAsset("export {};")],
    ["/js/app.js", makeAsset("export {};")],
    ["/js/app-bundle.js", makeAsset("(()=>{})();")],
  ]);
  await versionAssets(bundled, "0123456789ab");
  const bundledHtml = new TextDecoder().decode(
    bundled.get("/index.html")!.body,
  );
  assert(!bundledHtml.includes('rel="modulepreload"'));
  assert(
    bundledHtml.includes(
      '<script type="module" src="/a/0123456789ab/js/app-bundle.js"></script>',
    ),
  );
  assert(
    bundledHtml.includes(
      '<link rel="stylesheet" href="/a/0123456789ab/app.css">',
    ),
  );

  const unbundled = new Map<string, Asset>([
    ["/index.html", makeAsset(html, "text/html; charset=utf-8")],
    ["/app.css", makeAsset("body{}", "text/css; charset=utf-8")],
    ["/js/connection.js", makeAsset("export {};")],
    ["/js/dom.js", makeAsset("export {};")],
    ["/js/app.js", makeAsset("export {};")],
  ]);
  await versionAssets(unbundled, "0123456789ab");
  const unbundledHtml = new TextDecoder().decode(
    unbundled.get("/index.html")!.body,
  );
  assert(
    unbundledHtml.includes(
      '<link href="/a/0123456789ab/js/connection.js" rel="modulepreload">',
    ),
  );
  assert(
    unbundledHtml.includes(
      '<link rel="modulepreload" crossorigin href="/a/0123456789ab/js/dom.js">',
    ),
  );
  assert(
    unbundledHtml.includes(
      '<script type="module" src="/a/0123456789ab/js/app.js"></script>',
    ),
  );
});

Deno.test("sw.js serves versioned assets cache-first and prunes superseded asset versions on fresh navigation", async () => {
  const swSource = await Deno.readTextFile(
    new URL("./public/sw.js", import.meta.url),
  );
  const store = new Map<string, Map<string, Response>>();
  const cacheObj = (name: string) => {
    if (!store.has(name)) store.set(name, new Map());
    const entries = store.get(name)!;
    return {
      match(req: Request | string) {
        const key = typeof req === "string" ? req : new URL(req.url).pathname;
        return Promise.resolve(entries.get(key)?.clone());
      },
      put(req: Request | string, res: Response) {
        const key = typeof req === "string" ? req : new URL(req.url).pathname;
        entries.set(key, res);
        return Promise.resolve();
      },
      keys() {
        return Promise.resolve(
          [...entries.keys()].map((k) =>
            new Request(`https://box.tail.ts.net${k}`)
          ),
        );
      },
      delete(req: Request | string) {
        const key = typeof req === "string" ? req : new URL(req.url).pathname;
        return Promise.resolve(entries.delete(key));
      },
    };
  };

  const listeners = new Map<string, (ev: unknown) => void>();
  const fakeSelf = {
    location: { origin: "https://box.tail.ts.net" },
    skipWaiting() {},
    clients: { claim: () => Promise.resolve() },
    registration: {},
    addEventListener(type: string, fn: (ev: unknown) => void) {
      listeners.set(type, fn);
    },
  };
  let appFetches = 0;
  let navFail = false;
  let navVersion = "bbbbbbbbbbbb";
  const fakeFetch = (req: Request) => {
    const u = new URL(req.url);
    if (u.pathname === "/") {
      if (navFail) return Promise.reject(new TypeError("offline"));
      return Promise.resolve(
        new Response(
          `<script type="module" src="/a/${navVersion}/js/app.js"></script>`,
          { headers: { "content-type": "text/html" } },
        ),
      );
    }
    if (u.pathname === "/a/aaaaaaaaaaaa/js/app.js") {
      appFetches++;
      return Promise.resolve(new Response("app-v1"));
    }
    if (u.pathname === "/a/bbbbbbbbbbbb/js/app.js") {
      return Promise.resolve(new Response("app-v2"));
    }
    return Promise.resolve(new Response("ok"));
  };
  const fakeCaches = {
    open: (name: string) => Promise.resolve(cacheObj(name)),
    keys: () => Promise.resolve([...store.keys()]),
    delete: (name: string) => Promise.resolve(store.delete(name)),
  };

  new Function("self", "caches", "fetch", "Request", swSource)(
    fakeSelf,
    fakeCaches,
    fakeFetch,
    class extends Request {
      constructor(input: RequestInfo | URL, init?: RequestInit) {
        super(
          typeof input === "string" && input.startsWith("/")
            ? `https://box.tail.ts.net${input}`
            : input,
          init,
        );
      }
    },
  );
  const onFetch = listeners.get("fetch")!;
  const dispatchFetch = async (url: string, mode = "cors") => {
    let out!: Promise<Response>;
    const pending: Promise<unknown>[] = [];
    onFetch({
      request: { url, method: "GET", mode, headers: new Headers() },
      respondWith(p: Promise<Response>) {
        out = p;
      },
      waitUntil(p: Promise<unknown>) {
        pending.push(p);
      },
    });
    const res = await out;
    await Promise.all(pending);
    return res;
  };

  // First request hits network and populates cache; second serves cache-first with 0 fetches.
  const hit1 = await dispatchFetch(
    "https://box.tail.ts.net/a/aaaaaaaaaaaa/js/app.js",
  );
  assertEquals(await hit1.text(), "app-v1");
  assertEquals(appFetches, 1);

  const hit2 = await dispatchFetch(
    "https://box.tail.ts.net/a/aaaaaaaaaaaa/js/app.js",
  );
  assertEquals(await hit2.text(), "app-v1");
  assertEquals(appFetches, 1);

  // Offline navigation keeps cached v1 intact.
  await cacheObj("enil-shell-v1").put("/", new Response("cached-nav"));
  navFail = true;
  const offlineNav = await dispatchFetch(
    "https://box.tail.ts.net/",
    "navigate",
  );
  assertEquals(await offlineNav.text(), "cached-nav");
  assert(store.get("enil-assets-v1")?.has("/a/aaaaaaaaaaaa/js/app.js"));

  // Fresh navigation carrying v2 prunes superseded v1 entries.
  navFail = false;
  navVersion = "bbbbbbbbbbbb";
  const onlineNav = await dispatchFetch("https://box.tail.ts.net/", "navigate");
  await onlineNav.body?.cancel();
  assert(!store.get("enil-assets-v1")?.has("/a/aaaaaaaaaaaa/js/app.js"));

  // Populate v2 and navigate with v2 -> v2 stays cached.
  const hitV2 = await dispatchFetch(
    "https://box.tail.ts.net/a/bbbbbbbbbbbb/js/app.js",
  );
  assertEquals(await hitV2.text(), "app-v2");
  const keepNav = await dispatchFetch("https://box.tail.ts.net/", "navigate");
  await keepNav.body?.cancel();
  assert(store.get("enil-assets-v1")?.has("/a/bbbbbbbbbbbb/js/app.js"));
});

Deno.test("bootstrap preload hint and /api/bootstrap + read-only /api/history enforce auth and origin", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "enil-web-boot-" });
  const paddedChats = Array.from({ length: 20 }, (_, i) => ({
    mid: `c-boot-${i}`,
    name: `Bootstrap Chat ${i}`,
    unread: 0,
    lastMessage: `Message preview ${i} padding text`,
  }));
  const dispatches: Array<Record<string, unknown>> = [];
  await Deno.mkdir(`${stateDir}/media`, { recursive: true });
  await Deno.writeTextFile(
    `${stateDir}/state.json`,
    JSON.stringify({
      bootId: "boot-1",
      login: { status: "ok" },
      me: { mid: "u-me", displayName: "Me" },
      chats: paddedChats,
    }),
  );
  const web = await createWeb({
    addr: ADDR,
    key: KEY,
    stateDir,
    log: () => {},
    localBus: {
      dispatch(req) {
        dispatches.push(req);
        return Promise.resolve({
          id: req.id,
          ok: true,
          data: [{ id: "m-1", chat: req.chat, text: "hello from bootstrap" }],
        });
      },
      subscribe: () => () => {},
      eventsFrame: () => null,
    },
  });
  try {
    // Signed-out or bad cookie only gets /api/session preload hint.
    const outDoc = await web.handle(get("/"));
    assertEquals(
      outDoc.headers.get("link"),
      "</api/session>; rel=preload; as=fetch; crossorigin",
    );
    await outDoc.body?.cancel();

    const outBoot = await web.handle(get("/api/bootstrap"));
    assertEquals(outBoot.status, 401);
    await outBoot.body?.cancel();

    const outHist = await web.handle(get("/api/history?chat=c-boot-1"));
    assertEquals(outHist.status, 401);
    await outHist.body?.cancel();

    const loginRes = await web.handle(get(`/?key=${KEY}`));
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0];
    await loginRes.body?.cancel();

    // Signed-in GET / gets both /api/session and /api/bootstrap hints, unless ?profile= is set.
    const inDoc = await web.handle(get("/", { headers: { cookie } }));
    assertEquals(
      inDoc.headers.get("link"),
      "</api/session>; rel=preload; as=fetch; crossorigin, </api/bootstrap>; rel=preload; as=fetch; crossorigin",
    );
    await inDoc.body?.cancel();

    const profDoc = await web.handle(
      get("/?profile=work", { headers: { cookie } }),
    );
    assertEquals(
      profDoc.headers.get("link"),
      "</api/session>; rel=preload; as=fetch; crossorigin",
    );
    await profDoc.body?.cancel();

    // Cross-origin request is refused.
    const badOrigin = await web.handle(
      get("/api/bootstrap", {
        headers: { cookie, origin: "https://evil.example" },
      }),
    );
    assertEquals(badOrigin.status, 403);
    await badOrigin.body?.cancel();

    // Valid signed-in GET /api/bootstrap returns gzipped state snapshot when >= 512 bytes.
    const bootRes = await web.handle(
      get("/api/bootstrap", {
        headers: { cookie, "accept-encoding": "gzip" },
      }),
    );
    assertEquals(bootRes.status, 200);
    assertEquals(bootRes.headers.get("cache-control"), "no-store");
    assertEquals(bootRes.headers.get("content-encoding"), "gzip");
    assert(bootRes.body);
    const bootText = await new Response(
      bootRes.body.pipeThrough(new DecompressionStream("gzip")),
    ).text();
    const bootJson = JSON.parse(bootText) as {
      state?: { bootId?: string; chats?: unknown[] };
    };
    assertEquals(bootJson.state?.bootId, "boot-1");
    assertEquals(bootJson.state?.chats?.length, 20);

    // /api/history validates chat id and cross-origin, and enforces markRead: false.
    const badOriginHist = await web.handle(
      get("/api/history?chat=c-boot-1", {
        headers: { cookie, origin: "https://evil.example" },
      }),
    );
    assertEquals(badOriginHist.status, 403);
    await badOriginHist.body?.cancel();

    const badChatHist = await web.handle(
      get("/api/history?chat=../bad", { headers: { cookie } }),
    );
    assertEquals(badChatHist.status, 400);
    await badChatHist.body?.cancel();

    const histRes = await web.handle(
      get("/api/history?chat=c-boot-1&count=25", { headers: { cookie } }),
    );
    assertEquals(histRes.status, 200);
    assertEquals(histRes.headers.get("cache-control"), "no-store");
    const histJson = await histRes.json() as {
      ok?: boolean;
      data?: Array<{ id: string }>;
    };
    assertEquals(histJson.ok, true);
    assertEquals(histJson.data?.[0]?.id, "m-1");
    assertEquals(dispatches, [{
      id: 1,
      cmd: "history",
      chat: "c-boot-1",
      count: 25,
      markRead: false,
    }]);

    // prewarmAssets populates both gzip and br variants without leaking handles.
    const assets = await loadAssets(new URL("./public/", import.meta.url));
    await prewarmAssets(assets);
    const css = assets.get("/app.css")!;
    assertEquals(css.coded.has("gzip"), true);
    assertEquals(css.coded.has("br"), true);
    const gzipCss = await css.coded.get("gzip")!;
    assert(gzipCss.body.byteLength < css.body.byteLength);
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("/api/history skips live socket push lines and enforces in-flight cap", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "enil-web-hist-sock-" });
  const sockPath = `${stateDir}/sock`;
  const listener = Deno.listen({ transport: "unix", path: sockPath });
  const serverConns = new Set<Deno.UnixConn>();
  const received: Array<Record<string, unknown>> = [];
  const acceptLoop = (async () => {
    for await (const conn of listener) {
      serverConns.add(conn);
      void (async () => {
        try {
          const encoder = new TextEncoder();
          // Push live event and chat frames ahead of the command reply, just like panelPushers.
          const pushes = encoder.encode(
            JSON.stringify({
              event: {
                kind: "message",
                chat: "c-other",
                message: { id: "ev-1", text: "live push" },
              },
            }) +
              "\n" +
              JSON.stringify({ chat: { mid: "c-other", unread: 1 } }) +
              "\n",
          );
          await conn.write(pushes);
          const reader = conn.readable
            .pipeThrough(new TextDecoderStream())
            .pipeThrough(new TextLineStream())
            .getReader();
          const line = await reader.read();
          if (!line.done && line.value) {
            const cmd = JSON.parse(line.value) as Record<string, unknown>;
            received.push(cmd);
            const reply = encoder.encode(
              JSON.stringify({
                id: cmd.id,
                ok: true,
                data: [{ id: "sock-m1", text: "from socket" }],
              }) + "\n",
            );
            await conn.write(reply);
          }
          await reader.cancel().catch(() => {});
        } catch {
          /* listener closed */
        } finally {
          serverConns.delete(conn);
          try {
            conn.close();
          } catch { /* closed */ }
        }
      })();
    }
  })();
  await Deno.writeTextFile(
    `${stateDir}/state.json`,
    JSON.stringify({
      bootId: "boot-sock",
      login: { status: "ok" },
      me: { mid: "u-me" },
      chats: [],
    }),
  );
  const webSock = await createWeb({
    addr: ADDR,
    key: KEY,
    stateDir,
    https: false,
  });
  let webCap: Awaited<ReturnType<typeof createWeb>> | null = null;
  const capDir = await Deno.makeTempDir({ prefix: "enil-web-hist-cap-" });
  try {
    const loginRes = await webSock.handle(get(`/?key=${KEY}`));
    const cookie = loginRes.headers.get("set-cookie")!.split(";")[0];
    await loginRes.body?.cancel();

    const sockRes = await webSock.handle(
      get("/api/history?chat=c-sock-1&count=15&markRead=1", {
        headers: { cookie },
      }),
    );
    assertEquals(sockRes.status, 200);
    const sockJson = await sockRes.json() as {
      ok?: boolean;
      data?: Array<{ id: string; text: string }>;
    };
    assertEquals(sockJson.ok, true);
    assertEquals(sockJson.data, [{ id: "sock-m1", text: "from socket" }]);
    assertEquals(received.length, 1);
    assertEquals(received[0].cmd, "history");
    assertEquals(received[0].chat, "c-sock-1");
    assertEquals(received[0].count, 15);
    assertEquals(received[0].markRead, false);

    // In-flight cap holds at 8 concurrent /api/history requests and rejects the 9th with 503.
    await Deno.writeTextFile(
      `${capDir}/state.json`,
      JSON.stringify({ login: { status: "ok" }, chats: [] }),
    );
    let release!: () => void;
    const gate = new Promise<void>((r) => release = r);
    let inBus = 0;
    webCap = await createWeb({
      addr: ADDR,
      key: KEY,
      stateDir: capDir,
      https: false,
      localBus: {
        async dispatch() {
          inBus++;
          await gate;
          return { ok: true, data: [{ id: "cap-1" }] };
        },
        subscribe: () => () => {},
        eventsFrame: () => null,
      },
    });
    const capLogin = await webCap.handle(get(`/?key=${KEY}`));
    const capCookie = capLogin.headers.get("set-cookie")!.split(";")[0];
    await capLogin.body?.cancel();

    const pending = Array.from(
      { length: 8 },
      () =>
        webCap!.handle(
          get("/api/history?chat=c-cap", { headers: { cookie: capCookie } }),
        ),
    );
    while (inBus < 8) {
      await new Promise((r) => setTimeout(r, 1));
    }
    const ninth = await webCap.handle(
      get("/api/history?chat=c-cap", { headers: { cookie: capCookie } }),
    );
    assertEquals(ninth.status, 503);
    await ninth.body?.cancel();

    release();
    for (const p of pending) {
      const res = await p;
      assertEquals(res.status, 200);
      await res.body?.cancel();
    }
    const tenth = await webCap.handle(
      get("/api/history?chat=c-cap", { headers: { cookie: capCookie } }),
    );
    assertEquals(tenth.status, 200);
    await tenth.body?.cancel();
  } finally {
    webSock.close();
    webCap?.close();
    try {
      listener.close();
    } catch { /* closed */ }
    for (const c of serverConns) {
      try {
        c.close();
      } catch { /* closed */ }
    }
    await acceptLoop.catch(() => {});
    await Deno.remove(stateDir, { recursive: true });
    await Deno.remove(capDir, { recursive: true });
  }
});

Deno.test("authenticated GET routes enforce sec-fetch-site under Tailscale keyless auth and emit CORP", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "enil-web-corp-" });
  await Deno.mkdir(`${stateDir}/media`, { recursive: true });
  await Deno.writeTextFile(
    `${stateDir}/state.json`,
    JSON.stringify({ login: { status: "ok" }, chats: [] }),
  );
  await Deno.writeTextFile(`${stateDir}/media/sample.txt`, "hello");
  const web = await createWeb({
    addr: ADDR,
    key: KEY,
    stateDir,
    https: false,
    tailscaleLogin: "owner@example.com",
    tailscaleLookup: () =>
      Promise.resolve({
        Node: { Addresses: ["100.64.0.2/32"], MachineAuthorized: true },
        UserProfile: { LoginName: "owner@example.com" },
      }),
    notices: {
      since: () => ({ entries: [], gap: false }),
      subscribe: () => () => {},
    },
    localBus: {
      dispatch: () => Promise.resolve({ ok: true, data: [] }),
      subscribe: () => () => {},
      eventsFrame: () => null,
    },
    log: () => {},
  });
  try {
    const routes = [
      "/api/profiles",
      "/api/push/key",
      "/api/notices",
      "/api/bootstrap",
      "/api/history?chat=c1&count=10",
      `/api/file?path=${encodeURIComponent(`${stateDir}/media/sample.txt`)}`,
    ];
    for (const route of routes) {
      for (const site of ["cross-site", "same-site"]) {
        const res = await web.handle(
          get(route, { headers: { "sec-fetch-site": site } }),
          "100.64.0.2",
        );
        assertEquals(res.status, 403, `${route} (${site})`);
        assertEquals(
          res.headers.get("cross-origin-resource-policy"),
          "same-origin",
        );
        await res.body?.cancel();
      }
      const allowed = await web.handle(
        get(route, { headers: { "sec-fetch-site": "same-origin" } }),
        "100.64.0.2",
      );
      assertEquals(allowed.status, 200, route);
      assertEquals(
        allowed.headers.get("cross-origin-resource-policy"),
        "same-origin",
      );
      await allowed.body?.cancel();
    }
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("/api/file and /api/open support single-byte HTTP Range requests", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "enil-web-range-" });
  await Deno.mkdir(`${stateDir}/media`, { recursive: true });
  await Deno.writeTextFile(
    `${stateDir}/state.json`,
    JSON.stringify({ login: { status: "ok" }, chats: [] }),
  );
  const mediaBytes = new Uint8Array([
    0x00,
    0x00,
    0x00,
    0x10,
    0x66,
    0x74,
    0x79,
    0x70,
    0x6d,
    0x70,
    0x34,
    0x32,
    0x41,
    0x42,
    0x43,
    0x44,
  ]);
  const mediaPath = `${stateDir}/media/clip.mp4`;
  await Deno.writeFile(mediaPath, mediaBytes);
  const web = await createWeb({
    addr: ADDR,
    key: KEY,
    stateDir,
    https: false,
    localBus: {
      dispatch: () => Promise.resolve({ ok: true, data: { path: mediaPath } }),
      subscribe: () => () => {},
      eventsFrame: () => null,
    },
    log: () => {},
  });
  try {
    const cookie = await signedInCookie(web);
    const full = await web.handle(
      get(`/api/file?path=${encodeURIComponent(mediaPath)}`, {
        headers: { cookie },
      }),
    );
    assertEquals(full.status, 200);
    assertEquals(full.headers.get("accept-ranges"), "bytes");
    assertEquals(new Uint8Array(await full.arrayBuffer()), mediaBytes);

    const partial = await web.handle(
      get(`/api/file?path=${encodeURIComponent(mediaPath)}`, {
        headers: { cookie, range: "bytes=12-15" },
      }),
    );
    assertEquals(partial.status, 206);
    assertEquals(partial.headers.get("content-range"), "bytes 12-15/16");
    assertEquals(partial.headers.get("content-length"), "4");
    assertEquals(
      new TextDecoder().decode(await partial.arrayBuffer()),
      "ABCD",
    );

    const suffix = await web.handle(
      get("/api/open?chat=c1&messageId=m1&name=clip.mp4", {
        headers: { cookie, range: "bytes=-2" },
      }),
    );
    assertEquals(suffix.status, 206);
    assertEquals(suffix.headers.get("content-range"), "bytes 14-15/16");
    assertEquals(new TextDecoder().decode(await suffix.arrayBuffer()), "CD");

    const invalid = await web.handle(
      get(`/api/file?path=${encodeURIComponent(mediaPath)}`, {
        headers: { cookie, range: "bytes=99-120" },
      }),
    );
    assertEquals(invalid.status, 416);
    assertEquals(invalid.headers.get("content-range"), "bytes */16");
    await invalid.body?.cancel();

    for (
      const badRange of [
        "bytes=abc",
        "bytes=abc-",
        "bytes=-abc",
        "bytes=5-2",
        "bytes=99-10",
      ]
    ) {
      const malformed = await web.handle(
        get(`/api/file?path=${encodeURIComponent(mediaPath)}`, {
          headers: { cookie, range: badRange },
        }),
      );
      assertEquals(malformed.status, 200);
      assertEquals(new Uint8Array(await malformed.arrayBuffer()), mediaBytes);
    }

    const emptyPath = `${stateDir}/media/empty.bin`;
    await Deno.writeFile(emptyPath, new Uint8Array(0));
    const emptyMalformed = await web.handle(
      get(`/api/file?path=${encodeURIComponent(emptyPath)}`, {
        headers: { cookie, range: "bytes=5-2" },
      }),
    );
    assertEquals(emptyMalformed.status, 200);
    assertEquals((await emptyMalformed.arrayBuffer()).byteLength, 0);

    const emptyUnsat = await web.handle(
      get(`/api/file?path=${encodeURIComponent(emptyPath)}`, {
        headers: { cookie, range: "bytes=0-0" },
      }),
    );
    assertEquals(emptyUnsat.status, 416);
    assertEquals(emptyUnsat.headers.get("content-range"), "bytes */0");
    await emptyUnsat.body?.cancel();
  } finally {
    web.close();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("queryHistory localBus enforces timeoutMs and StateFeed isolates throwing subscribers", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-bus-timeout-" });
  await Deno.writeTextFile(
    `${dir}/state.json`,
    JSON.stringify({ login: { status: "ok" }, chats: [] }),
  );
  const feed = new StateFeed(`${dir}/state.json`);
  try {
    const timed = await queryHistory(
      {
        sockPath: `${dir}/sock`,
        localBus: {
          dispatch: () => new Promise(() => {}),
          subscribe: () => () => {},
          eventsFrame: () => null,
        },
      },
      "c1",
      10,
      undefined,
      20,
    );
    assertEquals(timed.ok, false);
    if (!timed.ok) assertEquals(timed.status, 504);

    const received: string[] = [];
    await feed.add(() => {
      throw new Error("bad socket");
    });
    await feed.add((frame) => {
      received.push(frame);
    });
    assertEquals(received.length, 1);
    await Deno.writeTextFile(
      `${dir}/state.json`,
      JSON.stringify({ login: { status: "ok" }, chats: [{ mid: "c1" }] }),
    );
    feed.notify();
    const deadline = Date.now() + 2000;
    while (received.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assertEquals(received.length, 2);
  } finally {
    feed.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("removeProfile closes profile WS connections and prevents purge directory resurrection", async () => {
  const baseDir = await Deno.makeTempDir({ prefix: "enil-profile-rm-" });
  const altDir = `${baseDir}/profiles/work`;
  await Deno.mkdir(`${altDir}/media`, { recursive: true });
  await Deno.writeTextFile(
    `${baseDir}/state.json`,
    JSON.stringify({ login: { status: "ok" }, chats: [] }),
  );
  await Deno.writeTextFile(
    `${altDir}/state.json`,
    JSON.stringify({ login: { status: "ok" }, chats: [] }),
  );
  let present = true;
  const unix = Deno.listen({ transport: "unix", path: `${altDir}/sock` });
  const unixConns: Deno.UnixConn[] = [];
  const acceptLoop = (async () => {
    for await (const c of unix) unixConns.push(c);
  })().catch(() => {});
  let handle = (_req: Request) =>
    Promise.resolve(new Response(null, { status: 503 }));
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: TEST_PORT, onListen: () => {} },
    (req) => handle(req),
  );
  const addr = `127.0.0.1:${server.addr.port}`;
  const web = await createWeb({
    addr,
    key: KEY,
    stateDir: baseDir,
    https: false,
    profiles: {
      stateDirOf: (name) => (name === "work" && present ? altDir : null),
      list: () => Promise.resolve([]),
      add: () => Promise.resolve({}),
      remove: async (name, purge) => {
        if (name === "work") {
          present = false;
          if (purge) await Deno.remove(altDir, { recursive: true });
        }
      },
    },
    log: () => {},
  });
  handle = web.handle;
  try {
    const cookie = await signedInCookie(web, addr);
    const ws = new WebSocket(`ws://${addr}/p/work/api/ws`, {
      headers: { cookie, origin: `http://${addr}` },
    } as unknown as string[]);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("ws error")), {
        once: true,
      });
    });
    await new Promise<void>((resolve) => {
      ws.addEventListener("message", () => resolve(), { once: true });
    });
    const closed = new Promise<CloseEvent>((resolve) => {
      ws.addEventListener("close", (ev) => resolve(ev), { once: true });
    });
    const del = await web.handle(
      get("/api/profiles/work?purge=1", {
        method: "DELETE",
        headers: { cookie, host: addr, origin: `http://${addr}` },
      }, addr),
    );
    assertEquals(del.status, 204);
    assertEquals((await closed).code, 1001);
    const exists = await Deno.stat(altDir).then(() => true, () => false);
    assertEquals(exists, false);
  } finally {
    web.close();
    await server.shutdown();
    try {
      unix.close();
    } catch { /* closed */ }
    for (const c of unixConns) {
      try {
        c.close();
      } catch { /* closed */ }
    }
    await acceptLoop;
    await Deno.remove(baseDir, { recursive: true });
  }
});

Deno.test("/api/ws foreground focus prefers push.idForEndpoint over stale enil_push cookie", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "enil-ws-resub-" });
  await Deno.mkdir(`${stateDir}/media`, { recursive: true });
  await Deno.writeTextFile(
    `${stateDir}/state.json`,
    JSON.stringify({ login: { status: "ok" }, chats: [] }),
  );
  const listeners = new Set<
    (entry: { id: string; kind: string; [k: string]: unknown }) => void
  >();
  let sentCount = 0;
  let handle = (_req: Request) =>
    Promise.resolve(new Response(null, { status: 503 }));
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: TEST_PORT, onListen: () => {} },
    (req) => handle(req),
  );
  const addr = `127.0.0.1:${server.addr.port}`;
  const web = await createWeb({
    addr,
    key: KEY,
    stateDir,
    https: false,
    notices: {
      since: () => ({ entries: [], gap: false }),
      subscribe(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    },
    pushFetch: () => {
      sentCount++;
      return Promise.resolve(new Response(null, { status: 201 }));
    },
    localBus: {
      dispatch: () => Promise.resolve({ ok: true, data: [] }),
      subscribe: () => () => {},
      eventsFrame: () => null,
    },
    log: () => {},
  });
  handle = web.handle;
  try {
    const cookie = await signedInCookie(web, addr);
    const pair = await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    );
    const p256dh = base64urlEncode(
      new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)),
    );
    const auth = base64urlEncode(crypto.getRandomValues(new Uint8Array(16)));
    const ep = "https://web.push.apple.com/Qresub-device";
    const sub1 = await web.handle(
      get("/api/push/subscribe", {
        method: "POST",
        headers: { cookie, host: addr, origin: `http://${addr}` },
        body: JSON.stringify({
          endpoint: ep,
          keys: { p256dh, auth },
          profile: "default",
        }),
      }, addr),
    );
    const oldCookie = (sub1.headers.get("set-cookie") ?? "").split(";")[0];
    await sub1.body?.cancel();

    const ws = new WebSocket(`ws://${addr}/api/ws`, {
      headers: { cookie: `${cookie}; ${oldCookie}`, origin: `http://${addr}` },
    } as unknown as string[]);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("ws error")), {
        once: true,
      });
    });
    await new Promise<void>((resolve) => {
      ws.addEventListener("message", () => resolve(), { once: true });
    });

    // Unsubscribe and re-subscribe on the same endpoint -> server assigns a new id.
    const unsub = await web.handle(
      get("/api/push/unsubscribe", {
        method: "POST",
        headers: { cookie, host: addr, origin: `http://${addr}` },
        body: JSON.stringify({ endpoint: ep, profile: "default" }),
      }, addr),
    );
    await unsub.body?.cancel();
    const sub2 = await web.handle(
      get("/api/push/subscribe", {
        method: "POST",
        headers: { cookie, host: addr, origin: `http://${addr}` },
        body: JSON.stringify({
          endpoint: ep,
          keys: { p256dh, auth },
          profile: "default",
        }),
      }, addr),
    );
    await sub2.body?.cancel();

    ws.send(JSON.stringify({ web: "focus", chat: "ualice", endpoint: ep }));
    await new Promise((r) => setTimeout(r, 30));
    for (const fn of listeners) {
      fn({
        id: "b.1",
        kind: "notice",
        chat: "ualice",
        msg: "1",
        title: "Alice",
        body: "suppressed after resub",
      });
    }
    await new Promise((r) => setTimeout(r, 40));
    assertEquals(sentCount, 0);
    const wsClosed = new Promise<void>((resolve) => {
      ws.addEventListener("close", () => resolve(), { once: true });
    });
    ws.close();
    await wsClosed;
  } finally {
    web.close();
    await server.shutdown();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("transcode makeSlot keeps concurrency within max and aborts waiting tasks", async () => {
  const slot = makeSlot(2, 4);
  let active = 0;
  let peak = 0;
  const releases: Array<() => void> = [];
  const hold = (signal?: AbortSignal) =>
    slot(async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise<void>((r) => releases.push(r));
      active--;
      return "ok";
    }, signal);

  const p1 = hold();
  const p2 = hold();
  const ac = new AbortController();
  const pAborted = hold(ac.signal);
  const p4 = hold();
  await new Promise((r) => setTimeout(r, 5));
  assertEquals(peak, 2);
  ac.abort();
  let abortedErr = "";
  try {
    await pAborted;
  } catch (e) {
    abortedErr = e instanceof Error ? e.name : String(e);
  }
  assertEquals(abortedErr, "AbortError");
  let released = 0;
  while (released < 3) {
    const fn = releases.shift();
    if (fn) {
      fn();
      released++;
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  assertEquals(await Promise.all([p1, p2, p4]), ["ok", "ok", "ok"]);
  assertEquals(peak, 2);
});

Deno.test("ensureCachedJpeg aborts only when last waiter aborts and serves remaining waiters", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-transcode-waiters-" });
  try {
    const mediaDir = `${dir}/media`;
    await Deno.mkdir(mediaDir, { recursive: true });
    const realMedia = await Deno.realPath(mediaDir);
    const src1 = `${realMedia}/a.jpg`;
    const src2 = `${realMedia}/b.jpg`;
    await Deno.writeFile(src1, new Uint8Array([1, 2, 3, 4]));
    await Deno.writeFile(src2, new Uint8Array([5, 6, 7, 8]));
    const st1 = await Deno.stat(src1);
    const st2 = await Deno.stat(src2);
    const validJpeg = new Uint8Array([
      0xff,
      0xd8,
      0xff,
      0xe0,
      0x00,
      0xff,
      0xd9,
    ]);

    const slot = makeSlot(1);
    let releaseBlocker: (() => void) | null = null;
    const blockerDone = slot(
      () =>
        new Promise<string>((r) => {
          releaseBlocker = () => r("released");
        }),
    );
    await new Promise((r) => setTimeout(r, 5));

    let runs1 = 0;
    const transcode1 = async (_src: string, out: string) => {
      runs1++;
      await Deno.writeFile(out, validJpeg);
      return true;
    };
    const acA = new AbortController();
    const callA = ensureCachedJpeg(
      src1,
      realMedia,
      st1.mtime?.getTime() ?? 1,
      ".thumb.jpg",
      "thumb",
      transcode1,
      slot,
      acA.signal,
    );
    const callB = ensureCachedJpeg(
      src1,
      realMedia,
      st1.mtime?.getTime() ?? 1,
      ".thumb.jpg",
      "thumb",
      transcode1,
      slot,
    );
    await new Promise((r) => setTimeout(r, 5));
    acA.abort();
    releaseBlocker!();
    await blockerDone;

    assertEquals(await callA, null);
    assertEquals(await callB, `${src1}.thumb.jpg`);
    assertEquals(runs1, 1);

    // Second file: lone waiter aborts while queued -> 0 transcodes; follow-up succeeds.
    let releaseBlocker2: (() => void) | null = null;
    const blockerDone2 = slot(
      () =>
        new Promise<string>((r) => {
          releaseBlocker2 = () => r("released");
        }),
    );
    await new Promise((r) => setTimeout(r, 5));
    let runs2 = 0;
    const transcode2 = async (_src: string, out: string) => {
      runs2++;
      await Deno.writeFile(out, validJpeg);
      return true;
    };
    const acC = new AbortController();
    const callC = ensureCachedJpeg(
      src2,
      realMedia,
      st2.mtime?.getTime() ?? 2,
      ".thumb.jpg",
      "thumb",
      transcode2,
      slot,
      acC.signal,
    );
    await new Promise((r) => setTimeout(r, 5));
    acC.abort();
    releaseBlocker2!();
    await blockerDone2;
    assertEquals(await callC, null);
    assertEquals(runs2, 0);

    const callD = await ensureCachedJpeg(
      src2,
      realMedia,
      st2.mtime?.getTime() ?? 2,
      ".thumb.jpg",
      "thumb",
      transcode2,
      slot,
    );
    assertEquals(callD, `${src2}.thumb.jpg`);
    assertEquals(runs2, 1);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("sw.js networkFirst falls back to cached shell on 5xx, notificationclick ignores /api/open and ?key= tabs, and a push tells the pages", async () => {
  const swSource = await Deno.readTextFile(
    new URL("./public/sw.js", import.meta.url),
  );
  const store = new Map<string, Map<string, Response>>();
  const cacheObj = (name: string) => {
    if (!store.has(name)) store.set(name, new Map());
    const entries = store.get(name)!;
    return {
      match(req: Request | string) {
        const key = typeof req === "string" ? req : new URL(req.url).pathname;
        return Promise.resolve(entries.get(key)?.clone());
      },
      put(req: Request | string, res: Response) {
        const key = typeof req === "string" ? req : new URL(req.url).pathname;
        entries.set(key, res);
        return Promise.resolve();
      },
    };
  };
  await cacheObj("enil-shell-v1").put("/", new Response("cached-shell"));

  const listeners = new Map<string, (ev: unknown) => void>();
  const posted: Array<{ url: string; msg: unknown }> = [];
  const opened: string[] = [];
  let clientList: Array<{
    url: string;
    focus: () => Promise<void>;
    postMessage: (m: unknown) => void;
  }> = [];
  const fakeSelf = {
    location: { origin: "https://box.tail.ts.net" },
    skipWaiting() {},
    clients: {
      claim: () => Promise.resolve(),
      matchAll: () => Promise.resolve(clientList),
      openWindow: (url: string) => {
        opened.push(url);
        return Promise.resolve();
      },
    },
    registration: {
      showNotification: (_title: string, options: unknown) => {
        shownWith.push(options);
        return Promise.resolve();
      },
      getNotifications: () => Promise.resolve([]),
    },
    addEventListener(type: string, fn: (ev: unknown) => void) {
      listeners.set(type, fn);
    },
  };
  const shownWith: unknown[] = [];
  const fakeFetch = () =>
    Promise.resolve(new Response("bad gateway", { status: 502 }));
  const fakeCaches = {
    open: (name: string) => Promise.resolve(cacheObj(name)),
    keys: () => Promise.resolve([...store.keys()]),
    delete: (name: string) => Promise.resolve(store.delete(name)),
  };

  new Function("self", "caches", "fetch", "Request", swSource)(
    fakeSelf,
    fakeCaches,
    fakeFetch,
    class extends Request {
      constructor(input: RequestInfo | URL, init?: RequestInit) {
        super(
          typeof input === "string" && input.startsWith("/")
            ? `https://box.tail.ts.net${input}`
            : input,
          init,
        );
      }
    },
  );

  let navOut!: Promise<Response>;
  listeners.get("fetch")!({
    request: {
      url: "https://box.tail.ts.net/",
      method: "GET",
      mode: "navigate",
      headers: new Headers(),
    },
    respondWith(p: Promise<Response>) {
      navOut = p;
    },
    waitUntil() {},
  });
  const navRes = await navOut;
  assertEquals(await navRes.text(), "cached-shell");

  const runClick = async (data: Record<string, unknown>) => {
    const pending: Promise<unknown>[] = [];
    listeners.get("notificationclick")!({
      notification: { close() {}, data },
      waitUntil(p: Promise<unknown>) {
        pending.push(p);
      },
    });
    await Promise.all(pending);
  };

  // Attachment viewer and one-time key tabs must not hijack default profile notification clicks;
  // when a root tab fails focus(), openWindow is used as fallback.
  clientList = [
    {
      url: "https://box.tail.ts.net/api/open?chat=u1&messageId=m1",
      focus: () => Promise.resolve(),
      postMessage: (m) => posted.push({ url: "/api/open", msg: m }),
    },
    {
      url: "https://box.tail.ts.net/?key=secret",
      focus: () => Promise.resolve(),
      postMessage: (m) => posted.push({ url: "?key", msg: m }),
    },
    {
      url: "https://box.tail.ts.net/",
      focus: () => Promise.reject(new Error("focus blocked")),
      postMessage: (m) => posted.push({ url: "/", msg: m }),
    },
  ];
  await runClick({ profile: "default", chat: "c-99" });
  assertEquals(posted, []);
  assertEquals(opened, ["/?chat=c-99"]);

  // A shown push tells every page, with nothing about the chat, so a page
  // that heard the read first closes it (js/notifications.js).
  const pushes: Promise<unknown>[] = [];
  listeners.get("push")!({
    data: { json: () => ({ profile: "default", chat: "c-1", msg: "5" }) },
    waitUntil(p: Promise<unknown>) {
      pushes.push(p);
    },
  });
  await Promise.all(pushes);
  assertEquals(shownWith.length, 1);
  assertEquals(
    posted.map((entry) => entry.msg),
    Array(3).fill({ type: "notification-shown" }),
  );
});

Deno.test("sw.js closes what reads cover, in turn with pushes, and an older push or read never takes a newer notice", async () => {
  const swSource = await Deno.readTextFile(
    new URL("./public/sw.js", import.meta.url),
  );
  type Data =
    | { profile?: string; chat?: string; msg?: string; body?: string }
    | null;
  // Chromium keys a tagged notification by its tag: close() on an object
  // listed earlier closes whatever now holds that tag.
  type Shown = { title: string; body: string; renotify: boolean; data: Data };
  const shown = new Map<string, Shown>();
  let listing: { resolve: () => void } | null = null;
  let holdListing = false;
  const listed = (filter?: { tag?: string }) =>
    [...shown]
      .filter(([tag]) => !filter?.tag || tag === filter.tag)
      .map(([tag, item]) => ({
        title: item.title,
        body: item.body,
        data: item.data,
        close: () => {
          shown.delete(tag);
        },
      }));
  const listeners = new Map<string, (ev: unknown) => void>();
  const windows: string[] = [];
  const fakeSelf = {
    location: { origin: "https://box.tail.ts.net" },
    skipWaiting() {},
    clients: {
      claim: () => Promise.resolve(),
      matchAll: () => Promise.resolve([]),
      openWindow: (url: string) => {
        windows.push(url);
        return Promise.resolve();
      },
    },
    registration: {
      showNotification: (
        title: string,
        options: { tag: string; body: string; renotify: boolean; data: Data },
      ) => {
        // Like the browser: the same tag replaces the shown one.
        shown.delete(options.tag);
        shown.set(options.tag, {
          title,
          body: options.body,
          renotify: options.renotify,
          data: options.data,
        });
        return Promise.resolve();
      },
      getNotifications: (filter?: { tag?: string }) => {
        if (!holdListing) return Promise.resolve(listed(filter));
        return new Promise((resolve) => {
          listing = { resolve: () => resolve(listed(filter)) };
        });
      },
    },
    addEventListener(type: string, fn: (ev: unknown) => void) {
      listeners.set(type, fn);
    },
  };
  new Function("self", "caches", "fetch", "Request", swSource)(
    fakeSelf,
    {},
    () => Promise.reject(new Error("no fetch")),
    Request,
  );
  const push = (data: Data) => {
    const pending: Promise<unknown>[] = [];
    listeners.get("push")!({
      data: { json: () => data },
      waitUntil: (p: Promise<unknown>) => pending.push(p),
    });
    return Promise.all(pending);
  };
  const closeRead = (cursors: unknown) => {
    const answers: unknown[] = [];
    const pending: Promise<unknown>[] = [];
    listeners.get("message")!({
      data: { type: "close-read", cursors },
      ports: [{ postMessage: (m: unknown) => answers.push(m) }],
      waitUntil: (p: Promise<unknown>) => pending.push(p),
    });
    return Promise.all(pending).then(() => answers);
  };
  const clearChat = (message: Record<string, unknown>) => {
    const pending: Promise<unknown>[] = [];
    listeners.get("message")!({
      data: { type: "clear-chat", ...message },
      waitUntil: (p: Promise<unknown>) => pending.push(p),
    });
    return Promise.all(pending);
  };
  const open = () =>
    [...shown.values()].map(({ data: d }) =>
      `${d?.profile} ${d?.chat} ${d?.msg}`
    );

  await push({ profile: "default", chat: "a", msg: "100" });
  await push({ profile: "default", chat: "b", msg: "50" });
  await push({ profile: "default", chat: "c", msg: "call-9" });
  await push({ profile: "work", chat: "d", msg: "1" });
  await push({ profile: "default", chat: "e", msg: "12a" });
  assertEquals(
    await closeRead([
      ["a", "100"],
      ["b", "49"],
      ["c", "999"],
      ["d", "5"],
      ["e", "99"],
      ["bad id!", "1"],
      ["x", 5],
      "junk",
    ]),
    [{ left: true }],
  );
  assertEquals(open(), [
    "default b 50",
    "default c call-9",
    "work d 1",
    "default e 12a",
  ], "at the cursor closes; past it, calls, other profiles and odd ids stay");
  shown.clear();
  await push({ profile: "default", chat: "a", msg: "200" });
  assertEquals(await closeRead([["a", "200"]]), [{ left: false }]);
  assertEquals(await closeRead("junk"), [{ left: false }]);

  // Read up to 300 elsewhere; 301 for the same chat arrives mid-listing. It
  // waits for the close, so the close cannot take it with it.
  await push({ profile: "default", chat: "a", msg: "300" });
  holdListing = true;
  const closing = closeRead([["a", "300"]]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const pushed = push({ profile: "default", chat: "a", msg: "301" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assertEquals(open(), ["default a 300"], "the push waits for the close");
  holdListing = false;
  listing!.resolve();
  assertEquals(await closing, [{ left: false }]);
  await pushed;
  assertEquals(open(), ["default a 301"], "the unread notice stays");

  // Pushes can arrive out of order: one for an older message keeps the
  // newer notification, silently, so a read of 300 cannot close 301.
  shown.clear();
  await push({ profile: "default", chat: "a", msg: "301", body: "new" });
  await push({ profile: "default", chat: "a", msg: "300", body: "old" });
  assertEquals(
    [...shown.values()].map(({ body, renotify, data }) =>
      `${body} ${renotify} ${data?.msg}`
    ),
    ["new false 301"],
  );
  assertEquals(await closeRead([["a", "300"]]), [{ left: true }]);
  assertEquals(open(), ["default a 301"]);
  await push({ profile: "default", chat: "a", msg: "302", body: "next" });
  assertEquals(
    [...shown.values()].map(({ body, renotify }) => `${body} ${renotify}`),
    ["next true"],
    "a newer push shows and sounds as usual",
  );

  // Viewing a chat closes what it covers: up to the newest message the page
  // read, or everything when the page does not say.
  shown.clear();
  await push({ profile: "default", chat: "a", msg: "400" });
  await push({ profile: "default", chat: "b", msg: "call-1" });
  await clearChat({ profile: "default", chat: "a", upTo: "399" });
  await clearChat({ profile: "default", chat: "b", upTo: "1" });
  assertEquals(open(), ["default a 400"], "a call is closed either way");
  await clearChat({ profile: "default", chat: "a", upTo: "bad" });
  assertEquals(open(), [], "an odd upTo is ignored, so all close");
  await push({ profile: "default", chat: "a", msg: "500" });
  await clearChat({ profile: "default", chat: "a", upTo: "500" });
  assertEquals(open(), []);

  // The page sends the most recently read last; past 2000, the oldest go.
  for (let i = 0; i < 3; i++) {
    await push({ profile: "default", chat: `k${i}`, msg: "10" });
  }
  const many = Array.from(
    { length: 2001 },
    (_, i) => [`k${i}`, "10"],
  );
  assertEquals(await closeRead(many), [{ left: true }]);
  assertEquals(open(), ["default k0 10"]);

  // A click on 300 while the push for 301 is still listing: the click
  // closes at once, so the close takes 300, not 301 (Chromium closes by
  // tag), and the chat opens without waiting for the queue.
  shown.clear();
  await push({ profile: "default", chat: "a", msg: "300" });
  holdListing = true;
  const pushed301 = push({ profile: "default", chat: "a", msg: "301" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const clicks: Promise<unknown>[] = [];
  listeners.get("notificationclick")!({
    notification: {
      close: () => shown.delete("enil:default:a"),
      data: { profile: "default", chat: "a", msg: "300" },
    },
    waitUntil: (p: Promise<unknown>) => clicks.push(p),
  });
  await Promise.all(clicks);
  assertEquals(windows, ["/?chat=a"], "opened while the push waits");
  holdListing = false;
  listing!.resolve();
  await pushed301;
  assertEquals(open(), ["default a 301"], "the newer notice stays");
});

Deno.test("ensureCachedJpeg prevents duplicate started jobs, handles post-stat abort, throwing SlotRunner, and queue-full busy", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-transcode-hardening-" });
  try {
    const mediaDir = `${dir}/media`;
    await Deno.mkdir(mediaDir, { recursive: true });
    const realMedia = await Deno.realPath(mediaDir);
    const srcA = `${realMedia}/started.jpg`;
    const srcAbort = `${realMedia}/poststat.jpg`;
    const srcThrow = `${realMedia}/throw.jpg`;
    const srcBusy = `${realMedia}/busy.jpg`;
    await Promise.all([
      Deno.writeFile(srcA, new Uint8Array([1, 2, 3, 4])),
      Deno.writeFile(srcAbort, new Uint8Array([1, 2, 3, 4])),
      Deno.writeFile(srcThrow, new Uint8Array([1, 2, 3, 4])),
      Deno.writeFile(srcBusy, new Uint8Array([1, 2, 3, 4])),
    ]);
    const [stA, stAbort, stThrow, stBusy] = await Promise.all([
      Deno.stat(srcA),
      Deno.stat(srcAbort),
      Deno.stat(srcThrow),
      Deno.stat(srcBusy),
    ]);
    const validJpeg = new Uint8Array([
      0xff,
      0xd8,
      0xff,
      0xe0,
      0x00,
      0xff,
      0xd9,
    ]);

    // 1. started=true: caller A aborts after transcode enters slot -> B joins without spawning a 2nd run.
    let releaseTranscode: (() => void) | null = null;
    let enteredTranscode = 0;
    let transcodeRuns = 0;
    const slot1 = makeSlot(1);
    const transcodeA = async (_src: string, out: string) => {
      transcodeRuns++;
      enteredTranscode++;
      await new Promise<void>((r) => {
        releaseTranscode = r;
      });
      await Deno.writeFile(out, validJpeg);
      return true;
    };
    const acA = new AbortController();
    const callA = ensureCachedJpeg(
      srcA,
      realMedia,
      stA.mtime?.getTime() ?? 1,
      ".thumb.jpg",
      "thumb",
      transcodeA,
      slot1,
      acA.signal,
    );
    await new Promise((r) => setTimeout(r, 15));
    assertEquals(enteredTranscode, 1);
    acA.abort();
    assertEquals(await callA, null);

    const callB = ensureCachedJpeg(
      srcA,
      realMedia,
      stA.mtime?.getTime() ?? 1,
      ".thumb.jpg",
      "thumb",
      transcodeA,
      slot1,
    );
    releaseTranscode!();
    assertEquals(await callB, `${srcA}.thumb.jpg`);
    assertEquals(transcodeRuns, 1);

    // 2. Post-stat abort: abort signal while async cache stat is paused -> 0 transcode runs.
    let abortRuns = 0;
    const acPost = new AbortController();
    const origLstat = Deno.lstat;
    let abortedOnStat = false;
    (Deno as { lstat: typeof Deno.lstat }).lstat = async (path) => {
      if (!abortedOnStat && String(path).endsWith("poststat.jpg.thumb.jpg")) {
        abortedOnStat = true;
        acPost.abort();
      }
      return await origLstat(path);
    };
    try {
      const resPost = await ensureCachedJpeg(
        srcAbort,
        realMedia,
        stAbort.mtime?.getTime() ?? 2,
        ".thumb.jpg",
        "thumb",
        () => {
          abortRuns++;
          return Promise.resolve(true);
        },
        makeSlot(1),
        acPost.signal,
      );
      assertEquals(resPost, null);
      assertEquals(abortRuns, 0);
    } finally {
      (Deno as { lstat: typeof Deno.lstat }).lstat = origLstat;
    }

    // 3. Throwing injected SlotRunner cleans jpegPending without leaked rejection, so next call runs cleanly.
    let throwOnce = true;
    const badSlot: typeof slot1 = async (task, sig) => {
      if (throwOnce) {
        throwOnce = false;
        throw new Error("slot boom");
      }
      return await slot1(task, sig);
    };
    await assertRejects(
      () =>
        ensureCachedJpeg(
          srcThrow,
          realMedia,
          stThrow.mtime?.getTime() ?? 3,
          ".thumb.jpg",
          "thumb",
          async (_s, o) => {
            await Deno.writeFile(o, validJpeg);
            return true;
          },
          badSlot,
        ),
      Error,
      "slot boom",
    );
    await new Promise((r) => setTimeout(r, 0));
    const recovered = await ensureCachedJpeg(
      srcThrow,
      realMedia,
      stThrow.mtime?.getTime() ?? 3,
      ".thumb.jpg",
      "thumb",
      async (_s, o) => {
        await Deno.writeFile(o, validJpeg);
        return true;
      },
      badSlot,
    );
    assertEquals(recovered, `${srcThrow}.thumb.jpg`);

    // 4. Queue-full returns TRANSCODE_BUSY.
    const tinySlot = makeSlot(1, 0);
    let releaseBusy: (() => void) | null = null;
    const hold = tinySlot(
      () =>
        new Promise<string>((r) => {
          releaseBusy = () => r("done");
        }),
    );
    await new Promise((r) => setTimeout(r, 5));
    const busyRes = await ensureCachedJpeg(
      srcBusy,
      realMedia,
      stBusy.mtime?.getTime() ?? 4,
      ".thumb.jpg",
      "thumb",
      () => Promise.resolve(true),
      tinySlot,
    );
    assertEquals(busyRes, TRANSCODE_BUSY);
    releaseBusy!();
    await hold;
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("serveFile returns 503 Retry-After when thumbnail transcode queue is full", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "enil-thumb-503-" });
  const mediaDir = `${stateDir}/media`;
  await Deno.mkdir(mediaDir, { recursive: true });
  // Minimal valid 1x1 JPEG padded past THUMB_SKIP_BYTES to trigger thumb transcoding.
  const paddedJpeg = new Uint8Array(THUMB_SKIP_BYTES + 64);
  paddedJpeg.set([
    0xff,
    0xd8,
    0xff,
    0xe0,
    0x00,
    0x10,
    0x4a,
    0x46,
    0x49,
    0x46,
    0x00,
    0x01,
    0x01,
    0x00,
    0x00,
    0x01,
    0x00,
    0x01,
    0x00,
    0x00,
  ]);
  paddedJpeg[paddedJpeg.length - 2] = 0xff;
  paddedJpeg[paddedJpeg.length - 1] = 0xd9;
  const validThumb = new Uint8Array([
    0xff,
    0xd8,
    0xff,
    0xe0,
    0x00,
    0xff,
    0xd9,
  ]);

  const releases: Array<() => void> = [];
  const blockerThumb = async (_src: string, out: string) => {
    await new Promise<void>((r) => {
      releases.push(r);
    });
    await Deno.writeFile(out, validThumb);
    return true;
  };
  const files: string[] = [];
  for (let i = 0; i < 35; i++) {
    const p = `${mediaDir}/img-${i}.jpg`;
    await Deno.writeFile(p, paddedJpeg);
    files.push(p);
  }
  const pending: Array<Promise<Response>> = [];
  try {
    // Fill HEIF_MAX_CONCURRENT (2) + default maxQueue (32) = 34 blocked thumb requests.
    for (let i = 0; i < 34; i++) {
      pending.push(
        serveFile(
          stateDir,
          new URL(
            `http://localhost/api/file?path=${
              encodeURIComponent(files[i])
            }&thumb=1`,
          ),
          undefined,
          blockerThumb,
        ),
      );
    }
    const deadline = Date.now() + 2_000;
    while (releases.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    await new Promise((r) => setTimeout(r, 20));
    const overflow = await serveFile(
      stateDir,
      new URL(
        `http://localhost/api/file?path=${
          encodeURIComponent(files[34])
        }&thumb=1`,
      ),
      undefined,
      blockerThumb,
    );
    assertEquals(overflow.status, 503);
    assertEquals(overflow.headers.get("retry-after"), "1");
    assertEquals(overflow.headers.get("cache-control"), "no-store");
    await overflow.body?.cancel();
  } finally {
    const doneDeadline = Date.now() + 3_000;
    let settled = 0;
    const all = Promise.allSettled(
      pending.map((p) =>
        p.then(async (res) => {
          settled++;
          await res.body?.cancel();
        })
      ),
    );
    while (settled < pending.length && Date.now() < doneDeadline) {
      while (releases.length) releases.shift()!();
      await new Promise((r) => setTimeout(r, 5));
    }
    while (releases.length) releases.shift()!();
    await all;
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("/api/logs, /api/logs/config, and /api/logs/export enforce auth, CSRF, size limits, and profile scoping", async () => {
  const baseDir = await Deno.makeTempDir({ prefix: "enil-web-logs-" });
  const workDir = `${baseDir}/profiles/work`;
  await Deno.mkdir(`${baseDir}/media`, { recursive: true });
  await Deno.mkdir(`${workDir}/media`, { recursive: true });
  await Deno.writeTextFile(
    `${baseDir}/state.json`,
    JSON.stringify({ login: { status: "ok" }, chats: [] }),
  );
  await Deno.writeTextFile(
    `${workDir}/state.json`,
    JSON.stringify({ login: { status: "ok" }, chats: [] }),
  );

  const defaultCalls: Array<Record<string, unknown>> = [];
  const workCalls: Array<Record<string, unknown>> = [];

  const listenLogsSock = (
    path: string,
    profileTag: string,
    calls: Array<Record<string, unknown>>,
  ) => {
    const listener = Deno.listen({ transport: "unix", path });
    const conns = new Set<Deno.UnixConn>();
    const loop = (async () => {
      const encoder = new TextEncoder();
      const decoder = new TextDecoder();
      for await (const conn of listener) {
        conns.add(conn);
        void (async () => {
          try {
            const buf = new Uint8Array(65_536);
            let text = "";
            for (;;) {
              const n = await conn.read(buf);
              if (n === null) break;
              text += decoder.decode(buf.subarray(0, n), { stream: true });
              let nl: number;
              while ((nl = text.indexOf("\n")) >= 0) {
                const raw = text.slice(0, nl).trim();
                text = text.slice(nl + 1);
                if (!raw) continue;
                const req = JSON.parse(raw) as Record<string, unknown>;
                calls.push(req);
                let reply: Record<string, unknown>;
                if (req.cmd === "logsQuery") {
                  reply = {
                    ok: true,
                    data: {
                      config: {
                        level: "debug",
                        baseLevel: "info",
                        debugUntil: 1_700_000_060_000,
                        maxBytes: 4_194_304,
                        maxFiles: 3,
                        headSeq: 2,
                        droppedWebEvents: 0,
                      },
                      headSeq: 2,
                      truncated: false,
                      entries: [{
                        seq: 2,
                        ts: 1_700_000_000_000,
                        iso: "2023-11-14T22:13:20.000Z",
                        level: "info",
                        source: "daemon",
                        scope: profileTag,
                        msg: `hello-${profileTag}`,
                      }],
                    },
                  };
                } else if (req.cmd === "logsConfig") {
                  if (req.level === "trace") {
                    reply = { ok: false, error: "不支援的 log 等級" };
                  } else {
                    reply = {
                      ok: true,
                      data: {
                        level: req.reset === true
                          ? "info"
                          : typeof req.level === "string"
                          ? req.level
                          : "info",
                        baseLevel: "info",
                        debugUntil: typeof req.ttlMs === "number"
                          ? 1_700_000_060_000
                          : null,
                        maxBytes: 4_194_304,
                        maxFiles: 3,
                        headSeq: 2,
                        droppedWebEvents: 0,
                      },
                    };
                  }
                } else if (req.cmd === "logsIngest") {
                  const arr = Array.isArray(req.entries) ? req.entries : [];
                  reply = {
                    ok: true,
                    data: {
                      accepted: arr.length,
                      dropped: 0,
                      level: "info",
                    },
                  };
                } else {
                  reply = { ok: false, error: "unknown cmd" };
                }
                const payload = encoder.encode(
                  JSON.stringify({ id: req.id, ...reply }) + "\n",
                );
                let off = 0;
                while (off < payload.length) {
                  off += await conn.write(payload.subarray(off));
                }
              }
            }
          } catch {
            /* listener closed */
          } finally {
            conns.delete(conn);
            try {
              conn.close();
            } catch { /* closed */ }
          }
        })();
      }
    })();
    return async () => {
      try {
        listener.close();
      } catch { /* closed */ }
      for (const c of conns) {
        try {
          c.close();
        } catch { /* closed */ }
      }
      await loop.catch(() => {});
    };
  };

  const stopDefaultSock = listenLogsSock(
    `${baseDir}/sock`,
    "default",
    defaultCalls,
  );
  const stopWorkSock = listenLogsSock(`${workDir}/sock`, "work", workCalls);
  const web = await createWeb({
    addr: ADDR,
    key: KEY,
    stateDir: baseDir,
    profiles: {
      stateDirOf: (name) => (name === "work" ? workDir : null),
      list: () => Promise.resolve([]),
      add: () => Promise.resolve({}),
      remove: () => Promise.resolve(),
    },
    log: () => {},
  });

  try {
    // 1. Unauthenticated requests return 401.
    for (
      const [method, path] of [
        ["GET", "/api/logs"],
        ["POST", "/api/logs"],
        ["GET", "/api/logs/config"],
        ["POST", "/api/logs/config"],
        ["GET", "/api/logs/export"],
      ] as const
    ) {
      const res = await web.handle(
        get(path, {
          method,
          headers: { host: ADDR, origin: `http://${ADDR}` },
          ...(method === "POST" ? { body: "{}" } : {}),
        }),
      );
      assertEquals(res.status, 401, `${method} ${path}`);
    }

    const cookie = await signedInCookie(web);

    // 2. Cross-site GET and cross-origin POST return 403.
    for (
      const path of ["/api/logs", "/api/logs/config", "/api/logs/export"]
    ) {
      const res = await web.handle(
        get(path, {
          headers: {
            cookie,
            host: ADDR,
            "sec-fetch-site": "cross-site",
          },
        }),
      );
      assertEquals(res.status, 403, `cross-site ${path}`);
    }
    const crossPost = await web.handle(
      get("/api/logs", {
        method: "POST",
        headers: { cookie, host: ADDR, origin: "https://evil.example" },
        body: JSON.stringify({ entries: [] }),
      }),
    );
    assertEquals(crossPost.status, 403);

    // 3. GET /api/logs forwards filter params.
    const queryRes = await web.handle(
      get(
        "/api/logs?level=warn&source=web&scope=upload&q=fail&sinceSeq=1&limit=25",
        { headers: { cookie, host: ADDR } },
      ),
    );
    assertEquals(queryRes.status, 200);
    const queryBody = await queryRes.json();
    assertEquals(queryBody.ok, true);
    assertEquals(queryBody.data.entries[0].msg, "hello-default");
    assertEquals(defaultCalls.at(-1), {
      id: 1,
      cmd: "logsQuery",
      level: "warn",
      source: "web",
      scope: "upload",
      query: "fail",
      sinceSeq: 1,
      limit: 25,
    });

    // 4. POST /api/logs validates array and enforces 32_768 byte body limit.
    const badBatch = await web.handle(
      get("/api/logs", {
        method: "POST",
        headers: { cookie, host: ADDR, origin: `http://${ADDR}` },
        body: JSON.stringify({ entries: "nope" }),
      }),
    );
    assertEquals(badBatch.status, 400);

    const tooBig = await web.handle(
      get("/api/logs", {
        method: "POST",
        headers: { cookie, host: ADDR, origin: `http://${ADDR}` },
        body: JSON.stringify({
          entries: [{ level: "info", scope: "ui", msg: "x".repeat(33_000) }],
        }),
      }),
    );
    assertEquals(tooBig.status, 413);

    const okBatch = await web.handle(
      get("/api/logs", {
        method: "POST",
        headers: { cookie, host: ADDR, origin: `http://${ADDR}` },
        body: JSON.stringify({
          entries: [{ level: "info", scope: "ws", msg: "connected" }],
        }),
      }),
    );
    assertEquals(okBatch.status, 200);
    assertEquals((await okBatch.json()).data.accepted, 1);

    // 5. GET & POST /api/logs/config plus invalid level -> 400.
    const cfgGet = await web.handle(
      get("/api/logs/config", { headers: { cookie, host: ADDR } }),
    );
    assertEquals(cfgGet.status, 200);

    const cfgSet = await web.handle(
      get("/api/logs/config", {
        method: "POST",
        headers: { cookie, host: ADDR, origin: `http://${ADDR}` },
        body: JSON.stringify({ level: "debug", ttlMs: 1_800_000 }),
      }),
    );
    assertEquals(cfgSet.status, 200);
    assertEquals((await cfgSet.json()).data.level, "debug");

    const cfgBad = await web.handle(
      get("/api/logs/config", {
        method: "POST",
        headers: { cookie, host: ADDR, origin: `http://${ADDR}` },
        body: JSON.stringify({ level: "trace" }),
      }),
    );
    assertEquals(cfgBad.status, 400);

    for (
      const badTtlBody of [
        { level: "debug", ttlMs: -1 },
        { level: "debug", ttlMs: 0 },
        { level: "debug", ttlMs: "10" },
        { level: "debug", ttlMs: 86_400_001 },
      ]
    ) {
      const res = await web.handle(
        get("/api/logs/config", {
          method: "POST",
          headers: { cookie, host: ADDR, origin: `http://${ADDR}` },
          body: JSON.stringify(badTtlBody),
        }),
      );
      assertEquals(res.status, 400, JSON.stringify(badTtlBody));
    }

    // 5b. HTTP POST /api/logs forwards >30 items intact so daemon tracks drops.
    const bigBatchEntries = Array.from({ length: 33 }, (_, i) => ({
      level: "info",
      scope: "ui",
      msg: `m-${i}`,
    }));
    const bigBatchRes = await web.handle(
      get("/api/logs", {
        method: "POST",
        headers: { cookie, host: ADDR, origin: `http://${ADDR}` },
        body: JSON.stringify({ entries: bigBatchEntries }),
      }),
    );
    assertEquals(bigBatchRes.status, 200);
    const forwarded = defaultCalls.at(-1)?.entries as unknown[] | undefined;
    assertEquals(forwarded?.length, 33);

    // 6. GET /api/logs/export returns attachment + enil-debug-v1 payload.
    const expRes = await web.handle(
      get("/api/logs/export", { headers: { cookie, host: ADDR } }),
    );
    assertEquals(expRes.status, 200);
    assertEquals(
      expRes.headers.get("content-type"),
      "application/json; charset=utf-8",
    );
    assertMatchExportHeaders(expRes, "default");
    const expJson = await expRes.json();
    assertEquals(expJson.format, "enil-debug-v1");
    assertEquals(expJson.profile, "default");
    assertEquals(expJson.count, 1);

    // 7. Profile-scoped /p/work/api/logs* routes to work socket.
    const workIngest = await web.handle(
      get("/p/work/api/logs", {
        method: "POST",
        headers: { cookie, host: ADDR, origin: `http://${ADDR}` },
        body: JSON.stringify({
          entries: [{ level: "warn", scope: "upload", msg: "work-warn" }],
        }),
      }),
    );
    assertEquals(workIngest.status, 200);

    const workCfg = await web.handle(
      get("/p/work/api/logs/config", {
        method: "POST",
        headers: { cookie, host: ADDR, origin: `http://${ADDR}` },
        body: JSON.stringify({ reset: true }),
      }),
    );
    assertEquals(workCfg.status, 200);

    const workQuery = await web.handle(
      get("/p/work/api/logs", { headers: { cookie, host: ADDR } }),
    );
    assertEquals(workQuery.status, 200);
    assertEquals((await workQuery.json()).data.entries[0].msg, "hello-work");

    const workExp = await web.handle(
      get("/p/work/api/logs/export", { headers: { cookie, host: ADDR } }),
    );
    assertEquals(workExp.status, 200);
    assertMatchExportHeaders(workExp, "work");
    const workExpJson = await workExp.json();
    assertEquals(workExpJson.profile, "work");
    assertEquals(workCalls.map((c) => c.cmd), [
      "logsIngest",
      "logsConfig",
      "logsQuery",
      "logsQuery",
    ]);
  } finally {
    web.close();
    await stopDefaultSock();
    await stopWorkSock();
    await Deno.remove(baseDir, { recursive: true });
  }
});

function assertMatchExportHeaders(res: Response, profile: string): void {
  const disp = res.headers.get("content-disposition") ?? "";
  assert(
    disp.startsWith(`attachment; filename="enil-debug-${profile}-`) &&
      disp.endsWith('.json"'),
    `unexpected Content-Disposition: ${disp}`,
  );
  assertEquals(res.headers.get("cache-control"), "no-store");
}

Deno.test("/api/logs returns 503 when MAX_LOGS_PENDING (16) requests are in flight", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "enil-web-logs-cap-" });
  await Deno.mkdir(`${stateDir}/media`, { recursive: true });
  await Deno.writeTextFile(
    `${stateDir}/state.json`,
    JSON.stringify({ login: { status: "ok" }, chats: [] }),
  );
  const releases: Array<() => void> = [];
  const listener = Deno.listen({
    transport: "unix",
    path: `${stateDir}/sock`,
  });
  const conns = new Set<Deno.UnixConn>();
  const acceptLoop = (async () => {
    const encoder = new TextEncoder();
    for await (const conn of listener) {
      conns.add(conn);
      void (async () => {
        try {
          const buf = new Uint8Array(4096);
          const n = await conn.read(buf);
          if (n === null) return;
          const req = JSON.parse(
            new TextDecoder().decode(buf.subarray(0, n)).trim(),
          ) as { id: number };
          await new Promise<void>((r) => releases.push(r));
          const reply = encoder.encode(
            JSON.stringify({
              id: req.id,
              ok: true,
              data: {
                config: {
                  level: "info",
                  baseLevel: "info",
                  debugUntil: null,
                  maxBytes: 4_194_304,
                  maxFiles: 3,
                  headSeq: 0,
                  droppedWebEvents: 0,
                },
                headSeq: 0,
                truncated: false,
                entries: [],
              },
            }) + "\n",
          );
          await conn.write(reply);
        } catch {
          /* closed */
        } finally {
          conns.delete(conn);
          try {
            conn.close();
          } catch { /* closed */ }
        }
      })();
    }
  })();

  const web = await createWeb({
    addr: ADDR,
    key: KEY,
    stateDir,
    log: () => {},
  });
  const pending: Array<Promise<Response>> = [];
  try {
    const cookie = await signedInCookie(web);
    for (let i = 0; i < 16; i++) {
      pending.push(
        web.handle(get("/api/logs", { headers: { cookie, host: ADDR } })),
      );
    }
    const deadline = Date.now() + 2_000;
    while (releases.length < 16 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const res17 = await web.handle(
      get("/api/logs", { headers: { cookie, host: ADDR } }),
    );
    assertEquals(res17.status, 503);
    await res17.body?.cancel();
  } finally {
    while (releases.length) releases.shift()!();
    await Promise.allSettled(
      pending.map((p) => p.then((r) => r.body?.cancel().catch(() => {}))),
    );
    web.close();
    try {
      listener.close();
    } catch { /* closed */ }
    for (const c of conns) {
      try {
        c.close();
      } catch { /* closed */ }
    }
    await acceptLoop.catch(() => {});
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("/p/work server diagnostics route to work daemon without leaking into default onLog (P2-L)", async () => {
  const baseDir = await Deno.makeTempDir({ prefix: "enil-web-proflog-" });
  const workDir = `${baseDir}/profiles/work`;
  await Deno.mkdir(`${baseDir}/media`, { recursive: true });
  await Deno.mkdir(`${workDir}/media`, { recursive: true });
  await Deno.writeTextFile(
    `${baseDir}/state.json`,
    JSON.stringify({ login: { status: "ok" }, chats: [] }),
  );
  await Deno.writeTextFile(
    `${workDir}/state.json`,
    JSON.stringify({ login: { status: "ok" }, chats: [] }),
  );

  const workLogs: Array<Record<string, unknown>> = [];
  const workIngestSources: unknown[] = [];
  const defaultLogs: Array<Record<string, unknown>> = [];
  const listener = Deno.listen({
    transport: "unix",
    path: `${workDir}/sock`,
  });
  const conns = new Set<Deno.UnixConn>();
  const acceptLoop = (async () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    for await (const conn of listener) {
      conns.add(conn);
      void (async () => {
        try {
          const buf = new Uint8Array(16_384);
          let text = "";
          for (;;) {
            const n = await conn.read(buf);
            if (n === null) break;
            text += decoder.decode(buf.subarray(0, n), { stream: true });
            let nl: number;
            while ((nl = text.indexOf("\n")) >= 0) {
              const raw = text.slice(0, nl).trim();
              text = text.slice(nl + 1);
              if (!raw) continue;
              const req = JSON.parse(raw) as Record<string, unknown>;
              if (req.cmd === "logsIngest") {
                workIngestSources.push(req.source);
                const entries = Array.isArray(req.entries)
                  ? req.entries as Array<Record<string, unknown>>
                  : [];
                workLogs.push(...entries);
                await conn.write(
                  encoder.encode(
                    JSON.stringify({
                      id: req.id,
                      ok: true,
                      data: { accepted: entries.length, dropped: 0 },
                    }) + "\n",
                  ),
                );
              } else {
                // Force 5xx path on history/download so emitProfileLog fires.
                await conn.write(
                  encoder.encode(
                    JSON.stringify({
                      id: req.id,
                      ok: false,
                      error: "boom",
                    }) + "\n",
                  ),
                );
              }
            }
          }
        } catch {
          /* closed */
        } finally {
          conns.delete(conn);
          try {
            conn.close();
          } catch { /* closed */ }
        }
      })();
    }
  })();

  const web = await createWeb({
    addr: ADDR,
    key: KEY,
    stateDir: baseDir,
    profiles: {
      stateDirOf: (name) => (name === "work" ? workDir : null),
      list: () => Promise.resolve([]),
      add: () => Promise.resolve({}),
      remove: () => Promise.resolve(),
    },
    onLog: (level, scope, msg, data) => {
      defaultLogs.push({ level, scope, msg, data });
    },
    log: () => {},
  });

  try {
    const cookie = await signedInCookie(web);

    const up = await web.handle(
      get("/p/work/api/upload", {
        method: "POST",
        headers: { cookie, host: ADDR, origin: `http://${ADDR}` },
        body: new Uint8Array(0),
      }),
    );
    assert(up.status >= 400);
    await up.body?.cancel();

    const hist = await web.handle(
      get("/p/work/api/history?chat=u1&count=10", {
        headers: { cookie, host: ADDR },
      }),
    );
    assert(hist.status >= 500);
    await hist.body?.cancel();

    const open = await web.handle(
      get("/p/work/api/open?chat=u1&messageId=m1", {
        headers: { cookie, host: ADDR },
      }),
    );
    assert(open.status >= 500);
    await open.body?.cancel();

    const deadline = Date.now() + 1_000;
    while (workLogs.length < 3 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }

    assertEquals(defaultLogs.length, 0);
    assertEquals(workLogs.length, 3);
    assertEquals(workIngestSources, ["daemon", "daemon", "daemon"]);
    assertEquals(
      workLogs.map((e) => e.scope),
      ["web-upload", "web", "web-media"],
    );
    for (const e of workLogs) {
      assertEquals((e.data as { profile?: string })?.profile, "work");
    }

    // Browser POST /api/logs cannot spoof trusted source: "daemon".
    const spoofRes = await web.handle(
      get("/p/work/api/logs", {
        method: "POST",
        headers: {
          cookie,
          host: ADDR,
          origin: `http://${ADDR}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          source: "daemon",
          entries: [{ level: "warn", scope: "ui", msg: "spoof-attempt" }],
        }),
      }),
    );
    assertEquals(spoofRes.status, 200);
    await spoofRes.body?.cancel();
    assertEquals(workIngestSources.length, 4);
    assertEquals(workIngestSources[3], undefined);
  } finally {
    web.close();
    try {
      listener.close();
    } catch { /* closed */ }
    for (const c of conns) {
      try {
        c.close();
      } catch { /* closed */ }
    }
    await acceptLoop.catch(() => {});
    await Deno.remove(baseDir, { recursive: true });
  }
});

Deno.test("/p/work fire-and-forget emitProfileLog never delays error responses on hung socket and cleans up on close", async () => {
  const baseDir = await Deno.makeTempDir({ prefix: "enil-web-profhang-" });
  const hangDir = `${baseDir}/profiles/hang`;
  await Deno.mkdir(`${baseDir}/media`, { recursive: true });
  await Deno.mkdir(`${hangDir}/media`, { recursive: true });
  await Deno.writeTextFile(
    `${baseDir}/state.json`,
    JSON.stringify({ login: { status: "ok" }, chats: [] }),
  );
  await Deno.writeTextFile(
    `${hangDir}/state.json`,
    JSON.stringify({ login: { status: "ok" }, chats: [] }),
  );

  let sawHungIngest = 0;
  const listener = Deno.listen({
    transport: "unix",
    path: `${hangDir}/sock`,
  });
  const conns = new Set<Deno.UnixConn>();
  const acceptLoop = (async () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    for await (const conn of listener) {
      conns.add(conn);
      void (async () => {
        try {
          const buf = new Uint8Array(16_384);
          let text = "";
          for (;;) {
            const n = await conn.read(buf);
            if (n === null) break;
            text += decoder.decode(buf.subarray(0, n));
            let nl: number;
            while ((nl = text.indexOf("\n")) !== -1) {
              const raw = text.slice(0, nl).trim();
              text = text.slice(nl + 1);
              if (!raw) continue;
              const req = JSON.parse(raw) as Record<string, unknown>;
              if (req.cmd === "logsIngest") {
                sawHungIngest++;
                // Intentionally never reply to simulate a wedged child daemon socket.
              } else {
                await conn.write(
                  encoder.encode(
                    JSON.stringify({
                      id: req.id,
                      ok: false,
                      error: "boom",
                    }) + "\n",
                  ),
                );
              }
            }
          }
        } catch {
          /* closed */
        } finally {
          conns.delete(conn);
          try {
            conn.close();
          } catch { /* closed */ }
        }
      })();
    }
  })();

  const web = await createWeb({
    addr: ADDR,
    key: KEY,
    stateDir: baseDir,
    profiles: {
      stateDirOf: (name) => (name === "hang" ? hangDir : null),
      list: () => Promise.resolve([]),
      add: () => Promise.resolve({}),
      remove: () => Promise.resolve(),
    },
    log: () => {},
  });

  try {
    const cookie = await signedInCookie(web);
    const t0 = Date.now();
    const hist = await web.handle(
      get("/p/hang/api/history?chat=u1&count=10", {
        headers: { cookie, host: ADDR },
      }),
    );
    const elapsed = Date.now() - t0;
    assert(hist.status >= 500);
    await hist.body?.cancel();
    assert(
      elapsed < 200,
      `expected fast error response without waiting for hung logsIngest, got ${elapsed}ms`,
    );

    const deadline = Date.now() + 500;
    while (sawHungIngest < 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assertEquals(sawHungIngest, 1);
  } finally {
    web.close();
    try {
      listener.close();
    } catch { /* closed */ }
    for (const c of conns) {
      try {
        c.close();
      } catch { /* closed */ }
    }
    await acceptLoop.catch(() => {});
    await Deno.remove(baseDir, { recursive: true });
  }
});
