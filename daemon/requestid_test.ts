import { assertEquals } from "@std/assert";
import { messageRequestId, panelRequestId } from "./modules/protocol.ts";

Deno.test("message correlation accepts only a non-empty string token", () => {
  assertEquals(
    messageRequestId({ ENIL_REQUEST_ID: "panel-1-1700000000000-7" }),
    "panel-1-1700000000000-7",
  );
  for (const value of [undefined, "", 7, false, null, {}]) {
    assertEquals(messageRequestId({ ENIL_REQUEST_ID: value }), undefined);
  }
});

Deno.test("outgoing correlation accepts only a non-empty string token", () => {
  assertEquals(
    panelRequestId({ requestId: "panel-request-11" }),
    "panel-request-11",
  );
  for (const value of [undefined, "", 7, false, null, {}]) {
    assertEquals(panelRequestId({ requestId: value }), "");
  }
});
