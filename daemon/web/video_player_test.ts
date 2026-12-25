// A video plays in its message, and becomes a file card when it cannot.
import { assert, assertEquals } from "@std/assert";
import { createModel } from "./public/js/model.js";
import { stopMediaIn } from "./public/js/dom.js";
import { keepsVideo } from "./public/js/message-node.js";
import { createMediaView } from "./public/js/view-media.js";

/** The few DOM parts a media row uses. */
class FakeNode extends EventTarget {
  children: FakeNode[] = [];
  parent: FakeNode | null = null;
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  attributes = new Map<string, string>();
  className = "";
  textContent = "";
  hidden = false;
  complete = true;
  paused = true;
  videoWidth = 0;
  currentTime = 0;
  classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
  constructor(readonly tag: string) {
    super();
  }
  get isConnected(): boolean {
    return this.tag === "root" || Boolean(this.parent?.isConnected);
  }
  get src() {
    return this.attributes.get("src") ?? "";
  }
  set src(value: string) {
    this.attributes.set("src", value);
  }
  get firstElementChild() {
    return this.children[0];
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  append(...nodes: (FakeNode | string)[]) {
    for (const node of nodes) {
      if (typeof node === "string") continue;
      node.remove();
      node.parent = this;
      this.children.push(node);
    }
  }
  remove() {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter((n) => n !== this);
    this.parent = null;
  }
  replaceChildren(...nodes: FakeNode[]) {
    for (const child of [...this.children]) child.remove();
    this.append(...nodes);
  }
  replaceWith(node: FakeNode) {
    const parent = this.parent;
    if (!parent) return;
    node.remove();
    parent.children[parent.children.indexOf(this)] = node;
    node.parent = parent;
    this.parent = null;
  }
  matches(selector: string) {
    return selector.split(",").some((part) => {
      const [tag, name] = part.trim().split(".");
      return (!tag || tag === this.tag) &&
        (!name || this.className.split(" ").includes(name));
    });
  }
  querySelectorAll(selector: string): FakeNode[] {
    return this.children.flatMap((child) => [
      ...(child.matches(selector) ? [child] : []),
      ...child.querySelectorAll(selector),
    ]);
  }
  querySelector(selector: string) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  focus() {}
  play() {
    this.paused = false;
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
  }
  load() {}
}

function withPage(
  run: (page: {
    list: FakeNode;
    toasts: string[];
    add: (message: Record<string, unknown>) => FakeNode;
  }) => void,
) {
  const saved = ["document", "IntersectionObserver"].map((name) =>
    [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  const ids = new Map<string, FakeNode>();
  const values: Record<string, unknown> = {
    document: {
      activeElement: null,
      getElementById(id: string) {
        if (!ids.has(id)) ids.set(id, new FakeNode("root"));
        return ids.get(id);
      },
      createElement: (tag: string) => new FakeNode(tag),
      createElementNS: (_space: string, tag: string) => new FakeNode(tag),
    },
    IntersectionObserver: class {
      observe() {}
      unobserve() {}
    },
  };
  for (const [name, value] of Object.entries(values)) {
    Object.defineProperty(globalThis, name, { configurable: true, value });
  }
  try {
    const model = createModel();
    Object.assign(model, { account: "me", active: "c1" });
    const toasts: string[] = [];
    const view = createMediaView({
      model,
      t: (key: string) => key,
      toast: (text: string) => toasts.push(text),
    });
    const list = ids.get("messages")!;
    run({
      list,
      toasts,
      add(message) {
        const row = new FakeNode("article");
        list.append(row);
        view.addMedia(
          row,
          { contentType: "VIDEO", hasMedia: true, ...message },
          "c1",
        );
        return row;
      },
    });
  } finally {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
}

function press(row: FakeNode) {
  row.querySelector(".video-play")!.dispatchEvent(new Event("click"));
  return row.querySelector("video")!;
}

Deno.test("a video is requested by the press and plays in its message", () => {
  withPage(({ add }) => {
    const row = add({ id: "1", previewable: true, mediaPath: "/media/t.jpg" });
    // Only the thumbnail loads with the conversation.
    assertEquals(row.querySelectorAll("video").length, 0);
    assert(row.querySelector("img")!.src.includes("thumb=1"));
    const video = press(row);
    assert(video.src.includes("/api/open?chat=c1&messageId=1"));
    assert(!video.src.includes("download=1"));
    assertEquals(video.paused, false);
    assertEquals(video.getAttribute("playsinline"), "");
    // Nothing is left to press twice, and the file can still be saved.
    assertEquals(row.querySelector(".video-play"), null);
    assert(row.querySelector("a.file-save-link"));
  });
});

Deno.test("a video that fails once can be pressed again and goes on from there", () => {
  withPage(({ add, toasts }) => {
    const row = add({ id: "1" });
    const load = (video: FakeNode) => {
      video.videoWidth = 32;
      video.dispatchEvent(new Event("loadeddata"));
    };
    let video = press(row);
    load(video);
    // Each failure after it played further is a first one again.
    for (const at of [12, 30]) {
      video.currentTime = at;
      video.dispatchEvent(new Event("timeupdate"));
      video.dispatchEvent(new Event("error"));
      assertEquals(row.querySelectorAll("video").length, 0);
      assertEquals(row.querySelector("a.file-open-main"), null);
      video = press(row);
      load(video);
      assertEquals(video.currentTime, at);
    }
    assertEquals(toasts, ["mediaFailed", "mediaFailed"]);
  });
});

Deno.test("a video that loads but breaks at the same place becomes a file card", () => {
  withPage(({ add, toasts }) => {
    const row = add({ id: "1" });
    for (const at of [12, 12]) {
      const video = press(row);
      video.videoWidth = 32;
      video.dispatchEvent(new Event("loadeddata"));
      video.currentTime = at;
      video.dispatchEvent(new Event("timeupdate"));
      video.dispatchEvent(new Event("error"));
    }
    assert(row.querySelector("a.file-open-main"));
    assertEquals(row.querySelector(".video-play"), null);
    assertEquals(toasts, ["mediaFailed"]);
  });
});

Deno.test("a video that cannot play becomes a file card that opens it", () => {
  withPage(({ add }) => {
    // One the browser refuses twice, and one it can only play the sound of.
    for (const [id, event] of [["1", "error"], ["2", "loadeddata"]]) {
      const row = add({ id });
      let video = press(row);
      video.dispatchEvent(new Event(event));
      if (event === "error") {
        video = press(row);
        video.dispatchEvent(new Event(event));
      }
      assertEquals([video.paused, video.src], [true, ""]);
      assertEquals(row.querySelectorAll("video").length, 0);
      assert(row.querySelector("a.file-open-main"));
      assertEquals(row.querySelectorAll("a.file-save-link").length, 1);
    }
  });
});

Deno.test("a video stopped with its row does not turn into an error", () => {
  withPage(({ add }) => {
    const row = add({ id: "1" });
    const video = press(row);
    stopMediaIn(row);
    video.dispatchEvent(new Event("error"));
    assertEquals(video.paused, true);
    assertEquals(row.querySelector("a.file-open-main"), null);
  });
});

Deno.test("starting one video pauses the other", () => {
  withPage(({ list, add }) => {
    const first = press(add({ id: "1" })), second = press(add({ id: "2" }));
    const event = new Event("play");
    Object.defineProperty(event, "target", { value: second });
    list.dispatchEvent(event);
    assertEquals([first.paused, second.paused], [true, false]);
  });
});

Deno.test("a playing video stays through updates until it is recalled or expires", () => {
  withPage(({ add }) => {
    const row = add({ id: "1" });
    const video = { contentType: "VIDEO", mediaCached: true };
    assertEquals(keepsVideo(row, video), false);
    press(row);
    assertEquals(keepsVideo(row, video), true);
    assertEquals(keepsVideo(row, { ...video, unsent: true }), false);
    assertEquals(keepsVideo(row, { ...video, mediaState: "expired" }), false);
  });
});
