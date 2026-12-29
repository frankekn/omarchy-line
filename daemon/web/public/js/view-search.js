// Full message search dialog: asks the daemon's `search` command, lists the
// hits and opens a chosen one at its message. The pictures' way back to their
// message is the same jump. Reads the model; opens chats and pages history
// through ctx.
import { $, el, formatTime } from "./dom.js";

const LIMIT = 30;
/** Older pages fetched while looking for a hit before giving up. */
const JUMP_PAGES = 20;
const QUERY_MAX = 100;

/** Snippet text with the [start, end) hit wrapped in <mark>. */
export function markedSnippet(snippet, match) {
  const text = String(snippet || "");
  const node = el("span", "search-snippet");
  const [start, end] = Array.isArray(match) ? match.map(Number) : [];
  if (
    !Number.isInteger(start) || !Number.isInteger(end) || start < 0 ||
    end <= start || end > text.length
  ) {
    node.textContent = text;
    return node;
  }
  node.append(
    text.slice(0, start),
    el("mark", "", text.slice(start, end)),
    text.slice(end),
  );
  return node;
}

export function createSearchView(ctx) {
  const model = ctx.model, t = ctx.t, english = ctx.english;
  const dialog = $("message-search"),
    input = $("message-search-input"),
    list = $("message-search-list"),
    status = $("message-search-status"),
    retry = $("message-search-retry");
  let results = [], index = 0, returnFocus = null;
  let scope = "", searched = null, more = false, partial = false;
  // Why the last search failed, and whether it asked for more results.
  let failure = "", failedAppend = false;
  let generation = 0, busy = false, jumpGeneration = 0;

  function chatName(mid) {
    const chat = model.chats.find((row) => String(row.mid) === mid);
    return String(chat?.name || mid);
  }
  function renderScope() {
    $("message-search-chat").hidden = !scope;
    $("message-search-all").hidden = !scope;
    $("message-search-chat-name").textContent = scope ? chatName(scope) : "";
  }
  function option(id, className) {
    const node = el("li", `switcher-option ${className}`);
    node.id = id;
    node.setAttribute("role", "option");
    node.setAttribute("aria-selected", "false");
    return node;
  }
  function render() {
    const today = new Date().toDateString();
    const nodes = results.map((hit, i) => {
      const node = option(`message-search-option-${i}`, "search-option");
      const meta = el("span", "search-meta");
      meta.append(el("span", "switcher-name", chatName(String(hit.chat))));
      const when = el("time", "", formatTime(hit.time, english));
      const date = new Date(Number(hit.time));
      if (!Number.isNaN(date.getTime())) {
        when.dateTime = date.toISOString();
        // formatTime only prints the clock for today's messages.
        if (date.toDateString() === today) {
          when.title = date.toLocaleString(english ? "en" : "zh-TW");
        }
      }
      meta.append(when);
      node.append(meta);
      const line = el("span", "");
      if (hit.fromName) line.append(`${hit.fromName}: `);
      line.append(markedSnippet(hit.snippet, hit.match));
      node.append(line);
      return node;
    });
    if (more && results.length) {
      nodes.push(
        option(`message-search-option-${results.length}`, "search-more"),
      );
      nodes.at(-1).textContent = t("searchMore");
    }
    list.replaceChildren(...nodes);
    if (
      !nodes.length && searched !== null && !busy && !failure && !partial
    ) {
      const empty = el("li", "switcher-empty", t("searchNoResults"));
      empty.setAttribute("role", "presentation");
      list.append(empty);
    }
    select(index);
    // One text for both: a problem is shown where it is also announced.
    status.classList.toggle("sr-only", busy || (!failure && !partial));
    status.textContent = busy
      ? t("searching")
      : searched === null
      ? ""
      : failure ||
        `${results.length} ${t("searchResults")}${
          partial ? ` · ${t("searchPartial")}` : ""
        }`;
    retry.hidden = busy || !failure;
  }
  function options() {
    return [...list.querySelectorAll('[role="option"]')];
  }
  function select(next) {
    const all = options();
    if (!all.length) {
      index = 0;
      input.removeAttribute("aria-activedescendant");
      return;
    }
    all[index]?.setAttribute("aria-selected", "false");
    index = (next + all.length) % all.length;
    all[index].setAttribute("aria-selected", "true");
    input.setAttribute("aria-activedescendant", all[index].id);
    all[index].scrollIntoView({ block: "nearest" });
  }
  async function search(append = false) {
    if (append && (busy || !searched)) return;
    const q = append ? searched : input.value.trim().slice(0, QUERY_MAX);
    if (!q) return;
    const run = ++generation, account = model.account;
    const request = { q, limit: LIMIT };
    if (scope) request.chat = scope;
    if (append && results.length) request.before = results.at(-1).time;
    busy = true;
    failure = "";
    if (!append) {
      results = [];
      index = 0;
    }
    searched = q;
    render();
    let data = null, problem = "";
    try {
      data = await ctx.command("search", request);
    } catch (error) {
      problem = t("searchFailed").replace(
        "{reason}",
        () => error?.message || t("genericError"),
      );
    }
    if (run !== generation) return;
    if (account !== model.account) clear();
    else {
      const hits = Array.isArray(data?.results) ? data.results : [];
      results = append ? results.concat(hits) : hits;
      more = data?.more === true;
      partial = data?.partial === true;
      failure = problem;
      failedAppend = append;
      busy = false;
    }
    render();
  }
  function clear() {
    results = [];
    searched = null;
    more = false;
    partial = false;
    failure = "";
    busy = false;
    index = 0;
  }
  function openMessageSearch(query = "", chat = "") {
    if ($("workspace").hidden || $("lightbox").open) return;
    if (!dialog.open) returnFocus = document.activeElement;
    scope = chat;
    renderScope();
    input.value = String(query || "").slice(0, QUERY_MAX);
    clear();
    generation++;
    render();
    if (!dialog.open) dialog.showModal();
    input.focus();
    if (query.trim()) search();
  }
  function close(focusBack = true) {
    if (!dialog.open) return;
    generation++;
    dialog.close();
    if (focusBack && returnFocus?.isConnected) {
      returnFocus.focus({ preventScroll: true });
    }
    returnFocus = null;
  }
  function settled(predicate, timeout = 15000) {
    // Bounded wait while a jump is in progress; nothing runs when idle.
    return new Promise((resolve) => {
      const deadline = Date.now() + timeout;
      const check = () => {
        if (predicate()) resolve(true);
        else if (Date.now() > deadline) resolve(false);
        else setTimeout(check, 50);
      };
      check();
    });
  }
  /** The reader went back to the latest messages: do not pull them away. */
  function cancelJump() {
    jumpGeneration++;
  }
  async function jumpToMessage(chat, id) {
    const run = ++jumpGeneration, account = model.account;
    const current = () =>
      run === jumpGeneration && model.account === account &&
      model.active === chat;
    // Opening goes through the same path as a click on the chat row, so the
    // chat is marked read exactly as it would be then.
    if (model.active !== chat || !model.chatOpen) ctx.openChat(chat);
    $("messages").focus({ preventScroll: true });
    const has = () => model.messages.some((m) => String(m.id) === id);
    // Once the loaded rows reach past its place, a missing message is gone.
    const passed = () => {
      const oldest = String(
        model.messages.find((m) => !m.pending && m.id)?.id || "",
      );
      return /^\d+$/.test(oldest) && /^\d+$/.test(id) &&
        BigInt(oldest) < BigInt(id);
    };
    for (let page = 0; page <= JUMP_PAGES; page++) {
      if (!await settled(() => !model.loading && !model.loadingOlder)) break;
      if (!current()) return;
      if (has()) {
        ctx.scrollToMessage(id);
        return;
      }
      if (model.noOlder || passed()) break;
      if (page === 1) ctx.toast(t("searchJumping"), true);
      // The failure already has its own message.
      if (await ctx.loadOlder() === false) return;
    }
    if (current()) ctx.toast(t("searchMissing"));
  }
  function choose(i) {
    if (i === results.length && more) {
      search(true);
      return;
    }
    const hit = results[i];
    if (!hit) return;
    close(false);
    jumpToMessage(String(hit.chat), String(hit.id));
  }

  input.addEventListener("keydown", (event) => {
    // WebKit can report the confirming key after compositionend with code 229.
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      select(index + (event.key === "ArrowDown" ? 1 : -1));
      event.preventDefault();
    } else if (event.key === "Enter") {
      event.preventDefault();
      // A changed query searches; an unchanged one opens the selected hit.
      if (
        input.value.trim().slice(0, QUERY_MAX) !== searched || !options().length
      ) {
        search();
      } else choose(index);
    }
  });
  list.addEventListener("click", (event) => {
    const node = event.target instanceof Element
      ? event.target.closest('[role="option"]')
      : null;
    if (node) choose(options().indexOf(node));
  });
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    close();
  });
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) close();
  });
  $("message-search-all").addEventListener("click", () => {
    scope = "";
    renderScope();
    input.focus();
    if (input.value.trim()) search();
  });
  retry.addEventListener("click", () => {
    // The button goes away while the search runs.
    input.focus();
    search(failedAppend);
  });
  $("message-search-open").addEventListener("click", () => {
    openMessageSearch($("search").value);
  });
  $("message-search-close")?.addEventListener("click", () => close());
  $("chat-search").addEventListener("click", () => {
    if (model.active) openMessageSearch("", model.active);
  });
  // Enter in the chat filter turns its text into a message search.
  $("search").addEventListener("keydown", (event) => {
    if (
      event.key !== "Enter" || event.isComposing || event.keyCode === 229
    ) return;
    if (!$("search").value.trim()) return;
    event.preventDefault();
    openMessageSearch($("search").value);
  });
  return { jumpToMessage, cancelJump };
}
