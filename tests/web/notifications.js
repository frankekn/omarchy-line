// A chat read elsewhere loses its notification once the page hears the clear
// for it: Android draws the icon dot while any notification is shown. The
// harness server has no notice ring, so /api/notices is played here.
import { chromium } from "npm:playwright@1.64.1";
import { assert, KEY } from "./harness.js";

export async function notifications(h) {
  // WebKit has no persistent notifications to read back.
  if (h.browserName !== "chromium") return;
  // 127.0.0.1 is a secure context, where a service worker can register.
  const secureBase = h.base.replace("[::ffff:7f00:1]", "127.0.0.1");
  // The default headless shell denies notifications whatever is granted; the
  // full build behind channel "chromium" shows them and reads them back.
  // Without a session bus it keeps them to itself: with one, they pop up on
  // the developer's desktop, whose notification service then closes them.
  const env = Deno.env.toObject();
  delete env.DBUS_SESSION_BUS_ADDRESS;
  const browser = await chromium.launch({
    channel: "chromium",
    executablePath: Deno.env.get("CHROMIUM") || undefined,
    args: ["--no-sandbox", "--no-proxy-server"],
    env,
  });
  try {
    await run(h, browser, secureBase);
  } finally {
    await browser.close();
  }
}

/** One /api/notices?kind=clear frame, as web/notices.ts writes it. */
const frame = ({ id, chat, upTo }) =>
  `id: ${id}\nevent: clear\ndata: ${JSON.stringify({ chat, upTo })}\n\n`;

async function run(h, browser, secureBase) {
  const context = await browser.newContext({ locale: "zh-TW" });
  await context.grantPermissions(["notifications"], { origin: secureBase });
  // The ring's clears after the request's Last-Event-ID, all of them for an
  // id it does not hold; each answer ends, so the page reconnects in 5 s.
  const ring = [];
  const asked = [];
  await context.route(
    (url) => url.pathname === "/api/notices",
    (route) => {
      const url = new URL(route.request().url());
      const last = route.request().headers()["last-event-id"] ?? "";
      asked.push(`${url.search} ${last}`);
      const at = ring.findIndex((entry) => entry.id === last);
      return route.fulfill({
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" },
        body: "retry: 5000\n\n" + ring.slice(at + 1).map(frame).join(""),
      });
    },
  );
  const page = await context.newPage();
  await page.goto(secureBase, { waitUntil: "domcontentloaded" });
  await page.getByLabel("Web key").fill(KEY);
  await page.getByRole("button", { name: "登入", exact: true }).click();
  await page.locator("#connection.connected").waitFor();
  await page.evaluate(async () => {
    await navigator.serviceWorker.register("/sw.js");
    await navigator.serviceWorker.ready;
  });
  const show = (items) =>
    page.evaluate(async (items) => {
      const reg = await navigator.serviceWorker.ready;
      for (const [chat, msg] of items) {
        await reg.showNotification("Line Web", {
          tag: `enil:default:${chat}`,
          data: { profile: "default", chat, msg },
        });
      }
    }, items);
  const shown = () =>
    page.evaluate(async () => {
      const reg = await navigator.serviceWorker.ready;
      return (await reg.getNotifications())
        .map((item) => `${item.data.chat} ${item.data.msg}`).sort();
    });
  const until = async (want, label) => {
    const deadline = Date.now() + 15000;
    let last = [];
    while (Date.now() < deadline) {
      last = await shown();
      if (JSON.stringify(last) === JSON.stringify(want)) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.deepEqual(last, want, label);
  };

  await show([
    ["ustub-alice", "9001"],
    ["ustub-notes", "call-9002"],
    ["cstub-work", "9003"],
  ]);
  await until(
    ["cstub-work 9003", "ustub-alice 9001", "ustub-notes call-9002"],
    "shown",
  );
  assert.ok(asked.length > 0 && asked[0] === "?kind=clear&hb=30 all", asked[0]);
  h.step("notifications-shown");

  // Opened again after reads elsewhere: Alice was read through her message,
  // 工作 only up to the one before its notification, so that one stays,
  // and so does the call, which no clear covers.
  ring.push(
    { id: "b.1", chat: "ustub-alice", upTo: "9001" },
    { id: "b.2", chat: "cstub-work", upTo: "9002" },
  );
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator("#connection.connected").waitFor();
  await until(
    ["cstub-work 9003", "ustub-notes call-9002"],
    "the ring's clears close what they cover",
  );
  h.step("reopen-closes-read-chat");

  // Read on another device with the page open: the next clear closes it.
  ring.push({ id: "b.3", chat: "cstub-work", upTo: "9003" });
  await until(["ustub-notes call-9002"], "a live clear closes");
  assert.ok(asked.includes("?kind=clear&hb=30 b.2"), asked.join(" | "));
  h.step("read-elsewhere-closes");
  await context.close();
}
