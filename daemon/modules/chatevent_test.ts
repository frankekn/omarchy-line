import { assert, assertEquals } from "@std/assert";
import { loadBlocks } from "../slice_helper.ts";
import { chatEventPeople, chatEventText, readChatEvent } from "./chatevent.ts";
import type { PluginMessage } from "./types.ts";

const ACTOR = "u" + "a".repeat(32);
const SENDER = "u" + "b".repeat(32);

type Metadata = Record<string, unknown>;
interface Fixture {
  raw: {
    id: string;
    from: string;
    contentType: string;
    contentMetadata: Metadata;
  };
  readonly text: string | null;
}
interface ConversionModule {
  convert(message: Fixture): Promise<PluginMessage>;
  convertFromHistory(message: Fixture): Promise<PluginMessage>;
  batches: string[][];
  lookups: string[];
  setName(name: string): void;
  switchAccount(): void;
  clearAccount(): void;
  changeDuringLookup(): void;
  bindings: Map<string, string>;
  becomeAccount(mid: string): void;
}

function event(
  meta: Metadata = { LOC_KEY: "C_MA", LOC_ARGS: ACTOR },
  text: string | null = null,
  contentType = "CHATEVENT",
): Fixture {
  return {
    raw: { id: "1", from: SENDER, contentType, contentMetadata: meta },
    text,
  };
}

async function converter(): Promise<ConversionModule> {
  const prelude = `
let client = {};
let sessionGeneration = 1;
let name = "小葵";
let switchDuringLookup = false;
export const lookups = [];
export function setName(value) { name = value; }
export function switchAccount() { client = {}; sessionGeneration++; }
export function clearAccount() { client = null; }
export function changeDuringLookup() { switchDuringLookup = true; }
function sessionIsCurrent(owner, generation) {
  return owner === client && generation === sessionGeneration;
}
async function resolveName(mid, owner, generation) {
  lookups.push(mid);
  if (!owner || !sessionIsCurrent(owner, generation)) return mid;
  if (mid === ${JSON.stringify(SENDER)}) return "Sender";
  if (switchDuringLookup) switchAccount();
  return sessionIsCurrent(owner, generation) ? name : mid;
}
export const nameCache = new Map();
export const batches = [];
async function warmNames(mids) {
  if (!mids.length) return;
  batches.push(mids);
  for (const mid of mids) nameCache.set(mid, name);
}
const goneMedia = new Set();
function rememberRaw() {}
import { messageRequestId, parseSticonMeta } from ${
    JSON.stringify(new URL("./protocol.ts", import.meta.url).href)
  };
import { chatEventPeople, chatEventText, readChatEvent } from ${
    JSON.stringify(new URL("./chatevent.ts", import.meta.url).href)
  };
export const bindings = new Map();
const sentRequests = { lookup(id) { return bindings.get(id); } };
let myMid = ${JSON.stringify(ACTOR)};
export function becomeAccount(mid) { myMid = mid; }
function isMe(mid) { return mid === myMid; }
function applyPostNotification() {}
function parseMentionMeta() { return []; }
function fileNameOf() { return ""; }
async function e2eeFilePayload() { return null; }
function previewableMessage() { return false; }
function avatarNow() {}
function finalizeMessageState() {}
export function convert(message) {
  return toPluginMessage(message, "c-test", false);
}
export function convertFromHistory(message) {
  return toPluginMessage(message, "c-test", false, client, 1, true);
}
`;
  return await loadBlocks<ConversionModule>(
    ["mediastate", "messageconvert"],
    prelude,
  );
}

Deno.test("C_MA resolves its argument actor instead of the sender", async () => {
  const m = await converter();
  const out = await m.convert(event());
  assertEquals(out.chatEvent, { kind: "announcement", actor: "小葵" });
  assertEquals(out.text, "小葵設定了公告");
  assertEquals(out.fromName, "Sender");
  assertEquals(m.lookups, [SENDER, ACTOR]);
});

Deno.test("announcement preserves supplied text and replaces only placeholders", async () => {
  const m = await converter();
  for (const text of ["", "CHATEVENT", "chatevent", "自訂事件內容"]) {
    const out = await m.convert(event(undefined, text));
    assertEquals(
      out.chatEvent?.kind,
      text === "自訂事件內容" ? undefined : "announcement",
    );
    assertEquals(out.text, text === "自訂事件內容" ? text : "小葵設定了公告");
  }
});

Deno.test("unrecognized or malformed events do not invent meaning or look up arguments", async () => {
  const m = await converter();
  const bad: Metadata[] = [
    {},
    { LOC_KEY: "C_MI", LOC_ARGS: ACTOR },
    { LOC_KEY: "C_UNKNOWN", LOC_ARGS: ACTOR },
    { LOC_KEY: ["C_MA"], LOC_ARGS: ACTOR },
    { LOC_KEY: "C_MA" },
    ...[
      null,
      42,
      {},
      [ACTOR],
      "",
      "小葵",
      "u-nope",
      "a".repeat(10000),
      ACTOR + "\x1e",
      ACTOR + "\x1f",
      ACTOR + "\x1e" + SENDER,
      ACTOR + "\x1f" + SENDER,
      " " + ACTOR,
      ACTOR + "\n",
      "c" + "a".repeat(32),
    ].map((LOC_ARGS) => ({ LOC_KEY: "C_MA", LOC_ARGS })),
  ];
  for (const meta of bad) {
    const out = await m.convert(event(meta));
    assertEquals(out.chatEvent, undefined);
    assertEquals(out.text, "");
  }
  const otherType = await m.convert(event(undefined, null, "NONE"));
  assertEquals(otherType.chatEvent, undefined);
  assert(m.lookups.every((mid) => mid === SENDER));
});

Deno.test("only a readable text message carries its LINE emoji", async () => {
  const m = await converter();
  // S/E fit inside the recall text too, so only the guard keeps them off it.
  const REPLACE = JSON.stringify({
    sticon: {
      resources: [{
        S: 0,
        E: 3,
        productId: "5ac1bfd5040ab15980c9b435",
        sticonId: "001",
      }],
    },
  });
  const text = await m.convert(event({ REPLACE }, "(a) hi", "NONE"));
  assertEquals(text.sticons?.map((s) => [s.start, s.end]), [[0, 3]]);
  const recalled = await m.convert(
    event({ REPLACE, UNSENT: "true" }, "(a) hi", "NONE"),
  );
  assertEquals(recalled.text, "已收回訊息");
  assertEquals(recalled.sticons, undefined);
  const flex = await m.convert(event({ REPLACE }, "(a) hi", "FLEX"));
  assertEquals(flex.sticons, undefined);
});

Deno.test("recalls and decrypt failures take precedence over event metadata", async () => {
  const m = await converter();
  for (const key of ["UNSENT", "SILENTLY_UNSENT"]) {
    const out = await m.convert(event({
      LOC_KEY: "C_MA",
      LOC_ARGS: ACTOR,
      [key]: "true",
      e2eeVersion: "2",
    }));
    assertEquals(out.chatEvent, undefined);
    assertEquals(out.text, "已收回訊息");
    assertEquals(out.unsent, true);
    assertEquals(out.decryptFailed, false);
  }
  const encrypted = await m.convert(event({
    LOC_KEY: "C_MA",
    LOC_ARGS: ACTOR,
    e2eeVersion: "2",
  }));
  assertEquals(encrypted.chatEvent, undefined);
  assertEquals(encrypted.text, "");
  assertEquals(encrypted.decryptFailed, true);
  const broken = event();
  Object.defineProperty(broken, "text", {
    get() {
      throw new Error("synthetic decrypt failure");
    },
  });
  const failed = await m.convert(broken);
  assertEquals(failed.chatEvent, undefined);
  assertEquals(failed.text, "");
  assertEquals(failed.decryptFailed, true);
  assert(m.lookups.every((mid) => mid === SENDER));
});

Deno.test("unresolved or unsafe names never expose member IDs", async () => {
  const m = await converter();
  for (
    const name of [
      ACTOR,
      SENDER,
      "",
      "  ",
      "x".repeat(201),
      "name\nspoof",
      "member " + ACTOR,
    ]
  ) {
    m.setName(name);
    const out = await m.convert(event());
    assertEquals(out.chatEvent, { kind: "announcement", actor: "" });
    assertEquals(out.text, "成員設定了公告");
  }
  m.setName("  小葵  ");
  assertEquals((await m.convert(event())).chatEvent?.actor, "小葵");
});

Deno.test("event conversion does not publish names across account changes", async () => {
  const m = await converter();
  m.changeDuringLookup();
  const stale = await m.convert(event());
  assertEquals(stale.chatEvent, undefined);
  assertEquals(stale.text, "");
  m.clearAccount();
  const offline = await m.convert(event());
  assertEquals(offline.chatEvent, undefined);
  assertEquals(offline.text, "");
  assertEquals(m.lookups, [SENDER, ACTOR, SENDER]);
});

function ownText(from: string, meta: Metadata = {}): Fixture {
  return {
    raw: { id: "1", from, contentType: "NONE", contentMetadata: meta },
    text: "好",
  };
}

Deno.test("a local send binding reaches only a message this account sent", async () => {
  const m = await converter();
  m.bindings.set("1", "req-1");
  assertEquals((await m.convert(ownText(ACTOR))).requestId, "req-1");
  // Message ids are LINE-global: after an account switch the same message
  // is someone else's in a group both accounts share.
  m.becomeAccount(SENDER);
  assertEquals((await m.convert(ownText(ACTOR))).requestId, undefined);
});

Deno.test("a legacy metadata token counts only on this account's own message", async () => {
  const m = await converter();
  const meta = { ENIL_REQUEST_ID: "req-legacy" };
  assertEquals((await m.convert(ownText(ACTOR, meta))).requestId, "req-legacy");
  assertEquals((await m.convert(ownText(SENDER, meta))).requestId, undefined);
  // A message stored with the token keeps it even if a binding names it too.
  m.bindings.set("1", "req-local");
  assertEquals((await m.convert(ownText(ACTOR, meta))).requestId, "req-legacy");
});

const OTHER = "u" + "c".repeat(32);

Deno.test("members cost one batch when an event arrives and none in a page", async () => {
  const invite = event({
    LOC_KEY: "C_MI",
    LOC_ARGS: `${SENDER}\x1e${ACTOR}\x1f${OTHER}`,
  });
  const live = await converter();
  live.becomeAccount("u" + "f".repeat(32));
  assertEquals(
    (await live.convert(invite)).text,
    "Sender邀請小葵、小葵加入群組",
  );
  assertEquals(live.batches, [[ACTOR, OTHER]]);
  const page = await converter();
  page.becomeAccount("u" + "f".repeat(32));
  assertEquals(
    (await page.convertFromHistory(invite)).text,
    "Sender邀請2 位成員加入群組",
  );
  assertEquals(page.batches, []);
  assertEquals([...new Set(page.lookups)], [SENDER]);
});

const names = new Map([
  [SENDER, "小明"],
  [ACTOR, "小葵"],
  [OTHER, "小華"],
]);
const nameOf = (mid: string) => Promise.resolve(names.get(mid) ?? mid);
const knownName = (mid: string) => names.get(mid) ?? "";
async function read(LOC_KEY: string, LOC_ARGS?: unknown, from = SENDER) {
  const found = await readChatEvent(
    { LOC_KEY, LOC_ARGS },
    from,
    nameOf,
    knownName,
  );
  return found && { ...found, text: chatEventText(found) };
}

Deno.test("joining, leaving, inviting, removing and renaming read as sentences", async () => {
  for (const key of ["C_MJ", "A_MJ", "A_MC"]) {
    assertEquals((await read(key))?.text, "小明加入了群組");
  }
  for (const key of ["C_ML", "A_ML"]) {
    assertEquals((await read(key))?.text, "小明退出了群組");
  }
  for (const key of ["C_MI", "C_GI", "A_MI"]) {
    assertEquals(await read(key, `${SENDER}\x1e${ACTOR}\x1f${OTHER}`), {
      kind: "invite",
      actor: "小明",
      members: ["小葵", "小華"],
      count: 2,
      text: "小明邀請小葵、小華加入群組",
    });
  }
  assertEquals(
    (await read("C_IC", `${SENDER}\x1e${ACTOR}`))?.text,
    "小明取消了對小葵的邀請",
  );
  // The one who removed them can be repeated beside the removed person.
  for (const args of [ACTOR, `${SENDER}\x1e${ACTOR}`]) {
    assertEquals((await read("C_MR", args))?.text, "小明將小葵移出了群組");
  }
  assertEquals(await read("C_PN", `${SENDER}\x1e 週末 $& 登山 `), {
    kind: "rename",
    actor: "小明",
    name: "週末 $& 登山",
    text: "小明將群組名稱改為「週末 $& 登山」",
  });
});

Deno.test("a large invitation names a few people and counts the rest", async () => {
  const people = Array.from(
    { length: 40 },
    (_, i) => "u" + String(i).padStart(32, "0"),
  );
  const looked: string[] = [];
  const event = await readChatEvent(
    { LOC_KEY: "C_MI", LOC_ARGS: `${SENDER}\x1e${people.join("\x1f")}` },
    SENDER,
    () => Promise.resolve("小明"),
    (mid) => {
      looked.push(mid);
      return `M${looked.length + 1}`;
    },
  );
  assertEquals(looked, people.slice(0, 5));
  assertEquals(
    chatEventPeople(
      { LOC_KEY: "C_MI", LOC_ARGS: `${SENDER}\x1e${people.join("\x1f")}` },
      SENDER,
    ),
    people.slice(0, 5),
  );
  assertEquals(
    event && chatEventText(event),
    "小明邀請M2、M3、M4、M5、M6等 40 人加入群組",
  );
});

Deno.test("unknown members are counted and never shown as an ID", async () => {
  const stranger = "u" + "d".repeat(32);
  assertEquals(
    (await read("C_MR", stranger))?.text,
    "小明將一位成員移出了群組",
  );
  assertEquals(
    (await read("C_MI", `${SENDER}\x1e${stranger}\x1f${ACTOR}`))?.text,
    "小明邀請小葵等 2 人加入群組",
  );
  assertEquals(
    (await read("C_MJ", undefined, stranger))?.text,
    "成員加入了群組",
  );
});

Deno.test("a layout that was never seen stays undecoded", async () => {
  for (
    const [key, args, from] of [
      ["C_MI", ACTOR],
      ["C_MI", `${SENDER}\x1e`],
      ["C_MI", `${SENDER}\x1e${ACTOR}\x1e${OTHER}`],
      ["C_MI", `${SENDER}\x1ename`],
      ["C_MR", SENDER],
      ["C_MR", `${ACTOR}\x1e${OTHER}`],
      ["C_PN", SENDER],
      ["C_PN", `${SENDER}\x1e  `],
      ["C_PN", `${SENDER}\x1ea\nb`],
      ["C_PN", `${SENDER}\x1e${ACTOR}`],
      ["C_MJ", undefined, "not-a-member"],
      ["C_XX", `${SENDER}\x1e${ACTOR}`],
      ["C_MI", "x".repeat(9000)],
    ] as [string, unknown, string?][]
  ) {
    assertEquals(await read(key, args, from), null, `${key} ${args}`);
  }
});
