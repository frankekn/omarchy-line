// Debug log settings, live viewer filters, offline fallback, export, and a11y checks.
import axe from "npm:axe-core@4.10.3";
import { assert, until } from "./harness.js";

async function injectLogs(h, entries) {
  const data = await h.request({ cmd: "logsIngest", entries });
  assert.equal(data.accepted, entries.length, "seeded logs accepted");
}

async function checkTargets(page, rootSelector, label) {
  const small = await page.evaluate((selector) => {
    const root = document.querySelector(selector);
    if (!root) return [{ missing: selector }];
    const nodes = root.querySelectorAll(
      'button, a[href], .text-sizes label, .settings-toggle, input[type="search"]',
    );
    return [...nodes].flatMap((node) => {
      const rect = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      if (
        !rect.width || !rect.height || style.visibility === "hidden" ||
        style.display === "none"
      ) return [];
      return rect.width < 43.5 || rect.height < 43.5
        ? [{
          id: node.id || node.tagName,
          text: (node.textContent || "").trim(),
          width: Math.round(rect.width * 10) / 10,
          height: Math.round(rect.height * 10) / 10,
        }]
        : [];
    });
  }, rootSelector);
  assert.deepEqual(small, [], `${label} touch targets`);
}

async function checkContrast(page, rootSelector, label) {
  const result = await page.evaluate(async (selector) => {
    const root = document.querySelector(selector);
    const scan = await globalThis.axe.run(root, {
      runOnly: { type: "rule", values: ["color-contrast"] },
      resultTypes: ["violations", "incomplete"],
    });
    return {
      violations: scan.violations.map((rule) => ({
        id: rule.id,
        nodes: rule.nodes.map((node) => ({
          target: node.target,
          failure: node.failureSummary,
        })),
      })),
    };
  }, rootSelector);
  assert.deepEqual(result.violations, [], `${label} color-contrast`);
}

export async function debugLogs(h) {
  // 1. Functional UI flow: toggle, viewer filters, live polling, Escape stacking, export, offline fallback.
  const desktop = await h.context({
    viewport: { width: 1280, height: 800 },
    locale: "en-US",
    acceptDownloads: true,
  });
  await desktop.addInitScript(() => {
    const origFetch = globalThis.fetch.bind(globalThis);
    globalThis.fetch = (input, init) => {
      const u = typeof input === "string" ? input : input?.url || "";
      if (globalThis.__offlineLogs && u.includes("/api/logs")) {
        return Promise.reject(new TypeError("offline"));
      }
      return origFetch(input, init);
    };
  });

  try {
    const page = await desktop.newPage();
    await h.signIn(page);

    await page.locator("#settings-open").click();
    await page.locator("#settings[open]").waitFor();
    await page.locator("#debug-logs-section").scrollIntoViewIfNeeded();

    const toggle = page.locator("#debug-log-toggle");
    const hint = page.locator("#debug-log-hint");
    assert.equal(await toggle.isChecked(), false);
    assert.equal(await hint.isHidden(), true);

    await page.locator("label:has(#debug-log-toggle)").click();
    await hint.waitFor({ state: "visible" });
    await until(
      async () => !(await toggle.isDisabled()),
      "debug toggle enabled settled",
    );
    assert.equal(await toggle.isChecked(), true);
    assert.match(await hint.textContent(), /Verbose logging active/);

    await page.locator("label:has(#debug-log-toggle)").click();
    await hint.waitFor({ state: "hidden" });
    await until(
      async () => !(await toggle.isDisabled()),
      "debug toggle reset settled",
    );
    assert.equal(await toggle.isChecked(), false);
    h.step("settings-debug-toggle-on-off");

    // Re-enable debug briefly and seed daemon + web entries of all severities.
    await page.locator("label:has(#debug-log-toggle)").click();
    await hint.waitFor({ state: "visible" });
    await until(
      async () => !(await toggle.isDisabled()),
      "debug toggle re-enable settled",
    );
    assert.equal(await toggle.isChecked(), true);
    await injectLogs(h, [
      {
        level: "debug",
        scope: "upload",
        msg: "synthetic debug trace",
        data: { sizeBytes: 256 },
      },
      {
        level: "warn",
        scope: "upload",
        msg: "synthetic upload warning",
        data: { status: 413 },
      },
      { level: "error", scope: "send", msg: "synthetic send error" },
    ]);

    await page.locator("#debug-log-open").click();
    const viewer = page.locator("#log-viewer");
    await page.locator("#log-viewer[open]").waitFor();
    await viewer.getByText("daemon ready", { exact: true }).waitFor();
    await viewer.getByText("synthetic upload warning", { exact: true })
      .waitFor();
    assert.match(
      await page.locator("#log-viewer-status").textContent(),
      /entries/,
    );

    // Source filter: Daemon vs Web vs All.
    await viewer.locator('label:has(input[name="log-source"][value="daemon"])')
      .click();
    await viewer.getByText("synthetic upload warning", { exact: true }).waitFor(
      {
        state: "detached",
      },
    );
    await viewer.getByText("daemon ready", { exact: true }).waitFor();

    await viewer.locator('label:has(input[name="log-source"][value="web"])')
      .click();
    await viewer.getByText("daemon ready", { exact: true }).waitFor({
      state: "detached",
    });
    await viewer.getByText("synthetic upload warning", { exact: true })
      .waitFor();

    // Level filter: Error vs Debug+ + search query.
    await viewer.locator('label:has(input[name="log-source"][value="all"])')
      .click();
    await viewer.getByText("daemon ready", { exact: true }).waitFor();
    await viewer.locator('label:has(input[name="log-level"][value="error"])')
      .click();
    await viewer.getByText("synthetic upload warning", { exact: true }).waitFor(
      {
        state: "detached",
      },
    );
    await viewer.getByText("synthetic send error", { exact: true }).waitFor();

    await viewer.locator('label:has(input[name="log-level"][value="debug"])')
      .click();
    await viewer.getByText("synthetic debug trace", { exact: true }).waitFor();

    const search = page.locator("#log-viewer-query");
    await search.fill("upload warning");
    await search.press("Enter");
    await viewer.getByText("synthetic send error", { exact: true }).waitFor({
      state: "detached",
    });
    await viewer.getByText("synthetic upload warning", { exact: true })
      .waitFor();

    await search.fill("");
    await search.press("Enter");
    await viewer.getByText("synthetic send error", { exact: true }).waitFor();
    h.step("log-viewer-filters-and-search");

    // Live polling via incremental sinceSeq fetches new entry without duplicating existing ones.
    await page.locator("#log-viewer-list .log-row").first().evaluate((row) =>
      row.dataset.kept = "yes"
    );
    await injectLogs(h, [
      { level: "warn", scope: "upload", msg: "live-poll-entry-99" },
    ]);
    await viewer.getByText("live-poll-entry-99", { exact: true }).waitFor();
    // Rows already read out must stay, or a screen reader repeats them all.
    assert.equal(
      await page.locator("#log-viewer-list .log-row").first()
        .getAttribute("data-kept"),
      "yes",
    );
    assert.equal(
      await viewer.getByText("synthetic upload warning", { exact: true })
        .count(),
      1,
    );
    h.step("log-viewer-live-sinceSeq-poll");

    // Download diagnostics from viewer.
    const [dl] = await Promise.all([
      page.waitForEvent("download"),
      page.locator("#log-viewer-download").click(),
    ]);
    assert.match(dl.suggestedFilename(), /^enil-debug-default-.*\.json$/);
    const dlPath = await dl.path();
    const exported = JSON.parse(await Deno.readTextFile(dlPath));
    assert.equal(exported.format, "enil-debug-v1");
    assert.equal(exported.profile, "default");
    assert.ok(Array.isArray(exported.entries) && exported.entries.length >= 4);

    // Escape closes ONLY #log-viewer, keeps #settings open, and restores focus to #debug-log-open.
    await page.keyboard.press("Escape");
    await page.locator("#log-viewer[open]").waitFor({ state: "detached" });
    const stateAfterEsc = await page.evaluate(() => ({
      viewerOpen: document.getElementById("log-viewer").open,
      settingsOpen: document.getElementById("settings").open,
      focusedId: document.activeElement?.id ?? "",
    }));
    assert.deepEqual(stateAfterEsc, {
      viewerOpen: false,
      settingsOpen: true,
      focusedId: "debug-log-open",
    });
    h.step("log-viewer-escape-stacking-and-focus");

    // Download diagnostics directly from Settings (#debug-log-download).
    const [settingsDl] = await Promise.all([
      page.waitForEvent("download"),
      page.locator("#debug-log-download").click(),
    ]);
    assert.match(
      settingsDl.suggestedFilename(),
      /^enil-debug-default-.*\.json$/,
    );
    const settingsExport = JSON.parse(
      await Deno.readTextFile(await settingsDl.path()),
    );
    assert.equal(settingsExport.format, "enil-debug-v1");

    // Offline fallback applies viewer filters for offline download (P2-12)
    // and recovers cleanly when network comes back (P2-10).
    await page.locator("#debug-log-open").click();
    await page.locator("#log-viewer[open]").waitFor();
    await page.locator("#log-viewer").getByText("daemon ready", { exact: true })
      .waitFor();
    await page.evaluate(() => {
      globalThis.__offlineLogs = true;
    });
    await page.locator("#log-viewer-refresh").click();
    await until(
      async () =>
        (await page.locator("#log-viewer-status").textContent() || "").includes(
          "Browser buffer only",
        ),
      "offline fallback status",
    );
    // Filter viewer to Source=Daemon while offline -> filtered offline export has 0 web entries.
    await page.locator(
      '#log-viewer label:has(input[name="log-source"][value="daemon"])',
    ).click();
    const [offFilteredDl] = await Promise.all([
      page.waitForEvent("download"),
      page.locator("#log-viewer-download").click(),
    ]);
    const offFilteredJson = JSON.parse(
      await Deno.readTextFile(await offFilteredDl.path()),
    );
    assert.equal(offFilteredJson.format, "enil-debug-local-v1");
    assert.equal(
      offFilteredJson.entries.every((e) => e.source === "daemon"),
      true,
    );

    // Restore online: next live/refresh query fetches full remote daemon entries (no stale sinceSeq).
    await page.evaluate(() => {
      globalThis.__offlineLogs = false;
    });
    await page.locator(
      '#log-viewer label:has(input[name="log-source"][value="all"])',
    ).click();
    await page.locator("#log-viewer").getByText("daemon ready", { exact: true })
      .waitFor();
    await until(
      async () =>
        !(await page.locator("#log-viewer-status").textContent() || "")
          .includes(
            "Browser buffer only",
          ),
      "online recovery cleared offline notice",
    );

    // Re-enter offline, close viewer, and download from Settings (unfiltered local ring).
    await page.evaluate(() => {
      globalThis.__offlineLogs = true;
    });
    await page.keyboard.press("Escape");
    await page.locator("#log-viewer[open]").waitFor({ state: "detached" });
    const [offSettingsDl] = await Promise.all([
      page.waitForEvent("download"),
      page.locator("#debug-log-download").click(),
    ]);
    const offSettingsJson = JSON.parse(
      await Deno.readTextFile(await offSettingsDl.path()),
    );
    assert.equal(offSettingsJson.format, "enil-debug-local-v1");
    assert.ok(offSettingsJson.entries.some((e) => e.source === "web"));

    await page.keyboard.press("Escape");
    await page.locator("#settings[open]").waitFor({ state: "detached" });
    h.step("log-viewer-offline-fallback");
  } finally {
    await desktop.close();
  }

  // 2. Accessibility contrast & 44px target checks in light + dark mobile & desktop.
  for (
    const { viewport, isMobile, tag } of [
      { viewport: { width: 390, height: 844 }, isMobile: true, tag: "mobile" },
      {
        viewport: { width: 1280, height: 800 },
        isMobile: false,
        tag: "desktop",
      },
    ]
  ) {
    for (const colorScheme of ["light", "dark"]) {
      const context = await h.context({
        viewport,
        isMobile,
        hasTouch: isMobile,
        locale: "en-US",
        colorScheme,
        bypassCSP: true,
      });
      try {
        const page = await context.newPage();
        await h.signIn(page);
        await page.addScriptTag({ content: axe.source });

        await page.locator("#settings-open").click();
        await page.locator("#settings[open]").waitFor();
        await page.locator("#debug-logs-section").scrollIntoViewIfNeeded();
        await checkTargets(
          page,
          "#debug-logs-section",
          `${tag} ${colorScheme} settings`,
        );
        await checkContrast(
          page,
          "#debug-logs-section",
          `${tag} ${colorScheme} settings`,
        );

        await page.locator("#debug-log-open").click();
        await page.locator("#log-viewer[open]").waitFor();
        await page.locator("#log-viewer .log-row").first().waitFor();
        await checkTargets(
          page,
          "#log-viewer",
          `${tag} ${colorScheme} log-viewer`,
        );
        await checkContrast(
          page,
          "#log-viewer",
          `${tag} ${colorScheme} log-viewer`,
        );
        const overflow = await page.evaluate(() => {
          const d = document.getElementById("log-viewer");
          const l = document.getElementById("log-viewer-list");
          return {
            dialogOverflow: d.scrollWidth - d.clientWidth,
            listOverflow: l.scrollWidth - l.clientWidth,
          };
        });
        assert.deepEqual(
          overflow,
          { dialogOverflow: 0, listOverflow: 0 },
          `${tag} ${colorScheme} log-viewer horizontal overflow`,
        );
        h.step(`log-viewer-a11y-${tag}-${colorScheme}`);
      } finally {
        await context.close();
      }
    }
  }
}
