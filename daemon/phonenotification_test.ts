import { assertEquals, assertRejects } from "@std/assert";
import type { Client } from "@evex/linejs";
import { BRIDGE_MUTATION_COMMANDS } from "./bridge-contract.ts";
import { handlePhoneNotificationCommand } from "./modules/phonenotificationcommands.ts";
import { RESTRICTED_TEXT } from "./modules/text.ts";

function fakeLine(value: boolean | undefined) {
  const line = {
    value,
    current: true,
    restricted: false,
    applies: true,
    calls: [] as unknown[],
    after: (_call: string) => {},
  };
  const owner = {
    base: {
      getReqseq: () => {
        line.after("getReqseq");
        return Promise.resolve(7);
      },
      talk: {
        getSettings: (args: unknown) => {
          line.calls.push(["getSettings", args]);
          line.after("getSettings");
          return Promise.resolve({
            notificationEnable: true,
            identityIdentifier: "someone@example.com",
            notificationDisabledWithSub: line.value,
          });
        },
        updateSettingsAttributes2: (
          args: { settings: { notificationDisabledWithSub: boolean } },
        ) => {
          line.calls.push(["update", args]);
          if (line.applies) {
            line.value = args.settings.notificationDisabledWithSub;
          }
          line.after("update");
          return Promise.resolve([16]);
        },
      },
    },
  } as unknown as Client;
  const run = (req: Record<string, unknown>) =>
    handlePhoneNotificationCommand(req, {
      owner,
      isCurrent: () => line.current,
      restricted: () => line.restricted,
    });
  return { line, run };
}

const READ = ["getSettings", { syncReason: "INTERNAL" }];
const write = (value: boolean) => ["update", {
  reqSeq: 7,
  settings: { notificationDisabledWithSub: value },
  attributesToUpdate: ["NOTIFICATION_DISABLED_WITH_SUB"],
}];
const set = (silencedWhileConnected: unknown) => ({
  cmd: "setPhoneNotifications",
  silencedWhileConnected,
});

Deno.test("reading the phone notification setting returns that one field", async () => {
  for (const value of [true, false]) {
    const { line, run } = fakeLine(value);
    assertEquals(await run({ cmd: "phoneNotifications" }), {
      ok: true,
      data: { silencedWhileConnected: value },
    });
    assertEquals(line.calls, [READ]);
  }
});

Deno.test("a setting LINE leaves out is an error, not off", async () => {
  const { line, run } = fakeLine(undefined);
  const refused = { ok: false, error: "LINE 沒有回報手機通知設定" };
  assertEquals(await run({ cmd: "phoneNotifications" }), refused);
  assertEquals(await run(set(false)), refused);
  assertEquals(line.calls, [READ, READ]);
});

Deno.test("a change writes one attribute and reports what LINE kept", async () => {
  for (const wanted of [true, false]) {
    const { line, run } = fakeLine(!wanted);
    assertEquals(await run(set(wanted)), {
      ok: true,
      data: { silencedWhileConnected: wanted },
    });
    assertEquals(line.calls, [READ, write(wanted), READ]);
  }
});

Deno.test("a setting that already matches is not written", async () => {
  const { line, run } = fakeLine(false);
  assertEquals(await run(set(false)), {
    ok: true,
    data: { silencedWhileConnected: false },
  });
  assertEquals(line.calls, [READ]);
});

Deno.test("a change LINE accepts but does not keep is a failure", async () => {
  const { line, run } = fakeLine(true);
  line.applies = false;
  assertEquals(await run(set(false)), {
    ok: false,
    error: "LINE 沒有套用手機通知設定",
  });
});

Deno.test("only a boolean can change the setting", async () => {
  const { line, run } = fakeLine(true);
  for (const value of [undefined, null, "false", 0]) {
    assertEquals((await run(set(value)))?.ok, false);
  }
  assertEquals(line.calls, []);
});

Deno.test("a restriction stops the command before the next LINE request", async () => {
  const refused = { ok: false, error: RESTRICTED_TEXT };
  const before = fakeLine(true);
  before.line.restricted = true;
  assertEquals(await before.run({ cmd: "phoneNotifications" }), refused);
  assertEquals(await before.run(set(false)), refused);
  assertEquals(before.line.calls, []);
  for (const stopAt of ["getSettings", "getReqseq"]) {
    const { line, run } = fakeLine(true);
    line.after = (call) => {
      if (call === stopAt) line.restricted = true;
    };
    assertEquals(await run(set(false)), refused);
    assertEquals(line.calls, [READ]);
  }
});

Deno.test("a replaced session neither writes nor answers for the old account", async () => {
  const refused = { ok: false, error: "尚未登入" };
  for (
    const [stopAt, calls] of [
      ["getSettings", [READ]],
      ["getReqseq", [READ]],
      ["update", [READ, write(false)]],
    ] as const
  ) {
    const { line, run } = fakeLine(true);
    line.after = (call) => {
      if (call === stopAt) line.current = false;
    };
    assertEquals(await run(set(false)), refused);
    assertEquals(line.calls, [...calls]);
  }
});

Deno.test("a failed write reaches the caller and is not sent again", async () => {
  const { line, run } = fakeLine(true);
  line.after = (call) => {
    if (call === "update") throw new Error("EXCESSIVE_ACCESS");
  };
  await assertRejects(async () => await run(set(false)), Error, "EXCESSIVE");
  assertEquals(line.calls, [READ, write(false)]);
});

Deno.test("only the change counts as a mutation, and other commands pass by", () => {
  assertEquals(BRIDGE_MUTATION_COMMANDS.has("setPhoneNotifications"), true);
  assertEquals(BRIDGE_MUTATION_COMMANDS.has("phoneNotifications"), false);
  assertEquals(fakeLine(true).run({ cmd: "mute" }), null);
});

Deno.test("enil-ctl phone-notifications sends the setting and honours the guards", async () => {
  const stateHome = await Deno.makeTempDir({ prefix: "enil-ctl-phone-" });
  await Deno.mkdir(`${stateHome}/enil`, { recursive: true });
  const listener = Deno.listen({
    transport: "unix",
    path: `${stateHome}/enil/sock`,
  });
  const received: Record<string, unknown>[] = [];
  const serving = (async () => {
    for await (const conn of listener) {
      const buffer = new Uint8Array(4096);
      const size = await conn.read(buffer) ?? 0;
      const { id, ...req } = JSON.parse(
        new TextDecoder().decode(buffer.subarray(0, size)),
      );
      received.push(req);
      await conn.write(
        new TextEncoder().encode(
          JSON.stringify({
            id,
            ok: true,
            data: { silencedWhileConnected: false },
          }) + "\n",
        ),
      );
      conn.close();
    }
  })();
  const ctl = async (args: string[], env: Record<string, string> = {}) =>
    (await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "-A",
        new URL("./enil-ctl.ts", import.meta.url).pathname,
        "phone-notifications",
        ...args,
      ],
      env: { XDG_STATE_HOME: stateHome, ...env },
    }).output()).code;
  try {
    assertEquals(await ctl([], { ENIL_READONLY: "1" }), 0);
    assertEquals(await ctl(["on"]), 0);
    assertEquals(await ctl(["off"]), 0);
    const sent = [
      { cmd: "phoneNotifications" },
      { cmd: "setPhoneNotifications", silencedWhileConnected: false },
      { cmd: "setPhoneNotifications", silencedWhileConnected: true },
    ];
    assertEquals(received, sent);
    assertEquals(await ctl(["maybe"]), 2);
    for (
      const [name, value] of [
        ["ENIL_READONLY", "1"],
        ["ENIL_AGENT_DRAFT_ONLY", "1"],
        ["ENIL_ALLOW_CHATS", "u1"],
      ]
    ) {
      assertEquals(await ctl(["on"], { [name]: value }) !== 0, true);
    }
    assertEquals(received, sent);
  } finally {
    listener.close();
    await serving;
    await Deno.remove(stateHome, { recursive: true });
  }
});
