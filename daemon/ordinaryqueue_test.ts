import { assertEquals } from "@std/assert";
import { createOrdinaryQueue } from "./bridge-contract.ts";

function harness() {
  const queue = createOrdinaryQueue();
  const started: string[] = [];
  const gates = new Map<string, () => void>();
  const add = (name: string, req: Record<string, unknown>) =>
    queue.run(req, () => {
      started.push(name);
      return new Promise<void>((resolve) => gates.set(name, resolve));
    });
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  return {
    queue,
    started,
    add,
    settle,
    async finish(name: string) {
      gates.get(name)!();
      await settle();
    },
  };
}
const page = { cmd: "history", overtakeSends: true };

Deno.test("a page read that asks to overtakes sends and draft updates only", async () => {
  const h = harness();
  h.add("send", { cmd: "send" });
  h.add("draft", { cmd: "draftClear" });
  h.add("read", page);
  h.add("read2", page);
  h.add("send2", { cmd: "send" });
  await h.settle();
  assertEquals(h.started, ["send", "read"]);
  await h.finish("read");
  assertEquals(h.started, ["send", "read", "read2"]);
  await h.finish("read2");
  // Sends keep their own order however quickly the reads finish.
  await h.finish("send");
  assertEquals(h.started.slice(3), ["draft"]);
  await h.finish("draft");
  assertEquals(h.started.slice(3), ["draft", "send2"]);
  await h.finish("send2");
  await h.queue.idle();
});

Deno.test("a page read still waits for deletes, and a plain read for everything", async () => {
  const h = harness();
  h.add("send", { cmd: "send" });
  h.add("delete", { cmd: "deleteMessage" });
  h.add("read", page);
  await h.settle();
  assertEquals(h.started, ["send"]);
  await h.finish("send");
  await h.finish("delete");
  assertEquals(h.started, ["send", "delete", "read"]);
  await h.finish("read");

  h.add("send3", { cmd: "send" });
  h.add("plain", { cmd: "history" });
  await h.settle();
  assertEquals(h.started.slice(3), ["send3"]);
  await h.finish("send3");
  assertEquals(h.started.slice(3), ["send3", "plain"]);
  await h.finish("plain");
});

Deno.test("a forward starts in order but nothing waits for its download", async () => {
  const h = harness();
  h.add("delete", { cmd: "deleteMessage" });
  h.add("forward", { cmd: "forwardMedia" });
  h.add("send", { cmd: "send" });
  h.add("logout", { cmd: "logout" });
  await h.settle();
  assertEquals(h.started, ["delete"]);
  await h.finish("delete");
  assertEquals(h.started, ["delete", "forward", "send"]);
  await h.finish("send");
  assertEquals(h.started.slice(3), ["logout"]);
  await h.finish("logout");
  await h.queue.idle();
  await h.finish("forward");
});

Deno.test("only the next reaction waits for a reaction", async () => {
  const h = harness();
  h.add("react", { cmd: "react" });
  h.add("undo", { cmd: "react" });
  h.add("send", { cmd: "send" });
  h.add("react3", { cmd: "react" });
  await h.settle();
  assertEquals(h.started, ["react", "send"]);
  await h.finish("send");
  assertEquals(h.started, ["react", "send"], "not before the undo");
  await h.finish("react");
  assertEquals(h.started, ["react", "send", "undo"]);
  await h.finish("undo");
  assertEquals(h.started.at(-1), "react3");
  await h.finish("react3");
  // And one with nothing to wait for starts in its place.
  h.add("later", { cmd: "react" });
  h.add("logout", { cmd: "logout" });
  await h.settle();
  assertEquals(h.started.slice(-2), ["later", "logout"]);
});

Deno.test("a full queue also waits for its reactions", async () => {
  const h = harness();
  h.add("react", { cmd: "react" });
  h.add("undo", { cmd: "react" });
  h.add("send", { cmd: "send" });
  let idle = false;
  const waiting = h.queue.idle().then(() => idle = true);
  await h.settle();
  await h.finish("send");
  await h.finish("react");
  assertEquals(idle, false);
  await h.finish("undo");
  await waiting;
});

Deno.test("a failed reaction does not stall the next one", async () => {
  const queue = createOrdinaryQueue();
  const failed = queue.run({ cmd: "react" }, () => Promise.reject(new Error()));
  let ran = false;
  const next = queue.run({ cmd: "react" }, () => {
    ran = true;
    return Promise.resolve();
  });
  await failed.catch(() => {});
  await next;
  assertEquals(ran, true);
});

Deno.test("a failed command does not stall the ones behind it", async () => {
  const queue = createOrdinaryQueue();
  const failed = queue.run({ cmd: "send" }, () => Promise.reject(new Error()));
  let ran = false;
  const next = queue.run({ cmd: "send" }, () => {
    ran = true;
    return Promise.resolve();
  });
  await failed.catch(() => {});
  await next;
  assertEquals(ran, true);
});
