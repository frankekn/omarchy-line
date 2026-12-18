/**
 * The session store: the same JSON object linejs's FileStorage keeps in
 * storage.json, written the way state.json is. FileStorage truncates the file
 * in place and hands `resolve` to writeFile as its callback, so a failed write
 * resolves as if it had landed -- a full disk or a kill mid-rotation leaves an
 * empty or half-written token file, and the "could not persist token" log
 * behind it can never fire. Here every write is a pid-suffixed temp file,
 * fsynced and renamed into place at 0600, and a failure rejects.
 *
 * Dependency direction: a leaf. It imports only linejs's storage module,
 * so tests can drive it against a temp dir without the LINE session.
 */
import { BaseStorage, MemoryStorage, type Storage } from "@evex/linejs/storage";
import { syncDir, writeAtomic } from "./atomicfile.ts";

type Data = Record<Storage["Key"], Storage["Value"]>;

/** The keys that make up a login. A logout deletes these and keeps the rest
 * (E2EE keys, the login certificate). */
export const CREDENTIAL_KEYS: readonly string[] = [
  ".auth",
  "refreshToken",
  "expire",
];

/**
 * Called by a logout on its session's own store, after the server-side
 * logout and before the credential deletes. linejs can still finish a token
 * refresh it began before the logout: tryRefreshToken() writes refreshToken
 * and expire itself, past every listener. A retired store reads those keys as
 * absent and drops writes to them, so that refresh can neither start from
 * nor write back the credentials the logout deleted. It also drops `reqseq`
 * writes called after the retire, and ones queued on the file before it that
 * have not run yet: the ended client's counter can be lower than
 * the one the next session writes to the same file, and a restart that read
 * it back would reuse request numbers. The logout cleared the client's token
 * before this, so the requests behind those numbers go out without one.
 * Other keys (E2EE keys, peer records) are still written: a key generated
 * just now cannot be made again. The next login opens its own store.
 */
export function retireCredentials(storage: BaseStorage): void {
  if (
    storage instanceof SessionStore || storage instanceof StagedSessionStore
  ) {
    storage.retireCredentials();
    return;
  }
  // Production hands linejs one of the two above; any other store is a wiring
  // change that would silently let a late refresh write the token back.
  console.error(
    `[storage] cannot retire credentials on a ${storage.constructor.name}`,
  );
}

function parentDir(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "." : path.slice(0, slash) || "/";
}

/**
 * The start-up pass over what earlier runs left next to `<storage.json>`.
 * Removes the `.<pid>.<seq>.tmp` files (`.<pid>.tmp` before 437d4b0) a crash
 * left between a write and its rename: each holds a whole copy of the session,
 * token included, that no logout would delete. Sets the `.corrupt-<time>`
 * copies to 0600, which older versions moved aside at whatever mode they had.
 * Called after the instance lock and before any store opens, so no write of
 * this or another daemon is in flight. A file it cannot handle is logged by
 * name and does not stop the rest. Returns how many temp files it removed.
 */
export async function sweepSessionLeftovers(path: string): Promise<number> {
  const dir = parentDir(path);
  const prefix = `${path.slice(path.lastIndexOf("/") + 1)}.`;
  let removed = 0;
  for await (const entry of Deno.readDir(dir)) {
    // Not a symlink: chmod would change what it points to (remove unlinks the
    // link itself). A link swapped in after this listing is still followed:
    // Deno.chmod has no no-follow form. Swapping one needs write access to
    // the 0700 dir, and the chmod can only narrow a file this user owns.
    if (!entry.isFile || !entry.name.startsWith(prefix)) continue;
    const kind = entry.name.slice(prefix.length);
    try {
      if (/^\d+(\.\d+)?\.tmp$/.test(kind)) {
        await Deno.remove(`${dir}/${entry.name}`);
        removed++;
      } else if (/^corrupt-\d+$/.test(kind)) {
        await Deno.chmod(`${dir}/${entry.name}`, 0o600);
      }
    } catch (e) {
      if (e instanceof Deno.errors.NotFound) continue;
      console.error(
        `[storage] could not tidy ${entry.name}: ${
          e instanceof Error ? e.name : e
        }`,
      );
    }
  }
  return removed;
}

/**
 * One write chain per file, shared by every SessionStore on it. A process
 * holds several at once: the live client's, a logged-out client's that linejs
 * may still write through (reqseq, E2EE keys), and a new login's. Each write
 * is a read-modify-write of the whole file, so with a chain per instance a
 * write that read before another instance's write landed puts the old
 * snapshot back -- a retired client's late reqseq write erased the next
 * login's token that way. Not reentrant: nothing that holds it may call a
 * method that takes it again.
 *
 * Keyed by the path string as given, not the file: `storage.json`, its
 * absolute path, or a symlink to it would get separate chains. Production
 * opens every store on the one STORAGE_PATH string (storageguard_test.ts
 * counts the constructors), so that cannot happen there.
 */
const fileChains = new Map<string, Promise<void>>();

function withFileLock(path: string, fn: () => Promise<void>): Promise<void> {
  const run = (fileChains.get(path) ?? Promise.resolve()).then(fn);
  // The chain survives a failed write; the caller still sees the rejection.
  const tail = run.catch(() => {});
  fileChains.set(path, tail);
  tail.then(() => {
    if (fileChains.get(path) === tail) fileChains.delete(path);
  });
  return run;
}

/**
 * Per file, how many times a session was replaced or ended: a QR login's
 * publish (publishStaged()) and a logout's credential delete each count. A
 * store opened before the latest one belongs to an earlier session. A client
 * whose credentials were kept (a resume that failed on the network) is never
 * retired, and a refresh it still had on the wire would write that account's
 * refresh token next to the new login's `.auth`, or back after a logout that
 * deleted it through another store. Such a store treats the login keys and
 * `reqseq` as retired does.
 */
const publishes = new Map<string, number>();

function bumpPublishes(path: string): number {
  const count = (publishes.get(path) ?? 0) + 1;
  publishes.set(path, count);
  return count;
}

export class SessionStore extends BaseStorage {
  /** See retireCredentials(). */
  private retired = false;
  /** The publish count this store has seen; see `publishes`. */
  private seen: number;

  /**
   * Creates an empty store when the file is absent and leaves an existing
   * one alone -- what FileStorage's constructor does, minus the 0644.
   */
  constructor(private readonly path: string) {
    super();
    this.seen = publishes.get(path) ?? 0;
    try {
      Deno.writeTextFileSync(path, "{}", { createNew: true, mode: 0o600 });
    } catch (e) {
      if (!(e instanceof Deno.errors.AlreadyExists)) throw e;
    }
  }

  private withLock(fn: () => Promise<void>): Promise<void> {
    return withFileLock(this.path, fn);
  }

  /** `credentials`: the write changes a login key; see syncDir(). A logout's
   * delete that a power loss undoes would bring the refresh token back. */
  private async write(data: Data, credentials: boolean): Promise<void> {
    await writeAtomic(this.path, JSON.stringify(data), 0o600);
    if (credentials) await syncDir(parentDir(this.path));
  }

  async getAll(): Promise<Data> {
    let text: string;
    try {
      text = await Deno.readTextFile(this.path);
    } catch (e) {
      if (e instanceof Deno.errors.NotFound) return {};
      throw e;
    }
    let data: unknown;
    try {
      data = JSON.parse(text || "{}");
    } catch {
      // V8's message quotes the text near the fault, which can be a token,
      // and resume and login put this message in the log and state.json.
      throw new SyntaxError("the session file is not valid JSON");
    }
    // Valid JSON that is not an object (`[]`, `null`, a string) fails like a
    // broken file: keys set on an array vanish in JSON.stringify, so a login
    // would resolve its commit without the token ever reaching disk.
    if (typeof data !== "object" || data === null || Array.isArray(data)) {
      throw new SyntaxError(`${this.path} does not hold a JSON object`);
    }
    return data as Data;
  }

  override async hasKeyPrefix(prefix: string): Promise<boolean> {
    return Object.keys(await this.getAll()).some((key) =>
      key.startsWith(prefix)
    );
  }

  retireCredentials(): void {
    this.retired = true;
  }

  /** Opened before a later login published; see `publishes`. */
  private superseded(): boolean {
    return (publishes.get(this.path) ?? 0) !== this.seen;
  }

  private ended(): boolean {
    return this.retired || this.superseded();
  }

  async get(key: Storage["Key"]): Promise<Storage["Value"] | undefined> {
    if (this.ended() && CREDENTIAL_KEYS.includes(key)) return undefined;
    return (await this.getAll())[key];
  }

  set(key: Storage["Key"], value: Storage["Value"]): Promise<void> {
    const credential = CREDENTIAL_KEYS.includes(key);
    if (this.ended() && (credential || key === "reqseq")) {
      return Promise.resolve();
    }
    return this.withLock(async () => {
      // Again here: a set queued behind the logout's own writes, or behind a
      // later login's publish, must not land.
      if (this.ended() && (credential || key === "reqseq")) return;
      const data = await this.getAll();
      if (
        Object.hasOwn(data, key) &&
        JSON.stringify(data[key]) === JSON.stringify(value)
      ) return;
      data[key] = value;
      await this.write(data, credential);
    });
  }

  delete(key: Storage["Key"]): Promise<void> {
    const credential = CREDENTIAL_KEYS.includes(key);
    return this.withLock(async () => {
      // An earlier session's delete, its logout's included, would end the
      // later login's token. A retired current store still deletes: that is
      // the logout.
      if (credential && this.superseded()) return;
      // Only a logout retires a store, so this delete ends the session on
      // file: every other store opened before it is now an earlier session's.
      // Counted before the write, so a failed delete still ends them, and this
      // store moves along so its own next delete still runs.
      if (credential && this.retired) this.seen = bumpPublishes(this.path);
      const data = await this.getAll();
      delete data[key];
      await this.write(data, credential);
    });
  }

  clear(): Promise<void> {
    return this.withLock(async () => {
      if (this.superseded()) return;
      await this.write({}, true);
    });
  }

  async migrate(storage: BaseStorage): Promise<void> {
    for (const [key, value] of Object.entries(await this.getAll())) {
      await storage.set(key, value);
    }
  }

  async stageLogin(): Promise<StagedSessionStore> {
    const data = await this.getAll();
    // A new QR session must not inherit the previous session's refresh token.
    for (const key of CREDENTIAL_KEYS) delete data[key];
    return new StagedSessionStore(this, data);
  }

  /**
   * Publishes a staged login. The QR wait can take minutes, and other stores
   * on this file may write meanwhile, so the snapshot taken at stageLogin() is
   * not written back whole: under the lock the file is read again, the login's
   * credentials and the keys the login wrote or deleted replace what is
   * there, and every other key keeps its current value. `replaced` means the
   * login cleared its store, so nothing else on file survives either.
   */
  publishStaged(
    data: Data,
    touched: ReadonlySet<string>,
    replaced: boolean,
  ): Promise<void> {
    return this.withLock(async () => {
      const merged = replaced ? {} : await this.getAll();
      for (const key of [...CREDENTIAL_KEYS, ...touched]) {
        if (Object.hasOwn(data, key)) merged[key] = data[key];
        else delete merged[key];
      }
      await this.write(merged, true);
      this.seen = bumpPublishes(this.path);
    });
  }
}

class StagedSessionStore extends BaseStorage {
  private readonly memory: MemoryStorage;
  /** Keys the login set or deleted before its commit; see publishStaged(). */
  private readonly touched = new Set<string>();
  private replaced = false;
  private storage: BaseStorage;
  private writing: Promise<void> = Promise.resolve();
  private retired = false;

  constructor(
    private readonly backing: SessionStore,
    data: Data,
  ) {
    super();
    this.memory = new MemoryStorage(data);
    this.storage = this.memory;
  }

  private withLock(fn: () => Promise<void>): Promise<void> {
    const run = this.writing.then(fn);
    this.writing = run.catch(() => {});
    return run;
  }

  commit(accessToken: string): Promise<void> {
    return this.withLock(async () => {
      if (this.storage === this.backing) return;
      // A logout retired this login first: its token must not reach disk.
      if (this.retired) throw new Error("QR login ended before its commit");
      if (!accessToken) throw new Error("QR login returned no access token");
      await this.memory.set(".auth", accessToken);
      await this.backing.publishStaged(
        this.memory.getAll(),
        this.touched,
        this.replaced,
      );
      // The library keeps this object for refresh/E2EE writes after login.
      this.storage = this.backing;
    });
  }

  /** A QR login that never committed has nothing on disk to protect; one that
   * did writes through its backing store, which is retired with it. The
   * backing store is retired before a commit too: sessionStorage() opened it
   * for this login alone and nothing writes through it until the commit, so
   * this changes nothing today. No path commits after a retire, and commit()
   * refuses one. */
  retireCredentials(): void {
    this.retired = true;
    this.backing.retireCredentials();
  }

  override async hasKeyPrefix(prefix: string): Promise<boolean> {
    await this.writing;
    return this.storage === this.memory
      ? this.memory.hasKeyPrefix(prefix)
      : this.backing.hasKeyPrefix(prefix);
  }

  async get(key: Storage["Key"]): Promise<Storage["Value"] | undefined> {
    await this.writing;
    if (this.retired && CREDENTIAL_KEYS.includes(key)) return undefined;
    return await this.storage.get(key);
  }

  set(key: Storage["Key"], value: Storage["Value"]): Promise<void> {
    if (this.retired && CREDENTIAL_KEYS.includes(key)) return Promise.resolve();
    return this.withLock(() => {
      if (this.storage === this.memory) this.touched.add(key);
      return this.storage.set(key, value);
    });
  }

  delete(key: Storage["Key"]): Promise<void> {
    return this.withLock(() => {
      if (this.storage === this.memory) this.touched.add(key);
      return this.storage.delete(key);
    });
  }

  clear(): Promise<void> {
    return this.withLock(() => {
      if (this.storage === this.memory) this.replaced = true;
      return this.storage.clear();
    });
  }

  migrate(storage: BaseStorage): Promise<void> {
    return this.withLock(() => this.storage.migrate(storage));
  }
}
