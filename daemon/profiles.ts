/**
 * Multi-profile registry and child-daemon supervisor.
 *
 * The default profile keeps the historical `~/.local/state/enil` directory so
 * existing installs keep working untouched. Named profiles live under
 * `~/.local/state/enil/profiles/<name>`, each running its own isolated daemon
 * process with its own storage.json, state.json, events.json, sock and media.
 *
 * Dependency direction: leaf module (Deno std/runtime only, no daemon state).
 */

import { writeAtomic } from "./atomicfile.ts";

export const DEFAULT_PROFILE = "default";
const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const MAX_PROFILES = 16;
const RESTART_BASE_MS = 1_000;
const RESTART_CAP_MS = 30_000;
// A child daemon caps its own SIGTERM shutdown at 2 s (flushes, a logout).
const STOP_GRACE_MS = 5_000;

export interface ProfileRecord {
  name: string;
  enabled: boolean;
  createdAt: number;
}

interface RegistryFile {
  version: 1;
  profiles: ProfileRecord[];
}

export interface ProfileSummary {
  name: string;
  isDefault: boolean;
  enabled: boolean;
  running: boolean;
  stateDir: string;
  sockPath: string;
  statePath: string;
  eventsPath: string;
  loginStatus: string;
  me: { mid: string; displayName: string } | null;
  unread: number;
}

export interface SpawnedProcess {
  readonly status: Promise<{ code: number; success: boolean }>;
  kill(signal?: Deno.Signal): void;
}

export type ProfileSpawner = (
  name: string,
  stateDir: string,
) => SpawnedProcess;

export function isValidProfileName(name: string): boolean {
  return PROFILE_NAME_RE.test(name);
}

/**
 * Parse ENIL_PROFILE into a safe profile name. Unset or empty returns
 * "default". Invalid values throw so a misconfigured launcher fails closed
 * instead of silently writing into the default account's state directory.
 */
export function parseProfileName(raw: string | undefined): string {
  if (raw === undefined || raw === "") return DEFAULT_PROFILE;
  if (!isValidProfileName(raw)) {
    throw new Error(
      `Invalid ENIL_PROFILE "${raw}": must match ${PROFILE_NAME_RE.source}`,
    );
  }
  return raw;
}

export function profileStateDir(baseStateDir: string, name: string): string {
  if (name === DEFAULT_PROFILE) return baseStateDir;
  if (!isValidProfileName(name)) {
    throw new Error(`Invalid profile name: ${name}`);
  }
  return `${baseStateDir}/profiles/${name}`;
}

export function registryPath(baseStateDir: string): string {
  return `${baseStateDir}/profiles.json`;
}

export async function readRegistry(
  baseStateDir: string,
): Promise<ProfileRecord[]> {
  let raw: string;
  try {
    raw = await Deno.readTextFile(registryPath(baseStateDir));
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return [];
    throw e;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];
  const list = (parsed as { profiles?: unknown }).profiles;
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: ProfileRecord[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const name = typeof rec.name === "string" ? rec.name : "";
    if (!isValidProfileName(name) || name === DEFAULT_PROFILE) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    out.push({
      name,
      enabled: rec.enabled !== false,
      createdAt: typeof rec.createdAt === "number" &&
          Number.isFinite(rec.createdAt)
        ? rec.createdAt
        : 0,
    });
  }
  return out;
}

async function writeRegistry(
  baseStateDir: string,
  profiles: ProfileRecord[],
): Promise<void> {
  await Deno.mkdir(baseStateDir, { recursive: true, mode: 0o700 });
  const target = registryPath(baseStateDir);
  const payload: RegistryFile = { version: 1, profiles };
  await writeAtomic(target, JSON.stringify(payload, null, 2) + "\n", 0o600);
}

interface StateSnapshot {
  loginStatus: string;
  me: { mid: string; displayName: string } | null;
  unread: number;
}

async function readStateSnapshot(statePath: string): Promise<StateSnapshot> {
  try {
    const parsed = JSON.parse(await Deno.readTextFile(statePath)) as Record<
      string,
      unknown
    >;
    const login = parsed.login && typeof parsed.login === "object"
      ? parsed.login as Record<string, unknown>
      : null;
    const loginStatus = typeof login?.status === "string"
      ? login.status
      : "unknown";
    const rawMe = parsed.me && typeof parsed.me === "object"
      ? parsed.me as Record<string, unknown>
      : null;
    const mid = typeof rawMe?.mid === "string" ? rawMe.mid : "";
    const displayName = typeof rawMe?.displayName === "string"
      ? rawMe.displayName
      : "";
    const me = mid ? { mid, displayName } : null;
    let unread = 0;
    if (Array.isArray(parsed.chats)) {
      for (const row of parsed.chats) {
        if (!row || typeof row !== "object") continue;
        const n = Number((row as Record<string, unknown>).unread ?? 0);
        if (Number.isFinite(n) && n > 0) unread += n;
      }
    }
    return { loginStatus, me, unread };
  } catch {
    return { loginStatus: "offline", me: null, unread: 0 };
  }
}

/** Source children have profile-scoped writes. Compiled children share the binary's permissions. */
export function defaultProfileSpawner(
  baseStateDir: string,
  daemonEntry: string,
): ProfileSpawner {
  return (name: string, stateDir: string): SpawnedProcess => {
    const allowRun = [
      "wl-paste",
      "ffmpegthumbnailer",
      "ffmpeg",
      "vips",
      "omarchy-shell",
      "notify-send",
    ].join(",");
    const allowEnv = [
      "HOME",
      "XDG_STATE_HOME",
      "ENIL_PROFILE",
      "ENIL_DEVICE",
      "ENIL_LEGY",
      "ENIL_INCREMENTAL",
      "ENIL_CHAT_LIMIT",
      "ENIL_PUSH_STALE_MS",
      "ENIL_REQUEST_TIMEOUT_MS",
      "ENIL_LINE_IPV4",
      "ENIL_MEDIA_MAX_AGE_DAYS",
      "ENIL_MEDIA_MAX_MB",
      "ENIL_MEDIA_AUTO_DOWNLOAD",
      "ENIL_MEDIA_AUTO_DOWNLOAD_VIDEO_MAX_MB",
      "ENIL_READ_RECEIPT_MODE",
      "ENIL_LOG_LEVEL",
      "ENIL_WEB_ADDR",
      "ENIL_REMOTE_URL",
      "ENIL_REMOTE_KEY",
      "Q_DEBUG",
      "NODE_DEBUG",
    ].join(",");
    const env: Record<string, string> = {};
    const pathEnv = Deno.env.get("PATH");
    if (pathEnv !== undefined) env.PATH = pathEnv;
    for (
      const key of [
        "HOME",
        "XDG_STATE_HOME",
        "ENIL_DEVICE",
        "ENIL_LEGY",
        "ENIL_INCREMENTAL",
        "ENIL_CHAT_LIMIT",
        "ENIL_PUSH_STALE_MS",
        "ENIL_REQUEST_TIMEOUT_MS",
        "ENIL_LINE_IPV4",
        "ENIL_MEDIA_MAX_AGE_DAYS",
        "ENIL_MEDIA_MAX_MB",
        "ENIL_MEDIA_AUTO_DOWNLOAD",
        "ENIL_MEDIA_AUTO_DOWNLOAD_VIDEO_MAX_MB",
        "ENIL_READ_RECEIPT_MODE",
        "ENIL_LOG_LEVEL",
        "Q_DEBUG",
        "NODE_DEBUG",
      ]
    ) {
      const value = Deno.env.get(key);
      if (value !== undefined) env[key] = value;
    }
    // Never pass ENIL_WEB_ADDR to child profile daemons: the primary daemon
    // owns the single web gateway and routes /p/<name>/api/* to each child.
    env.ENIL_PROFILE = name;
    if (!env.XDG_STATE_HOME) {
      // Preserve the exact base state dir when launched under a custom XDG path.
      const suffix = "/enil";
      if (baseStateDir.endsWith(suffix)) {
        env.XDG_STATE_HOME = baseStateDir.slice(0, -suffix.length);
      }
    }
    const exec = Deno.execPath();
    const args = Deno.build.standalone ? [] : [
      "run",
      "--frozen",
      "--no-prompt",
      "--allow-net",
      "--allow-read",
      `--allow-write=${stateDir}`,
      `--allow-run=${allowRun}`,
      `--allow-env=${allowEnv}`,
      daemonEntry,
    ];
    const child = new Deno.Command(exec, {
      args,
      clearEnv: true,
      env,
      stdin: "null",
      stdout: "inherit",
      stderr: "inherit",
    }).spawn();
    return child;
  };
}

interface ManagedChild {
  proc: SpawnedProcess | null;
  starting: Promise<void> | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  backoffMs: number;
  stopping: boolean;
}

export interface ProfileManagerOptions {
  baseStateDir: string;
  spawner: ProfileSpawner;
  onRemoved?: (name: string) => void;
  log?: (line: string) => void;
  /** How long a removed child gets after SIGTERM, and again after SIGKILL. */
  stopGraceMs?: number;
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Resolves true when `proc` exits within `ms`, false when it is still running. */
function exitsWithin(proc: SpawnedProcess, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    proc.status.then(() => true, () => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export class ProfileManager {
  readonly #baseStateDir: string;
  readonly #spawner: ProfileSpawner;
  readonly #onRemoved?: (name: string) => void;
  readonly #log: (line: string) => void;
  readonly #records = new Map<string, ProfileRecord>();
  readonly #children = new Map<string, ManagedChild>();
  /** Names whose child is still shutting down inside remove(). */
  readonly #removing = new Set<string>();
  /**
   * Per name, a child that was told to stop and has not exited yet: stop()
   * does not wait, so a later remove(), add() or start() must. The entry
   * stays until the process really ends, past a stop that timed out. close()
   * does not record its children here; every change after it is refused.
   */
  readonly #exiting = new Map<
    string,
    { proc: SpawnedProcess; stopped: Promise<boolean> }
  >();
  /**
   * Per name, every launch still in flight, kept past the stop that took its
   * child entry: a purge waits for their mkdir.
   */
  readonly #launching = new Map<string, Set<Promise<void>>>();
  /** Per name, how many stop() calls it got; start() compares across its wait. */
  readonly #stops = new Map<string, number>();
  /**
   * Names whose purge left their directory behind, so add() deletes it before
   * a new profile could reuse its session keys. In memory only: after a
   * restart nothing remembers them (SAFETY.md says so).
   */
  readonly #unpurged = new Set<string>();
  /**
   * Names an add() holds from its first check to its record: they count as
   * taken and against MAX_PROFILES across its awaits. Not in #records, so no
   * registry write saves a profile that is still being added.
   */
  readonly #adding = new Set<string>();
  /**
   * The last registry write. Each write waits for it, so the file on disk
   * never goes back to a list older than one already saved: a stale write
   * landing last would bring back a removed profile or undo a stop.
   */
  #writes: Promise<void> = Promise.resolve();
  readonly #stopGraceMs: number;
  #closed = false;

  constructor(opts: ProfileManagerOptions) {
    this.#baseStateDir = opts.baseStateDir;
    this.#spawner = opts.spawner;
    this.#onRemoved = opts.onRemoved;
    this.#log = opts.log ?? ((line) => console.log(line));
    this.#stopGraceMs = opts.stopGraceMs ?? STOP_GRACE_MS;
  }

  async startAll(): Promise<void> {
    const records = await readRegistry(this.#baseStateDir);
    for (const rec of records) {
      this.#records.set(rec.name, rec);
      if (rec.enabled) {
        await this.#ensureRunning(rec.name);
      }
    }
  }

  stateDirOf(name: string): string | null {
    if (name === DEFAULT_PROFILE) return this.#baseStateDir;
    if (!this.#records.has(name)) return null;
    return profileStateDir(this.#baseStateDir, name);
  }

  async list(): Promise<ProfileSummary[]> {
    const names = [DEFAULT_PROFILE, ...[...this.#records.keys()].sort()];
    return await Promise.all(
      names.map(async (name): Promise<ProfileSummary> => {
        const isDefault = name === DEFAULT_PROFILE;
        const rec = this.#records.get(name);
        const dir = profileStateDir(this.#baseStateDir, name);
        const statePath = `${dir}/state.json`;
        const snap = await readStateSnapshot(statePath);
        const child = this.#children.get(name);
        return {
          name,
          isDefault,
          enabled: isDefault ? true : (rec?.enabled ?? false),
          running: isDefault ? true : Boolean(child?.proc && !child.stopping),
          stateDir: dir,
          sockPath: `${dir}/sock`,
          statePath,
          eventsPath: `${dir}/events.json`,
          loginStatus: snap.loginStatus,
          me: snap.me,
          unread: snap.unread,
        };
      }),
    );
  }

  async add(name: string): Promise<ProfileSummary> {
    if (this.#closed) throw new Error("Profile manager is stopped");
    if (!isValidProfileName(name) || name === DEFAULT_PROFILE) {
      throw new Error(
        "Profile 名稱只允許小寫英文、數字、- 與 _（1-32 字元，且不可為 default）",
      );
    }
    if (this.#records.has(name) || this.#adding.has(name)) {
      throw new Error(`Profile "${name}" 已存在`);
    }
    // Its old daemon still writes into the same directory, and a purge under
    // way would delete the new profile's files.
    if (this.#removing.has(name) || this.#exiting.has(name)) {
      throw new Error(`Profile "${name}" 正在移除，請稍後再試`);
    }
    if (this.#records.size + this.#adding.size >= MAX_PROFILES) {
      throw new Error(`最多只能建立 ${MAX_PROFILES} 個額外 profile`);
    }
    // Before the first await: a second add() of the name, or one past the
    // cap, is refused instead of passing the checks above as well.
    this.#adding.add(name);
    const rec: ProfileRecord = { name, enabled: true, createdAt: Date.now() };
    try {
      const dir = profileStateDir(this.#baseStateDir, name);
      if (this.#unpurged.has(name)) {
        try {
          await Deno.remove(dir, { recursive: true });
        } catch (e) {
          if (!(e instanceof Deno.errors.NotFound)) {
            const reason = e instanceof Error ? e.message : String(e);
            throw new Error(
              `Profile "${name}" 之前的資料還沒刪除，無法重新建立：${dir}（${reason}）`,
            );
          }
        }
        this.#unpurged.delete(name);
      }
      await Deno.mkdir(dir, { recursive: true, mode: 0o700 });
      // A close() during the awaits above: the manager takes no more changes,
      // and a registry write now would start this profile at the next boot.
      if (this.#closed) throw new Error("Profile manager is stopped");
      this.#records.set(name, rec);
    } finally {
      this.#adding.delete(name);
    }
    try {
      await this.#persist();
    } catch (e) {
      if (this.#records.get(name) === rec) {
        this.#records.delete(name);
        this.#onRemoved?.(name);
      }
      throw new Error(
        `Profile "${name}" 沒有建立：profile 清單存不進磁碟（${
          errorText(e)
        }）：清單下次存檔成功前若重新啟動 daemon，它可能會出現在清單上並啟動`,
        { cause: e },
      );
    }
    await this.#ensureRunning(name);
    const list = await this.list();
    return list.find((p) => p.name === name)!;
  }

  async start(name: string): Promise<void> {
    if (name === DEFAULT_PROFILE) return;
    if (this.#closed) throw new Error("Profile manager is stopped");
    const rec = this.#records.get(name);
    if (!rec) throw new Error(`找不到 profile "${name}"`);
    const stops = this.#stops.get(name) ?? 0;
    // A daemon an earlier stop could not end still writes into the directory;
    // nothing would start the profile once it exits, so say so now.
    const old = this.#exiting.get(name);
    if (old && !(await old.stopped)) {
      throw new Error(`Profile "${name}" 的舊 daemon 還沒結束，請稍後再試`);
    }
    // The wait above may have let a remove() or close() through.
    if (this.#closed) throw new Error("Profile manager is stopped");
    if (this.#records.get(name) !== rec) {
      throw new Error(`找不到 profile "${name}"`);
    }
    // A stop() sent during the wait came after this start and wins: the
    // start counts as done and undone.
    if ((this.#stops.get(name) ?? 0) !== stops) return;
    rec.enabled = true;
    let listError: unknown = null;
    try {
      await this.#persist();
    } catch (e) {
      listError = e;
    }
    try {
      await this.#ensureRunning(name);
    } catch (e) {
      if (listError === null) throw e;
      throw new Error(
        `Profile "${name}" 沒有啟動（${
          errorText(e)
        }）；profile 清單也存不進磁碟（${
          errorText(listError)
        }）：清單下次存檔成功前若重新啟動 daemon，它可能不會啟動`,
        { cause: e },
      );
    }
    if (listError !== null) {
      const current = this.#records.get(name);
      if (this.#closed || current !== rec || !rec.enabled) {
        const why = this.#closed
          ? "Profile manager is stopped"
          : current !== rec
          ? "儲存清單時它被移除了"
          : "儲存清單時它被停止了";
        throw new Error(
          `Profile "${name}" 沒有啟動（${why}）；profile 清單也存不進磁碟（${
            errorText(listError)
          }）`,
          { cause: listError },
        );
      }
      throw new Error(
        `Profile "${name}" 已啟動，但 profile 清單存不進磁碟（${
          errorText(listError)
        }）：清單下次存檔成功前若重新啟動 daemon，它可能不會啟動`,
        { cause: listError },
      );
    }
  }

  async stop(name: string): Promise<void> {
    if (name === DEFAULT_PROFILE) {
      throw new Error("無法停止 default profile");
    }
    if (this.#closed) throw new Error("Profile manager is stopped");
    const rec = this.#records.get(name);
    if (!rec) throw new Error(`找不到 profile "${name}"`);
    rec.enabled = false;
    this.#stops.set(name, (this.#stops.get(name) ?? 0) + 1);
    // Before the registry write: a start() during it must find the child
    // stopping, recorded in #exiting, and wait for it.
    void this.#stopChild(name);
    try {
      await this.#persist();
    } catch (e) {
      // The child is stopping and memory says stopped, so the next saved
      // change records it. Until then the file still has it enabled.
      throw new Error(
        `Profile "${name}" 已停止，但 profile 清單存不進磁碟（${
          errorText(e)
        }）：清單下次存檔成功前若重新啟動 daemon，它可能會再啟動`,
        { cause: e },
      );
    }
  }

  async remove(name: string, purge = false): Promise<void> {
    if (name === DEFAULT_PROFILE) {
      throw new Error("無法刪除 default profile");
    }
    // close() stops its children without waiting or recording them, so a
    // purge after it could delete the directory under a child still writing.
    if (this.#closed) throw new Error("Profile manager is stopped");
    if (!this.#records.has(name)) {
      throw new Error(`找不到 profile "${name}"`);
    }
    const exited = this.#stopChild(name);
    this.#records.delete(name);
    this.#removing.add(name);
    try {
      // Memory has already forgotten the profile and its daemon is stopping,
      // so a failed registry write must not skip the rest: without the purge
      // an add() of the name would reuse the old session keys. Reported after
      // it. A purge failure is reported instead and carries the registry
      // error too: with both, a restart can start the profile again on the
      // data the purge left, session keys included.
      let registryError: unknown = null;
      try {
        await this.#persist();
      } catch (e) {
        registryError = e;
      }
      const listEffect =
        "清單下次存檔成功前若重新啟動 daemon，它可能會回到清單，清單沒記下它已停止的話也會再啟動";
      const listNote = registryError === null
        ? ""
        : `；profile 清單也存不進磁碟（${
          errorText(registryError)
        }）：${listEffect}`;
      this.#onRemoved?.(name);
      // The child flushes state, messages and a logout after SIGTERM, and
      // those writes recreate files in its directory. Purge only once it has
      // exited, and report a purge that left data behind.
      const gone = await exited;
      if (purge) {
        const dir = profileStateDir(this.#baseStateDir, name);
        if (!gone) {
          this.#unpurged.add(name);
          throw new Error(
            `Profile "${name}" 已移除，但它的 daemon 沒有結束，資料未刪除：${dir}${listNote}`,
          );
        }
        // A launch caught at its mkdir spawns nothing now, but that mkdir may
        // still land after the delete below.
        await Promise.allSettled(this.#launching.get(name) ?? []);
        try {
          await Deno.remove(dir, { recursive: true });
          this.#unpurged.delete(name);
        } catch (e) {
          if (!(e instanceof Deno.errors.NotFound)) {
            this.#unpurged.add(name);
            const reason = e instanceof Error ? e.message : String(e);
            throw new Error(
              `Profile "${name}" 已移除，但資料未能完全刪除：${dir}（${reason}）${listNote}`,
            );
          }
          this.#unpurged.delete(name);
        }
      }
      if (registryError !== null) {
        throw new Error(
          `Profile "${name}" 已移除，但 profile 清單存不進磁碟（${
            errorText(registryError)
          }）：${listEffect}`,
          { cause: registryError },
        );
      }
    } finally {
      this.#removing.delete(name);
    }
  }

  /**
   * Signals every child and returns at once; daemon shutdown does not wait,
   * and it exits before any SIGKILL grace period would end, so none starts.
   */
  close(): void {
    this.#closed = true;
    for (const name of [...this.#children.keys()]) {
      void this.#stopChild(name, false);
    }
  }

  /** Forward parent sleep-resume wake signal to running managed child daemons. */
  notifyResume(): number {
    if (this.#closed) return 0;
    let notified = 0;
    for (const entry of this.#children.values()) {
      if (!entry.proc || entry.stopping) continue;
      try {
        entry.proc.kill("SIGUSR2");
        notified++;
      } catch { /* already exited */ }
    }
    return notified;
  }

  /**
   * Saves #records as they are when this write's turn comes, after every
   * earlier write. A failed write rejects for its caller only; the next one
   * still runs.
   */
  #persist(): Promise<void> {
    const write = this.#writes.then(() =>
      writeRegistry(this.#baseStateDir, [...this.#records.values()])
    );
    this.#writes = write.catch(() => {});
    return write;
  }

  #ensureRunning(name: string): Promise<void> {
    // A remove() or stop() since the caller looked: a launch would make the
    // directory again.
    if (this.#closed || !this.#records.get(name)?.enabled) {
      return Promise.resolve();
    }
    const existing = this.#children.get(name);
    if (existing?.proc && !existing.stopping) return Promise.resolve();
    if (existing?.starting && !existing.stopping) return existing.starting;
    if (existing?.retryTimer != null) {
      clearTimeout(existing.retryTimer);
      existing.retryTimer = null;
    }
    const entry: ManagedChild = existing ?? {
      proc: null,
      starting: null,
      retryTimer: null,
      backoffMs: RESTART_BASE_MS,
      stopping: false,
    };
    entry.stopping = false;
    this.#children.set(name, entry);
    const dir = profileStateDir(this.#baseStateDir, name);
    const launch = (async () => {
      // start() waits for an old daemon an earlier stop left in #exiting, and
      // add() refuses while one is there; this guards any other path that
      // would launch next to it while it still writes into this directory.
      const old = this.#exiting.get(name);
      if (old && !(await old.stopped)) {
        this.#log(`[profiles] ${name} not started: its old daemon still runs`);
        return;
      }
      await Deno.mkdir(dir, { recursive: true, mode: 0o700 });
      if (this.#closed || entry.stopping || !this.#records.get(name)?.enabled) {
        return;
      }
      if (entry.proc) return;
      const startedAt = Date.now();
      const proc = this.#spawner(name, dir);
      entry.proc = proc;
      this.#log(`[profiles] started ${name} (${dir})`);
      void proc.status.then((status) => {
        if (entry.proc === proc) entry.proc = null;
        if (this.#closed || entry.stopping) return;
        const rec = this.#records.get(name);
        if (!rec?.enabled) return;
        // Reset backoff after a healthy run (>30s).
        if (Date.now() - startedAt > 30_000) entry.backoffMs = RESTART_BASE_MS;
        const delay = entry.backoffMs;
        entry.backoffMs = Math.min(entry.backoffMs * 2, RESTART_CAP_MS);
        this.#log(
          `[profiles] ${name} exited (code=${status.code}); restarting in ${delay}ms`,
        );
        entry.retryTimer = setTimeout(() => {
          entry.retryTimer = null;
          void this.#ensureRunning(name);
        }, delay);
      }).catch(() => {});
    })().finally(() => {
      if (entry.starting === launch) entry.starting = null;
      const inFlight = this.#launching.get(name);
      inFlight?.delete(launch);
      if (inFlight?.size === 0) this.#launching.delete(name);
    });
    entry.starting = launch;
    const inFlight = this.#launching.get(name) ?? new Set<Promise<void>>();
    inFlight.add(launch);
    this.#launching.set(name, inFlight);
    return launch;
  }

  /**
   * Sends SIGTERM and forgets the child at once, then resolves true when it
   * has exited: after the grace period, SIGKILL and one more grace period.
   * False means it still runs. A name stopped earlier and still exiting
   * (see #exiting) answers with that stop's outcome. `escalate` false sends
   * SIGTERM only and resolves at once.
   */
  async #stopChild(name: string, escalate = true): Promise<boolean> {
    const entry = this.#children.get(name);
    if (entry) {
      entry.stopping = true;
      if (entry.retryTimer != null) {
        clearTimeout(entry.retryTimer);
        entry.retryTimer = null;
      }
      const proc = entry.proc;
      try {
        proc?.kill("SIGTERM");
      } catch { /* already exited */ }
      entry.proc = null;
      this.#children.delete(name);
      if (!escalate) return true;
      // A launch still at its mkdir sees `stopping` and spawns nothing;
      // remove() waits for its mkdir through #launching.
      if (proc) {
        const stopped = this.#escalate(name, proc);
        this.#exiting.set(name, { proc, stopped });
        void proc.status.catch(() => {}).finally(() => {
          if (this.#exiting.get(name)?.proc === proc) {
            this.#exiting.delete(name);
          }
        });
      }
    }
    const exiting = this.#exiting.get(name);
    return exiting ? await exiting.stopped : true;
  }

  async #escalate(name: string, proc: SpawnedProcess): Promise<boolean> {
    if (await exitsWithin(proc, this.#stopGraceMs)) return true;
    this.#log(`[profiles] ${name} ignored SIGTERM; sending SIGKILL`);
    try {
      proc.kill("SIGKILL");
    } catch { /* already exited */ }
    return await exitsWithin(proc, this.#stopGraceMs);
  }
}
