/**
 * Enforceable parity and behavior tests for canonical structured wire errors.
 *
 * Pins three invariants:
 *   1. Every catalogued refusal classifies deterministically (exact, prefix,
 *      parameterized) and enriches `{ ok: false, error }` replies without
 *      overwriting explicit codes or touching unknown messages.
 *   2. Every key in `WIRE_ERROR_CATALOG` exists 1-to-1 in QML's `Strings.js`
 *      (`WIRE_CODE_EN`) and Web UI's `i18n.js` (`wireErrors`).
 *   3. No duplicate Traditional Chinese templates exist in `WIRE_ERROR_CATALOG`.
 */
import { assert, assertEquals } from "@std/assert";
import {
  classifyWireError,
  enrichWireError,
  formatWireErrorText,
  WIRE_ERROR_CATALOG,
  type WireErrorCode,
  wireErrorReply,
} from "./wire-errors.ts";

Deno.test("classifyWireError and formatWireErrorText handle exact, prefix, and parameterized refusals", () => {
  assertEquals(classifyWireError("尚未登入"), { code: "NOT_LOGGED_IN" });
  assertEquals(
    formatWireErrorText("NOT_LOGGED_IN", "en"),
    "Not logged in",
  );
  assertEquals(
    classifyWireError("找不到檔案: /home/u/a.png"),
    { code: "FILE_NOT_FOUND_PATH", params: { path: "/home/u/a.png" } },
  );
  assertEquals(
    formatWireErrorText("FILE_NOT_FOUND_PATH", "en", {
      path: "/home/u/a.png",
    }),
    "File not found: /home/u/a.png",
  );
  assertEquals(
    classifyWireError("已經有「工作」這個分類"),
    { code: "CATEGORY_DUPLICATE", params: { name: "工作" } },
  );
  assertEquals(
    classifyWireError("「家人」已經有 100 間聊天室"),
    { code: "CATEGORY_FULL", params: { name: "家人", max: 100 } },
  );
  assertEquals(
    classifyWireError("同步失敗：尚未登入"),
    { code: "SYNC_FAILED", params: { detail: "尚未登入" } },
  );
  assertEquals(
    formatWireErrorText("SYNC_FAILED", "en", { detail: "尚未登入" }),
    "Sync failed: Not logged in",
  );
  assertEquals(classifyWireError("unknown server text"), null);
});

Deno.test("wireErrorReply and enrichWireError preserve compatibility and idempotence", () => {
  assertEquals(wireErrorReply("NOT_LOGGED_IN", undefined, { id: 9 }), {
    id: 9,
    ok: false,
    code: "NOT_LOGGED_IN",
    error: "尚未登入",
  });
  assertEquals(
    enrichWireError({ id: 1, ok: false, error: "最多 10 個分類" }),
    {
      id: 1,
      ok: false,
      error: "最多 10 個分類",
      code: "CATEGORY_LIMIT",
      params: { max: 10 },
    },
  );
  // Explicit existing code or unknown error text is never clobbered.
  assertEquals(
    enrichWireError<Record<string, unknown>>({
      id: 2,
      ok: false,
      code: "CUSTOM",
      error: "尚未登入",
    }),
    { id: 2, ok: false, code: "CUSTOM", error: "尚未登入" },
  );
  assertEquals(
    enrichWireError({ id: 3, ok: false, error: "Invalid messageBoxId" }),
    { id: 3, ok: false, error: "Invalid messageBoxId" },
  );
  assertEquals(enrichWireError({ id: 4, ok: true }), { id: 4, ok: true });
});

Deno.test("WIRE_ERROR_CATALOG keys match Strings.js WIRE_CODE_EN and web i18n.js wireErrors 1-to-1", async () => {
  const catalogKeys = Object.keys(WIRE_ERROR_CATALOG).sort();
  const zhTemplates = Object.values(WIRE_ERROR_CATALOG).map((e) => e.zh);
  assertEquals(
    new Set(zhTemplates).size,
    zhTemplates.length,
    "duplicate zh templates in WIRE_ERROR_CATALOG",
  );

  const stringsSrc = await Deno.readTextFile(
    new URL("../Strings.js", import.meta.url),
  );
  const stringsMatch = stringsSrc.match(
    /var WIRE_CODE_EN = \{([\s\S]*?)\n\};/,
  );
  assert(stringsMatch, "WIRE_CODE_EN block missing in Strings.js");
  const stringsKeys = [
    ...stringsMatch[1].matchAll(/^\s{2}([A-Z0-9_]+):/gm),
  ].map((m) => m[1]).sort();
  assertEquals(
    stringsKeys,
    catalogKeys,
    "Strings.js WIRE_CODE_EN keys drifted from wire-errors.ts",
  );

  const i18nSrc = await Deno.readTextFile(
    new URL("./web/public/js/i18n.js", import.meta.url),
  );
  const i18nMatch = i18nSrc.match(
    /export const wireErrors = \{([\s\S]*?)\n\};/,
  );
  assert(i18nMatch, "wireErrors block missing in daemon/web/public/js/i18n.js");
  const i18nKeys = [
    ...i18nMatch[1].matchAll(/^\s{2}([A-Z0-9_]+):/gm),
  ].map((m) => m[1]).sort();
  assertEquals(
    i18nKeys,
    catalogKeys,
    "daemon/web/public/js/i18n.js wireErrors keys drifted from wire-errors.ts",
  );

  for (const code of catalogKeys as WireErrorCode[]) {
    const entry = WIRE_ERROR_CATALOG[code];
    assert(entry.zh.length > 0 && entry.en.length > 0, code);
  }
});
