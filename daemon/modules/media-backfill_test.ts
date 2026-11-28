import { assertEquals } from "@std/assert";
import type { TalkMessage } from "@evex/linejs";
import { resolveAutoDownloadNeed } from "./media-backfill.ts";

Deno.test("resolveAutoDownloadNeed skips E2EE image original when preview is already cached", async () => {
  const raw = {
    id: "m1",
    contentType: "IMAGE",
    createdTime: 1_700_000_000_000,
    chunks: ["cipher"],
  } as unknown as TalkMessage["raw"];
  const policy = { mode: "default" as const, videoMaxBytes: Infinity };

  const uncached = await resolveAutoDownloadNeed(
    raw,
    1_700_000_000_000,
    policy,
    () => Promise.resolve(null),
  );
  assertEquals(uncached, {
    id: "m1",
    contentType: "IMAGE",
    createdTime: 1_700_000_000_000,
    needPreview: false,
    needOriginal: true,
  });

  const cachedPreview = await resolveAutoDownloadNeed(
    raw,
    1_700_000_000_000,
    policy,
    (_id, preview) => Promise.resolve(preview ? "/cached/m1-preview" : null),
  );
  assertEquals(cachedPreview, null);
});
