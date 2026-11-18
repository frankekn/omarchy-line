/**
 * Talk calls must reach LINE over the plain endpoints, never the LEGY
 * encrypted gateway (POST legy.line-apps.com/enc). LINE answers that path with
 * an empty 404 now, and linejs's "auto" mode sends every call that carries a
 * v3 JWT there -- which is exactly the token a QR login hands back. The first
 * call after a successful scan (getProfile) then failed, and so did every
 * resume.
 *
 * globalThis.fetch is never reached: each client gets a recording stub.
 *
 *   deno test -A legyplain_test.ts
 */
import { assert, assertEquals, assertStrictEquals } from "@std/assert";
import { BaseClient } from "@evex/linejs/base";
import { MemoryStorage } from "@evex/linejs/storage";
import { guardedFetch, LEGY, legyMode, linejsInit } from "./modules/env.ts";

/** A token linejs's isJwt() accepts: the shape QR login returns. */
function fakeV3Jwt(): string {
  const part = (o: unknown) =>
    btoa(JSON.stringify(o)).replace(/=+$/, "").replace(/\+/g, "-")
      .replace(/\//g, "_");
  return `${part({ alg: "HS256" })}.${part({ ver: "3.1", exp: 1 })}.c2ln`;
}

/**
 * The paths one noop hits for a given LEGY mode, with a recorder in place of
 * the fetch.
 */
async function pathsHitByNoop(
  legy: { encrypted: boolean | "auto" },
): Promise<string[]> {
  const paths: string[] = [];
  const client = new BaseClient({
    device: "ANDROIDSECONDARY",
    storage: new MemoryStorage(),
    legy,
    fetch: (req: Request) => {
      paths.push(new URL(req.url).pathname);
      return Promise.resolve(new Response(new Uint8Array(), { status: 404 }));
    },
  });
  client.authToken = fakeV3Jwt();
  await client.talk.noop().catch(() => {});
  return paths;
}

// legyMode(undefined), not LEGY: LEGY follows the ENIL_LEGY of whoever runs
// the tests, and `ENIL_LEGY=auto deno task test` must not turn this red.
Deno.test("the default LEGY mode keeps a v3 JWT off /enc", async () => {
  const paths = await pathsHitByNoop(legyMode(undefined));
  assertEquals(paths.length, 1);
  assert(!paths.includes("/enc"), `went to ${paths}`);
});

Deno.test("every client the daemon builds gets the LEGY mode and the guard", () => {
  const storage = new MemoryStorage();
  const init = linejsInit(storage);
  assertStrictEquals(init.legy, LEGY);
  assertStrictEquals(init.fetch, guardedFetch);
  assertStrictEquals(init.storage, storage);
});

Deno.test("control: linejs's default would have sent it to /enc", async () => {
  assertEquals(await pathsHitByNoop({ encrypted: "auto" }), ["/enc"]);
});

Deno.test("ENIL_LEGY: unset and false are plain, auto is linejs's routing", () => {
  assertEquals(legyMode(undefined), { encrypted: false });
  assertEquals(legyMode("false"), { encrypted: false });
  assertEquals(legyMode("auto"), { encrypted: "auto" });
});

Deno.test("ENIL_LEGY: anything else is ignored by name, never by value", () => {
  const lines: string[] = [];
  const real = console.error;
  console.error = (...args: unknown[]) => lines.push(args.join(" "));
  try {
    assertEquals(legyMode("true"), { encrypted: false });
  } finally {
    console.error = real;
  }
  assertEquals(lines, ["[env] ENIL_LEGY ignored"]);
});
