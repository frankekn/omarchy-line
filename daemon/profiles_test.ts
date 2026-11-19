import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  DEFAULT_PROFILE,
  isValidProfileName,
  parseProfileName,
  ProfileManager,
  profileStateDir,
  readRegistry,
  type SpawnedProcess,
} from "./profiles.ts";
import { createWeb } from "./web/server.ts";

function fakeSpawner() {
  const spawned: {
    name: string;
    dir: string;
    killed: boolean;
    finish: (code?: number) => void;
  }[] = [];
  const spawner = (name: string, dir: string): SpawnedProcess => {
    let finish!: (res: { code: number; success: boolean }) => void;
    const status = new Promise<{ code: number; success: boolean }>((r) =>
      finish = r
    );
    const entry = {
      name,
      dir,
      killed: false,
      finish: (code = 0) => finish({ code, success: code === 0 }),
    };
    spawned.push(entry);
    return {
      status,
      kill() {
        entry.killed = true;
        entry.finish(0);
      },
    };
  };
  return { spawned, spawner };
}

Deno.test("parseProfileName and profileStateDir enforce safe names and default compatibility", () => {
  assertEquals(parseProfileName(undefined), DEFAULT_PROFILE);
  assertEquals(parseProfileName(""), DEFAULT_PROFILE);
  assertEquals(parseProfileName("default"), DEFAULT_PROFILE);
  assertEquals(parseProfileName("work_1-bot"), "work_1-bot");

  assertEquals(profileStateDir("/s/enil", "default"), "/s/enil");
  assertEquals(profileStateDir("/s/enil", "work"), "/s/enil/profiles/work");

  for (
    const bad of [
      "../etc",
      "Work",
      "-bad",
      "_bad",
      "a/b",
      "a,b",
      "a".repeat(33),
    ]
  ) {
    assertEquals(isValidProfileName(bad), false);
    assertThrows(() => parseProfileName(bad));
    assertThrows(() => profileStateDir("/s/enil", bad));
  }
});

Deno.test("ProfileManager persists profiles, supervises children, and reads state snapshots", async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-profiles-" });
  const { spawned, spawner } = fakeSpawner();
  const mgr = new ProfileManager({
    baseStateDir: base,
    spawner,
    log: () => {},
  });
  try {
    await Deno.writeTextFile(
      `${base}/state.json`,
      JSON.stringify({
        login: { status: "ok" },
        me: { mid: "u-main", displayName: "Main" },
        chats: [{ unread: 2 }, { unread: 1 }],
      }),
    );
    const added = await mgr.add("work");
    assertEquals(added.name, "work");
    assertEquals(added.running, true);
    assertEquals(added.stateDir, `${base}/profiles/work`);
    assertEquals(spawned.length, 1);
    assertEquals(spawned[0].name, "work");

    await Deno.writeTextFile(
      `${base}/profiles/work/state.json`,
      JSON.stringify({
        login: { status: "qr" },
        me: null,
        chats: [],
      }),
    );

    const list = await mgr.list();
    assertEquals(list.map((p) => p.name), ["default", "work"]);
    assertEquals(list[0].me?.mid, "u-main");
    assertEquals(list[0].unread, 3);
    assertEquals(list[1].loginStatus, "qr");
    assertEquals(list[1].running, true);

    await assertRejects(() => mgr.add("work"));
    await assertRejects(() => mgr.add("default"));
    await assertRejects(() => mgr.stop("default"));
    await assertRejects(() => mgr.remove("default"));

    await mgr.stop("work");
    assertEquals(spawned[0].killed, true);
    const regAfterStop = await readRegistry(base);
    assertEquals(regAfterStop[0].enabled, false);

    // Concurrent starts for the same profile must coalesce into one child.
    await Promise.all([mgr.start("work"), mgr.start("work")]);
    assertEquals(spawned.length, 2);
    assertEquals(spawned[1].killed, false);

    await mgr.remove("work", true);
    assertEquals(spawned[1].killed, true);
    assertEquals(mgr.stateDirOf("work"), null);
    assertEquals(await readRegistry(base), []);
  } finally {
    mgr.close();
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("web gateway exposes /api/profiles and isolates /p/<name>/api/{file,upload}", async () => {
  const base = await Deno.makeTempDir({ prefix: "enil-web-profiles-" });
  await Deno.mkdir(`${base}/media`, { recursive: true });
  await Deno.writeTextFile(`${base}/storage.json`, '{"secret":"default"}');
  const { spawner } = fakeSpawner();
  const mgr = new ProfileManager({
    baseStateDir: base,
    spawner,
    log: () => {},
  });
  const key = "test-key-0123456789abcdef";
  const addr = "100.64.0.1:3440";
  const web = await createWeb({
    addr,
    key,
    stateDir: base,
    profiles: mgr,
    log: () => {},
  });
  try {
    const origin = `http://${addr}`;
    const signin = await web.handle(
      new Request(`${origin}/api/signin`, {
        method: "POST",
        headers: {
          host: addr,
          origin,
          "content-type": "application/json",
        },
        body: JSON.stringify({ key }),
      }),
    );
    assertEquals(signin.status, 204);
    const cookie = (signin.headers.get("set-cookie") ?? "").split(";")[0];

    const authed = (path: string, init: RequestInit = {}) =>
      new Request(`${origin}${path}`, {
        ...init,
        headers: {
          host: addr,
          origin,
          cookie,
          ...(init.headers ?? {}),
        },
      });

    // Add profile via POST /api/profiles
    const createRes = await web.handle(
      authed("/api/profiles", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "agent1" }),
      }),
    );
    assertEquals(createRes.status, 201);

    // List profiles
    const listRes = await web.handle(authed("/api/profiles"));
    assertEquals(listRes.status, 200);
    const listJson = await listRes.json();
    assertEquals(
      listJson.profiles.map((p: { name: string }) => p.name),
      ["default", "agent1"],
    );

    // Profile QR isolation: agent1's QR is served under /p/agent1/api/file, not under default /api/file
    const agentDir = `${base}/profiles/agent1`;
    await Deno.mkdir(`${agentDir}/media`, { recursive: true });
    const pngHead = new Uint8Array([
      0x89,
      0x50,
      0x4e,
      0x47,
      0x0d,
      0x0a,
      0x1a,
      0x0a,
      0,
      0,
      0,
      0,
    ]);
    const agentQr = `${agentDir}/qr-123.png`;
    await Deno.writeFile(agentQr, pngHead);

    const agentFileRes = await web.handle(
      authed(`/p/agent1/api/file?path=${encodeURIComponent(agentQr)}`),
    );
    assertEquals(agentFileRes.status, 200);
    await agentFileRes.body?.cancel();

    // Default /api/file cannot read agent1's QR (it's outside default media/ and not default root)
    const crossRes = await web.handle(
      authed(`/api/file?path=${encodeURIComponent(agentQr)}`),
    );
    assertEquals(crossRes.status, 404);

    // Profile upload stores under agent1/media/web-uploads
    const uploadRes = await web.handle(
      authed("/p/agent1/api/upload?name=pic.png", {
        method: "POST",
        body: pngHead,
      }),
    );
    assertEquals(uploadRes.status, 200);
    const uploaded = await uploadRes.json();
    assert(
      String(uploaded.path).includes("/profiles/agent1/media/web-uploads/"),
    );

    // Delete profile
    const delRes = await web.handle(
      authed("/api/profiles/agent1", { method: "DELETE" }),
    );
    assertEquals(delRes.status, 204);
    assertEquals(
      (await web.handle(authed("/p/agent1/api/file?path=/x"))).status,
      404,
    );
  } finally {
    web.close();
    mgr.close();
    await Deno.remove(base, { recursive: true });
  }
});
