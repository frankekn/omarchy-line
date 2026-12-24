/** State paths must agree with the shell permission flags even for empty XDG. */
import { assertEquals, assertRejects } from "@std/assert";
import { loadDaemonConfig, resolveStatePaths } from "./config.ts";
import { createDaemonServices } from "./services.ts";
import { searchMessages } from "./search.ts";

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

Deno.test("ENIL_LINE_IPV4 binds every LINE client to IPv4 and ignores other values", async () => {
  const bound = async (value: string | undefined) => {
    const realCreate = Deno.createHttpClient;
    const realFetch = globalThis.fetch;
    const addresses: (string | undefined)[] = [];
    Object.defineProperty(Deno, "createHttpClient", {
      configurable: true,
      value: (options: Deno.CreateHttpClientOptions) => {
        addresses.push(options.localAddress);
        return realCreate(options);
      },
    });
    globalThis.fetch = () =>
      Promise.reject(new DOMException("late", "TimeoutError"));
    try {
      const { guardedFetch, publicFetch } = loadDaemonConfig({
        get: (k) => k === "ENIL_LINE_IPV4" ? value : undefined,
      });
      for (const lineFetch of [guardedFetch, publicFetch]) {
        await assertRejects(() =>
          lineFetch("https://line.invalid/", {
            signal: AbortSignal.abort(new DOMException("late", "TimeoutError")),
          })
        );
      }
    } finally {
      Object.defineProperty(Deno, "createHttpClient", {
        configurable: true,
        value: realCreate,
      });
      globalThis.fetch = realFetch;
    }
    return addresses;
  };
  assertEquals(await bound("1"), ["0.0.0.0", "0.0.0.0"]);
  assertEquals(await bound("0"), [undefined, undefined]);
  assertEquals(await bound(undefined), [undefined, undefined]);
  const realError = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => lines.push(args.join(" "));
  try {
    assertEquals(await bound("yes"), [undefined, undefined]);
  } finally {
    console.error = realError;
  }
  assertEquals(lines, ["[env] ENIL_LINE_IPV4 ignored"]);
});

Deno.test("persisted cutoffs protect search and recalled results before archive cleanup", async () => {
  const root = await Deno.makeTempDir({ prefix: "enil-cutoff-" });
  const paths = resolveStatePaths({
    get: (k) => k === "XDG_STATE_HOME" || k === "HOME" ? root : undefined,
  });
  const me = "u" + "1".repeat(32), chat = "c" + "2".repeat(32);
  let services = createDaemonServices(paths);
  try {
    await Deno.mkdir(paths.STATE_DIR, { recursive: true });
    services.messageStore.append(
      me,
      chat,
      [1, 2, 3, 4, 5].map((n) => ({
        id: String(n),
        from: me,
        to: chat,
        createdTime: n * 100,
        text: "synthetic",
      })),
    );
    for (const id of ["1", "3", "5"]) {
      services.messageStore.tombstone(me, chat, id);
    }
    await services.messageStore.flush();
    services.localDeletes.deleteChat(me, chat, { deletedAt: 100, lastId: "1" });
    services.localDeletes.deleteMessage(me, chat, "4");
    services.localDeletes.deleteMessage(me, chat, "5");
    await services.localDeletes.save();
    // Simulate retirement immediately after the marker commit.
    services.close();
    services = createDaemonServices(paths);
    await services.localDeletes.load();
    await services.messageIndex.syncAccount(me, paths.MESSAGES_DIR);
    const search = services.messageIndex.search(me, {
      q: "synthetic",
      chat,
      limit: 1,
      before: 0,
    }, () => false);
    assertEquals(search.hits.map((row) => row.id), ["2"]);
    assertEquals(search.more, false);
    const fallback = await searchMessages({
      root: paths.MESSAGES_DIR,
      myMid: me,
      order: [chat],
      isHidden: () => false,
      isMessageHidden: services.localDeletes.isMessageHidden,
    }, { q: "synthetic", chat, limit: 1, before: 0 });
    assertEquals(fallback.hits.map((row) => row.id), ["2"]);
    assertEquals(fallback.more, false);
    assertEquals(
      services.messageIndex.listRecalled(me, { chat, limit: 1 }).map((r) =>
        r.id
      ),
      ["3"],
    );
    assertEquals(
      services.messageIndex.listRecalled(me, { messageId: "1" }),
      [],
    );
  } finally {
    services.close();
    await Deno.remove(root, { recursive: true });
  }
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
