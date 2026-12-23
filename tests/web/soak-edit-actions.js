// Exercise the message menu after incoming edits. This is not part of CI.
// CHROMIUM=/usr/bin/chromium ENIL_WEB_TEST_PORT=18460 \
//   deno run --frozen -A tests/web/soak-edit-actions.js
import { assert, CHAT, runSuite, tapSocket } from "./harness.js";

await runSuite("soak-edit-actions", async (h) => {
  assert.equal(h.browserName, "chromium");
  const context = await h.context({ locale: "en-US" });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  const tap = await tapSocket(page);
  await h.signIn(page);
  const state = await h.state();
  const history = await h.request({
    id: 1,
    cmd: "history",
    chat: CHAT,
    count: 50,
    markRead: false,
  });
  const original = history.find((message) =>
    message.text === "晚上回來吃飯嗎？"
  );
  assert.ok(original);
  await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
  const row = page.locator(`article[data-message-id="${original.id}"]`);
  await row.waitFor();
  // The faces that show when the menu opens; it is closed again.
  const countFaces = async () => {
    await row.getByRole("button", { name: "Message actions" }).click();
    const faces = page.getByRole("menuitemradio");
    await faces.first().waitFor();
    const count = await faces.count();
    await page.keyboard.press("Escape");
    return count;
  };
  const before = await countFaces();
  let seq = Math.max(0, ...state.events.map((event) => event.seq));
  async function snapshot(label) {
    await cdp.send("HeapProfiler.collectGarbage");
    const dom = await cdp.send("Memory.getDOMCounters");
    const heap = await cdp.send("Runtime.getHeapUsage");
    const elements = await page.evaluate(() =>
      document.querySelectorAll("*").length
    );
    console.log(JSON.stringify({ label, dom, heap, elements }));
  }
  await snapshot(0);
  let afterFirst;
  for (let i = 0; i < 300; i++) {
    const message = { ...original, text: `Edited soak ${i}` };
    tap.socket.send(JSON.stringify({
      event: { seq: ++seq, at: Date.now(), kind: "edit", chat: CHAT, message },
      boot: state.bootId,
    }));
    if (i === 0 || (i + 1) % 100 === 0) {
      await row.getByText(message.text, { exact: true }).waitFor();
      await snapshot(i + 1);
    }
    if (i === 0) afterFirst = await countFaces();
  }
  const afterRepeated = await countFaces();
  console.log(JSON.stringify({ before, afterFirst, afterRepeated }));
  assert.equal(before, 6, "reactions before edit");
  assert.equal(afterFirst, 6, "reactions after edit");
  assert.equal(afterRepeated, 6, "reactions after repeated edits");
  await cdp.detach();
});
