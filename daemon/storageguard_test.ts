/**
 * sessionStorage: the session file is a JSON object linejs's FileStorage
 * used to persist with a plain writeFile, so a crash mid-write could leave
 * half a document (an upgrade can still inherit one) that
 * throws on every later get/set. The guard renames that corpse aside once:
 * resume can answer honestly, the next login can store again, and the old
 * bytes stay on disk in case they were still worth something.
 *
 *   deno test -A storageguard_test.ts
 */
import { assertEquals, assertRejects } from "@std/assert";
import { loadBlock } from "./slice_helper.ts";

// The block opens the file itself, so the stub SessionStore only has to
// stand in for the constructor: create an empty store when the path is
// absent, leave an existing file alone -- exactly what the real one does.
function prelude(path: string): string {
  return `
const STORAGE_PATH = ${JSON.stringify(path)};
class SessionStore {
  path: string;
  constructor(path: string) {
    this.path = path;
    try {
      Deno.statSync(path);
    } catch {
      Deno.writeTextFileSync(path, "{}");
    }
  }
}
export { sessionStorage };
`;
}

async function load(path: string) {
  return await loadBlock<{
    sessionStorage(): Promise<{ path: string }>;
  }>("storageguard", prelude(path));
}

async function siblings(dir: string): Promise<string[]> {
  const names: string[] = [];
  for await (const e of Deno.readDir(dir)) names.push(e.name);
  return names;
}

Deno.test("a session file that no longer parses is quarantined, not wedged on", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const path = `${dir}/storage.json`;
    // What a crash mid-writeFile leaves: a truncated JSON document.
    await Deno.writeTextFile(path, '{"refreshToken":"abc".auth');
    const { sessionStorage } = await load(path);
    const storage = await sessionStorage();
    assertEquals(storage.path, path);
    const corpses = (await siblings(dir)).filter((n) =>
      n.startsWith("storage.json.corrupt-")
    );
    assertEquals(corpses.length, 1, "the corpse was renamed aside");
    // The corpse keeps the original bytes -- nothing about them is destroyed.
    assertEquals(
      await Deno.readTextFile(`${dir}/${corpses[0]}`),
      '{"refreshToken":"abc".auth',
    );
    // And the store is usable again: the constructor recreated an empty file.
    assertEquals(JSON.parse(await Deno.readTextFile(path)), {});
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a healthy session file is opened in place, bytes untouched", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const path = `${dir}/storage.json`;
    await Deno.writeTextFile(path, '{".auth":"tok","refreshToken":"ref"}');
    const { sessionStorage } = await load(path);
    await sessionStorage();
    assertEquals((await siblings(dir)).sort(), ["storage.json"]);
    assertEquals(
      await Deno.readTextFile(path),
      '{".auth":"tok","refreshToken":"ref"}',
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a missing file is not a corpse: no rename, fresh store", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const path = `${dir}/storage.json`;
    const { sessionStorage } = await load(path);
    const storage = await sessionStorage();
    assertEquals(storage.path, path);
    assertEquals((await siblings(dir)).sort(), ["storage.json"]);
    assertEquals(JSON.parse(await Deno.readTextFile(path)), {});
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a read failure that is not corruption stays the caller's to report", async () => {
  const dir = await Deno.makeTempDir();
  try {
    // A directory throws IsADirectory, not SyntaxError: the file exists and is
    // unreadable for a reason quarantining cannot fix.
    const path = `${dir}/storage.json`;
    await Deno.mkdir(path);
    const { sessionStorage } = await load(path);
    await assertRejects(() => sessionStorage(), Deno.errors.IsADirectory);
    assertEquals((await siblings(dir)).sort(), ["storage.json"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("both login paths open the store through the guard", async () => {
  const source = await Deno.readTextFile(
    new URL("./modules/login.ts", import.meta.url),
  );
  assertEquals(
    source.match(/await sessionStorage\(\)/g)?.length,
    3,
    "startLogin, tryResume and logoutClaimed all open via sessionStorage()",
  );
  assertEquals(
    source.match(/new SessionStore\(STORAGE_PATH\)/g)?.length,
    1,
    "only the guard constructs SessionStore",
  );
});

Deno.test("valid JSON that is not an object is set aside too, private", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const path = `${dir}/storage.json`;
    // What FileStorage left behind: a world-readable file.
    await Deno.writeTextFile(path, "[]", { mode: 0o644 });
    await Deno.chmod(path, 0o644);
    const { sessionStorage } = await load(path);
    await sessionStorage();
    const corpses = (await siblings(dir)).filter((n) =>
      n.startsWith("storage.json.corrupt-")
    );
    assertEquals(corpses.length, 1);
    const corpse = `${dir}/${corpses[0]}`;
    assertEquals(await Deno.readTextFile(corpse), "[]");
    assertEquals((await Deno.stat(corpse)).mode! & 0o777, 0o600);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a quarantine whose move fails says so and leaves the file as it was", async () => {
  const dir = await Deno.makeTempDir();
  const real = Deno.rename;
  const errors: string[] = [];
  const error = console.error;
  try {
    const path = `${dir}/storage.json`;
    await Deno.writeTextFile(path, "{", { mode: 0o600 });
    const { sessionStorage } = await load(path);
    // A state dir the daemon cannot write to.
    Deno.rename = (() =>
      Promise.reject(
        new Deno.errors.PermissionDenied("synthetic"),
      )) as typeof Deno.rename;
    console.error = (...args: unknown[]) => errors.push(args.join(" "));
    await sessionStorage();
    Deno.rename = real;
    console.error = error;
    assertEquals(errors, [
      "[storage] could not move the broken session file aside: PermissionDenied",
    ]);
    // Nothing replaced it: later reads fail and get reported.
    assertEquals(await siblings(dir), ["storage.json"]);
    assertEquals(await Deno.readTextFile(path), "{");
  } finally {
    Deno.rename = real;
    console.error = error;
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a quarantine whose chmod fails still moves the file and says so", async () => {
  const dir = await Deno.makeTempDir();
  const real = Deno.chmod;
  const errors: string[] = [];
  const error = console.error;
  try {
    const path = `${dir}/storage.json`;
    await Deno.writeTextFile(path, "{", { mode: 0o600 });
    const { sessionStorage } = await load(path);
    // A file another user owns: the read and the rename work, the chmod not.
    Deno.chmod = (() =>
      Promise.reject(
        new Deno.errors.PermissionDenied("synthetic"),
      )) as typeof Deno.chmod;
    console.error = (...args: unknown[]) => errors.push(args.join(" "));
    await sessionStorage();
    Deno.chmod = real;
    console.error = error;
    assertEquals(
      errors[0],
      "[storage] could not make the broken session file private: PermissionDenied",
    );
    assertEquals(
      (await siblings(dir)).filter((n) => n.startsWith("storage.json.corrupt-"))
        .length,
      1,
    );
  } finally {
    Deno.chmod = real;
    console.error = error;
    await Deno.remove(dir, { recursive: true });
  }
});
