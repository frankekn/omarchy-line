"use strict";
// Real singleton method bodies, fake clock/I/O. No systemctl, socket or LINE.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const source = fs.readFileSync(path.join(__dirname, "../../DaemonSupervisor.qml"), "utf8");
const FileViewError = { Unknown: 1, FileNotFound: 2, PermissionDenied: 3 };

function body(name) {
  const lines = source.split("\n");
  const first = lines.findIndex((line) => line.startsWith("  function " + name + "("));
  assert(first >= 0, name);
  const last = lines.findIndex((line, i) => i > first && line === "  }");
  return lines.slice(first + 1, last).join("\n");
}

function fixture() {
  let now = 1000000;
  const results = [];
  const written = [];
  let switching = 0;
  let reloads = 0;
  let notice = "";
  const actions = [];
  const saveErrors = [];
  const timer = () => ({ restart() {}, stop() {} });
  const root = {
    phase: "idle", lastRequestMs: 0, requestMs: 0,
    suspectPid: "", suspectSinceMs: 0, graceMs: 10000, acted: false,
    remoteLoaded: false, remoteReadFailed: false, remoteSaveErrorVisible: false,
    remoteReloading: false, remoteReloadAgain: false, remoteReadRetried: false,
    remoteReadDeadline: timer(),
    remoteConfigObj: {}, remoteUrl: "", remoteProfile: "",
    remotePendingObj: null, remotePendingUrl: "", remotePendingProfile: "",
    remoteQueued: null, remoteSaveInFlight: false, remoteRestartPending: false,
    statusProcess: { running: false },
    actionProcess: {
      running: false,
      set command(value) { actions.push(value); },
      get command() { return actions.at(-1); },
    },
    probeDeadline: timer(), retryTimer: timer(), processDeadline: timer(),
    remoteConfigFile: { setText: (text) => written.push(text), reload() { reloads++; } },
    finished: (healthy) => results.push(healthy),
    remoteSwitching: () => { switching++; notice = "switching"; },
    remoteSaveFailed: (err) => { saveErrors.push(err); notice = "failed"; },
  };
  const args = {
    request: ["force"], restart: [], beginProbe: [], probeReply: ["line"],
    probeFinished: ["healthy"], statusFinished: ["exitCode", "text"],
    runAction: ["action", "reason"], finish: ["healthy"],
    reloadRemoteConfig: [], startRemoteRead: [], remoteReadTimedOut: [], finishRemoteRead: [],
    drainRemoteChanges: [], onRemoteConfigLoaded: ["text"],
    onRemoteConfigLoadFailed: ["error"], pumpRemoteSave: [],
    reportRemoteSaveFailure: ["error"],
    saveRemoteConfig: ["rawUrl", "rawProfile"],
    onRemoteConfigSaved: [], onRemoteConfigSaveFailed: ["error"],
    flushRemoteRestart: [],
  };
  for (const [name, names] of Object.entries(args)) {
    const f = new Function("root", "Date", "console", "FileViewError", "Qt", ...names, body(name));
    root[name] = (...values) => f(root, { now: () => now }, { log() {}, warn() {} },
      FileViewError, { callLater: (fn) => fn() }, ...values);
  }
  return {
    root, results, written, saveErrors, actions,
    get switching() { return switching; },
    get reloads() { return reloads; },
    get notice() { return notice; },
    advance: (ms) => { now += ms; },
    status(state, pid = "11", exitCode = 0) {
      root.statusProcess.running = false;
      root.statusFinished(exitCode, "ActiveState=" + state + "\nMainPID=" + pid + "\n");
    },
    failedProbe() { root.beginProbe(); root.probeFinished(false); },
  };
}

{
  const { root, results } = fixture();
  assert.equal(root.request(false), true);
  assert.equal(root.request(false), false, "a second panel joins the same in-flight check");
  root.probeReply('{"id":"other","ok":true}');
  root.probeReply("bad json");
  assert.equal(root.phase, "probe");
  root.probeReply('{"id":"enil-health","ok":false}');
  assert.deepEqual(results, [true], "even an older daemon's matching refusal proves it is alive");
  assert.equal(root.actionProcess.running, false);
  assert.equal(root.request(true), false, "manual clicks share the cooldown too");
}
for (const state of ["inactive", "failed"]) {
  const f = fixture();
  f.root.request(false);
  f.root.probeFinished(false);
  f.status(state);
  assert.deepEqual(f.root.actionProcess.command, ["systemctl", "--user", "start", "enil.service"]);
  assert.equal(f.root.request(false), false, "an operation in progress cannot be duplicated");
}
{
  const f = fixture();
  f.root.request(false);
  f.root.probeFinished(false);
  f.status("active");
  assert.equal(f.root.phase, "wait");
  f.advance(9999);
  f.failedProbe(); f.status("active");
  assert.equal(f.root.actionProcess.running, false, "short disconnects never restart a live unit");
  f.advance(1);
  f.failedProbe(); f.status("active");
  assert.deepEqual(f.root.actionProcess.command, ["systemctl", "--user", "restart", "enil.service"]);
  assert.equal(f.root.actionReason, "rpc-unresponsive");
}
{
  const f = fixture();
  f.root.request(false); f.root.probeFinished(false); f.status("active", "11");
  f.advance(10000); f.failedProbe(); f.status("active", "12");
  assert.equal(f.root.actionProcess.running, false, "a replacement PID gets a new grace window");
  f.advance(5000); f.failedProbe();
  f.root.probeReply('{"id":"enil-health","ok":true}');
  // failedProbe has moved to status, so a stale reply cannot change that check.
  assert.equal(f.root.phase, "status");
  f.status("active", "12");
  assert.equal(f.root.actionProcess.running, false);
  f.root.beginProbe(); f.root.probeReply('{"id":"enil-health","ok":true}');
  assert.deepEqual(f.results, [true]);
}
for (const [state, pid, code] of [["active", "0", 0], ["unknown", "11", 0], ["inactive", "0", 1]]) {
  const f = fixture();
  f.root.request(false); f.root.probeFinished(false); f.status(state, pid, code);
  assert.equal(f.root.actionProcess.running, false, "unknown status is never permission to mutate the unit");
  assert.deepEqual(f.results, [false]);
}
{
  const f = fixture();
  f.root.request(false); f.root.probeFinished(false); f.status("active", "11");
  f.advance(9000); f.failedProbe(); f.status("activating", "11");
  f.advance(5000); f.failedProbe(); f.status("active", "11");
  assert.equal(f.root.actionProcess.running, false, "a systemd transition resets even an unchanged PID's grace");
  f.advance(31000); f.failedProbe(); f.status("deactivating");
  assert.equal(f.root.actionProcess.running, false);
  assert.deepEqual(f.results, [false], "systemd transitions are not countered by restarts");
}
{
  const f = fixture();
  f.root.request(false); f.root.probeFinished(false); f.status("inactive");
  f.root.actionProcess.running = false;
  f.failedProbe();
  assert.deepEqual(f.results, [false], "one recovery attempt issues at most one service operation");
  assert.equal(f.root.phase, "idle");
}
// Singleton remote.json ownership: preserves hand-written fields (key),
// deduplicates multi-panel calls, retries after save failure, and defers
// restart until an in-flight systemctl operation finishes.
{
  const f = fixture();
  f.root.onRemoteConfigLoaded(JSON.stringify({
    url: "http://100.1.2.3:3440",
    profile: "stella",
    key: "hand-written-secret",
  }));
  assert.equal(f.root.remoteUrl, "http://100.1.2.3:3440");
  assert.equal(f.root.remoteProfile, "stella");
  assert.equal(f.written.length, 0, "loading hand-written remote.json never rewrites it");

  // Multi-panel duplicate calls produce one write and preserve `key`.
  assert.equal(f.root.saveRemoteConfig("http://100.9.9.9:3440", "work"), true);
  assert.equal(f.root.saveRemoteConfig("http://100.9.9.9:3440", "work"), false);
  assert.equal(f.written.length, 1);
  assert.deepEqual(JSON.parse(f.written[0]), {
    url: "http://100.9.9.9:3440",
    profile: "work",
    key: "hand-written-secret",
  });

  // Save failure does not poison cached disk state and remains retryable.
  f.root.onRemoteConfigSaveFailed("disk full");
  assert.equal(f.saveErrors.length, 1);
  assert.equal(f.actions.length, 0, "a failed first write never restarts the service");
  assert.equal(f.root.remoteUrl, "http://100.1.2.3:3440");
  assert.equal(f.root.saveRemoteConfig("http://100.9.9.9:3440", "work"), true);
  assert.equal(f.written.length, 2);

  // If supervisor is busy during save completion, restart is deferred until finish().
  f.root.statusProcess.running = true;
  f.root.onRemoteConfigSaved();
  assert.equal(f.root.remoteUrl, "http://100.9.9.9:3440");
  assert.equal(f.root.remoteRestartPending, true);
  assert.equal(f.switching, 0);
  f.root.statusProcess.running = false;
  f.root.finish(true);
  assert.equal(f.switching, 1);
  assert.equal(f.root.remoteRestartPending, false);
  assert.deepEqual(f.root.actionProcess.command, ["systemctl", "--user", "restart", "enil.service"]);
  assert.equal(f.root.actionReason, "config-changed");
}
// restart() can preempt an active probe cleanly without leaving stale probe timers.
{
  const f = fixture();
  f.root.request(false);
  assert.equal(f.root.phase, "probe");
  assert.equal(f.root.restart(), true);
  assert.equal(f.root.phase, "action");
  assert.equal(f.root.actionReason, "config-changed");
}
// Pre-load save waits for onRemoteConfigLoaded so hand-written `key` is never lost,
// and an A -> B -> A queue cancel still triggers restart for A.
{
  const f = fixture();
  assert.equal(f.root.saveRemoteConfig("http://100.5.5.5:3440", ""), true);
  assert.equal(f.written.length, 0, "waits for initial load before writing");
  f.root.onRemoteConfigLoaded(JSON.stringify({
    url: "http://100.1.2.3:3440",
    profile: "",
    key: "keep-me-on-preload",
  }));
  assert.equal(f.written.length, 1);
  assert.deepEqual(JSON.parse(f.written[0]), {
    url: "http://100.5.5.5:3440",
    profile: "",
    key: "keep-me-on-preload",
  });
  // While A (100.5.5.5) is saving, queue B then revert queue back to A.
  assert.equal(f.root.saveRemoteConfig("", ""), true);
  assert.equal(f.root.saveRemoteConfig("http://100.5.5.5:3440", ""), true);
  f.root.onRemoteConfigSaved();
  assert.equal(f.written.length, 1, "no redundant write when queue collapsed back to A");
  assert.equal(f.switching, 1, "still restarts daemon after file changed to A");
}
// Only a genuinely missing file allows creation from an empty snapshot.
{
  const f = fixture();
  f.root.saveRemoteConfig("http://host", "work");
  f.root.onRemoteConfigLoadFailed(FileViewError.FileNotFound);
  assert.equal(f.written.length, 1);
  assert.deepEqual(JSON.parse(f.written[0]), { url: "http://host", profile: "work" });
  assert.deepEqual(f.saveErrors, []);
}
for (const text of [undefined, "", "{", "null", "[]", "42", '"text"']) {
  const f = fixture();
  f.root.saveRemoteConfig("http://host", "work");
  if (text === undefined) f.root.onRemoteConfigLoadFailed(FileViewError.PermissionDenied);
  else f.root.onRemoteConfigLoaded(text);
  assert.equal(f.root.remoteLoaded, false);
  assert.equal(f.root.remoteQueued, null);
  assert.equal(f.saveErrors.length, 1, "report failure of the pre-load edit");
  assert.equal(f.root.saveRemoteConfig("http://host", "retry"), false);
  assert.equal(f.saveErrors.length, 2, "edits while unreadable fail visibly");
  assert.equal(f.reloads, 1);
  f.root.onRemoteConfigLoaded('{"key":"recovered","extra":{"keep":true}}');
  assert.equal(f.written.length, 0, "recovery never replays a rejected edit");
  assert.equal(f.actions.length, 0);
  assert.equal(f.root.saveRemoteConfig("http://host", "retry"), true);
  assert.deepEqual(JSON.parse(f.written[0]), {
    key: "recovered", extra: { keep: true }, url: "http://host", profile: "retry",
  });
  f.root.onRemoteConfigSaved();
  assert.equal(f.switching, 1);
}
{
  const f = fixture();
  const previous = { url: "http://old", profile: "old", key: "keep" };
  f.root.onRemoteConfigLoaded(JSON.stringify(previous));
  f.root.onRemoteConfigLoaded("{bad json");
  f.root.onRemoteConfigLoadFailed(FileViewError.PermissionDenied);
  assert.deepEqual(f.root.remoteConfigObj, previous);
  assert.equal(f.root.remoteUrl, previous.url);
  assert.equal(f.root.remoteProfile, previous.profile);
  assert.equal(f.root.saveRemoteConfig("", ""), false);
  assert.equal(f.notice, "failed");
  assert.equal(f.written.length, 0, "an old snapshot cannot authorize a write");
  f.root.onRemoteConfigLoaded('{"key":"updated"}');
  f.root.saveRemoteConfig("http://new", "");
  assert.equal(JSON.parse(f.written[0]).key, "updated");
}
{
  const f = fixture();
  f.root.onRemoteConfigLoaded('{"url":"http://a"}');
  f.root.reloadRemoteConfig();
  f.root.saveRemoteConfig("http://b", "work");
  assert.equal(f.written.length, 0);
  f.root.onRemoteConfigLoaded('{"url":"http://a","extra":"new"}');
  assert.equal(JSON.parse(f.written[0]).extra, "new");
}
{
  const f = fixture();
  f.root.onRemoteConfigLoaded("{}");
  f.root.request(false);
  f.failedProbe(); f.status("active", "11");
  f.advance(12000); f.failedProbe();
  f.root.saveRemoteConfig("http://a", "");
  f.root.saveRemoteConfig("http://b", "");
  f.root.onRemoteConfigSaved();
  f.root.onRemoteConfigSaveFailed("write failed");
  f.status("active", "11");
  f.root.actionProcess.running = false;
  f.root.finish(true);
  assert.equal(f.actions.length, 1, "the pending config restart supersedes the failed health probe");
}
{
  const f = fixture();
  f.root.onRemoteConfigLoaded("{}");
  f.root.reloadRemoteConfig();
  f.root.saveRemoteConfig("http://new", null);
  f.root.reloadRemoteConfig();
  f.root.onRemoteConfigLoaded('{"extra":1}');
  assert.equal(f.written.length, 0, "a superseded read cannot authorize a write");
  assert.equal(f.reloads, 2);
  f.root.onRemoteConfigLoaded('{"extra":2}');
  assert.equal(JSON.parse(f.written[0]).extra, 2);
  f.root.reloadRemoteConfig();
  assert.equal(f.reloads, 2, "fileChanged during the save waits for completion");
  f.root.onRemoteConfigSaved();
  assert.equal(f.reloads, 3);
  f.root.remoteReadTimedOut();
  assert.equal(f.reloads, 4, "a lost callback starts one automatic reread");
  assert.equal(f.root.remoteReloading, true);
  assert.equal(f.root.remoteReadFailed, false);
  assert.deepEqual(f.saveErrors, []);
  f.root.onRemoteConfigLoaded(f.written[0]);
  assert.equal(f.actions.length, 1, "the automatic reread drains the owed restart");
}
{
  const f = fixture();
  f.root.onRemoteConfigLoaded("{}");
  f.root.reloadRemoteConfig();
  f.root.saveRemoteConfig("http://new", null);
  f.root.remoteReadTimedOut();
  f.root.remoteReadTimedOut();
  f.root.remoteReadTimedOut();
  assert.equal(f.reloads, 2, "bound retries even when no callback ever arrives");
  assert.equal(f.root.remoteReloading, false);
  assert.equal(f.root.remoteReadFailed, true);
  assert.equal(f.saveErrors.length, 1);
  assert.equal(f.written.length, 0);
  f.root.onRemoteConfigLoaded("{}");
  assert.equal(f.written.length, 0, "a late response cannot replay a rejected edit");
}
// A persisted change is owed one restart even if its queued replacement fails.
for (const service of ["idle", "busy", "timeout"]) {
  const f = fixture();
  f.root.onRemoteConfigLoaded('{"key":"keep"}');
  f.root.saveRemoteConfig("http://a", "a");
  f.root.saveRemoteConfig("http://b", "b");
  f.root.onRemoteConfigSaved();
  assert.equal(f.written.length, 2);
  f.root.finish(true);
  assert.equal(f.actions.length, 0, "service completion cannot restart mid-batch");
  f.root.statusProcess.running = service !== "idle";
  f.root.onRemoteConfigSaveFailed("disk full");
  assert.equal(f.root.remoteUrl, "http://a");
  assert.equal(f.root.remoteProfile, "a");
  assert.equal(f.notice, "failed");
  if (service === "timeout") {
    f.root.finish(false);
    assert.equal(f.actions.length, 0, "wait for the timed-out process to exit");
    f.status("unknown", "0", 1);
  } else if (service === "busy") {
    assert.equal(f.actions.length, 0);
    f.root.statusProcess.running = false;
    f.root.finish(true);
  }
  assert.deepEqual(f.actions, [["systemctl", "--user", "restart", "enil.service"]]);
  assert.equal(f.notice, "failed", "restart does not hide B's error");
  assert.deepEqual(f.saveErrors, ["disk full"]);
  f.root.actionProcess.running = false;
  f.root.finish(true);
  assert.equal(f.actions.length, 1);
  assert.equal(f.root.saveRemoteConfig("http://b", "b"), true);
  assert.equal(f.written[2], f.written[1]);
  f.root.onRemoteConfigSaved();
  assert.equal(f.actions.length, 2, "a successful retry restarts for B");
  assert.equal(f.notice, "switching");
}
// Retrying before the service is free coalesces A and the successful retry.
{
  const f = fixture();
  f.root.onRemoteConfigLoaded("{}");
  f.root.actionProcess.running = true;
  f.root.saveRemoteConfig("http://a", "a");
  f.root.saveRemoteConfig("http://b", "b");
  f.root.onRemoteConfigSaved();
  f.root.onRemoteConfigSaveFailed("disk full");
  f.root.saveRemoteConfig("http://b", "b");
  f.root.actionProcess.running = false;
  f.root.finish(true);
  assert.equal(f.actions.length, 0);
  f.root.onRemoteConfigSaved();
  assert.equal(f.actions.length, 1);
  assert.equal(f.root.remoteUrl, "http://b");
  assert.equal(f.notice, "switching");
}
// Panel.qml behavioral checks: startup with empty settings never overwrites
// hand-written remote.json, and editing only remoteProfile preserves disk url.
{
  const panelSrc = fs.readFileSync(path.join(__dirname, "../../Panel.qml"), "utf8");
  const panelBody = (name) => {
    const lines = panelSrc.split("\n");
    const first = lines.findIndex((line) => line.startsWith("  function " + name + "("));
    assert(first >= 0, name);
    const last = lines.findIndex((line, i) => i > first && line === "  }");
    return lines.slice(first + 1, last).join("\n");
  };
  const f = fixture();
  f.root.onRemoteConfigLoaded(JSON.stringify({
    url: "http://100.8.8.8:3440",
    profile: "stella",
    key: "secret",
  }));
  const panel = {
    remoteSettingsReady: false,
    remoteUrlSetting: "",
    remoteProfileSetting: "",
    lastRemoteUrlSetting: "",
    lastRemoteProfileSetting: "",
    notice: "",
    validRemoteProfile: (v) => new Function("raw", panelBody("validRemoteProfile"))(v),
    validRemoteUrl: (v) => new Function("root", "raw", panelBody("validRemoteUrl"))(panel, v),
  };
  const onEdited = new Function("root", "DaemonSupervisor", "tr", panelBody("onRemoteSettingEdited"));
  // Before ready (startup), empty settings do nothing.
  onEdited(panel, f.root, (k) => k);
  panel.remoteSettingsReady = true;
  onEdited(panel, f.root, (k) => k);
  assert.equal(f.written.length, 0, "startup with empty settings never overwrites remote.json");
  // Editing only remoteProfile preserves hand-written url and key on disk.
  panel.remoteProfileSetting = "work";
  onEdited(panel, f.root, (k) => k);
  assert.equal(f.written.length, 1);
  assert.deepEqual(JSON.parse(f.written[0]), {
    url: "http://100.8.8.8:3440",
    profile: "work",
    key: "secret",
  });
  const cold = fixture();
  const edit = { ...panel, lastRemoteProfileSetting: "", remoteProfileSetting: "work" };
  onEdited(edit, cold.root, (k) => k);
  cold.root.onRemoteConfigLoaded('{"url":"http://old","extra":1}');
  assert.equal(JSON.parse(cold.written[0]).url, "http://old");
  edit.remoteUrlSetting = "http://new";
  onEdited(edit, cold.root, (k) => k);
  edit.remoteProfileSetting = "latest";
  onEdited(edit, cold.root, (k) => k);
  cold.root.onRemoteConfigSaved();
  assert.deepEqual(JSON.parse(cold.written[1]), {url: "http://new", profile: "latest", extra: 1});
}
console.log("PASS shared daemon supervisor: coalescing, RPC, cooldown, status, grace, PID changes, remote config and failures");
