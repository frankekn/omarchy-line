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
import { assert, assertEquals } from "@std/assert";
import { BaseClient } from "@evex/linejs/base";
import { MemoryStorage } from "@evex/linejs/storage";
import { legyMode, linejsInit } from "./modules/env.ts";

/** A token linejs's isJwt() accepts: the shape QR login returns. */
function fakeV3Jwt(): string {
  const part = (o: unknown) =>
    btoa(JSON.stringify(o)).replace(/=+$/, "").replace(/\+/g, "-")
      .replace(/\//g, "_");
  return `${part({ alg: "HS256" })}.${part({ ver: "3.1", exp: 1 })}.c2ln`;
}

/**
 * The paths one noop hits, built from the daemon's own client options with
 * only the fetch swapped for a recorder.
 */
async function pathsHitByNoop(
  legy: { encrypted: boolean | "auto" },
): Promise<string[]> {
  const paths: string[] = [];
  const client = new BaseClient({
    ...linejsInit(new MemoryStorage()),
    device: "ANDROIDSECONDARY",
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

Deno.test("the daemon's client options keep a v3 JWT off /enc", async () => {
  const paths = await pathsHitByNoop(linejsInit(new MemoryStorage()).legy);
  assertEquals(paths.length, 1);
  assert(!paths.includes("/enc"), `went to ${paths}`);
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
