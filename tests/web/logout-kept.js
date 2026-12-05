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
  const logouts = [];
  const tap = await tapSocket(page, {
    client(frame) {
      if (frame.cmd !== "logout") return true;
      logouts.push(frame.id);
      return mode !== "hold";
    },
    server(frame, tap) {
      if (mode !== "kept" || !logouts.includes(frame.id)) return true;
      tap.socket.send(JSON.stringify(keptReply(frame.id)));
      return false;
    },
  });
  const kept = page.locator("#logout-kept");
  const retry = page.getByRole("button", { name: "Sign out again" });
  const close = kept.getByRole("button", { name: "Close" });
  const logoutFromSettings = async () => {
    await page.locator("#settings-open").click();
    await page.locator("#line-logout").click();
    await page.locator("#settings").waitFor({ state: "hidden" });
  };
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
  let sent = logouts.length;
  await retry.click();
  await until(() => logouts.length === sent + 1, "retry logout");
  await until(
    () => tap.received.some((frame) => frame.id === logouts.at(-1)),
    "retry reply",
  );
  assert.equal(await kept.isVisible(), true, "kept again keeps the line");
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
  await signInToLine();
  mode = "kept";
  await logoutFromSettings();
  await kept.waitFor();
  await close.click();
  await kept.waitFor({ state: "hidden" });
  h.step("close-clears");

  // Signing in to LINE again clears it. The second logout comes from another
  // client, so this page gets the idle state and no reply of its own.
  await signInToLine();
  await logoutFromSettings();
  await kept.waitFor();
  await signInToLine();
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
  tap.socket.send(JSON.stringify({ web: "state", state: okState }));
  tap.socket.send(JSON.stringify({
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
  tap.socket.send(JSON.stringify({ web: "state", state: okState }));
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
  await context.close();
}
