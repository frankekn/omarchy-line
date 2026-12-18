import "../statehome_helper.ts";
import { assert, assertEquals, assertStrictEquals } from "@std/assert";
import type { Client } from "@evex/linejs";
import {
  automaticWorkSignal,
  bumpSessionGeneration,
  cancelAutomaticWork,
  sessionGeneration,
  setClient,
  waitForAutomaticWork,
} from "./session.ts";
import {
  backfillArchivedMedia,
  configureMediaBackfill,
} from "./media-backfill.ts";
import { haltForRestriction, liftRestriction } from "./restriction.ts";
import { flushStateFiles, setMe } from "./state.ts";

function syntheticClient(): Client {
  return {
    base: { push: { initializeConn: () => Promise.resolve(), conns: [] } },
  } as unknown as Client;
}

Deno.test("automatic work shares a lifetime until generation or owner changes", () => {
  const first = syntheticClient(), second = syntheticClient();
  try {
    setClient(first);
    const generation = sessionGeneration;
    const original = automaticWorkSignal(first, generation);
    setClient(first);
    assertStrictEquals(automaticWorkSignal(first, generation), original);
    assert(automaticWorkSignal(second, generation).aborted);
    assert(!original.aborted);
    bumpSessionGeneration();
    assert(original.aborted && automaticWorkSignal(first, generation).aborted);
    const current = automaticWorkSignal(first, sessionGeneration);
    let successor: AbortSignal | undefined;
    current.addEventListener("abort", () => {
      successor = automaticWorkSignal(second, sessionGeneration);
    });
    setClient(second);
    assert(current.aborted);
    assert(successor && !successor.aborted);
    assertStrictEquals(
      automaticWorkSignal(second, sessionGeneration),
      successor,
    );
    setClient(null);
    assert(successor.aborted);
  } finally {
    setClient(null);
  }
});

Deno.test("synchronous abort callbacks cannot restart the work they retire", async () => {
  const owner = syntheticClient();
  try {
    setClient(owner);
    const signal = automaticWorkSignal(owner, sessionGeneration);
    let reentrant: AbortSignal | undefined;
    signal.addEventListener("abort", () => {
      cancelAutomaticWork();
      reentrant = automaticWorkSignal(owner, sessionGeneration);
    });
    const pending = waitForAutomaticWork(signal, 60_000);
    cancelAutomaticWork();
    assert(reentrant?.aborted);
    assertEquals(await pending, false);
    assertEquals(await waitForAutomaticWork(signal, 60_000), false);
    const fresh = automaticWorkSignal(owner, sessionGeneration);
    assertEquals(await waitForAutomaticWork(fresh, 0), true);
  } finally {
    setClient(null);
  }
});

Deno.test("a restriction cancels the backfill delay even when immediately lifted", async () => {
  const owner = syntheticClient();
  try {
    setClient(owner);
    setMe({ mid: "u" + "1".repeat(32) });
    configureMediaBackfill({
      convertHistoryPage: () => Promise.resolve(null),
      wrap: () => Promise.reject(new Error("unexpected conversion")),
    });
    const generation = sessionGeneration;
    const before = automaticWorkSignal(owner, generation);
    const task = backfillArchivedMedia(owner, generation, {
      enqueue() {
        throw new Error("unexpected download");
      },
      pendingCount: () => 0,
    });
    haltForRestriction({ data: { code: "BANNED" } });
    liftRestriction();
    await task;
    assert(before.aborted);
    assert(!automaticWorkSignal(owner, generation).aborted);
  } finally {
    setClient(null);
    setMe({});
    liftRestriction();
    await flushStateFiles();
  }
});
