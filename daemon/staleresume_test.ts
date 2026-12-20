/**
 * A resume that fails on the network keeps the stored session and does not
 * retire the store its client writes through. linejs can still finish a
 * token refresh that client began (tryRefreshToken writes refreshToken and
 * expire after its caller stopped waiting). If a QR login has published a new
 * session to the same file in the meantime, that late write belongs to the
 * old session and must not land next to the new `.auth`.
 *
 * Driven through login.ts: the real tryResume(), startLogin(), sessionStorage()
 * (a new SessionStore per call, as in the daemon) and the login gate, with
 * linejs's own login wrappers and Client sliced in and only BaseClient's
 * network stubbed.
 *
 *   deno test -A staleresume_test.ts
 */
import { assert, assertEquals } from "@std/assert";
import { SessionStore } from "./sessionstore.ts";
import { loadBlock, sliceBlock } from "./slice_helper.ts";

interface Harness {
  states: Record<string, unknown>[];
  cleanups: { revoke: boolean; candidate: boolean }[];
  configure(store: typeof SessionStore, path: string): void;
  tryResume(): Promise<string>;
  startLogin(): Promise<boolean>;
  landLateRefresh(): Promise<void>;
  rotate(): Promise<void>;
}

const original = {
  ".auth": "synthetic-old-access",
  refreshToken: "synthetic-old-refresh",
  expire: 100,
  qrCert: "synthetic-old-cert",
};
const replacement = {
  ".auth": "synthetic-new-access",
  refreshToken: "synthetic-new-refresh",
  expire: 200,
  qrCert: "synthetic-new-cert",
};

/** `source` from `from` up to `to`, both anchors present and in order. */
function between(source: string, from: string, to: string): string {
  const begin = source.indexOf(from);
  const end = source.indexOf(to);
  assert(begin >= 0, `slice anchor missing: ${from}`);
  assert(end > begin, `slice anchor missing or out of order: ${to}`);
  return source.slice(begin, end);
}

async function load(path: string): Promise<Harness> {
  const source = await Deno.readTextFile(
    new URL("./modules/login.ts", import.meta.url),
  );
  // startLogin() up to onLoggedIn() also carries removeQrImages(), gatedInit()
  // and sessionGates, which tryResume() uses too.
  const start = between(
    source,
    "async function startLogin(",
    "async function onLoggedIn(",
  );
  const resume = between(
    source,
    "async function tryResume(",
    "// The block between the enil:resumeretry markers",
  );
  const wrapper = await Deno.readTextFile(
    new URL("./vendor/linejs/packages/linejs/client/login.ts", import.meta.url),
  );
  const loginWithQR = between(
    wrapper,
    "export const loginWithQR =",
    "export interface WithPasswordOptions",
  );
  const createBaseClient = between(
    wrapper,
    "const createBaseClient = (init: InitOptions) =>",
    "export interface WithQROptions",
  );
  const tokenLoginAt = wrapper.indexOf("export const loginWithAuthToken =");
  assert(tokenLoginAt >= 0, "slice anchor missing: loginWithAuthToken");
  const loginWithAuthToken = wrapper.slice(tokenLoginAt);
  const core = await Deno.readTextFile(
    new URL(
      "./vendor/linejs/packages/linejs/base/core/mod.ts",
      import.meta.url,
    ),
  );
  const storageLine =
    /^\t\tthis\.storage = init\.storage \?\? new MemoryStorage\(\);$/m
      .exec(core)?.[0];
  assert(storageLine, "BaseClient no longer keeps init.storage as its store");
  const clientSource = await Deno.readTextFile(
    new URL(
      "./vendor/linejs/packages/linejs/client/client.ts",
      import.meta.url,
    ),
  );
  const clientHead = between(
    clientSource,
    "export class Client extends TypedEventEmitter<ClientEvents> {",
    "\n\tget liff(): LiffClient {",
  );
  const clientToken = between(
    clientSource,
    "\t/** Gets auth token for LINE. */",
    "\n\t/**\n\t * Sends a compact talk message",
  );
  const authTokenModule = new URL(
    "./vendor/linejs/packages/linejs/base/request/auth_token.ts",
    import.meta.url,
  );
  const vendor = await Deno.readTextFile(
    new URL(
      "./vendor/linejs/packages/linejs/base/login/mod.ts",
      import.meta.url,
    ),
  );
  const ready = between(
    vendor,
    "\tasync ready():",
    "\n\t/**\n\t * Logs in the user",
  );
  const prelude = `
import { parseAuthTokenInput } from "${authTokenModule}";
export const states = [];
export const cleanups = [];
let SessionStore;
let STORAGE_PATH;
export function configure(store, path) { SessionStore = store; STORAGE_PATH = path; }
let client = null;
let loginInFlight = false;
let loginOperation = null;
let logoutRequested = false;
let loginSettled = Promise.resolve();
let resolveLoginSettled = null;
let resumeCancelGeneration = 0;
let restriction = null;
function holdRestriction() {}
const RESTRICTED_TEXT = "synthetic restricted";
const DEVICE = "DESKTOPWIN";
const LEGY = { encrypted: false };
function linejsInit(storage) { return { device: DEVICE, storage, fetch: guardedFetch, legy: LEGY }; }
const STATE_DIR = "synthetic-unused-state";
const guardedFetch = () => { throw new Error("unexpected network access"); };
const QRCode = { async toFile() {} };
async function setLogin(status, extra = {}) { states.push({ status, ...extra }); }
async function clearEvents() {}
function errorText(error) { return error.message; }
const debugLog = { emit() {}, capture() {} };
function errorSummary() { return { errorClass: "Error" }; }
function errorLine(error) { return error.message; }
function trackLogout(run) { return run; }
// The parts of the real logoutClaimed() this sequence reaches: a revoke
// retires the client's store and deletes the login keys through it; without
// one (a resume that failed on the network) the store is left as it is.
async function logoutClaimed(revoke, _idle, candidate) {
  cleanups.push({ revoke, candidate: candidate !== null });
  if (revoke && candidate) {
    await candidate.base.auth.logoutZ();
    candidate.base.storage.retireCredentials();
    for (const key of [".auth", "refreshToken", "expire"]) {
      await candidate.base.storage.delete(key);
    }
  }
  client = null;
}
async function onLoggedIn(candidate) {
  client = candidate;
  await setLogin("ok");
}
export async function rotate() {
  await client.base.storage.set("refreshToken", "synthetic-rotated-refresh");
}
class Login {
  constructor(client) { this.client = client; }
  async withQrCode() {
    await this.client.storage.set("qrCert", "synthetic-new-cert");
    await this.client.storage.set("refreshToken", "synthetic-new-refresh");
    await this.client.storage.set("expire", 200);
    this.client.authToken = "synthetic-new-access";
  }
${ready}
}
class TypedEventEmitter {}
${clientHead}
${clientToken}
}
// The resume's client: its token refresh is on the wire when the request
// that needed it times out. tryRefreshToken() finishes the refresh anyway and
// writes the rotated refresh token through this client's store, which is the
// write released by landLateRefresh().
let releaseRefresh = null;
let lateRefresh = null;
function getProfile(base) {
  if (base.authToken !== "synthetic-old-access") {
    return Promise.resolve({ mid: "synthetic-mid" });
  }
  lateRefresh = new Promise((resolve) => { releaseRefresh = resolve; })
    .then(async () => {
      await base.storage.set("refreshToken", "synthetic-stale-refresh");
      await base.storage.set("expire", 150);
    });
  return Promise.reject(
    new DOMException("synthetic resume timeout", "TimeoutError"),
  );
}
class BaseClient {
  constructor(init) {
${storageLine}
    this.loginProcess = new Login(this);
    this.auth = { async logoutZ() {} };
    this.talk = { getProfile: () => getProfile(this) };
  }
  on() {}
  emit() {}
}
${createBaseClient}
${loginWithAuthToken}
export async function landLateRefresh() {
  releaseRefresh();
  await lateRefresh;
}
${await sliceBlock("logingate")}
${await sliceBlock("storageguard")}
${loginWithQR}
${start}
${resume}
export { startLogin, tryResume };
`;
  const harness = await loadBlock<Harness>("loginerror", prelude);
  harness.configure(SessionStore, path);
  return harness;
}

Deno.test("a failed resume's late refresh does not land over the next QR login", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-staleresume-test-" });
  try {
    const path = `${dir}/storage.json`;
    const before = JSON.stringify(original);
    await Deno.writeTextFile(path, before);
    const inode = (await Deno.stat(path)).ino;
    const harness = await load(path);

    // The resume fails on the network: credentials kept, store not retired.
    assertEquals(await harness.tryResume(), "error");
    const failed = harness.states.at(-1);
    assertEquals(failed?.status, "error");
    assertEquals(failed?.reason, "network");
    assertEquals(failed?.settled, false);
    assertEquals(harness.cleanups, [{ revoke: false, candidate: false }]);
    assertEquals(await Deno.readTextFile(path), before);
    assertEquals((await Deno.stat(path)).ino, inode);

    // A QR login publishes a new session to the same file.
    assertEquals(await harness.startLogin(), true);
    assertEquals(harness.states.at(-1)?.status, "ok");
    const published = await Deno.readTextFile(path);
    assertEquals(JSON.parse(published), replacement);

    // The old client's refresh lands now: dropped, not one byte changes.
    await harness.landLateRefresh();
    assertEquals(await Deno.readTextFile(path), published);

    // The new session's own writes still land.
    await harness.rotate();
    assertEquals(JSON.parse(await Deno.readTextFile(path)), {
      ...replacement,
      refreshToken: "synthetic-rotated-refresh",
    });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
