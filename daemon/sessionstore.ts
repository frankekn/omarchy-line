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
import { writeAtomic } from "./atomicfile.ts";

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
 * nor write back the credentials the logout deleted. Other keys are
 * unaffected, and the next login opens its own store.
 */
export function retireCredentials(storage: BaseStorage): void {
  if (
    storage instanceof SessionStore || storage instanceof StagedSessionStore
  ) storage.retireCredentials();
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

export class SessionStore extends BaseStorage {
  /** See retireCredentials(). */
  private retired = false;

  /**
   * Creates an empty store when the file is absent and leaves an existing
   * one alone -- what FileStorage's constructor does, minus the 0644.
   */
  constructor(private readonly path: string) {
    super();
    try {
      Deno.writeTextFileSync(path, "{}", { createNew: true, mode: 0o600 });
    } catch (e) {
      if (!(e instanceof Deno.errors.AlreadyExists)) throw e;
    }
  }

  /** Keyed by the path string: every production store opens STORAGE_PATH. */
  private withLock(fn: () => Promise<void>): Promise<void> {
    return withFileLock(this.path, fn);
  }

  private async write(data: Data): Promise<void> {
    await writeAtomic(this.path, JSON.stringify(data), 0o600);
  }

  async getAll(): Promise<Data> {
    let text: string;
    try {
      text = await Deno.readTextFile(this.path);
    } catch (e) {
      if (e instanceof Deno.errors.NotFound) return {};
      throw e;
    }
    return JSON.parse(text || "{}");
  }

  retireCredentials(): void {
    this.retired = true;
  }

  async get(key: Storage["Key"]): Promise<Storage["Value"] | undefined> {
    if (this.retired && CREDENTIAL_KEYS.includes(key)) return undefined;
    return (await this.getAll())[key];
  }

  set(key: Storage["Key"], value: Storage["Value"]): Promise<void> {
    if (this.retired && CREDENTIAL_KEYS.includes(key)) return Promise.resolve();
    return this.withLock(async () => {
      const data = await this.getAll();
      data[key] = value;
      await this.write(data);
    });
  }

  delete(key: Storage["Key"]): Promise<void> {
    return this.withLock(async () => {
      const data = await this.getAll();
      delete data[key];
      await this.write(data);
    });
  }

  clear(): Promise<void> {
    return this.withLock(() => this.write({}));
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
      for (const key of CREDENTIAL_KEYS) delete merged[key];
      for (const key of [...CREDENTIAL_KEYS, ...touched]) {
        if (key in data) merged[key] = data[key];
        else delete merged[key];
      }
      await this.write(merged);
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
   * did writes through its backing store, which is retired with it. */
  retireCredentials(): void {
    this.retired = true;
    this.backing.retireCredentials();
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
