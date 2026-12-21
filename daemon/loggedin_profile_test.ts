/**
 * The start of `onLoggedIn` (modules/login.ts), through its profile setup:
 * which profile the session takes as its own, and how many profile requests
 * that costs.
 */
import { assertEquals } from "@std/assert";

interface ProfileHarness {
  run(client: unknown): Promise<void>;
  me: { mid?: string; displayName?: string };
  logged: string[];
  warnings: string[];
  setCancelled(value: boolean): void;
}

async function load(): Promise<ProfileHarness> {
  const source = await Deno.readTextFile(
    new URL("./modules/login.ts", import.meta.url),
  );
  const start = source.indexOf("async function onLoggedIn(");
  const end = source.indexOf(
    "  // Rechecked after each await from here on",
    start,
  );
  assertEquals(start >= 0 && end > start, true, "onLoggedIn start exists");
  const prelude = `
export const me = {};
export const logged = [];
export const warnings = [];
let cancelled = false;
export function setCancelled(value) { cancelled = value; }
function automaticWorkCancelled() { return cancelled; }
function setGroupKeyWarning(_chat, warning) {warnings.push(warning);}
let sessionGeneration = 0;
let client = null;
const stopRequested = false;
const sessionGates = new WeakMap();
function bumpSessionGeneration() { sessionGeneration++; }
function setClient(c) { client = c; }
function sessionIsCurrent(c, g) { return client === c && sessionGeneration === g; }
function liftRestriction() {}
function classifyLoginError() { return "network"; }
function setMe(next) { Object.assign(me, next); }
const draftStore = { bindOwner() { return false; }, save() {} };
const nameCache = new Map();
const NAME_CACHE_MAX = 10;
function capMap() {}
function noteAvatar() {}
async function loadKeptNames() {}
const STATE_DIR = "/nonexistent";
function loadPlainGroups() { return new Set(); }
function errorLine(e) { return String(e?.message ?? e); }
const console = { error(...args) { logged.push(args.join(" ")); } };
`;
  const file = await Deno.makeTempFile({ suffix: ".ts" });
  await Deno.writeTextFile(
    file,
    `${prelude}\n${source.slice(start, end)}}\nexport { onLoggedIn as run };\n`,
  );
  try {
    return await import("file://" + file) as ProfileHarness;
  } finally {
    await Deno.remove(file).catch(() => {});
  }
}

function client(profile: unknown, refetch: () => Promise<unknown>) {
  let requests = 0;
  return {
    authToken: "synthetic-access",
    base: { profile, on() {}, storage: { async set() {} } },
    getMyProfile() {
      requests++;
      return refetch();
    },
    requests: () => requests,
  };
}

Deno.test("login enables group guards and retires the previous warning callback", async () => {
  const m = await load();
  for (const mid of ["u-old", "u-new"]) {
    const c = client({ mid }, () => Promise.reject(new Error("unused")));
    const guard = {
      guardGroupSends: false,
      onGroupKeyWarning: (_chat: string, _warning: string) => {
        throw new Error("missing callback");
      },
    };
    Object.assign(c.base, { e2ee: guard });
    await m.run(c);
    assertEquals(guard.guardGroupSends, true);
    guard.onGroupKeyWarning("c-chat", "legacy");
    await m.run(
      client({ mid: "u-next" }, () => Promise.reject(new Error("unused"))),
    );
    guard.onGroupKeyWarning("c-chat", "mixed");
  }
  assertEquals(m.warnings, ["legacy", "legacy"]);
});

Deno.test("onGroupKeyWarning returns false when retired or automatic work is cancelled", async () => {
  const m = await load();
  const guard = {
    guardGroupSends: false,
    onGroupKeyWarning: (_chat: string, _warning: string): boolean | void => {},
  };
  const c = client(
    { mid: "u-active" },
    () => Promise.reject(new Error("unused")),
  );
  Object.assign(c.base, { e2ee: guard });
  await m.run(c);

  assertEquals(guard.onGroupKeyWarning("c-chat", "legacy"), undefined);
  m.setCancelled(true);
  assertEquals(guard.onGroupKeyWarning("c-chat", "mixed"), false);
  m.setCancelled(false);
  assertEquals(guard.onGroupKeyWarning("c-chat", "mixed"), undefined);

  await m.run(
    client({ mid: "u-next" }, () => Promise.reject(new Error("unused"))),
  );
  assertEquals(guard.onGroupKeyWarning("c-chat", "missing"), false);
  assertEquals(m.warnings, ["legacy", "mixed"]);
});

Deno.test("login takes the profile linejs fetched instead of asking again", async () => {
  const m = await load();
  const c = client(
    { mid: "u-self", displayName: "self" },
    () => Promise.reject(new Error("offline")),
  );
  await m.run(c);
  assertEquals(c.requests(), 0);
  assertEquals(m.me.mid, "u-self");
  assertEquals(m.logged, []);
});

Deno.test("an older profile fetch cannot replace a newer session's identity", async () => {
  const m = await load();
  const started = Promise.withResolvers<void>();
  const late = Promise.withResolvers<unknown>();
  const first = m.run(client(undefined, () => {
    started.resolve();
    return late.promise;
  }));
  await started.promise;
  await m.run(
    client({ mid: "u-new" }, () => Promise.reject(new Error("unused"))),
  );
  late.resolve({ mid: "u-old" });
  await first;
  assertEquals(m.me.mid, "u-new");
});

Deno.test("without a fetched profile, login still asks for one", async () => {
  const m = await load();
  const c = client(
    undefined,
    () => Promise.resolve({ mid: "u-self", displayName: "self" }),
  );
  await m.run(c);
  assertEquals(c.requests(), 1);
  assertEquals(m.me.mid, "u-self");
});
