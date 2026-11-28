/**
 * Remote proxy HTTP authentication and on-demand/background `/api/file`
 * media cache.
 */
import { errorLine } from "./modules/text.ts";
import {
  parseSessionCookie,
  safeExtension,
  sha256Hex,
} from "./proxy-config.ts";

export const MAX_BG_DOWNLOADS = 6;
const REMOTE_MEDIA_MAX_AGE_MS = 14 * 24 * 3600 * 1000;
const REMOTE_MEDIA_MAX_BYTES = 200 * 1024 * 1024;
const MEDIA_FETCH_TIMEOUT_MS = 20_000;

let writeSeq = 0;

export class RemoteAuth {
  #cookie: string | null = null;
  #signingIn: Promise<string | null> | null = null;
  constructor(
    private readonly signinUrl: string,
    private readonly key: string,
  ) {}

  get hasKey(): boolean {
    return this.key.length > 0;
  }

  invalidate(): void {
    this.#cookie = null;
  }

  async cookieHeader(): Promise<string | null> {
    if (!this.hasKey) return null;
    if (this.#cookie) return this.#cookie;
    if (!this.#signingIn) {
      this.#signingIn = this.#signin().finally(() => {
        this.#signingIn = null;
      });
    }
    return await this.#signingIn;
  }

  async #signin(): Promise<string | null> {
    const res = await fetch(this.signinUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: this.key }),
    });
    await res.body?.cancel();
    if (!res.ok) return null;
    const cookie = parseSessionCookie(res.headers.get("set-cookie"));
    this.#cookie = cookie;
    return cookie;
  }

  async fetchAuthed(
    url: string,
    initFactory: () => RequestInit,
  ): Promise<Response> {
    const run = async (): Promise<Response> => {
      const init = initFactory();
      const headers = new Headers(init.headers);
      const cookie = await this.cookieHeader();
      if (cookie) headers.set("cookie", cookie);
      return await fetch(url, { ...init, headers });
    };
    let res = await run();
    if (res.status === 401 && this.hasKey) {
      await res.body?.cancel();
      this.invalidate();
      res = await run();
    }
    return res;
  }
}

export class RemoteMediaCache {
  #known = new Map<string, string>();
  #inFlight = new Map<string, Promise<string | null>>();
  #bgQueue: Array<{ remotePath: string; cacheKey: string }> = [];
  #bgQueued = new Set<string>();
  #bgActive = 0;
  #controllers = new Set<AbortController>();
  #closed = false;

  constructor(
    private readonly dir: string,
    private readonly fileUrl: string,
    private readonly auth: RemoteAuth,
    private readonly onBackgroundHit: () => void,
    private readonly log: (line: string) => void,
    private readonly fetchTimeoutMs: number = MEDIA_FETCH_TIMEOUT_MS,
  ) {}

  close(): void {
    this.#closed = true;
    this.#bgQueue = [];
    this.#bgQueued.clear();
    for (const ctrl of [...this.#controllers]) ctrl.abort();
    this.#controllers.clear();
  }

  /** Synchronously return local path if already verified, else queue background fetch. */
  cachedOrQueue(remotePath: unknown): string {
    if (typeof remotePath !== "string" || !remotePath.startsWith("/")) {
      return "";
    }
    const existing = this.#known.get(remotePath);
    if (existing) return existing;
    if (!this.#closed && !this.#bgQueued.has(remotePath)) {
      this.#bgQueued.add(remotePath);
      this.#bgQueue.push({ remotePath, cacheKey: remotePath });
      this.#drainBg();
    }
    return "";
  }

  /** Download remote file on demand and wait until it is atomically on disk. */
  async fetchLocal(
    remotePath: unknown,
    cacheKey?: string,
  ): Promise<string | null> {
    if (typeof remotePath !== "string" || !remotePath.startsWith("/")) {
      return null;
    }
    const key = cacheKey ?? remotePath;
    const hit = this.#known.get(key);
    if (hit) {
      const stat = await Deno.stat(hit).catch(() => null);
      if (stat && stat.isFile && stat.size > 0) return hit;
      this.#known.delete(key);
    }
    let job = this.#inFlight.get(key);
    if (!job) {
      job = this.#download(remotePath, key).finally(() => {
        this.#inFlight.delete(key);
      });
      this.#inFlight.set(key, job);
    }
    return await job;
  }

  #drainBg(): void {
    while (!this.#closed && this.#bgActive < MAX_BG_DOWNLOADS) {
      const item = this.#bgQueue.shift();
      if (!item) return;
      this.#bgActive++;
      void this.fetchLocal(item.remotePath, item.cacheKey)
        .then((local) => {
          if (local && !this.#closed) this.onBackgroundHit();
        })
        .catch(() => {})
        .finally(() => {
          this.#bgActive--;
          this.#bgQueued.delete(item.cacheKey);
          this.#drainBg();
        });
    }
  }

  async #download(
    remotePath: string,
    cacheKey: string,
  ): Promise<string | null> {
    if (this.#closed) return null;
    const hex = await sha256Hex(cacheKey, 12);
    const localPath = `${this.dir}/${hex}${safeExtension(remotePath)}`;
    const existing = await Deno.stat(localPath).catch(() => null);
    if (existing && existing.isFile && existing.size > 0) {
      this.#known.set(cacheKey, localPath);
      return localPath;
    }
    const url = `${this.fileUrl}?path=${encodeURIComponent(remotePath)}`;
    const controller = new AbortController();
    this.#controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), this.fetchTimeoutMs);
    let res: Response;
    try {
      res = await this.auth.fetchAuthed(url, () => ({
        method: "GET",
        signal: controller.signal,
      }));
    } catch (e) {
      clearTimeout(timer);
      this.#controllers.delete(controller);
      if (!this.#closed) {
        this.log(`[proxy] media fetch failed: ${errorLine(e)}`);
      }
      return null;
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      clearTimeout(timer);
      this.#controllers.delete(controller);
      return null;
    }
    const tmp = `${localPath}.tmp.${Deno.pid}.${++writeSeq}`;
    try {
      const file = await Deno.open(tmp, {
        write: true,
        createNew: true,
        mode: 0o600,
      });
      try {
        await res.body.pipeTo(file.writable, { signal: controller.signal });
      } catch (e) {
        try {
          file.close();
        } catch { /* already closed by pipeTo */ }
        throw e;
      }
      const stat = await Deno.stat(tmp).catch(() => null);
      if (!stat || stat.size === 0) {
        await Deno.remove(tmp).catch(() => {});
        return null;
      }
      await Deno.rename(tmp, localPath);
      this.#known.set(cacheKey, localPath);
      return localPath;
    } catch (e) {
      await Deno.remove(tmp).catch(() => {});
      if (!this.#closed) this.log(`[proxy] media save failed: ${errorLine(e)}`);
      return null;
    } finally {
      clearTimeout(timer);
      this.#controllers.delete(controller);
    }
  }

  async sweep(): Promise<void> {
    const entries: Array<{ path: string; size: number; mtime: number }> = [];
    let total = 0;
    const cutoff = Date.now() - REMOTE_MEDIA_MAX_AGE_MS;
    try {
      for await (const entry of Deno.readDir(this.dir)) {
        if (!entry.isFile) continue;
        const path = `${this.dir}/${entry.name}`;
        const stat = await Deno.stat(path).catch(() => null);
        if (!stat) continue;
        const mtime = stat.mtime?.getTime() ?? 0;
        if (entry.name.includes(".tmp.") && Date.now() - mtime > 300_000) {
          await Deno.remove(path).catch(() => {});
          continue;
        }
        if (mtime < cutoff) {
          await Deno.remove(path).catch(() => {});
          this.#forgetLocal(path);
          continue;
        }
        total += stat.size;
        entries.push({ path, size: stat.size, mtime });
      }
    } catch {
      return;
    }
    if (total <= REMOTE_MEDIA_MAX_BYTES) return;
    entries.sort((a, b) => a.mtime - b.mtime);
    for (const item of entries) {
      if (total <= REMOTE_MEDIA_MAX_BYTES) break;
      await Deno.remove(item.path).catch(() => {});
      this.#forgetLocal(item.path);
      total -= item.size;
    }
  }

  #forgetLocal(localPath: string): void {
    for (const [key, value] of this.#known) {
      if (value === localPath) this.#known.delete(key);
    }
  }
}
