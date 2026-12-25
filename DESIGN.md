# Web UI design

[繁體中文](DESIGN.zh-TW.md)

These rules apply to the web page in `daemon/web/public/`. The tokens live at
the top of `app.css`. Check every change in a real browser.

## Layout

- Do not put a card inside a card. Do not add a border or divider to separate
  regions. Use alignment, whitespace, or a change of surface color instead.
- Do not add taglines, subtitles, secondary labels or explanatory text.
  Exception: text that states a consequence, a safety fact or a live status
  stays. Examples are the sign-out notes in Settings, the push status, and the
  connection status.
- Floating surfaces that sit over content (menus, pickers, the toast, the
  connection status pill, the jump-to-latest button) keep a 1px hairline in
  `--line` and the soft `--shadow`. Modal dialogs have a backdrop, so they have
  no border.

## Color

- 90% neutral black, white and gray. One accent (`--accent`) is for primary
  actions and key data: the send button, the selected option, unread counts,
  links and mentions, your own reaction, and the unread marker.
- No gradients, no saturated or neon colors, no heavy shadows.
- The default theme (**Match system**) uses these values:

  | Token | Light | Dark | Use |
  | --- | --- | --- | --- |
  | `--bg` | `#f5f5f7` | `#111111` | Conversation and sign-in background |
  | `--panel` | `#ffffff` | `#181818` | Sidebar, mobile chat header, dialogs, menus |
  | `--panel2` | `#f5f5f7` | `#212121` | Inputs and filled buttons |
  | `--hover` | `#efeff1` | `#262626` | Hover and press feedback |
  | `--line` | `#e3e3e6` | `#2e2e2e` | Hairlines and avatar fill |
  | `--text` | `#181818` | `#ededed` | Primary text |
  | `--muted` | `#6a6a6a` | `#a1a1a1` | Secondary text |
  | `--accent` | `#0066cc` | `#4da3ff` | Primary actions and key data |
  | `--bubble` | `#d2d5db` | `#333338` | Messages from others |
  | `--bubble-muted` | `#53565c` | `var(--muted)` | Secondary text in incoming bubbles |
  | `--bubble-accent` | `#004f9f` | `var(--accent)` | Links and mentions in incoming bubbles |
  | `--own` | `#e7f0fb` | `#1b314b` | Your messages |

- Keep incoming bubbles distinct from the conversation background (at least
  1.3:1 across themes). This is a visual design target. Normal text, including
  quotes and links, must meet WCAG AA (4.5:1). The `settings` web suite checks
  both the bubble fill and text contrast.
- The ten named Omarchy themes stay as options. They set the same tokens with
  their own colors.
- The lightbox stays black in every theme.
- On desktop the conversation and its header share `--bg` with a 12px outer
  inset on three sides. The active row mixes 9% `--accent` into `--panel`.
  The reading date must fit in the header without shifting the messages.

## Type

- Geist for Latin text, self-hosted as `geist.woff2`. Geist has no CJK glyphs,
  so Chinese text uses the system CJK fonts that follow it in the stack.
- Sizes at 100% text: headings 18px at weight 600, body 14px (16px where a
  line must stand out, such as a chat name in the list), captions 12px for
  times, counts and sender names. Body weight is 400 or 500.
- Primary text uses `--text`; secondary text uses `--muted`.
- Interface sizes are written as `calc(Nrem / 14)` and reading sizes as
  multiples of `--message-font-size`, so the two text-size settings scale them.

## Spacing and shape

- Every padding, margin and gap is a multiple of 4px. Container padding is
  about 1.5 times a typical value: 24px around dialogs and the conversation,
  20px in the sidebar header, 12px inside list rows.
- Radius grows with the component, from 8px to 40px:

  | Radius | Components |
  | --- | --- |
  | 8px | Small buttons, menu items, chips |
  | 12px | Inputs, standard buttons, list rows, media |
  | 16px | Message bubbles, menus, pickers, the toast |
  | 24px | Dialogs, the sign-in card, the composer |

  Exceptions: circles (avatars, the send and jump buttons, the status dot)
  and pills, which use half their height.

## Icons

- [Reicon](https://reicon.dev) outline icons (MIT). They are copied into the
  sprite in `index.html`; the license is in `daemon/web/licenses/`.
- Use only stroke-based icons. Each symbol has the viewBox
  `-1.333 -1.333 26.667 26.667`, so a 24×24 box shows an 18px glyph with a
  transparent margin. `.icon` sets the box and a stroke width of 1.667 viewBox
  units, which draws 1.5px. In another box size, use
  `1.5 × 26.667 / box size` as the stroke width.

## Interaction

- Secondary actions stay hidden until hover, focus or interaction. Hide them
  with opacity, not `display: none`, and show them on `:hover` and
  `:focus-within`, so keyboard users can reach them.
  - On desktop (> 700px), the search box and list shortcuts under it always
    show. Hidden, they left an empty row between the search box and the list.
  - On narrow/phone screens (<= 700px), search, sync, and list shortcuts
    (`#next-unread`, `#switcher-open`, and `#message-search-open`) collapse
    into the single-row sidebar heading (`#mobile-search-toggle`, "Search and
    shortcuts") so the chat list starts immediately under the header. This
    trades one extra tap for `#next-unread` on mobile in exchange for ~122px
    more visible chat list on open.
  - On narrow/phone screens (<= 700px), the account avatar + live status dot
    sits top-left as the settings trigger (freeing `.sidebar-bottom`, with
    the standalone `#profile-switcher-open` button folded away because the
    profile bar remains inside Settings), full-width chat rows preserve list
    scroll position and support pull-to-sync, the composer folds photo and file
    pickers into `+` (`#attach-menu`), swipe-right from the left edge returns
    to the list, and toasts anchor below the top safe area so they do not cover
    the composer.
  - Group conversations display cached 36px sender avatars beside incoming
    bubbles.
    Consecutive bubbles tighten inner corners on the 4px grid. Timestamps and
    read counts sit beside the bottom of each bubble. In conversation panes
    480px wide or narrower, they sit below photos and quoted replies to leave
    room for the content. Reserve the same photo height through loading and
    failure while the photo is visible, and keep the placeholder's width until
    the photo loads. Stickers have a fixed 150px box. Photos and stickers have
    no bubble around them.
  - Photos sent together form one block of two or three square columns with 4px
    gaps, like LINE. The block has one sender name, and the time sits at its
    last photo.
  - Photos and videos lists a chat's pictures as square tiles by month, with a
    play mark on videos. The lightbox names the sender, and its underlined date
    leads to the message.
  - A sender's avatar opens the 1:1 chat with that person, and a tap on the
    name mentions them. Group notices are centered pills. The chat header shows
    the group's size after its name.
  - A chat opens at its first unread message when the unread ones do not fit on
    one screen, and otherwise at the newest message.
  - Loading text in a conversation appears only after 250ms, so a quick load
    does not flash it.
  - Pointer hover effects stay inside `@media (hover: hover) and (pointer: fine)`
    with explicit `:active` feedback and touch highlight/selection guards on UI
    chrome.
  - File and non-previewable media cards pair a primary full-card Open link
    (`/api/open`, showing a `Ready` badge when cached locally) with a 44px
    secondary Download icon link rather than nesting buttons inside links.
  - A video plays in its own place. Its thumbnail, or a neutral box, is one
    large play button, and nothing is downloaded before the press. The name,
    size and Download link stay below it. A video that cannot play becomes a
    file card.
  - Pasted and dropped files wait in a dialog for Send. A single picture is
    shown whole, several as square tiles, and other files as rows.
  - The message actions button hides on every device. A right click or, on a
    touch screen, a long press opens the same menu, with one row of reaction
    faces above the actions. Swiping a message left replies to it. Rows in the
    chat list open a menu of their own the same way.
  - A menu opened by a right click starts at the pointer. One opened by a long
    press sits beside the held row and leaves it in view, with no item
    focused. The browser keeps its own menu for links, for selected text and
    pictures under a mouse, and whenever Shift is held.
  - While someone types with an on-screen keyboard, a menu leaves the focus in
    the text field, so the keyboard stays open. A tap beside a menu opened by a
    finger only closes it. When the keyboard opens or closes, the last visible
    message keeps its place at the lower edge.
  - An iPhone's keyboard lies over the page and moves the page up. The app then
    fills the part that is left, so the chat header stays in view. Anything
    fixed to the top of the screen adds `--visible-top`, and the space below
    the message field uses `--safe-bottom`. Text fields on a touch screen are at
    least 16px, or the iPhone zooms the page in and leaves it that way.
  - The back button of an Android phone closes what is open before it leaves
    the chat. The browser does this for dialogs and popovers. Any other panel
    uses `makeBackButton`.
  - The sticker picker has one row of tabs with a picture for each pack, and one
    page for each that can be swiped. The grid shows still pictures. On a touch
    screen the picker sits below the message field, where the keyboard was, and
    the field does not move when one replaces the other. A tap shows the
    sticker in a card above the picker, and animated ones move there. With a
    mouse, the picker floats above the message field and a click sends.
  - The plus after the six faces of a message menu opens the reaction picker, a
    dialog with the sticker picker's tabs over one grid of LINE emoji. One tap
    reacts and closes it. On a narrow screen it is a sheet at the lower edge. A
    LINE emoji whose picture is missing shows the sticker icon.
  - A sticker with a sound has a small speaker in its corner. A tap plays the
    sound and starts the animation over, and its message menu opens the pack. A
    sticker without a sound opens its pack. On a touch screen, the picker's
    card plays the sound as well.
- Touch targets stay at least 44px. A smaller painted control sits inside the
  44px target.
- A future multi-level menu on desktop needs an open delay, a close delay and
  a safe triangle toward the open submenu. The page has no such menu now: the
  chat options are one panel, and the reaction faces are a row of the message
  menu.

## Check before you commit

1. Look at real browser screenshots: desktop 1440×900 and phone 390×844, light
   and dark, plus a 320px phone at 150% text. Check alignment, wrapping,
   whitespace and overlap.
2. Look for values off the 4px grid, nested borders, and text that wraps
   where it should not.
3. Run the web suites in Chromium and WebKit (see
   [docs/development.md](docs/development.md)).
