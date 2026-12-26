export function isRestricted(state) {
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
    // When the daemon wrote the last received state, on this browser's clock.
    stateAt: 0,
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
    // { mid, name, avatarPath } of a person opened from a group, until a chat
    // row exists.
    newChat: null,
    // Where the open chat starts reading, while its first page loads:
    // { id, top, rows } is a message, its height on the screen and how many
    // rows reach it; { unread, top } is the unread divider. Null: the newest.
    openAt: null,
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
    // In-flight requests stay protected from history overwrites and early
    // claim retirement until their terminal reply settles.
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
    sticonPacks: null,
    // Why those may be incomplete; the picker then asks again when it opens.
    sticonsError: "",
    stickerOpen: false,
    // The pack last looked at; kept until the page is reloaded.
    stickerTab: "",
    previews: new Map(),
    previewPending: new Set(),
    localPreviews: new Map(),
    uploadProgress: new Map(),
    uploads: new Map(),
    queued: new Map(),
    readerCount: 0,
    files: new Map(),
    retryFile: null,
    uploadCount: 0,
    toastTimer: null,
    dragDepth: 0,
    assetsVersion: "",
    // A newer version that waits because reloading would lose unsent files.
    updateVersion: "",
    pushEndpoint: "",
  };
  return model;
}
