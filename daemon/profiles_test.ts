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

Deno.test("the web API answers a name still being removed or stopping with 409 and a purge that left data with 500", async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-web-profile-errors-" });
  await Deno.mkdir(`${base}/media`, { recursive: true });
  const key = "test-key-0123456789abcdef";
  const addr = "100.64.0.1:3440";
  const web = await createWeb({
    addr,
    key,
    stateDir: base,
    profiles: {
      stateDirOf: () => null,
      list: () => Promise.resolve([]),
      add: (name) =>
        Promise.reject(new Error(`Profile "${name}" 正在移除，請稍後再試`)),
      start: (name) =>
        Promise.reject(
          new Error(`Profile "${name}" 的舊 daemon 還沒結束，請稍後再試`),
        ),
      remove: (name) =>
        Promise.reject(
          new Error(
            `Profile "${name}" 已移除，但它的 daemon 沒有結束，資料未刪除：x`,
          ),
        ),
    },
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
    const authed = (path: string, init: RequestInit) =>
      new Request(`${origin}${path}`, {
        ...init,
        headers: { host: addr, origin, cookie, ...(init.headers ?? {}) },
      });
    const add = await web.handle(
      authed("/api/profiles", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "work" }),
      }),
    );
    assertEquals(add.status, 409);
    await add.body?.cancel();
    const del = await web.handle(
      authed("/api/profiles/work?purge=1", { method: "DELETE" }),
    );
    assertEquals(del.status, 500);
    await del.body?.cancel();
    const start = await web.handle(
      authed("/api/profiles/work/start", { method: "POST" }),
    );
    assertEquals(start.status, 409);
    await start.body?.cancel();
  } finally {
    web.close();
    await Deno.remove(base, { recursive: true });
  }
});
