/**
 * The one way a daemon-owned file is replaced: a pid-suffixed temp file next
 * to the target, every byte written (a single write() may land only a
 * prefix), fsynced, then renamed over the name. A reader -- the panel's
 * FileView, an Image, the next boot -- sees the old file or the new one,
 * never half of either, and two processes never rename each other's
 * half-written temp. A failure removes the temp and rejects.
 *
 * Dependency direction: a leaf, imported by modules that own files and by
 * tests through a slice prelude.
 */

let writeSeq = 0;

export async function writeAtomicIf(
  path: string,
  data: string | Uint8Array,
  mode: number,
  beforeRename: () => boolean,
): Promise<boolean> {
  const bytes = typeof data === "string"
    ? new TextEncoder().encode(data)
    : data;
  const tmp = `${path}.${Deno.pid}.${++writeSeq}.tmp`;
  try {
    const handle = await Deno.open(tmp, {
      write: true,
      create: true,
      truncate: true,
      mode,
    });
    try {
      let offset = 0;
      while (offset < bytes.byteLength) {
        const written = await handle.write(bytes.subarray(offset));
        if (written <= 0) throw new Error(`${tmp} accepted no bytes`);
        offset += written;
      }
      await handle.sync();
    } finally {
      handle.close();
    }
    if (!beforeRename()) {
      await Deno.remove(tmp).catch(() => {});
      return false;
    }
    await Deno.rename(tmp, path);
    return true;
  } catch (e) {
    await Deno.remove(tmp).catch(() => {});
    throw e;
  }
}

/**
 * Makes the last rename or removal in `dir` survive a power loss. The temp
 * file's fsync covers its bytes, not its name: until the directory itself is
 * synced, a crash can bring back the file that was replaced or removed. One
 * more fsync per write, so only files whose old contents must not come back
 * call it (the session's credentials). A failure is logged, not thrown: the
 * change already happened and this boot sees it.
 */
export async function syncDir(dir: string): Promise<void> {
  try {
    const handle = await Deno.open(dir, { read: true });
    try {
      await handle.sync();
    } finally {
      handle.close();
    }
  } catch (e) {
    console.error(
      `[storage] directory sync failed: ${e instanceof Error ? e.name : e}`,
    );
  }
}

export async function writeAtomic(
  path: string,
  data: string | Uint8Array,
  mode = 0o600,
): Promise<void> {
  await writeAtomicIf(path, data, mode, () => true);
}

const STATE_LEFTOVER_RE =
  /^(?:(?:state|events|hidden|notices|pinned|muted|categories|drafts|deleted|avatars|names|restriction|sent-requests|profiles)\.json\.\d+(?:\.\d+)?\.tmp|web-push\.json\.[0-9a-f-]+\.tmp|eventlog\.db\.migrate-[0-9a-f-]+\.tmp(?:-(?:wal|shm|journal))?)$/;

/**
 * Remove stale atomic-write and migration temp files left by interrupted
 * runs in `stateDir` (`storage.json.*.tmp` stays owned by `sweepSessionLeftovers`).
 */
export async function sweepStateLeftovers(stateDir: string): Promise<number> {
  let removed = 0;
  let iter: AsyncIterable<Deno.DirEntry>;
  try {
    iter = Deno.readDir(stateDir);
    for await (const entry of iter) {
      if (!entry.isFile || entry.isSymlink) continue;
      if (!STATE_LEFTOVER_RE.test(entry.name)) continue;
      try {
        await Deno.remove(`${stateDir}/${entry.name}`);
        removed++;
      } catch (e) {
        if (e instanceof Deno.errors.NotFound) continue;
        console.error(
          `[state] could not tidy ${entry.name}: ${
            e instanceof Error ? e.name : e
          }`,
        );
      }
    }
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return 0;
    throw e;
  }
  return removed;
}
