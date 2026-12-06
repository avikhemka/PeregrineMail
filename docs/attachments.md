# Attachments: forwarding, Quick Look, keys, safety

Status: P1 built on branch `attachments` (based on `sidebar-redo`, 0.2.17), 6 Dec 2026; not run
against real accounts or in the installed app. See "Implementation status" at the end.
Sources: three read-only audits of this branch at `eff1092` (sending side, reading side,
search/list/speed), checked against the code and `tests/e2e-shortcuts/inventory.json`.

The owner's mail is about 55% attachments (invoices, POs, reports: PDF, Excel, images) across a
Gmail and a Microsoft 365 account. Nothing here is specific to that mailbox.

## 1. Does a forward carry the attachments today?

**Yes, in the normal case the files are sent. The composer just never shows them.** There are
three cases where a forward does not carry what you expect, and none of them warns you.

| Case | What happens today |
|---|---|
| Message is downloaded, has attachments (the normal case) | The files **are sent**. `draft_create(Forward)` copies each original into the draft (`compose/attach.rs` `copy_for_forward`), and the engine attaches them. The Rust test `forward_carries_attachments` passes. The composer shows **no chips**, so you can't see or remove them. This is a UI bug: `Composer.tsx` seeds its chip list only from a reopened draft and never adopts `attachments` from the newly created one. Reopening the draft, or attaching any other file, makes them appear. |
| The message's body has not been downloaded yet (first sync, a server-search hit, mail that just arrived, or a body window shorter than "all") | Either the file list is empty, so the forward goes out with **no attachment and only the one-line snippet**, or the file is known but not on disk, and the **send fails** after the undo window with an engine error that names Mailspring. Nothing asks the engine to fetch the body first. |
| The attachment is on an earlier message in the conversation | `F` forwards one message: the one the keys are on, else the newest. "Invoice attached", then "approved", then `F` sends **no invoice**. Nothing says the conversation has files that are being left out. |

Two smaller defects on the same path: images inside the body of the original are removed from the
quoted text but still sent as stray parts (recipients see `image001.png`, or nothing), and the
25 MB limit is not checked for forwarded files, so an oversized forward fails only at the provider.

Replies and reply-alls correctly carry no attachments.

## 2. Issues, ranked by impact

Deduplicated across the three audits. **P1** ships in this branch, **P2** next, **P3** needs the
file index (§3.10). "Not now" items are listed in §3.11 with the reason.

| # | Issue | Impact | Where | Phase |
|---|---|---|---|---|
| 1 | Forward composer shows no attachment chips | Can't confirm or remove what is forwarded; the owner doesn't trust forwarding | `Composer.tsx:155`, `:330-372` | P1 |
| 2 | Space previews only the first attachment; no key moves between attachments; no chip shows which one Space will open. Clicking the eye on file 2 and pressing Space again swaps the preview to file 1 | The owner's main complaint | `ThreadView.tsx:363-383`, `ReadingParts.tsx:313` | P1 |
| 3 | Forward of a not-downloaded message sends no file and a snippet, or fails at send with "…missing from Mailspring's files…" | Silent loss, or a failure after the undo window | `compose/mod.rs:800-835`, `attach.rs:139`, `quote.rs:54`, patch 0004 | P1 |
| 4 | Attachments open with no quarantine flag, with no check for programs, from the engine's own copy | Security: a mailed `.command` runs with no Gatekeeper prompt. Data: an edited Excel file is saved into the hidden mail store, later forwards send the edited file | `reading/mod.rs:577-580` | P1 |
| 5 | `F` drops attachments that sit on earlier messages, silently | The invoice-then-approval thread forwards with nothing | `compose/mod.rs:815` | P1 |
| 6 | Space can't page down in any conversation with an attachment | Space-to-read is gone in half the mail | `ThreadView.tsx:363-391` | P1 |
| 7 | Quick Look was `qlmanage -p`, one file, a separate debug process (now the in-process panel) | Slow to start, takes focus, can't step through files, no bench | `reading/mod.rs:615-640` | P1 |
| 8 | No Save all, no save or open key, save needs a dialog per file, no "Show in Finder" | Every invoice costs mouse work | `ReadingParts.tsx:300-339` | P1 |
| 9 | No feedback when Space waits on a download; it can pop up after you left the conversation; offline it spins 90 s | Looks broken | `ThreadView.tsx:381`, `reading/mod.rs:548` | P1 |
| 10 | Body images of a forwarded message are stripped from the quote but still sent unreferenced | Recipients get stray `image001.png` or lose the screenshot | `quote.rs:24,49`, `attach.rs` | P1 |
| 11 | Collapsed messages show no sign of attachments; Space ignores them | The PDF in message 1 of a long thread is invisible | `ThreadView.tsx:708-716` | P1 |
| 12 | 25 MB limit not checked on forwards or at send; UI uses 25 MiB, backend 25 MB | Late failure at the provider | `compose/mod.rs:73,1105`, `attachments.ts:9` | P1 |
| 13 | A failed attachment (red chip) doesn't stop the send | Mail goes without the file | `Composer.tsx:489-491` | P1 |
| 14 | No key to attach in the composer; can't preview a composer attachment | Mouse-only in a keyboard-first product; can't check it's the right invoice | `keys.ts`, `Composer.tsx:1023-1037` | P1 |
| 15 | Long names lose their end and extension; one generic icon; raw MIME type in the tooltip; tooltip promises Space for every chip | `…_A.pdf` and `…_B.pdf` look the same | `thread.css:631-654`, `ReadingParts.tsx:316-325` | P1 |
| 16 | Tests can't see which file is previewed; mock forward has no attachments | Issues 1 and 2 were invisible to CI | `mock.ts:1545`, `cases/reading-and-misc.mjs:507` | P1 |
| 17 | No warning when the text says "attached" and nothing is | The most common attachment mistake | none | P2 |
| 18 | Can't drag an attachment out to Finder or an upload page | Accounting and portal uploads need a save first | none | P2 |
| 19 | Copies made for forwards are never cleaned up after the outbox row expires, and probably survive account removal | Disk and privacy | `send.rs:733`, `purge.rs:64-86` | P2 |
| 20 | Every draft save re-uploads all attachments (2 s debounce) | A 20 MB forward re-uploads on every pause in typing | patch 0004, `mod.rs:535` | P2 |
| 21 | `Event.ics` chip shows next to the invite card; body images over 10 MB can't be reached at all; body images flash as chips until the body loads | Clutter, one dead end | `ReadingParts.tsx:269`, `files.rs:93` | P1 (small) |
| 22 | Search can't find a file by name or type; the list shows only a paperclip; no Files view | "Where is INV-2231?" has no answer | `search/ast.rs`, `ThreadRow.tsx:150` | P3 |
| 23 | Forwarded-as-attachment emails merge into the body with no header; `winmail.dat` isn't decoded; the AI `[attach: what]` blank isn't tied to attaching; content type is guessed from a short extension list; same file can be attached twice | Rare or low | various | Not now, see §3.11 |

## 3. Design

### 3.1 Decision: native Quick Look panel, no built-in viewer

Use the system `QLPreviewPanel` inside the Peregrine process. Do not build a viewer.

- **Size.** `QLPreviewPanel` is in `QuickLookUI.framework`, already on every Mac: zero bytes. A
  built-in viewer means pdf.js (about 3 MB) plus a spreadsheet parser (about 1 MB) and still no
  Word, PowerPoint, Numbers, HEIC or video.
- **Fidelity.** Quick Look renders Excel, Word, PDF and images with Apple's and Office's own
  generators, which is what the owner already calls "perfectly fine".
- **Security.** Quick Look parses the file in a sandboxed system process. A built-in viewer would
  parse untrusted files inside the webview that holds the mail IPC.
- **Speed.** The panel lives in our process and opens without spawning anything. `qlmanage` is a
  debug tool that starts a process per preview.
- **Navigation for free.** Given several items, the panel steps through them with `←` `→`, shows
  "2 of 5", and has an index-sheet view. That is the switch-between-attachments the owner asked for.

Rust: `src-tauri/src/reading/quicklook.rs`, macOS only, on the main thread (built 6 Dec 2026,
branch `native-quicklook`; `qlmanage` is gone: launched from the app it crashed on macOS 27, every
report in `Movie.qldisplay` / AVKit `-[AVPlayerItem setHighlightedTimeRanges:]`).

- No extra crate: QuickLookUI is loaded with `dlopen` and `QLPreviewPanel` is driven with `objc2`
  `msg_send!`. The panel is made on an idle main-thread turn 3 s after launch (`prewarm`), so the
  first Space does not pay for it. If the framework or the panel is missing, `show` fails and
  `Reading::preview` opens the file in its app instead (the guard).
- **Where previews run.** The panel draws in Quick Look's own service process,
  `QuickLookUIService`: with the panel up on macOS 27, `lsof` shows `Image`, `PDFKit`, `Music` and
  `Movie.qldisplay` mapped in the service and no `.qldisplay` in Peregrine (`vmmap` agrees). A
  display bundle that throws kills that service, not Peregrine.
- **Audio and video open in their own app** (`plays_media`: an extension list plus the system's
  `public.audiovisual-content` type), and are left out of the panel's set, because the panel
  preloads the neighbours of the current item (`Movie.qldisplay` loaded in the service while a
  JPEG next to the clip was showing). It is the bundle that threw in every `qlmanage` crash.
- **Kill switch**: Settings → General → "Preview attachments in Quick Look"
  (`attachments.quickLook`, default on). Off: Space opens every attachment in its own app, as
  0.3.1 did.
- One long-lived `define_class!` object, `PeregrineQuickLookController`, is the panel's data
  source (count, `NSURL` of each cached copy) and delegate (`previewPanel:handleEvent:`: Space and
  Esc close, `←` `→` step with wrap when there is more than one item, otherwise the panel keeps
  them; `windowWillClose:`). It observes `currentPreviewItemIndex` (KVO) and reports moves as
  `preview:current { key }`, so the panel's own title-bar arrows and swipes are followed too (the
  self-test moves only the panel's index and sees the follow); the previous set's position is
  ignored until the panel is on the asked-for item (re-asserted on the next run-loop turn).
  `preview:closed { key }` fires once per preview. The controller is never deallocated (one
  leaked retain), since the panel holds it unretained.
- Controller rules: `acceptsPreviewPanelControl:` / `beginPreviewPanelControl:` /
  `endPreviewPanelControl:` are added (`class_addMethod`, never replacing) to `TaoWindow` only.
  The window comes from Tauri (`get_webview_window("main").ns_window()`), never from "whatever
  is key", and any other class (after skipping the KVO subclass) is refused, so an alert, a save
  panel or the panel itself is never taught them. They accept only while a set is showing; begin
  hands over the controller. End detaches it, reports closed and, when AppKit ended control
  without the panel closing (the main window hid or closed, another window became key), orders
  the panel out on the next turn unless a new preview took it. If no responder takes the panel
  (no key or main window: the app is not active), the data source and delegate are set directly,
  and every close detaches them again.
- Focus: our own close (Space, Esc, the toggle, `file_preview_close`) makes the main window key
  again; a close AppKit started (the panel's close button, another window) leaves key to AppKit.
- Robustness: every method AppKit calls reads the set with `try_with` / `try_borrow`, and no
  AppKit call is made while the set is borrowed (the panel's index is read first), so a
  re-entrant call or one during quit can't panic inside AppKit. `RunEvent::Exit` calls
  `quicklook::shutdown` (close and detach). A set that replaced a showing one and then failed is
  reported closed, and `file_preview` clears its "showing" mirror on any failure and on every
  close, so a stale key never turns Space into a no-op close.
- Calling `file_preview` for the key showing closes it (toggle); `file_preview_close` closes it
  and is called whenever the conversation changes (the panel is in the app, so the owner can click
  back into the main window and move on with it up). A preview queued for the main thread
  re-checks its token there, so a close that came first wins.
- Files: the cached read-only, quarantined copies of §3.4 only; draft attachments are copied too
  (`draft_<hash of the draft/attachment key>` in the cache), never the engine's or the draft's
  own file.
- Debug builds: `quicklook/selftest.rs`. `PEREGRINE_DEBUG_QL=<file id>,…` (with
  `PEREGRINE_HOME`, `PEREGRINE_NO_ENGINE=1`) runs it a few seconds after launch: open at index 1,
  `→`, the panel's index moved directly (KVO only), `←` / `→` with wrap, a new set while the panel
  is up, Space, a video and an audio file (open in their app; logged, never opened), the toggle,
  one item (arrows left to the panel) and Esc, the main window hidden and back, ⌘H and back,
  deactivation and back, `file_preview_close`. Keys are posted to the app's event queue (routed
  to the key window like typed keys). Each step logs `qlselftest:` with the panel's state
  (visible, on screen, key, controller, app active, frame) and the `.qldisplay` bundles loaded in
  the process. The app asks to be activated before key steps and logs `qlselftest: activate`
  (macOS lets an app activate itself only when asked from outside: a runner answers with
  `open -a`). `PEREGRINE_DEBUG_QL_STEP_MS` sets the pause per step;
  `PEREGRINE_DEBUG_QL_ALLOW_MEDIA=1` lets audio and video into the panel (the experiment above).
  While it runs, "open in its app" only logs.

IPC (replaces `file_quicklook`):

```
file_preview({ items: PreviewItem[], index: number, token: string }) -> boolean   // true = showing
file_preview_close()
type PreviewItem = { kind: "file", id: string } | { kind: "draft", draftId: string, attachmentId: string }
```

The webview never passes a path. Rust resolves each item, and only previews the copies of §3.4.
Calling it for the item already showing closes the panel (the toggle stays).

### 3.2 Reading: the attachment cursor

One attachment in the conversation is "the cursor". It is real keyboard focus on the chip, so it
has the normal focus ring, and the existing rule "Enter and Space press the focused control"
keeps working.

**Which attachment Space opens, before you press.** With no chip focused, the Space target is the
first attachment of the message the keys are on (else of the newest expanded message with files),
**if that chip is on screen**. The target chip carries a small `Space` keycap. Exactly one chip
shows it, so the answer to "which one am I previewing?" is always visible.

**Space.**

1. A chip has focus: Quick Look that file.
2. No chip has focus and the target chip is on screen: focus it and Quick Look it.
3. Otherwise: page down. In a long message Space reads down the page, and previews once the
   attachments scroll into view. A short "invoice attached" mail previews at once, as today.

`⇧Space` pages up (new; Space now pages more often).

**The panel shows every attachment of the conversation**, in message order then file order,
opened at the cursor. `←` `→` in the panel step through all of them; the panel shows "n of m".
As the panel moves, the cursor in the conversation follows (`preview:current`): the chip is
focused, its message is expanded if needed, and scrolled into view behind the panel. `Space` or
`Esc` closes the panel and leaves focus on the chip last shown. Files still downloading join the
panel as they arrive (`reloadData`, same current item).

**Keys in a conversation** (all checked free in `inventory.json` unless marked changed):

| Key | Command | What it does |
|---|---|---|
| `A` | `attachment.focus` (new) | Go to attachments: focus the first attachment of the current message, else of the nearest message that has one (expanding a collapsed message). Pressed again, moves to the next attachment and wraps. With no attachment in the conversation it does nothing. |
| `←` `→` | `attachment.prev` / `attachment.next` (new) | Only while a chip has focus: move through every attachment of the conversation. They decline otherwise, so `chips.prev` / `chips.next` keep the arrows for answer chips; `chips.*` must decline while focus is inside an attachment strip. |
| `Space` | `attachment.quicklook` (changed) | As above. |
| `Space` | `thread.pageDown` (unchanged, reached more often) | |
| `⇧Space` | `thread.pageUp` (new) | Page up. |
| `Enter` | local key on a focused chip | Open in its app (§3.4). With no chip focused Enter is still reply-all. |
| `⌘S` | `attachment.save` (new) | Save the focused attachment to the save folder. With no chip focused: every attachment of the current message. |
| `⇧⌘S` | `attachment.saveAll` (new) | Save every attachment in the conversation. |
| `Esc`, `J` `K` `N` `P`, `E`, … | unchanged | Work as always from a focused chip. Moving to another message drops the chip focus. No extra Esc stop. |

`A` is unbound everywhere today (the shortcut sheet uses it only inside the sheet). `⌘S`, `⇧⌘S`
and `⇧Space` are unbound. All new commands are rebindable in Settings → Shortcuts and appear in the
palette under "Conversation": "Go to attachments", "Quick Look attachment", "Save attachment",
"Save all attachments", "Save attachment as…" (no key; system dialog), "Open attachment".
File menu gains "Save Attachment ⌘S" and "Save All Attachments ⇧⌘S".

### 3.3 Reading: the chip and the strip

Chip, left to right: type icon, name, size. No separate info or eye affordance to hunt for.

- **Name**: middle truncation that always keeps the last 8 characters and the extension:
  `Invoice_2026_11_Him…ro_A.pdf`. Full name in the tooltip.
- **Type icon**: seven small glyphs by kind (PDF, spreadsheet, document, slides, image, archive,
  other), from extension then content type. One shared `fileKind()` in `src/lib/fileKind.ts`,
  also used by the composer and later by search.
- **Tooltip** (`data-tip`, never `title`): `Invoice_2026_11_HimalAgro_A.pdf · PDF · 240 KB`.
  The key hints come from `data-cmd`, and only the Space target shows the Quick Look key.
- **Hover or focus** reveals two actions on the chip: Quick Look (`data-cmd="attachment.quicklook"`)
  and Save (`data-cmd="attachment.save"`). Click on the chip body opens. `⌥`-click on Save asks
  where (system dialog).
- **Strip footer** when a message has two or more files: `3 attachments · 4.2 MB · Save all`.
- **Collapsed message row**: a paperclip and count after the snippet (`📎 2` as an icon, not an
  emoji), tooltip lists the names. `A` and the panel reach these files without expanding by hand.

States, driven by one store keyed by file id that listens to `file:progress`, so the chip shows
the same thing whoever started the work (Space, click, panel, save):

| State | Chip shows | Copy |
|---|---|---|
| idle | icon, name, size | |
| downloading (after 120 ms) | spinner in place of the icon | `Downloading…` |
| offline and not downloaded | muted, cloud-off icon | tooltip: `Not downloaded yet. It will be available when you're back online.` |
| error | red outline | `Retry`; tooltip: the reason, `— press Space to try again` |
| saved | brief tick | toast, below |

- A preview or open that is waiting on a download is tied to the conversation: leaving it cancels
  the request (`token`), so nothing pops up later.
- Offline is decided at once from the account's sync state (`SyncState::Offline`), not after the
  90 s timeout. Toast: `You're offline. "PO-4471.pdf" hasn't been downloaded yet.`
- Save toast: `Saved Invoice.pdf to Downloads` with the action `Show in Finder`. Save all:
  `Saved 3 attachments to Downloads` · `Show in Finder`. Nothing is ever overwritten: a second
  copy is `Invoice (1).pdf`.
- Save folder: Settings → General → "Save attachments to" (default Downloads; `attachments.saveFolder`).

Small fixes in the same pass: hide the `.ics` chip when the invite card is shown; a body image
that can't render inline (over 10 MB, or not a raster type) is listed as a chip; until the body
has loaded, image files with a `contentId` are not listed, so chips don't flash.

**Body images.** They stay in the body. Clicking one opens Quick Look on that message's body
images (same panel, arrows step through them). No key: `A` and Space are for real attachments.

### 3.4 Safe opening: copies, quarantine, programs

One mechanism, `reading::export::materialize(file) -> PathBuf`, used by preview, open and drag-out:

- Clone the engine's file to `~/Library/Caches/<bundle id>/Attachments/<file id>/<name>`
  (`std::fs::copy` is an APFS clone: instant, no extra disk).
- Mark the copy read-only and set `com.apple.quarantine` (`0081;<hex time>;Peregrine;`).
- Reuse the copy when size and mtime still match. Entries older than 7 days are swept at launch;
  the folder is removed with the account.

Results:

- **Open** (Enter, click) opens the copy. Excel and Preview open it read-only and offer Save As, so
  an edit can never land in the mail store, and a later forward always sends the original.
- **Quick Look**'s "Open with…" button also acts on the copy.
- **Save** copies the engine's file to the save folder and sets the quarantine flag on it.
- **Programs.** For types that run code (`.app`, `.command`, `.terminal`, `.tool`, `.sh`, `.scpt`,
  `.applescript`, `.workflow`, `.action`, `.pkg`, `.mpkg`, `.dmg`, `.jar`, `.jnlp`, `.exe`, `.bat`,
  `.html`, `.htm`, `.svg`, `.webloc`, `.inetloc`, and any file with an executable bit), Open asks
  first, with Cancel as the default:

  > **Open "update.command"?**
  > This file is a program and can make changes on your Mac. Only open it if you trust the sender.
  > `Cancel` (Esc, Enter) · `Open anyway`

  The quarantine flag then makes macOS run its own Gatekeeper check. Quick Look and Save never ask.

`file_open(fileId, confirmed)` returns `{ needsConfirm: true }` for those types until confirmed.
The mail DB and the engine's `files/` are never written.

### 3.5 Forward: what the composer shows

1. **Chips appear.** The create effect adopts `d.attachments` (merging with anything the user
   attached while the draft was being created). Forwarded chips look like any other and can be
   removed.
2. **Body images stay in the body.** For a forward only, the quote keeps `<img src="cid:…">`
   (replies still drop them). A file whose `contentId` the body references is an inline part: the
   editor shows it through the existing `inline::for_ui` route, it is not a chip, and it leaves the
   draft if the user deletes it from the body. A file with a `contentId` the body does not
   reference loses the `contentId` and is forwarded as a normal attachment with a chip. No
   unreferenced inline part is ever sent. `isInlinePart` becomes "the body references this cid",
   not "the id ends in `@peregrine.inline`".
3. **Originals that aren't downloaded.** `draft_create` still returns at once. Each such file is a
   chip in state `fetching` (`Downloading…`); if the body itself is missing the quote shows the
   snippet and a line `Downloading the original message…`. A background task asks the engine
   (`need-bodies`, the existing `reading.ensure` path), then copies the files into the draft and
   swaps in the full quote, but only if the quoted block is untouched (same hash as inserted);
   an edited quote is left alone. `draft:attachments { draftId, attachments }` updates the chips.
   - Send while fetching waits, exactly as it does for uploads in progress.
   - If the fetch fails the chip turns red: `Couldn't download — Retry`. Send then asks (step 6).
4. **Files on earlier messages.** When the forwarded message has no listed attachment and other
   messages in the conversation do, the strip shows one dashed chip:
   `+ 2 from earlier messages` (tooltip: the names and total size). Enter, Space or a click adds
   them (newest copy of each name), as ordinary removable chips. They are never added silently:
   attaching files the user didn't see could leak them. `DraftState.earlierFiles` carries the
   count, names and size; `draft_add_thread_files(draftId)` adds them.
5. **Size.** `copy_for_forward` and `draft_send` use the same check as attaching. One constant,
   25,000,000 bytes, served to the UI (the UI's own `25*1024*1024` goes). From 15 MB the strip
   shows `18.2 MB of 25 MB`. Over the limit, a line in the strip:
   `These attachments total 31 MB. The limit is 25 MB, so remove some to send.` and Send is refused
   with the same words.
6. **Send checks**, in the composer before the undo window (they join the send flow's existing
   confirm step, `docs/send-flow.md`):

   | Condition | Dialog | Keys |
   |---|---|---|
   | A chip is in error | **Send without "Quote.xlsx"?** It couldn't be attached. | `Enter` go back · `⌘↵` send without it |
   | Text you typed mentions an attachment, there is none (P2) | **Nothing is attached.** Your message mentions an attachment. | `Enter` go back · `⌘↵` send anyway |
   | Same, in a forward with files on earlier messages | **Nothing is attached.** This conversation has 2 files in earlier messages. | `Enter` add them · `⌘↵` send anyway |

   The mention check reads only what the user typed (not the quote or the signature) for
   `attach`, `attached`, `attachment`, `enclosed`, `PFA` as whole words; the list is one array.
7. **Errors in plain words.** `draft_send` checks that every file is on disk before anything goes
   to the engine: `"Invoice.pdf" from the original message hasn't downloaded yet. Check your
   connection and try again, or remove it.` Patch 0004's own text stops naming Mailspring.

### 3.6 Composer: keys and chips

| Key | Command | What it does |
|---|---|---|
| `⇧⌘A` | `composer.attach` (new) | Open the file picker. |
| `⌥⌘A` | `composer.attachments` (new) | Focus the first attachment chip. Does nothing with none. |
| `←` `→` | local, on a chip | Move between chips. |
| `Space` | local, on a chip | Quick Look it. The panel holds all of the draft's attachments. |
| `Backspace` / `Delete` | local, on a chip | Remove it; focus moves to the next chip, or back to the body. |
| `Esc` | local, on a chip | Back to the body at the caret (never closes the composer, as with recipient chips). |

`⇧⌘A` and `⌥⌘A` are free (`⌥⌘S/T/C/B/R/Z` are taken; `⇧A` is Ask, outside the composer). In the
`⌥Tab` footer walk, each chip is one stop in place of its Remove button. Chips use the same
`fileKind` icon, middle truncation and tooltip as reading. The paperclip's tooltip gets
`data-cmd="composer.attach"`.

### 3.7 Drag out (P2)

Dragging a chip (reading or composer) starts a native file drag of the §3.4 copy, through
`tauri-plugin-drag`. Dropping on Finder, a browser upload field or accounting software works. If
the file isn't downloaded the drag doesn't start and the chip begins downloading.

### 3.8 Housekeeping (P2)

- **Staged copies.** A small app-DB table `staged_files(id, account_id, created_at)` records every
  copy Peregrine writes under `files/` (attach, paste, forward). A sweep at launch deletes copies
  that no draft and no outbox row references and that are older than 7 days; account removal
  deletes by this table.
- **Draft uploads.** When a draft's attachments exceed 2 MB, the server copy is saved at most once
  a minute and on close; the local save stays at 2 s. To verify against patch 0004 that local and
  server saves can be paced separately; if not, this needs a one-line engine patch
  (`patches/engine/0017-…`, documented in `docs/engine-protocol.md`).

### 3.9 Engine and Rust changes

Engine: **no new patch for P1.** Only the wording inside our own patch 0004 changes ("…is missing
from the draft's files…"), noted in `docs/engine-protocol.md`. The pinned SHA does not move.

Rust:

| File | Change |
|---|---|
| `reading/preview.rs` (new) | `QLPreviewPanel` controller, events, fallback |
| `reading/export.rs` (new) | `materialize`, quarantine xattr, risky-type list, cache sweep |
| `reading/mod.rs` | `file_preview`, `file_preview_close`, `file_open(confirmed)`, `file_save(ids, mode)`, cancel tokens, offline check; `quicklook` removed |
| `reading/files.rs` | collision-free save names |
| `compose/attach.rs` | size check; clear unreferenced `contentId`; deferred copy for fetching files |
| `compose/quote.rs` | forward keeps referenced `cid:` images |
| `compose/mod.rs` | attachment `state`/`inline`; `earlierFiles`; `draft_add_thread_files`; background fetch task; `draft:attachments` |
| `compose/send.rs` | pre-flight file and size checks, plain errors |
| `settings/registry.rs` | `attachments.saveFolder`, `attachments.quickLook` |
| `Cargo.toml` | `objc2-quick-look-ui`; (P2) `tauri-plugin-drag` |

UI: `ThreadView.tsx`, `ReadingParts.tsx`, `thread.css`, `Composer.tsx`, `recovery.ts`,
`attachments.ts`, `sendController.ts`, `keys.ts`, `readingCommands.ts`, new `lib/fileKind.ts`,
new `lib/fileStore.ts`, `mock.ts`, the menu definition.

`DraftAttachment` gains `state: "ready" | "fetching" | "error"`, `inline: boolean`, `error?: string`.

### 3.10 Finding files (P3)

Needs an index, because the engine's `File` table has no message, thread or date columns and its
search never sees file names.

- App DB table `attachment_index(file_id, account_id, message_id, thread_id, filename, ext, kind,
  size, date, from_email)`, built from the `files` array of Message deltas, with a one-time
  read-only backfill over the mail DB. Body images referenced by the body are left out, which also
  fixes the false paperclip on newsletters.
- Search: `filename:inv-2231`, `has:pdf`, `has:spreadsheet`, `has:image`, `has:document`; plain
  words also match file names. Works the same on both accounts because it is local.
- List row tooltip on the paperclip: the file names.
- The Files view (ROADMAP L1) is unblocked by this index but stays "when he asks". Its planned
  `G F` is now Focus mode; it would need another key.

### 3.11 Not now, and why

- **Built-in preview**: §3.1.
- **`winmail.dat`, forwarded `.eml` with headers**: real but rare; each needs a parser. Revisit if
  the owner meets them on the Microsoft account.
- **AI `[attach: what]` opening the picker**: wait until the mention check (P2) shows how often it matters.
- **Files over 25 MB** (Graph upload sessions, share links): no evidence of need.
- **Duplicate-attach guard, wider content-type table**: cosmetic; the type table grows with `fileKind`.

## 4. Speed

No network on any key path: preview, open and save act on local files; a file that isn't local
shows `Downloading…` within 120 ms and the key returns at once.

New budgets in `bench/budgets.json` (CI runners are 2 to 3 times slower than the dev Mac, so each
ceiling is about 3 times the expected number; record the measured value in the `why`):

| Budget | Stat | Max | Covers |
|---|---|---|---|
| `reading.preview_prepare` | p95 | 15 ms | resolve + materialize 10 files (clones) for the panel |
| `reading.export.materialize` | p95 | 5 ms | one 10 MB file, warm |
| `compose.draft_create.forward` | p50 | 30 ms | forward with 5 attachments, 10 MB total |
| `ui.attachment_cursor` (bench/ui) | p95 | 16 ms | `A` / `→` to the focus ring painted, 20-message thread |
| `reading.preview_show` | p95 | 80 ms, report only | panel on screen, measured in the app (`--app`) |

## 5. Tests

**Mock** (`src/lib/mock.ts`), so CI can see what was invisible:

- `file_preview` records `{ items, index }` in `window.__mock.previews` and renders a stub panel
  `[data-mock-preview]` with the file name and "n of m". The stub handles `←` `→` `Space` `Esc`
  and emits `preview:current` / `preview:closed` like the real panel.
- `draft_create` for a forward returns the source message's files; `?fwd=pending` returns them as
  `fetching` then resolves; `?fwd=fail` fails them; `?fwd=earlier` puts the files on message 1.
- `file_open` records ids and returns `needsConfirm` for `.command`; `file_save` records ids and mode.

**E2E** (`tests/e2e-shortcuts`, Chromium and WebKit, every wait through `app.until`):

- New contexts in `annotations.mjs`: `attachments` (a chip focused in a conversation with files on
  two messages), `preview` (stub panel open), `composer-attachments` (a composer chip focused).
- Cases: Space with the target on screen previews file 1 and focuses it; `→` then Space previews
  file 2 (the owner's case); the eye on file 2 then Space closes file 2 and does not open file 1;
  Space with the strip off screen pages down, then previews once it is on screen; `⇧Space` pages
  up; `A` from a message without files lands on the nearest, expands a collapsed message, wraps;
  `←` `→` cross messages; with answer chips on screen the arrows move answer chips until `A`;
  panel arrows move the cursor behind it; Space/Esc close and focus stays; `Enter` opens,
  `.command` asks and Esc cancels; `⌘S` one file, `⌘S` whole message, `⇧⌘S` conversation; leaving
  the conversation cancels a pending preview; held Space never opens twice.
- Composer cases: `F` shows the forwarded chips; Backspace removes one and it is not sent; body
  image is not a chip; `fetching` holds the send and releases it; failed chip asks at `⌘↵`;
  earlier-files chip adds on Enter; over-limit refuses; `⇧⌘A` calls the picker; `⌥⌘A`, `←` `→`,
  Space, Esc on chips.
- Inert cells: every new key in `typing`, `palette`, `settings`, `confirm-dialog`, `find`.
- Regenerate `inventory.json` (`node tests/e2e-shortcuts/inventory.mjs`) and fix the wrong
  "else newest" note on `attachment.quicklook`.

**Vitest**: Space-target rule (focused, on screen, off screen); cursor order across messages;
middle truncation; `fileKind`; `listedFiles` (ics, oversized body image, body not loaded);
composer adopts attachments on create and merges; inline rule by body reference; send checks;
mention detector ignores quote and signature.

**Rust**: quarantine xattr and read-only bit on the copy; materialize reuse and sweep; risky-type
list incl. the executable bit; save-name collisions; forward keeps referenced `cid:` and clears
unreferenced ones; size check on forward and send; fetching file completes into an owned copy;
pre-flight error text; `draft_add_thread_files` dedupes by name. The mail DB stays read-only in
every test.

**By hand, once, in the installed app**: the panel over the Tauri window on both displays,
focus returning to the conversation, an `.xlsx`, a `.pdf`, a `.heic`, a not-downloaded file, and
a forward to the owner's own second account.

## 6. CHANGELOG wording (`## Unreleased`)

### New
- Press `A` in a conversation to jump to its attachments, then `←` and `→` to move between them. The one that Space will preview is marked.
- Quick Look now shows every attachment in the conversation: use the arrow keys in the preview to step through them.
- `⌘S` saves the attachment you're on, and `⇧⌘S` saves every attachment in the conversation, straight to Downloads. You can pick another folder in Settings.
- In the composer, `⇧⌘A` attaches a file, and you can preview an attachment with Space before you send it.
- When you forward a message whose files are earlier in the conversation, the composer offers to add them.

### Improved
- A forward now shows the attachments it carries, and you can remove any of them before sending.
- Pictures inside a forwarded message stay where they were in the text.
- Space scrolls a long message again, and previews the attachment once it is on screen.
- Attachment names keep their ending, so `…_A.pdf` and `…_B.pdf` are easy to tell apart, and each type has its own icon.
- Messages that are folded away show a paperclip when they have attachments.
- Attachments open as a copy, so an edit never changes the original in your mail.
- Peregrine asks before opening an attachment that is a program.
- Downloading attachments show progress wherever you started them, and say so at once when you're offline.

### Fixed
- Space always previewed the first attachment, even after you had picked another.
- Forwarding a message that hadn't finished downloading could send it without its attachments, or fail after you pressed Send.
- A forward could go over the size limit and fail only after sending.
- A message could be sent without a file that had failed to attach, with no warning.

### Under the hood
- Quick Look uses the system preview panel inside Peregrine, which opens faster than before and adds nothing to the app's size.

## 7. Implementation status (P1, branch `attachments`)

Built:

- **Forward** (§3.5): chips adopted on create and removable; body images stay inline (renamed to
  the editor's own `<hash>@peregrine.inline` parts, so the editor shows them and deleting one takes
  it out of the draft); unreferenced `cid` parts become normal attachments; dangling `cid:`
  references are dropped from the quote. Originals not on disk are `fetching` chips
  (`Downloading…`), the engine is asked (`need-bodies`), the composer calls `draft_refresh_files`
  every 1.5 s and gives up after 90 s (chip: `Couldn't download — Retry`). A forward of a
  message whose body isn't downloaded (`sourcePending`) gets its files when the body arrives, and
  its quote: the snippet quote's words are kept at creation (`pending_quote_text`); if the quote
  block still says exactly that, `draft_refresh_files` swaps in the full original (body images
  inline, through `forward_inline`) and bumps `quoteRev`, and the composer swaps only its quote
  block (typing elsewhere stays; the poll flushes autosave first, so the backend compares against
  the latest body). An edited quote is kept, every file (body images too) joins as a chip, and
  `quotePreview` makes send ask twice. The poll re-asks the engine every 20 s (`ask`), and a
  pending original gives up after 90 s like a chip (note with Retry, two-step `⌘↵`). Engine files
  are copied only once complete (`engine_file_settled`: the File row's size, or non-empty and
  untouched for a second). Forwarded body images are capped (4 MB each, 10 MB in all; the rest go
  as files). `cid:` references match whole ids. `+ N from earlier
  messages` chip and `draft_add_thread_files` (a file is the same file by name and size; an image
  with a Content-ID counts as a file unless its own message's body shows it). Send holds:
  uploading, fetching, pending original (two-step `⌘↵`), over 25 MB counting inline body images
  (refused, same sentence in the strip), failed files (two-step `⌘↵`, the failed ones are detached
  first), preview quote (two-step `⌘↵`). `draft_send` pre-flight: every file on disk and the total
  within 25,000,000 bytes, in plain words. The UI limit is the same 25,000,000.
- **Reading** (§3.2, §3.3): attachment cursor as real focus, `A`, `←` `→` (answer chips decline
  while an attachment chip has focus), the Space rule with the on-screen check, `⇧Space`, Enter on
  a chip opens, `⌘S` / `⇧⌘S` / palette "Save attachment as…" and "Open attachment", File menu
  items, the Space keycap on exactly one chip, middle truncation, seven type icons
  (`lib/fileKind.ts`, `FileIcon.tsx`), plain tooltips, hover Quick Look and Save (⌥-click: Save
  as…), strip footer with Save all, collapsed-message paperclip, one file state store
  (`fileStore.ts`) fed by `file:progress`, pending previews cancelled when the conversation
  changes, offline answered at once from the account's sync state. `.ics` hidden next to an
  invitation card; image parts with a Content-ID not listed until the body has loaded.
- **Safe opening** (§3.4): `reading/export.rs` (`materialize`, quarantine, read-only, collision-free
  save, program list incl. the executable bit and macro Office types, 7-day sweep at launch and
  daily; account removal deletes the account's cached copies by file id); `file_open(confirmed)`
  asks for programs with Cancel as the default. The save folder must be absolute, `~` or `~/…`.
- **Composer keys** (§3.6): `⇧⌘A`, `⌥⌘A`, chip `←` `→` Space `⌫` Esc, chips are the `⌥Tab` stops.
- **Settings**: `attachments.saveFolder` (Settings → General, text field, `~/` allowed);
  `attachments.quickLook` (Settings → General switch, default on; off opens attachments in their app).
- **Tests**: Rust (export, forward inline / pending / fetching / size / earlier files), vitest
  (`attachments.test.ts`), e2e `cases/attachments.mjs` in both engines; mock Quick Look stub.
- **Bench**: `reading.export.materialize`, `reading.preview_prepare`,
  `compose.draft_create.forward`, `ui.attachment_cursor` (post-paint, so 50 ms, not 16).

Not done in this pass:

- **Native `QLPreviewPanel`** (§3.1): built on `native-quicklook` (see §3.1). Checked with the
  debug self-test in a fixture dev build (30 s 1080p H.264 clip, 30 s AAC file, 7-page PDF,
  4032×3024 JPEG, 2400×1600 PNG): `←` `→` with wrap, KVO-only moves, a new set while up, Space,
  Esc, the toggle, one item, window hidden, ⌘H, deactivation, close; events and the "showing"
  mirror; video and audio open in their app; every display bundle in `QuickLookUIService`, none in
  Peregrine; no crash report. **Not yet checked with the screen unlocked**: the run on 6 Dec was
  made while the Mac was locked, so the app could not become active, the panel was never on
  screen, posted keys did not reach it and its close animation did not finish (it reported
  visible after `orderOut:`). Still to do by hand in the installed app: Space from a chip with the
  app frontmost, the preview content drawn, focus back on the conversation, the panel's own
  arrows and grid, both displays (§5).
- Clicking a body image opens it in Quick Look (§3.3 "Body images"): not built.
- Patch 0004's own wording: unchanged. The text is upstream context in the patch, not ours, and the
  `draft_send` pre-flight now refuses before the engine could say it.
- The cloud-off icon on a chip for an offline, not-downloaded file (needs a per-file "on disk"
  flag in `FileRef`): offline is reported by toast when the action runs.
- P2 / P3 items (§2 rows 17–20, 22) as planned.
