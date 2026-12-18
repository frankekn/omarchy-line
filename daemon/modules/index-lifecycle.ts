/** Per-chat write state. Only unfinished writes and chats needing replay stay
 * in memory. The owning index reports a transition only after SQLite commits. */
export type SpeculativeBaseline = { kind: "baseline"; size: number } | {
  kind: "orphan";
};
interface ChatReconcileToken {
  version: number;
  deleteEpoch: number;
}
interface ChatState {
  pending: boolean;
  pendingSize?: number;
  failedIds?: Set<string>;
  dirty: boolean;
  needsDurableInvalidation: boolean;
  version: number;
}

export function createIndexLifecycle(invalidatePages: () => void) {
  const chats = new Map<string, ChatState>();
  const syncedAccounts = new Set<string>();
  const accountEpochs = new Map<string, number>();
  const deleteEpochs = new Map<string, number>();
  let globalEpoch = 0;
  let version = 0;

  function bumpAccountEpoch(me: string) {
    accountEpochs.set(me, (accountEpochs.get(me) ?? 0) + 1);
  }

  function touch(key: string): ChatState {
    let state = chats.get(key);
    if (!state) {
      state = {
        pending: false,
        dirty: false,
        needsDurableInvalidation: false,
        version: 0,
      };
      chats.set(key, state);
    }
    state.version = ++version;
    return state;
  }

  function markAccountDirty(me?: string) {
    invalidatePages();
    if (me === undefined) {
      globalEpoch++;
      syncedAccounts.clear();
    } else {
      syncedAccounts.delete(me);
      bumpAccountEpoch(me);
    }
  }

  function markChatDirty(me: string, chat: string, stripped = false) {
    const state = touch(`${me}/${chat}`);
    state.dirty = true;
    state.pendingSize = undefined;
    state.needsDurableInvalidation = !stripped;
    markAccountDirty(me);
  }

  function canReadPage(me: string, chat: string) {
    return !chats.has(`${me}/${chat}`);
  }

  function canCommitChatReconcile(
    me: string,
    chat: string,
    token: ChatReconcileToken,
  ) {
    const state = chats.get(`${me}/${chat}`);
    return !state?.pending &&
      (state?.version ?? 0) === token.version &&
      (deleteEpochs.get(me) ?? 0) === token.deleteEpoch;
  }

  function rejectStamp(me: string, chat: string, state?: ChatState) {
    if (!state?.dirty) markChatDirty(me, chat);
    return {
      action: "reject" as const,
      stripDurableStamps: state?.needsDurableInvalidation ?? true,
    };
  }

  return {
    markAccountDirty,
    markChatDirty,
    canReadPage,
    canCommitChatReconcile,
    failedBatch(me: string, chat: string, ids: ReadonlySet<string>) {
      const state = touch(`${me}/${chat}`);
      state.failedIds ??= new Set();
      for (const id of ids) state.failedIds.add(id);
    },
    isUncommitted(me: string, chat: string, id: string) {
      return chats.get(`${me}/${chat}`)?.failedIds?.has(id) === true;
    },
    setPending(key: string, pending: boolean) {
      if (pending) {
        touch(key).pending = true;
        return;
      }
      const state = chats.get(key);
      if (!state) return;
      state.pending = false;
      // No matching durable flush for a speculative write.
      if (state.pendingSize !== undefined) {
        const [me, chat] = key.split("/");
        markChatDirty(me, chat);
      } else if (!state.dirty) chats.delete(key);
    },
    isPending: (me: string, chat: string) =>
      chats.get(`${me}/${chat}`)?.pending === true,
    noteDurableInvalidation(me: string, chat: string) {
      const state = chats.get(`${me}/${chat}`);
      if (state) state.needsDurableInvalidation = false;
    },
    planSpeculativeWrite(me: string, chat: string) {
      const state = chats.get(`${me}/${chat}`);
      return {
        dirty: !!state?.dirty,
        needsDurableInvalidation: !!state?.needsDurableInvalidation,
        needsBaseline: !state?.dirty && state?.pendingSize === undefined,
      };
    },
    commitSpeculativeWrite(
      me: string,
      chat: string,
      plan: { dirty: boolean },
      observed: SpeculativeBaseline | null,
    ) {
      if (plan.dirty || observed?.kind === "orphan") {
        return markChatDirty(me, chat, true);
      }
      const state = touch(`${me}/${chat}`);
      if (observed) state.pendingSize = observed.size;
    },
    evaluateFileSynced(me: string, chat: string, prev: number, next: number) {
      const state = chats.get(`${me}/${chat}`);
      if (
        state?.dirty || next <= prev ||
        (state?.pendingSize !== undefined && state.pendingSize !== prev)
      ) return rejectStamp(me, chat, state);
      return { action: "proceed" as const, pendingSize: state?.pendingSize };
    },
    commitFileSynced(
      me: string,
      chat: string,
      size: number,
      keepPending: boolean,
    ) {
      const key = `${me}/${chat}`;
      if (!chats.has(key)) return;
      const state = touch(key);
      state.pendingSize = keepPending ? size : undefined;
      if (!state.pending && !keepPending) chats.delete(key);
    },
    evaluateFileCompacted(me: string, chat: string) {
      const state = chats.get(`${me}/${chat}`);
      if (state?.dirty || state?.pendingSize !== undefined) {
        return rejectStamp(me, chat, state);
      }
      return { action: "proceed" as const };
    },
    onChatDeleted(me: string, chat: string) {
      const key = `${me}/${chat}`;
      // Invalidate scans already in flight without forcing a new scan on a
      // previously synchronized account. Unlink failures mark it dirty later.
      deleteEpochs.set(me, (deleteEpochs.get(me) ?? 0) + 1);
      if (chats.get(key)?.pending) markChatDirty(me, chat, true);
      else {
        bumpAccountEpoch(me);
        chats.delete(key);
      }
    },
    beginAccountSync(me: string) {
      syncedAccounts.delete(me);
      return { epoch: accountEpochs.get(me) ?? 0, globalEpoch };
    },
    *trackedChatsForAccount(me: string) {
      for (const key of chats.keys()) {
        if (key.startsWith(`${me}/`)) yield key.slice(me.length + 1);
      }
    },
    beginChatReconcile(me: string, chat: string): ChatReconcileToken {
      return {
        version: chats.get(`${me}/${chat}`)?.version ?? 0,
        deleteEpoch: deleteEpochs.get(me) ?? 0,
      };
    },
    commitChatReconcile(me: string, chat: string, token: ChatReconcileToken) {
      if (canCommitChatReconcile(me, chat, token)) {
        chats.delete(`${me}/${chat}`);
      }
    },
    finishAccountSync(
      me: string,
      session: { epoch: number; globalEpoch: number },
      incomplete: boolean,
    ) {
      if (
        incomplete || globalEpoch !== session.globalEpoch ||
        (accountEpochs.get(me) ?? 0) !== session.epoch
      ) return;
      for (const key of chats.keys()) if (key.startsWith(`${me}/`)) return;
      syncedAccounts.add(me);
    },
    isAccountSynced: (me: string) => syncedAccounts.has(me),
    onDatabaseReset() {
      markAccountDirty();
      for (const state of chats.values()) {
        if (state.pendingSize === undefined && !state.dirty) continue;
        state.dirty = state.needsDurableInvalidation = true;
        state.pendingSize = undefined;
        state.version = ++version;
      }
    },
  };
}
