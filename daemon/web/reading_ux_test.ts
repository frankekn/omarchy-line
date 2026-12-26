// What a reader notices around an open chat: read receipts behind a dialog,
// failed searches, the next unread chat, and texts that wait to be sent.
import { assertEquals, assertStringIncludes } from "@std/assert";
import { createChatController } from "./public/js/controller-chat.js";
import { createComposerController } from "./public/js/controller-composer.js";
import { createSendController } from "./public/js/controller-send.js";
import { createDraftStore } from "./public/js/drafts.js";
import { createModel } from "./public/js/model.js";
import { createPresence } from "./public/js/presence.js";
import { createChatsView } from "./public/js/view-chats.js";
import { createSearchView } from "./public/js/view-search.js";
import { createSwitcherView } from "./public/js/view-switcher.js";

const noop = () => {};
function tick() {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, 0);
  return promise;
}

/** As much of an element as the views under test touch. */
class FakeElement extends EventTarget {
  id = "";
  value = "";
  hidden = false;
  open = false;
  title = "";
  isConnected = true;
  dataset: Record<string, string> = {};
  style = {};
  children: FakeElement[] = [];
  #classes = new Set<string>();
  #text = "";
  #attributes = new Map<string, string>();
  classList = {
    contains: (name: string) => this.#classes.has(name),
    add: (name: string) => void this.#classes.add(name),
    remove: (name: string) => void this.#classes.delete(name),
    toggle: (name: string, on = !this.#classes.has(name)) => {
      if (on) this.#classes.add(name);
      else this.#classes.delete(name);
      return on;
    },
  };
  set className(value: string) {
    this.#classes = new Set(value.split(" ").filter(Boolean));
  }
  get className() {
    return [...this.#classes].join(" ");
  }
  set textContent(value: string) {
    this.children = [];
    this.#text = String(value);
  }
  get textContent(): string {
    return this.#text + this.children.map((node) => node.textContent).join("");
  }
  append(...nodes: (FakeElement | string)[]) {
    for (const node of nodes) {
      if (typeof node !== "string") {
        this.children.push(node);
        continue;
      }
      const text = new FakeElement();
      text.textContent = node;
      this.children.push(text);
    }
  }
  replaceChildren(...nodes: (FakeElement | string)[]) {
    this.children = [];
    this.append(...nodes);
  }
  setAttribute(name: string, value: string) {
    this.#attributes.set(name, String(value));
  }
  getAttribute(name: string) {
    return this.#attributes.get(name) ?? null;
  }
  removeAttribute(name: string) {
    this.#attributes.delete(name);
  }
  querySelector(_selector: string) {
    return new FakeElement();
  }
  querySelectorAll(_selector: string) {
    return this.children.filter((node) =>
      node.getAttribute("role") === "option"
    );
  }
  contains(node: unknown) {
    return node === this;
  }
  showModal() {
    this.open = true;
  }
  close() {
    this.open = false;
  }
  focus() {}
  scrollIntoView() {}
}

/** Runs `body` in a page 1200 pixels wide with the focus. */
async function withPage(
  body: (page: {
    $: (id: string) => FakeElement;
    document: EventTarget;
    dialog: FakeElement;
  }) => void | Promise<void>,
  width = 1200,
) {
  const elements = new Map<string, FakeElement>();
  const $ = (id: string) => {
    if (!elements.has(id)) elements.set(id, new FakeElement());
    return elements.get(id)!;
  };
  const dialog = new FakeElement();
  const document = Object.assign(new EventTarget(), {
    hidden: false,
    hasFocus: () => true,
    title: "",
    activeElement: null,
    body: new FakeElement(),
    getElementById: $,
    createElement: () => new FakeElement(),
    createElementNS: () => new FakeElement(),
    querySelector: (selector: string) =>
      selector === "dialog[open]" ? (dialog.open ? dialog : null) : null,
  });
  const fakes: Record<string, unknown> = {
    document,
    innerWidth: width,
    matchMedia: () => ({ matches: width <= 700, addEventListener: noop }),
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLDialogElement: FakeElement,
    addEventListener: noop,
  };
  const saved = Object.keys(fakes).map((name) =>
    [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  for (const [name, value] of Object.entries(fakes)) {
    Object.defineProperty(globalThis, name, {
      value,
      configurable: true,
      writable: true,
    });
  }
  try {
    await body({ $, document, dialog });
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
}

function openModel() {
  const model = createModel();
  return Object.assign(model, {
    account: "me",
    active: "c1",
    chatOpen: true,
    connected: true,
  });
}

/** The `close` of a dialog, whose target is the dialog. */
function closed(dialog: FakeElement) {
  const event = new Event("close");
  Object.defineProperty(event, "target", { value: dialog });
  return event;
}

Deno.test("a message that lands behind Settings is read only once Settings closes", async () => {
  await withPage(({ document, dialog }) => {
    const model = openModel();
    model.messages = [{ id: "7", from: "peer", time: 1 }] as never;
    const sent: unknown[] = [];
    let autoRead = true;
    const ctx: Record<string, unknown> = {
      model,
      t: (key: string) => key,
      autoReadEnabled: () => autoRead,
      command: (cmd: string, args: { upTo?: string }) => {
        sent.push([cmd, args.upTo]);
        return Promise.resolve();
      },
    };
    Object.assign(ctx, createPresence(ctx));
    const view = createChatsView(ctx);
    Object.assign(ctx, view);
    Object.assign(ctx, createChatController(ctx));
    const markCurrentRead = ctx.markCurrentRead as () => void;

    dialog.open = true;
    markCurrentRead();
    document.dispatchEvent(closed(dialog)); // Another dialog is still open.
    assertEquals(sent, []);
    assertEquals(view.isViewingChat(), false);
    assertEquals(view.isChatAttended(), true, "the bottom is still followed");

    dialog.open = false;
    document.dispatchEvent(closed(dialog));
    assertEquals(sent, [["markRead", "7"]]);

    // Automatic reading off: still in view, so no sound, but no receipt.
    autoRead = false;
    assertEquals(view.isViewingChat(), true);
    markCurrentRead();
    assertEquals(sent.length, 1);
  });
});

Deno.test("closing a dialog while the chat reloads also reads the rows that then arrive", async () => {
  const model = openModel();
  model.messages = [{ id: "7", from: "peer", time: 1, text: "old" }] as never;
  let canAutoRead = false;
  const history = Promise.withResolvers<object[]>();
  const read: unknown[] = [];
  const chat = createChatController({
    model,
    t: (key: string) => key,
    canAutoRead: () => canAutoRead,
    command: (cmd: string, args: { upTo?: string }) => {
      if (cmd === "history") return history.promise;
      if (cmd === "markRead") read.push(args.upTo);
      return Promise.resolve([]);
    },
    renderMessages: noop,
    reconcilePending: noop,
    updateMentionPicker: noop,
    renderActiveHeader: noop,
    displayError: noop,
    loadCachedHistory: () => Promise.resolve(null),
    saveCachedHistory: () => Promise.resolve(),
  });
  const loading = chat.loadHistory("c1", false);
  canAutoRead = true;
  chat.markCurrentRead();
  history.resolve([
    { id: "7", from: "peer", time: 1, text: "old" },
    { id: "8", from: "peer", time: 2, text: "new" },
  ]);
  await loading;
  assertEquals(read, ["7", "8"]);
});

Deno.test("a failed search shows why and a retry, never that nothing matches", async () => {
  await withPage(async ({ $ }) => {
    const model = openModel();
    const answers: (() => Promise<unknown>)[] = [];
    const asked: { before?: number }[] = [];
    const toasts: unknown[] = [];
    createSearchView({
      model,
      t: (key: string) => key === "searchFailed" ? "failed: {reason}" : key,
      english: true,
      displayError: (error: unknown) => toasts.push(error),
      command: (_cmd: string, args: { before?: number }) => {
        asked.push(args);
        return answers.shift()!();
      },
    });
    const list = $("message-search-list"),
      status = $("message-search-status"),
      retry = $("message-search-retry");
    const visible = () => !status.classList.contains("sr-only");
    const hit = { chat: "c1", id: "1", time: 5, snippet: "hello" };

    answers.push(() => Promise.reject(new Error("offline")));
    $("search").value = "hello";
    $("message-search-open").dispatchEvent(new Event("click"));
    await tick();
    assertEquals([status.textContent, visible()], ["failed: offline", true]);
    assertEquals([retry.hidden, list.children.length], [false, 0]);
    assertEquals(toasts, [], "announced once");

    answers.push(() => Promise.resolve({ results: [], partial: true }));
    retry.dispatchEvent(new Event("click"));
    await tick();
    assertStringIncludes(status.textContent, "searchPartial");
    assertEquals([visible(), retry.hidden], [true, true]);
    assertEquals(list.textContent, "", "a cut-off search proves nothing");

    // More results fail: the ones found stay, and retry asks for the rest.
    answers.push(
      () => Promise.resolve({ results: [hit], more: true }),
      () => Promise.reject(new Error("offline")),
      () => Promise.resolve({ results: [{ ...hit, id: "0", time: 4 }] }),
    );
    $("message-search-open").dispatchEvent(new Event("click"));
    await tick();
    assertEquals([visible(), list.children.length], [false, 2]);
    const more = new Event("click");
    Object.defineProperty(more, "target", {
      value: Object.assign(new FakeElement(), {
        closest: () => list.children[1],
      }),
    });
    list.dispatchEvent(more);
    await tick();
    assertEquals([list.children.length, retry.hidden], [1, false]);
    retry.dispatchEvent(new Event("click"));
    await tick();
    assertEquals(asked.at(-1)?.before, 5);
    assertEquals([list.children.length, retry.hidden], [2, true]);

    answers.push(() => Promise.resolve({ results: [] }));
    $("message-search-open").dispatchEvent(new Event("click"));
    await tick();
    assertEquals([list.textContent, visible()], ["searchNoResults", false]);
  });
});

Deno.test("next unread reopens the last chat from a phone's list, and says when there is no other", async () => {
  await withPage(({ $ }) => {
    const model = openModel();
    model.chats = [{ mid: "c1", name: "One", unread: 2 }] as never;
    const opened: string[] = [], toasts: string[] = [];
    let shown = true;
    createSwitcherView({
      model,
      t: (key: string) => key,
      isChatShown: () => shown,
      openChat: (chat: string) => opened.push(chat),
      toast: (text: string) => toasts.push(text),
    });
    const next = () => $("next-unread").dispatchEvent(new Event("click"));
    next();
    assertEquals([opened, toasts], [[], ["noOtherUnread"]]);
    shown = false;
    next();
    assertEquals([opened, toasts.length], [["c1"], 1]);
    // Another unread chat still comes before it.
    model.chats = [
      { mid: "c1", name: "One", unread: 2, lastTime: 2 },
      { mid: "c2", name: "Two", unread: 1, lastTime: 1 },
    ] as never;
    next();
    assertEquals(opened, ["c1", "c2"]);
  }, 390);
});

function sendHarness() {
  const values = new Map<string, string>();
  const storage = {
    get length() {
      return values.size;
    },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
  const model = openModel();
  model.connected = false;
  const field = { text: "", cursor: 0, end: 0, composing: false };
  const sent: string[] = [], commands: string[] = [];
  let connection = Promise.withResolvers<boolean>();
  let reply = Promise.withResolvers<void>();
  const ctx: Record<string, unknown> = {
    model,
    t: (key: string) => key,
    ...createDraftStore(model, storage),
    renderMessages: noop,
    updateReply: noop,
    resizeComposer: noop,
    focusComposer: noop,
    setMentionVisibility: noop,
    toast: noop,
    displayError: noop,
    readComposer: () => ({ ...field }),
    writeComposer: (text: string, at: number) =>
      Object.assign(field, { text, cursor: at, end: at }),
    clearComposer: () => Object.assign(field, { text: "", cursor: 0, end: 0 }),
    waitConnected: () => {
      connection = Promise.withResolvers<boolean>();
      return connection.promise;
    },
    command: (cmd: string, args: { text: string }) => {
      if (cmd !== "send" && cmd !== "reply") return Promise.resolve();
      sent.push(args.text);
      commands.push(cmd);
      reply = Promise.withResolvers<void>();
      return reply.promise;
    },
  };
  const composer = createComposerController(ctx);
  Object.assign(ctx, composer);
  const send = createSendController(ctx);
  return {
    model,
    composer,
    commands,
    storage,
    field,
    sent,
    send,
    ids: () =>
      (model.messages as { requestId: string }[]).map((row) => row.requestId),
    texts: () => (model.messages as { text: string }[]).map((row) => row.text),
    async reconnect() {
      model.connected = true;
      connection.resolve(true);
      await tick();
    },
    async finish() {
      reply.resolve();
      await tick();
    },
  };
}

Deno.test("a cancelled text is not sent after reconnecting and is gone after a reload", async () => {
  const h = sendHarness();
  h.send.submitText("first");
  h.send.submitText("second");
  h.send.submitText("third");
  h.send.cancelQueued("c1", h.ids()[1]);
  assertEquals(h.texts(), ["first", "third"]);
  assertEquals(h.model.queued.size, 2);
  assertEquals(h.field.text, "second", "it can be edited and sent again");

  const reloaded = createModel();
  const stored = createDraftStore(reloaded, h.storage);
  assertEquals(
    stored.pendingFor("c1", "me").map((row: { text: string }) => row.text),
    ["first", "third"],
  );

  await h.reconnect();
  await h.finish();
  await h.finish();
  assertEquals(h.sent, ["first", "third"]);
});

Deno.test("an answer typed while a file uploads still goes out as a reply", async () => {
  const h = sendHarness();
  const quote = { id: "9", fromName: "Bob", text: "hi" };
  h.model.reply = quote as never;
  h.field.text = "half an answer";
  // The upload that began under this reply is done.
  h.composer.dropReply("c1", "9");
  assertEquals(h.model.reply as unknown, quote);
  h.send.submitText(h.field.text);
  await h.reconnect();
  assertEquals([h.sent, h.commands], [["half an answer"], ["reply"]]);

  // Nothing typed yet: the file was the answer.
  h.model.reply = quote as never;
  h.field.text = " ";
  h.composer.dropReply("c1", "9");
  assertEquals(h.model.reply, null);
});

Deno.test("cancelling the only waiting text leaves the queue working", async () => {
  const h = sendHarness();
  h.send.submitText("wrong");
  h.send.cancelQueued("c1", h.ids()[0]);
  h.send.submitText("right");
  await h.reconnect();
  assertEquals(h.sent, ["right"]);
});

Deno.test("cancel does nothing once the text is on its way", async () => {
  const h = sendHarness();
  h.send.submitText("going");
  const [id] = h.ids();
  await h.reconnect();
  h.send.cancelQueued("c1", id);
  assertEquals([h.texts(), h.sent, h.field.text], [["going"], ["going"], ""]);
  assertEquals(h.model.sending.has(id), true);
  await h.finish();
  assertEquals(
    (h.model.messages as { status: string }[]).map((row) => row.status),
    ["sent"],
  );
});

Deno.test("a cancelled reply with a mention comes back whole, but not over a new text", () => {
  const h = sendHarness();
  const label = "@Bob", mid = "u" + "0".repeat(32);
  h.model.reply = { id: "9", fromName: "Bob", text: "hi" } as never;
  h.model.mentions = [{ start: 0, end: 4, label, mid }] as never;
  h.send.submitText("@Bob yes");
  h.send.cancelQueued("c1", h.ids()[0]);
  assertEquals(h.field.text, "@Bob yes");
  assertEquals((h.model.reply as { id: string } | null)?.id, "9");
  assertEquals(h.model.mentions as unknown[], [
    { start: 0, end: 4, label, mid },
  ]);

  h.send.submitText("@Bob yes");
  h.field.text = "something new";
  h.send.cancelQueued("c1", h.ids()[0]);
  assertEquals([h.field.text, h.texts()], ["something new", []]);
});
