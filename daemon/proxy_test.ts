import { assert, assertEquals, assertThrows } from "@std/assert";
import { TextLineStream } from "@std/streams/text-line-stream";
import {
  isChatMid,
  makeStateDecoder,
  parseRemoteTarget,
  readRemoteConfig,
  resolveRemoteStartup,
} from "./proxy-config.ts";
import { startRemoteProxy } from "./proxy.ts";
import { createWeb } from "./web/server.ts";

const PNG_1X1 = new Uint8Array([
  0x89,
  0x50,
  0x4e,
  0x47,
  0x0d,
  0x0a,
  0x1a,
  0x0a,
  0x00,
  0x00,
  0x00,
  0x0d,
  0x49,
  0x48,
  0x44,
  0x52,
]);

async function waitUntil(
  cond: () => Promise<boolean> | boolean,
  label: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

async function unixRpc(
  sockPath: string,
  req: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const conn = await Deno.connect({ transport: "unix", path: sockPath });
  try {
    const encoder = new TextEncoder();
    await conn.write(encoder.encode(JSON.stringify(req) + "\n"));
    const lines = conn.readable
      .pipeThrough(new TextDecoderStream())
      .pipeThrough(new TextLineStream());
    for await (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line) as Record<string, unknown>;
      if ("id" in msg && msg.id === req.id) return msg;
    }
    throw new Error("socket closed before reply");
  } finally {
    try {
      conn.close();
    } catch { /* closed */ }
  }
}

Deno.test("parseRemoteTarget builds default and profile gateway endpoints", () => {
  assertEquals(parseRemoteTarget("http://100.64.0.1:3440/"), {
    origin: "http://100.64.0.1:3440",
    profile: "default",
    wsUrl: "ws://100.64.0.1:3440/api/ws",
    fileUrl: "http://100.64.0.1:3440/api/file",
    uploadUrl: "http://100.64.0.1:3440/api/upload",
    signinUrl: "http://100.64.0.1:3440/api/signin",
    profilesUrl: "http://100.64.0.1:3440/api/profiles",
  });
  assertEquals(parseRemoteTarget("https://mac.tail.ts.net", "work"), {
    origin: "https://mac.tail.ts.net",
    profile: "work",
    wsUrl: "wss://mac.tail.ts.net/p/work/api/ws",
    fileUrl: "https://mac.tail.ts.net/p/work/api/file",
    uploadUrl: "https://mac.tail.ts.net/p/work/api/upload",
    signinUrl: "https://mac.tail.ts.net/api/signin",
    profilesUrl: "https://mac.tail.ts.net/api/profiles",
  });
  // Pasted Web UI URL with ?profile=<name> selects that profile automatically.
  assertEquals(
    parseRemoteTarget("http://100.64.0.1:3440/?profile=stella"),
    {
      origin: "http://100.64.0.1:3440",
      profile: "stella",
      wsUrl: "ws://100.64.0.1:3440/p/stella/api/ws",
      fileUrl: "http://100.64.0.1:3440/p/stella/api/file",
      uploadUrl: "http://100.64.0.1:3440/p/stella/api/upload",
      signinUrl: "http://100.64.0.1:3440/api/signin",
      profilesUrl: "http://100.64.0.1:3440/api/profiles",
    },
  );
  assertThrows(() => parseRemoteTarget("http://100.64.0.1:3440/?profile=BAD!"));
  assertThrows(() => parseRemoteTarget("ftp://example.com"));
  assertThrows(() => parseRemoteTarget("not-a-url"));
});

Deno.test("readRemoteConfig and resolveRemoteStartup enforce precedence and profile scope", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-remote-cfg-" });
  try {
    assertEquals(await readRemoteConfig(dir, () => {}), null);
    await Deno.writeTextFile(`${dir}/remote.json`, JSON.stringify({ url: "" }));
    assertEquals(await readRemoteConfig(dir, () => {}), null);
    await Deno.writeTextFile(`${dir}/remote.json`, "not json");
    assertEquals(await readRemoteConfig(dir, () => {}), null);
    await Deno.writeTextFile(
      `${dir}/remote.json`,
      JSON.stringify({ url: "ftp://bad" }),
    );
    assertEquals(await readRemoteConfig(dir, () => {}), null);
    await Deno.writeTextFile(
      `${dir}/remote.json`,
      JSON.stringify({ url: "http://100.64.0.1:3440/?profile=BAD!" }),
    );
    assertEquals(await readRemoteConfig(dir, () => {}), null);
    await Deno.writeTextFile(
      `${dir}/remote.json`,
      JSON.stringify({
        url: "http://100.113.231.96:3440/?profile=stella",
        key: "file-key-12345678",
      }),
    );
    assertEquals(await readRemoteConfig(dir, () => {}), {
      url: "http://100.113.231.96:3440/?profile=stella",
      key: "file-key-12345678",
      profile: "stella",
    });

    // Non-default child profile never reads remote.json.
    assertEquals(
      await resolveRemoteStartup({
        envUrl: "",
        envKey: "",
        profile: "stella",
        stateDir: dir,
        log: () => {},
      }),
      null,
    );

    // ENIL_REMOTE_KEY env overrides file key while using remote.json URL.
    assertEquals(
      await resolveRemoteStartup({
        envUrl: "",
        envKey: "env-key-12345678",
        profile: "default",
        stateDir: dir,
        log: () => {},
      }),
      {
        url: "http://100.113.231.96:3440/?profile=stella",
        key: "env-key-12345678",
        profile: "stella",
      },
    );

    // ENIL_REMOTE_URL env takes precedence over remote.json.
    assertEquals(
      await resolveRemoteStartup({
        envUrl: "http://100.1.2.3:3440",
        envKey: "env-only-key-1234",
        profile: "default",
        stateDir: dir,
        log: () => {},
      }),
      {
        url: "http://100.1.2.3:3440",
        key: "env-only-key-1234",
        profile: "default",
      },
    );
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("makeStateDecoder applies state-delta patches and requests resync on gap", () => {
  const decode = makeStateDecoder();
  const base = decode({
    web: "state",
    generation: "g1",
    version: 1,
    state: {
      bootId: "b1",
      me: { mid: "u0" },
      chats: [
        { mid: "c1", name: "One", unread: 0 },
        { mid: "c2", name: "Two", unread: 1 },
      ],
    },
  });
  assert(base.frame);
  const patched = decode({
    web: "state-delta",
    generation: "g1",
    base: 1,
    version: 2,
    state: { bootId: "b1", me: { mid: "u0" } },
    remove: ["c2"],
    put: [{ index: 0, chat: { mid: "c3", name: "Three", unread: 2 } }],
  });
  assertEquals(
    (patched.frame?.state as { chats: unknown[] }).chats,
    [
      { mid: "c3", name: "Three", unread: 2 },
      { mid: "c1", name: "One", unread: 0 },
    ],
  );
  // Gap in version triggers resync.
  assertEquals(
    decode({
      web: "state-delta",
      generation: "g1",
      base: 3,
      version: 4,
      state: { bootId: "b1", me: { mid: "u0" } },
      remove: [],
      put: [],
    }),
    { resync: true },
  );
});

Deno.test("remote proxy mirrors state, events, media, uploads, pushes, and multiplexes clients", async () => {
  const hostDir = await Deno.makeTempDir({ prefix: "enil-host-" });
  const clientDir = await Deno.makeTempDir({ prefix: "enil-client-" });
  const hostMediaDir = `${hostDir}/media`;
  const hostAvatarDir = `${hostMediaDir}/avatars`;
  await Deno.mkdir(hostAvatarDir, { recursive: true });

  const hostAvatar = `${hostAvatarDir}/alice.png`;
  const hostPreview = `${hostMediaDir}/preview-900.png`;
  const hostPushImg = `${hostMediaDir}/push-901.png`;
  await Deno.writeFile(hostAvatar, PNG_1X1);
  await Deno.writeFile(hostPreview, PNG_1X1);
  await Deno.writeFile(hostPushImg, PNG_1X1);

  await Deno.writeTextFile(
    `${hostDir}/state.json`,
    JSON.stringify({
      version: 1,
      bootId: "host-boot-1",
      chatsRevision: 7,
      updatedAt: Date.now(),
      me: { mid: "u00000000000000000000000000000001", name: "Me" },
      login: { status: "ok" },
      chats: [
        {
          mid: "u00000000000000000000000000000002",
          name: "Alice",
          avatarPath: hostAvatar,
          unread: 1,
        },
      ],
    }),
  );
  await Deno.writeTextFile(
    `${hostDir}/events.json`,
    JSON.stringify({
      bootId: "host-boot-1",
      events: [
        {
          seq: 1,
          kind: "message",
          chat: "u00000000000000000000000000000002",
          message: { id: "100", from: "u2", text: "old" },
        },
      ],
    }),
  );

  // Fake upstream daemon on hostDir/sock.
  const hostSock = `${hostDir}/sock`;
  const upstreamListener = Deno.listen({ transport: "unix", path: hostSock });
  const upstreamConns = new Set<Deno.UnixConn>();
  const uploadedPayloads: Uint8Array[] = [];
  const encoder = new TextEncoder();

  const upstreamLoop = (async () => {
    for await (const conn of upstreamListener) {
      upstreamConns.add(conn);
      (async () => {
        try {
          const lines = conn.readable
            .pipeThrough(new TextDecoderStream())
            .pipeThrough(new TextLineStream());
          for await (const line of lines) {
            if (!line.trim()) continue;
            const req = JSON.parse(line) as Record<string, unknown>;
            let reply: Record<string, unknown>;
            if (req.cmd === "preview") {
              reply = { id: req.id, ok: true, data: { path: hostPreview } };
            } else if (req.cmd === "history") {
              reply = {
                id: req.id,
                ok: true,
                data: [
                  {
                    id: "900",
                    from: "u2",
                    mediaPath: hostPreview,
                    fromAvatar: hostAvatar,
                    text: "pic",
                  },
                ],
              };
            } else if (req.cmd === "chatMedia") {
              reply = {
                id: req.id,
                ok: true,
                data: {
                  items: [
                    { id: "900", time: 1, mediaPath: hostPreview },
                    { id: "899", time: 1 },
                  ],
                  nextCursor: "1:899",
                },
              };
            } else if (req.cmd === "reactions") {
              reply = {
                id: req.id,
                ok: true,
                data: [
                  {
                    mid: "u2",
                    name: "Alice",
                    type: "LOVE",
                    mine: false,
                    avatarPath: hostAvatar,
                  },
                  { mid: "u3", name: "", type: "SAD", mine: false },
                ],
              };
            } else if (req.cmd === "sendFile") {
              const p = String(req.path ?? "");
              uploadedPayloads.push(await Deno.readFile(p));
              reply = {
                id: req.id,
                ok: true,
                data: { id: "902", sent: true },
              };
            } else {
              reply = { id: req.id, ok: true, data: { echo: req.cmd } };
            }
            await conn.write(encoder.encode(JSON.stringify(reply) + "\n"));
          }
        } catch {
          // closed
        } finally {
          upstreamConns.delete(conn);
          try {
            conn.close();
          } catch { /* ignore */ }
        }
      })();
    }
  })();

  // Start real web gateway on an ephemeral port.
  const key = "test-remote-proxy-key-123456";
  let web: Awaited<ReturnType<typeof createWeb>> | null = null;
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (req, info) => web!.handle(req, info.remoteAddr.hostname),
  );
  const port = (server.addr as Deno.NetAddr).port;
  const addr = `127.0.0.1:${port}`;
  web = await createWeb({
    addr,
    key,
    stateDir: hostDir,
    log: () => {},
  });

  const proxy = await startRemoteProxy({
    remoteUrl: `http://${addr}`,
    remoteKey: key,
    stateDir: clientDir,
    log: () => {},
    sweepIntervalMs: 0,
  });

  try {
    assert(await proxy.waitConnected(5_000), "proxy connected to remote web");

    // 1. State mirrored and avatar downloaded into clientDir/media/remote/.
    await waitUntil(async () => {
      const raw = await Deno.readTextFile(`${clientDir}/state.json`).catch(() =>
        ""
      );
      if (!raw) return false;
      const state = JSON.parse(raw) as {
        chats?: Array<{ avatarPath?: string }>;
      };
      const av = state.chats?.[0]?.avatarPath ?? "";
      return av.startsWith(`${clientDir}/media/remote/`);
    }, "mirrored state with local avatarPath");

    const mirroredState = JSON.parse(
      await Deno.readTextFile(`${clientDir}/state.json`),
    ) as { chatsRevision: number; chats: Array<{ avatarPath: string }> };
    const localAvatar = mirroredState.chats[0].avatarPath;
    assertEquals(await Deno.readFile(localAvatar), PNG_1X1);
    // Background avatar completion must advance chatsRevision so Panel.qml accepts it.
    assert(
      mirroredState.chatsRevision > 7,
      `expected chatsRevision > 7, got ${mirroredState.chatsRevision}`,
    );

    // 2. Initial events.json mirrored.
    await waitUntil(async () => {
      const raw = await Deno.readTextFile(`${clientDir}/events.json`).catch(
        () => "",
      );
      if (!raw) return false;
      const ev = JSON.parse(raw) as { events?: unknown[] };
      return (ev.events?.length ?? 0) === 1;
    }, "mirrored events.json");

    // 3. Health ping answered locally (DaemonSupervisor.qml contract).
    const ping = await unixRpc(`${clientDir}/sock`, {
      id: "enil-health",
      cmd: "ping",
    });
    assertEquals(ping, { id: "enil-health", ok: true });

    // 4. Two concurrent local clients sending the SAME id=1 are multiplexed cleanly.
    const [r1, r2] = await Promise.all([
      unixRpc(`${clientDir}/sock`, {
        id: 1,
        cmd: "preview",
        chat: "u00000000000000000000000000000002",
        messageId: "900",
      }),
      unixRpc(`${clientDir}/sock`, {
        id: 1,
        cmd: "history",
        chat: "u00000000000000000000000000000002",
        count: 10,
      }),
    ]);
    assertEquals(r1.ok, true);
    const previewPath = (r1.data as { path: string }).path;
    assert(previewPath.startsWith(`${clientDir}/media/remote/`));
    assertEquals(await Deno.readFile(previewPath), PNG_1X1);

    assertEquals(r2.ok, true);
    const histRows = r2.data as Array<
      { mediaPath: string; fromAvatar: string }
    >;
    assert(histRows[0].mediaPath.startsWith(`${clientDir}/media/remote/`));
    assertEquals(await Deno.readFile(histRows[0].mediaPath), PNG_1X1);
    // The sender's avatar is a host path too; the panel must get a local one.
    assert(histRows[0].fromAvatar.startsWith(`${clientDir}/media/remote/`));
    assertEquals(await Deno.readFile(histRows[0].fromAvatar), PNG_1X1);

    // So are the thumbnails of the photos and videos page.
    const media = await unixRpc(`${clientDir}/sock`, {
      id: 2,
      cmd: "chatMedia",
      chat: "u00000000000000000000000000000002",
    });
    assertEquals(media.data, {
      items: [
        { id: "900", time: 1, mediaPath: histRows[0].mediaPath },
        { id: "899", time: 1 },
      ],
      nextCursor: "1:899",
    });
    // The pictures of the people who reacted are host paths as well.
    const reacted = await unixRpc(`${clientDir}/sock`, {
      id: 2,
      cmd: "reactions",
      chat: "u00000000000000000000000000000002",
      messageId: "900",
    });
    assertEquals(reacted.data, [
      {
        mid: "u2",
        name: "Alice",
        type: "LOVE",
        mine: false,
        avatarPath: localAvatar,
      },
      { mid: "u3", name: "", type: "SAD", mine: false },
    ]);

    // 5. sendFile streams local file up to /api/upload and forwards sendFile.
    const localFile = `${clientDir}/upload-me.txt`;
    const fileBytes = new TextEncoder().encode("hello from omarchy-hp");
    await Deno.writeFile(localFile, fileBytes);
    const sendRes = await unixRpc(`${clientDir}/sock`, {
      id: 7,
      cmd: "sendFile",
      chat: "u00000000000000000000000000000002",
      path: localFile,
    });
    assertEquals(sendRes.ok, true);
    assertEquals(uploadedPayloads.length, 1);
    assertEquals(uploadedPayloads[0], fileBytes);

    // 6. profilesList preserves { profiles: [...] } shape over HTTP /api/profiles.
    const profiles = await unixRpc(`${clientDir}/sock`, {
      id: 8,
      cmd: "profilesList",
    });
    assertEquals(profiles.ok, true);
    const profileRows =
      (profiles.data as { profiles: Array<{ name: string }> }).profiles;
    assertEquals(profileRows[0]?.name, "default");

    // 7. Live push frame from remote daemon is rewritten & broadcast to local clients.
    const subConn = await Deno.connect({
      transport: "unix",
      path: `${clientDir}/sock`,
    });
    try {
      const subPromise = (async () => {
        const lines = subConn.readable
          .pipeThrough(new TextDecoderStream())
          .pipeThrough(new TextLineStream());
        for await (const line of lines) {
          if (!line.trim()) continue;
          const frame = JSON.parse(line) as Record<string, unknown>;
          if (frame.event) return frame;
        }
        return null;
      })();
      // Ensure local subscriber is registered.
      await new Promise((r) => setTimeout(r, 40));
      const pushLine = JSON.stringify({
        boot: "host-boot-1",
        event: {
          seq: 2,
          kind: "message",
          chat: "u00000000000000000000000000000002",
          message: { id: "901", from: "u2", mediaPath: hostPushImg },
        },
      }) + "\n";
      for (const c of upstreamConns) {
        await c.write(encoder.encode(pushLine));
      }
      const received = await subPromise;
      assert(received !== null);
      const evMsg = (received.event as { message: { mediaPath: string } })
        .message;
      assert(evMsg.mediaPath.startsWith(`${clientDir}/media/remote/`));
      assertEquals(await Deno.readFile(evMsg.mediaPath), PNG_1X1);
    } finally {
      try {
        subConn.close();
      } catch { /* ignore */ }
    }

    // 8. History push event rewrites messages[].mediaPath, and reconnect catch-up
    // broadcasts missed events to still-connected local clients.
    const sub2 = await Deno.connect({
      transport: "unix",
      path: `${clientDir}/sock`,
    });
    try {
      const seenEvents: Array<Record<string, unknown>> = [];
      const readerTask = (async () => {
        const lines = sub2.readable
          .pipeThrough(new TextDecoderStream())
          .pipeThrough(new TextLineStream());
        for await (const line of lines) {
          if (!line.trim()) continue;
          const frame = JSON.parse(line) as Record<string, unknown>;
          if (frame.event) seenEvents.push(frame);
        }
      })();
      await new Promise((r) => setTimeout(r, 40));

      // Live kind:"history" event with messages[].mediaPath.
      const histLine = JSON.stringify({
        boot: "host-boot-1",
        event: {
          seq: 3,
          kind: "history",
          chat: "u00000000000000000000000000000002",
          messages: [{ id: "903", from: "u2", mediaPath: hostPushImg }],
        },
      }) + "\n";
      for (const c of upstreamConns) {
        await c.write(encoder.encode(histLine));
      }
      await waitUntil(() => seenEvents.length >= 1, "history push delivered");
      const histEv = seenEvents[0].event as {
        messages: Array<{ mediaPath: string }>;
      };
      assert(
        histEv.messages[0].mediaPath.startsWith(`${clientDir}/media/remote/`),
      );

      // Simulate upstream disconnect + missed event written to host events.json.
      await Deno.writeTextFile(
        `${hostDir}/events.json`,
        JSON.stringify({
          bootId: "host-boot-1",
          events: [
            {
              seq: 4,
              kind: "message",
              chat: "u00000000000000000000000000000002",
              message: {
                id: "904",
                from: "u2",
                text: "missed while disconnected",
                mediaPath: hostPushImg,
              },
            },
          ],
        }),
      );
      for (const c of [...upstreamConns]) {
        try {
          c.close();
        } catch { /* ignore */ }
      }
      await waitUntil(
        () =>
          seenEvents.some((f) =>
            (f.event as { seq?: number } | undefined)?.seq === 4
          ),
        "reconnect catch-up event broadcast to local client",
        6_000,
      );
      const caught = seenEvents.find((f) =>
        (f.event as { seq?: number } | undefined)?.seq === 4
      )!;
      const caughtMsg = (caught.event as { message: { mediaPath: string } })
        .message;
      assert(caughtMsg.mediaPath.startsWith(`${clientDir}/media/remote/`));

      sub2.close();
      await readerTask.catch(() => {});
    } finally {
      try {
        sub2.close();
      } catch { /* ignore */ }
    }
  } finally {
    await proxy.close();
    web?.close();
    await server.shutdown();
    for (const c of upstreamConns) {
      try {
        c.close();
      } catch { /* ignore */ }
    }
    try {
      upstreamListener.close();
    } catch { /* ignore */ }
    await upstreamLoop.catch(() => {});
    await Deno.remove(hostDir, { recursive: true }).catch(() => {});
    await Deno.remove(clientDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("remote proxy blocks cross-account sendFile, isolates slow media, and routes profile commands", async () => {
  const hostDir = await Deno.makeTempDir({ prefix: "enil-host-edge-" });
  const clientDir = await Deno.makeTempDir({ prefix: "enil-client-edge-" });
  await Deno.mkdir(`${hostDir}/media`, { recursive: true });
  const slowPreview = `${hostDir}/media/slow-999.png`;
  await Deno.writeFile(slowPreview, PNG_1X1);

  const writeHostState = async (mid: string) => {
    await Deno.writeTextFile(
      `${hostDir}/state.json`,
      JSON.stringify({
        version: 1,
        bootId: "edge-boot-1",
        updatedAt: Date.now(),
        me: { mid, name: mid },
        login: { status: "ok" },
        chats: [],
      }),
    );
  };
  await writeHostState("u0000000000000000000000000000000a");

  const hostSock = `${hostDir}/sock`;
  const upstreamListener = Deno.listen({ transport: "unix", path: hostSock });
  const upstreamConns = new Set<Deno.UnixConn>();
  let upstreamSendFiles = 0;
  const encoder = new TextEncoder();

  const upstreamLoop = (async () => {
    for await (const conn of upstreamListener) {
      upstreamConns.add(conn);
      (async () => {
        try {
          const lines = conn.readable
            .pipeThrough(new TextDecoderStream())
            .pipeThrough(new TextLineStream());
          for await (const line of lines) {
            if (!line.trim()) continue;
            const req = JSON.parse(line) as Record<string, unknown>;
            let reply: Record<string, unknown>;
            if (req.cmd === "preview" || req.cmd === "albumPhoto") {
              reply = { id: req.id, ok: true, data: { path: slowPreview } };
            } else if (req.cmd === "sendFile") {
              upstreamSendFiles++;
              reply = { id: req.id, ok: true, data: { id: "sent" } };
            } else {
              reply = { id: req.id, ok: true, data: { cmd: req.cmd } };
            }
            await conn.write(encoder.encode(JSON.stringify(reply) + "\n"));
          }
        } catch {
          /* closed */
        } finally {
          upstreamConns.delete(conn);
          try {
            conn.close();
          } catch { /* ignore */ }
        }
      })();
    }
  })();

  const key = "edge-remote-proxy-key-123456";
  const profileActions: string[] = [];
  let releaseSlowMedia!: () => void;
  const slowMediaGate = new Promise<void>((r) => releaseSlowMedia = r);
  let releaseUpload!: () => void;
  const uploadGate = new Promise<void>((r) => releaseUpload = r);
  let uploadStarted!: () => void;
  const uploadStartedPromise = new Promise<void>((r) => uploadStarted = r);

  let web: Awaited<ReturnType<typeof createWeb>> | null = null;
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (req, info) => {
      const u = new URL(req.url);
      if (
        u.pathname === "/api/file" && u.searchParams.get("path") === slowPreview
      ) {
        await slowMediaGate;
      }
      if (u.pathname === "/api/upload") {
        uploadStarted();
        await uploadGate;
      }
      return await web!.handle(req, info.remoteAddr.hostname);
    },
  );
  const port = (server.addr as Deno.NetAddr).port;
  const addr = `127.0.0.1:${port}`;
  web = await createWeb({
    addr,
    key,
    stateDir: hostDir,
    log: () => {},
    profiles: {
      stateDirOf: () => null,
      list: () =>
        Promise.resolve([{
          name: "default",
          isDefault: true,
          enabled: true,
          running: true,
        }]),
      add: (name) => {
        profileActions.push(`add:${name}`);
        return Promise.resolve({
          name,
          isDefault: false,
          enabled: true,
          running: true,
        });
      },
      remove: (name, purge) => {
        profileActions.push(`remove:${name}:${!!purge}`);
        return Promise.resolve();
      },
      start: (name) => {
        profileActions.push(`start:${name}`);
        return Promise.resolve();
      },
      stop: (name) => {
        profileActions.push(`stop:${name}`);
        return Promise.resolve();
      },
    },
  });

  const proxy = await startRemoteProxy({
    remoteUrl: `http://${addr}`,
    remoteKey: key,
    stateDir: clientDir,
    log: () => {},
    sweepIntervalMs: 0,
  });

  try {
    assert(await proxy.waitConnected(5_000));
    await waitUntil(async () => {
      const raw = await Deno.readTextFile(`${clientDir}/state.json`).catch(() =>
        ""
      );
      return raw.includes("u0000000000000000000000000000000a");
    }, "initial account state mirrored");

    // 1. Slow preview media fetch must NOT block an unrelated sync reply.
    const slowPreviewReq = unixRpc(`${clientDir}/sock`, {
      id: 10,
      cmd: "preview",
      chat: "u00000000000000000000000000000002",
      messageId: "999",
    });
    // Give preview a moment to start stalling on /api/file.
    await new Promise((r) => setTimeout(r, 50));
    const syncReply = await unixRpc(`${clientDir}/sock`, {
      id: 11,
      cmd: "sync",
    });
    assertEquals(syncReply, { id: 11, ok: true, data: { cmd: "sync" } });
    releaseSlowMedia();
    const previewReply = await slowPreviewReq;
    assertEquals(previewReply.ok, true);

    const albumPhotoReply = await unixRpc(`${clientDir}/sock`, {
      id: 19,
      cmd: "albumPhoto",
      chat: "m" + "a".repeat(32),
      albumId: "1",
      oid: "o1",
    });
    assertEquals(albumPhotoReply.ok, true);
    const albumPath = String(
      (albumPhotoReply.data as { path?: string } | undefined)?.path ?? "",
    );
    assert(albumPath.startsWith(`${clientDir}/media/remote/`));
    assertEquals(albumPath === slowPreview, false);
    assertEquals(isChatMid("m" + "a".repeat(32)), true);
    assertEquals(isChatMid("u" + "0".repeat(32)), true);
    assertEquals(isChatMid("../bad"), false);

    // 2. Profile management commands route to HTTP endpoints cleanly.
    const addRes = await unixRpc(`${clientDir}/sock`, {
      id: 20,
      cmd: "profilesAdd",
      name: "work",
    });
    assertEquals(addRes.ok, true);
    assertEquals(
      (addRes.data as { profile: { name: string } }).profile.name,
      "work",
    );
    assertEquals(
      await unixRpc(`${clientDir}/sock`, {
        id: 21,
        cmd: "profilesStop",
        name: "work",
      }),
      { id: 21, ok: true },
    );
    assertEquals(
      await unixRpc(`${clientDir}/sock`, {
        id: 22,
        cmd: "profilesStart",
        name: "work",
      }),
      { id: 22, ok: true },
    );
    assertEquals(
      await unixRpc(`${clientDir}/sock`, {
        id: 23,
        cmd: "profilesRemove",
        name: "work",
        purge: true,
      }),
      { id: 23, ok: true },
    );
    assertEquals(profileActions, [
      "add:work",
      "stop:work",
      "start:work",
      "remove:work:true",
    ]);

    // 3. Account switch mid-upload prevents cross-account sendFile.
    const secretFile = `${clientDir}/private.txt`;
    await Deno.writeTextFile(secretFile, "account-a-secret");
    const sendPromise = unixRpc(`${clientDir}/sock`, {
      id: 30,
      cmd: "sendFile",
      chat: "u00000000000000000000000000000002",
      path: secretFile,
    });
    await uploadStartedPromise;
    await writeHostState("u0000000000000000000000000000000b");
    await waitUntil(async () => {
      const raw = await Deno.readTextFile(`${clientDir}/state.json`).catch(() =>
        ""
      );
      return raw.includes("u0000000000000000000000000000000b");
    }, "switched account state mirrored");
    releaseUpload();
    const blockedSend = await sendPromise;
    assertEquals(blockedSend.ok, false);
    assertEquals(upstreamSendFiles, 0);
  } finally {
    releaseSlowMedia();
    releaseUpload();
    await proxy.close();
    web?.close();
    await server.shutdown();
    for (const c of upstreamConns) {
      try {
        c.close();
      } catch { /* ignore */ }
    }
    try {
      upstreamListener.close();
    } catch { /* ignore */ }
    await upstreamLoop.catch(() => {});
    await Deno.remove(hostDir, { recursive: true }).catch(() => {});
    await Deno.remove(clientDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("remote proxy reconnects at once on a manual sync", async () => {
  const stateDir = await Deno.makeTempDir({ prefix: "enil-client-retry-" });
  let attempts = 0;
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    () => {
      attempts++;
      return new Response(null, { status: 503 });
    },
  );
  const proxy = await startRemoteProxy({
    remoteUrl: `http://127.0.0.1:${(server.addr as Deno.NetAddr).port}`,
    stateDir,
    log: () => {},
    sweepIntervalMs: 0,
  });
  try {
    // The waits double from one second, so the next one is four.
    await waitUntil(() => attempts === 3, "three attempts", 8_000);
    await delay(200);
    await unixRpc(`${stateDir}/sock`, { id: 1, cmd: "state" });
    await delay(300);
    assertEquals(attempts, 3, "other commands wait for the backoff");
    const reply = await unixRpc(`${stateDir}/sock`, { id: 2, cmd: "sync" });
    assertEquals(reply.ok, false);
    await waitUntil(() => attempts === 4, "the immediate attempt", 1_000);
  } finally {
    await proxy.close();
    await server.shutdown();
    await Deno.remove(stateDir, { recursive: true }).catch(() => {});
  }
});

Deno.test("remote proxy handles subscribe, filters live pushes, and forwards bridge commands", async () => {
  const hostDir = await Deno.makeTempDir({ prefix: "enil-host-sub-" });
  const clientDir = await Deno.makeTempDir({ prefix: "enil-client-sub-" });
  await Deno.mkdir(`${hostDir}/media`, { recursive: true });
  const hostMedia = `${hostDir}/media/ev-media.png`;
  await Deno.writeFile(hostMedia, PNG_1X1);

  const chatA = "u0000000000000000000000000000000a";
  const chatB = "u0000000000000000000000000000000b";
  await Deno.writeTextFile(
    `${hostDir}/state.json`,
    JSON.stringify({
      version: 1,
      bootId: "sub-boot-1",
      updatedAt: Date.now(),
      me: { mid: chatA, name: "Me" },
      login: { status: "ok" },
      chats: [],
    }),
  );

  const hostSock = `${hostDir}/sock`;
  const upstreamListener = Deno.listen({ transport: "unix", path: hostSock });
  const upstreamConns = new Set<Deno.UnixConn>();
  const upstreamCmds: Array<Record<string, unknown>> = [];
  const encoder = new TextEncoder();

  const upstreamLoop = (async () => {
    for await (const conn of upstreamListener) {
      upstreamConns.add(conn);
      (async () => {
        try {
          const lines = conn.readable
            .pipeThrough(new TextDecoderStream())
            .pipeThrough(new TextLineStream());
          for await (const line of lines) {
            if (!line.trim()) continue;
            const req = JSON.parse(line) as Record<string, unknown>;
            upstreamCmds.push(req);
            let reply: Record<string, unknown>;
            if (req.cmd === "events") {
              reply = {
                id: req.id,
                ok: true,
                data: {
                  bootId: "sub-boot-1",
                  seq: 5,
                  hasMore: false,
                  events: [{
                    seq: 5,
                    kind: "message",
                    chat: chatA,
                    message: { id: "m5", from: chatA, mediaPath: hostMedia },
                  }],
                },
              };
            } else {
              reply = { id: req.id, ok: true, data: { echo: req.cmd } };
            }
            await conn.write(encoder.encode(JSON.stringify(reply) + "\n"));
          }
        } catch {
          /* closed */
        } finally {
          upstreamConns.delete(conn);
          try {
            conn.close();
          } catch { /* ignore */ }
        }
      })();
    }
  })();

  const key = "sub-remote-proxy-key-123456";
  let web: Awaited<ReturnType<typeof createWeb>> | null = null;
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (req, info) => web!.handle(req, info.remoteAddr.hostname),
  );
  const port = (server.addr as Deno.NetAddr).port;
  web = await createWeb({
    addr: `127.0.0.1:${port}`,
    key,
    stateDir: hostDir,
    log: () => {},
  });

  const proxy = await startRemoteProxy({
    remoteUrl: `http://127.0.0.1:${port}`,
    remoteKey: key,
    stateDir: clientDir,
    log: () => {},
    sweepIntervalMs: 0,
  });

  const readFrames = (
    conn: Deno.UnixConn,
    out: Array<Record<string, unknown>>,
  ) =>
    (async () => {
      try {
        const lines = conn.readable
          .pipeThrough(new TextDecoderStream())
          .pipeThrough(new TextLineStream());
        for await (const line of lines) {
          if (!line.trim()) continue;
          out.push(JSON.parse(line) as Record<string, unknown>);
        }
      } catch { /* closed */ }
    })();

  let cFiltered: Deno.UnixConn | null = null;
  let cWithChats: Deno.UnixConn | null = null;
  let cUnfiltered: Deno.UnixConn | null = null;
  try {
    assert(await proxy.waitConnected(5_000));
    await waitUntil(async () => {
      const raw = await Deno.readTextFile(`${clientDir}/state.json`).catch(() =>
        ""
      );
      return raw.includes("sub-boot-1");
    }, "initial state mirrored");

    // 1. Validation happens locally without hitting upstream.
    for (
      const bad of [
        { id: 1, cmd: "subscribe", sinceSeq: -1 },
        { id: 2, cmd: "subscribe", chat: "../bad" },
        { id: 3, cmd: "subscribe", kinds: ["BAD!"] },
      ]
    ) {
      const res = await unixRpc(`${clientDir}/sock`, bad);
      assertEquals(res.ok, false);
    }
    assertEquals(upstreamCmds.length, 0);

    // 2. Read-only and draft bridge commands pass through proxy -> web -> upstream.
    for (
      const [idx, payload] of [
        { cmd: "categories" },
        { cmd: "draftSuggest", chat: chatA, text: "hi" },
        { cmd: "events", sinceSeq: 0 },
        { cmd: "recalled", chat: chatA },
      ].entries()
    ) {
      const res = await unixRpc(`${clientDir}/sock`, {
        id: 10 + idx,
        ...payload,
      });
      assertEquals(res.ok, true);
    }
    assertEquals(
      upstreamCmds.map((c) => c.cmd),
      ["categories", "draftSuggest", "events", "recalled"],
    );
    upstreamCmds.length = 0;

    // 3. Subscribe installs per-client filters and rewrites media in initial events.
    cFiltered = await Deno.connect({
      transport: "unix",
      path: `${clientDir}/sock`,
    });
    cWithChats = await Deno.connect({
      transport: "unix",
      path: `${clientDir}/sock`,
    });
    cUnfiltered = await Deno.connect({
      transport: "unix",
      path: `${clientDir}/sock`,
    });
    const fFrames: Array<Record<string, unknown>> = [];
    const wcFrames: Array<Record<string, unknown>> = [];
    const ufFrames: Array<Record<string, unknown>> = [];
    const readers = [
      readFrames(cFiltered, fFrames),
      readFrames(cWithChats, wcFrames),
      readFrames(cUnfiltered, ufFrames),
    ];

    await cFiltered.write(
      encoder.encode(
        JSON.stringify({
          id: "sub-f",
          cmd: "subscribe",
          sinceSeq: 0,
          chat: chatA,
          kinds: ["message"],
          includeChats: false,
        }) + "\n",
      ),
    );
    await cWithChats.write(
      encoder.encode(
        JSON.stringify({
          id: "sub-c",
          cmd: "subscribe",
          sinceSeq: 0,
          includeChats: true,
        }) + "\n",
      ),
    );

    await waitUntil(
      () =>
        fFrames.some((f) => f.id === "sub-f") &&
        wcFrames.some((f) => f.id === "sub-c"),
      "subscribe initial replies",
    );
    const subReply = fFrames.find((f) => f.id === "sub-f")!;
    assertEquals(subReply.ok, true);
    const initialEvents =
      (subReply.data as { events: Array<{ message: { mediaPath: string } }> })
        .events;
    assertEquals(initialEvents.length, 1);
    assert(
      initialEvents[0].message.mediaPath.startsWith(
        `${clientDir}/media/remote/`,
      ),
    );
    assertEquals(upstreamCmds.every((c) => c.cmd === "events"), true);

    // Wait for upstream push socket connection to exist before broadcasting.
    await waitUntil(
      () => upstreamConns.size > 0,
      "upstream socket connected",
    );
    for (const c of upstreamConns) {
      for (
        const frame of [
          {
            boot: "sub-boot-1",
            event: { seq: 6, kind: "reaction", chat: chatA },
          },
          {
            boot: "sub-boot-1",
            event: {
              seq: 7,
              kind: "message",
              chat: chatB,
              message: { id: "m7", from: chatB, text: "other" },
            },
          },
          {
            boot: "sub-boot-1",
            event: {
              seq: 8,
              kind: "message",
              chat: chatA,
              message: { id: "m8", from: chatA, text: "match" },
            },
          },
          {
            boot: "sub-boot-1",
            chat: { mid: chatA, name: "Alice", unread: 1 },
            chatsRevision: 10,
          },
        ]
      ) {
        await c.write(encoder.encode(JSON.stringify(frame) + "\n"));
      }
    }

    await waitUntil(
      () =>
        ufFrames.some((f) => "chat" in f) &&
        wcFrames.some((f) => "chat" in f) &&
        fFrames.some((f) =>
          (f.event as { seq?: number } | undefined)?.seq === 8
        ),
      "filtered pushes delivered",
    );
    // cFiltered only got seq 8 event, no reaction (seq 6), no chatB (seq 7), no chat patch.
    assertEquals(
      fFrames.filter((f) => "event" in f).map((f) =>
        (f.event as { seq: number }).seq
      ),
      [8],
    );
    assertEquals(fFrames.some((f) => "chat" in f), false);
    // cWithChats got all 3 events + chat patch.
    assertEquals(
      wcFrames.filter((f) => "event" in f).map((f) =>
        (f.event as { seq: number }).seq
      ),
      [6, 7, 8],
    );
    assertEquals(wcFrames.some((f) => "chat" in f), true);
    // Unsubscribed client got all 3 events + chat patch.
    assertEquals(
      ufFrames.filter((f) => "event" in f).map((f) =>
        (f.event as { seq: number }).seq
      ),
      [6, 7, 8],
    );
    assertEquals(ufFrames.some((f) => "chat" in f), true);

    cFiltered.close();
    cWithChats.close();
    cUnfiltered.close();
    await Promise.allSettled(readers);
  } finally {
    try {
      cFiltered?.close();
    } catch { /* ignore */ }
    try {
      cWithChats?.close();
    } catch { /* ignore */ }
    try {
      cUnfiltered?.close();
    } catch { /* ignore */ }
    await proxy.close();
    web?.close();
    await server.shutdown();
    for (const c of upstreamConns) {
      try {
        c.close();
      } catch { /* ignore */ }
    }
    try {
      upstreamListener.close();
    } catch { /* ignore */ }
    await upstreamLoop.catch(() => {});
    await Deno.remove(hostDir, { recursive: true }).catch(() => {});
    await Deno.remove(clientDir, { recursive: true }).catch(() => {});
  }
});
