# Shortcut end-to-end suite

Every shortcut, in every context, pressed as real key events against the production UI
build running on the in-browser mock (`src/lib/mock.ts`), in headless WebKit and Chromium.

WebKit is the engine the app runs in (WKWebView), and it differs from Chromium in ways that
break real features: it never runs listeners on a script-less sandboxed frame (message bodies),
so link clicks and keys after a click into a message only worked in Chromium until the suite ran
in WebKit too. Every case runs in both engines; with `--coverage` each engine must cover the
whole inventory on its own.

```bash
pnpm e2e:shortcuts                                   # inventory check + all cases
node tests/e2e-shortcuts/run.mjs --grep triage       # some cases ("file › name" substring)
node tests/e2e-shortcuts/run.mjs --coverage          # + inventory cells covered per group
node tests/e2e-shortcuts/run.mjs --headed --jobs 1   # watch it
node tests/e2e-shortcuts/run.mjs --browser webkit    # one engine (webkit | chromium | both, default both)
node tests/e2e-shortcuts/inventory.mjs               # regenerate inventory.json
```

Needs `bench/ui`'s playwright-core, Chromium and WebKit (`cd bench/ui && pnpm install
--ignore-workspace && node node_modules/playwright-core/cli.js install chromium-headless-shell
webkit`). The UI is rebuilt into `build/e2e-dist` when `src/` is newer (`--build` forces it).
Failures leave a screenshot and a JSON state dump in `build/e2e-shortcuts/<engine>/`.

Engine differences the harness deals with (not app behaviour):
- Pages load with `location.replace` (`app.goto`): the app is the webview's only document, but
  Playwright's WebKit goes back on ⌫ when there is history (WKWebView does not).
- `app.drag(from, to)` for mouse drags: Playwright's Chromium `mouse.move` with a button held
  never returns over a script-less sandboxed frame, so Chromium drags go through raw CDP input.
- Playwright's WebKit loads a ⌘-click window outside request routing, so a link to a host that
  does not resolve never commits there; the ⌘/middle-click case points its link at the test server.
- The clipboard is read off the `copy` event, never the system clipboard.
- Playwright's WebKit stops loading pages after 63 contexts in one browser (the 64th never
  commits a navigation, even for a one-line page), so `run.mjs` relaunches the browser every 48
  contexts (each test is a fresh context).
- One ⌘Z undoes one step (`oneUndoStepPerKey` in `lib/harness.mjs`): Playwright's WebKit injects keys
  outside the event loop, so its undo manager often never closes a group and one ⌘Z undoes
  every edit since (typing in two places included); a WKWebView driven by real key events, like
  the app, undoes one. In WebKit the harness cancels every unapplied step after the first of a
  key press, so a case sees what the app shows.

## Files

- `inventory.json` — generated: each command (id, title, default keys, the files that define
  and handle it with the handlers' enable conditions; files only, no line numbers, so an edit
  above a handler never makes `--check` fail or parallel branches conflict), where it must work, where it must do nothing, the
  effect to observe, and its test group; plus component-local keys and rebinding.
- `annotations.mjs` — the hand-written half (contexts, effects, groups). The generator fails
  when a command has no entry, an entry is stale, or a local key's source text moved.
- `lib/harness.mjs` — `test()`, the `App` driver and the state probe.
- `cases/*.mjs` — the tests. One file per group: `navigation`, `triage`, `compose`,
  `ai-search-palette`, `reading-and-misc`; plus `compose-safety` (compose group: keys typed while
  writing never send, discard, re-address or triage by accident: the late-send prompt, ⌘↵ after
  editing a scheduled send, key repeat on confirmations, Tab in the body, typed vs suggested
  addresses, ⌘⇧⌫ undo, focus after a popover or a click on composer chrome), `held-keys-and-ime`
  (a held key acts once, only moving keys repeat; an input method's ↵ / Esc only confirm or cancel
  its candidate, in every field and picker; keys typed while a list or the palette is still
  loading), `recipients` (compose group: chips dragged and moved between To / Cc / Bcc, the chip
  menu and keys, ⌘Z, autocomplete recency), `find-in-conversation` (⌘F: find bar, matches in
  collapsed / quoted text, highlights in the frames' registries, ⌘G, typing and IME safety;
  `?findthread=1`), `focus` (focus mode and Think later: G F, the decisions, Z, the end card, T / ⌥T
  in every context, the pile view G L; `?pile=N` parks N at start), `message-nav` (⌥↑/⌥↓, ⌘↑/⌘↓, O, ⇧O between the messages of a conversation, on
the same long fixture), `release-integration` (0.2.11's seams: chip moves, Remind and the AI card in one
  composer; ⌘F over a translation; the Edit / View menu intents over ⌘F and Reminders; the late-send
  prompt against ⌘N, mailto: and Reply intents; Edit › Find… while writing), `smoke` and `message-body` (links in a message,
  ⌘/middle-click, keys after a click into the body, drag-select + ⌘C, ⌘C in a field or after a click elsewhere, links Peregrine draws).

## Writing a case

```js
import { test, assert } from "../lib/harness.mjs";

test("S stars the cursor row; S again unstars", { covers: ["triage.star@list"] }, async (app) => {
  await app.press("s");
  await app.until((s) => s.rows[0].starred, "row 0 starred");
  await app.press("s");
  await app.until((s) => !s.rows[0].starred, "row 0 unstarred");
});
```

- `app.engine` is `"webkit"` or `"chromium"`; a case should pass in both without branching on it.
- Each test gets a fresh browser context and page, loaded at
  `?threads=300&newmail=0&splits=0&ai=configured&aifail=0&reject=0` with the list focused
  (`reject=0`: the mock's random 5% server rejections are off; failure-path tests turn them on).
  `opts.query` overrides knobs (`{ splits: null }` turns splits back on, `{ ai: null }` = no
  AI key, `latesend: "1"`, `aistatusdelay: "1500"`, … see the top of `src/lib/mock.ts` and the
  `install*Mock` files). `opts.init` runs in the page before load (seed `localStorage`).
  `opts.load: { ready: "<selector>" }` waits for something other than list rows.
- The page clock starts at Wednesday 2 Dec 2026, 10:00 UTC, in the UTC time zone, and runs
  from there, so When-picker presets and due buckets are the same on every run (a weekend
  evening, a UTC CI runner). `opts.clock: "<ISO time>"` starts elsewhere; `clock: null` uses
  the real clock.
- `app.press("g i", "shift+s", "mod+k", "#")` — keymap syntax; `mod` is ⌘.
- `app.state()` — `title`, `rows[]` (`id`, `subject`, `unread`, `starred`, `muted`,
  `checked`, `selected`), `cursor`, `thread` (`id`, `subject`), `openFlags` (the open conversation's `headerStar`,
  plus its row's `unread` / `starred` / `muted` when the row is rendered, else null), `dialogs[]` (aria-labels:
  "Command palette", "Keyboard shortcuts", "Settings", "Move or label", "Ask your inbox", …),
  `composer` (`title`, `focused`), `aiBar` ("phase:mode"), `summary` (card state), `search`
  (`value`, `focused`), `toasts[]`, `chordHint`, `split`, `settingsSection`, `selectedCount`,
  `focus`, `focusMode` (focus mode's bar: `left`, `skipped`, `chips`, `end`, `loading`,
  `endText`, `keys`; null outside it), `pile` (Think later as the UI holds it: `id`, `parked`,
  `resurfaceAt`) and `pileCount` (the sidebar's count).
- `app.until(pred, what)` polls until true; `app.unchanged(act, pick, what)` proves a key
  did nothing. Prefer observable state over timing.
- `covers: ["<id>@<context>"]` ties the test to inventory cells. `--coverage` on a full run
  (CI) fails when any inventory cell has no passing test, so a new command, context or local
  key in `annotations.mjs` needs a case before it can merge.
- Rows carry `data-thread-id` (`.tl [role=option][data-thread-id]`); the open conversation is
  `article.tv[data-thread-id]`.

**macOS Keyboard navigation.** WebKit only moves Tab focus to buttons and links when macOS "Keyboard navigation" is on (`AppleKeyboardUIMode` = 2; System Settings → Keyboard). The owner's Mac has it on, and CI turns it on before the WebKit run; the Tab-to-button cases fail with it off.
