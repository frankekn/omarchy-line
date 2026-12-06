/**
 * Imported first by a test file whose code writes daemon state. config.ts
 * resolves the state dir from XDG_STATE_HOME when it loads, so without this a
 * test run writes state.json, events.json and restriction.json -- and erases
 * restriction.json -- in the real state dir of whoever runs it, next to a live
 * session. A static import runs before the modules after it load.
 *
 * deno test shares one process env across test files and fires "unload"
 * before it loads the next file, so the previous value is put back there.
 *
 * That holds only for a serial run (`deno task test`), where one file ends
 * before the next loads. Under `deno test --parallel` several files run at
 * once while sharing one XDG_STATE_HOME. One file's unload can then put the
 * real value back before another file's config.ts reads it, and that file
 * writes the real state dir again. Do not run files that import this helper
 * with --parallel.
 */
const previous = Deno.env.get("XDG_STATE_HOME");
const dir = Deno.makeTempDirSync({ prefix: "enil-statehome-" });
// Writes into a missing state dir fail silently; create it as the daemon does.
Deno.mkdirSync(`${dir}/enil`);
Deno.env.set("XDG_STATE_HOME", dir);

addEventListener("unload", () => {
  if (previous === undefined) Deno.env.delete("XDG_STATE_HOME");
  else Deno.env.set("XDG_STATE_HOME", previous);
  Deno.removeSync(dir, { recursive: true });
});
