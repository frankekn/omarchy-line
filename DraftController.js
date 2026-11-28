.pragma library
// DraftController.js — 不確定送出（ambiguousSends）的持久化、還原與歷史對帳狀態機
// （由 Panel.qml 的瘦委派轉接，供實機與 tests/qml/run.js 共用）。

function persistAmbiguousSends(
  root, account, byChat, changedChats, clearAll, removedByChat, DraftStore
) {
  if (!account) return
  if (!root.draftStoreLoaded) {
    var staged = Object.assign({}, root.pendingAmbiguousByAccount)
    var old = staged[String(account)] || {}
    var stagedChats = Object.assign({}, old.byChat || {})
    var stagedTouched = Object.assign({}, old.changedChats || {})
    var stagedRemoved = Object.assign({}, old.removedByChat || {})
    var edits = changedChats || byChat || {}
    for (var stagedChat in edits) {
      if (!edits[stagedChat]) continue
      stagedTouched[stagedChat] = true
      stagedRemoved[stagedChat] = Object.assign({}, stagedRemoved[stagedChat] || {},
                                                (removedByChat || {})[stagedChat] || {})
      var queued = Array.isArray(stagedChats[stagedChat])
        ? stagedChats[stagedChat].slice() : []
      var queuedIds = {}
      for (var qi = 0; qi < queued.length; qi++)
        if (queued[qi] && queued[qi].requestId)
          queuedIds[String(queued[qi].requestId)] = true
      var additions = Array.isArray(byChat[stagedChat]) ? byChat[stagedChat] : []
      for (var si = 0; si < additions.length; si++) {
        var additionId = String((additions[si] || {}).requestId || "")
        if (additionId && !queuedIds[additionId]) {
          queuedIds[additionId] = true
          queued.push(additions[si])
        }
      }
      stagedChats[stagedChat] = queued.filter(function(entry) {
        return entry && entry.requestId
            && !stagedRemoved[stagedChat][String(entry.requestId)]
      })
    }
    staged[String(account)] = { byChat: stagedChats, changedChats: stagedTouched,
                                removedByChat: stagedRemoved,
                                clearAll: !!clearAll || !!old.clearAll }
    root.pendingAmbiguousByAccount = staged
    return
  }
  var latest = DraftStore.snapshot()
  root.draftStore = latest.accounts
  root.draftLastAccount = latest.lastAccount
  var touched = Object.assign({}, changedChats || byChat || {})
  if (clearAll)
    for (var storedChat in (latest.accounts[String(account)] || {})) touched[storedChat] = true
  var written = root.writeDraftStore(
      root.accountsWithAmbiguous(latest.accounts, String(account),
                                 byChat, touched,
                                 removedByChat || {}, !!clearAll))
  if (written === false) {
    // Keep correlation in memory when the shared revision clock cannot
    // publish an addition. A later restore must not mistake that absence
    // from disk for confirmation by another panel.
    var loaded = root.draftStoreLoaded
    root.draftStoreLoaded = false
    root.persistAmbiguousSends(account, byChat, touched, clearAll,
                               removedByChat || {})
    root.draftStoreLoaded = loaded
  }
}

function restoreAmbiguousSends(root, account) {
  if (!root.draftStoreLoaded || !account) return
  var accounts = root.draftStore
  var staged = (root.pendingAmbiguousByAccount || {})[String(account)] || null
  if (staged) {
    accounts = root.accountsWithAmbiguous(
        accounts, String(account), staged.byChat || {},
        staged.changedChats || {}, staged.removedByChat || {},
        !!staged.clearAll)
  }
  var chats = accounts[String(account)] || {}
  var next = {}
  for (var chat in chats) {
    var saved = Array.isArray((chats[chat] || {}).ambiguousSends)
      ? chats[chat].ambiguousSends : []
    if (saved.length > 0) next[chat] = saved.slice()
  }
  var previous = root.ambiguousSendsByChat || {}
  if (JSON.stringify(next) === JSON.stringify(previous)) return
  var removals = Object.assign({}, root.historyRefreshRemovedByChat || {})
  var removedEntries = {}
  for (var previousChat in previous) {
    var before = Array.isArray(previous[previousChat]) ? previous[previousChat] : []
    var after = Array.isArray(next[previousChat]) ? next[previousChat] : []
    var afterTokens = {}
    for (var ai = 0; ai < after.length; ai++)
      if (after[ai] && after[ai].requestId)
        afterTokens[String(after[ai].requestId)] = true
    for (var bi = 0; bi < before.length; bi++)
      if (before[bi] && before[bi].requestId
          && !afterTokens[String(before[bi].requestId)]) {
        var removedForChat = Array.isArray(removedEntries[previousChat])
            ? removedEntries[previousChat] : []
        removedForChat.push(before[bi])
        removedEntries[previousChat] = removedForChat
        removals[previousChat] = Math.max(Number(removals[previousChat] || 0),
                                          root.historyGen + 1)
      }
  }
  root.ambiguousSendsByChat = next
  root.historyRefreshRemovedByChat = removals
  root.historyRefreshNeeded = Object.keys(next).length > 0 || Object.keys(removals).length > 0
  if (root.activeChat) {
    var mid = String(root.activeChat.mid || "")
    var activeBefore = Array.isArray(previous[mid]) ? previous[mid] : []
    var activeAfter = Array.isArray(next[mid]) ? next[mid] : []
    if (JSON.stringify(activeBefore) !== JSON.stringify(activeAfter)) {
      var removedActive = Array.isArray(removedEntries[mid]) ? removedEntries[mid] : []
      for (var ri = 0; ri < removedActive.length; ri++) {
        var confirmed = removedActive[ri]
        if (confirmed && confirmed.spendsDraft
            && Number(confirmed.draftVersion || 0) > 0
            && Number(root.composerDraftVersionByChat[mid] || 0)
                === Number(confirmed.draftVersion)
            && !root.composerDirtyByChat[mid]) {
          root.draftRestoreEpoch++
          root.restoringDraft = false
          root.resetComposerAfterSuccessfulSend()
          var versions = Object.assign({}, root.composerDraftVersionByChat)
          versions[mid] = 0
          root.composerDraftVersionByChat = versions
          break
        }
      }
      root.setMessages(root.withDay(root.preserveAmbiguousBubbles(mid, root.messages)), false)
      if (root.sockConnected && !root.loading) root.loadHistory(mid)
    }
  }
}

function settleConfirmedSends(root, chat, confirmed, DraftStore, replyField) {
  if (!root.myMid || !chat || !Array.isArray(confirmed) || confirmed.length === 0) return
  var key = String(chat)
  if (!root.draftStoreLoaded) {
    var removed = {}
    for (var ci = 0; ci < confirmed.length; ci++) {
      var confirmedToken = String((confirmed[ci] || {}).requestId || "")
      if (confirmedToken) removed[confirmedToken] = true
    }
    var removedByChat = {}
    removedByChat[key] = removed
    var changedChats = {}
    changedChats[key] = true
    root.persistAmbiguousSends(root.myMid, {}, changedChats, false, removedByChat)
    return
  }
  var latest = DraftStore.snapshot()
  root.draftStore = latest.accounts
  root.draftLastAccount = latest.lastAccount
  var next = Object.assign({}, latest.accounts)
  var chats = Object.assign({}, next[root.myMid] || {})
  var saved = chats[key] ? Object.assign({}, chats[key]) : null
  if (!saved) return
  var keptComposerVersion = 0
  var removed = {}
  var spender = null
  for (var i = 0; i < confirmed.length; i++) {
    var token = String((confirmed[i] || {}).requestId || "")
    if (token) removed[token] = true
    if (confirmed[i] && confirmed[i].spendsDraft
        && (!spender || Number(confirmed[i].draftVersion || 0) === Number(saved.version || 0)))
      spender = confirmed[i]
  }
  var remaining = Array.isArray(saved.ambiguousSends)
    ? saved.ambiguousSends.filter(function(entry) {
        return entry && !removed[String(entry.requestId || "")]
      }) : []
  if (remaining.length > 0) saved.ambiguousSends = remaining
  else delete saved.ambiguousSends

  function keepCurrentComposer() {
    if (!root.composerDirtyByChat[key]) return false
    var allocated = DraftStore.allocateRevision()
    if (allocated <= 0) {
      root.markDraftStoreUnavailable()
      if (root.stageExhaustedComposer) root.stageExhaustedComposer()
      saved = remaining.length > 0 ? { ambiguousSends: remaining } : null
      return true
    }
    saved = {
      text: String(replyField.text || ""),
      cursor: Number(replyField.cursorPosition || 0),
      mentions: Array.isArray(root.mentionPicks) ? root.mentionPicks : [],
      replyTo: root.replyTarget ? {
        id: String(root.replyTarget.id || ""),
        fromName: String(root.replyTarget.fromName || ""),
        text: String(root.replyTarget.text || "")
      } : null,
      version: allocated,
      updatedAt: Date.now()
    }
    if (remaining.length > 0) saved.ambiguousSends = remaining
    keptComposerVersion = allocated
    return true
  }

  var spend = spender && Number(saved.version || 0) === Number(spender.draftVersion || 0)
  if (spend) {
    var active = root.activeChat && String(root.activeChat.mid || "") === key
    var hasComposer = active && (String(replyField.text || "").length > 0
        || root.replyTarget
        || (Array.isArray(root.mentionPicks) && root.mentionPicks.length > 0))
    var generationChanged = active && spender.draftGeneration !== undefined
        && (String(spender.draftGenerationOwner || "") !== root.panelInstanceId
            || Number(spender.draftGeneration) !== root.composerGenerationFor(key))
    var restoringThis = root.restoringDraft && active
    var composerMatches = active
        && String(replyField.text || "") === String(saved.text || "")
        && (restoringThis
            || Number(replyField.cursorPosition || 0) === Number(saved.cursor || 0))
        && JSON.stringify(root.mentionPicks || []) === JSON.stringify(saved.mentions || [])
        && JSON.stringify(root.replyTarget || null) === JSON.stringify(saved.replyTo || null)
    var preserve = false
    if (generationChanged && hasComposer
        && !(composerMatches && !root.composerDirtyByChat[key])) {
      if (!keepCurrentComposer())
        saved = remaining.length > 0 ? { ambiguousSends: remaining } : null
    }
    else if (generationChanged && root.pendingDraftSend(key, saved.version)) preserve = true
    else if (hasComposer && !composerMatches) {
      if (!keepCurrentComposer())
        saved = remaining.length > 0 ? { ambiguousSends: remaining } : null
    }
    else {
      if (active && composerMatches && root.resetComposerAfterSuccessfulSend) {
        root.draftRestoreEpoch++
        root.restoringDraft = false
        root.resetComposerAfterSuccessfulSend()
      }
      saved = remaining.length > 0 ? { ambiguousSends: remaining } : null
    }
    if (preserve && remaining.length > 0) saved.ambiguousSends = remaining
  }
  if (saved && Object.keys(saved).length > 0) chats[key] = saved
  else delete chats[key]
  if (Object.keys(chats).length > 0) next[root.myMid] = chats
  else delete next[root.myMid]
  var wroteDraft = root.writeDraftStore(next)
  if (!wroteDraft && keptComposerVersion > 0) {
    if (root.stageExhaustedComposer) root.stageExhaustedComposer()
    var stagedVersions = Object.assign({}, root.composerDraftVersionByChat)
    stagedVersions[key] = 0
    root.composerDraftVersionByChat = stagedVersions
  }
  if (wroteDraft && keptComposerVersion > 0) {
    var versions = Object.assign({}, root.composerDraftVersionByChat)
    versions[key] = keptComposerVersion
    root.composerDraftVersionByChat = versions
    var clean = Object.assign({}, root.composerDirtyByChat)
    clean[key] = false
    root.composerDirtyByChat = clean
  }
  if (spend && (!saved || saved.text === undefined)) {
    var cleared = Object.assign({}, root.composerDraftVersionByChat)
    cleared[key] = 0
    root.composerDraftVersionByChat = cleared
  }
}

function reconcileAmbiguous(root, chat, list, completedHistoryGeneration) {
  var key = String(chat || "")
  var waiting = root.ambiguousSendsByChat[key]
  if (!Array.isArray(waiting) || waiting.length === 0) {
    var completedRefreshes = Object.assign({}, root.historyRefreshRemovedByChat || {})
    if (Number(completedHistoryGeneration || 0) >= Number(completedRefreshes[key] || Infinity)) {
      delete completedRefreshes[key]
      root.historyRefreshRemovedByChat = completedRefreshes
      root.historyRefreshNeeded = Object.keys(root.ambiguousSendsByChat).length > 0
          || Object.keys(completedRefreshes).length > 0
    }
    return
  }
  var remaining = []
  var confirmed = []
  for (var i = 0; i < waiting.length; i++) {
    var entry = waiting[i]
    var observed = false
    for (var j = 0; j < list.length; j++) {
      var message = list[j]
      if (!message.pending && String(message.from || "") === root.myMid && entry.requestId
          && String(message.requestId || "") === String(entry.requestId)) {
        observed = true
        break
      }
    }
    if (!observed) remaining.push(entry)
    else confirmed.push(entry)
  }
  var next = Object.assign({}, root.ambiguousSendsByChat)
  if (remaining.length > 0) next[key] = remaining
  else delete next[key]
  root.ambiguousSendsByChat = next
  var completedRefreshes = Object.assign({}, root.historyRefreshRemovedByChat || {})
  if (Number(completedHistoryGeneration || 0) >= Number(completedRefreshes[key] || Infinity))
    delete completedRefreshes[key]
  root.historyRefreshRemovedByChat = completedRefreshes
  root.historyRefreshNeeded = Object.keys(next).length > 0
      || Object.keys(completedRefreshes).length > 0
  root.settleConfirmedSends(key, confirmed)
}

function preserveAmbiguousBubbles(root, chat, list) {
  var key = String(chat || "")
  var waiting = root.ambiguousSendsByChat[key]
  var out = Array.isArray(list) ? list.slice() : []
  if (!Array.isArray(waiting) || waiting.length === 0) return out
  var tokens = {}
  var entries = {}
  for (var i = 0; i < waiting.length; i++)
    if (waiting[i] && waiting[i].requestId) {
      tokens[String(waiting[i].requestId)] = true
      entries[String(waiting[i].requestId)] = waiting[i]
    }
  var observedTokens = {}
  for (var j = 0; j < out.length; j++) {
    var observed = out[j] || {}
    var observedToken = String(observed.requestId || "")
    if (!observed.pending && String(observed.from || "") === root.myMid
        && observedToken && tokens[observedToken]) {
      delete tokens[observedToken]
      observedTokens[observedToken] = true
    }
  }
  out = out.filter(function(message) {
    return !(message && message.pending
        && observedTokens[String(message.requestId || "")])
  })
  var present = {}
  for (var oi = 0; oi < out.length; oi++) {
    var presentToken = String((out[oi] || {}).requestId || "")
    if (presentToken && out[oi] && out[oi].pending) present[presentToken] = true
  }
  for (var k = 0; k < root.messages.length; k++) {
    var bubble = root.messages[k]
    var token = String((bubble || {}).requestId || "")
    if (bubble && bubble.pending && token && tokens[token] && !present[token]) {
      out.push(bubble)
      present[token] = true
    }
  }
  for (var tokenKey in tokens) {
    var storedBubble = entries[tokenKey] ? entries[tokenKey].bubble : null
    // A server row seen through push may predate every row in this newest
    // history page. Keep its token unresolved until pagination encounters
    // the row in order; only optimistic bubbles belong at the page tail.
    if (storedBubble && storedBubble.pending && !present[tokenKey]) {
      out.push(storedBubble)
      present[tokenKey] = true
    }
  }
  return out
}
