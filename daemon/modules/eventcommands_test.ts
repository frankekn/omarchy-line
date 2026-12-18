import { assertEquals } from "@std/assert";
import type { EventLog, EventLogPage } from "./eventlog.ts";
import { type EventPushFilter, handleEventCommand } from "./eventcommands.ts";
import type { Json } from "./types.ts";

const page: EventLogPage = {
  streamId: "stream-1",
  lastSeq: 4,
  oldestSeq: 1,
  truncated: false,
  events: [],
};

function eventLog(
  overrides: Partial<Pick<EventLog, "since">> = {},
): Pick<EventLog, "since"> {
  return {
    since: () => page,
    ...overrides,
  };
}

const validChat = (mid: string): boolean => mid === "u1";

function dispatch(
  req: Json,
  log: Pick<EventLog, "since"> = eventLog(),
  setFilter?: (filter: EventPushFilter | null) => void,
): Promise<Json> | null {
  return handleEventCommand(req, {
    eventLog: log,
    bootId: "boot-1",
    isChatMid: validChat,
    setFilter,
  });
}

Deno.test("event handler leaves unrelated commands to socket", () => {
  assertEquals(dispatch({ cmd: "ping" }), null);
});

Deno.test("event handler validates cursor, chat, and kinds", async () => {
  for (
    const [req, error] of [
      [{ cmd: "events", sinceSeq: -1 }, "sinceSeq 不對"],
      [{ cmd: "events", chat: "bad" }, "不支援的聊天室"],
      [{ cmd: "events", kinds: ["message", "BAD"] }, "kinds 不對"],
    ] as const
  ) {
    assertEquals(await dispatch(req), { ok: false, error });
  }
});

Deno.test("event handler returns durable pages with boot id", async () => {
  assertEquals(
    await dispatch({ cmd: "events", sinceSeq: "2", limit: 9 }),
    { ok: true, data: { ...page, bootId: "boot-1" } },
  );
});

Deno.test("an unrecorded live event marks the durable replay incomplete", async () => {
  const result = await handleEventCommand({ cmd: "events", sinceSeq: 4 }, {
    eventLog: eventLog(),
    liveSeq: 5,
    bootId: "boot-1",
    isChatMid: validChat,
  });
  assertEquals(result, {
    ok: true,
    data: { ...page, bootId: "boot-1", truncated: true },
  });
});

Deno.test("subscribe installs the exact live filter after paging", async () => {
  const captured: { filter: EventPushFilter | null } = { filter: null };
  assertEquals(
    await dispatch(
      {
        cmd: "subscribe",
        chat: "u1",
        kinds: ["message", "read"],
        includeChats: true,
      },
      eventLog(),
      (next) => captured.filter = next,
    ),
    { ok: true, data: { ...page, bootId: "boot-1" } },
  );
  const filter = captured.filter;
  if (filter === null) throw new Error("subscribe did not install a filter");
  assertEquals(filter.chat, "u1");
  assertEquals(filter.includeChats, true);
  assertEquals(filter.kinds, new Set(["message", "read"]));
});

Deno.test("event handler returns redacted event-log failures", async () => {
  const failure = new Error("eventlog failure");
  assertEquals(
    await dispatch(
      {
        cmd: "events",
      },
      eventLog({
        since: () => {
          throw failure;
        },
      }),
    ),
    { ok: false, error: "Error: eventlog failure" },
  );
});
