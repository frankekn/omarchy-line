// Browser-level regressions for IME and the shared composer protocol.
import { assert, CHAT, tapSocket, until } from "./harness.js";
import { storedDrafts } from "./drafts-fixture.js";

export async function sharedDrafts(h) {
  const context = await h.context({
    locale: "en-US",
    viewport: { width: 390, height: 844 },
  });
  const page = await context.newPage();
  let sharedText = "";
  const sharedDaemon = {
    client(frame, channel) {
      let data;
      if (frame.cmd === "draftsList") {
        data = {
          drafts: sharedText ? [{ chat: CHAT, text: sharedText }] : [],
          suggestions: [],
        };
      } else if (frame.cmd === "draftSet" || frame.cmd === "draftClear") {
        sharedText = frame.text || "";
        data = {};
      } else return true;
      channel.socket.send(JSON.stringify({ id: frame.id, ok: true, data }));
      return false;
    },
  };
  const tap = await tapSocket(page, sharedDaemon);
  await h.signIn(page);
  const state = await h.state();
  let seq = Math.max(0, ...(state.events || []).map((e) => e.seq)) + 100;
  const emit = (event) =>
    tap.socket.send(JSON.stringify({
      boot: state.bootId,
      event: { kind: "draft", chat: CHAT, seq: seq++, ...event },
    }));
  const setRemote = (text) =>
    emit({ draftAction: "set", draft: { chat: CHAT, text } });
  const input = page.locator("#message-input");
  const waitText = (value) =>
    until(async () => await input.inputValue() === value, "composer value");
  const cdp = h.browserName === "chromium"
    ? await context.newCDPSession(page)
    : null;
  if (cdp) {
    await page.locator("#mobile-search-toggle").click();
    const search = page.locator("#search");
    await search.fill("STUB");
    await cdp.send("Input.imeSetComposition", {
      text: "ㄅ",
      selectionStart: 1,
      selectionEnd: 1,
    });
    await search.press("Escape");
    assert.ok((await search.inputValue()).startsWith("STUB"));
    await cdp.send("Input.imeSetComposition", {
      text: "",
      selectionStart: 0,
      selectionEnd: 0,
    });
    await search.fill("");
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
  await page.getByRole("log").getByText("晚上回來吃飯嗎？").waitFor();

  setRemote("first remote version");
  await waitText("first remote version");
  setRemote("second remote version");
  await waitText("second remote version");
  sharedText = "updated while away";
  await page.reload();
  await page.locator("#connection.connected").waitFor();
  await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
  await waitText("updated while away");
  emit({ draftAction: "clear" });
  await waitText("");

  await input.focus();
  if (cdp) {
    await cdp.send("Input.imeSetComposition", {
      text: "ㄓ",
      selectionStart: 1,
      selectionEnd: 1,
    });
  } else {
    await input.dispatchEvent("compositionstart");
  }
  setRemote("remote during composition");
  // The following event confirms that the socket delivered the edit.
  emit({
    draftAction: "suggest",
    suggestion: { id: "barrier", chat: CHAT, text: "delivery barrier" },
  });
  await page.locator(".draft-suggestion").waitFor();
  assert.equal(await input.inputValue(), cdp ? "ㄓ" : "");
  if (cdp) {
    await cdp.send("Input.imeSetComposition", {
      text: "",
      selectionStart: 0,
      selectionEnd: 0,
    });
  } else {
    await input.evaluate((node) =>
      node.dispatchEvent(
        new CompositionEvent("compositionend", { data: "", bubbles: true }),
      )
    );
  }
  await waitText("remote during composition");
  emit({ draftAction: "dismiss", draftId: "barrier" });
  emit({ draftAction: "clear" });
  await waitText("");
  assert.ok(!tap.sent.some((f) => f.cmd === "send" || f.cmd === "draftSet"));
  h.step("cancel-composition-adopts-remote-draft-without-sending");

  setRemote("same text");
  await waitText("same text");
  await input.dispatchEvent("compositionstart");
  setRemote("changed elsewhere");
  emit({
    draftAction: "suggest",
    suggestion: { id: "barrier2", chat: CHAT, text: "next barrier" },
  });
  await page.getByText("next barrier", { exact: true }).waitFor();
  await input.evaluate((node) =>
    node.dispatchEvent(
      new CompositionEvent("compositionend", {
        data: "same text",
        bubbles: true,
      }),
    )
  );
  assert.equal(await input.inputValue(), "same text");
  emit({ draftAction: "dismiss", draftId: "barrier2" });
  emit({ draftAction: "clear" });
  await waitText("");
  h.step("same-text-ime-commit-keeps-the-local-value");

  if (cdp) {
    await input.focus();
    await cdp.send("Input.imeSetComposition", {
      text: "ㄓㄨ",
      selectionStart: 2,
      selectionEnd: 2,
    });
    await page.waitForTimeout(550); // Longer than the shared draft debounce.
    assert.ok(!tap.sent.some((f) => f.cmd === "draftSet"));
    await cdp.send("Input.insertText", { text: "注" });
    await until(() => sharedText === "注", "committed IME text");
  }
  await input.fill("A");
  await until(() => sharedText === "A", "acknowledged draft");
  await input.press("End");
  await input.press("b");
  await input.press("Backspace");
  await page.waitForTimeout(550);
  assert.equal(sharedText, "A");
  setRemote("remote edit");
  emit({ draftAction: "clear" });
  // The suggestion follows the two events on the same socket and serves as
  // a delivery barrier before checking that the local edit survived them.
  emit({
    draftAction: "suggest",
    suggestion: { id: "s1", chat: CHAT, text: "plain suggestion" },
  });
  await page.locator(".draft-suggestion").waitFor();
  assert.equal(await input.inputValue(), "A");

  const row = page.locator("article").filter({ hasText: "晚上回來吃飯嗎？" });
  await row.locator(".message-more").click();
  await page.getByRole("menuitem", { name: "Reply", exact: true }).click();
  await page.locator(".draft-suggestion-actions button").first().click();
  assert.equal(await page.locator("#reply-target").isHidden(), true);
  await input.press("Enter");
  await until(
    () =>
      tap.sent.some((f) => f.cmd === "send" && f.text === "plain suggestion"),
    "plain send without the previous reply target",
  );
  await until(() => sharedText === "", "composer clear after send");
  await input.fill("quick send");
  await input.press("Enter");
  await page.waitForTimeout(550);
  assert.equal(sharedText, "");
  assert.ok(
    !tap.sent.some((f) => f.cmd === "draftSet" && f.text === "quick send"),
  );

  // The second tab opened the same local copy, but it has never edited it.
  await input.fill("old copy");
  await until(() => sharedText === "old copy", "original draft");
  const second = await context.newPage();
  const otherTap = await tapSocket(second, sharedDaemon);
  await second.goto(h.base);
  await second.getByRole("button", { name: /STUB 家庭群組/ }).click();
  const otherInput = second.locator("#message-input");
  assert.equal(await otherInput.inputValue(), "old copy");
  await input.fill("newer in first tab");
  await until(() => sharedText === "newer in first tab", "new first-tab draft");
  const requestStart = otherTap.sent.length;
  await otherInput.press("Home");
  await second.waitForTimeout(550);
  const stored = () => page.evaluate(storedDrafts);
  assert.equal((await stored())[state.me.mid][CHAT].text, "newer in first tab");
  assert.ok(
    !otherTap.sent.slice(requestStart).some((f) => f.cmd === "draftSet"),
  );
  await otherInput.fill("edited in second tab");
  assert.equal(
    (await stored())[state.me.mid][CHAT].text,
    "edited in second tab",
  );
  await until(
    () => sharedText === "edited in second tab",
    "actual second-tab edit",
  );
  // Returning to this tab's last acknowledged value is now a real change to
  // the shared draft, even when the intermediate keystroke was debounced.
  await input.press("x");
  await input.press("Backspace");
  await until(() => sharedText === "newer in first tab", "first-tab re-edit");
  await context.close();
  h.step("shared-drafts-revert-composition-suggestion-and-remote-events");
  await draftDuringFlush(h);
}

async function draftDuringFlush(h) {
  const context = await h.context({ locale: "en-US" });
  const page = await context.newPage();
  const { bootId } = await h.state();
  let writes = 0;
  const tap = await tapSocket(page, {
    client(frame, { socket }) {
      const reply = (data) =>
        socket.send(JSON.stringify({ id: frame.id, ok: true, data }));
      if (frame.cmd === "draftSet") {
        // Drop the first acknowledgement. On reconnect, the old event
        // arrives before the pending write in a different chat completes.
        if (++writes === 1) return false;
        socket.send(JSON.stringify({
          boot: bootId,
          event: {
            kind: "draft",
            chat: CHAT,
            seq: 100001,
            draftAction: "set",
            draft: { chat: CHAT, text: "old replay" },
          },
        }));
        reply({});
        return false;
      }
      if (frame.cmd !== "draftsList") return true;
      const drafts = writes >= 2 ? [{ chat: CHAT, text: "new snapshot" }] : [];
      reply({ drafts, suggestions: [] });
      return false;
    },
  });
  await h.signIn(page);
  const input = page.locator("#message-input");
  await page.getByRole("button", { name: /STUB Alice/ }).click();
  await input.fill("pending in other chat");
  await until(() => writes === 1, "pending write");
  await page.getByRole("button", { name: /STUB 家庭群組/ }).click();
  await page.getByRole("log").getByText("晚上回來吃飯嗎？").waitFor();
  await tap.socket.close({ code: 4001, reason: "offline" });
  await until(
    async () => await input.inputValue() === "new snapshot",
    "draft list supersedes the event received during flush",
  );
  assert.equal(writes, 2);
  await context.close();
  h.step("draft-list-supersedes-event-during-flush");
}
