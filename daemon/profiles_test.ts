import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  DEFAULT_PROFILE,
  isValidProfileName,
  parseProfileName,
  ProfileManager,
  profileStateDir,
  readRegistry,
  type SpawnedProcess,
} from "./profiles.ts";
import { createWeb } from "./web/server.ts";
import { handleProfileCommand } from "./modules/profilecommands.ts";

function fakeSpawner() {
  const spawned: {
    name: string;
    dir: string;
    killed: boolean;
    finish: (code?: number) => void;
  }[] = [];
  const spawner = (name: string, dir: string): SpawnedProcess => {
    let finish!: (res: { code: number; success: boolean }) => void;
    const status = new Promise<{ code: number; success: boolean }>((r) =>
      finish = r
    );
    const entry = {
      name,
      dir,
      killed: false,
      finish: (code = 0) => finish({ code, success: code === 0 }),
    };
    spawned.push(entry);
    return {
      status,
      kill() {
        entry.killed = true;
        entry.finish(0);
      },
    };
  };
  return { spawned, spawner };
}

Deno.test("parseProfileName and profileStateDir enforce safe names and default compatibility", () => {
  assertEquals(parseProfileName(undefined), DEFAULT_PROFILE);
  assertEquals(parseProfileName(""), DEFAULT_PROFILE);
  assertEquals(parseProfileName("default"), DEFAULT_PROFILE);
  assertEquals(parseProfileName("work_1-bot"), "work_1-bot");

  assertEquals(profileStateDir("/s/enil", "default"), "/s/enil");
  assertEquals(profileStateDir("/s/enil", "work"), "/s/enil/profiles/work");

  for (
    const bad of [
      "../etc",
      "Work",
      "-bad",
      "_bad",
      "a/b",
      "a,b",
      "a".repeat(33),
    ]
  ) {
    assertEquals(isValidProfileName(bad), false);
    assertThrows(() => parseProfileName(bad));
    assertThrows(() => profileStateDir("/s/enil", bad));
  }
});

Deno.test("ProfileManager persists profiles, supervises children, and reads state snapshots", async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-profiles-" });
  const { spawned, spawner } = fakeSpawner();
  const mgr = new ProfileManager({
    baseStateDir: base,
    spawner,
    log: () => {},
  });
  try {
    await Deno.writeTextFile(
      `${base}/state.json`,
      JSON.stringify({
        login: { status: "ok" },
        me: { mid: "u-main", displayName: "Main" },
        chats: [{ unread: 2 }, { unread: 1 }],
      }),
    );
    const added = await mgr.add("work");
    assertEquals(added.name, "work");
    assertEquals(added.running, true);
    assertEquals(added.stateDir, `${base}/profiles/work`);
    assertEquals(spawned.length, 1);
    assertEquals(spawned[0].name, "work");

    await Deno.writeTextFile(
      `${base}/profiles/work/state.json`,
      JSON.stringify({
        login: { status: "qr" },
        me: null,
        chats: [],
      }),
    );

    const list = await mgr.list();
    assertEquals(list.map((p) => p.name), ["default", "work"]);
    assertEquals(list[0].me?.mid, "u-main");
    assertEquals(list[0].unread, 3);
    assertEquals(list[1].loginStatus, "qr");
    assertEquals(list[1].running, true);

    await assertRejects(() => mgr.add("work"));
    await assertRejects(() => mgr.add("default"));
    await assertRejects(() => mgr.stop("default"));
    await assertRejects(() => mgr.remove("default"));

    await mgr.stop("work");
    assertEquals(spawned[0].killed, true);
    const regAfterStop = await readRegistry(base);
    assertEquals(regAfterStop[0].enabled, false);

    // Concurrent starts for the same profile must coalesce into one child.
    await Promise.all([mgr.start("work"), mgr.start("work")]);
    assertEquals(spawned.length, 2);
    assertEquals(spawned[1].killed, false);

    await mgr.remove("work", true);
    assertEquals(spawned[1].killed, true);
    assertEquals(mgr.stateDirOf("work"), null);
    assertEquals(await readRegistry(base), []);
  } finally {
    mgr.close();
    await Deno.remove(base, { recursive: true });
  }
});

/**
 * A child that, like daemon.ts stop(), keeps writing into its directory for a
 * while after SIGTERM. `exitOn` names the signals it obeys; SIGKILL ends it
 * without a write.
 */
function lingeringSpawner(exitOn: Deno.Signal[]) {
  const signals: Deno.Signal[] = [];
  const exits: Promise<unknown>[] = [];
  const spawner = (_name: string, dir: string): SpawnedProcess => {
    let finish!: (res: { code: number; success: boolean }) => void;
    const status = new Promise<{ code: number; success: boolean }>((r) =>
      finish = r
    );
    exits.push(status);
    return {
      status,
      kill(signal: Deno.Signal = "SIGTERM") {
        signals.push(signal);
        if (!exitOn.includes(signal)) return;
        if (signal === "SIGKILL") {
          finish({ code: 137, success: false });
          return;
        }
        setTimeout(async () => {
          await Deno.mkdir(`${dir}/messages/c1`, { recursive: true });
          await Deno.writeTextFile(`${dir}/messages/c1/m.jsonl`, "x\n");
          await Deno.writeTextFile(`${dir}/state.json`, "{}");
          finish({ code: 0, success: true });
        }, 50);
      },
    };
  };
  return { signals, exits, spawner };
}

async function exists(path: string): Promise<boolean> {
  return await Deno.stat(path).then(() => true, () => false);
}

Deno.test("purge waits for the child's last writes, then deletes the profile dir", async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-purge-" });
  const { signals, exits, spawner } = lingeringSpawner(["SIGTERM"]);
  const mgr = new ProfileManager({
    baseStateDir: base,
    spawner,
    log: () => {},
  });
  try {
    await mgr.add("work");
    const removing = mgr.remove("work", true);
    // Its old daemon is still writing: the same name cannot come back yet.
    await assertRejects(() => mgr.add("work"), Error, "正在移除");
    await removing;
    // The child's last writes are done; none of them may survive the purge.
    await Promise.all(exits);
    assertEquals(signals, ["SIGTERM"]);
    assertEquals(await exists(`${base}/profiles/work`), false);
    assertEquals(await readRegistry(base), []);
  } finally {
    mgr.close();
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("purge sends SIGKILL to a child that ignores SIGTERM, and keeps the dir while it runs", async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-purge-kill-" });
  const killable = lingeringSpawner(["SIGKILL"]);
  const mgr = new ProfileManager({
    baseStateDir: base,
    spawner: killable.spawner,
    log: () => {},
    stopGraceMs: 20,
  });
  const stuck = lingeringSpawner([]);
  const mgrStuck = new ProfileManager({
    baseStateDir: base,
    spawner: stuck.spawner,
    log: () => {},
    stopGraceMs: 20,
  });
  try {
    await mgr.add("work");
    await mgr.remove("work", true);
    assertEquals(killable.signals, ["SIGTERM", "SIGKILL"]);
    assertEquals(await exists(`${base}/profiles/work`), false);

    await mgrStuck.add("home");
    await assertRejects(
      () => mgrStuck.remove("home", true),
      Error,
      "沒有結束",
    );
    assertEquals(stuck.signals, ["SIGTERM", "SIGKILL"]);
    assertEquals(await exists(`${base}/profiles/home`), true);
    assertEquals(mgrStuck.stateDirOf("home"), null);
    // The name stays taken while that daemon runs: a new one would share its
    // directory, and a later purge would not wait for the old one.
    await assertRejects(() => mgrStuck.add("home"), Error, "正在移除");
  } finally {
    mgr.close();
    mgrStuck.close();
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("a purge right after a stop waits for the stopped child's last writes", async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-stop-purge-" });
  const { signals, exits, spawner } = lingeringSpawner(["SIGTERM"]);
  const mgr = new ProfileManager({
    baseStateDir: base,
    spawner,
    log: () => {},
  });
  try {
    await mgr.add("work");
    await mgr.stop("work");
    await mgr.remove("work", true);
    await Promise.all(exits);
    assertEquals(signals, ["SIGTERM"]);
    assertEquals(await exists(`${base}/profiles/work`), false);
  } finally {
    mgr.close();
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("a start right after a stop spawns only once the old child has exited", async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-stop-start-" });
  const { exits, spawner } = lingeringSpawner(["SIGTERM"]);
  const mgr = new ProfileManager({
    baseStateDir: base,
    spawner,
    log: () => {},
  });
  try {
    await mgr.add("work");
    await mgr.stop("work");
    let oldDone = false;
    void exits[0].then(() => oldDone = true);
    await mgr.start("work");
    assertEquals(exits.length, 2, "a new child runs");
    assert(oldDone, "the old child had exited before it spawned");
  } finally {
    mgr.close();
    // The second child writes into base for 50 ms after close()'s SIGTERM.
    await Promise.all(exits);
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("a stop sent while a start waits for the old child wins", async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-start-stop-" });
  let spawned = 0;
  let finishOld!: () => void;
  const mgr = new ProfileManager({
    baseStateDir: base,
    spawner: () => {
      spawned++;
      const exit = Promise.withResolvers<{ code: number; success: boolean }>();
      // Only the first child lingers after SIGTERM, until finishOld().
      if (spawned === 1) {
        finishOld = () => exit.resolve({ code: 0, success: true });
      }
      return {
        status: exit.promise,
        kill: () => {
          if (spawned !== 1) exit.resolve({ code: 0, success: true });
        },
      };
    },
    log: () => {},
  });
  try {
    await mgr.add("work");
    await mgr.stop("work");
    const starting = mgr.start("work");
    await mgr.stop("work");
    finishOld();
    await starting;
    const work = (await mgr.list()).find((p) => p.name === "work");
    assertEquals(work?.enabled, false);
    assertEquals(work?.running, false);
    assertEquals(spawned, 1, "nothing new was spawned");
    assertEquals((await readRegistry(base))[0].enabled, false);
  } finally {
    mgr.close();
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("a start sent while a stop writes the registry waits for the stopped child", async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-stop-start-race-" });
  // Stands in for a child stuck past SIGKILL.
  const stuck = lingeringSpawner([]);
  const mgr = new ProfileManager({
    baseStateDir: base,
    spawner: stuck.spawner,
    log: () => {},
    stopGraceMs: 20,
  });
  try {
    await mgr.add("work");
    const stopping = mgr.stop("work");
    // Without the wait it answered ok with nothing running and nothing left
    // to start the profile.
    await assertRejects(() => mgr.start("work"), Error, "請稍後再試");
    await stopping;
    const work = (await mgr.list()).find((p) => p.name === "work");
    assertEquals(work?.enabled, false);
    assertEquals(stuck.exits.length, 1, "nothing new was spawned");
  } finally {
    mgr.close();
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("a purge after a stop that caught a launch at its mkdir leaves no dir behind", async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-launch-purge-" });
  const dir = `${base}/profiles/work`;
  const { exits, spawner } = lingeringSpawner(["SIGTERM"]);
  const mgr = new ProfileManager({
    baseStateDir: base,
    spawner,
    log: () => {},
  });
  const fs: { mkdir: typeof Deno.mkdir } = Deno;
  const realMkdir = fs.mkdir;
  const atMkdir = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  try {
    await mgr.add("work");
    await mgr.stop("work");
    await Promise.all(exits);
    // Holds the launch's mkdir of the profile dir until the purge has run.
    fs.mkdir = (path, options) => {
      if (path !== dir) return realMkdir(path, options);
      atMkdir.resolve();
      return gate.promise.then(() => realMkdir(path, options));
    };
    const starting = mgr.start("work");
    await atMkdir.promise;
    await mgr.stop("work");
    const removing = mgr.remove("work", true);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const early = await Promise.race([
      removing.then(() => "purged"),
      new Promise((r) => timer = setTimeout(() => r("waiting"), 100)),
    ]);
    clearTimeout(timer);
    gate.resolve();
    await removing;
    await starting;
    assertEquals(early, "waiting", "the purge waits for the launch's mkdir");
    assertEquals(await exists(dir), false);
    assertEquals(exits.length, 1, "nothing new was spawned");
  } finally {
    fs.mkdir = realMkdir;
    gate.resolve();
    mgr.close();
    await Promise.all(exits);
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("a purge during a start that has not spawned yet leaves no dir behind", async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-start-purge-" });
  const { exits, spawner } = lingeringSpawner(["SIGTERM"]);
  const mgr = new ProfileManager({
    baseStateDir: base,
    spawner,
    log: () => {},
  });
  try {
    await mgr.add("work");
    await mgr.stop("work");
    // The start waits for the old child; the purge removes the profile first,
    // so the start finds nothing to start and makes no directory.
    const starting = assertRejects(() => mgr.start("work"), Error, "找不到");
    await mgr.remove("work", true);
    await starting;
    await Promise.all(exits);
    assertEquals(exits.length, 1, "nothing new was spawned");
    assertEquals(await exists(`${base}/profiles/work`), false);
  } finally {
    mgr.close();
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("a start after a stop that could not end the old child is refused until it exits", async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-start-stuck-" });
  const stuck = lingeringSpawner([]);
  let spawned = 0;
  let finishOld!: () => void;
  const mgr = new ProfileManager({
    baseStateDir: base,
    spawner: (name, dir) => {
      spawned++;
      const proc = stuck.spawner(name, dir);
      if (spawned === 1) {
        // Stands in for a child stuck past SIGKILL that exits much later.
        const exit = Promise.withResolvers<
          { code: number; success: boolean }
        >();
        finishOld = () => exit.resolve({ code: 137, success: false });
        return { ...proc, status: exit.promise };
      }
      return proc;
    },
    log: () => {},
    stopGraceMs: 20,
  });
  try {
    await mgr.add("work");
    await mgr.stop("work");
    await assertRejects(() => mgr.start("work"), Error, "請稍後再試");
    const work = (await mgr.list()).find((p) => p.name === "work");
    assertEquals(work?.enabled, false);
    assertEquals(spawned, 1);
    finishOld();
    await new Promise((r) => setTimeout(r, 0));
    await mgr.start("work");
    assertEquals(spawned, 2);
  } finally {
    mgr.close();
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("an add that a close() overtakes is refused and leaves the registry alone", async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-add-close-" });
  const mgr = new ProfileManager({
    baseStateDir: base,
    spawner: lingeringSpawner(["SIGTERM"]).spawner,
    log: () => {},
  });
  try {
    const adding = mgr.add("work");
    mgr.close();
    await assertRejects(() => adding, Error, "stopped");
    assertEquals(await readRegistry(base), []);
  } finally {
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("a purge whose registry write fails still deletes the data, so the name added back starts clean", async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-purge-registry-" });
  const removed: string[] = [];
  const { exits, spawner } = lingeringSpawner(["SIGTERM"]);
  const mgr = new ProfileManager({
    baseStateDir: base,
    spawner,
    log: () => {},
    onRemoved: (name) => removed.push(name),
  });
  try {
    await mgr.add("work");
    const dir = `${base}/profiles/work`;
    await Deno.writeTextFile(`${dir}/storage.json`, "synthetic");
    // A directory where the registry goes: its rename fails.
    await Deno.remove(`${base}/profiles.json`);
    await Deno.mkdir(`${base}/profiles.json`);
    const err = await assertRejects(
      () => mgr.remove("work", true),
      Error,
      "directory",
    );
    // The list on disk still names it: a restart brings it back.
    assert(err.message.includes("已移除，但"), err.message);
    assert(
      err.message.includes("重新啟動 daemon，它可能會回到清單"),
      err.message,
    );
    assertEquals(removed, ["work"], "push forgets the profile all the same");
    assertEquals(await exists(dir), false);
    await Deno.remove(`${base}/profiles.json`);
    await mgr.add("work");
    assertEquals(await exists(`${dir}/storage.json`), false);
  } finally {
    mgr.close();
    // The child added back writes into base for 50 ms after close()'s SIGTERM.
    await Promise.all(exits);
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("a purge that fails while the registry write fails reports both, and the next saved change drops the profile", async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-purge-both-" });
  // Never exits: the purge gives up after the grace period.
  const stuck = lingeringSpawner([]);
  const mgr = new ProfileManager({
    baseStateDir: base,
    spawner: stuck.spawner,
    log: () => {},
    stopGraceMs: 20,
  });
  try {
    await mgr.add("work");
    await Deno.writeTextFile(`${base}/profiles/work/storage.json`, "synthetic");
    await Deno.remove(`${base}/profiles.json`);
    await Deno.mkdir(`${base}/profiles.json`);
    const err = await assertRejects(() => mgr.remove("work", true), Error);
    // The restart would start the profile again on its session keys, so the
    // registry error must not be lost behind the purge error.
    assert(err.message.includes("沒有結束"), err.message);
    assert(err.message.includes("profile 清單也存不進磁碟"), err.message);
    assert(err.message.includes("directory"), err.message);
    // The registry on disk still names the profile only until a later write.
    await Deno.remove(`${base}/profiles.json`, { recursive: true });
    await mgr.add("home");
    assertEquals((await readRegistry(base)).map((r) => r.name), ["home"]);
  } finally {
    mgr.close();
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("a registry write that started before a removal cannot land after it", async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-registry-order-" });
  const { spawner } = fakeSpawner();
  const mgr = new ProfileManager({
    baseStateDir: base,
    spawner,
    log: () => {},
  });
  const fs: { mkdir: typeof Deno.mkdir } = Deno;
  const realMkdir = fs.mkdir;
  const atMkdir = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let held = false;
  try {
    await mgr.add("work");
    await mgr.add("home");
    // Holds the first registry write after this point at its mkdir.
    fs.mkdir = (path, options) => {
      if (path !== base || held) return realMkdir(path, options);
      held = true;
      atMkdir.resolve();
      return gate.promise.then(() => realMkdir(path, options));
    };
    const stopping = mgr.stop("home");
    await atMkdir.promise;
    const removing = mgr.remove("work");
    // Unordered, the removal's write lands now and the stop's lands after it.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      removing.catch(() => {}),
      new Promise((r) => timer = setTimeout(r, 200)),
    ]);
    clearTimeout(timer);
    gate.resolve();
    await Promise.all([stopping, removing]);
    const onDisk = await readRegistry(base);
    assertEquals(onDisk.map((r) => [r.name, r.enabled]), [["home", false]]);
  } finally {
    fs.mkdir = realMkdir;
    gate.resolve();
    mgr.close();
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("a queued registry write saves the profiles as they are at its turn", async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-registry-turn-" });
  const target = `${base}/profiles.json`;
  const { spawner } = fakeSpawner();
  const mgr = new ProfileManager({
    baseStateDir: base,
    spawner,
    log: () => {},
  });
  const fs: { mkdir: typeof Deno.mkdir; rename: typeof Deno.rename } = Deno;
  const realMkdir = fs.mkdir;
  const realRename = fs.rename;
  const gate = Promise.withResolvers<void>();
  let held = false;
  let renames = 0;
  try {
    for (const name of ["work", "home", "spare"]) await mgr.add(name);
    fs.mkdir = (path, options) => {
      if (path !== base || held) return realMkdir(path, options);
      held = true;
      return gate.promise.then(() => realMkdir(path, options));
    };
    // The removal's own write is the third and fails.
    fs.rename = (from, to) =>
      to === target && ++renames === 3
        ? Promise.reject(new Error("synthetic rename failure"))
        : realRename(from, to);
    const first = mgr.stop("home");
    const second = mgr.stop("spare");
    const removing = mgr.remove("work");
    gate.resolve();
    await Promise.all([first, second]);
    await assertRejects(() => removing, Error, "已移除，但");
    // The second write was queued before the removal but ran after it.
    const onDisk = await readRegistry(base);
    assertEquals(onDisk.map((r) => r.name), ["home", "spare"]);
  } finally {
    fs.mkdir = realMkdir;
    fs.rename = realRename;
    gate.resolve();
    mgr.close();
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("concurrent adds of one name, or past the cap, let only one through", async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-add-race-" });
  const { spawned, spawner } = fakeSpawner();
  const mgr = new ProfileManager({
    baseStateDir: base,
    spawner,
    log: () => {},
  });
  try {
    const same = await Promise.allSettled([mgr.add("work"), mgr.add("work")]);
    assertEquals(same.map((r) => r.status), ["fulfilled", "rejected"]);
    assertEquals(spawned.length, 1);

    // A failed add gives its name back.
    await Deno.writeTextFile(`${base}/profiles/home`, "");
    await assertRejects(() => mgr.add("home"));
    await Deno.remove(`${base}/profiles/home`);
    await mgr.add("work-b");
    await mgr.add("home");

    // MAX_PROFILES is 16: 3 added, 12 more, then two race for the last one.
    for (let i = 0; i < 12; i++) await mgr.add(`p${i}`);
    const last = await Promise.allSettled([mgr.add("x1"), mgr.add("x2")]);
    assertEquals(last.map((r) => r.status), ["fulfilled", "rejected"]);
    assertEquals((await mgr.list()).length, 1 + 16);
    assertEquals((await readRegistry(base)).length, 16);
  } finally {
    mgr.close();
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("a stop whose registry write fails still stops, and says a restart may start it again", async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-stop-registry-" });
  const { spawned, spawner } = fakeSpawner();
  const mgr = new ProfileManager({
    baseStateDir: base,
    spawner,
    log: () => {},
  });
  try {
    await mgr.add("work");
    await Deno.remove(`${base}/profiles.json`);
    await Deno.mkdir(`${base}/profiles.json`);
    const err = await assertRejects(() => mgr.stop("work"), Error, "directory");
    assert(err.message.includes("已停止，但"), err.message);
    assert(
      err.message.includes("重新啟動 daemon，它可能會再啟動"),
      err.message,
    );
    assertEquals(spawned[0].killed, true);
    const work = (await mgr.list()).find((p) => p.name === "work");
    assertEquals([work?.enabled, work?.running], [false, false]);
    // The next change that saves the list records the stop.
    await Deno.remove(`${base}/profiles.json`);
    await mgr.add("home");
    const onDisk = await readRegistry(base);
    assertEquals(onDisk.map((r) => [r.name, r.enabled]), [
      ["work", false],
      ["home", true],
    ]);
  } finally {
    mgr.close();
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("an add whose registry write fails keeps no profile, and a start whose write fails still starts or reports both", async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-add-start-registry-" });
  const { spawned, spawner } = fakeSpawner();
  let failSpawn = false;
  const mgr = new ProfileManager({
    baseStateDir: base,
    spawner: (name, dir) => {
      if (failSpawn) throw new Error("synthetic spawn failure");
      return spawner(name, dir);
    },
    log: () => {},
  });
  try {
    await mgr.add("work");
    await mgr.stop("work");
    await Deno.remove(`${base}/profiles.json`);
    await Deno.mkdir(`${base}/profiles.json`);
    const added = await assertRejects(
      () => mgr.add("home"),
      Error,
      "directory",
    );
    assert(added.message.includes("沒有建立"), added.message);
    assertEquals((await mgr.list()).map((p) => p.name), ["default", "work"]);
    assertEquals(spawned.map((s) => s.name), ["work"]);
    const started = await assertRejects(
      () => mgr.start("work"),
      Error,
      "directory",
    );
    assert(started.message.includes("已啟動，但"), started.message);
    assert(started.message.includes("它可能不會啟動"), started.message);
    const work = (await mgr.list()).find((p) => p.name === "work");
    assertEquals([work?.enabled, work?.running], [true, true]);
    await assertRejects(() => mgr.stop("work"), Error, "已停止，但");
    failSpawn = true;
    const both = await assertRejects(
      () => mgr.start("work"),
      Error,
      "synthetic spawn failure",
    );
    assert(both.message.includes("沒有啟動"), both.message);
    assert(both.message.includes("profile 清單也存不進磁碟"), both.message);
    assert(both.message.includes("它可能不會啟動"), both.message);
    failSpawn = false;
    await Deno.remove(`${base}/profiles.json`);
    await mgr.add("home");
    assertEquals((await readRegistry(base)).map((r) => [r.name, r.enabled]), [
      ["work", true],
      ["home", true],
    ]);
  } finally {
    mgr.close();
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test({
  name:
    "a purge that cannot delete the dir while the registry write fails reports both",
  ignore: Deno.uid() === 0,
}, async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-purge-dir-list-" });
  const dir = `${base}/profiles/work`;
  const { spawner } = fakeSpawner();
  const mgr = new ProfileManager({
    baseStateDir: base,
    spawner,
    log: () => {},
  });
  try {
    await mgr.add("work");
    await Deno.writeTextFile(`${dir}/storage.json`, "{}");
    await Deno.chmod(dir, 0o500);
    await Deno.remove(`${base}/profiles.json`);
    await Deno.mkdir(`${base}/profiles.json`);
    const err = await assertRejects(() => mgr.remove("work", true), Error);
    assert(err.message.includes("資料未能完全刪除"), err.message);
    assert(err.message.includes("profile 清單也存不進磁碟"), err.message);
    assert(
      err.message.includes("重新啟動 daemon，它可能會回到清單"),
      err.message,
    );
    assertEquals(await exists(`${dir}/storage.json`), true);
  } finally {
    mgr.close();
    await Deno.chmod(dir, 0o700).catch(() => {});
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("a purge whose daemon did not exit deletes the old data when the name is added back", async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-purge-stuck-" });
  const stuck = lingeringSpawner([]);
  let spawned = 0;
  let finishOld!: () => void;
  const mgr = new ProfileManager({
    baseStateDir: base,
    spawner: (name, dir) => {
      spawned++;
      const proc = stuck.spawner(name, dir);
      if (spawned === 1) {
        // Stands in for a child stuck past SIGKILL that exits much later.
        const exit = Promise.withResolvers<
          { code: number; success: boolean }
        >();
        finishOld = () => exit.resolve({ code: 137, success: false });
        return { ...proc, status: exit.promise };
      }
      return proc;
    },
    log: () => {},
    stopGraceMs: 20,
  });
  try {
    await mgr.add("work");
    const dir = `${base}/profiles/work`;
    await Deno.writeTextFile(`${dir}/storage.json`, "synthetic");
    await assertRejects(() => mgr.remove("work", true), Error, "沒有結束");
    assertEquals(await exists(`${dir}/storage.json`), true);
    finishOld();
    await new Promise((r) => setTimeout(r, 0));
    // The old daemon is gone; the purge it blocked runs before the new
    // profile starts, so the new one cannot resume the old login.
    await mgr.add("work");
    assertEquals(await exists(`${dir}/storage.json`), false);
    assertEquals(spawned, 2);
  } finally {
    mgr.close();
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("after close() a profile can no longer be removed, started or stopped", async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-closed-" });
  const lingering = lingeringSpawner(["SIGTERM"]);
  const mgr = new ProfileManager({
    baseStateDir: base,
    spawner: lingering.spawner,
    log: () => {},
    stopGraceMs: 20,
  });
  try {
    await mgr.add("work");
    // Daemon shutdown: the child still writes for 50 ms after its SIGTERM.
    mgr.close();
    await assertRejects(() => mgr.remove("work", true), Error, "stopped");
    await assertRejects(() => mgr.start("work"), Error, "stopped");
    await assertRejects(() => mgr.stop("work"), Error, "stopped");
    await Promise.all(lingering.exits);
    assertEquals(await exists(`${base}/profiles/work/state.json`), true);
  } finally {
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("a stop does not wait for its child", async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-stop-nowait-" });
  const killable = lingeringSpawner(["SIGKILL"]);
  const mgr = new ProfileManager({
    baseStateDir: base,
    spawner: killable.spawner,
    log: () => {},
    stopGraceMs: 500,
  });
  try {
    await mgr.add("work");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const first = await Promise.race([
      mgr.stop("work").then(() => "stopped"),
      new Promise((r) => timer = setTimeout(() => r("waited"), 250)),
    ]);
    clearTimeout(timer);
    // Waiting would take the 500 ms grace period; the margin is for the
    // registry write stop() does wait for.
    assertEquals(first, "stopped");
    assertEquals(killable.signals, ["SIGTERM"]);
  } finally {
    mgr.close();
    await Promise.all(killable.exits);
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test({
  name:
    "a purge that cannot delete the profile dir rejects, over the socket too",
  ignore: Deno.uid() === 0,
}, async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-purge-fail-" });
  const { spawner } = fakeSpawner();
  const mgr = new ProfileManager({
    baseStateDir: base,
    spawner,
    log: () => {},
  });
  try {
    await mgr.add("work");
    await Deno.writeTextFile(`${base}/profiles/work/state.json`, "{}");
    // Entries of a read-only directory cannot be unlinked (except by root).
    await Deno.chmod(`${base}/profiles/work`, 0o500);
    const reply = await handleProfileCommand(
      { cmd: "profilesRemove", name: "work", purge: true },
      mgr,
    );
    assertEquals(reply?.ok, false);
    assert(
      String(reply?.error).includes(`${base}/profiles/work`),
      JSON.stringify(reply),
    );
    assertEquals(mgr.stateDirOf("work"), null);
  } finally {
    mgr.close();
    await Deno.chmod(`${base}/profiles/work`, 0o700).catch(() => {});
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test({
  name:
    "adding a name back after a failed purge finishes that purge first, or is refused",
  ignore: Deno.uid() === 0,
}, async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-purge-readd-" });
  const dir = `${base}/profiles/work`;
  const { spawned, spawner } = fakeSpawner();
  const mgr = new ProfileManager({
    baseStateDir: base,
    spawner,
    log: () => {},
  });
  try {
    await mgr.add("work");
    await Deno.writeTextFile(`${dir}/storage.json`, "{}");
    await Deno.chmod(dir, 0o500);
    await assertRejects(() => mgr.remove("work", true), Error, "已移除，但");
    // The old session keys are still there: the new profile must not get them.
    await assertRejects(() => mgr.add("work"), Error, "無法重新建立");
    assertEquals(mgr.stateDirOf("work"), null);
    assertEquals(spawned.length, 1);
    await Deno.chmod(dir, 0o700);
    // While one add() deletes the old directory, a second waits its turn.
    const adds = await Promise.allSettled([mgr.add("work"), mgr.add("work")]);
    assertEquals(adds.map((r) => r.status), ["fulfilled", "rejected"]);
    assertEquals(await exists(`${dir}/storage.json`), false);
    assertEquals(spawned.length, 2);
  } finally {
    mgr.close();
    await Deno.chmod(dir, 0o700).catch(() => {});
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("web gateway exposes /api/profiles and isolates /p/<name>/api/{file,upload}", async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-web-profiles-" });
  await Deno.mkdir(`${base}/media`, { recursive: true });
  await Deno.writeTextFile(`${base}/storage.json`, '{"secret":"default"}');
  const { spawner } = fakeSpawner();
  const mgr = new ProfileManager({
    baseStateDir: base,
    spawner,
    log: () => {},
  });
  const key = "test-key-0123456789abcdef";
  const addr = "100.64.0.1:3440";
  const web = await createWeb({
    addr,
    key,
    stateDir: base,
    profiles: mgr,
    log: () => {},
  });
  try {
    const origin = `http://${addr}`;
    const signin = await web.handle(
      new Request(`${origin}/api/signin`, {
        method: "POST",
        headers: {
          host: addr,
          origin,
          "content-type": "application/json",
        },
        body: JSON.stringify({ key }),
      }),
    );
    assertEquals(signin.status, 204);
    const cookie = (signin.headers.get("set-cookie") ?? "").split(";")[0];

    const authed = (path: string, init: RequestInit = {}) =>
      new Request(`${origin}${path}`, {
        ...init,
        headers: {
          host: addr,
          origin,
          cookie,
          ...(init.headers ?? {}),
        },
      });

    // Add profile via POST /api/profiles
    const createRes = await web.handle(
      authed("/api/profiles", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "agent1" }),
      }),
    );
    assertEquals(createRes.status, 201);

    // List profiles
    const listRes = await web.handle(authed("/api/profiles"));
    assertEquals(listRes.status, 200);
    const listJson = await listRes.json();
    assertEquals(
      listJson.profiles.map((p: { name: string }) => p.name),
      ["default", "agent1"],
    );

    // Profile QR isolation: agent1's QR is served under /p/agent1/api/file, not under default /api/file
    const agentDir = `${base}/profiles/agent1`;
    await Deno.mkdir(`${agentDir}/media`, { recursive: true });
    const pngHead = new Uint8Array([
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
      0,
    ]);
    const agentQr = `${agentDir}/qr-123.png`;
    await Deno.writeFile(agentQr, pngHead);

    const agentFileRes = await web.handle(
      authed(`/p/agent1/api/file?path=${encodeURIComponent(agentQr)}`),
    );
    assertEquals(agentFileRes.status, 200);
    await agentFileRes.body?.cancel();

    // Default /api/file cannot read agent1's QR (it's outside default media/ and not default root)
    const crossRes = await web.handle(
      authed(`/api/file?path=${encodeURIComponent(agentQr)}`),
    );
    assertEquals(crossRes.status, 404);

    // Profile upload stores under agent1/media/web-uploads
    const uploadRes = await web.handle(
      authed("/p/agent1/api/upload?name=pic.png", {
        method: "POST",
        body: pngHead,
      }),
    );
    assertEquals(uploadRes.status, 200);
    const uploaded = await uploadRes.json();
    assert(
      String(uploaded.path).includes("/profiles/agent1/media/web-uploads/"),
    );

    // Delete profile
    const delRes = await web.handle(
      authed("/api/profiles/agent1", { method: "DELETE" }),
    );
    assertEquals(delRes.status, 204);
    assertEquals(
      (await web.handle(authed("/p/agent1/api/file?path=/x"))).status,
      404,
    );
  } finally {
    web.close();
    mgr.close();
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("the web API maps the profile manager's own errors to status codes", async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-web-profile-errors-" });
  await Deno.mkdir(`${base}/media`, { recursive: true });
  // "keys" and "late" exit at once; every other child is stuck past SIGKILL.
  const stuck = lingeringSpawner([]);
  const fake = fakeSpawner();
  let failSpawn = false;
  const mgr = new ProfileManager({
    baseStateDir: base,
    spawner: (name, dir) => {
      if (failSpawn) throw new Error("synthetic spawn failure");
      return name === "keys" || name === "late"
        ? fake.spawner(name, dir)
        : stuck.spawner(name, dir);
    },
    log: () => {},
    stopGraceMs: 20,
  });
  const key = "test-key-0123456789abcdef";
  const addr = "100.64.0.1:3440";
  const web = await createWeb({
    addr,
    key,
    stateDir: base,
    profiles: mgr,
    log: () => {},
  });
  try {
    const origin = `http://${addr}`;
    const signin = await web.handle(
      new Request(`${origin}/api/signin`, {
        method: "POST",
        headers: { host: addr, origin, "content-type": "application/json" },
        body: JSON.stringify({ key }),
      }),
    );
    const cookie = (signin.headers.get("set-cookie") ?? "").split(";")[0];
    const call = async (method: string, path: string, name?: string) => {
      const res = await web.handle(
        new Request(`${origin}${path}`, {
          method,
          headers: {
            host: addr,
            origin,
            cookie,
            ...(name ? { "content-type": "application/json" } : {}),
          },
          body: name ? JSON.stringify({ name }) : undefined,
        }),
      );
      await res.body?.cancel();
      return res.status;
    };
    assertEquals(await call("POST", "/api/profiles", "work"), 201);
    assertEquals(await call("POST", "/api/profiles", "work"), 409, "taken");
    assertEquals(await call("POST", "/api/profiles", "default"), 400);
    assertEquals(await call("POST", "/api/profiles/nope/stop"), 404);
    assertEquals(await call("DELETE", "/api/profiles/nope"), 404);
    // Its daemon does not exit: removed from the list, data left on disk.
    assertEquals(await call("DELETE", "/api/profiles/work?purge=1"), 500);
    assertEquals(await call("POST", "/api/profiles", "work"), 409, "removing");
    assertEquals(await call("POST", "/api/profiles", "home"), 201);
    assertEquals(await call("POST", "/api/profiles/home/stop"), 204);
    assertEquals(await call("POST", "/api/profiles/home/start"), 409);
    if (Deno.uid() !== 0) {
      assertEquals(await call("POST", "/api/profiles", "keys"), 201);
      await Deno.writeTextFile(`${base}/profiles/keys/storage.json`, "{}");
      await Deno.chmod(`${base}/profiles/keys`, 0o500);
      assertEquals(await call("DELETE", "/api/profiles/keys?purge=1"), 500);
      assertEquals(await call("POST", "/api/profiles", "keys"), 500);
      await Deno.chmod(`${base}/profiles/keys`, 0o700);
    }
    // The stop and the removal took effect; only the list on disk is stale.
    assertEquals(await call("POST", "/api/profiles", "list"), 201);
    await Deno.remove(`${base}/profiles.json`);
    await Deno.mkdir(`${base}/profiles.json`);
    assertEquals(await call("POST", "/api/profiles", "late"), 500);
    assertEquals(await call("POST", "/api/profiles/list/stop"), 500);
    assertEquals(await call("DELETE", "/api/profiles/list"), 500);
    await Deno.remove(`${base}/profiles.json`);
    assertEquals(await call("POST", "/api/profiles", "late"), 201);
    assertEquals(await call("POST", "/api/profiles/late/stop"), 204);
    await Deno.remove(`${base}/profiles.json`);
    await Deno.mkdir(`${base}/profiles.json`);
    assertEquals(await call("POST", "/api/profiles/late/start"), 500);
    await Deno.remove(`${base}/profiles.json`);
    assertEquals(await call("POST", "/api/profiles/late/stop"), 204);
    await Deno.remove(`${base}/profiles.json`);
    await Deno.mkdir(`${base}/profiles.json`);
    failSpawn = true;
    assertEquals(await call("POST", "/api/profiles/late/start"), 500);
    failSpawn = false;
    await Deno.remove(`${base}/profiles.json`);
    // The daemon is shutting down; the web API still serves for a moment.
    mgr.close();
    assertEquals(await call("POST", "/api/profiles", "spare"), 503);
    assertEquals(await call("POST", "/api/profiles/home/start"), 503);
    assertEquals(await call("POST", "/api/profiles/home/stop"), 503);
    assertEquals(await call("DELETE", "/api/profiles/home"), 503);
  } finally {
    web.close();
    mgr.close();
    await Deno.chmod(`${base}/profiles/keys`, 0o700).catch(() => {});
    await Deno.remove(base, { recursive: true });
  }
});

// Holds the next registry write at its mkdir and fails its rename; every
// later write lands.
function holdAndFailNextRegistryWrite(base: string) {
  const target = `${base}/profiles.json`;
  const fs: { mkdir: typeof Deno.mkdir; rename: typeof Deno.rename } = Deno;
  const realMkdir = fs.mkdir;
  const realRename = fs.rename;
  const atMkdir = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let held = false;
  let failed = false;
  fs.mkdir = (path, options) => {
    if (path !== base || held) return realMkdir(path, options);
    held = true;
    atMkdir.resolve();
    return gate.promise.then(() => realMkdir(path, options));
  };
  fs.rename = (from, to) => {
    if (to !== target || failed) return realRename(from, to);
    failed = true;
    return Promise.reject(new Error("synthetic rename failure"));
  };
  return {
    atMkdir: atMkdir.promise,
    release: () => gate.resolve(),
    restore: () => {
      gate.resolve();
      fs.mkdir = realMkdir;
      fs.rename = realRename;
    },
  };
}

Deno.test("a start whose registry write fails while a stop or removal overtakes it says it did not start", async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-start-overtaken-" });
  await Deno.mkdir(`${base}/media`, { recursive: true });
  const { spawned, spawner } = fakeSpawner();
  const mgr = new ProfileManager({
    baseStateDir: base,
    spawner,
    log: () => {},
  });
  const key = "test-key-0123456789abcdef";
  const addr = "100.64.0.1:3440";
  const web = await createWeb({
    addr,
    key,
    stateDir: base,
    profiles: mgr,
    log: () => {},
  });
  let hold: ReturnType<typeof holdAndFailNextRegistryWrite> | null = null;
  try {
    const origin = `http://${addr}`;
    const signin = await web.handle(
      new Request(`${origin}/api/signin`, {
        method: "POST",
        headers: { host: addr, origin, "content-type": "application/json" },
        body: JSON.stringify({ key }),
      }),
    );
    const cookie = (signin.headers.get("set-cookie") ?? "").split(";")[0];
    const call = async (method: string, path: string) => {
      const res = await web.handle(
        new Request(`${origin}${path}`, {
          method,
          headers: { host: addr, origin, cookie },
        }),
      );
      return { status: res.status, text: await res.text() };
    };
    await mgr.add("work");
    await mgr.add("home");
    await mgr.stop("work");
    await mgr.stop("home");
    const before = spawned.length;

    hold = holdAndFailNextRegistryWrite(base);
    const starting = call("POST", "/api/profiles/work/start");
    await hold.atMkdir;
    const stopping = call("POST", "/api/profiles/work/stop");
    hold.release();
    const started = await starting;
    assertEquals((await stopping).status, 204);
    assertEquals(started.status, 500, started.text);
    assert(started.text.includes("沒有啟動"), started.text);
    assert(started.text.includes("被停止"), started.text);
    assert(!started.text.includes("已啟動"), started.text);
    hold.restore();

    hold = holdAndFailNextRegistryWrite(base);
    const startingHome = call("POST", "/api/profiles/home/start");
    await hold.atMkdir;
    const removing = call("DELETE", "/api/profiles/home");
    hold.release();
    const startedHome = await startingHome;
    assertEquals((await removing).status, 204);
    assertEquals(startedHome.status, 500, startedHome.text);
    assert(startedHome.text.includes("沒有啟動"), startedHome.text);
    assert(startedHome.text.includes("被移除"), startedHome.text);
    assert(!startedHome.text.includes("已啟動"), startedHome.text);
    hold.restore();

    assertEquals(spawned.length, before);
    assertEquals((await readRegistry(base)).map((r) => [r.name, r.enabled]), [
      ["work", false],
    ]);

    hold = holdAndFailNextRegistryWrite(base);
    const startingClosed = call("POST", "/api/profiles/work/start");
    await hold.atMkdir;
    mgr.close();
    hold.release();
    const closedStart = await startingClosed;
    assertEquals(closedStart.status, 503, closedStart.text);
    assert(closedStart.text.includes("沒有啟動"), closedStart.text);
    assertEquals(spawned.length, before);
  } finally {
    hold?.restore();
    web.close();
    mgr.close();
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("an add whose registry write fails releases what the add exposed through the removal hook", async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-add-rollback-" });
  const { spawned, spawner } = fakeSpawner();
  const removed: string[] = [];
  const mgr = new ProfileManager({
    baseStateDir: base,
    spawner,
    onRemoved: (name) => removed.push(name),
    log: () => {},
  });
  const hold = holdAndFailNextRegistryWrite(base);
  try {
    const adding = mgr.add("work");
    await hold.atMkdir;
    const exposed = mgr.stateDirOf("work");
    hold.release();
    await assertRejects(() => adding, Error, "沒有建立");
    assertEquals(exposed, profileStateDir(base, "work"));
    assertEquals(mgr.stateDirOf("work"), null);
    assertEquals(removed, ["work"]);
    assertEquals(spawned.length, 0);
    hold.restore();

    const again = holdAndFailNextRegistryWrite(base);
    try {
      const addingHome = mgr.add("home");
      await again.atMkdir;
      const removing = mgr.remove("home");
      again.release();
      await assertRejects(() => addingHome, Error, "沒有建立");
      await removing;
      assertEquals(removed, ["work", "home"]);
    } finally {
      again.restore();
    }
  } finally {
    hold.restore();
    mgr.close();
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("ProfileManager.notifyResume forwards SIGUSR1 only to active running children", async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-notify-resume-" });
  const sigs = new Map<string, Array<Deno.Signal | undefined>>();
  const mgr = new ProfileManager({
    baseStateDir: base,
    spawner: (name) => {
      const list: Array<Deno.Signal | undefined> = [];
      sigs.set(name, list);
      const exit = Promise.withResolvers<{ code: number; success: boolean }>();
      return {
        status: exit.promise,
        kill(signal?: Deno.Signal) {
          list.push(signal);
          if (signal === "SIGTERM" || signal === "SIGKILL") {
            exit.resolve({ code: 0, success: true });
          }
        },
      };
    },
    log: () => {},
  });
  try {
    await mgr.add("work");
    await mgr.add("paused");
    await mgr.stop("paused");
    assertEquals(mgr.notifyResume(), 1);
    assertEquals(sigs.get("work"), ["SIGUSR1"]);
    assertEquals(sigs.get("paused"), ["SIGTERM"]);
  } finally {
    mgr.close();
    await Deno.remove(base, { recursive: true });
  }
});
