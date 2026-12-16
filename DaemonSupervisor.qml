pragma Singleton

import QtQuick
import Quickshell
import Quickshell.Io

// One recovery owner per QML engine, shared by every bar and panel instance.
// A failed FileView read is not evidence that the daemon needs a restart.
QtObject {
  id: root

  signal finished(bool healthy)
  signal remoteSwitching()
  signal remoteSaveFailed(string error)

  readonly property string stateDir:
    (Quickshell.env("XDG_STATE_HOME") || (Quickshell.env("HOME") || "") + "/.local/state") + "/enil"
  readonly property int graceMs: 10000
  property string phase: "idle"
  property double lastRequestMs: 0
  property double requestMs: 0
  property string suspectPid: ""
  property double suspectSinceMs: 0
  property bool acted: false
  property string action: ""
  property string actionReason: ""

  // Shared owner of <stateDir>/remote.json across every bar/panel instance:
  // preserves unknown keys (such as a hand-written `key`), deduplicates
  // multi-monitor writes, and triggers at most one service restart per change.
  property bool remoteLoaded: false
  property bool remoteReadFailed: false
  property bool remoteReloading: false
  property bool remoteReloadAgain: false
  property bool remoteReadRetried: false
  property Timer remoteReadDeadline: Timer {
    interval: 10000
    onTriggered: root.remoteReadTimedOut()
  }
  property bool remoteSaveErrorVisible: false
  property var remoteConfigObj: ({})
  property string remoteUrl: ""
  property string remoteProfile: ""
  property var remotePendingObj: null
  property string remotePendingUrl: ""
  property string remotePendingProfile: ""
  property var remoteQueued: null
  property bool remoteSaveInFlight: false
  property bool remoteRestartPending: false

  property FileView remoteConfigFile: FileView {
    path: root.stateDir + "/remote.json"
    atomicWrites: true
    watchChanges: true
    printErrors: false
    onFileChanged: root.reloadRemoteConfig()
    onLoaded: root.onRemoteConfigLoaded(text())
    onLoadFailed: function(error) { root.onRemoteConfigLoadFailed(error) }
    onSaved: root.onRemoteConfigSaved()
    onSaveFailed: function(error) { root.onRemoteConfigSaveFailed(error) }
  }

  property Loader probeLoader: Loader {
    active: root.phase === "probe"
    sourceComponent: Component {
      Socket {
        path: root.stateDir + "/sock"
        connected: true
        onConnectionStateChanged: {
          if (connected) write('{"id":"enil-health","cmd":"ping"}\n')
        }
        parser: SplitParser {
          splitMarker: "\n"
          onRead: function(line) { root.probeReply(line) }
        }
      }
    }
  }

  property Timer probeDeadline: Timer {
    interval: 2500
    onTriggered: root.probeFinished(false)
  }

  property Timer retryTimer: Timer {
    interval: 1000
    onTriggered: root.beginProbe()
  }

  property Timer processDeadline: Timer {
    interval: 10000
    onTriggered: {
      // Do not interpret a failed or hung systemctl query as an inactive unit.
      if (root.phase === "status") root.statusProcess.signal(9)
      else if (root.phase === "action") root.actionProcess.signal(9)
      root.finish(false)
    }
  }

  property Process statusProcess: Process {
    command: ["systemctl", "--user", "show", "enil.service",
              "--property=ActiveState", "--property=MainPID"]
    stdout: StdioCollector { id: statusOutput; waitForEnd: true }
    stderr: StdioCollector { waitForEnd: true }
    onExited: function(exitCode) { root.statusFinished(exitCode, statusOutput.text) }
  }

  property Process actionProcess: Process {
    stdout: StdioCollector { waitForEnd: true }
    stderr: StdioCollector { waitForEnd: true }
    onExited: function(exitCode) {
      // A timed-out process may still have been running when finish() ran.
      if (root.phase === "idle") { root.flushRemoteRestart(); return }
      if (root.phase !== "action") return
      root.processDeadline.stop()
      if (exitCode !== 0) {
        console.warn("line", "daemon recovery failed", root.action, "exit", exitCode)
        root.finish(false)
        return
      }
      root.phase = "wait"
      root.retryTimer.restart()
    }
  }

  function request(force) {
    var now = Date.now()
    if (root.phase !== "idle" || root.statusProcess.running || root.actionProcess.running) return false
    if (now - root.lastRequestMs < (force ? 3000 : 45000)) return false
    root.lastRequestMs = now
    root.requestMs = now
    root.suspectPid = ""
    root.suspectSinceMs = 0
    root.acted = false
    root.beginProbe()
    return true
  }

  function restart() {
    if (root.statusProcess.running || root.actionProcess.running) return false
    root.probeDeadline.stop()
    root.retryTimer.stop()
    root.lastRequestMs = Date.now()
    root.requestMs = root.lastRequestMs
    root.suspectPid = ""
    root.suspectSinceMs = 0
    root.acted = false
    root.runAction("restart", "config-changed")
    return true
  }

  function reloadRemoteConfig() {
    if (root.remoteReloading) {
      root.remoteReloadAgain = true
      return
    }
    root.remoteReloading = true
    root.remoteReadRetried = false
    // An atomic save also fires fileChanged. Wait for the write to unwind.
    if (!root.remoteSaveInFlight) root.startRemoteRead()
  }

  function startRemoteRead() {
    root.remoteReloadAgain = false
    root.remoteReadDeadline.restart()
    root.remoteConfigFile.reload()
  }

  function remoteReadTimedOut() {
    if (!root.remoteReloading || root.remoteSaveInFlight) return
    // Only retry a missing callback. Malformed JSON and explicit read errors
    // fail closed immediately. FileView has no request ID for late callbacks.
    if (!root.remoteReadRetried) {
      root.remoteReadRetried = true
      root.startRemoteRead()
      return
    }
    root.remoteReloadAgain = false
    root.onRemoteConfigLoadFailed(FileViewError.Unknown)
  }

  function finishRemoteRead() {
    root.remoteReadDeadline.stop()
    if (root.remoteReloadAgain) {
      // Another change invalidated this snapshot while the read was in flight.
      Qt.callLater(root.startRemoteRead)
      return false
    }
    root.remoteReloading = false
    return true
  }

  function onRemoteConfigLoadFailed(error) {
    if (!root.finishRemoteRead()) return
    if (error === FileViewError.FileNotFound) {
      root.onRemoteConfigLoaded("{}")
      return
    }
    // Keep the last good snapshot for display. Never merge edits against it
    // until a fresh read succeeds, or replay rejected edits after recovery.
    root.remoteReadFailed = true
    if (root.remoteQueued || root.remoteRestartPending) {
      root.remoteQueued = null
      root.reportRemoteSaveFailure("remote.json read failed")
    }
  }

  function onRemoteConfigLoaded(text) {
    if (!root.finishRemoteRead()) return
    var parsed
    try { parsed = JSON.parse(text) } catch (e) { parsed = null }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      root.onRemoteConfigLoadFailed(FileViewError.Unknown)
      return
    }
    root.remoteReadFailed = false
    root.remoteConfigObj = parsed
    root.remoteUrl = typeof parsed.url === "string" ? parsed.url.trim() : ""
    root.remoteProfile = typeof parsed.profile === "string" ? parsed.profile.trim() : ""
    root.remoteLoaded = true
    if (root.remoteQueued || root.remoteRestartPending) Qt.callLater(root.drainRemoteChanges)
  }

  // Starting another write from inside a FileView completion handler can
  // lose that operation. Let the previous job finish unwinding first.
  function drainRemoteChanges() {
    if (root.remoteQueued && root.pumpRemoteSave()) return
    root.flushRemoteRestart()
  }

  function pumpRemoteSave() {
    if (!root.remoteLoaded || root.remoteReadFailed || root.remoteReloading
        || root.remoteSaveInFlight || !root.remoteQueued) return false
    // null means this field was not edited. Resolve it only when the
    // preceding read/write has supplied the actual persisted value.
    var next = root.remoteQueued
    root.remoteQueued = null
    if (next.url === null) next.url = root.remoteUrl
    if (next.profile === null) next.profile = root.remoteProfile
    if (next.url === root.remoteUrl && next.profile === root.remoteProfile) {
      return false
    }
    var merged = Object.assign({}, root.remoteConfigObj || {}, {
      url: next.url,
      profile: next.profile,
    })
    root.remoteSaveErrorVisible = false
    root.remoteSaveInFlight = true
    root.remotePendingObj = merged
    root.remotePendingUrl = next.url
    root.remotePendingProfile = next.profile
    root.remoteConfigFile.setText(JSON.stringify(merged))
    return true
  }

  function saveRemoteConfig(rawUrl, rawProfile) {
    if (root.remoteReadFailed) {
      root.reportRemoteSaveFailure("remote.json read failed")
      root.reloadRemoteConfig()
      return false
    }
    var queued = root.remoteQueued
    var url = rawUrl === null ? (queued ? queued.url : null) : String(rawUrl || "").trim()
    var profile = rawProfile === null ? (queued ? queued.profile : null)
      : String(rawProfile || "").trim().toLowerCase()
    if (root.remoteSaveInFlight || !root.remoteLoaded || root.remoteReloading) {
      if (root.remoteQueued) {
        if (root.remoteQueued.url === url && root.remoteQueued.profile === profile) return false
      } else if (root.remoteSaveInFlight && url === root.remotePendingUrl && profile === root.remotePendingProfile) {
        return false
      }
      root.remoteQueued = { url: url, profile: profile }
      return true
    }
    if (url === root.remoteUrl && profile === root.remoteProfile) {
      if (root.remoteRestartPending) root.flushRemoteRestart()
      return false
    }
    root.remoteQueued = { url: url, profile: profile }
    return root.pumpRemoteSave()
  }

  function onRemoteConfigSaved() {
    root.remoteSaveInFlight = false
    if (root.remotePendingObj) {
      root.remoteConfigObj = root.remotePendingObj
      root.remoteUrl = root.remotePendingUrl
      root.remoteProfile = root.remotePendingProfile
      root.remoteLoaded = true
      root.remotePendingObj = null
      // The next write may fail. Keep the restart owed for this commit.
      root.remoteRestartPending = true
    }
    if (root.remoteReloading) {
      Qt.callLater(root.startRemoteRead)
      return
    }
    Qt.callLater(root.drainRemoteChanges)
  }

  function reportRemoteSaveFailure(error) {
    root.remoteSaveErrorVisible = true
    root.remoteSaveFailed(String(error || "save failed"))
  }

  function onRemoteConfigSaveFailed(error) {
    root.remoteSaveInFlight = false
    root.remotePendingObj = null
    root.remoteQueued = null
    console.warn("line", "remote.json save failed", error)
    root.flushRemoteRestart()
    root.reportRemoteSaveFailure(error)
    if (root.remoteReloading) Qt.callLater(root.startRemoteRead)
  }

  function flushRemoteRestart() {
    if (!root.remoteRestartPending || root.remoteSaveInFlight || root.remoteQueued
        || root.remoteReloading || root.remoteReadFailed) return false
    if (root.restart()) {
      root.remoteRestartPending = false
      // A deferred restart must not replace a newer failure notice.
      if (!root.remoteSaveErrorVisible) root.remoteSwitching()
      return true
    }
    return false
  }

  function beginProbe() {
    root.phase = "probe"
    root.probeDeadline.restart()
  }

  function probeReply(line) {
    if (root.phase !== "probe") return
    try {
      var reply = JSON.parse(line)
      // A matching refusal also proves the event loop is alive. This keeps
      // recovery safe with an older daemon that does not implement ping yet.
      if (reply && reply.id === "enil-health" && typeof reply.ok === "boolean")
        root.probeFinished(true)
    } catch (e) { /* unsolicited or malformed frames are not a health reply */ }
  }

  function probeFinished(healthy) {
    if (root.phase !== "probe") return
    root.probeDeadline.stop()
    root.phase = "status"
    if (healthy || root.acted) {
      root.finish(healthy)
      return
    }
    root.processDeadline.restart()
    root.statusProcess.running = true
  }

  function statusFinished(exitCode, text) {
    if (root.phase === "idle") { root.flushRemoteRestart(); return }
    if (root.phase !== "status") return
    root.processDeadline.stop()
    if (exitCode !== 0) {
      console.warn("line", "daemon status query failed", "exit", exitCode)
      root.finish(false)
      return
    }
    var fields = {}
    String(text).split("\n").forEach(function(line) {
      var at = line.indexOf("=")
      if (at > 0) fields[line.slice(0, at)] = line.slice(at + 1).trim()
    })
    if (root.remoteRestartPending && !root.remoteReadFailed) {
      // One config restart also covers this outstanding health probe.
      root.finish(false)
      return
    }
    var state = fields.ActiveState
    if (state === "inactive" || state === "failed") {
      root.runAction("start", "unit-" + state)
      return
    }
    if (state === "active") {
      var pid = String(fields.MainPID || "")
      if (!/^[1-9][0-9]*$/.test(pid)) { root.finish(false); return }
      var now = Date.now()
      // A new PID is a new startup, not a continuation of the old hang.
      if (root.suspectPid !== pid) {
        root.suspectPid = pid
        root.suspectSinceMs = now
      }
      if (now - root.suspectSinceMs >= root.graceMs) {
        root.runAction("restart", "rpc-unresponsive")
        return
      }
    } else {
      root.suspectPid = ""
      root.suspectSinceMs = 0
      if (["activating", "deactivating", "reloading"].indexOf(state) < 0) {
        root.finish(false)
        return
      }
    }
    // Let systemd finish an in-progress transition; never counter it with a
    // second restart. Bound the check rather than leave recovery busy forever.
    if (Date.now() - root.requestMs > 30000) { root.finish(false); return }
    root.phase = "wait"
    root.retryTimer.restart()
  }

  function runAction(action, reason) {
    if (root.acted) { root.finish(false); return }
    root.acted = true
    root.action = action
    root.actionReason = reason
    root.phase = "action"
    console.log("line", "daemon recovery", action, reason)
    root.actionProcess.command = ["systemctl", "--user", action, "enil.service"]
    root.processDeadline.restart()
    root.actionProcess.running = true
  }

  function finish(healthy) {
    root.probeDeadline.stop()
    root.processDeadline.stop()
    root.retryTimer.stop()
    root.phase = "idle"
    if (root.flushRemoteRestart()) return
    root.finished(healthy)
  }
}
