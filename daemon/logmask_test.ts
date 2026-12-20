/**
 * Every journal line the daemon writes goes through errorLine(): class plus a
 * redacted, bounded message. A raw `.message` reaches the journal unredacted,
 * and a linejs error text quotes the mid of whoever the request was about.
 * This scan is the rule, so the next raw site fails here instead of in
 * someone's `journalctl`.
 *
 *   deno test -A logmask_test.ts
 */
import { assert, assertEquals } from "@std/assert";
import { loadBlock } from "./slice_helper.ts";

const MODULES = new URL("./modules/", import.meta.url);

async function sources(): Promise<Array<[string, string]>> {
  const out: Array<[string, string]> = [];
  for await (const entry of Deno.readDir(MODULES)) {
    if (!entry.isFile || !entry.name.endsWith(".ts")) continue;
    out.push([
      entry.name,
      await Deno.readTextFile(new URL(entry.name, MODULES)),
    ]);
  }
  out.push([
    "daemon.ts",
    await Deno.readTextFile(new URL("./daemon.ts", import.meta.url)),
  ]);
  return out.sort(([a], [b]) => a.localeCompare(b));
}

/** The matching call expressions of one source, each as a single line of text. */
function callsMatching(src: string, re: RegExp): string[] {
  const calls: string[] = [];
  for (let m = re.exec(src); m; m = re.exec(src)) {
    let depth = 0;
    let i = m.index + m[0].length - 1;
    for (; i < src.length; i++) {
      if (src[i] === "(") depth++;
      else if (src[i] === ")" && --depth === 0) break;
    }
    calls.push(src.slice(m.index, i + 1).replace(/\s+/g, " "));
  }
  return calls;
}

const LOG_CALL_RE =
  /\b(?:console\.(?:error|log|warn)|debugLog\.(?:emit|capture))\(/g;

Deno.test("no journal line or debugLog call prints a raw error message", async () => {
  const raw: string[] = [];
  for (const [name, src] of await sources()) {
    for (const call of callsMatching(src, LOG_CALL_RE)) {
      if (
        /\(\w+ as Error\)\.message|\b(?:e|err|error)\??\.message\b/.test(call)
      ) raw.push(`${name}: ${call}`);
    }
  }
  assertEquals(raw, [], "route these through errorLine() / errorSummary()");
});

Deno.test("no journal line or debugLog call interpolates a mid", async () => {
  const leaks: string[] = [];
  for (const [name, src] of await sources()) {
    for (const call of callsMatching(src, LOG_CALL_RE)) {
      if (/\$\{(?:mid|chatMid|chat|from|to|target)\}/.test(call)) {
        leaks.push(`${name}: ${call}`);
      }
    }
  }
  assertEquals(leaks, [], "a mid is user data; log the class, not the row");
});

Deno.test("errorLine redacts the mid a linejs error text quotes", async () => {
  const { errorLine } = await loadBlock<{ errorLine(e: unknown): string }>(
    "mediastate",
    "type Json = Record<string, unknown>;\nexport { errorLine };",
  );
  const e = new Error(
    'Request internal failed, sendChatChecked(/S4) -> {"chatMid":"c0123456789abcdef0123456789abcdef","code":"INTERNAL_ERROR"}',
  );
  e.name = "RequestError";
  const line = errorLine(e);
  assert(line.startsWith("RequestError: "), line);
  assert(!line.includes("c0123456789abcdef0123456789abcdef"), line);
  assert(line.includes("<mid>"), line);
  // The read-receipt path used to pass `e.message` straight through.
  assertEquals(
    errorLine("u0123456789abcdef0123456789abcdef"),
    "Refused: <mid>",
  );
});

Deno.test("errorLine appends allowlisted error codes without leaking unsafe data.code values", async () => {
  const { errorLine } = await loadBlock<{ errorLine(e: unknown): string }>(
    "mediastate",
    "type Json = Record<string, unknown>;\nexport { errorLine };",
  );
  const signOn = Object.assign(new Error("push sign-on refused"), {
    data: { code: "MUST_REFRESH_V3_TOKEN" },
  });
  assertEquals(
    errorLine(signOn),
    "Error: push sign-on refused [MUST_REFRESH_V3_TOKEN]",
  );

  const numeric = Object.assign(new Error("push sign-on refused"), {
    data: { code: 20 },
  });
  assertEquals(errorLine(numeric), "Error: push sign-on refused [20]");

  const alreadyIncluded = Object.assign(
    new Error('Request failed -> {"code":"INTERNAL_ERROR"}'),
    { data: { code: "INTERNAL_ERROR" } },
  );
  assertEquals(
    errorLine(alreadyIncluded),
    'Error: Request failed -> {"code":"INTERNAL_ERROR"}',
  );

  const unsafe = Object.assign(new Error("push sign-on refused"), {
    data: { code: "https://example.com/u0123456789abcdef0123456789abcdef" },
  });
  assertEquals(errorLine(unsafe), "Error: push sign-on refused");

  const directErrorCode = Object.assign(new Error("refresh failed"), {
    data: { errorCode: "RETRY_REQUIRED" },
  });
  assertEquals(
    errorLine(directErrorCode),
    "Error: refresh failed [RETRY_REQUIRED]",
  );

  // Full refresh failure message is >120 chars and truncates INVALID_REQUEST mid-word;
  // nested accessTokenRefreshException.errorCode must still surface [INVALID_REQUEST].
  const nestedRefreshErr = Object.assign(
    new Error(
      'Request internal failed, refresh(/EXT/auth/tokenrefresh/v1) -> {"accessTokenRefreshException":{"errorCode":"INVALID_REQUEST"}}',
    ),
    {
      data: {
        accessTokenRefreshException: { errorCode: "INVALID_REQUEST" },
      },
    },
  );
  assertEquals(
    errorLine(nestedRefreshErr).endsWith(" [INVALID_REQUEST]"),
    true,
  );
});
