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
