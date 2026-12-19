import { assertEquals } from "@std/assert";
import {
  decideRedaction,
  diskVersion,
  gapPrefix,
  isRedactionKind,
  makeHistoryVersionTracker,
  matchesOwnedVersion,
  MAX_REDACTIONS,
  parsePosition,
  redactionLog,
  redactionPosition,
  UNOBSERVED,
} from "./public/js/history-version.js";

Deno.test("history-version pure helpers normalize versions, positions, gaps and legacy logs", () => {
  assertEquals(MAX_REDACTIONS, 1_000);
  assertEquals(isRedactionKind("unsend"), true);
  assertEquals(isRedactionKind("deleteMessage"), true);
  assertEquals(isRedactionKind("deleteChat"), true);
  assertEquals(isRedactionKind("message"), false);

  assertEquals(diskVersion(null), null);
  assertEquals(diskVersion({}), "");
  assertEquals(diskVersion({ version: "v1" }), "v1");

  assertEquals(
    gapPrefix({ boot: "b", streamId: "s", seq: 0 }),
    '["b","s",0]:',
  );
  assertEquals(gapPrefix({ boot: "", streamId: "s", seq: 1 }), "");
  assertEquals(gapPrefix({ boot: "b", streamId: "s", seq: 1.5 }), "");

  assertEquals(
    redactionPosition({ seq: 5 }, "b1", "s1"),
    '["stream","s1",5]',
  );
  assertEquals(redactionPosition({ seq: 5 }, "b1", ""), '["boot","b1",5]');
  assertEquals(
    redactionPosition({ seq: 5, at: 1234 }, "", ""),
    '["legacy",1234,5]',
  );
  assertEquals(redactionPosition({ seq: 0, at: 1234 }, "b1", "s1"), null);
  assertEquals(redactionPosition({ seq: 5 }, "", ""), null);

  assertEquals(parsePosition('["stream","s1",5]'), ["stream", "s1", 5]);
  assertEquals(parsePosition('["boot","b1",5]'), ["boot", "b1", 5]);
  assertEquals(parsePosition('["legacy",1234,5]'), ["legacy", 1234, 5]);
  assertEquals(parsePosition('["stream","",5]'), null);
  assertEquals(parsePosition('["legacy","bad",5]'), null);
  assertEquals(parsePosition('["stream","s1",0]'), null);
  assertEquals(parsePosition("{broken"), null);

  assertEquals(
    redactionLog({
      version: "v2",
      redaction: { position: '["b1","s1",9]', previous: "v1" },
    }),
    [{ position: '["stream","s1",9]', previous: "v1", version: "v2" }],
  );
  assertEquals(
    redactionLog({ version: "v2", redaction: { position: "{bad" } }),
    [],
  );
});

Deno.test("chat eviction preserves the account sweep until the account retires", () => {
  const tracker = makeHistoryVersionTracker(1);
  tracker.recordGap(
    "a",
    gapPrefix({ boot: "b", streamId: "s", seq: 10 }) + "token",
  );
  for (const seq of [11, 12]) {
    tracker.commitDecision(
      "a",
      { action: "apply", hasOwnedUpdate: true, nextOwned: `v${seq}` },
      { kind: "deleteChat", chat: `c${seq}`, seq },
      "b",
      "s",
    );
  }
  assertEquals(tracker.nextRowFloor("a", "c11", null), [["stream", "s", 10]]);
  tracker.forget(() => true);
  assertEquals(tracker.nextRowFloor("a", "c12", null), undefined);
});

Deno.test("matchesOwnedVersion and makeHistoryVersionTracker enforce single-owner baselines", () => {
  const prefix = gapPrefix({ boot: "b", streamId: "s", seq: 10 });
  assertEquals(matchesOwnedVersion("v1", "", "v1"), true);
  assertEquals(matchesOwnedVersion("v1", "", "v2"), false);
  assertEquals(matchesOwnedVersion(UNOBSERVED, prefix, `${prefix}a`), false);
  assertEquals(matchesOwnedVersion(undefined, "", null), false);
  assertEquals(
    matchesOwnedVersion(`${prefix}a`, prefix, `${prefix}b`),
    true,
  );

  const tracker = makeHistoryVersionTracker(3);
  assertEquals(tracker.writableVersion("a", "", { version: "v1" }), null);
  assertEquals(tracker.beginFirstWrite("a"), true);
  assertEquals(tracker.beginFirstWrite("a"), false);
  assertEquals(tracker.writableVersion("a", "", { version: "v1" }), null);
  tracker.adopt("a", "v1");
  assertEquals(tracker.writableVersion("a", "", { version: "v1" }), "v1");
  assertEquals(tracker.writableVersion("a", "", null), null);

  tracker.recordGap("a", null);
  assertEquals(tracker.writableVersion("a", "", { version: "v1" }), null);

  tracker.forget((acct: string) => acct === "a");
  tracker.observeRead("a", undefined, { messages: [{ id: "1" }] });
  assertEquals(tracker.writableVersion("a", "", { version: "" }), null);

  tracker.forget((acct: string) => acct === "a");
  tracker.observeRead("a", { version: "" }, undefined);
  assertEquals(tracker.writableVersion("a", "", { version: "" }), "");
});

Deno.test("decideRedaction handles duplicates, bounded window eviction, privacy and maxRedactions=1", () => {
  const makeLog = (seqs: number[]) =>
    seqs.map((seq) => ({
      position: JSON.stringify(["stream", "s", seq]),
      previous: `v${seq - 1}`,
      version: `v${seq}`,
    }));

  // Duplicate advances exactly one link when previous matches.
  const dupAdvance = decideRedaction({
    hasBaseline: true,
    owned: "v1",
    lru: { version: "v3", redactions: makeLog([2, 3]) },
    row: { messages: [{ id: "m" }] },
    event: { kind: "deleteChat", chat: "one", seq: 2 },
    boot: "b",
    stream: "s",
    mintVersion: () => "unused",
    maxRedactions: 3,
  });
  assertEquals(dupAdvance, {
    action: "skip",
    hasOwnedUpdate: true,
    nextOwned: "v2",
  });

  // Duplicate without baseline fences as UNOBSERVED.
  const dupUnset = decideRedaction({
    hasBaseline: false,
    owned: undefined,
    lru: { version: "v3", redactions: makeLog([2, 3]) },
    row: { messages: [{ id: "m" }] },
    event: { kind: "deleteChat", chat: "one", seq: 2 },
    boot: "b",
    stream: "s",
    mintVersion: () => "unused",
    maxRedactions: 3,
  });
  assertEquals(dupUnset, {
    action: "skip",
    hasOwnedUpdate: true,
    nextOwned: UNOBSERVED,
  });

  // Evicted deleteChat on revived row (floor >= seq) skips without mutating.
  const evictedRevived = decideRedaction({
    hasBaseline: true,
    owned: "v0",
    lru: { version: "v4", redactions: makeLog([2, 3, 4]) },
    row: { messages: [{ id: "new" }], floor: [["stream", "s", 1]] },
    event: { kind: "deleteChat", chat: "one", seq: 1 },
    boot: "b",
    stream: "s",
    mintVersion: () => "unused",
    maxRedactions: 3,
  });
  assertEquals(evictedRevived, { action: "skip", hasOwnedUpdate: false });

  // Evicted deleteChat on mixed boot+stream log still detects oldest stream seq.
  const mixedLog = [
    { position: '["boot","b-other",1]', previous: "v0", version: "v1" },
    { position: "{malformed", previous: "v1", version: "v2" },
    ...makeLog([5]),
  ];
  const evictedMixed = decideRedaction({
    hasBaseline: true,
    owned: "v0",
    lru: { version: "v5", redactions: mixedLog },
    row: { messages: [{ id: "new" }], floor: [["stream", "s", 4]] },
    event: { kind: "deleteChat", chat: "one", seq: 4 },
    boot: "b",
    stream: "s",
    mintVersion: () => "unused",
    maxRedactions: 3,
  });
  assertEquals(evictedMixed, { action: "skip", hasOwnedUpdate: false });

  // Evicted deleteChat without birth proof MUST apply for privacy.
  const evictedUnproven = decideRedaction({
    hasBaseline: true,
    owned: "v0",
    lru: { version: "v4", redactions: makeLog([2, 3, 4]) },
    row: { messages: [{ id: "old" }] },
    event: { kind: "deleteChat", chat: "one", seq: 1 },
    boot: "b",
    stream: "s",
    mintVersion: () => "v5",
    maxRedactions: 3,
  });
  assertEquals(evictedUnproven.action, "apply");
  assertEquals(evictedUnproven.hasOwnedUpdate, false);
  assertEquals(evictedUnproven.version, "v5");
  assertEquals(evictedUnproven.redactions?.length, 3);

  // Evicted deleteChat from an unobserved tab (!hasBaseline) fences as UNOBSERVED
  // whether skipped (obsolete) or applied (privacy).
  const evictedUnsetSkip = decideRedaction({
    hasBaseline: false,
    owned: undefined,
    lru: { version: "v4", redactions: makeLog([2, 3, 4]) },
    row: { messages: [{ id: "new" }], floor: [["stream", "s", 1]] },
    event: { kind: "deleteChat", chat: "one", seq: 1 },
    boot: "b",
    stream: "s",
    mintVersion: () => "unused",
    maxRedactions: 3,
  });
  assertEquals(evictedUnsetSkip, {
    action: "skip",
    hasOwnedUpdate: true,
    nextOwned: UNOBSERVED,
  });

  const evictedUnsetApply = decideRedaction({
    hasBaseline: false,
    owned: undefined,
    lru: { version: "v4", redactions: makeLog([2, 3, 4]) },
    row: { messages: [{ id: "old" }] },
    event: { kind: "deleteChat", chat: "one", seq: 1 },
    boot: "b",
    stream: "s",
    mintVersion: () => "v5",
    maxRedactions: 3,
  });
  assertEquals(evictedUnsetApply.action, "apply");
  assertEquals(evictedUnsetApply.hasOwnedUpdate, true);
  assertEquals(evictedUnsetApply.nextOwned, UNOBSERVED);

  // Evicted unsend/deleteMessage still respect message-level target presence.
  const evictedUnsendPresent = decideRedaction({
    hasBaseline: true,
    owned: "v0",
    lru: { version: "v4", redactions: makeLog([2, 3, 4]) },
    row: {
      messages: [{ id: "m1", unsent: false }],
      floor: [["stream", "s", 4]],
    },
    event: { kind: "unsend", chat: "one", messageId: "m1", seq: 1 },
    boot: "b",
    stream: "s",
    mintVersion: () => "v5",
    maxRedactions: 3,
  });
  assertEquals(evictedUnsendPresent.action, "apply");

  // maxRedactions=1 stays strictly bounded to 1 entry.
  const capOne = decideRedaction({
    hasBaseline: true,
    owned: "v1",
    lru: { version: "v1", redactions: makeLog([1]) },
    row: { messages: [{ id: "m1" }] },
    event: { kind: "deleteMessage", chat: "one", messageId: "m1", seq: 2 },
    boot: "b",
    stream: "s",
    mintVersion: () => "v2",
    maxRedactions: 1,
  });
  assertEquals(capOne.action, "apply");
  assertEquals(capOne.redactions?.length, 1);
  assertEquals(capOne.redactions?.[0]?.position, '["stream","s",2]');

  // Unobserved tab with < maxRedactions entries fences to UNOBSERVED for older or unpositioned events.
  const unseenOlderBelowCap = decideRedaction({
    hasBaseline: false,
    owned: undefined,
    lru: { version: "v25", redactions: makeLog([25]) },
    row: { messages: [{ id: "m1" }] },
    event: { kind: "unsend", chat: "other", messageId: "m1", seq: 20 },
    boot: "b",
    stream: "s",
    mintVersion: () => "vB",
    maxRedactions: 1000,
  });
  assertEquals(unseenOlderBelowCap.action, "apply");
  assertEquals(unseenOlderBelowCap.hasOwnedUpdate, true);
  assertEquals(unseenOlderBelowCap.nextOwned, UNOBSERVED);

  const unseenUnpositionedExisting = decideRedaction({
    hasBaseline: false,
    owned: undefined,
    lru: { version: "v25", redactions: makeLog([25]) },
    row: { messages: [{ id: "m1" }] },
    event: { kind: "deleteChat", chat: "other" },
    boot: "",
    stream: "",
    mintVersion: () => "vB",
  });
  assertEquals(unseenUnpositionedExisting.action, "apply");
  assertEquals(unseenUnpositionedExisting.hasOwnedUpdate, true);
  assertEquals(unseenUnpositionedExisting.nextOwned, UNOBSERVED);

  // Unobserved tab with a newer positioned event adopts the minted version.
  const unseenNewerPositioned = decideRedaction({
    hasBaseline: false,
    owned: undefined,
    lru: { version: "v25", redactions: makeLog([25]) },
    row: { messages: [{ id: "m1" }] },
    event: { kind: "deleteMessage", chat: "one", messageId: "m1", seq: 26 },
    boot: "b",
    stream: "s",
    mintVersion: () => "v26",
  });
  assertEquals(unseenNewerPositioned.action, "apply");
  assertEquals(unseenNewerPositioned.hasOwnedUpdate, true);
  assertEquals(unseenNewerPositioned.nextOwned, "v26");

  // Post-gap deleteChat with 0 redactions in log still honors gap position.
  const postGapZeroRedactions = decideRedaction({
    hasBaseline: true,
    owned: "v0",
    lru: { version: '["b","s",10]:nonceA', redactions: [] },
    row: { messages: [{ id: "post-gap" }], floor: [["stream", "s", 10]] },
    event: { kind: "deleteChat", chat: "one", seq: 5 },
    boot: "b",
    stream: "s",
    mintVersion: () => "unused",
  });
  assertEquals(postGapZeroRedactions, {
    action: "skip",
    hasOwnedUpdate: false,
  });

  // Out-of-order redactions do not fool maxSeqForScope into underestimating disk position.
  const outOfOrderLog = [
    { position: '["stream","s",5]', previous: "v0", version: "v5" },
    ...makeLog([21, 22]),
  ];
  const outOfOrderEvicted = decideRedaction({
    hasBaseline: true,
    owned: "v0",
    lru: { version: "v22", redactions: outOfOrderLog },
    row: { messages: [{ id: "revived" }], floor: [["stream", "s", 20]] },
    event: { kind: "deleteChat", chat: "one", seq: 20 },
    boot: "b",
    stream: "s",
    mintVersion: () => "unused",
    maxRedactions: 3,
  });
  assertEquals(outOfOrderEvicted, { action: "skip", hasOwnedUpdate: false });

  // Pre-gap deleteMessage and unsend also respect row.floor when lru.version is a plain nonce.
  for (
    const event of [
      { kind: "deleteMessage", chat: "one", messageId: "gone", seq: 10 },
      { kind: "unsend", chat: "one", messageId: "gone", seq: 9 },
    ]
  ) {
    assertEquals(
      decideRedaction({
        hasBaseline: true,
        owned: "v0",
        lru: { version: "plain-nonce", redactions: [] },
        row: { messages: [{ id: "post-gap" }], floor: [["stream", "s", 10]] },
        event,
        boot: "b",
        stream: "s",
        mintVersion: () => "unused",
      }),
      { action: "skip", hasOwnedUpdate: false },
    );
    assertEquals(
      decideRedaction({
        hasBaseline: false,
        owned: undefined,
        lru: { version: "plain-nonce", redactions: [] },
        row: { messages: [{ id: "post-gap" }], floor: [["stream", "s", 10]] },
        event,
        boot: "b",
        stream: "s",
        mintVersion: () => "unused",
      }),
      { action: "skip", hasOwnedUpdate: true, nextOwned: UNOBSERVED },
    );
  }

  // Persisted lru.gap protects uncached chats even after plain-nonce redactions evict log entries.
  const crossChatPreGap = decideRedaction({
    hasBaseline: false,
    owned: undefined,
    lru: {
      version: "v200",
      gap: ["stream", "s1", 10],
      redactions: [{
        position: '["stream","s2",2]',
        previous: "v199",
        version: "v200",
      }],
    },
    row: null,
    event: { kind: "deleteMessage", chat: "uncached", messageId: "m1", seq: 8 },
    boot: "b1",
    stream: "s1",
    mintVersion: () => "unused",
  });
  assertEquals(crossChatPreGap, {
    action: "skip",
    hasOwnedUpdate: true,
    nextOwned: UNOBSERVED,
  });
});
