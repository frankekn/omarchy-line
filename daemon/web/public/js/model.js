export function isRestricted(modelOrState) {
  const state = modelOrState && "state" in modelOrState
    ? modelOrState.state
    : modelOrState;
  return state?.link?.reason === "restricted";
}

// Initial shared application state. No dependencies.
export function createModel() {
  const model = {
    signedIn: false,
    socket: null,
    connected: false,
    syncing: false,
    hydrated: false,
    bootstrapState: false,
    everConnected: false,
    retryDelay: 1000,
    retryTimer: null,
    state: null,
    chats: [],
    chatList: null,
    chatBoot: "",
    chatRevision: -1,
    boot: "",
    streamId: "",
    nextStreamId: "",
    seq: 0,
    eventsSeen: false,
    active: "",
    // { mid, name } of a person opened from a mention, until a chat row exists.
    newChat: null,
    // The chat a link (/?chat=<mid>) asked for, opened once the account is in.
    linkChat: "",
    chatOpen: false,
    selectedChat: "",
    messages: [],
    unreadMarkCount: 0,
    unreadMarkId: "",
    loading: false,
    loadingOlder: false,
    noOlder: false,
    historyGeneration: 0,
    historyEvents: [],
    requestNumber: 0,
    requests: new Map(),
    drafts: Object.create(null),
    suggestions: new Map(),
    // Acknowledged bubbles stay in memory until their echo or history arrives.
    sent: new Map(),
    // In-flight requests stay protected from history overwrites until resolved.
    sending: new Map(),
    storageWarningShown: false,
    account: "",
    reply: null,
    members: [],
    membersError: "",
    mentions: [],
    mentionText: "",
    mentionChoices: [],
    mentionStart: 0,
    mentionIndex: 0,
    mentionOpen: false,
    stickerPacks: null,
    stickerOpen: false,
    previews: new Map(),
    previewPending: new Set(),
    localPreviews: new Map(),
    uploadProgress: new Map(),
    uploads: new Map(),
    queued: new Map(),
    readerCount: 0,
    openReactions: new Set(),
    files: new Map(),
    retryFile: null,
    uploadCount: 0,
    toastTimer: null,
    dragDepth: 0,
    assetsVersion: "",
    pushEndpoint: "",
  };
  return model;
}
