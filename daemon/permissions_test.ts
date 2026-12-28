/**
 * The daemon's permission set has one source, enil-flags.sh, and two
 * consumers: enil-run.sh (the systemd ExecStart) and the `deno task build`
 * compile. This file pins that both read the same file, and lends the set to
 * startup_smoke_test.ts so the daemon boots under it rather than under -A.
 *
 *   deno test -A permissions_test.ts
 */
import { assert, assertEquals } from "@std/assert";

const DAEMON_DIR = new URL("./", import.meta.url).pathname;

/**
 * The flags enil-run.sh would pass for the given XDG_STATE_HOME and profile
 * ("" is the primary), read by sourcing the real file: a test that re-typed
 * the list would pass after the list it is meant to pin had changed.
 */
export async function daemonPermissionFlags(
  stateHome: string,
  profile = "",
): Promise<string[]> {
  const out = await new Deno.Command("sh", {
    args: [
      "-c",
      '. "$1/enil-flags.sh" && printf "%s" "$ENIL_DENO_FLAGS"',
      "sh",
      DAEMON_DIR,
    ],
    // Nothing else from the shell: its ENIL_PROFILE would move --allow-write
    // to a profile dir the daemon under test does not use.
    clearEnv: true,
    env: {
      XDG_STATE_HOME: stateHome,
      HOME: Deno.env.get("HOME") ?? "/",
      PATH: Deno.env.get("PATH") ?? "",
      ENIL_PROFILE: profile,
    },
    stdout: "piped",
    stderr: "piped",
  }).output();
  assertEquals(
    new TextDecoder().decode(out.stderr),
    "",
    "enil-flags.sh sources silently",
  );
  const flags = new TextDecoder().decode(out.stdout).split(/\s+/).filter(
    Boolean,
  );
  assert(flags.length > 0, "enil-flags.sh sets ENIL_DENO_FLAGS");
  return flags;
}

Deno.test("the permission set is explicit: no -A, writes confined to the state dir", async () => {
  const flags = await daemonPermissionFlags("/tmp/enil-flags-probe");
  assert(!flags.includes("-A") && !flags.includes("--allow-all"));
  const byName = new Map(
    flags.map((f) => {
      const eq = f.indexOf("=");
      return eq < 0 ? [f, ""] : [f.slice(0, eq), f.slice(eq + 1)];
    }),
  );
  assertEquals(byName.get("--allow-net"), "");
  assertEquals(byName.get("--allow-read"), "");
  assertEquals(byName.get("--allow-write"), "/tmp/enil-flags-probe/enil");
  assertEquals(
    byName.get("--allow-run")?.split(",").sort(),
    [
      "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
      "dbus-monitor",
      "deno",
      "enil",
      "ffmpeg",
      "ffmpegthumbnailer",
      "notify-send",
      "omarchy-shell",
      "tailscale",
      "vips",
      "wl-paste",
    ],
  );
  // Every variable read across the daemon runtime (daemon.ts, profiles.ts,
  // proxy.ts, modules/*.ts, web/*.ts) must be allowed, and nothing may be
  // allowed that none of them nor a dependency reads.
  const runtimeFiles = [
    `${DAEMON_DIR}daemon.ts`,
    `${DAEMON_DIR}profiles.ts`,
    `${DAEMON_DIR}proxy.ts`,
  ];
  for (const sub of ["modules", "web"]) {
    for await (const entry of Deno.readDir(`${DAEMON_DIR}${sub}`)) {
      if (
        entry.isFile && entry.name.endsWith(".ts") &&
        !entry.name.endsWith("_test.ts")
      ) {
        runtimeFiles.push(`${DAEMON_DIR}${sub}/${entry.name}`);
      }
    }
  }
  const env = (await Promise.all(
    runtimeFiles.map((f) => Deno.readTextFile(f)),
  )).join("\n");
  const read = new Set(
    [...env.matchAll(/(?:(?:Deno\.)?env\.get|envInt)\("([A-Z0-9_]+)"/g)].map(
      (m) => m[1],
    ),
  );
  const allowed = new Set(byName.get("--allow-env")?.split(","));
  for (const name of read) {
    assert(allowed.has(name), `${name} is read but not allowed`);
  }
  for (const name of allowed) {
    assert(
      read.has(name) || name === "Q_DEBUG" || name === "NODE_DEBUG",
      `${name} is allowed but nothing reads it`,
    );
  }
  // Child profile daemons spawned by profiles.ts must also allow every env var
  // read unconditionally on daemon startup so non-default profiles never fail
  // with NotCapable.
  const profilesSrc = await Deno.readTextFile(`${DAEMON_DIR}profiles.ts`);
  const allowRunBlock = profilesSrc.match(
    /const allowRun = \[([\s\S]*?)\]\.join\(","\)/,
  );
  assert(allowRunBlock, "profiles.ts defines child allowRun list");
  const runAllowed = new Set(byName.get("--allow-run")?.split(","));
  const runAllowedChild = new Set<string>();
  for (const [, bin] of allowRunBlock[1].matchAll(/"([^"]+)"/g)) {
    runAllowedChild.add(bin);
    assert(
      runAllowed.has(bin),
      `${bin} in profiles.ts child allowRun is missing from enil-flags.sh --allow-run`,
    );
  }
  assert(
    !runAllowedChild.has("dbus-monitor"),
    "child profiles delegate sleep wake via SIGUSR2 and must not allow dbus-monitor",
  );
  const allowEnvBlock = profilesSrc.match(
    /const allowEnv = \[([\s\S]*?)\]\.join\(","\)/,
  );
  assert(allowEnvBlock, "profiles.ts defines child allowEnv list");
  const childAllowed = new Set(
    [...allowEnvBlock[1].matchAll(/"([A-Z0-9_]+)"/g)].map((m) => m[1]),
  );
  const forwardBlock = profilesSrc.match(
    /const key of \[([\s\S]*?)\]/,
  );
  assert(forwardBlock, "profiles.ts defines child env forwarding list");
  const forwarded = new Set(
    [...forwardBlock[1].matchAll(/"([A-Z0-9_]+)"/g)].map((m) => m[1]),
  );
  for (const key of forwarded) {
    assert(
      childAllowed.has(key),
      `${key} is forwarded to child profile but missing from profiles.ts allowEnv`,
    );
  }
  const startupEnv = (await Promise.all(
    ["modules/config.ts", "modules/env.ts", "daemon.ts"].map((f) =>
      Deno.readTextFile(`${DAEMON_DIR}${f}`)
    ),
  )).join("\n");
  for (
    const [, name] of startupEnv.matchAll(
      /(?:(?:Deno\.)?env\.get|envInt)\("([A-Z0-9_]+)"/g,
    )
  ) {
    if (
      name === "ENIL_WEB_KEY" || name === "ENIL_WEB_TAILSCALE_LOGIN" ||
      name === "ENIL_WEB_HTTPS" || name === "ENIL_WEB_PUBLIC_ORIGIN" ||
      name === "ENIL_WEB_ACCESS_TEAM" || name === "ENIL_WEB_ACCESS_AUD" ||
      name === "ENIL_WEB_MCP_CLIENT_ID"
    ) {
      continue;
    }
    assert(
      childAllowed.has(name),
      `${name} is read at daemon startup but missing from profiles.ts child allowEnv`,
    );
    if (/^ENIL_(PROFILE$|WEB_|REMOTE_)/.test(name)) continue;
    assert(
      forwarded.has(name),
      `${name} is read at daemon startup but not forwarded to child profiles`,
    );
  }
  assertEquals(byName.has("--allow-sys"), false);
  assertEquals(byName.has("--allow-ffi"), false);
});

Deno.test("the launcher and the build task both source enil-flags.sh", async () => {
  const run = await Deno.readTextFile(`${DAEMON_DIR}enil-run.sh`);
  assert(run.includes('. "$dir/enil-flags.sh"'));
  assert(run.includes('"$deno" run $ENIL_DENO_FLAGS'));
  assert(!/deno run -A/.test(run));
  const config = JSON.parse(await Deno.readTextFile(`${DAEMON_DIR}deno.json`));
  const build = String(config.tasks.build);
  assert(build.includes(". ./enil-flags.sh"));
  assert(build.includes("deno compile $ENIL_DENO_FLAGS"));
  assert(!build.includes("-A"));
});

Deno.test("the state dir follows XDG_STATE_HOME and falls back to ~/.local/state", async () => {
  const flags = await daemonPermissionFlags("/x/state");
  assert(flags.includes("--allow-write=/x/state/enil"));
  const out = await new Deno.Command("sh", {
    args: [
      "-c",
      '. "$1/enil-flags.sh" && printf "%s" "$ENIL_STATE_DIR"',
      "sh",
      DAEMON_DIR,
    ],
    env: { HOME: "/home/probe" },
    clearEnv: true,
    stdout: "piped",
  }).output();
  assertEquals(
    new TextDecoder().decode(out.stdout),
    "/home/probe/.local/state/enil",
  );
});

Deno.test("ENIL_RUN_SELF appends the resolved executable path to --allow-run and rejects delimiters", async () => {
  const out = await new Deno.Command("sh", {
    args: [
      "-c",
      '. "$1/enil-flags.sh" && printf "%s" "$ENIL_DENO_FLAGS"',
      "sh",
      DAEMON_DIR,
    ],
    env: {
      HOME: "/home/probe",
      PATH: "/usr/bin:/bin",
      ENIL_RUN_SELF: "/opt/enil/daemon/enil",
    },
    clearEnv: true,
    stdout: "piped",
    stderr: "piped",
  }).output();
  assertEquals(out.code, 0, new TextDecoder().decode(out.stderr));
  const flags = new TextDecoder().decode(out.stdout).split(/\s+/).filter(
    Boolean,
  );
  const allowRun = flags.find((f) => f.startsWith("--allow-run=")) ?? "";
  assertEquals(
    allowRun.endsWith(",enil,/opt/enil/daemon/enil"),
    true,
    allowRun,
  );
  const allowEnv = flags.find((f) => f.startsWith("--allow-env=")) ?? "";
  assert(!allowEnv.includes("ENIL_RUN_SELF"));

  for (
    const [bad, reason] of [["a\nb", "newline"], ["a,b", "comma"]] as const
  ) {
    const fail = await new Deno.Command("sh", {
      args: [
        "-c",
        '. "$1/enil-flags.sh"',
        "sh",
        DAEMON_DIR,
      ],
      env: { HOME: "/home/probe", ENIL_RUN_SELF: bad },
      clearEnv: true,
      stdout: "piped",
      stderr: "piped",
    }).output();
    assert(fail.code !== 0);
    assert(new TextDecoder().decode(fail.stderr).includes(reason));
  }

  const build = await Deno.readTextFile(`${DAEMON_DIR}enil-build.sh`);
  const run = await Deno.readTextFile(`${DAEMON_DIR}enil-run.sh`);
  assert(build.includes("ENIL_RUN_SELF="));
  assert(run.includes("ENIL_RUN_SELF="));
});
