import { assert, assertEquals, assertMatch } from "@std/assert";
import { Client } from "@evex/linejs";
import { BaseClient } from "@evex/linejs/base";
import { client, logResources, setClient } from "./modules/session.ts";

Deno.test("resource samples contain only six numeric fields and stop at logout", () => {
  const base = new BaseClient({ device: "ANDROIDSECONDARY" });
  base.authToken = "fixture-secret";
  base.push.connectionAttempts = 7;
  base.push.signOnRequests[1] = [8, "fixture-request", null];
  const session = new Client(base);
  const previous = client;
  const log = console.log;
  const calls: unknown[][] = [];
  try {
    console.log = (...args) => calls.push(args);
    setClient(session);
    logResources();
    setClient(null);
    logResources();
  } finally {
    console.log = log;
    setClient(previous);
  }
  assertEquals(calls.length, 1);
  assertEquals(calls[0].length, 1);
  const sample = calls[0][0];
  assert(typeof sample === "string");
  assertMatch(
    sample,
    /^\[resources\] rss=\d+ heapUsed=\d+ external=\d+ pushConnections=0 attempts=7 pending=1$/,
  );
});
