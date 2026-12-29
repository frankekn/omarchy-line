import "./statehome_helper.ts";
import { assertEquals } from "@std/assert";
import type { Client } from "@evex/linejs";
import {
  haltForRestriction,
  liftRestriction,
  restriction,
} from "./modules/restriction.ts";
import { setClient } from "./modules/session.ts";
import { handle } from "./modules/socket.ts";
import { RESTRICTED_TEXT } from "./modules/text.ts";

Deno.test("sync, login and logout that keep the restriction are refused and do not lift it", async () => {
  const owner = {
    base: { push: { initializeConn: () => Promise.resolve(), conns: [] } },
  } as unknown as Client;
  liftRestriction();
  setClient(owner);
  try {
    haltForRestriction(new Error("EXCESSIVE_ACCESS"));
    for (const client of [owner, null]) {
      setClient(client);
      for (const cmd of ["sync", "login", "logout"]) {
        assertEquals(await handle({ cmd, keepRestriction: true }), {
          ok: false,
          error: RESTRICTED_TEXT,
        });
        assertEquals(restriction?.code, "EXCESSIVE_ACCESS");
      }
    }
  } finally {
    setClient(null);
    liftRestriction();
  }
});
