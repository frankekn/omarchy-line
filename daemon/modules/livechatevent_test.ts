/**
 * A group event that arrives live, through the daemon's own modules: the push
 * path has to look the members up itself, because conversion never does.
 */
import "../statehome_helper.ts";
import { assertEquals } from "@std/assert";
import type { Client } from "@evex/linejs";
import { nameCache } from "./caches.ts";
import type { TalkMsg } from "./types.ts";
import { prepareIncomingMessage } from "./push.ts";
import {
  bumpSessionGeneration,
  sessionGeneration,
  setClient,
} from "./session.ts";
import { haltForRestriction, liftRestriction } from "./restriction.ts";
import { me, setMe } from "./state.ts";

const id = (n: number) => "u" + String(n).padStart(32, "0");
const GROUP = "c" + "0".repeat(32);
const ANN = id(1);

function setup(names: Record<string, string>, onAsk = () => {}) {
  const batches: string[][] = [];
  const single: string[] = [];
  const client = {
    getUser: (mid: string) => {
      single.push(mid);
      return Promise.reject(new Error("not here"));
    },
    base: {
      push: { conns: [], initializeConn() {} },
      talk: {
        getContactsV2: ({ mids }: { mids: string[] }) => {
          batches.push(mids);
          onAsk();
          return Promise.resolve({
            contacts: Object.fromEntries(
              mids.filter((mid) => names[mid]).map((
                mid,
              ) => [mid, { contact: { displayName: names[mid] } }]),
            ),
          });
        },
      },
    },
  } as unknown as Client;
  nameCache.clear();
  nameCache.set(ANN, "Ann");
  setClient(client);
  return { client, batches, single };
}

function arriving(LOC_KEY: string, members: string[]): TalkMsg {
  return {
    raw: {
      id: "1",
      from: ANN,
      to: GROUP,
      toType: "GROUP",
      createdTime: 1700000000000,
      contentType: "CHATEVENT",
      contentMetadata: {
        LOC_KEY,
        LOC_ARGS: `${ANN}\x1e${members.join("\x1f")}`,
      },
    },
    text: null,
  } as unknown as TalkMsg;
}

async function withAccount(run: () => Promise<void>) {
  const before = me;
  setMe({ mid: id(9), displayName: "Me" });
  try {
    await run();
  } finally {
    setClient(null);
    setMe(before);
    nameCache.clear();
  }
}

Deno.test("a live invitation shows its members after one batch", () =>
  withAccount(async () => {
    const line = setup({ [id(2)]: "Bea", [id(3)]: "Cai" });
    const { prepared } = await prepareIncomingMessage(
      arriving("C_MI", [id(2), id(3)]),
      line.client,
      sessionGeneration,
    );
    assertEquals(line.batches, [[id(2), id(3)]]);
    assertEquals(line.single, []);
    assertEquals(prepared?.message.text, "Ann邀請Bea、Cai加入群組");
  }));

Deno.test("a live event counts the members LINE has no name for", () =>
  withAccount(async () => {
    const line = setup({});
    const { prepared } = await prepareIncomingMessage(
      arriving("C_MI", [id(2), id(3)]),
      line.client,
      sessionGeneration,
    );
    assertEquals(line.batches.length, 1);
    assertEquals(line.single, []);
    assertEquals(prepared?.message.text, "Ann邀請2 位成員加入群組");
  }));

Deno.test("a live event whose account left during the lookup is dropped", () =>
  withAccount(async () => {
    const line = setup({ [id(2)]: "Bea" }, () => bumpSessionGeneration());
    const { prepared } = await prepareIncomingMessage(
      arriving("C_MI", [id(2)]),
      line.client,
      sessionGeneration,
    );
    assertEquals(prepared, null);
  }));

Deno.test("a live event asks LINE for nothing while the account is restricted", () =>
  withAccount(async () => {
    const line = setup({ [id(2)]: "Bea" });
    haltForRestriction(new Error("ABUSE_BLOCK"));
    try {
      const { prepared } = await prepareIncomingMessage(
        arriving("C_MI", [id(2)]),
        line.client,
        sessionGeneration,
      );
      assertEquals(line.batches, []);
      assertEquals(line.single, []);
      assertEquals(prepared?.message.text, "Ann邀請一位成員加入群組");
    } finally {
      liftRestriction();
    }
  }));
