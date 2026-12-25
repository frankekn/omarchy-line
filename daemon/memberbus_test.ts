import { assertEquals } from "@std/assert";
import type { LocalBridgeBus } from "./bridge-contract.ts";
import { loadBlock } from "./slice_helper.ts";

Deno.test("local members bus refuses a result retired after the handler's last check", async () => {
  const m = await loadBlock<{ createLocalBridgeBus(): LocalBridgeBus }>(
    "localbridge",
    `
import {type LocalBridgeBus, type EventsCursor, replayGap} from "${
      new URL("./bridge-contract.ts", import.meta.url).href
    }";
import {BRIDGE_BACKGROUND_COMMANDS as PANEL_BACKGROUND_COMMANDS, BRIDGE_LOOKUP_COMMANDS as PANEL_LOOKUP_COMMANDS, BRIDGE_SESSION_INDEPENDENT_COMMANDS as PANEL_SESSION_INDEPENDENT_COMMANDS, BRIDGE_MEDIA_BUSY_TEXT as PANEL_MEDIA_BUSY_TEXT} from "${
      new URL("./bridge-contract.ts", import.meta.url).href
    }";
import {WorkLane} from "${new URL("./runtime.ts", import.meta.url).href}";
type Json = Record<string, unknown>;
let client: object | null = {};
let sessionGeneration = 1;
let retirement = new AbortController();
function panelMediaRetirementSignal() { return retirement.signal; }
const panelMediaLane = new WorkLane(4);
async function handle(_req: Json, _signal?: AbortSignal) {
  queueMicrotask(() => {
    client = null;
    sessionGeneration++;
    retirement.abort();
    retirement = new AbortController();
  });
  return {ok: true, data: [{mid: "ustub-retired", name: "Old stub member"}]};
}
const timings = {record(_key: string, _ms: number) {}};
const debugLog = { emit(..._args: unknown[]) {}, capture(..._args: unknown[]) {} };
function classifyLoginError(_error: unknown) { return "unknown"; }
function haltForRestriction(_error: unknown) {}
function errorLine(error: unknown) { return String(error); }
function refusalText(error: unknown) { return String(error); }
type PushEntry = {send: (line: string) => void; filter: unknown};
const panelPushers = new Set<PushEntry>();
const eventLog = {streamId: () => "stub", lastSeq: () => 0, since: () => ({events: [], truncated: false})};
const BOOT_ID = "stub-boot";
function captureSessionValidity() {
  const owner = client;
  const generation = sessionGeneration;
  return () => owner === client && generation === sessionGeneration;
}
function sanitizeCommandReply(_cmd: string, reply: Json, _background: boolean) { return reply; }
function enrichWireError(reply: Json) { return reply; }
function reportCommandFailure(_cmd: string, _error: unknown, _background: boolean) {}
function notePanelOpened() {}
function notePanelClosed() {}
`,
  );
  const reply = await m.createLocalBridgeBus().dispatch({
    id: 1,
    cmd: "members",
  });
  assertEquals(reply.ok, false);
  assertEquals("data" in reply, false);
});
