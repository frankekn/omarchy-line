import { assertEquals } from "@std/assert";
import { createChatController } from "./public/js/controller-chat.js";
import { makeHistoryStore } from "./public/js/history-store.js";
import { createModel } from "./public/js/model.js";

type Row = { id: string; from: string; time: number; text: string };
const rows = (from: number, to: number): Row[] =>
  Array.from({ length: to - from + 1 }, (_, i) => ({
    id: String(from + i),
    from: "peer",
    time: from + i,
    text: `m${from + i}`,
  }));
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function store() {
  const reads: PromiseWithResolvers<Row[]>[] = [];
  const history = makeHistoryStore({
    loadCachedHistory: () => {
      const read = Promise.withResolvers<Row[]>();
      reads.push(read);
      return read.promise;
    },
    saveCachedHistory: () => Promise.resolve(),
  });
  return { history, reads };
}
const saved = (history: ReturnType<typeof store>["history"], chat = "c1") =>
  history.getSync("me", chat)?.map((row: { id: string }) => row.id) ?? null;

Deno.test("opening a pressed chat joins the read its press began", async () => {
  const { history, reads } = store();
  history.warm("me", "c1");
  history.warm("me", "c1");
  let shown: string[] = [];
  void history.hydrate(
    "me",
    "c1",
    (found: Row[]) => shown = found.map((row) => row.id),
  );
  assertEquals(reads.length, 1);
  reads[0].resolve(rows(1, 2));
  await flush();
  assertEquals(shown, ["1", "2"]);
  // Already in memory: a second press reads nothing.
  history.warm("me", "c1");
  assertEquals(reads.length, 1);
});

Deno.test("a pressed chat's read never outlives what replaced it", async () => {
  for (const change of ["replace", "clear", "removeChat"] as const) {
    const { history, reads } = store();
    history.warm("me", "c1");
    if (change === "clear") history.clear();
    else if (change === "replace") {
      void history.replace("me", "c1", rows(8, 9));
    } else void history.removeChat("me", "c1");
    reads[0].resolve(rows(1, 2));
    await flush();
    assertEquals(saved(history), change === "replace" ? ["8", "9"] : null);
  }
});

Deno.test("an event that lands during a pressed chat's read is kept", async () => {
  const { history, reads } = store();
  history.warm("me", "c1");
  void history.applyEvent("me", "c1", {
    kind: "message",
    chat: "c1",
    message: rows(3, 3)[0],
  });
  let shown: string[] = [];
  void history.hydrate(
    "me",
    "c1",
    (found: Row[]) => shown = found.map((row) => row.id),
  );
  for (let i = 0; i < 5; i++) {
    for (const read of reads) read.resolve(rows(1, 2));
    await flush();
  }
  assertEquals(shown, ["1", "2", "3"]);
  assertEquals(saved(history), ["1", "2", "3"]);
});

function page() {
  const model = Object.assign(createModel(), {
    account: "me",
    active: "u1",
    connected: true,
    everConnected: true,
    chatOpen: true,
    messages: rows(51, 100),
  });
  const history: PromiseWithResolvers<Row[]>[] = [];
  const errors: unknown[] = [], drawn: string[] = [];
  const fits = Promise.withResolvers<void>();
  const controller = createChatController({
    model,
    t: (key: string) => key,
    command() {
      const reply = Promise.withResolvers<Row[]>();
      history.push(reply);
      return reply.promise;
    },
    displayError: (error: unknown) => errors.push(error),
    reconcilePending() {},
    renderMessages: (mode: string) => drawn.push(mode),
    olderPageFits: () => fits.promise,
  });
  return { model, controller, history, errors, drawn, fits };
}
const first = (p: ReturnType<typeof page>) =>
  (p.model.messages as unknown as Row[])[0].id;

Deno.test("an early page waits for its moment; one asked for at the top does not", async () => {
  const p = page();
  const early = p.controller.loadOlder({ early: true });
  p.history[0].resolve(rows(1, 50));
  await flush();
  assertEquals([first(p), p.drawn.length], ["51", 0]);
  p.fits.resolve();
  await early;
  assertEquals([first(p), p.drawn], ["1", ["anchor"]]);

  const top = page();
  const load = top.controller.loadOlder();
  top.history[0].resolve(rows(1, 50));
  await load;
  assertEquals(first(top), "1");
});

Deno.test("an early page held for a chat that has since closed is dropped", async () => {
  const p = page();
  const early = p.controller.loadOlder({ early: true });
  p.history[0].resolve(rows(1, 50));
  await flush();
  p.model.historyGeneration++;
  p.model.active = "u2";
  p.fits.resolve();
  await early;
  assertEquals([first(p), p.drawn.length], ["51", 0]);
});

Deno.test("a failed early page stays quiet and is not repeated", async () => {
  const p = page();
  const early = p.controller.loadOlder({ early: true });
  p.history[0].reject(new Error("refused"));
  assertEquals(await early, false);
  assertEquals(p.errors, []);
  await p.controller.loadOlder({ early: true });
  assertEquals(p.history.length, 1);
  // The reader at the top asks again, and hears about a failure.
  const top = p.controller.loadOlder();
  p.history[1].reject(new Error("refused"));
  assertEquals(await top, false);
  assertEquals(p.errors.length, 1);
  // A page that loads means early ones are worth asking for again.
  const next = p.controller.loadOlder();
  p.history[2].resolve(rows(1, 50));
  await next;
  void p.controller.loadOlder({ early: true });
  assertEquals(p.history.length, 4);
});

Deno.test("a restricted account asks for no early page", async () => {
  const p = page();
  Object.assign(p.model, { state: { link: { reason: "restricted" } } });
  await p.controller.loadOlder({ early: true });
  assertEquals(p.history.length, 0);
});
