// A logout that could not delete the token (LOGOUT_TOKEN_KEPT) leaves the
// reason on the LINE sign-in screen with a way to log out again, after the
// state has turned idle. It goes away when the user closes it, a logout
// succeeds, or LINE is signed in again. Axe and no horizontal scroll at 1280,
// 390 and 320 px.
import axe from "npm:axe-core@4.10.3";
import { assert, tapSocket, until } from "./harness.js";

// The daemon's sentence, read from the file that owns it: a copy here would
// pass while the daemon said something else.
const [, KEPT_ZH, KEPT_EN] =
  /LOGOUT_TOKEN_KEPT: \{\s*zh: "([^"]+)",\s*en: "([^"]+)"/
    .exec(
      await Deno.readTextFile(
        new URL("../../daemon/wire-errors.ts", import.meta.url),
      ),
    );
const STILL_EN = "Tried again: the login data is still on disk";
const keptReply = (id) => ({
  id,
  ok: false,
  error: KEPT_ZH,
  code: "LOGOUT_TOKEN_KEPT",
});

async function axeScan(page, label) {
  const violations = await page.evaluate(async () => {
    const scan = await globalThis.axe.run(document, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa"] },
    });
    return scan.violations.flatMap((rule) =>
      rule.nodes.map((node) => `${rule.id} ${node.target.join(" ")}`)
    );
  });
  assert.deepEqual(violations, [], `axe ${label}`);
}

async function overflow(page) {
  return await page.evaluate(() =>
    [document.scrollingElement, ...document.querySelectorAll(".line-login")]
      .flatMap((node) =>
        node && node.getClientRects().length &&
          node.scrollWidth > node.clientWidth + 1
          ? [`${node.className || node.tagName} ${node.scrollWidth}`]
          : []
      )
  );
}

export async function logoutKept(h) {
  const context = await h.context({
    locale: "en-US",
    viewport: { width: 1280, height: 800 },
    // Bypasses CSP to inject axe; the app's headers are unchanged.
    bypassCSP: true,
  });
  const page = await context.newPage();
  // "kept": the stub runs the logout, and its ok becomes LOGOUT_TOKEN_KEPT.
  // "pass": the stub's reply goes through. "hold": the stub never sees the
  // logout, and the test sends the reply and the states in its own order.
  let mode = "kept";
  let refuse = false;
  let held = false;
  const logouts = [];
  const tap = await tapSocket(page, {
    refuse: () => refuse,
    client(frame) {
      if (frame.cmd !== "logout") return true;
      logouts.push(frame.id);
      return mode !== "hold";
    },
    server(frame, tap) {
      if (held && (frame.web === "state" || frame.web === "state-delta")) {
        return false;
      }
      if (mode !== "kept" || !logouts.includes(frame.id)) return true;
      tap.socket.send(JSON.stringify(keptReply(frame.id)));
      return false;
    },
  });
  const inject = (frame) => {
    held = true;
    tap.socket.send(frame);
  };
  const kept = page.locator("#logout-kept");
  const retry = page.getByRole("button", { name: "Sign out again" });
  const close = kept.getByRole("button", { name: "Close" });
  const logoutFromSettings = async () => {
    await page.locator("#settings-open").click();
    await page.locator("#line-logout").click();
    await page.locator("#settings").waitFor({ state: "hidden" });
  };
  const focusInLiveRegion = () =>
    page.evaluate(() =>
      document.activeElement.closest(
        "[aria-live], [role=alert], [role=status], [role=log]",
      ) !== null
    );
  const signInToLine = async () => {
    await page.getByRole("button", { name: "Sign in to LINE" }).click();
    await page.locator("#workspace:not([hidden])").waitFor({ timeout: 30000 });
  };

  await h.signIn(page);
  await page.locator("#workspace:not([hidden])").waitFor();
  await logoutFromSettings();
  await kept.waitFor();
  assert.equal((await h.state()).login.status, "idle");
  assert.equal(await page.locator("#line-login").isVisible(), true);
  assert.equal(
    await page.locator("#logout-kept-message").textContent(),
    KEPT_EN,
  );
  assert.equal(
    await page.locator("#logout-kept-message").getAttribute("role"),
    "alert",
  );
  // The reason is on the card, not in a toast that goes away by itself.
  assert.equal(await page.locator("#toast").isVisible(), false);
  // The retry is the only logout control in idle.
  assert.equal(
    await page.getByRole("button", { name: /^Sign out of LINE/ }).count(),
    0,
  );
  // The settings dialog is closed, so ask the row itself.
  assert.equal(
    await page.locator("#line-logout-row").evaluate((node) => node.hidden),
    true,
  );
  h.step("kept-reply-stays-on-sign-in-screen");

  await page.addScriptTag({ content: axe.source });
  for (const width of [1280, 390, 320]) {
    await page.setViewportSize({ width, height: width > 400 ? 800 : 700 });
    assert.equal(await retry.isVisible(), true, `${width} retry visible`);
    assert.equal(await close.isVisible(), true, `${width} close visible`);
    // DESIGN.md: 44px touch targets on a phone; WCAG's 24px with a mouse.
    const least = width <= 700 ? 44 : 24;
    for (const button of [retry, close]) {
      const box = await button.boundingBox();
      assert.ok(
        box && box.height >= least && box.width >= least,
        `${width} target size`,
      );
    }
    assert.deepEqual(await overflow(page), [], `${width} overflow`);
    await axeScan(page, `${width} kept`);
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  h.step("kept-line-axe-and-fit");

  // Retry sends the same command while idle; the stub runs the teardown again.
  const note = page.locator("#logout-kept-note");
  let sent = logouts.length;
  await retry.click();
  await until(() => logouts.length === sent + 1, "retry logout");
  await until(
    () => tap.received.some((frame) => frame.id === logouts.at(-1)),
    "retry reply",
  );
  assert.equal(await kept.isVisible(), true, "kept again keeps the line");
  await until(
    async () => (await note.textContent()) === STILL_EN,
    "still-kept note",
  );
  assert.equal(await note.getAttribute("role"), "alert");
  assert.equal(
    await page.locator("#logout-kept-message").textContent(),
    KEPT_EN,
    "the reason stays above the retry's answer",
  );
  h.step("kept-again-shows-the-note-and-keeps-reason");

  // The same answer again is announced again: the note is emptied when the
  // request goes out, and the alert region sees the text come back.
  await page.evaluate(() => {
    globalThis.noteSeen = [];
    const node = document.getElementById("logout-kept-note");
    new MutationObserver(() => globalThis.noteSeen.push(node.textContent))
      .observe(node, { childList: true, characterData: true, subtree: true });
  });
  sent = logouts.length;
  await retry.click();
  await until(() => logouts.length === sent + 1, "second retry logout");
  await until(
    () => tap.received.some((frame) => frame.id === logouts.at(-1)),
    "second retry reply",
  );
  await until(
    async () => (await note.textContent()) === STILL_EN,
    "second note",
  );
  assert.equal(
    await page.evaluate(() => globalThis.noteSeen.includes("")),
    true,
    "an identical answer is re-announced: the note is emptied first",
  );
  h.step("identical-answer-is-reannounced");

  // A retry in flight is busy and cannot be sent twice. Its other failure
  // lands on the note; the reason stays and no toast appears.
  mode = "hold";
  sent = logouts.length;
  await retry.click();
  await until(() => logouts.length === sent + 1, "busy retry logout");
  assert.equal(await retry.getAttribute("aria-disabled"), "true");
  assert.equal(await kept.getAttribute("aria-busy"), "true");
  assert.equal(
    await retry.evaluate((node) => getComputedStyle(node).cursor),
    "not-allowed",
    "a busy retry looks like a disabled button",
  );
  // Playwright waits on aria-disabled, so force the press: the handler must
  // ignore it on its own.
  await retry.click({ force: true });
  await page.waitForTimeout(150);
  assert.equal(
    logouts.length,
    sent + 1,
    "a second press while busy sends nothing",
  );
  tap.socket.send(JSON.stringify({
    id: logouts.at(-1),
    ok: false,
    error: "登入中，請稍候",
  }));
  await until(
    async () => (await retry.getAttribute("aria-disabled")) === null,
    "retry settled",
  );
  assert.equal(await kept.getAttribute("aria-busy"), null);
  const otherNote = await note.textContent();
  assert.ok(
    otherNote && otherNote !== STILL_EN,
    `other failure shows: ${otherNote}`,
  );
  assert.equal(
    await page.locator("#logout-kept-message").textContent(),
    KEPT_EN,
    "a retry's other failure keeps the reason",
  );
  assert.equal(await page.locator("#toast").isVisible(), false, "no toast");
  h.step("retry-other-failure-is-a-note");

  // Another client starts a QR login while a retry waits: the line hides, and
  // the answer is not written on it. A kept answer leaves the reason for idle
  // to show again; another failure is a toast.
  const idle = await h.state();
  const toast = page.locator("#toast");
  const qrState = JSON.stringify({
    web: "state",
    state: { ...idle, login: { status: "qr" } },
  });
  const idleState = JSON.stringify({ web: "state", state: idle });
  for (const reply of ["kept", "other"]) {
    sent = logouts.length;
    await retry.click();
    await until(() => logouts.length === sent + 1, `${reply} retry before qr`);
    inject(qrState);
    await kept.waitFor({ state: "hidden" });
    tap.socket.send(JSON.stringify(
      reply === "kept" ? keptReply(logouts.at(-1)) : {
        id: logouts.at(-1),
        ok: false,
        error: "test: refused during QR",
      },
    ));
    if (reply === "kept") {
      await until(
        async () =>
          (await page.locator("#logout-kept-retry").getAttribute(
            "aria-disabled",
          )) === null,
        "kept retry settled during qr",
      );
      assert.equal(await toast.isVisible(), false, "a kept answer: no toast");
    } else {
      await until(
        async () => (await toast.textContent()) === "test: refused during QR",
        "another failure during qr is a toast",
      );
    }
    assert.equal(
      await note.textContent(),
      "",
      `${reply}: nothing on the hidden note`,
    );
    inject(idleState);
    await kept.waitFor();
    assert.equal(
      await note.textContent(),
      "",
      `${reply}: idle shows no stale note`,
    );
    assert.equal(
      await page.locator("#logout-kept-message").textContent(),
      KEPT_EN,
      `${reply}: idle shows the reason again`,
    );
  }
  h.step("retry-answer-during-qr-stays-off-the-hidden-line");

  // The line is closed while its retry waits. A kept answer brings the reason
  // back; the other failure is in the step after close-clears.
  sent = logouts.length;
  await retry.click();
  await until(() => logouts.length === sent + 1, "retry before close");
  await close.click();
  await kept.waitFor({ state: "hidden" });
  tap.socket.send(JSON.stringify(keptReply(logouts.at(-1))));
  await kept.waitFor();
  assert.equal(
    await page.locator("#logout-kept-message").textContent(),
    KEPT_EN,
    "a kept answer after close shows the reason again",
  );
  assert.equal(await note.textContent(), "", "and no note");
  assert.equal(await retry.getAttribute("aria-disabled"), null);
  h.step("retry-kept-after-close-brings-the-reason-back");

  // The sign-in button hides from starting on. Focus on it moves to the card
  // heading, not the page body and not the live card text, which would then
  // be read twice; focus elsewhere stays where it is.
  const startingState = JSON.stringify({
    web: "state",
    state: { ...idle, login: { status: "starting" } },
  });
  const signIn = page.locator("#line-login-button");
  await signIn.focus();
  inject(startingState);
  await signIn.waitFor({ state: "hidden" });
  assert.equal(
    await page.evaluate(() => document.activeElement?.id),
    "line-login-title",
    "focus leaves the hidden sign-in button for the card heading",
  );
  assert.equal(await focusInLiveRegion(), false, "a press is read once");
  inject(idleState);
  await signIn.waitFor();
  await kept.waitFor();
  await page.locator("#corner-settings").focus();
  inject(startingState);
  await signIn.waitFor({ state: "hidden" });
  assert.equal(
    await page.evaluate(() => document.activeElement?.id),
    "corner-settings",
    "focus that was not on the button stays put",
  );
  inject(idleState);
  await kept.waitFor();
  h.step("hidden-sign-in-button-hands-focus-to-the-card");

  const cardText = page.locator("#line-login-message");
  assert.equal(await cardText.getAttribute("aria-live"), "polite");
  await page.evaluate(() => {
    globalThis.cardWrites = 0;
    new MutationObserver((records) => globalThis.cardWrites += records.length)
      .observe(document.getElementById("line-login-message"), {
        childList: true,
        characterData: true,
        subtree: true,
      });
  });
  inject(startingState);
  await signIn.waitFor({ state: "hidden" });
  await until(
    () => page.evaluate(() => globalThis.cardWrites === 1),
    "starting writes the card text once",
  );
  inject(startingState);
  inject(startingState);
  await page.waitForTimeout(150);
  assert.equal(
    await page.evaluate(() => globalThis.cardWrites),
    1,
    "the same state again leaves the live region alone",
  );
  inject(idleState);
  await kept.waitFor();
  h.step("card-text-is-a-live-region-written-only-on-change");

  // QR and PIN hide the line, and the focus that was on it moves to the card
  // heading; idle and error bring it back.
  await retry.focus();
  inject(JSON.stringify({
    web: "state",
    state: { ...idle, login: { status: "qr" } },
  }));
  await kept.waitFor({ state: "hidden" });
  assert.equal(
    await page.evaluate(() => document.activeElement?.id),
    "line-login-title",
    "focus leaves the hidden retry for the card heading, not the body",
  );
  assert.equal(
    await focusInLiveRegion(),
    false,
    "the card text is read once",
  );
  inject(JSON.stringify({
    web: "state",
    state: { ...idle, login: { status: "pin", pin: "1234" } },
  }));
  await kept.waitFor({ state: "hidden" });
  inject(JSON.stringify({ web: "state", state: idle }));
  await kept.waitFor();
  assert.equal(
    await page.locator("#logout-kept-message").textContent(),
    KEPT_EN,
    "idle shows the reason again",
  );
  inject(JSON.stringify({
    web: "state",
    state: { ...idle, login: { status: "error", error: "x" } },
  }));
  await kept.waitFor();
  inject(JSON.stringify({ web: "state", state: idle }));
  await kept.waitFor();
  h.step("qr-and-pin-hide-idle-and-error-show");

  mode = "pass";
  sent = logouts.length;
  await retry.focus();
  await page.keyboard.press("Enter");
  await kept.waitFor({ state: "hidden" });
  assert.equal(logouts.length, sent + 1);
  assert.equal(
    await page.evaluate(() => document.activeElement?.id),
    "line-login-button",
    "focus moves to the sign-in button",
  );
  h.step("retry-sends-logout-and-success-clears");

  // Close.
  held = false;
  await signInToLine();
  mode = "kept";
  await logoutFromSettings();
  await kept.waitFor();
  assert.equal(
    await close.getAttribute("aria-describedby"),
    "logout-kept-message",
    "Close names the reason it dismisses",
  );
  await close.click();
  await kept.waitFor({ state: "hidden" });
  // Emptied on hide, so the same reason next time is a change for the alert.
  assert.equal(await page.locator("#logout-kept-message").textContent(), "");
  h.step("close-clears");

  // The line is closed while its retry waits, and the retry fails another
  // way: the line is gone, so the answer is a toast.
  await signInToLine();
  await logoutFromSettings();
  await kept.waitFor();
  mode = "hold";
  sent = logouts.length;
  await retry.click();
  await until(() => logouts.length === sent + 1, "retry before close 2");
  await close.click();
  await kept.waitFor({ state: "hidden" });
  tap.socket.send(JSON.stringify({
    id: logouts.at(-1),
    ok: false,
    error: "test: refused after close",
  }));
  await until(
    async () => (await toast.textContent()) === "test: refused after close",
    "another failure after close is a toast",
  );
  assert.equal(await kept.isHidden(), true, "the closed line stays closed");
  assert.equal(await note.textContent(), "");
  await toast.waitFor({ state: "hidden", timeout: 15000 });
  mode = "kept";
  h.step("retry-other-failure-after-close-is-a-toast");

  // Signing in to LINE again clears it. The second logout comes from another
  // client, so this page gets the idle state and no reply of its own.
  // The login comes from another client while focus is on the retry: focus
  // goes to the chat list, not the page body.
  await signInToLine();
  await logoutFromSettings();
  await kept.waitFor();
  await retry.focus();
  await h.request({ cmd: "login" });
  await page.locator("#workspace:not([hidden])").waitFor({ timeout: 30000 });
  assert.equal(
    await page.evaluate(() => document.activeElement?.id),
    "chat-list",
    "focus on the hidden card moves to the chat list",
  );
  await h.request({ cmd: "logout" });
  await page.locator("#line-login:not([hidden])").waitFor();
  assert.equal(await kept.isHidden(), true, "sign-in cleared the line");
  h.step("sign-in-clears");

  // The reply can arrive before the idle state, and a heartbeat of the
  // ending session in between must not wipe it.
  await signInToLine();
  const okState = await h.state();
  mode = "hold";
  sent = logouts.length;
  await logoutFromSettings();
  await until(() => logouts.length === sent + 1, "held logout");
  tap.socket.send(JSON.stringify(keptReply(logouts.at(-1))));
  inject(JSON.stringify({ web: "state", state: okState }));
  inject(JSON.stringify({
    web: "state",
    state: { ...okState, me: {}, chats: [], login: { status: "idle" } },
  }));
  await kept.waitFor();
  assert.equal(
    await page.locator("#logout-kept-message").textContent(),
    KEPT_EN,
  );
  h.step("reply-before-idle-survives");

  // Any other refusal while signed in stays a toast, as before.
  inject(JSON.stringify({ web: "state", state: okState }));
  await page.locator("#workspace:not([hidden])").waitFor();
  sent = logouts.length;
  await logoutFromSettings();
  await until(() => logouts.length === sent + 1, "held logout 2");
  tap.socket.send(JSON.stringify({
    id: logouts.at(-1),
    ok: false,
    error: "登入中，請稍候",
  }));
  await page.locator("#toast").waitFor();
  assert.equal(await kept.isHidden(), true);
  h.step("other-refusal-is-a-toast");

  // A kept reply that lands while still signed in leaves a reason behind on
  // the hidden line. A later logout from settings that fails another way is
  // still a toast, not a note on that hidden line.
  await page.locator("#toast").waitFor({ state: "hidden", timeout: 15000 });
  sent = logouts.length;
  await logoutFromSettings();
  await until(() => logouts.length === sent + 1, "held logout 3");
  tap.socket.send(JSON.stringify(keptReply(logouts.at(-1))));
  await page.waitForTimeout(150);
  assert.equal(await kept.isHidden(), true, "signed in: the line stays hidden");
  sent = logouts.length;
  await logoutFromSettings();
  await until(() => logouts.length === sent + 1, "held logout 4");
  tap.socket.send(JSON.stringify({
    id: logouts.at(-1),
    ok: false,
    error: "登入中，請稍候",
  }));
  await page.locator("#toast").waitFor();
  assert.equal(await page.locator("#logout-kept-note").textContent(), "");
  h.step("late-kept-reply-leaves-settings-failure-a-toast");

  // The socket drops while a retry waits: the retry settles and says so on
  // its note. A retry with the daemon unreachable answers at once.
  await page.locator("#toast").waitFor({ state: "hidden", timeout: 15000 });
  held = false;
  mode = "kept";
  await logoutFromSettings();
  await kept.waitFor();
  mode = "hold";
  sent = logouts.length;
  await retry.click();
  await until(() => logouts.length === sent + 1, "retry before the drop");
  refuse = true;
  await tap.socket.close({ code: 4001, reason: "test disconnect" });
  await until(
    async () => (await retry.getAttribute("aria-disabled")) === null,
    "retry settled by the drop",
  );
  assert.equal(await kept.getAttribute("aria-busy"), null);
  const dropNote = await note.textContent();
  assert.ok(dropNote, "the drop answers on the note");
  assert.equal(
    await page.locator("#logout-kept-message").textContent(),
    KEPT_EN,
    "the reason stays after the drop",
  );
  await page.evaluate(() =>
    document.getElementById("logout-kept-note").textContent = ""
  );
  sent = logouts.length;
  await retry.click();
  await until(async () => (await note.textContent()) !== "", "offline note");
  assert.equal(await retry.getAttribute("aria-disabled"), null);
  assert.equal(await page.locator("#toast").isVisible(), false, "no toast");
  // A refused socket never opens in the page, so nothing can go out on it.
  // What can go wrong is a logout kept back and sent once the daemon is
  // reachable again: reconnect, and check that none follows.
  refuse = false;
  await page.evaluate(() => globalThis.dispatchEvent(new Event("online")));
  await page.locator("#corner-connection.connected").waitFor();
  await page.waitForTimeout(150);
  assert.equal(logouts.length, sent, "nothing goes out while offline");
  h.step("retry-with-socket-drop-or-offline-answers-on-the-note");

  const workspace = page.locator("#workspace:not([hidden])");
  const signInCard = page.locator("#line-login:not([hidden])");
  const okFrame = JSON.stringify({ web: "state", state: okState });
  sent = logouts.length;
  await retry.click();
  await until(() => logouts.length === sent + 1, "retry before a login");
  inject(qrState);
  inject(okFrame);
  await workspace.waitFor();
  tap.socket.send(JSON.stringify(keptReply(logouts.at(-1))));
  await until(
    async () =>
      (await page.locator("#logout-kept-retry").getAttribute(
        "aria-disabled",
      )) === null,
    "retry settled after the login",
  );
  inject(idleState);
  await signInCard.waitFor();
  assert.equal(
    await kept.isHidden(),
    true,
    "a retry's kept answer after another login leaves no reason for idle",
  );
  h.step("retry-kept-answer-after-another-login-is-dropped");

  inject(okFrame);
  await workspace.waitFor();
  sent = logouts.length;
  await logoutFromSettings();
  await until(
    () => logouts.length === sent + 1,
    "settings logout before a login",
  );
  inject(idleState);
  await signInCard.waitFor();
  inject(qrState);
  inject(okFrame);
  await workspace.waitFor();
  tap.socket.send(JSON.stringify(keptReply(logouts.at(-1))));
  await page.waitForTimeout(150);
  inject(idleState);
  await signInCard.waitFor();
  assert.equal(
    await kept.isHidden(),
    true,
    "a settings logout's kept answer after another login leaves no reason",
  );
  h.step("settings-kept-answer-after-another-login-is-dropped");
  await context.close();
}
