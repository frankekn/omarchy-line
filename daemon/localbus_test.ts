import "./statehome_helper.ts";
import { assert, assertEquals } from "@std/assert";
import { createEventLog } from "./modules/eventlog.ts";
import {
  createLocalBridgeBus,
  sanitizeCommandReply,
} from "./modules/socket.ts";
import { hydrateEventLog, pushEvent } from "./modules/state.ts";

Deno.test("sanitizeCommandReply strips logText and forwards it to reporter", () => {
  const calls: Array<{ cmd: string; error: unknown; background: boolean }> = [];
  const raw = {
    ok: false,
    error: "找不到檔案: /secret/user/path.png",
    logText: "找不到檔案",
  };
  const sanitized = sanitizeCommandReply(
    "sendFile",
    raw,
    false,
    (cmd, error, background) => {
      calls.push({ cmd, error, background });
    },
  );
  assertEquals(sanitized, {
    ok: false,
    code: "FILE_NOT_FOUND_PATH",
    params: { path: "/secret/user/path.png" },
    error: "找不到檔案: /secret/user/path.png",
  });
  assertEquals("logText" in sanitized, false);
  assertEquals("logText" in raw, true);
  assertEquals(calls, [{
    cmd: "sendFile",
    error: "找不到檔案",
    background: false,
  }]);
});

Deno.test("LocalBridgeBus dispatches ping, strips logText, and checks restriction on ok:false replies", async () => {
  const bus = createLocalBridgeBus();
  const ping = await bus.dispatch({ id: 1, cmd: "ping" });
  assertEquals(ping.id, 1);
  assertEquals(ping.ok, true);

  const missingPath = "/nonexistent-enil-test-path/secret.png";
  const rejected = await bus.dispatch({
    id: 2,
    cmd: "history",
    chat: missingPath,
  });
  assertEquals(rejected.id, 2);
  assertEquals(rejected.ok, false);
  assertEquals("logText" in rejected, false);

  const source = await Deno.readTextFile(
    new URL("./modules/socket.ts", import.meta.url),
  );
  const localBusBlock = source.slice(
    source.indexOf("export function createLocalBridgeBus"),
  );
  assert(localBusBlock.includes("sanitizeCommandReply("));
  assert(localBusBlock.includes("reportCommandFailure("));
});

Deno.test("state.ts records durable events into attached eventLog without socket.ts wiring", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-state-eventlog-" });
  const log = createEventLog(`${dir}/eventlog.db`);
  try {
    hydrateEventLog(log);
    const ev = pushEvent({
      kind: "read",
      chat: "c" + "0".repeat(32),
      by: "u" + "1".repeat(32),
      upTo: "12345",
    });
    const page = log.since(ev.seq - 1);
    assertEquals(page.events.length, 1);
    assertEquals(page.events[0].seq, ev.seq);
    assertEquals(page.events[0].kind, "read");
  } finally {
    log.close();
    await Deno.remove(dir, { recursive: true });
  }
});
