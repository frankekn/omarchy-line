/** State paths must agree with the shell permission flags even for empty XDG. */
import { assertEquals } from "@std/assert";
import { loadDaemonConfig, resolveStatePaths } from "./config.ts";
import { createDaemonServices } from "./services.ts";

Deno.test("an empty XDG_STATE_HOME falls back to the home state directory", async () => {
  const moduleUrl = new URL("./env.ts", import.meta.url).href;
  const out = await new Deno.Command(Deno.execPath(), {
    args: [
      "eval",
      "--frozen",
      `import { STATE_DIR } from ${
        JSON.stringify(moduleUrl)
      }; console.log(STATE_DIR);`,
    ],
    env: { XDG_STATE_HOME: "" },
    stdout: "piped",
    stderr: "piped",
  }).output();
  assertEquals(out.code, 0, new TextDecoder().decode(out.stderr));
  assertEquals(
    new TextDecoder().decode(out.stdout).trim(),
    `${Deno.env.get("HOME")}/.local/state/enil`,
  );
});

Deno.test("resolveStatePaths and loadDaemonConfig compute isolated config without global env", () => {
  const fakeEnv = (entries: Record<string, string | undefined>) => ({
    get: (k: string) => entries[k],
  });
  const paths = resolveStatePaths(
    fakeEnv({
      HOME: "/home/alice",
      XDG_STATE_HOME: "/var/state",
      ENIL_PROFILE: "work",
    }),
  );
  assertEquals(paths.STATE_DIR, "/var/state/enil/profiles/work");
  assertEquals(paths.INDEX_PATH, "/var/state/enil/profiles/work/index.db");
  assertEquals(
    paths.EVENT_LOG_PATH,
    "/var/state/enil/profiles/work/eventlog.db",
  );

  const cfg = loadDaemonConfig(
    fakeEnv({
      ENIL_CHAT_LIMIT: "120",
      ENIL_PUSH_STALE_MS: "0",
      ENIL_READ_RECEIPT_MODE: "manual",
      ENIL_MEDIA_AUTO_DOWNLOAD: "off",
      ENIL_INCREMENTAL: "0",
      ENIL_LEGY: "auto",
    }),
  );
  assertEquals(cfg.CHAT_LIMIT, 120);
  assertEquals(cfg.PUSH_STALE_MS, 180_000);
  assertEquals(cfg.READ_RECEIPT_MODE, "manual");
  assertEquals(cfg.MEDIA_AUTO_DOWNLOAD_MODE, "off");
  assertEquals(cfg.INCREMENTAL_REFRESH, false);
  assertEquals(cfg.LEGY, { encrypted: "auto" });
});

Deno.test("createDaemonServices instantiates isolated stores wired with localDeletes and closes cleanly", async () => {
  const dir = await Deno.makeTempDir({ prefix: "enil-services-" });
  const paths = resolveStatePaths({
    get: (k) => k === "HOME" ? dir : k === "XDG_STATE_HOME" ? dir : undefined,
  });
  const services = createDaemonServices(paths);
  try {
    services.localDeletes.deleteChat("u_me", "c1", { deletedAt: 100 });
    await services.messageStore.append("u_me", "c1", [
      { id: "m1", createdTime: 50, from: "u_other", text: "hidden by cutoff" },
      { id: "m2", createdTime: 200, from: "u_other", text: "visible hello" },
    ]);
    const res = services.messageIndex.search(
      "u_me",
      { q: "hello", chat: "", limit: 10, before: 0 },
      () => false,
    );
    assertEquals(res.hits.map((h) => h.id), ["m2"]);
    assertEquals(
      services.messageIndex.search(
        "u_me",
        { q: "cutoff", chat: "", limit: 10, before: 0 },
        () => false,
      ).hits.length,
      0,
    );
  } finally {
    services.close();
    await Deno.remove(dir, { recursive: true });
  }
});
