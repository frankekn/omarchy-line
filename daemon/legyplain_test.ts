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
import { LEGY } from "./modules/env.ts";

/** A token linejs's isJwt() accepts: the shape QR login returns. */
function fakeV3Jwt(): string {
  const part = (o: unknown) =>
    btoa(JSON.stringify(o)).replace(/=+$/, "").replace(/\+/g, "-")
      .replace(/\//g, "_");
  return `${part({ alg: "HS256" })}.${part({ ver: "3.1", exp: 1 })}.c2ln`;
}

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

Deno.test("the daemon's LEGY option keeps a v3 JWT off /enc", async () => {
  assertEquals(LEGY.encrypted, false);
  const paths = await pathsHitByNoop(LEGY);
  assertEquals(paths.length, 1);
  assert(!paths.includes("/enc"), `went to ${paths}`);
});

Deno.test("control: linejs's default would have sent it to /enc", async () => {
  assertEquals(await pathsHitByNoop({ encrypted: "auto" }), ["/enc"]);
});

Deno.test("every client the daemon builds passes the LEGY option", async () => {
  const src = await Deno.readTextFile(
    new URL("./modules/login.ts", import.meta.url),
  );
  const builds = src.match(/\{ device: DEVICE[^}]*\}/g) ?? [];
  // loginWithQR and loginWithAuthToken (resume).
  assertEquals(builds.length, 2);
  for (const b of builds) assert(b.includes("legy: LEGY"), b);
});
