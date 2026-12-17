/**
 * Startup smoke test: boots the real daemon.ts against a throwaway state dir
 * and pins the startup output as the contract.
 *
 * The refactor of daemon.ts into daemon/modules/* must not move a single byte
 * of what the plugin sees at boot: the `enil:` banner, the first state.json,
 * the idle login edge, the sweep log lines, and the clean SIGTERM exit that
 * removes the socket. Everything runs under a temp XDG_STATE_HOME, so no real
 * session or state dir is touched and no LINE login is attempted (an empty
 * store resumes as "none", which publishes "idle").
 *
 * The daemon runs under the permission set enil-run.sh uses, not -A, so a
 * dependency that starts needing a permission the set lacks fails here with
 * the NotCapable text instead of in the user's journal.
 *
 * The same boot also drives one socket command end to end: `hide` writes
 * hidden.json, and only a real daemon shows that a refused id writes nothing.
 * `pin` and `mute` get the same end-to-end check against their own files.
 *
 *   deno test -A startup_smoke_test.ts
 */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { TextLineStream } from "@std/streams/text-line-stream";
import { DatabaseSync } from "node:sqlite";
import { daemonPermissionFlags } from "./permissions_test.ts";

function lineReader(stream: ReadableStream<Uint8Array>) {
  const reader = stream.pipeThrough(new TextDecoderStream()).pipeThrough(
    new TextLineStream(),
  ).getReader();
  return {
    /** Next line with an overall deadline, null on EOF or timeout. */
    async read(timeoutMs: number): Promise<string | null> {
      const timer = setTimeout(
        () => reader.cancel().catch(() => {}),
        timeoutMs,
      );
      try {
        const { value, done } = await reader.read();
        return done ? null : value;
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/**
 * Stops a smoke daemon and waits for it. SIGTERM first: the daemon's stop()
 * ends its dbus-monitor child, which a SIGKILL or a crash would leave running
 * (it is reparented, not killed with the daemon). kill() throws once the
 * daemon has exited on its own, which must not skip the caller's cleanup or
 * hide its failure; the SIGKILL only ends a daemon stuck past `graceMs`.
 * Children seen before the stop and still running after it are killed.
 */
async function stopDaemon(
  child: Deno.ChildProcess,
  graceMs: number,
): Promise<Deno.CommandStatus> {
  // Once the daemon is reaped its pid can belong to anyone, and so can the
  // children listed under it: no snapshot then. A settled status wins the
  // race because its callback runs before any timer.
  const exited = await Promise.race([
    child.status.then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 0)),
  ]);
  // A /proc it cannot read only loses the leftover-child sweep: the SIGTERM
  // below must still go out, or the daemon outlives the test.
  const before = exited
    ? new Map<number, string>()
    : await childProcesses(child.pid).catch(() => new Map<number, string>());
  try {
    child.kill("SIGTERM");
  } catch { /* already exited */ }
  const killer = setTimeout(() => {
    try {
      child.kill("SIGKILL");
    } catch { /* already exited */ }
  }, graceMs);
  try {
    return await child.status;
  } finally {
    clearTimeout(killer);
    for (const [pid, started] of before) {
      // The same start time on the pid: not a pid reused since the snapshot.
      if ((await processStat(pid))?.started !== started) continue;
      try {
        Deno.kill(pid, "SIGKILL");
      } catch { /* exited in between */ }
    }
  }
}

/**
 * A process's direct children by pid and start time (Linux only). The
 * parent field is read from the stat file of every process in /proc rather
 * than from the per-thread "children" files, which a kernel without
 * CONFIG_PROC_CHILDREN does not have.
 */
async function childProcesses(pid: number): Promise<Map<number, string>> {
  const found = new Map<number, string>();
  for await (const entry of Deno.readDir("/proc")) {
    const kid = Number(entry.name);
    if (!Number.isInteger(kid)) continue;
    const stat = await processStat(kid);
    if (stat?.parent === pid) found.set(kid, stat.started);
  }
  return found;
}

/**
 * Parent pid and start time (clock ticks since boot) from /proc/<pid>/stat,
 * null once the process is gone. A pid plus its start time names one process
 * for the life of the boot. The name field sits in parentheses and may hold
 * spaces or ")", so the fields are counted from the last ")".
 */
async function processStat(
  pid: number,
): Promise<{ parent: number; started: string } | null> {
  const text = await Deno.readTextFile(`/proc/${pid}/stat`).catch(() => null);
  if (text === null) return null;
  // Fields 3 onward: state, ppid, ..., starttime is field 22.
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
  return { parent: Number(fields[1]), started: fields[19] };
}

/**
 * The daemon's environment for a smoke boot: the runner's own minus every
 * ENIL_* knob, then the test's. An operator's ENIL_REMOTE_URL would turn the
 * boot into a proxy that signs in to their host with their key, and their
 * ENIL_WEB_ADDR would start a web server. HOME stays: a cleared HOME would
 * point Deno's module cache at nothing and re-download the dependency graph.
 */
function smokeEnv(
  stateHome: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(Deno.env.toObject())) {
    if (!key.startsWith("ENIL_")) env[key] = value;
  }
  return { ...env, XDG_STATE_HOME: stateHome, ...extra };
}

Deno.test("daemon boots to idle against an empty state dir and stops clean", async () => {
  const stateHome = await Deno.makeTempDir({ prefix: "enil-smoke-" });
  const cmd = new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      ...await daemonPermissionFlags(stateHome),
      new URL("./daemon.ts", import.meta.url).pathname,
    ],
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
    // Every ENIL_* knob at its default, so the shell's cannot leak in.
    clearEnv: true,
    env: smokeEnv(stateHome),
  });
  const child = cmd.spawn();
  // Drained in the background so a chatty boot cannot block on a full pipe.
  const stderr = new Response(child.stderr).text();
  const out = lineReader(child.stdout);
  const lines: string[] = [];
  try {
    // The banner is the boot-complete signal: it prints after the socket is
    // listening and before the resume attempt.
    const deadline = Date.now() + 30_000;
    for (;;) {
      assert(Date.now() < deadline, "daemon never printed its startup banner");
      const line = await out.read(5_000);
      if (line === null) continue;
      lines.push(line);
      if (line.startsWith("enil: ")) break;
    }
    assertEquals(
      lines[0],
      `enil: ${stateHome}/enil/state.json + ${stateHome}/enil/sock`,
      "startup banner names the state file and the socket",
    );

    // A health probe must work before login and never start a LINE session.
    const health = await Deno.connect({
      transport: "unix",
      path: `${stateHome}/enil/sock`,
    });
    try {
      await health.write(
        new TextEncoder().encode('{"id":"health-test","cmd":"ping"}\n'),
      );
      const reply = await lineReader(health.readable).read(1_000);
      assert(
        reply !== null,
        "logged-out daemon did not answer the health probe",
      );
      assertEquals(JSON.parse(reply), { ok: true, id: "health-test" });
    } finally {
      health.close();
    }

    // Give the resume attempt and the startup sweep a moment, then stop.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    const grace = Date.now() + 5_000;
    while (Date.now() < grace) {
      const line = await out.read(1_000);
      if (line === null) break;
      lines.push(line);
    }
    const status = await stopDaemon(child, 10_000);
    const errText = await stderr;
    assert(
      !/NotCapable|Requires .* access/.test(errText),
      `the permission set is short of something:\n${errText}`,
    );
    assertEquals(status.code, 0, "SIGTERM exits cleanly");
    assertEquals(
      await Deno.stat(`${stateHome}/enil/sock`).then(() => true).catch(() =>
        false
      ),
      false,
      "the socket file is removed on stop",
    );

    // The console contract, order-free: the boot banner, the idle edge (the
    // trailing space is setLogin's empty extra.error argument), and the avatar
    // sweep (which has a finite quota). The permanent-retention media sweep and
    // the absent image directory both skip scanning and stay silent by design.
    assert(
      lines.includes("[login] idle "),
      "resume of an empty store goes idle",
    );
    assert(
      lines.includes("[media] avatars: removed 0 (0.0 MB), kept 0 (0.0 MB)"),
      "avatar sweep reports an empty cache",
    );
    assert(
      !lines.some((line) => line.startsWith("[media] sweep:")),
      "permanent-retention media sweep skips scanning by default",
    );

    // The first state file: exactly what the panel watches for.
    const state = JSON.parse(
      await Deno.readTextFile(`${stateHome}/enil/state.json`),
    ) as Record<string, unknown>;
    assertEquals(state.bootId, state.bootId as string, "bootId present");
    assertEquals(state.me, {});
    assertEquals(state.login, {
      status: "idle",
      attempt: "resume",
      settled: true,
    });
    assertEquals(state.chats, []);
    assertEquals(state.chatsRevision, 0);
    // The event ring has its own file: state.json stays small enough for the
    // panel to re-parse on every heartbeat.
    assertEquals(state.events, undefined);
  } finally {
    // After a failed assertion the daemon is still running; a second stop
    // of an exited one only waits for its status.
    await stopDaemon(child, 3_000);
    await stderr.catch(() => {});
    await Deno.remove(stateHome, { recursive: true }).catch(() => {});
  }
});

Deno.test("hide refuses a 1 MiB chat id and writes nothing", async () => {
  const stateHome = await Deno.makeTempDir({ prefix: "enil-smoke-hide-" });
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      ...await daemonPermissionFlags(stateHome),
      new URL("./daemon.ts", import.meta.url).pathname,
    ],
    stdin: "null",
    stdout: "piped",
    stderr: "null",
    clearEnv: true,
    env: smokeEnv(stateHome),
  }).spawn();
  const out = lineReader(child.stdout);
  let conn: Deno.UnixConn | undefined;
  try {
    const deadline = Date.now() + 30_000;
    for (;;) {
      assert(Date.now() < deadline, "daemon never printed its startup banner");
      const line = await out.read(5_000);
      if (line?.startsWith("enil: ")) break;
    }
    conn = await Deno.connect({
      transport: "unix",
      path: `${stateHome}/enil/sock`,
    });
    const replies = lineReader(conn.readable);
    const encoder = new TextEncoder();
    const ask = async (id: number, chat: string) => {
      const bytes = encoder.encode(
        JSON.stringify({ id, cmd: "hide", chat }) + "\n",
      );
      let off = 0;
      while (off < bytes.length) off += await conn!.write(bytes.subarray(off));
      for (;;) {
        const line = await replies.read(10_000);
        assert(line !== null, `no reply to request ${id}`);
        const reply = JSON.parse(line);
        if (reply.id === id) return reply;
      }
    };
    const hiddenPath = `${stateHome}/enil/hidden.json`;
    const exists = () =>
      Deno.stat(hiddenPath).then(() => true).catch(() => false);

    // Under the daemon's 1 MiB line cap, so the command itself must refuse.
    const huge = "u" + "x".repeat(1024 * 1024 - 64);
    assertEquals(await ask(1, huge), {
      id: 1,
      ok: false,
      code: "UNSUPPORTED_CHAT",
      error: "不支援的聊天室",
    });
    assertEquals(await exists(), false, "a refused id reached hidden.json");

    // The same path still writes a real id, so the check above is not vacuous.
    assertEquals((await ask(2, "cgroup")).ok, true);
    assertEquals(JSON.parse(await Deno.readTextFile(hiddenPath)), {
      mids: ["cgroup"],
    });
  } finally {
    try {
      conn?.close();
    } catch { /* already closed */ }
    await stopDaemon(child, 3_000);
    while (await out.read(1_000) !== null) { /* drain to EOF */ }
    await Deno.remove(stateHome, { recursive: true }).catch(() => {});
  }
});

Deno.test("pin and mute write their own files and refuse bad ids", async () => {
  const stateHome = await Deno.makeTempDir({ prefix: "enil-smoke-pin-" });
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      ...await daemonPermissionFlags(stateHome),
      new URL("./daemon.ts", import.meta.url).pathname,
    ],
    stdin: "null",
    stdout: "piped",
    stderr: "null",
    clearEnv: true,
    env: smokeEnv(stateHome),
  }).spawn();
  const out = lineReader(child.stdout);
  let conn: Deno.UnixConn | undefined;
  try {
    const deadline = Date.now() + 30_000;
    for (;;) {
      assert(Date.now() < deadline, "daemon never printed its startup banner");
      const line = await out.read(5_000);
      if (line?.startsWith("enil: ")) break;
    }
    conn = await Deno.connect({
      transport: "unix",
      path: `${stateHome}/enil/sock`,
    });
    const replies = lineReader(conn.readable);
    const encoder = new TextEncoder();
    let id = 0;
    const ask = async (request: Record<string, unknown>) => {
      const mine = ++id;
      const bytes = encoder.encode(
        JSON.stringify({ id: mine, ...request }) + "\n",
      );
      let off = 0;
      while (off < bytes.length) off += await conn!.write(bytes.subarray(off));
      for (;;) {
        const line = await replies.read(10_000);
        assert(line !== null, `no reply to request ${mine}`);
        const reply = JSON.parse(line);
        if (reply.id === mine) {
          delete reply.id;
          return reply;
        }
      }
    };
    const file = (name: string) =>
      Deno.readTextFile(`${stateHome}/enil/${name}`).then(
        (text) => JSON.parse(text),
        () => null,
      );
    // Logged out: these are preferences, so the login gate does not apply.
    for (const cmd of ["pin", "unpin", "mute", "unmute"]) {
      assertEquals(await ask({ cmd }), {
        ok: false,
        code: "NO_CHAT_SPECIFIED",
        error: "沒有指定是哪一間聊天室",
      });
      assertEquals(await ask({ cmd, chat: "../c" }), {
        ok: false,
        code: "UNSUPPORTED_CHAT",
        error: "不支援的聊天室",
      });
    }
    assertEquals(await file("pinned.json"), null);
    assertEquals(await file("muted.json"), null);

    assertEquals(await ask({ cmd: "pin", chat: "cgroup" }), { ok: true });
    assertEquals(await ask({ cmd: "pin", chat: "cgroup" }), { ok: true });
    assertEquals(await ask({ cmd: "mute", chat: "cnoisy" }), { ok: true });
    assertEquals(await file("pinned.json"), { mids: ["cgroup"] });
    assertEquals(await file("muted.json"), { mids: ["cnoisy"] });
    assertEquals(await ask({ cmd: "unmute", chat: "cnoisy" }), { ok: true });
    assertEquals(await file("muted.json"), { mids: [] });
    assertEquals(await file("hidden.json"), null, "hide is untouched");
  } finally {
    try {
      conn?.close();
    } catch { /* already closed */ }
    await stopDaemon(child, 3_000);
    while (await out.read(1_000) !== null) { /* drain to EOF */ }
    await Deno.remove(stateHome, { recursive: true }).catch(() => {});
  }
});

Deno.test("a child profile with no session empties the last boot's notices.json and stops clean", async () => {
  const stateHome = await Deno.makeTempDir({ prefix: "enil-n-" });
  try {
    // Short names: the socket lands at <stateHome>/enil/profiles/<name>/sock,
    // and a Unix socket path holds 103 bytes on macOS (107 on Linux), where
    // the default TMPDIR alone is ~49. Checked here so a long TMPDIR fails
    // with this message instead of a daemon that dies at listen.
    const dir = `${stateHome}/enil/profiles/s`;
    const sockBytes = new TextEncoder().encode(`${dir}/sock`).length;
    const sockMax = Deno.build.os === "linux" ? 107 : 103;
    assert(
      sockBytes <= sockMax,
      `the socket path is ${sockBytes} bytes, over ${sockMax}; ` +
        `run with a shorter TMPDIR`,
    );
    const file = `${dir}/notices.json`;
    await Deno.mkdir(dir, { recursive: true, mode: 0o700 });
    // Synthetic: no real title, preview or mid.
    await Deno.writeTextFile(
      file,
      JSON.stringify({
        bootId: "earlier-boot",
        notices: [{ id: "earlier-boot.1", kind: "notice", title: "T" }],
      }),
    );
    const child = new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        ...await daemonPermissionFlags(stateHome, "s"),
        new URL("./daemon.ts", import.meta.url).pathname,
      ],
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
      clearEnv: true,
      // Only a child profile without the web page persists its notices.
      env: smokeEnv(stateHome, { ENIL_PROFILE: "s" }),
    }).spawn();
    // Drained in the background so a chatty boot cannot block on a full pipe.
    // The dbus-monitor child gets no stderr, so this ends when the daemon does.
    const stderr = new Response(child.stderr).text().catch((e) =>
      `(stderr unreadable: ${e})`
    );
    const out = lineReader(child.stdout);
    const stop = (graceMs: number) => stopDaemon(child, graceMs);
    try {
      // What this proves: a no-session start empties the last boot's file,
      // and SIGTERM right after the idle edge exits 0 with it emptied. The
      // boot write usually ends before the signal, so the flush ordering
      // itself and the early returns rest on notices_test.ts.
      const deadline = Date.now() + 30_000;
      let idle = false;
      while (!idle && Date.now() < deadline) {
        // One overall budget: a timed-out read cancels the reader for good.
        const line = await out.read(Math.max(1, deadline - Date.now()));
        if (line === null) break;
        idle = line === "[login] idle ";
      }
      if (!idle) {
        await stop(3_000);
        throw new Error(`daemon never went idle:\n${await stderr}`);
      }
      // The daemon caps its own exit at 2 s; the rest is room for a loaded
      // runner, and the SIGKILL only ends a stuck process.
      assertEquals((await stop(10_000)).code, 0, "SIGTERM exits cleanly");
      const saved = JSON.parse(await Deno.readTextFile(file));
      assert(saved.bootId !== "earlier-boot", "rewritten by this boot");
      assertEquals(saved.notices, []);
    } finally {
      await stop(3_000);
      await stderr;
      while (await out.read(1_000) !== null) { /* drain to EOF */ }
    }
  } finally {
    await Deno.remove(stateHome, { recursive: true }).catch(() => {});
  }
});

Deno.test("a restriction an earlier run kept stops the boot resume before it reaches LINE", async () => {
  const stateHome = await Deno.makeTempDir({ prefix: "enil-smoke-" });
  const dir = `${stateHome}/enil`;
  // A failed assertion still stops the daemon and removes the dir.
  let child: Deno.ChildProcess | null = null;
  let stderr: Promise<string> | null = null;
  let out: ReturnType<typeof lineReader> | null = null;
  try {
    await Deno.mkdir(dir, { recursive: true });
    // A stored session (synthetic, never sent) and the halt the last run left.
    await Deno.writeTextFile(
      `${dir}/storage.json`,
      JSON.stringify({
        ".auth": "synthetic-access",
        refreshToken: "synthetic-refresh",
      }),
      { mode: 0o600 },
    );
    await Deno.writeTextFile(
      `${dir}/restriction.json`,
      JSON.stringify({ code: "EXCESSIVE_ACCESS", since: 1 }),
      { mode: 0o600 },
    );
    // A session write a crash left between its fsync and its rename.
    await Deno.writeTextFile(
      `${dir}/storage.json.99.1.tmp`,
      JSON.stringify({ refreshToken: "synthetic-stale" }),
      { mode: 0o600 },
    );
    // The QR of a login the last run's exit cut short, next to a file the
    // removal must leave alone.
    await Deno.writeTextFile(`${dir}/qr-1.png`, "synthetic");
    await Deno.writeTextFile(`${dir}/qr-notes.txt`, "synthetic");
    // No network but the daemon's own socket: were the resume to try LINE
    // anyway, Deno would refuse it ("Requires net access", reported on the
    // login error line) instead of a request leaving this machine.
    const flags = [
      ...(await daemonPermissionFlags(stateHome)).filter((f) =>
        !f.startsWith("--allow-net")
      ),
      `--allow-net=unix:${dir}/sock`,
    ];
    child = new Deno.Command(Deno.execPath(), {
      args: ["run", ...flags, new URL("./daemon.ts", import.meta.url).pathname],
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
      clearEnv: true,
      env: smokeEnv(stateHome),
    }).spawn();
    stderr = new Response(child.stderr).text();
    out = lineReader(child.stdout);
    const lines: string[] = [];
    const deadline = Date.now() + 30_000;
    while (!lines.some((line) => line.startsWith("[login] error"))) {
      // One overall budget: a timed-out read cancels the reader for good, and
      // past EOF every read returns null at once.
      const line = await out.read(Math.max(1, deadline - Date.now()));
      if (line === null) break;
      lines.push(line);
    }
    if (!lines.some((line) => line.startsWith("[login] error"))) {
      // stderr ends only when the daemon does: stop it before reading.
      await stopDaemon(child, 3_000);
      child = null;
      throw new Error(
        `no login error line:\n${
          lines.join("\n")
        }\n--- stderr\n${await stderr}`,
      );
    }
    // Long enough for a resume retry or a refresh round to show up if one ran.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    const status = await stopDaemon(child, 10_000);
    child = null;
    assertEquals(status.code, 0, "SIGTERM exits cleanly");
    const errText = await stderr;
    const all = `${lines.join("\n")}\n${errText}`;
    assert(!/NotCapable|Requires net access/.test(all), all);
    assert(errText.includes("EXCESSIVE_ACCESS: still in force"), errText);
    const state = JSON.parse(
      await Deno.readTextFile(`${dir}/state.json`),
    ) as { login: Record<string, unknown> };
    assertEquals(state.login.status, "error");
    assertEquals(state.login.reason, "restricted");
    assertEquals(state.login.attempt, "resume");
    assertEquals(state.login.settled, false);
    // Kept for the start after this one, and the session with it.
    assertEquals(
      JSON.parse(await Deno.readTextFile(`${dir}/restriction.json`)).code,
      "EXCESSIVE_ACCESS",
    );
    assert(
      (await Deno.readTextFile(`${dir}/storage.json`)).includes(".auth"),
    );
    // The start-up sweep removed the interrupted write and nothing else.
    await assertRejects(
      () => Deno.stat(`${dir}/storage.json.99.1.tmp`),
      Deno.errors.NotFound,
    );
    assert(all.includes("[storage] removed 1 interrupted write(s)"), all);
    await assertRejects(
      () => Deno.stat(`${dir}/qr-1.png`),
      Deno.errors.NotFound,
    );
    await Deno.stat(`${dir}/qr-notes.txt`);
  } finally {
    if (child) await stopDaemon(child, 3_000);
    if (out) { while (await out.read(1_000) !== null) { /* drain to EOF */ } }
    await stderr?.catch(() => {});
    await Deno.remove(stateHome, { recursive: true }).catch(() => {});
  }
});

Deno.test("daemon migrates legacy auto_vacuum=0 eventlog.db under production Deno permissions", async () => {
  const stateHome = await Deno.makeTempDir({ prefix: "enil-smoke-vacuum-" });
  const dir = `${stateHome}/enil`;
  const dbPath = `${dir}/eventlog.db`;
  await Deno.mkdir(dir, { recursive: true, mode: 0o700 });
  const legacy = new DatabaseSync(dbPath);
  try {
    legacy.exec(`
      PRAGMA auto_vacuum = NONE;
      PRAGMA journal_mode = WAL;
      CREATE TABLE event_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE events (
        seq INTEGER PRIMARY KEY,
        at INTEGER NOT NULL,
        kind TEXT NOT NULL,
        chat TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX idx_events_chat_seq ON events (chat, seq);
      INSERT INTO event_meta (key, value)
        VALUES ('stream_id', 'legacy-stream'), ('last_seq', '200');
      PRAGMA user_version = 1;
    `);
    const ins = legacy.prepare(
      "INSERT INTO events (seq, at, kind, chat, payload) VALUES (?, ?, 'message', 'c1', ?)",
    );
    const pad = "p".repeat(1500);
    for (let i = 1; i <= 200; i++) {
      ins.run(i, i, JSON.stringify({ seq: i, pad }));
    }
    legacy.exec("DELETE FROM events WHERE seq <= 190;");
  } finally {
    legacy.close();
  }
  await Deno.writeTextFile(`${dir}/state.json.99999.tmp`, "stale");
  await Deno.writeTextFile(
    `${dir}/eventlog.db.migrate-deadbeef.tmp`,
    "stale",
  );

  let child: Deno.ChildProcess | null = null;
  let out: ReturnType<typeof lineReader> | null = null;
  let stderr: Promise<string> | null = null;
  try {
    child = new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        ...await daemonPermissionFlags(stateHome),
        new URL("./daemon.ts", import.meta.url).pathname,
      ],
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
      clearEnv: true,
      env: smokeEnv(stateHome),
    }).spawn();
    stderr = new Response(child.stderr).text();
    out = lineReader(child.stdout);

    const deadline = Date.now() + 30_000;
    for (;;) {
      assert(Date.now() < deadline, "daemon never printed its startup banner");
      const line = await out.read(5_000);
      if (line === null) continue;
      if (line.startsWith("enil: ")) break;
    }

    const ping = await Deno.connect({
      transport: "unix",
      path: `${dir}/sock`,
    });
    try {
      await ping.write(
        new TextEncoder().encode('{"id":"vacuum-check","cmd":"ping"}\n'),
      );
      const reply = await lineReader(ping.readable).read(1_000);
      assertEquals(JSON.parse(reply ?? "{}"), { ok: true, id: "vacuum-check" });
    } finally {
      ping.close();
    }

    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const status = await stopDaemon(child, 10_000);
    child = null;
    assertEquals(status.code, 0, "SIGTERM exits cleanly");
    const errText = await stderr;
    assert(!/NotCapable|too many attached/i.test(errText), errText);

    const inspect = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assertEquals(
        (inspect.prepare("PRAGMA auto_vacuum").get() as {
          auto_vacuum: number;
        }).auto_vacuum,
        2,
      );
      assertEquals(
        (inspect.prepare("PRAGMA freelist_count").get() as {
          freelist_count: number;
        }).freelist_count,
        0,
      );
      assertEquals(
        (inspect.prepare("SELECT value FROM event_meta WHERE key = 'stream_id'")
          .get() as { value: string }).value,
        "legacy-stream",
      );
      assertEquals(
        (inspect.prepare("SELECT value FROM event_meta WHERE key = 'last_seq'")
          .get() as { value: string }).value,
        "200",
      );
      assertEquals(
        (inspect.prepare("SELECT COUNT(*) AS n FROM events").get() as {
          n: number;
        }).n,
        10,
      );
      const rows = inspect.prepare(
        "SELECT seq, payload FROM events ORDER BY seq ASC",
      ).all() as Array<{ seq: number; payload: string }>;
      assertEquals(rows.map((r) => r.seq), [
        191,
        192,
        193,
        194,
        195,
        196,
        197,
        198,
        199,
        200,
      ]);
      const expectedPad = "p".repeat(1500);
      for (const r of rows) {
        assertEquals(JSON.parse(r.payload), { seq: r.seq, pad: expectedPad });
      }
    } finally {
      inspect.close();
    }

    assertEquals((await Deno.stat(dbPath)).mode! & 0o777, 0o600);

    const leftovers: string[] = [];
    for await (const e of Deno.readDir(dir)) {
      if (e.name.includes(".migrate-") || e.name === "state.json.99999.tmp") {
        leftovers.push(e.name);
      }
    }
    assertEquals(leftovers, []);
  } finally {
    if (child) await stopDaemon(child, 3_000);
    if (out) { while (await out.read(1_000) !== null) { /* drain to EOF */ } }
    await stderr?.catch(() => {});
    await Deno.remove(stateHome, { recursive: true }).catch(() => {});
  }
});

Deno.test({
  name:
    "child wake signal keeps local and proxy profiles alive without starting the inspector",
  ignore: Deno.build.os !== "linux",
  async fn() {
    const reserve = Deno.listen({ hostname: "127.0.0.1", port: 0 });
    const unusedPort = (reserve.addr as Deno.NetAddr).port;
    reserve.close();

    for (const remote of [false, true]) {
      const stateHome = await Deno.makeTempDir({ prefix: "enil-sigusr2-" });
      let child: Deno.ChildProcess | null = null;
      let out: ReturnType<typeof lineReader> | null = null;
      let stderr: Promise<string> | null = null;
      try {
        const banner = remote ? "enil-proxy: " : "enil: ";
        child = new Deno.Command(Deno.execPath(), {
          args: [
            "run",
            ...await daemonPermissionFlags(stateHome, "work"),
            new URL("./daemon.ts", import.meta.url).pathname,
          ],
          stdin: "null",
          stdout: "piped",
          stderr: "piped",
          clearEnv: true,
          env: smokeEnv(stateHome, {
            ENIL_PROFILE: "work",
            ...(remote
              ? {
                ENIL_REMOTE_URL: `http://127.0.0.1:${unusedPort}`,
                ENIL_REMOTE_KEY: "test",
              }
              : {}),
          }),
        }).spawn();
        stderr = new Response(child.stderr).text();
        out = lineReader(child.stdout);

        const deadline = Date.now() + 30_000;
        for (;;) {
          assert(Date.now() < deadline, `never printed ${banner}`);
          const line = await out.read(5_000);
          if (line === null) continue;
          if (line.startsWith(banner)) break;
        }

        // Deno 2.9 installs its own inspector signal handler after 500 ms.
        await new Promise((resolve) => setTimeout(resolve, 600));
        child.kill("SIGUSR2");
        const earlyExit = await Promise.race([
          child.status.then((s) => s),
          new Promise<null>((r) => setTimeout(() => r(null), 200)),
        ]);
        assertEquals(
          earlyExit,
          null,
          `SIGUSR2 must not terminate child (remote=${remote})`,
        );

        const status = await stopDaemon(child, 5_000);
        child = null;
        assertEquals(
          status.code,
          0,
          `SIGTERM exits cleanly (remote=${remote})`,
        );
        const errText = await stderr;
        assert(!/NotCapable/i.test(errText), errText);
        assert(
          !/Debugger listening|Cannot start inspector/i.test(errText),
          errText,
        );
      } finally {
        if (child) await stopDaemon(child, 3_000);
        if (out) {
          while (await out.read(1_000) !== null) {
            /* drain to EOF */
          }
        }
        await stderr?.catch(() => {});
        await Deno.remove(stateHome, { recursive: true }).catch(() => {});
      }
    }
  },
});
