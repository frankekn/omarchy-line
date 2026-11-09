/**
 * Ops 50/51 (a call ringing, a call cancelled) as a journal line: whether
 * this login hears calls at all is read off these lines. Every operation here
 * is synthetic.
 *
 *   deno test -A callop_test.ts
 */
import { assert, assertEquals } from "@std/assert";
import { callOpLine } from "./modules/protocol.ts";

const CALLER = "u" + "1".repeat(32);
const TOKEN = "tok_secret123";

Deno.test("a ringing 1:1 call logs its kind and nothing it carries", () => {
  const line = callOpLine({
    type: "NOTIFIED_RECEIVED_CALL",
    createdTime: 1794234057091n,
    param1: CALLER,
    param2: TOKEN,
    param3: JSON.stringify({
      k: "CA",
      n: TOKEN,
      vs: "callid42",
      h: "203.0.113.7",
      p: 8000,
      vc: '{"mpkey":"secret"}',
    }),
  });
  assert(line !== null);
  assert(
    /^\[call\] NOTIFIED_RECEIVED_CALL CA - 1794234057091 \d+$/.test(line),
    line,
  );
  for (const secret of [CALLER, TOKEN, "callid42", "203.0.113.7", "mpkey"]) {
    assert(!line.includes(secret), secret);
  }
});

Deno.test("a group call and a cancel are told apart", () => {
  assert(
    callOpLine({
      type: "NOTIFIED_RECEIVED_CALL",
      param3: JSON.stringify({ k: "CV", g: "c" + "0".repeat(32) }),
    })?.startsWith("[call] NOTIFIED_RECEIVED_CALL CV group "),
  );
  assert(
    callOpLine({ type: "CANCEL_CALL", param1: CALLER, param3: "TIMEOUT" })
      ?.startsWith("[call] CANCEL_CALL - - - "),
  );
});

Deno.test("odd param3 values stay out of the line; other ops log nothing", () => {
  const line = callOpLine({
    type: "NOTIFIED_RECEIVED_CALL",
    param3: JSON.stringify({ k: "x y\n[call] fake" }),
  });
  assert(line?.startsWith("[call] NOTIFIED_RECEIVED_CALL - - - "), line ?? "");
  assertEquals(
    callOpLine({ type: "CANCEL_CALL", createdTime: "1e3" })?.split(" ")[4],
    "-",
  );
  assertEquals(
    callOpLine({ type: "NOTIFIED_RECEIVED_CALL" })?.split(" ")[2],
    "-",
  );
  assertEquals(callOpLine({ type: "RECEIVE_MESSAGE", param3: "{}" }), null);
  assertEquals(callOpLine({}), null);
});
