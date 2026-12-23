import { assertEquals } from "@std/assert";
import {
  continuesMessageRun,
  placePictures,
} from "./public/js/message-grouping.js";
import { applyEvent, withOwnReaction } from "./public/js/protocol.js";

const time = new Date(2026, 5, 1, 12).getTime();
function item(overrides = {}) {
  const message = { from: "peer", time, contentType: "NONE", ...overrides };
  return {
    type: "message",
    message,
    time: Number(message.time),
    day: new Date(message.time).toDateString(),
  };
}

Deno.test("conversation runs require adjacent authors within five minutes", () => {
  const first = item();
  assertEquals(continuesMessageRun(first, item()), true);
  assertEquals(
    continuesMessageRun(first, item({ time: time + 300_000 })),
    true,
  );
  assertEquals(
    continuesMessageRun(first, item({ time: time + 300_001 })),
    false,
  );
  assertEquals(continuesMessageRun(first, item({ time: time - 1 })), false);
  assertEquals(continuesMessageRun(first, item({ from: "other" })), false);
  assertEquals(
    continuesMessageRun(item({ from: "" }), item({ from: "" })),
    false,
  );
  assertEquals(continuesMessageRun(undefined, first), false);
  for (const type of ["day", "unread", "older"]) {
    assertEquals(continuesMessageRun({ ...first, type }, first), false);
  }
});

Deno.test("conversation boundaries preserve exceptional messages and local days", () => {
  for (
    const boundary of [
      { pending: true },
      { pending: true, status: "failed" },
      { pending: true, status: "uncertain" },
      { unsent: true },
      { decryptFailed: true },
      { replyTo: { id: "origin" } },
      { contentType: "CHATEVENT" },
      { contentType: "POSTNOTIFICATION" },
      { time: null },
      { time: NaN },
    ]
  ) {
    assertEquals(continuesMessageRun(item(boundary), item()), false);
    assertEquals(continuesMessageRun(item(), item(boundary)), false);
  }
  const midnight = new Date(2026, 5, 2).getTime();
  assertEquals(
    continuesMessageRun(item({ time: midnight - 1 }), item({ time: midnight })),
    false,
  );
});

Deno.test("a send in progress keeps the spacing its echo will have", () => {
  const item = (extra: object) => ({
    type: "message",
    day: "d",
    time: 1000,
    message: { from: "me", time: 1000, contentType: "NONE", ...extra },
  });
  for (const status of ["sending", "sent"]) {
    assertEquals(
      continuesMessageRun(item({}), item({ pending: true, status })),
      true,
    );
  }
});

type Placed = ReturnType<typeof item> & { tile?: string };
const picture = (seconds: number, extra: object = {}): Placed =>
  item({
    contentType: "IMAGE",
    previewable: true,
    text: "",
    time: time + seconds * 1000,
    ...extra,
  });
const tiles = (items: Placed[]) => {
  placePictures(items);
  return items.map((one) => one.tile);
};
const alone = (extra: object, second: object = {}) =>
  tiles([picture(0, extra), picture(1, second)]).every((tile) => tile === "");

Deno.test("pictures sent together share a block and others stay alone", () => {
  assertEquals(tiles([picture(0)]), [""]);
  assertEquals(tiles([picture(0), picture(15)]), [
    "tile tile-of-2 tile-start tile-low tile-first",
    "tile tile-of-2 tile-low tile-last",
  ]);
  assertEquals(tiles([picture(0), picture(16)]), ["", ""]);
  // A group mark decides on its own, however long the pictures took.
  const group = (id: string, index: number, total = 2) => ({
    photoGroup: { id, index, total },
  });
  assertEquals(alone(group("a", 1), group("b", 1)), true);
  assertEquals(alone(group("a", 1)), true);
  assertEquals(
    tiles([picture(0, group("a", 1)), picture(90, group("a", 2))]).every(
      (tile) => tile?.startsWith("tile "),
    ),
    true,
  );
  for (
    const extra of [
      { from: "other" },
      { text: "words" },
      { unsent: true },
      { decryptFailed: true },
      { replyTo: { id: "origin" } },
      { previewable: false },
      { mediaState: "expired" },
      { pending: true, status: "failed" },
      { contentType: "VIDEO" },
    ]
  ) assertEquals(alone(extra), true, JSON.stringify(extra));
  // An upload already takes its place. Its text is the file's name.
  assertEquals(
    tiles([
      picture(0),
      picture(1, {
        pending: true,
        status: "uploading",
        text: "a.png",
        fileName: "a.png",
      }),
    ]).at(-1),
    "tile tile-of-2 tile-low tile-last",
  );
});

Deno.test("a block of pictures knows its rows, its name and its end", () => {
  const five = [0, 1, 2, 3, 4].map((second) => picture(second));
  placePictures(five, 0, () => true);
  assertEquals(five.map((one) => one.tile), [
    "tile tile-of-3 tile-start tile-named tile-first",
    "tile tile-of-3 tile-named",
    "tile tile-of-3 tile-named",
    "tile tile-of-3 tile-start tile-low",
    "tile tile-of-3 tile-low tile-last",
  ]);
  const four = tiles([0, 1, 2, 3].map((second) => picture(second)));
  assertEquals(four.filter((tile) => tile?.includes("tile-start")).length, 2);
  // A marked block keeps its columns while the rest are still on their way.
  const arriving = [1, 2].map((index) =>
    picture(index, { photoGroup: { id: "a", index, total: 6 } })
  );
  assertEquals(
    tiles(arriving).every((tile) => tile?.includes("tile-of-3")),
    true,
  );
  // A picture that joins the end reports where its block began.
  const grown = [picture(-60), ...five.slice(0, 3)];
  placePictures(grown);
  grown.push(picture(3));
  assertEquals(placePictures(grown, 4), 1);
  assertEquals(grown[0].tile, "");
  assertEquals(grown[1].tile, "tile tile-of-2 tile-start tile-first");
});

Deno.test("a reader has one reaction at most on a message", () => {
  const nice = { type: "NICE", count: 2, mine: false };
  const love = { type: "LOVE", count: 1, mine: true };
  assertEquals(withOwnReaction(undefined, "FUN"), [
    { type: "FUN", count: 1, mine: true },
  ]);
  assertEquals(withOwnReaction([nice, love], "NICE"), [
    { type: "NICE", count: 3, mine: true },
  ]);
  assertEquals(
    withOwnReaction([{ ...nice, mine: true }, { ...love, mine: false }], "SAD"),
    [
      { type: "NICE", count: 1, mine: false },
      { ...love, mine: false },
      { type: "SAD", count: 1, mine: true },
    ],
  );
  assertEquals(withOwnReaction([nice, love], "UNDO"), [nice]);
  assertEquals(withOwnReaction([nice], "UNDO"), [nice]);
  // Picking the same one again changes nothing.
  assertEquals(withOwnReaction([love], "LOVE"), [love]);
});

Deno.test("a recalled picture message keeps none of its content", () => {
  const [recalled] = applyEvent(
    [{
      id: "1",
      from: "peer",
      contentType: "RICH",
      text: "",
      altText: "words",
      richImage: {
        image: "https://pics.example.test/1040",
        width: 1,
        height: 1,
        areas: [],
      },
    }],
    { kind: "unsend", messageId: "1" },
    "me",
  );
  assertEquals(recalled.unsent, true);
  assertEquals(JSON.stringify(recalled).includes("example.test"), false);
  assertEquals(JSON.stringify(recalled).includes("words"), false);
});
