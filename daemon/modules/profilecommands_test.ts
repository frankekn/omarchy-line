import { assertEquals } from "@std/assert";
import {
  handleProfileCommand,
  type ProfileCommandManager,
} from "./profilecommands.ts";

function manager(
  overrides: Partial<ProfileCommandManager> = {},
): ProfileCommandManager {
  return {
    list: () => Promise.resolve([]),
    add: (name) => Promise.resolve({ name }),
    remove: () => Promise.resolve(),
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    ...overrides,
  };
}

Deno.test("profile handler leaves other commands to the dispatcher", () => {
  assertEquals(handleProfileCommand({ cmd: "ping" }, manager()), null);
});

Deno.test("profile handler refuses management without a manager", async () => {
  assertEquals(
    await handleProfileCommand({ cmd: "profilesList" }, null),
    { ok: false, error: "只有 default daemon 支援 profile 管理" },
  );
});

Deno.test("profile handler preserves list and normalized add shapes", async () => {
  const calls: string[] = [];
  const profiles = [{ name: "default" }];
  const target = manager({
    list: () => Promise.resolve(profiles),
    add: (name) => {
      calls.push(name);
      return Promise.resolve({ name });
    },
  });

  assertEquals(
    await handleProfileCommand({ cmd: "profilesList" }, target),
    { ok: true, data: { profiles } },
  );
  assertEquals(
    await handleProfileCommand(
      { cmd: "profilesAdd", name: "  Studio_X " },
      target,
    ),
    { ok: true, data: { profile: { name: "studio_x" } } },
  );
  assertEquals(calls, ["studio_x"]);
});

Deno.test("profile handler maps manager failures to command errors", async () => {
  const target = manager({
    remove: () => Promise.reject(new Error("找不到 profile")),
  });
  assertEquals(
    await handleProfileCommand({
      cmd: "profilesRemove",
      name: "missing",
    }, target),
    { ok: false, error: "找不到 profile" },
  );
});
