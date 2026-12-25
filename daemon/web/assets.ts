/**
 * Static asset snapshotting, content negotiation (br/gzip), ETag hashing,
 * and immutable-per-process response serving for `daemon/web/public/`.
 *
 * Dependency direction: imports only ./http.ts.
 */
import { securityHeaders, status } from "./http.ts";

// Legacy unversioned CSS/JS routes remain for one release cycle for cached pre-versioning SW shell cohorts (tracked in #90).
export const ASSET_RE =
  /^\/(?:app\.css|geist\.woff2|sw\.js|manifest\.webmanifest|icon-(?:192|512|maskable)\.png|js\/[a-z][a-z0-9-]*\.js(?:\.map)?)$/;

export const VERSIONED_ASSET_RE =
  /^\/a\/([0-9a-f]{12})(\/(?:app\.css|geist\.woff2|js\/[a-z][a-z0-9-]*\.js(?:\.map)?))$/;

export const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";

type Coding = "br" | "gzip";

interface Variant {
  body: Uint8Array<ArrayBuffer>;
  etag: string;
}

export interface Asset extends Variant {
  type: string;
  /** Compressed copies, made on first request and kept for the process. */
  coded: Map<Coding, Promise<Variant>>;
}

// Deno 2 releases before 2.7 have no brotli CompressionStream.
const HAS_BROTLI = (() => {
  try {
    new CompressionStream("brotli");
    return true;
  } catch {
    return false;
  }
})();

/**
 * The coding to send: br, then gzip, when the client accepts it. Media from
 * /api/file is already compressed and never goes through here.
 */
export function pickCoding(
  accept: string | null,
  brotli = HAS_BROTLI,
): Coding | null {
  if (!accept) return null;
  const q = new Map<string, number>();
  for (const part of accept.toLowerCase().split(",")) {
    const [name, ...params] = part.split(";").map((s) => s.trim());
    if (!name) continue;
    let weight = 1;
    for (const param of params) {
      const m = /^q=([0-9.]+)$/.exec(param);
      if (m) weight = Number(m[1]);
    }
    q.set(name, Number.isFinite(weight) ? weight : 0);
  }
  const weight = (name: Coding) => q.get(name) ?? q.get("*") ?? 0;
  if (brotli && weight("br") > 0) return "br";
  if (weight("gzip") > 0) return "gzip";
  return null;
}

async function compressBytes(
  raw: Uint8Array<ArrayBuffer>,
  coding: Coding,
): Promise<Uint8Array<ArrayBuffer>> {
  const stream = new Blob([raw]).stream().pipeThrough(
    new CompressionStream(coding === "br" ? "brotli" : "gzip"),
  );
  return new Uint8Array(
    await new Response(stream).arrayBuffer(),
  ) as Uint8Array<ArrayBuffer>;
}

async function compress(
  asset: Asset,
  coding: Coding,
): Promise<Variant> {
  const body = await compressBytes(asset.body, coding);
  // Each coding has its own tag, so a cache never pairs one coding's tag
  // with another coding's bytes.
  return { body, etag: `${asset.etag.slice(0, -1)}-${coding}"` };
}

function variant(asset: Asset, coding: Coding): Promise<Variant> {
  let made = asset.coded.get(coding);
  if (!made) {
    made = compress(asset, coding);
    asset.coded.set(coding, made);
  }
  return made;
}

/** Snapshot public assets once. Compiled assets do not have reliable mtimes. */
export async function loadAssets(publicDir: URL): Promise<Map<string, Asset>> {
  // The manifest and icons stay public like the page: an install fetches
  // the manifest without cookies.
  const paths = [
    "/index.html",
    "/app.css",
    "/geist.woff2",
    "/sw.js",
    "/manifest.webmanifest",
    "/icon-192.png",
    "/icon-512.png",
    "/icon-maskable.png",
  ];
  try {
    for await (const entry of Deno.readDir(new URL("js/", publicDir))) {
      const path = `/js/${entry.name}`;
      if (entry.isFile && ASSET_RE.test(path)) paths.push(path);
    }
  } catch { /* A missing directory leaves the JS routes unavailable. */ }
  const assets = new Map<string, Asset>();
  await Promise.all(paths.map(async (path) => {
    try {
      const body = await Deno.readFile(new URL(path.slice(1), publicDir));
      const etag = await sha256Etag(body);
      const type = path.endsWith(".html")
        ? "text/html; charset=utf-8"
        : path.endsWith(".js")
        ? "text/javascript; charset=utf-8"
        : path.endsWith(".map")
        ? "application/json; charset=utf-8"
        : path.endsWith(".webmanifest")
        ? "application/manifest+json"
        : path.endsWith(".png")
        ? "image/png"
        : path.endsWith(".woff2")
        ? "font/woff2"
        : "text/css; charset=utf-8";
      assets.set(path, { body, etag, type, coded: new Map() });
    } catch { /* An unreadable asset keeps its existing 404 behavior. */ }
  }));
  return assets;
}

export async function hashAssets(assets: Map<string, Asset>): Promise<string> {
  const summary = [...assets.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([path, asset]) => `${path}:${asset.etag}`)
    .join("\n");
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(summary)),
  );
  return Array.from(
    digest.slice(0, 6),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}

async function sha256Etag(body: Uint8Array<ArrayBuffer>): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", body));
  return `"${
    Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("")
  }"`;
}

/**
 * Rewrite `/index.html` in memory to reference the versioned production bundle
 * (or individual versioned modules under `--unbundled`) at `/a/<version>/...`.
 */
export async function versionAssets(
  assets: Map<string, Asset>,
  version: string,
  opts?: { bundle?: boolean; log?: (line: string) => void },
): Promise<void> {
  const index = assets.get("/index.html");
  if (!index || !/^[0-9a-f]{12}$/.test(version)) return;
  const original = new TextDecoder().decode(index.body);
  const useBundle = opts?.bundle !== false && assets.has("/js/app-bundle.js");
  let rewritten = original;
  if (useBundle) {
    rewritten = rewritten
      .replace(
        /[ \t]*<link\b(?=[^>]*\brel="modulepreload")(?=[^>]*\bhref="\/js\/[a-z][a-z0-9-]*\.js")[^>]*>\r?\n?/g,
        "",
      )
      .replace(
        /(<script type="module" src=")\/js\/app\.js(")/,
        `$1/a/${version}/js/app-bundle.js$2`,
      );
  }
  rewritten = rewritten.replace(
    /\b(href|src)="(\/(?:app\.css|js\/[a-z][a-z0-9-]*\.js))"/g,
    (full, attr: string, assetPath: string) =>
      assets.has(assetPath) ? `${attr}="/a/${version}${assetPath}"` : full,
  );
  if (rewritten === original) {
    if (/\b(?:href|src)="\/(?:app\.css|js\/)/.test(original)) {
      opts?.log?.(
        "[web] versionAssets: index.html left unversioned CSS/JS URLs",
      );
    }
    return;
  }
  const body = new TextEncoder().encode(
    rewritten,
  ) as Uint8Array<ArrayBuffer>;
  const etag = await sha256Etag(body);
  assets.set("/index.html", { body, etag, type: index.type, coded: new Map() });
}

/** Pre-compress startup-critical static assets for both gzip and brotli. */
export async function prewarmAssets(assets: Map<string, Asset>): Promise<void> {
  const jobs: Promise<Variant>[] = [];
  for (
    const path of [
      "/index.html",
      "/app.css",
      "/js/boot.js",
      "/js/app-bundle.js",
    ]
  ) {
    const asset = assets.get(path);
    if (!asset) continue;
    jobs.push(variant(asset, "gzip"));
    if (HAS_BROTLI) jobs.push(variant(asset, "br"));
  }
  await Promise.allSettled(jobs);
}

/** Compress larger uncached JSON responses on the fly when the client accepts br/gzip. */
export async function compressedJson(
  req: Request,
  bodyText: string,
): Promise<Response> {
  const raw = new TextEncoder().encode(bodyText) as Uint8Array<ArrayBuffer>;
  const coding = raw.byteLength >= 512
    ? pickCoding(req.headers.get("accept-encoding"))
    : null;
  const sent = coding ? await compressBytes(raw, coding) : raw;
  const headers = securityHeaders({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    Vary: "Accept-Encoding",
    "Content-Length": String(sent.byteLength),
    ...(coding ? { "Content-Encoding": coding } : {}),
  });
  return new Response(sent, { status: 200, headers });
}

export async function serveAsset(
  assets: Map<string, Asset>,
  path: string,
  req: Request,
  code = 200,
  immutable = false,
  preloadBootstrap = false,
): Promise<Response> {
  const asset = assets.get(path);
  if (!asset) return status(404);
  // PNG and WOFF2 are compressed already.
  const coding = asset.type === "image/png" || asset.type === "font/woff2"
    ? null
    : pickCoding(req.headers.get("accept-encoding"));
  const sent: Variant = coding ? await variant(asset, coding) : asset;
  const headers = securityHeaders({
    "Content-Type": asset.type,
    "Cache-Control": code === 200
      ? (immutable ? IMMUTABLE_CACHE_CONTROL : "no-cache")
      : "no-store",
    ETag: sent.etag,
    Vary: "Accept-Encoding",
  });
  if (coding) headers.set("Content-Encoding", coding);
  if (path === "/index.html") {
    headers.set(
      "Link",
      preloadBootstrap
        ? "</api/session>; rel=preload; as=fetch; crossorigin, </api/bootstrap>; rel=preload; as=fetch; crossorigin"
        : "</api/session>; rel=preload; as=fetch; crossorigin",
    );
  }
  const matches = req.headers.get("if-none-match")?.split(",").some((value) => {
    const tag = value.trim();
    return tag === "*" || tag.replace(/^W\//, "") === sent.etag;
  });
  if (code === 200 && matches) {
    headers.delete("Content-Encoding");
    return new Response(null, { status: 304, headers });
  }
  headers.set("Content-Length", String(sent.body.byteLength));
  return new Response(sent.body, { status: code, headers });
}
