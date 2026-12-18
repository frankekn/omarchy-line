/**
 * SessionStore: the token file is created 0600, a write that cannot land
 * rejects instead of resolving as if it had, a failed write leaves the old
 * file intact, concurrent sets on one instance all survive, writes and
 * deletes land in call order, and a store retired by a logout neither reads
 * nor writes the login credentials.
 *
 *   deno test -A sessionstore_test.ts
 */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { BaseClient } from "@evex/linejs/base";
import { type BaseStorage, MemoryStorage } from "@evex/linejs/storage";
import {
  CREDENTIAL_KEYS,
  retireCredentials,
  SessionStore,
  sweepSessionLeftovers,
} from "./sessionstore.ts";

Deno.test("a persisted generation alone keeps a room sealed on resume and QR commit", async () => {
  await withDir(async (dir) => {
    const path = `${dir}/storage.json`;
    const original = new SessionStore(path);
    await original.set("e2eeGroupKeys:r-room:7", JSON.stringify({ keyId: 7 }));
    await original.set("e2eePeer:r-room", JSON.stringify({ supported: false }));
    const resume = new SessionStore(path);
    const staged = await new SessionStore(path).stageLogin();
    async function check(storage: BaseStorage) {
      const base = new BaseClient({ device: "IOSIPAD", storage });
      base.e2ee.guardGroupSends = true;
      assert(await base.e2ee.requiresGroupKey("r-room"));
      assert(!await base.e2ee.requiresGroupKey("r-ro"));
    }
    await check(resume);
    await check(staged);
    await staged.commit("synthetic");
    await check(staged);
    assertEquals(
      await new SessionStore(path).get("e2eeGroupKeys:r-room"),
      undefined,
    );
  });
});

Deno.test("staged QR credentials do not inherit old access or refresh tokens", async () => {
  await withDir(async (dir) => {
    const path = `${dir}/storage.json`;
    const before = JSON.stringify({
      ".auth": "synthetic-old-access",
      refreshToken: "synthetic-old-refresh",
      expire: 10,
      e2eeKeys: { keyId: 1 },
    });
    await Deno.writeTextFile(path, before);
    const store = new SessionStore(path);
    const staged = await store.stageLogin();
    assertEquals(await staged.get(".auth"), undefined);
    assertEquals(await staged.get("refreshToken"), undefined);
    assertEquals(await staged.get("expire"), undefined);
    assertEquals(await staged.get("e2eeKeys"), { keyId: 1 });
    assertEquals(await Deno.readTextFile(path), before);
    await staged.commit("synthetic-new-access");
    assertEquals(await store.getAll(), {
      ".auth": "synthetic-new-access",
      e2eeKeys: { keyId: 1 },
    });
  });
});

Deno.test("writes queued during staged commit survive through the same live storage", async () => {
  await withDir(async (dir) => {
    const store = new SessionStore(`${dir}/storage.json`);
    const staged = await store.stageLogin();
    await staged.set("refreshToken", "synthetic-new-refresh");
    await staged.set("expire", 20);
    const commit = staged.commit("synthetic-new-access");
    const access = staged.set(".auth", "synthetic-rotated-access");
    const refresh = staged.set("refreshToken", "synthetic-rotated-refresh");
    const expire = staged.set("expire", 30);
    await Promise.all([commit, access, refresh, expire]);
    assertEquals(await store.getAll(), {
      ".auth": "synthetic-rotated-access",
      refreshToken: "synthetic-rotated-refresh",
      expire: 30,
    });
    await store.set("future", "synthetic-later-write");
    await staged.commit("synthetic-stale-access");
    assertEquals(await staged.get(".auth"), "synthetic-rotated-access");
    assertEquals(await staged.get("future"), "synthetic-later-write");
  });
});

Deno.test("a delete called while a set is pending lands after it", async () => {
  // What keeps a token rotation that is mid-write when the user logs out
  // from outliving the logout: both go through the client's one store.
  await withDir(async (dir) => {
    const store = new SessionStore(`${dir}/storage.json`);
    const set = store.set(".auth", "synthetic-rotated-access");
    const del = store.delete(".auth");
    await Promise.all([set, del]);
    assertEquals(await store.getAll(), {});

    const staged = await store.stageLogin();
    await staged.commit("synthetic-new-access");
    const stagedSet = staged.set(".auth", "synthetic-rotated-access");
    const stagedDel = staged.delete(".auth");
    await Promise.all([stagedSet, stagedDel]);
    assertEquals(await store.getAll(), {});
  });
});

// linejs's own tryRefreshToken() on the given store, with only the call to
// LINE stubbed. Resolves once linejs has read the refresh token and asked LINE,
// with a function that lets LINE answer and waits for linejs to finish; or null
// when linejs found no token to send. Any other failure rejects. No request
// leaves the process.
async function beginRefresh(
  storage: BaseStorage,
): Promise<(() => Promise<void>) | null> {
  const client = new BaseClient({
    device: "ANDROIDSECONDARY",
    storage,
    fetch: () => Promise.reject(new Error("no network in this test")),
  });
  type Answer = Awaited<ReturnType<typeof client.auth.refresh>>;
  let answer: (value: Answer) => void = () => {};
  const asked = new Promise<void>((resolve) => {
    client.auth.refresh = () => {
      resolve();
      return new Promise<Answer>((r) => answer = r);
    };
  });
  const run = client.auth.tryRefreshToken();
  const asking = await Promise.race([
    asked.then(() => true),
    run.then(() => false, () => false),
  ]);
  if (!asking) {
    // Settled without asking LINE: only linejs's "no token" may do that.
    await run.then(
      () => {
        throw new Error("the refresh finished without asking LINE");
      },
      (e) => {
        const noToken = e instanceof Error && e.name === "RefreshError" &&
          e.message === "refreshToken not found";
        if (!noToken) throw e;
      },
    );
    return null;
  }
  return async () => {
    answer({
      accessToken: "synthetic-new-access",
      refreshToken: "synthetic-rotated-refresh",
      tokenIssueTimeEpochSec: 10,
      durationUntilRefreshInSec: 20,
      retryPolicy: {
        initialDelayInMillis: 0,
        maxDelayInMillis: 0,
        multiplier: 1,
        jitterRate: 0,
      },
    });
    await run;
  };
}

Deno.test("a refresh begun before a logout does not write the credentials back", async () => {
  await withDir(async (dir) => {
    const store = new SessionStore(`${dir}/storage.json`);
    await store.set(".auth", "synthetic-access");
    await store.set("refreshToken", "synthetic-refresh");
    await store.set("expire", 10);
    await store.set("e2eeKeys", { keyId: 1 });
    const answer = await beginRefresh(store);
    assert(answer, "the refresh read its token before the logout");
    // The logout, as logoutClaimed() runs it on a revoke.
    retireCredentials(store);
    for (const key of CREDENTIAL_KEYS) await store.delete(key);
    await answer();
    assertEquals(await store.getAll(), { e2eeKeys: { keyId: 1 } });
  });
});

Deno.test("a retired store starts no refresh and keeps its other keys", async () => {
  await withDir(async (dir) => {
    const store = new SessionStore(`${dir}/storage.json`);
    await store.set("refreshToken", "synthetic-refresh");
    retireCredentials(store);
    assertEquals(await beginRefresh(store), null);
    await store.set("e2eeKeys", { keyId: 2 });
    assertEquals(await store.get("e2eeKeys"), { keyId: 2 });
    // A new login opens a new store, which is not retired.
    const next = new SessionStore(`${dir}/storage.json`);
    assertEquals(await next.get("refreshToken"), "synthetic-refresh");
  });
});

Deno.test("retiring a committed QR login retires the store it writes through", async () => {
  await withDir(async (dir) => {
    const store = new SessionStore(`${dir}/storage.json`);
    const staged = await store.stageLogin();
    await staged.set("refreshToken", "synthetic-new-refresh");
    await staged.commit("synthetic-new-access");
    const answer = await beginRefresh(staged);
    assert(answer, "the refresh read its token before the logout");
    retireCredentials(staged);
    for (const key of CREDENTIAL_KEYS) await staged.delete(key);
    await answer();
    assertEquals(await store.getAll(), {});
    await store.set("refreshToken", "synthetic-direct");
    assertEquals(await store.getAll(), {}, "the backing store is retired too");
  });
});

Deno.test("a QR login retired before its commit cannot commit", async () => {
  await withDir(async (dir) => {
    const path = `${dir}/storage.json`;
    const store = new SessionStore(path);
    await store.set(".auth", "synthetic-old-access");
    const staged = await store.stageLogin();
    retireCredentials(staged);
    await assertRejects(() => staged.commit("synthetic-new-access"));
    assertEquals(await new SessionStore(path).getAll(), {
      ".auth": "synthetic-old-access",
    });
  });
});

Deno.test("a QR login that never committed drops credential writes once retired and leaves the stored session as it was", async () => {
  // A QR login that fails before commit() is revoked and retired by the
  // logout: its deletes reach only the staged memory, never the file, and a
  // refresh it began cannot store a token after the logout.
  await withDir(async (dir) => {
    const store = new SessionStore(`${dir}/storage.json`);
    await store.set(".auth", "synthetic-old-access");
    await store.set("refreshToken", "synthetic-old-refresh");
    await store.set("expire", 10);
    const staged = await store.stageLogin();
    await staged.set("refreshToken", "synthetic-new-refresh");
    retireCredentials(staged);
    for (const key of CREDENTIAL_KEYS) await staged.delete(key);
    await staged.set("refreshToken", "synthetic-late-refresh");
    // get() masks credential keys once retired; migrate() reads what the
    // staged memory really holds.
    const held = new MemoryStorage();
    await staged.migrate(held);
    assertEquals(held.getAll(), {});
    assertEquals(await new SessionStore(`${dir}/storage.json`).getAll(), {
      ".auth": "synthetic-old-access",
      refreshToken: "synthetic-old-refresh",
      expire: 10,
    });
  });
});

async function withDir(body: (dir: string) => Promise<void>): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "enil-sessionstore-test-" });
  try {
    await body(dir);
  } finally {
    await Deno.chmod(dir, 0o700).catch(() => {});
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("a fresh store is created private, not world-readable", async () => {
  await withDir(async (dir) => {
    const path = `${dir}/storage.json`;
    new SessionStore(path);
    assertEquals((await Deno.stat(path)).mode! & 0o777, 0o600);
    assertEquals(await Deno.readTextFile(path), "{}");
  });
});

Deno.test("an existing store is left alone by the constructor", async () => {
  await withDir(async (dir) => {
    const path = `${dir}/storage.json`;
    await Deno.writeTextFile(path, '{".auth":"kept"}');
    assertEquals(await new SessionStore(path).get(".auth"), "kept");
  });
});

Deno.test("set, get and delete round-trip and stay 0600", async () => {
  await withDir(async (dir) => {
    const path = `${dir}/storage.json`;
    const store = new SessionStore(path);
    await store.set(".auth", "t1");
    await store.set("expire", 42);
    assertEquals(await store.get(".auth"), "t1");
    await store.delete(".auth");
    assertEquals(await store.getAll(), { expire: 42 });
    assertEquals((await Deno.stat(path)).mode! & 0o777, 0o600);
    // No temp file is left behind next to the store.
    const names: string[] = [];
    for await (const e of Deno.readDir(dir)) names.push(e.name);
    assertEquals(names, ["storage.json"]);
  });
});

Deno.test("concurrent sets on one instance all land", async () => {
  await withDir(async (dir) => {
    const store = new SessionStore(`${dir}/storage.json`);
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => store.set(`k${i}`, i)),
    );
    assertEquals(Object.keys(await store.getAll()).length, 20);
  });
});

Deno.test("short writes persist the entire session, including multibyte values", async () => {
  await withDir(async (dir) => {
    const store = new SessionStore(`${dir}/storage.json`);
    const write = Deno.FsFile.prototype.write;
    Deno.FsFile.prototype.write = function (bytes: Uint8Array) {
      return write.call(this, bytes.subarray(0, 3));
    };
    try {
      const token = "token-測試-🔑";
      await store.set(".auth", token);
      assertEquals(await store.getAll(), { ".auth": token });
    } finally {
      Deno.FsFile.prototype.write = write;
    }
  });
});

for (const failure of ["error", "zero"] as const) {
  Deno.test(`a short write followed by ${failure} preserves the old session`, async () => {
    await withDir(async (dir) => {
      const path = `${dir}/storage.json`;
      const store = new SessionStore(path);
      await store.set(".auth", "old");
      const before = await Deno.readTextFile(path);
      const write = Deno.FsFile.prototype.write;
      let calls = 0;
      Deno.FsFile.prototype.write = function (bytes: Uint8Array) {
        if (calls++ === 0) return write.call(this, bytes.subarray(0, 3));
        return failure === "zero"
          ? Promise.resolve(0)
          : Promise.reject(new Error("disk full"));
      };
      try {
        await assertRejects(() => store.set(".auth", "new"));
      } finally {
        Deno.FsFile.prototype.write = write;
      }
      assertEquals(await Deno.readTextFile(path), before);
      const names: string[] = [];
      for await (const entry of Deno.readDir(dir)) names.push(entry.name);
      assertEquals(names, ["storage.json"]);
      // A failed partial write must not wedge subsequent rotations.
      await store.set(".auth", "after");
      assertEquals(await store.get(".auth"), "after");
    });
  });
}

Deno.test("a write that cannot land rejects and keeps the old token", async () => {
  await withDir(async (dir) => {
    const path = `${dir}/storage.json`;
    const store = new SessionStore(path);
    await store.set(".auth", "old");
    // The temp file cannot be created in a read-only dir: the rotation
    // fails, and the caller has to hear about it.
    await Deno.chmod(dir, 0o500);
    await assertRejects(() => store.set(".auth", "new"));
    await Deno.chmod(dir, 0o700);
    assertEquals(await store.get(".auth"), "old");
    // The chain is not wedged by the failure.
    await store.set(".auth", "after");
    assertEquals(await store.get(".auth"), "after");
  });
});

// Holds one store's next read-modify-write between its read and its write.
function holdAfterRead(store: SessionStore) {
  const read = store.getAll.bind(store);
  let release = () => {};
  const gate = new Promise<void>((r) => release = r);
  let reached = () => {};
  const atRead = new Promise<void>((r) => reached = r);
  let armed = true;
  store.getAll = async () => {
    const data = await read();
    if (armed) {
      armed = false;
      reached();
      await gate;
    }
    return data;
  };
  return { atRead, release };
}

Deno.test("a logged-out store's late write does not erase the next login's token", async () => {
  await withDir(async (dir) => {
    const path = `${dir}/storage.json`;
    const old = new SessionStore(path);
    await old.set(".auth", "synthetic-old-access");
    await old.set("e2eeKeys", { keyId: 1 });
    retireCredentials(old);
    await old.delete(".auth");
    // linejs on the ended session still writing a peer's E2EE record.
    const held = holdAfterRead(old);
    const late = old.set("e2eePeer:synthetic-peer", { supported: true });
    await held.atRead;
    const staged = await new SessionStore(path).stageLogin();
    const commit = staged.commit("synthetic-new-access");
    held.release();
    await late;
    await commit;
    // What the next start reads.
    assertEquals(await new SessionStore(path).getAll(), {
      ".auth": "synthetic-new-access",
      e2eeKeys: { keyId: 1 },
      "e2eePeer:synthetic-peer": { supported: true },
    });
  });
});

// linejs's own request counter on the given store; no request is sent.
function counter(storage: BaseStorage): BaseClient {
  return new BaseClient({
    device: "ANDROIDSECONDARY",
    storage,
    fetch: () => Promise.reject(new Error("no network in this test")),
  });
}

Deno.test("a logged-out client's late request number does not roll back the next session's", async () => {
  await withDir(async (dir) => {
    const path = `${dir}/storage.json`;
    const old = new SessionStore(path);
    const ended = counter(old);
    assertEquals(await ended.getReqseq(), 0);
    assertEquals(await ended.getReqseq(), 1);
    retireCredentials(old);
    const next = counter(new SessionStore(path));
    assertEquals(await next.getReqseq(), 2);
    assertEquals(await next.getReqseq(), 3);
    // A request the ended session builds after the logout.
    assertEquals(await ended.getReqseq(), 2);
    await old.set("e2eeKeys:1", "synthetic-key");
    // The next start reads the counter back from the file.
    const restarted = counter(new SessionStore(path));
    assertEquals(await restarted.getReqseq(), 4);
    assertEquals(
      await new SessionStore(path).get("e2eeKeys:1"),
      "synthetic-key",
      "other keys of a retired store are still written",
    );
  });
});

Deno.test("writes made during the QR wait survive the login's commit", async () => {
  await withDir(async (dir) => {
    const path = `${dir}/storage.json`;
    await Deno.writeTextFile(
      path,
      JSON.stringify({ refreshToken: "synthetic-old-refresh", qrCert: "old" }),
    );
    const staged = await new SessionStore(path).stageLogin();
    await staged.set("qrCert", "synthetic-new-cert");
    await staged.set("e2eeKeys:new", { keyId: 3 });
    // Another store on the file writes while the QR is pending.
    await new SessionStore(path).set("reqseq", { talk: 9 });
    await staged.commit("synthetic-new-access");
    assertEquals(await new SessionStore(path).getAll(), {
      ".auth": "synthetic-new-access",
      qrCert: "synthetic-new-cert",
      "e2eeKeys:new": { keyId: 3 },
      reqseq: { talk: 9 },
    });
  });
});

Deno.test("a key the login deleted stays deleted and a cleared login keeps nothing else", async () => {
  await withDir(async (dir) => {
    const path = `${dir}/storage.json`;
    const before = { qrCert: "old", reqseq: { talk: 1 } };
    await Deno.writeTextFile(path, JSON.stringify(before));
    const staged = await new SessionStore(path).stageLogin();
    await staged.delete("qrCert");
    await staged.commit("synthetic-new-access");
    assertEquals(await new SessionStore(path).getAll(), {
      ".auth": "synthetic-new-access",
      reqseq: { talk: 1 },
    });

    await Deno.writeTextFile(path, JSON.stringify(before));
    const cleared = await new SessionStore(path).stageLogin();
    await cleared.clear();
    await cleared.set("qrCert", "synthetic-new-cert");
    await cleared.commit("synthetic-new-access");
    assertEquals(await new SessionStore(path).getAll(), {
      ".auth": "synthetic-new-access",
      qrCert: "synthetic-new-cert",
    });
  });
});

Deno.test("two stores on one file write one after the other", async () => {
  await withDir(async (dir) => {
    const path = `${dir}/storage.json`;
    const older = new SessionStore(path);
    const held = holdAfterRead(older);
    const stale = older.set("reqseq", { talk: 5 });
    await held.atRead;
    const second = new SessionStore(path);
    const read = second.getAll.bind(second);
    let secondRead = false;
    second.getAll = () => {
      secondRead = true;
      return read();
    };
    const newer = second.set("reqseq", { talk: 42 });
    // Without a lock shared by both stores the newer write reads within a few
    // microtasks, and the held one then puts its stale snapshot over it. One
    // macrotask drains them all; with the lock the read has not started.
    await new Promise((r) => setTimeout(r, 0));
    assertEquals(secondRead, false);
    held.release();
    await stale;
    await newer;
    assertEquals(await new SessionStore(path).get("reqseq"), { talk: 42 });
  });
});

Deno.test("a session file that does not parse fails reads without quoting it", async () => {
  await withDir(async (dir) => {
    const path = `${dir}/storage.json`;
    // V8's own message quotes about ten characters either side of the fault:
    // here, the start of the token.
    await Deno.writeTextFile(
      path,
      '{"refreshToken":synthetic-secret-refresh-token}',
    );
    const error = await assertRejects(
      () => new SessionStore(path).get(".auth"),
      SyntaxError,
    );
    assert(!error.message.includes("synthetic"), error.message);
  });
});

Deno.test("valid JSON that is not an object fails reads and the login's commit", async () => {
  await withDir(async (dir) => {
    const path = `${dir}/storage.json`;
    for (const text of ["[]", "null", '"x"']) {
      await Deno.writeTextFile(path, text);
      await assertRejects(() => new SessionStore(path).getAll(), SyntaxError);
    }
    await Deno.writeTextFile(path, "{}");
    const store = new SessionStore(path);
    const staged = await store.stageLogin();
    // Became an array during the QR wait: before, the commit resolved and the
    // token vanished in JSON.stringify.
    await Deno.writeTextFile(path, "[]");
    await assertRejects(() => staged.commit("synthetic-access"), SyntaxError);
    assertEquals(await Deno.readTextFile(path), "[]");
  });
});

Deno.test("a credential write queued before the retire does not land", async () => {
  await withDir(async (dir) => {
    const path = `${dir}/storage.json`;
    const store = new SessionStore(path);
    const held = holdAfterRead(store);
    const first = store.set("reqseq", { talk: 1 });
    await held.atRead;
    const late = store.set("refreshToken", "synthetic-late-refresh");
    retireCredentials(store);
    held.release();
    await first;
    await late;
    assertEquals(await new SessionStore(path).getAll(), {
      reqseq: { talk: 1 },
    });
  });
});

Deno.test("retiring a store of an unknown type says so, by type name only", () => {
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => errors.push(args.join(" "));
  try {
    retireCredentials(new MemoryStorage({ refreshToken: "synthetic-refresh" }));
  } finally {
    console.error = original;
  }
  assertEquals(errors, [
    "[storage] cannot retire credentials on a MemoryStorage",
  ]);
});

Deno.test("credential writes sync the directory and other writes do not", async () => {
  await withDir(async (dir) => {
    const path = `${dir}/storage.json`;
    const store = new SessionStore(path);
    const real = Deno.open;
    let dirSyncs = 0;
    Deno.open = ((file: string | URL, options?: Deno.OpenOptions) => {
      if (String(file) === dir) dirSyncs++;
      return real(file, options);
    }) as typeof Deno.open;
    const errors: string[] = [];
    const error = console.error;
    console.error = (...args: unknown[]) => errors.push(args.join(" "));
    try {
      await store.set("reqseq", { talk: 1 });
      await store.set("e2eeKeys:1", "synthetic-key");
      assertEquals(dirSyncs, 0);
      await store.set("refreshToken", "synthetic-refresh");
      assertEquals(dirSyncs, 1);
      await store.delete("refreshToken");
      assertEquals(dirSyncs, 2);
      const staged = await store.stageLogin();
      await staged.commit("synthetic-access");
      assertEquals(dirSyncs, 3);
      await store.clear();
      assertEquals(dirSyncs, 4);
      // Opened is not synced: syncDir() logs a failed sync and carries on.
      assertEquals(errors, []);
    } finally {
      Deno.open = real;
      console.error = error;
    }
  });
});

Deno.test("the start-up sweep removes only interrupted session writes", async () => {
  await withDir(async (dir) => {
    const path = `${dir}/storage.json`;
    const keep = [
      "storage.json",
      "storage.json.corrupt-1700000000000",
      "storage.json.12.tmp.bak",
      "storage.jsonx.12.3.tmp",
      "state.json.12.3.tmp",
      "restriction.json.12.tmp",
    ];
    // The last one is the name before 437d4b0: one number, the pid.
    const gone = [
      "storage.json.4242.1.tmp",
      "storage.json.7.19.tmp",
      "storage.json.12.tmp",
    ];
    for (const name of [...keep, ...gone]) {
      await Deno.writeTextFile(`${dir}/${name}`, "{}");
    }
    await Deno.mkdir(`${dir}/storage.json.5.5.tmp`);
    await Deno.symlink(
      `${dir}/state.json.12.3.tmp`,
      `${dir}/storage.json.6.tmp`,
    );
    assertEquals(await sweepSessionLeftovers(path), 3);
    const left: string[] = [];
    for await (const e of Deno.readDir(dir)) left.push(e.name);
    assertEquals(
      left.sort(),
      [...keep, "storage.json.5.5.tmp", "storage.json.6.tmp"].sort(),
    );
  });
});

Deno.test("the start-up sweep makes older quarantined copies private", async () => {
  await withDir(async (dir) => {
    const path = `${dir}/storage.json`;
    for (const name of ["storage.json.corrupt-1", "storage.json.bak"]) {
      await Deno.writeTextFile(`${dir}/${name}`, "x");
      await Deno.chmod(`${dir}/${name}`, 0o644);
    }
    assertEquals(await sweepSessionLeftovers(path), 0);
    const mode = async (name: string) =>
      (await Deno.stat(`${dir}/${name}`)).mode! & 0o777;
    assertEquals(await mode("storage.json.corrupt-1"), 0o600);
    // Only names the daemon itself writes.
    assertEquals(await mode("storage.json.bak"), 0o644);
  });
});

Deno.test("the start-up sweep does not chmod through a quarantine-named symlink", async () => {
  await withDir(async (dir) => {
    const path = `${dir}/storage.json`;
    await Deno.writeTextFile(`${dir}/elsewhere`, "x");
    await Deno.chmod(`${dir}/elsewhere`, 0o644);
    await Deno.symlink(`${dir}/elsewhere`, `${dir}/storage.json.corrupt-2`);
    assertEquals(await sweepSessionLeftovers(path), 0);
    assertEquals((await Deno.stat(`${dir}/elsewhere`)).mode! & 0o777, 0o644);
    assert((await Deno.lstat(`${dir}/storage.json.corrupt-2`)).isSymlink);
  });
});

Deno.test("one quarantined copy the sweep cannot chmod does not stop the rest", async () => {
  await withDir(async (dir) => {
    const path = `${dir}/storage.json`;
    const names = [
      "storage.json.corrupt-1",
      "storage.json.corrupt-2",
      "storage.json.corrupt-3",
    ];
    for (const name of names) {
      await Deno.writeTextFile(`${dir}/${name}`, "x");
      await Deno.chmod(`${dir}/${name}`, 0o644);
    }
    await Deno.writeTextFile(`${dir}/storage.json.4.4.tmp`, "{}");
    const real = Deno.chmod;
    let refused = "";
    Deno.chmod = ((file: string | URL, mode: number) => {
      // Whichever the directory listing hands over first.
      if (!refused) {
        refused = String(file).slice(dir.length + 1);
        return Promise.reject(new Deno.errors.PermissionDenied("synthetic"));
      }
      return real(file, mode);
    }) as typeof Deno.chmod;
    const errors: string[] = [];
    const error = console.error;
    console.error = (...args: unknown[]) => errors.push(args.join(" "));
    try {
      assertEquals(await sweepSessionLeftovers(path), 1);
    } finally {
      Deno.chmod = real;
      console.error = error;
    }
    assertEquals(errors, [
      `[storage] could not tidy ${refused}: PermissionDenied`,
    ]);
    for (const name of names) {
      assertEquals(
        (await Deno.stat(`${dir}/${name}`)).mode! & 0o777,
        name === refused ? 0o644 : 0o600,
        name,
      );
    }
  });
});

Deno.test("one file the sweep cannot remove does not stop the rest", async () => {
  await withDir(async (dir) => {
    const path = `${dir}/storage.json`;
    const names = [
      "storage.json.1.1.tmp",
      "storage.json.2.2.tmp",
      "storage.json.3.3.tmp",
    ];
    for (const name of names) await Deno.writeTextFile(`${dir}/${name}`, "{}");
    const real = Deno.remove;
    let refused = "";
    Deno.remove = ((file: string | URL, options?: Deno.RemoveOptions) => {
      // Whichever the directory listing hands over first.
      if (!refused) {
        refused = String(file).slice(dir.length + 1);
        return Promise.reject(new Deno.errors.PermissionDenied("synthetic"));
      }
      return real(file, options);
    }) as typeof Deno.remove;
    const errors: string[] = [];
    const error = console.error;
    console.error = (...args: unknown[]) => errors.push(args.join(" "));
    try {
      assertEquals(await sweepSessionLeftovers(path), 2);
    } finally {
      Deno.remove = real;
      console.error = error;
    }
    assertEquals(errors, [
      `[storage] could not tidy ${refused}: PermissionDenied`,
    ]);
    const left: string[] = [];
    for await (const e of Deno.readDir(dir)) left.push(e.name);
    assertEquals(left, [refused]);
  });
});

Deno.test("an earlier store's write queued behind a later login's publish does not land", async () => {
  await withDir(async (dir) => {
    const path = `${dir}/storage.json`;
    const kept = new SessionStore(path);
    await kept.set(".auth", "synthetic-auth-a");
    await kept.set("refreshToken", "synthetic-refresh-a");
    const backing = new SessionStore(path);
    const staged = await backing.stageLogin();
    // A third store holds the file chain, so the publish waits in it.
    const blocker = new SessionStore(path);
    const read = blocker.getAll.bind(blocker);
    const atRead = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    blocker.getAll = async () => {
      const data = await read();
      atRead.resolve();
      await gate.promise;
      return data;
    };
    const blocked = blocker.set("e2eeKeys", { id: 1 });
    await atRead.promise;
    const publish = backing.publishStaged.bind(backing);
    const queued = Promise.withResolvers<void>();
    backing.publishStaged = (data, touched, replaced) => {
      const run = publish(data, touched, replaced);
      queued.resolve();
      return run;
    };
    const commit = staged.commit("synthetic-auth-b");
    // A commit that fails before its publish must fail the test with its own
    // error, not leave queued pending.
    await Promise.race([
      queued.promise,
      commit.then(() => {
        throw new Error("the commit ended before its publish was queued");
      }),
    ]);
    // A refresh answer that arrives while the publish waits: called before
    // the publish runs, so only the check under the lock can drop it.
    const late = kept.set("refreshToken", "synthetic-refresh-a2");
    gate.resolve();
    await Promise.all([blocked, commit, late]);
    assertEquals(await new SessionStore(path).getAll(), {
      ".auth": "synthetic-auth-b",
      e2eeKeys: { id: 1 },
    });
  });
});

Deno.test("a logout through another store ends a store a failed resume kept", async () => {
  await withDir(async (dir) => {
    const path = `${dir}/storage.json`;
    // The failed resume's store: never retired, its refresh still out.
    const kept = new SessionStore(path);
    await kept.set(".auth", "synthetic-auth-a");
    await kept.set("refreshToken", "synthetic-refresh-a");
    await kept.set("e2eeKeys", { id: 1 });
    // A logout with no client opens its own store, retires it and deletes.
    const logout = new SessionStore(path);
    retireCredentials(logout);
    for (const key of CREDENTIAL_KEYS) await logout.delete(key);
    assertEquals(await new SessionStore(path).getAll(), {
      e2eeKeys: { id: 1 },
    });
    // The refresh lands after the logout.
    await kept.set("refreshToken", "synthetic-refresh-a2");
    await kept.set("expire", 1);
    assertEquals(await kept.get(".auth"), undefined);
    assertEquals(await new SessionStore(path).getAll(), {
      e2eeKeys: { id: 1 },
    });
    // The next login's store, opened after the logout, still writes.
    const next = new SessionStore(path);
    await next.set(".auth", "synthetic-auth-b");
    assertEquals(await next.get(".auth"), "synthetic-auth-b");
  });
});

Deno.test("a logout's credential delete that fails still ends a store a failed resume kept", async () => {
  await withDir(async (dir) => {
    const path = `${dir}/storage.json`;
    const kept = new SessionStore(path);
    await kept.set(".auth", "synthetic-auth-a");
    await kept.set("refreshToken", "synthetic-refresh-a");
    const logout = new SessionStore(path);
    retireCredentials(logout);
    // A directory where the file was: the delete's read fails, after the
    // count and before any write.
    await Deno.rename(path, `${path}.aside`);
    await Deno.mkdir(path);
    await assertRejects(() => logout.delete("refreshToken"));
    await Deno.remove(path);
    await Deno.rename(`${path}.aside`, path);
    // The token stayed on disk, but the kept store's late refresh does not
    // write it back over a logout that tried to end it.
    await kept.set("refreshToken", "synthetic-refresh-a2");
    assertEquals(await new SessionStore(path).getAll(), {
      ".auth": "synthetic-auth-a",
      refreshToken: "synthetic-refresh-a",
    });
    // The logout's own retry still deletes.
    await logout.delete("refreshToken");
    assertEquals(await new SessionStore(path).getAll(), {
      ".auth": "synthetic-auth-a",
    });
  });
});

Deno.test("a store opened before a later login published cannot touch its login", async () => {
  await withDir(async (dir) => {
    const path = `${dir}/storage.json`;
    const kept = new SessionStore(path);
    await kept.set(".auth", "synthetic-auth-a");
    await kept.set("refreshToken", "synthetic-refresh-a");
    await kept.set("reqseq", { talk: 7 });
    const staged = await new SessionStore(path).stageLogin();
    await staged.set("reqseq", { talk: 1 });
    await staged.commit("synthetic-auth-b");
    // Not retired: superseded alone keeps the later login's token unread.
    assertEquals(await kept.get(".auth"), undefined);
    // The earlier session's late refresh, counter, logout and clear.
    await kept.set("refreshToken", "synthetic-refresh-a2");
    await kept.set("expire", 1);
    await kept.set("reqseq", { talk: 8 });
    await kept.delete(".auth");
    retireCredentials(kept);
    await kept.delete(".auth");
    await kept.clear();
    assertEquals(await kept.get(".auth"), undefined);
    // Other keys still go through: E2EE keys made now cannot be made again.
    await kept.set("e2eeKeys", { id: 1 });
    assertEquals(await new SessionStore(path).getAll(), {
      ".auth": "synthetic-auth-b",
      reqseq: { talk: 1 },
      e2eeKeys: { id: 1 },
    });
    // The login's own store keeps writing and its logout still deletes.
    await staged.set("refreshToken", "synthetic-refresh-b");
    assertEquals(
      await new SessionStore(path).get("refreshToken"),
      "synthetic-refresh-b",
    );
    retireCredentials(staged);
    await staged.delete(".auth");
    assertEquals(await new SessionStore(path).get(".auth"), undefined);
  });
});

Deno.test("a set with the value already stored leaves the file alone; a changed value rewrites it", async () => {
  await withDir(async (dir) => {
    const path = `${dir}/storage.json`;
    const store = new SessionStore(path);
    await store.set("refreshToken", "synthetic-refresh");
    await store.set("expire", 1700000000);
    await store.set("reqseq", { talk: 3, square: 1 });
    const before = await Deno.stat(path);
    const bytes = await Deno.readFile(path);
    await store.set("refreshToken", "synthetic-refresh");
    await store.set("expire", 1700000000);
    await store.set("reqseq", { talk: 3, square: 1 });
    const same = await Deno.stat(path);
    assertEquals(same.ino, before.ino);
    assertEquals(same.mtime, before.mtime);
    assertEquals(await Deno.readFile(path), bytes);
    await store.set("expire", 1700000001);
    const changed = await Deno.stat(path);
    assert(changed.ino !== before.ino);
    assertEquals(await store.get("expire"), 1700000001);
    await store.set("reqseq", { talk: 4, square: 1 });
    assert((await Deno.stat(path)).ino !== changed.ino);
  });
});
