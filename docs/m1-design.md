# M1 design: read-only client

Exit test (PRD §11): both inboxes readable in one unified list; new mail appears
within seconds without a refresh. Scope: Tauri shell, engine supervisor,
onboarding + OAuth, unified thread list, thread view, live updates, design tokens.

This file is the contract between workstreams. Change it first, then the code.

## Layout

```
src-tauri/src/
  lib.rs          app wiring, command registration            (lead)
  paths.rs        app-support dirs, engine binary resolution  (lead)
  state.rs        AppState shared by commands                 (lead)
  types.rs        serde types crossing the bridge             (lead; additive edits ok)
  keychain.rs     macOS Keychain get/set/delete               (W1)
  accounts/       account store (non-secret), engine account JSON builder   (W1)
  engine/         supervisor, stdin packets, stdout delta parser, events    (W1)
  oauth/          Google + Microsoft PKCE loopback sign-in                  (W2)
  db/             read-only queries over edgehill.db, HTML sanitising       (W3)
src/
  lib/api.ts      typed invoke/listen wrappers (mirrors types.rs)   (lead; additive)
  lib/mock.ts     in-browser mock backend when not inside Tauri     (W4)
  styles/         design tokens + base styles                       (W4)
  app/, features/ shell, sidebar, thread list, thread view          (W4)
  features/onboarding/   first-run + add-account screens            (W2)
tools/fixtures/   synthetic mailbox generator (edgehill.db)         (W3)
```

New dependencies: `cargo add` / `pnpm add` (never hand-edit the manifests
concurrently).

## Runtime paths

- Support dir: `~/Library/Application Support/Peregrine/` (override `PEREGRINE_HOME`).
- Engine config dir (`CONFIG_DIR_PATH`, holds the one shared `edgehill.db` and
  `mailsync-<id>.log`): `<support>/engine/`.
- Account store (non-secret): `<support>/accounts.json`. OAuth client config
  (client ids, tenant): `<support>/oauth-clients.json`. Secrets (refresh
  tokens, Google client secret): Keychain service `com.peregrine.app`.
- Engine binary: `PEREGRINE_ENGINE` env, else `<repo>/build/engine/mailsync`
  in debug builds, else `Contents/Resources/engine/mailsync` in the bundle.
  Spawned by absolute path; `ICU_TIMEZONE_FILES_DIR` set to its sibling
  `icu-tzdata/`.
- `PEREGRINE_NO_ENGINE=1`: don't spawn engines (UI dev against a synthetic DB).

## Engine supervisor (W1) — rules from docs/engine-protocol.md

- On app start: `mailsync --mode migrate` once, wait for success, then one
  `--mode sync` per account. Never migrate on a per-account restart.
- Account JSON then `null` identity as the first two stdin lines (never argv).
  Env: `CONFIG_DIR_PATH`, `IDENTITY_SERVER=disabled`, `BODY_SYNC_MAX_AGE_DAYS` (from the
  setting `sync.bodyWindowDays`, default `all`; ACC-7),
  `GMAIL_CLIENT_ID/SECRET` (Google), `MS_OAUTH_TOKEN_URL` (tenant endpoint).
  `X_MAILER` is deliberately not set: engine patch 0006 then writes `X-Mailer: Peregrine` on
  sent mail, uploaded drafts and RSVP replies (`""` would omit the header).
  Account settings: `container_folder: "Peregrine"`.
- Engine pin: upstream `e735c44` + `patches/engine/0001-0015` (engine-protocol §0). Same CLI,
  env, stdin/stdout protocol and schema (v17) as the M0 pin `beea1db`.
- stdout: parse every line; `ProcessAccountSecretsUpdated` → Keychain first,
  never logged; `ProcessState` → account state; model deltas → coalesced
  `mail:changed` event (flush at most every 30 ms).
- Exit: classify by signal + last stderr exception (SIGABRT is the normal
  fatal path; `invalid_grant` / 401 / 403 → `needs-auth`, no restart).
  Otherwise restart with backoff 1 s → 2 → 5 → 10 → 30 → 60 s.
- Scrub tokens from anything logged. Send `wake-workers` on network-up/wake.
- Outgoing packets are built from typed structs only (wrong-typed fields
  abort the engine). Message-scoped tasks omit `threadIds`.

## Bridge contract

Types live in `src-tauri/src/types.rs` and `src/lib/api.ts` (keep in sync;
camelCase on the wire). Timestamps are unix seconds.

Commands:

| Command | Args | Returns | Owner |
|---|---|---|---|
| `accounts_list` | – | `AccountSummary[]` | W1 |
| `account_remove` | `accountId` | – (ACC-6: stops engine, `--mode reset`, deletes its app-DB rows, staged copies, attachment files, engine logs, Keychain item and record; see "Account removal (ACC-6)") | W1 |
| `oauth_config_get` | – | `OAuthConfig` (no secrets; `googleSecretSet: bool`) | W2 |
| `oauth_config_set` | `config: OAuthConfigInput` | – | W2 |
| `oauth_sign_in` | `provider: "google" \| "microsoft"` (`"imap"` → `invalid`), `accountId?` | `AccountSummary` (also starts its engine). With `accountId` (ACC-5 re-auth): the authorize URL carries `login_hint=<its email>` (Google `prompt=consent`, no chooser; Microsoft no `prompt`), and a sign-in that returns another mailbox fails with `oauth-wrong-account` ("Signed in as X, but this account is Y. Sign in with Y instead.") before anything is stored or restarted. `not-found` for an unknown id (also when the account was removed while the browser step was open), `invalid` for a provider mismatch | W2 (+W1 `accounts::add`) |
| `oauth_cancel` | – | – (cancels the sign-in in progress; its `oauth_sign_in` rejects with `oauth-cancelled`) | W2 |
| `imap_account_add` | `input: ImapAccountInput` `{email, displayName, server: ServerConfig, password}` | `AccountSummary` (also starts its engine) after `--mode test` passed; `invalid` / `imap-test-failed` carry `field`. ACC-9, see "IMAP/SMTP accounts" | W2 |
| `imap_password_update` | `accountId, password` | `AccountSummary`; checks the password with `--mode test`, then replaces the Keychain item and restarts sync (ACC-9 re-auth) | W2 |
| `mailboxes_list` | – | `Mailbox[]` (all accounts) | W3 |
| `threads_pages` | `view: View, offsets: u32[] (1..=16), limit, since: string \| null` | `ThreadPages {version, total, totalExact, pages: ThreadPage[] \| null}`: one page per offset, all from one snapshot; `pages: null` = unchanged since `since`. Replaced `threads_page` (removed). See "Thread list paging" | core |
| `bulk_select` | `view: View, skip: string[], skipHandles?: string[], cutoff?: number \| null` | `BulkSummary {handle, total, accounts: [{accountId, count, unread, starred}], newest}`. ACT-4 ⌘A: Rust keeps every thread of the view (list order) minus `skip`, minus every thread the selections `skipHandles` acted on (a pending bulk removal), minus threads with a sort timestamp above `cutoff` (the top of the list on screen; null when page 0 is not loaded). `newest` = newest timestamp in the selection (the overlay's predicate cutoff). See "Select all and bulk actions". | bulk |
| `bulk_queue` | `handle, skip: string[], templates: {task, filter: BulkFilter}[]` | `BulkQueued[] {id, parts, count, rejected: {id, error}[], held}` per template (`held`: some parts wait for the engine, B8). Each template (a task payload with `id` (no dots), `aid`, no target key) is expanded over the selection's threads of `aid` that pass `filter` and are not in `skip`, in chunks of ≤ 500 threads with task ids `id.0`, `id.1`, … (`parts` of them; 0 = nothing matched), then queued on the engine. `not-found` when the selection expired. | bulk |
| `bulk_rows` | `handle, skip: string[]` | `ThreadRow[]`, light (id, account, flags, `lastMessageAt` = sort timestamp, `categoryIds`): snooze and mute of a whole selection. | bulk |
| `bulk_drop` | `handle` | `bool`: forget a selection that ended unused (Esc, view change, a new ⌘A). | bulk |
| `bootstrap` | – | `Bootstrap {accounts, mailboxes, settings, splits, startView, page, limit, debugTimings, preparedMs}`: everything the first render needs in one call, page 0 of the start view included. See "Launch" | B4 |
| `thread_get` | `threadId, options?: {loadRemote?: string[], expandedOnly?: bool, expand?: string[]}` | `ThreadDetail`; with `expandedOnly` only the bodies the view opens expanded (unread, the last, `expand`) are rendered, the rest come back `bodyHtml: null, bodyDeferred: true`. See "Thread open: instant and stable" | W3, B5 |
| `bodies_request` | `messageIds` | – (supervisor sends `need-bodies`, re-sends until bodies arrive) | W1 |
| `engine_wake` | – | – | W1 |
| `tasks_queue` | `tasks: TaskPayload[]` | `TaskQueueResult[]` `{id, accountId, accepted, error: CmdError \| null, held}` in input order (see note; `held`: accepted but waiting for the engine, B8) | Tasks |

Events (Rust → UI):

- `mail:changed` `{ accountId, classes: string[], threadIds: string[], messageIds: string[] }`
- `account:state` `{ accountId, state, detail?, progress?, bodies? }` where state is
  `starting | syncing | idle | offline | needs-auth | error`; `progress` is header sync,
  `bodies` `{have, want, fraction}` the offline body download, separate from `state`
  (engine-protocol §4.4, patch 0016).
- `engine:sync-state` `{ accountId, state: "idle" | "syncing" | "offline" | "error", detail: string | null, at: number /* unix ms */ }`:
  what one account's engine is doing (from its worker-state deltas and process up/down/offline;
  emitted by the engine supervisor). Consumed by the sync indicator (`src/features/sync`), which
  falls back to `account:state` for an account until its first `engine:sync-state`.
- `task:update` `{ id, aid, accountId, __cls, status, error: TaskError|null, undoPlacements?, deleted? }`,
  one event per Task model in every engine Task delta (persist and unpersist), emitted as the
  line is read (not coalesced; every status transition arrives). Superset of overlay `TaskUpdate`.
- `search:base` (no payload, B9): a search keystroke was answered from the previous search base
  and the current one is now built; the open search session re-runs its query.

**Tasks note (`tasks_queue` / `task:update`, `src-tauri/src/engine/tasks.rs`).**
- Validation is a strict allowlist: `__cls` ∈ ChangeUnread/Starred/Folder/LabelsTask, and since M2
  SyncbackDraftTask / SendDraftTask / DestroyDraftTask (shapes: "Compose" below); envelope
  `id`, `aid` (non-empty strings), `status:"local"` (required), optional `v:0`, `metadata:[]`,
  `source:"peregrine"`, `canBeUndone`/`isUndo` (bool); unknown keys are rejected. Exactly one of
  `threadIds`/`messageIds` (non-empty string arrays; both present, even `threadIds: []`, is
  rejected); ChangeLabelsTask is thread-only and Label `role` must be a string; Folder `role`
  optional (written as `""`); folder/label `aid` must equal the task's; `sourceFolderIds` must
  not contain the destination; `restorePlacements` is `{msgId: [{folderId, bits 0..7}]}`. The
  task is rebuilt from typed structs (`protocol::Task`) and routed by `aid` to that account's
  stdin; while that engine is starting or restarting the task is held in memory and written,
  in order, after the handshake (engine-protocol §3.2), and its result says `held: true`.
  The overlay then keeps the change past its 120 s hard timeout (`Overlay.markHeld`): it is
  waiting, not lost, and stays in the sync indicator; its first Task delta restarts the clock,
  and a held task that fails later (the run ended for good) raises the usual failure notice,
  even when its patch had already timed out. Error codes: `invalid-task`,
  `engine-not-running` (no run for the account), `engines-disabled`. Nothing invalid
  is ever written. The browser mock implements `tasks_queue` (local → remote → complete, ~5% rejected; `?reject=0..1`, `__peregrineMock.rejectNext(n)`).
- `task:update` copies only id/class/status/error/undoPlacements (draft bodies and other task
  payload never cross); error strings pass through the account's scrubber. `unpersist` sets
  `deleted: true` (status `cancelled` if the delta had none). Unknown statuses are logged and
  skipped.
- Restart hold: each run tracks its `remote` tasks from Task deltas. `restart_account` waits
  before SIGTERM until none are remote: up to 10 min if one is a SendDraftTask, 30 s otherwise
  (remote non-send tasks re-run after restart anyway), then restarts with a warning. Crash
  restarts have nothing to hold (the process is gone); account removal and app quit don't wait.
  An exit while a SendDraftTask is remote is logged as "possibly interrupted" (the outbox
  should mark it so, §3.5).

`View`: `{ kind: "role", role: "inbox"|"starred"|"sent"|"drafts"|"all"|"trash"|"spam"|"snoozed" }`
(unified across accounts) or `{ kind: "mailbox", id }`.

### Command allow-list (PRD §7.5 SEC-7.5)

App commands go through Tauri's ACL, deny by default:

- `src-tauri/build.rs` declares an app manifest, `AppManifest::new().commands(COMMANDS)`, where
  `COMMANDS` lists every command in `generate_handler!` (`src/lib.rs`). tauri-build generates
  `allow-<cmd>` / `deny-<cmd>` (underscores → hyphens) into
  `src-tauri/permissions/autogenerated/` (committed; regenerated on build). Because the app
  now has an ACL manifest, the runtime rejects any app command that no capability grants to
  the calling window.
- `src-tauri/permissions/ui.toml` defines the set **`ui-commands`**: the `allow-*` of every
  command the UI invokes. Registered but **not granted** (no UI caller; denied to every
  webview): `follow_up_cancel`, `follow_ups_list`, `unsubscribe_info`.
- `src-tauri/capabilities/default.json` (window `main` only, local origin only) grants
  exactly: `ui-commands`; `core:event:default` (listen/unlisten/emit, which is also all the
  composer's drag-drop listener needs); `core:window:allow-start-dragging` and
  `core:window:allow-internal-toggle-maximize` (the `data-tauri-drag-region` title bar: drag
  and double-click zoom); `core:webview:allow-internal-toggle-devtools` (dev builds); and
  `opener:allow-open-url` scoped to `http://*`, `https://*`, `mailto:*` with the default
  handler only. `core:default` is gone: the webview cannot call Tauri's app, path, image,
  resources, menu, tray, or other window/webview commands (the UI imports only
  `@tauri-apps/api/{core,event,webview}` and `plugin-opener`). `opener:default` is gone: no
  `tel:`, no reveal-in-Finder or open-path from the webview (`settings_reveal_file` and
  `file_open` do that in Rust). No other window or remote URL gets any command. The dialog
  and notification plugins are used from Rust only and get no webview permission.
- Email HTML runs in the script-less sandboxed iframe (READ-2), so it cannot reach `invoke`.
- **Adding a command:** add it to `generate_handler!`, to `COMMANDS` in `build.rs`, and
  (if the UI calls it) its `allow-<name>` to `ui.toml`. `acl_guard` tests
  (`src-tauri/src/acl_guard.rs`, run by `cargo test --lib`) fail when these three drift, when
  a `call/invoke("<name>")` in `src/` (mocks and tests excluded) is not granted, when a
  not-granted command gains a UI caller, when a granted command has no UI caller, when
  `permissions/autogenerated/` has a stale or missing file (tauri-build never deletes one:
  remove the file by hand when a command goes), when the capability's permission list is
  anything but the exact list above, or when `src/` imports a `@tauri-apps/*` module that
  list does not cover (add its permission to the capability and to the guard).
  `runtime::granted_runs_ungranted_is_rejected` builds the app's real generated context on
  `tauri::test::MockRuntime` (dev-dependency feature `test`) with the opener plugin and
  checks that `accounts_list` runs from `main` and `plugin:event|listen` passes the ACL,
  while `follow_ups_list`, an unmanifested command, any command from a non-`main` window,
  and `plugin:{app,path,menu,tray,window,webview}` / opener `open_path` /
  `reveal_item_in_dir` calls are rejected by the ACL, and the opener scope refuses `tel:`,
  `file:`, other schemes and an `https:` URL with a named app.
- The browser mock (`src/lib/mock.ts`) has no ACL; nothing changes there.

## UI (W4)

- Unified inbox by default; account colour dot per row (ACC-3).
- Virtualised list, fixed row height, only visible rows + overscan in the DOM;
  page through `threads_pages` in 100-row pages, at most 4 held (PRD §7.3.3, see
  "Behaviour" below); requery the loaded pages on `mail:changed` in one call (no polling).
- Keys in M1: J/K, Enter, Esc, G then I/S/T/D/A (inbox, starred, sent,
  drafts, all). Full keymap and palette are M3.
- Thread view: messages collapsed except the last unread / last one; quoted
  text hidden behind a toggle; HTML in a sandboxed iframe (`sandbox` without
  `allow-scripts`, `srcdoc`, CSP meta `default-src 'none'; img-src data: cid:;
  style-src 'unsafe-inline'`); remote images blocked (READ-3 basic).
- Design tokens in `src/styles/tokens.css`: type scale, spacing, colour
  (light/dark via `prefers-color-scheme`), radius, motion (<120 ms).
- When not running inside Tauri, `api.ts` uses `mock.ts` so the UI runs in a
  plain browser for fast iteration.

## Performance notes

- Rust: one read-only rusqlite connection per query thread, statements cached
  (`prepare_cached`); `PRAGMA query_only=1`; list rows only cross the bridge.
- Unified list query uses `ThreadCategory` + `ThreadListCategoryIndex` (see
  engine-protocol §5.4); target < 10 ms per 200-row page on 100k threads.

### Launch (B4, P8, B10; `src-tauri/src/bootstrap.rs`, `src/lib/{boot,bootStart,lazy,launchMark,timings}.ts`)

- **One call.** `bootstrap` returns `{accounts, mailboxes, settings, splits, startView, page,
  limit, debugTimings, preparedMs}`. `startView` is the first split when splits are on (any
  split besides Other), else the inbox; `page` is that view's page 0 (100 rows) exactly as
  `threads_pages` returns it. The mail-DB part is read on the startup warm thread at the end of
  `setup` (`bootstrap::start`, then the Q1 warm), while the webview loads; the first call takes
  it (waiting up to 3 s), any later call reads fresh. Page 0 never waits on split membership:
  the start view comes from the split definitions (`SplitEngine::defs`, app DB only) and its
  page 0 from the B1 inbox head; the counted list (`splits.list`, membership) is read after
  it, and the reply waits at most 120 ms more for it, else `splits` carries the definitions
  with zero counts (the UI's 300 ms `splits_list` catch-up fills them in). Logs
  `bootstrap: prepared in … ms`, `bootstrap: split counts … ms` and `bootstrap: served in … ms
  (…; split counts included | not ready, definitions only)`, and the
  `bench: first threads_page served` marker.
- **UI.** `main.tsx` imports `lib/bootStart` first, so the call leaves before the app's modules
  evaluate (the Tauri API is a static import in `api.ts`). React mounts once the reply is in
  (at most 1 s, then the old per-command path) with everything seeded: AppDataProvider's
  accounts and mailboxes, the settings store (`seedSettings`: theme and shortcuts before the
  first paint), the split list (`seedSplits`: the first fetch is already the split, no
  inbox-then-split double fetch) and the list's page 0 (`useThreadPages` → `PageCache.replace`,
  handed over once, only to the start view). The first frame is real rows: no splash, no
  skeleton. 300 ms later one `threads_pages` refresh with `since` (normally "unchanged") and
  one `splits_list` catch up on anything that changed before the live listeners attached.
  No accounts: the onboarding chunk is loaded before the mount. Each seed step is guarded
  (`seedSafely`): one that throws falls back to that consumer's own fetch and the app still
  mounts. A reply that arrives after the 1 s wait still offers its page 0 for 3 s
  (`onLateBootPage`): the list takes it when it has not loaded that view yet, including when
  the fallback path switches from the inbox to the start split once the split list arrives.
  AppDataProvider keeps every `account:state` event seen while an `accounts_list` call is in
  flight and applies it over the reply (events and invoke replies are not ordered).
- **No last-session snapshot.** Painting the previous session's rows from the app DB was left
  out: it stores mail content a second time on disk, and on any launch after new mail the
  stale rows would be swapped for the real ones a few frames later (a visible jump), while the
  real page 0 is already read during webview load.
- **Code split (P8).** Settings, Onboarding / Add account, SplitEditor, AI ask and AI settings
  are `lazyPreload` components (`src/lib/lazy.tsx`): their chunks load one per idle slot
  after the first rows are painted (or the list settles empty; at once on the onboarding
  screen; 3 s at the latest), and once loaded they render directly (no Suspense frame), so
  opening them stays synchronous.
- **Real-app timings (B10).** With `PEREGRINE_DEBUG_TIMINGS=1` (set by `scripts/debug-app.sh`)
  the UI logs at debug, target `ui`, `timing: key=<key> paint_ms=…` (keydown → after the next
  paint; keys typed into fields are `(typing)`, never their text) and
  `timing: thread_open via=… head_ms=… body_ms=…` (input → the conversation header, then a
  message body frame, painted). Nothing about the mail is logged.
  `grep 'timing:' ~/Library/Logs/Peregrine/latest.log`.
- **Bench.** `src/lib/launchMark.ts` has one first-rows watcher per launch (`firstRows`):
  `painted` after the first frame showing real rows (rows that reach the DOM before the first
  frame are reported at that frame's paint), `empty` (the list's empty state), `noFrame` (rows
  in the DOM and no frame within 500 ms: window not on screen) or `gaveUp` (10 s). It also
  triggers the P8 preload. Only with the debug-timings flag does it log, and only `painted`
  logs `bench: first rows painted`; the others log different text. `bench/launch.py` sets
  the flag and times exec → that line as `app.launch_to_rows_ms` (gate ≤ 800 ms): the median
  of the runs that painted, None (a breach) unless more than half of them did; run 1 alone
  is `app.cold_launch_to_rows_ms` (report only).
  Memory is gated on `app.footprint_mb` ≤ 300 (physical footprint, app + WebKit processes);
  `app.rss_mb` is report-only (it counts the clean mmap of the mail DB).

## Identity (CMP-2/3/4/9/10)

Module `src-tauri/src/identity/` — pure functions, no DB or Tauri. Inputs are
`Identity {accountId, email, name, signatureHtml, isDefault}` (one per account
address **and one per alias**; aliases share the account's `accountId`) and
`ThreadMessage`, which deserialises from engine `Message` JSON (`aid`, `date`,
`from/to/cc/bcc`, `draft`) plus an optional `deliveredTo` the caller may fill from
raw headers (the engine does not store them). Mailspring keeps aliases as
strings in `Account.aliases` / `defaultAlias`; the engine ignores them
(engine-protocol: "Not read by the engine"), so Peregrine owns the identity list.

**Address matching** (`normalize_address`): trim, unwrap `Name <a@b>` and
`mailto:`, lower-case the whole address. `+tag` folding is **off** by default
(an account can own aliases that differ only by tag, and a tagged From may be
rejected); with it on, an exact match still beats a tag-stripped one. Dots are
folded only for consumer `gmail.com`/`googlemail.com`, never for Workspace
custom domains where `a.b@` and `ab@` can be different mailboxes.

**Replies — `pick_reply_from` (CMP-3).** Non-draft messages, latest first:
1. The latest message *not sent by the user* whose To/Cc/Bcc/Delivered-To
   names an identity → that identity. If one message names several (sent to
   both addresses), prefer the identity of the account holding that copy, then
   To > Cc > Bcc > Delivered-To. The user's own sends are skipped here, so a
   follow-up the owner sent from the other address (or cc'ing it) does not
   override "the latest message addressed to the user".
2. Else the From of the user's latest send in the thread (thread of own sends).
3. Else the holding account's default identity (its `isDefault`, else its first).
4. Else the global default, else the first identity.
To reply to an older message, pass the messages up to and including it.

**New mail — `pick_new_from` (CMP-4).** `DomainRules` maps domains (subdomains
included, never bare suffixes: `notmsinp.com` ≠ `msinp.com`) to an identity
email. Owner config: `msinp.com`, `msi.com.np` → the Microsoft 365 address; no
rule for anything else, so it falls to the default (Google) identity. Mixed
recipients: a rule identity is used **only if every recipient maps to the same
identity**; any external recipient, or recipients mapping to different
identities, → default identity. Why: the "internal" identity is a promise that
the mail stays inside the organisation; once an outsider is on the message the
general-purpose identity is the expected face, and choosing it is never
surprising to internal recipients (who know both addresses). Majority or
first-recipient rules flip From as recipients are reordered, and can expose the
internal mailbox to outsiders. Empty or invalid recipients are ignored; nothing
typed yet → default. A rule naming a missing identity → default. The UI should
re-run this as recipients change only until the user touches From manually.
`Reason` says why (e.g. `externalRecipients: [..]`) for a hint next to From.

**Mismatch — `from_mismatch_warning` (CMP-10).** The thread's address is the
same evidence CMP-3 uses (steps 1–2). Warn when the chosen From differs from it
(case-insensitive). No evidence (list mail, new thread) → no warning, so the
CMP-3 default never warns; only a manual switch does.

**Switcher — `switcher_order` (CMP-2):** default first, then configured order,
duplicate account+address dropped.

**Signatures (CMP-9).** The signature is wrapped as
`<div data-peregrine-signature="<identity email>">…</div>`. `apply_signature`
removes every such wrapper (balanced `<div>` matching, case-insensitive) and
inserts the new identity's block where the old one was; with none, just before
the quoted text (`data-peregrine-quote`, `gmail_quote`, `divRplyFwdMsg`,
`moz-cite-prefix`, `<blockquote>`), else at the end. An identity without a
signature just removes the old one. Edits the user made inside the wrapper are
replaced on switch; text outside it is never touched. A wrapper with no
matching `</div>` is left alone rather than risk deleting quoted text.
The signature an identity brings comes from the signature library (below): its default for new
emails in a new draft, its default for replies and forwards in a reply / reply all / forward
(`compose::signed_identity`, also on every From switch, keeping the draft's kind).

## Signature library

Saved signatures shared by every identity (owner request: one signature pulled from Gmail
must be usable for Microsoft 365 too). App DB (migration 5):

- `signatures(id, name, html, source, created_at, updated_at)`; `source` = `manual` or
  `gmail:<lowercased send-as address>`. HTML is cleaned with the signature policy
  (`settings::clean_signature`) on every write; 100 KB max.
- `identities.sig_new`: NULL = never chosen (none; a Gmail import may assign one), `''` = none
  by choice, else a signature id. `identities.sig_reply`: NULL = same as new emails, `''` = none,
  else a signature id. `identities.signature_html` is no longer read.
- Migration: every non-empty identity signature became an entry named after the address
  (identical HTML shares one entry, named after the first address), assigned for new emails
  with replies following.
- Reads: `identity_list` / `identity_get` resolve both defaults in the same query (two LEFT
  JOINs on the primary key), so compose's `identities()` (draft create, From switch) costs
  what it did. `Identity` / `SendIdentity` carry `signatureHtml` (new emails),
  `replySignatureHtml`, `signatureId`, `replySignatureId`, `replySameAsNew`.
- Delete: identities using the entry get `''` (none by choice, so no import reassigns them).
- Account removal leaves the library alone (entries may be in use by other identities).

Gmail import (`gmailsig::apply`): per send-as address with an identity (an existing one, or a
verified address that becomes an alias) and a non-empty signature: the `gmail:<address>` entry
named "Gmail · <address>" is created, or a manual entry with exactly the same HTML (e.g. from
migration 5) is adopted (source set, renamed when it was named after the address). An address
whose import record predates the library (`library: false`) first adopts the manual entry
migration 5 made from that import (the identity's own entry, else any manual entry, whose HTML
hash equals the record's), keeping the record's hash, so the rules below update it to Gmail's
current signature like before the upgrade; one edited here since has another hash and is kept
(Gmail's is added beside it, unassigned). Overwrite
rules on the entry: the import record (`gmailSignatureImport:<accountId>`, per address, now
with `library: true`) holds the hash as last imported; an automatic import replaces only an
entry still equal to it, else keeps it and reports `gmailDiffers`; "Refresh from Gmail" with
`overwrite` replaces it (the UI confirms first). A record with `library: true` and no entry
left = deleted here: not re-created. A Gmail signature cleared in Gmail leaves the saved entry
alone. The entry is assigned (`identity_assign_if_unset`) only when the identity's `sig_new`
is NULL. `ImportStatus.updated` counts entries added or replaced.

Composer, one email only: ⌥⌘S (`composer.signature`, palette "Change signature…") opens
`SignaturePicker.tsx` (No signature first, then the library; ↑/↓ ⌃N/⌃P, ↵, Esc; the list comes
from `settings/signatureCache.ts`, read 400 ms after the composer opens and refreshed behind
the cached list when the picker opens). `signatureSwap.ts` replaces only the inside of the
`data-peregrine-signature` wrapper with one `execCommand("insertHTML")`, or empties it with one
`delete` for No signature, so ⌘Z restores the previous signature and the user's text, caret
and the quote are untouched. Deleting or replacing the wrapper itself, or inserting a new block,
makes Chromium and WebKit merge it with its neighbour (the reply attribution line, the forward
header, a paragraph below), hence the contents-only form. An emptied wrapper carries
`data-peregrine-signature-empty`: hidden (composer.css) and left out of `getHtml`, so drafts and
sent mail never carry it. With no wrapper an empty one is placed where `applySignature` would
put it, then filled; when ⌘Z / redo leaves a wrapper empty, the editor's input handler
(`syncSignature`) hides it again and moves the caret out of it. After a pick, focus returns to
the field the picker was opened from, else to the body at the caret it had (the end of the
user's text when there was none: the footer button and the palette in WebKit). The picker's
check mark comes from the body (`signatureInEditor`: text and image count against the library),
so it is right after ⌘Z and in a reopened draft. The body then
autosaves like any edit: the core's inline pass turns the new signature's pasted images into
`cid:` parts and drops the old one's. A later From switch puts that address's default back.

Settings → Identities: "Saved signatures" group (`SignatureLibrary.tsx`: preview, source,
"Default for …", Edit with the rich editor and the 50 KB warning, Rename, Duplicate, Delete
with a confirmation listing the addresses when in use), and in every identity card "New
emails" (No signature / entries / New signature…) and "Replies & forwards" (Same as new emails
/ No signature / entries / New signature…). "New signature…" creates an empty entry named
after the address, assigns it and opens it in the editor. The reply picker changes only
`sig_reply` (`keepNew`), so a never-chosen new-email default stays NULL for a Gmail import.

## App DB (`src-tauri/src/appdb/`)

App-owned SQLite at `<support>/peregrine.db` (PRD §7.4). Pure storage and
state logic; it never calls the engine. `AppDb::open_default()` once at
startup, before any engine spawns; share it as `Arc<AppDb>`.

- One writer connection behind a mutex; every mutation is one `IMMEDIATE`
  transaction that re-reads the row it changes. One read-only
  (`query_only`) connection for queries. WAL, `synchronous=FULL`,
  `foreign_keys=ON`, 5 s busy timeout.
- Migrations: append-only list in `migrations.rs`, tracked by
  `PRAGMA user_version`, one transaction per step. A DB newer than the build
  is refused (`SchemaTooNew`).
- Times are unix seconds, passed in by the caller (`now`) for testability.
- Tables: `outbox`, `undo_history` (ring of `UNDO_CAPACITY` = 100),
  `snoozes` (one active per account+thread; active → woken | cancelled),
  `follow_ups` (one active per account+thread; active → fired | cancelled |
  replied), `identities` (one default per account), `from_rules`
  (recipient domain → identity; parent-domain fallback; cascade on identity
  delete), `splits` (ordered, rules as opaque JSON, M4), `ai_cache` (finished
  AI output, PRD §7.4; see "AI cache" under AI), `settings` (key →
  JSON).

### Outbox state machine (engine-protocol §3.5, m0-findings Decision 6)

```
create ─► held (undo window) ─┐
       ├► scheduled (later) ──┼─ release ─► queued ─ mark_sending(taskId) ─► sending
       └► queued ◄────────────┘
sending ─► confirm-pending   task complete, no error; or engine/app died while remote
sending ─► failed            task complete + error
sending ─► sent              hMsgId already seen in Sent
confirm-pending ─► sent | unknown (not in Sent in time) | failed (late error)
unknown ─► sent (found later)
failed | unknown ─► queued   user retry only (duplicate warning for unknown)
```

Anything else returns `IllegalTransition`. `outbox_cancel` deletes a row only
in held | scheduled | queued | failed | unknown.

Scheduler/supervisor contract:
- Record the send (`outbox_create`) before anything goes to the engine.
- `outbox_mark_sending(id, taskId)` commits **before** the `queue-task`
  packet is written. A crash between the two is recovered as
  confirm-pending → unknown, never as a silent resend.
- `AppDb::open` runs `outbox_recover_after_restart`: every `sending` row
  becomes `confirm-pending` with `interrupted = true`. Supervisor calls
  `outbox_engine_exited(accountId)` when an engine dies while sends are
  remote. Nothing is ever requeued automatically; a retry clears the old
  task id and needs a fresh one.
- Correlate Task deltas with `outbox_by_task_id`, Sent messages with
  `outbox_by_header_message_id`. Keep `attachments` until `sent`.
- `due_items(now)` → `{ sendsToRelease, sendsReady, snoozes, followUps }`;
  `next_due_at()` gives the earliest pending time for arming the timer.

## W2 notes (OAuth + onboarding)

**Rust (`src-tauri/src/oauth/`).** `pkce` (S256, 32-byte verifier/state, constant-time
compare), `providers` (endpoints, scope sets, authorize URLs, scope checks, error hints),
`loopback` (redirect receiver), `flow` (exchange, profile, Microsoft consent check), `config`
(`oauth-clients.json`), `commands`. Scope sets, endpoints, URL parameters and checks mirror
`tools/m0/m0common.py` / `tools/m0/oauth.py` exactly; change them together.

- **Scopes.** Google: `openid email profile https://mail.google.com/ …/auth/contacts
  …/auth/calendar`, `access_type=offline`, `prompt=select_account consent`. Microsoft
  authorize: base + contacts/calendars + `outlook.office.com/IMAP.AccessAsUser.All` +
  `outlook.office.com/SMTP.Send` + `Mail.ReadWrite Mail.Send`, `response_mode=query`,
  `prompt=select_account`; the code exchange drops the outlook.office.com scopes (one
  resource per token request). No "mail only" / "no Graph send" options in the app.
- **Redirects.** Google `http://127.0.0.1:<port>` (Desktop clients accept any loopback port;
  nothing to register). Microsoft `http://localhost:<port>` (Entra matches `http://localhost`
  on any port; 127.0.0.1 isn't documented as port-agnostic and the portal refuses it), so the
  receiver binds 127.0.0.1 **and** [::1] on the same port; if [::1]:port is taken it picks a
  new port; IPv4 alone only when IPv6 loopback doesn't exist.
- **Receiver.** Answers only `GET /` carrying this sign-in's `state` (constant-time); other
  paths 404, other methods 405, missing/wrong state 400 (counted, ignored); first valid
  response wins, later ones 409. 10 s per-connection deadline, 8 KiB head cap, 5 min overall
  timeout. Small HTML page ("You can close this tab and return to Peregrine"), provider
  text escaped and stripped of control/bidi characters. Listeners stop when the receiver is
  dropped (success, error, timeout or cancel).
- **Cancellation.** One sign-in at a time: starting one cancels the previous (it rejects with
  `oauth-cancelled`); `oauth_cancel` (new, additive command) cancels explicitly. Cancel
  covers the whole flow, including the token exchange.
- **Microsoft checks.** After the exchange, the same refresh the engine does for its Mail
  audience (`scope=IMAP.AccessAsUser.All SMTP.Send`, no secret, tenant token URL). Refused,
  or `scope` lacks either → `oauth-scope-missing` with a plain explanation. A refresh token
  rotated by that request is the one kept. `graph_send` = `grantsGraphSend(scope of the code
  exchange)`. Google: `https://mail.google.com/` must be in the granted `scope`.
- **Profile.** Google: OIDC userinfo `email`/`name`, id_token claims as fallback. Microsoft:
  Graph `/me` `mail` → `userPrincipalName` → id_token `email` → `preferred_username`;
  `displayName`. Email lowercased.
- **Secrets.** Tokens, code and verifier are never logged; provider error text is scrubbed
  of them before it reaches the UI. `SignedIn`'s `Debug` omits the token.
- **Config.** `oauth_config_set` merge rule per field: absent/`null` keeps, `""` clears,
  value sets (trimmed). Tenant validated (`[A-Za-z0-9.-]`, it goes into a URL path); no
  tenant means `organizations`. Google secret → Keychain `google:client_secret:<clientId>`
  (per client; see W1 M1-review fixes) only when a non-empty value is sent. File written atomically (0600 temp + fsync + rename). W1 reads the
  same file through `accounts::OAuthClients` (same JSON shape); `oauth::config` is the writer.
- **Error codes** (`CmdError.code`): `oauth-config-missing`, `oauth-cancelled`,
  `oauth-timeout`, `oauth-denied`, `oauth-provider`, `oauth-token`, `oauth-scope-missing`,
  `oauth-profile`, `oauth-loopback`, `oauth-browser`, `invalid-config`, `keychain`,
  `account`. Messages are written for the user and carry the M0 hint (AADSTS… etc.) when one
  applies.
- **No `--mode test` at sign-in** (the M0 tool runs one). The engine is started right away;
  bad IMAP/SMTP access surfaces through `account:state` (`error` / `needs-auth`).

**UI (`src/features/onboarding/`).** `index.ts` exports `default Onboarding({ onDone })`,
`AddAccount({ onAdded?, onEditClients?, accounts? })` and `ClientSetup`. Steps: welcome →
OAuth clients → accounts. Enter submits each step; Esc cancels a pending sign-in; focus
lands on the primary action when its button is replaced. Account rows follow
`account:state`. Pure logic (validation, config input, labels) in `logic.ts`, tested in
`logic.test.ts`. Mock: W2 handlers appended at the end of `src/lib/mock.ts`
(`?oauth=configured`, `?oautherror=google|microsoft`).

**Owner configuration.** Google Cloud: a **Desktop app** OAuth client (no redirect URI to
register; loopback `http://127.0.0.1:<any port>` is allowed for that type). Entra: platform
**Mobile and desktop applications** with redirect URI **`http://localhost`** (no port),
**Allow public client flows = Yes**, delegated permissions as in m0-runbook §2 including
`IMAP.AccessAsUser.All` **and** `SMTP.Send`, admin consent granted. Enter the Directory
(tenant) ID for a single-tenant app.

## W1 notes (keychain, accounts, engine supervisor)

Append-only. Decisions taken while implementing `keychain.rs`, `accounts/`, `engine/`.

- **Keychain**: generic passwords, service `com.peregrine.app`, account attribute = item key
  (`<id>:refresh_token`, `google:client_secret`). `set` adds or updates in place (no
  delete-first: a crash in between would lose a rotated token the engine reports only once).
  `get` of a missing item is `Ok(None)`; `delete` of a missing item is `Ok(())`.
- **accounts.json**: `{"version":1,"accounts":[AccountRecord...]}`, temp file 0600 + fsync +
  rename. `AccountRecord` gained (serde-default, backward compatible) `clientId`, `tenant`,
  `authedAt`: the OAuth client id and Microsoft tenant are captured from
  `oauth-clients.json` at `add()` time, because a refresh token only works with the client
  that issued it; records without them fall back to the current `oauth-clients.json`.
- **Ids/colours**: id = Mailspring `idForAccount` (matches tools/m0, tested against it).
  Colour = lowest unused `account-N` (N ≥ 1, unbounded; the UI may map N modulo its palette).
  Re-signing in to the same mailbox keeps id and colour and replaces the token.
- **W2 integration**: after `AccountStore::add(NewAccount)` call
  `Supervisor::start_account(id)` for a new account, or `Supervisor::restart_account(id)`
  (async) when re-signing in to an existing one (a running engine keeps the old token until
  restarted). `oauth-clients.json` is read as `{googleClientId, microsoftClientId,
  microsoftTenant}`; tenant defaults to `organizations`.
- **Spawn**: `env_clear()` + `HOME/TMPDIR/LANG/USER` + `CONFIG_DIR_PATH`,
  `IDENTITY_SERVER=disabled`, `BODY_SYNC_MAX_AGE_DAYS=<window>` (ACC-7, below),
  `ICU_TIMEZONE_FILES_DIR`, provider
  vars. Args `--mode sync --info <email>`. The two handshake lines are written immediately
  (the pipe buffers them; no need to wait for the prompt), then stdin stays open as the packet
  channel. Launch specs are rebuilt from the Keychain on every (re)spawn.
- **Migrate**: once per launch through a `OnceCell`; every account task awaits it, so
  `start_account` after sign-in also works when there were no accounts at launch. Failure →
  `account:state error` for each account ("database migration failed: …"), no sync.
- **States**: `starting` on spawn → `syncing` (with `progress`) on the first delta →
  `idle` when every known Folder has `syncedMinUID <= 1` and is not `busy`; `offline` from
  `ProcessState.connectionError` only. Progress fraction = mean folder progress, floored to
  0.01, folder = first unfinished (inbox first); events are deduplicated. A retryable
  token-endpoint refusal in stderr (engine loops forever, no ProcessState) is surfaced as
  `error` with a detail. `stopped` after a requested stop.
- **Exits**: `needs-auth` (no restart) for token refusals 401/403/invalid_grant/AADSTS65001,
  `invalid-xoauth2-resp`, `ErrorAuthentication`; `error` no restart for exit 1, exit 2,
  `invalid_client`/`unauthorized_client`, missing client id; `offline` + restart for
  `ErrorCertificate`/`ErrorTLSNotAvailable`; everything else `error` + restart. Backoff
  1,2,5,10,30,60 s, reset after a ≥ 5 min run. Not yet: give-up limits, deferring restart
  while a SendDraftTask is `remote` (M2).
- **mail:changed**: per account, flushed 30 ms after the first buffered delta. `classes` =
  every model class seen (incl. Folder, Label, Task, Contact...); `threadIds` = Thread ids +
  `threadId` of Message deltas (persist and unpersist); `messageIds` = Message ids. Ids sorted
  and deduplicated.
- **bodies_request**: callers pass only message ids; the supervisor looks up
  `Message.accountId` (and whether `MessageBody.value` is already set) with a short read-only
  query on edgehill.db, groups by account, adds to the per-account pending set and sends
  `need-bodies` immediately once the engine's foreground worker is up (its first
  `worker-state` event, engine patch 0009); before that the ids only wait, and are sent once
  when it comes up. Pending ids are re-sent every 60 s (pruned through the same query) until a
  Message persist delta with `body` arrives. Requests for an
  account whose engine isn't running are dropped (the UI re-requests on display).
- **account_remove**: stop (after a bounded wait for a send in flight; wait ≤ 10 s) → `--mode reset` (account JSON from the record, with
  placeholders if the token or client id is gone; reset never hits the network) → app data and
  files (see "Account removal (ACC-6)") → delete Keychain item + record. If reset fails nothing
  is deleted: the record and token are kept and the command returns `reset-failed`, so the
  removal can be retried and no orphaned mail stays in the DB.
- **Body window (ACC-7)**: `Supervisor::set_body_window` holds the `BODY_SYNC_MAX_AGE_DAYS`
  value for sync spawns (`EngineConfig::body_window`); set from `sync.bodyWindowDays` at launch
  before any engine starts. `settings_set` of that key calls `Supervisor::apply_body_window`:
  when the value changed, every running account is restarted (`restart_account`, which holds
  for remote tasks) because the engine reads the variable once, at launch. Mapping
  (`engine::process::body_window_env`): integer 1..=73000 → that number; absent/`"all"`/invalid
  → `all`.

### Account removal (ACC-6)

`accounts::purge::Removal::run` (the body of `account_remove`), in order:

0. `Supervisor::begin_removal`: `start_account` refuses the account until the removal ends
   (`forget` on success, `end_removal` on failure), so a restart that was holding for a send
   (e.g. after a `sync.bodyWindowDays` change) cannot spawn a sync process during the reset;
   `restart_account` also skips accounts no longer in the store. A second `account_remove` for
   the same account while one runs returns `busy`.
1. `stop_account_for_removal`: a send already on the wire gets up to 60 s to finish (other
   remote tasks 5 s), then the engine is stopped (wait ≤ 10 s).
2. List the account's attachment directories: `File` rows with its `accountId` in the read-only
   mail DB → `files/<id[0:2]>/<id[2:4]>/<id>/` (the parent of `reading::files::local_path`).
   Read before the reset deletes the rows. If the query fails the command returns `mail-db` and
   nothing is deleted (after the reset the files could not be told from another account's).
3. `--mode reset`. Failure → `reset-failed`, nothing else touched.
   When step 2 or 3 fails and the engine was running, it is started again, so the account
   keeps syncing and the removal can be retried.
4. `AccountStore::begin_purge`: the account leaves `active()` (what compose and workflow see),
   so nothing re-seeds its identity or sends from it while the rest runs. Then
   `Compose::forget_account` (under the compose lock): `AppDb::delete_account` first — one
   transaction deleting its `drafts`, `outbox` (every state, including scheduled / sending /
   confirm-pending), `snoozes`, `follow_ups`, `undo_history`, `identities` and the `from_rules`
   pointing at those identities (returns per-table counts) — then the files and bookkeeping
   those rows owned: its debounced saves and save-task map entries, its drafts' owned staged
   copies and every outbox row's attachment paths under `files/`, its entries in
   `compose.pendingFollowUps`, `compose.lateHeld` and `compose.pendingDestroys`; then
   `outbox:update {state: "cancelled"}` per removed row. Then the `ai_cache` rows of its
   threads (summaries, one-line summaries, AI categories; every provider and model). The
   table is keyed by thread only, so the threads are matched against the mail DB's `Thread`
   rows in step 2, before the reset (a failure there also returns `mail-db`, nothing deleted).
5. `AccountDataOwner::account_removed` for the workflow (drops its `workflow.pendingTasks`,
   `workflow.returned` entries and `workflow.snoozeCats` entries of snoozes that no longer
   exist; emits `snooze:changed`) and settings (drops its `ai.accountEnabled` entry, clears
   `compose.defaultIdentityId` when that identity is gone, rewrites `settings.json`).
6. Delete the directories from step 2 with everything in them (only paths exactly three levels
   under `files/`; empty parents pruned, never `files/` itself) and the engine logs
   `mailsync-<id>.log`, `.N.log` and `.log.N` (N ≤ 9).
7. `AccountStore::remove` (Keychain `<id>:refresh_token`, `accounts.json` record), delete
   `splits-features.json` (a derived cache of thread ids and correspondents of every account;
   rebuilt on the next inbox read), then `announce_removed` (`mail:changed` + `account:state
   stopped`).

A failure after the reset returns `app-db` / `keychain` ("Try removing it again"); the engine
stays stopped and a retry finishes the job (every step is idempotent). Steps 4–6 run under
`block_in_place`. Re-auth stores the record's own address (`check_reauth_email`), so a provider
that returns it in another case cannot derive a second account id. A re-auth whose browser step
finishes after its account was removed (or while it is being removed) fails with `not-found`
and saves nothing, so it cannot bring the account back.

Guard: the compose scheduler cancels (and reports `cancelled`) a `queued` outbox row whose
account is no longer in the store, instead of waiting for an engine forever. Undo entries with
no account (`account_id` NULL) are kept. Tests: `appdb::purge`, `accounts::purge`,
`accounts::remove_tests` (fake mailsync, throwaway Keychain service, second account untouched;
a second removal is `busy`; a failed reset deletes nothing and sync resumes; an unreadable
`File` table stops before the reset), `settings::tests::removed_account_entries_are_dropped`.
- **Shutdown**: `RunEvent::Exit` → SIGTERM every engine, wait ≤ 3 s, SIGKILL stragglers.
- **Logging**: stderr and non-JSON stdout are scrubbed (port of m0common `Scrubber`, plus the
  spawn's literal secrets and rotated tokens) and logged at debug; non-retryable engine
  exceptions at warn. `ProcessAccountSecretsUpdated` is parsed into the token only and never
  logged.
- **Packets**: `engine::protocol::OutPacket` (queue-task / cancel-task / wake-workers /
  need-bodies); tasks are typed (`ChangeUnread/Starred/Folder/LabelsTask`) with
  `TaskTarget::{Threads, Messages}` serialising exactly one key. `Supervisor::send` validates
  (non-empty ids, `aid` = account) before writing. M1 sends only wake-workers and need-bodies.
- **Tests**: `cargo test --lib engine accounts keychain`; the real-engine integration test is
  `cargo test --lib engine::it_tests -- --ignored` (temp dir, fake IMAP account on
  127.0.0.1:9: migrate, spawn, offline via ProcessState, packets, SIGTERM → stopped, reset).

- **M1-review fixes (lifecycle/onboarding/wake)**:
  - Re-sign-in: `oauth_sign_in` calls `Supervisor::credentials_replaced(id)` after `add`, then
    `restart_account` (background; keeps the remote-task hold) if `is_running(id)`, else
    `start_account`. Each spawn records the credentials generation before reading the token;
    a `ProcessAccountSecretsUpdated` from an older generation is ignored (not saved).
  - `NewAccount` carries `client_id`/`tenant` of the client the sign-in used; `add` no
    longer reads oauth-clients.json (supersedes "captured from oauth-clients.json" above).
  - Google client secret is per client: Keychain `google:client_secret:<clientId>`. The
    legacy `google:client_secret` item is moved to the key of the client configured at the
    time (on `oauth_config_get/set`, sign-in, or spawn), never overwriting a per-client item.
    `launch_spec` looks the secret up by the record's client id.
  - Migrate is no longer a `OnceCell`: success is cached, failure is not (next
    `start_account`/`start_all` retries; callers queued behind a failed attempt share its
    error). With no accounts a failure is logged. One-shot children (migrate/reset) are
    tracked by pid; `shutdown` SIGTERMs them with the sync engines, SIGKILLs after 3 s, and
    blocks later `start_account`s.
  - `run.pid` is cleared by a drop guard on every `run_once` exit path.
  - `account_remove` success → `mail:changed {classes:[Thread,Message,Folder,Label], no ids}`
    + `account:state stopped` (`Supervisor::announce_removed`, which also forgets state).
  - `crate::wake`: IOKit `IORegisterForSystemPower` (HasPoweredOn) + `SCNetworkReachability`
    on 0.0.0.0 (reachable change) on one CFRunLoop thread, raw FFI (no new crates), trailing
    3 s debounce → `engine.wake_all()`. Nothing new exposed to the UI.
  - P6 `wake::on_focus` (main window `Focused(true)`): `wake_all()` when some running,
    non-syncing account's last `engine:sync-state` change and the last focus wake are both
    over `FOCUS_STALE_MS` (60 s) old, so new mail is checked the moment you come back. The UI's
    live refreshes (`useFrameCoalesced`, split counts) use `lib/frame.ts` `nextFrame`: a 250 ms
    timer while `document.hidden` (rAF never fires then), so the list is current behind the window.
  - Tests: `engine::sup_tests` (fake `/bin/sh` mailsync), `wake::tests`,
    `keychain::tests`, `accounts::tests`.

## IMAP/SMTP accounts (ACC-9, P2: `src-tauri/src/accounts/imap.rs`, `src/features/onboarding/imap.ts`)

A generic mailbox with a password, next to the two OAuth providers. Built 2 Dec 2026
(branch `w2/imap`).

- **Provider.** `Provider::Imap` (`"imap"` on the wire and in accounts.json); engine provider
  `imap` (`engine_json::engine_provider`). Every `match` on `Provider` handles it: no OAuth
  client (`client_id_for` → none, `provider_env` → no env, `oauth_sign_in` / `client_for`
  refuse it with `invalid`), server search plans it like Microsoft (`plan_imap`, IMAP SEARCH
  over folders), and the UI treats it like Microsoft wherever it tests `provider === "google"`
  (folders only, no labels: archive = move to the Archive-role folder, snooze = the
  `Peregrine/Snoozed` folder, Gmail-only label actions refused).
- **Record.** `AccountRecord.server: Option<ServerConfig>` (`imapHost/Port/Security/Username`,
  `smtpHost/Port/Security/Username`; security `ssl` | `starttls` | `none`), `serde(default)`
  and left out for OAuth records, so accounts.json files from before ACC-9 load unchanged.
  The id is Mailspring's `idForAccount` over the user-entered user names and hosts
  (`engine_json::id_for_server`, checked against `tools/m0/m0common.py`); the same mailbox
  added again updates its record and keeps its colour, and an id that belongs to an OAuth
  record is refused.
- **Secret.** One password for IMAP and SMTP, in the Keychain only: item `<id>:password`
  (`keychain::password_key`). `AccountStore::add_password_account` / `set_password` /
  `password`; `remove` deletes it with the refresh-token item. Never in accounts.json, a log,
  an error text or a test fixture. `ImapAccountInput` and `NewPasswordAccount` leave it out of
  `Debug`.
- **Engine JSON** (`engine_json::build_password_account_json`): provider `imap`, the
  host/port/user name of each side, `imap_password` = `smtp_password` = the password,
  `imap_security`/`smtp_security` as `SSL / TLS` | `STARTTLS` | `none`, both
  `*_allow_insecure_ssl: false`, `smtp_verification: "login"` (so `--mode test` logs in to
  SMTP instead of sending a test message), `container_folder: "Peregrine"`, no
  `refresh_token`. The supervisor's `launch_spec` reads the password from the Keychain on
  every spawn (missing → needs-auth "no password in the Keychain"); `reset_account_json`
  uses a placeholder when it is gone. `build_account_json` refuses a password record.
- **Scrubbing.** `Scrubber::for_account` (used for sync, reset and test processes) adds each
  password at any length (the 6-character floor of `Scrubber::add` does not apply), its
  JSON-escaped and base64 forms and the base64 `AUTH PLAIN` blob, and two patterns catch
  `LOGIN <user> <password>` (upper-case command only, so prose and the JSON around it are
  left alone) and `AUTH PLAIN <base64>` in any transcript. Because a password can be any
  text (`key`, `Error`, one letter), nothing is parsed from scrubbed output: stderr
  exception lines and the exit classification (`exit::classify_exit`) read the raw text kept
  in memory, and the resulting `ExitClass` goes through `ExitClass::scrubbed` before it is
  shown or logged; `--mode test` keeps an engine error code (`Error` + letters) and the
  service (`imap` | `smtp`) as they are and scrubs only free text.
- **One account per mailbox.** `prepare_password_record` refuses an address (compared
  without case) that is already added under another id: with a sign-in, or as a password
  account with other servers / user names (`invalid`, field `email`). A new account whose
  record cannot be written has its Keychain item deleted again.
- **Validation** (`imap_account_add`): the form is trimmed (hosts lower-cased; the password
  is kept exactly) and validated (`accounts::imap::validate`, mirrored by
  `validateImapForm`): email shape, host names (letters, digits, `.-_`, or `[IPv6]`; no
  scheme, no spaces), ports 1..65535, user names, a password without CR/LF/NUL. Then the
  engine's own check, `Supervisor::test_account` → `mailsync --mode test` (ensures migrate
  first; 90 s timeout; skipped when `PEREGRINE_NO_ENGINE=1`): IMAP connect + login + folder
  list (an Inbox must exist), then SMTP login. Its JSON line echoes the account, password
  included, and a protocol log, so only `error`, `error_service`, `error_advice` and
  `error_offline` are kept, scrubbed (`engine::test_mode::TestReport`). Only on success are
  the Keychain item and the record written and the engine started (or restarted, with a
  credentials-generation bump, when the mailbox was already added).
- **Errors** (`CmdError` now has an optional `field`, the form field to point at): `invalid`
  (form), `imap-test-failed` (`accounts::imap::test_error`: ErrorAuthentication → which side
  refused which user name, on `password`; ErrorConnection → host and port, or "offline";
  ErrorCertificate → untrusted certificate, not accepted; ErrorTLSNotAvailable /
  ErrorStartTLSNotAvailable → the port/security pairs; ErrorInvalidAccount → no Inbox;
  ErrorNoImplementedAuthMethods; app-password errors; ErrorParse; anything else by code, plus
  the engine's TLS advice), `account` / `keychain` (saving), `not-found` (removed during the
  check).
- **Re-auth** (`imap_password_update(accountId, password)`): same check with the stored
  servers and the new password, then `set_password` and a restart. UI: `startReauth` on an
  `imap` account sets the shared re-auth state to phase `password` instead of opening a
  browser; `PasswordPrompt` (mounted in the Shell, above Settings) asks for it, keeps the
  prompt open with the server's reason on a refusal, and resolves the `startReauth` promise
  on save or cancel. Every existing entry point (sidebar alert, title-bar warning, palette,
  Settings › Accounts) works unchanged; their labels say "Enter password" / "Update password".
- **Onboarding.** `AddAccount` lists "Other (IMAP/SMTP)" under the two OAuth providers; its
  form (`ImapSetup`) has email, name, password, IMAP host/port/security/user name and SMTP
  host/port/security/user name. Autodiscovery is local guessing only: `imap.<domain>` /
  `smtp.<domain>` filled from the address until the user types a host, and the standard port
  follows the security choice (993/143, 465/587/25) unless a custom port was typed. No
  lookup service, no network request. Empty user names mean the email address. Cleartext
  shows a warning. The first-run OAuth-clients step has "Skip: IMAP/SMTP only".
- **Commands** (`build.rs` COMMANDS, `ui.toml`): `imap_account_add { input:
  ImapAccountInput }` → `AccountSummary`; `imap_password_update { accountId, password }` →
  `AccountSummary`.
- **Mock** (`src/lib/mock.ts`): both commands, with a ~1 s "server check". Password `wrong`
  → ErrorAuthentication text on `password`; a host starting `bad.` → connection error on
  `imapHost`; port 143 with SSL/TLS → the TLS error. `?imap=1` adds a third, IMAP account
  (Dovecot-style folders), `?imap=needsauth` starts it in needs-auth.
- **Tests.** Rust: `accounts::engine_json` (JSON shape, id vs the Python reference),
  `accounts::tests` (old accounts.json loads, Keychain lifecycle incl. removal, OAuth path
  refuses `imap`), `engine::scrub` (password forms), `engine::test_mode` (canned success /
  auth failure / offline / no JSON), `accounts::imap` (validation, error texts),
  `engine::sup_tests` (server search plan for `imap`). Ignored, real engine:
  `accounts::imap_it` (`PEREGRINE_ENGINE=… cargo test --lib accounts::imap_it -- --ignored`)
  starts the engine harness's fake IMAP (Dovecot personality) + fake SMTP through
  `tools/fixtures/fake_imap_smtp.py`, runs `--mode test` with a wrong password
  (ErrorAuthentication / imap), a closed port (ErrorConnection) and the right one (ok), saves
  the account, syncs it to idle from the Keychain password, and checks the folder roles
  (inbox, sent, trash, archive, snoozed; no labels) and that no event carries the password.
  UI: `src/features/onboarding/imap.test.tsx` (guesses, ports, validation, input, the form
  and the "Other" row render, submit through the mock, password re-auth state).

## Overlay (`src/lib/overlay/`)

Pure TS (no React/Tauri; injectable `now`/`newId`), PRD §7.3 speed layer, ACT-1..5.

- **Actions** (`createActions(createActionContext(accounts, mailboxes))`): `archive`, `trash`, `spam`,
  `setUnread`/`toggleUnread`, `setStarred`/`toggleStar`, `moveTo(dest)`, `changeLabels(add, remove)`
  (Gmail only). Each has `apply(row|null, threadId, view)` (null = leaves the view; `apply(null)`
  can re-insert a snapshot for undo), `toTasks(newId)` → `PlannedTask[]` (one task per account,
  scope and value; typed `TaskPayload` mirrors engine-protocol §3.5), and `inverse(sent)`.
  Gmail archive = `ChangeLabelsTask` removing the inbox label (plus the label being viewed);
  M365 archive = `ChangeFolderTask` to the `archive` folder with `sourceFolderIds` = the viewed
  folder; trash/spam = `ChangeFolderTask` to the role folder on both. Thread-scoped tasks carry
  only `threadIds`, message-scoped only `messageIds`.
- **Store** (`createOverlay({ctx})`): `dispatch(action)` returns the tasks to queue;
  `project(rows, view, asOf, window?)` applies pending patches in dispatch order, O(rows);
  `reconcile({kind:"task", task})` for `Task` deltas and `reconcile({kind:"mail", event})` for
  `mail:changed`; `tick()`/`nextDeadline()` for the ack timeout (no timers inside);
  `undo()`; `subscribe()`.
- **No-flicker rule.** `overlay.version` increases on every dispatch and reconcile event; capture it
  before a query and pass it as `asOf`. An entry is *acked* by a `Task` delta with status `remote`
  or `complete` (local phase committed) or by a `mail:changed` naming its thread; it records
  `ackVersion`. Patches apply only to rows with `asOf < ackVersion`, so a confirmation that lands
  before the requery keeps patching the stale rows. A settled (complete, no error) entry is
  deleted the first time it is projected with `asOf >= ackVersion`.
- **Failure (ACT-5).** `complete` + `error`, or no ack within `ackTimeoutMs` (10 s): the entry is
  removed (row returns) and a `Notice` is returned. The engine rolls back moves itself; for
  flag actions the notice carries `compensation` tasks (already registered) that the caller must
  send, because the engine leaves flags until its next scan. `cancelled` drops silently.
- **Undo (ACT-3).** Bounded history (20). Undo dispatches the inverse: flags go back to each
  thread's prior value; label moves swap `labelsToAdd`/`labelsToRemove`; folder moves send
  `restorePlacements` = the original's `undoPlacements` (taken from its Task delta), falling back
  to one task per source folder (or Inbox / All Mail). Undoing a pending action works (the
  engine runs tasks in order) and silences the original's later failure.
- **Selection** (`selectionAfterRemoval`): next row below the acted-on rows, else above.
- **Bridge need.** Rust must forward `Task` deltas (id, status, error, undoPlacements) to the UI
  (e.g. a `task:update` event); `mail:changed` alone cannot report failures.

## W4 notes (UI shell, thread list, thread view, mock)

Design system: `docs/design-system.md`. No bridge contract changes (api.ts /
types.rs untouched).

### Layout

```
src/main.tsx                    entry; loads tokens.css + base.css
src/app/App.tsx                 gate: splash → Onboarding (accounts_list empty) → Shell
src/app/data.tsx                AppDataProvider: accounts (+ live account:state), mailboxes (refetch on mail:changed, rAF-coalesced)
src/app/Shell.tsx               layout, view + selection + open-thread state, command handlers, add-account modal
src/app/Sidebar.tsx             unified views, accounts with sync glyph, per-account mailboxes
src/app/Palette.tsx             ⌘K hook point (filterable command list)
src/app/keyboard.ts             window keydown → keymap; useCommand(); dev keypress timings
src/lib/keys.ts                 Keymap (command ids, titles, default keys, sequences, handler stack)
src/lib/pageCache.ts            PageCache (100-row pages, ≤ 4 kept, furthest-first eviction, atomic refresh, view reset)
src/lib/virtual.ts              windowing math
src/lib/time.ts, format.ts, lru.ts
src/lib/mock.ts                 in-browser backend (see below)
src/features/threads/           useThreadPages, ThreadList (virtual), ThreadRow
src/features/thread/            ThreadView, MailFrame (sandboxed body), threadCache (READ-5 LRU)
```

### Behaviour

- **List (NAV-1)**: fixed 60 px rows, absolutely positioned with
  `transform`, inside a `contain: strict` scroller; window = visible + 8
  overscan each side (≈28 rows in the DOM at any list size). State only
  changes when the window's first/last index changes. Pages of 100 rows via
  `threads_pages` (`useThreadPages.ts` `PAGE_SIZE`), at most 4 kept (`MAX_PAGES`): the webview
  never holds more than 400 rows (PRD §7.3.3; `pageCache.test.ts` scrolls 10k rows and checks
  `heldRows() ≤ 400`). `ensure` also loads (and protects) a 50-row `LOOKAHEAD` above and below
  the window, so J/K and scrolling reach loaded rows; over the cap, the pages furthest from the
  protected ones go first. On-screen pages are never evicted. Search's first page
  (`SEARCH_PAGE`) is one list page; `PageCache.replace` keeps one page of a longer answer.
- **Live updates (NAV-5)**: every `mail:changed` schedules one
  `PageCache.refresh()` per animation frame; it re-queries all loaded pages
  in parallel and swaps them in atomically (no half-old list). No timers poll
  anything. Mailbox counts refetch the same way.
- **Selection (NAV-2)**: tracked as `{index, id}`. After a refresh the
  selection follows the thread id; if the thread left the view, the thread
  now at that index is selected. If the page holding the selection was
  evicted, selection is left alone rather than guessed.
- **Thread view**: J/K inside a thread move to the next/previous conversation
  (Superhuman-style). Prefetch (READ-5) is the Q4 warm set: the cursor and
  the next three in the direction of travel plus one behind, at once, LRU of
  64 details; see "Thread open: instant and stable". `mail:changed` marks
  cached details stale by thread id or by any of their message ids, then the
  open view revalidates.
- **Bodies**: an expanded message with `bodyHtml: null` triggers one
  `bodies_request` for those ids; the view shows a skeleton until a
  `mail:changed` naming the thread (or one of its message ids) arrives.
  **W1**: the body-arrival event must carry the thread id or the message id.
- **Quoted text**: anything with class `pg-quoted` is hidden by a style
  element inside the frame and toggled from the parent. **W3**: please wrap
  quoted blocks (Gmail `.gmail_quote`, Outlook `#divRplyFwdMsg`+following,
  `blockquote[type=cite]`) in `class="pg-quoted"`.
- **Remote content**: the banner shows when `hasRemoteContent`; the frame
  CSP blocks every network fetch regardless of what the sanitiser leaves.

### Sandbox reasoning (READ-2)

`<iframe sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" srcdoc=…>`
with `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: cid:; style-src 'unsafe-inline'">`
and `<base target="_blank">`.

- No `allow-scripts`, so no script in the message can ever run (inline,
  `<script>`, `javascript:` URLs, event handler attributes all dead). The
  known sandbox escape needs *both* `allow-scripts` and `allow-same-origin`.
- `allow-same-origin` is there for the parent only: it lets our code read
  `contentDocument` to size the frame (ResizeObserver on the content root, so
  height tracks reflow and images), toggle quoted text, resolve images and read
  the frame's selection for ⌘C.
- **No listeners on the frame.** WebKit (the app's engine, WKWebView) never runs
  event listeners on a document whose frame has scripting disabled, even ones
  the parent added; Chromium does. (Until 3 Dec 2026 link clicks and keys were
  handled by such listeners: in the app, links did nothing and shortcuts died
  after a click into a message. Chromium-only tests hid it; the shortcut suite
  now runs in WebKit too.)
- **Links** (`src-tauri/src/links.rs`): every `<a>`/`<area>` has
  `target="_blank"` (sanitiser + `<base>`). A click, ⌘-click or middle-click
  is a WebKit navigation request with no target frame (then a new-window
  request); `allow-popups` + `allow-popups-to-escape-sandbox` let it exist. The
  main window is built in `setup` from its `tauri.conf.json` entry
  (`create: false`) with two handlers, both on pure, unit-tested decisions:
  `on_navigation` allows the app origin (`tauri://localhost`, the dev server
  in development) and `about:blank` / `about:srcdoc` (the message frames);
  http/https/mailto go to the system (opener plugin's Rust API: default
  browser / mail app) and are cancelled; every other scheme (file, data,
  javascript, tel, custom) is refused. `on_new_window` (`window.open`, and a
  link if a navigation was ever allowed through) opens http/https/mailto the
  same way and always denies the window. So a link opens exactly once and the
  app never gets a second webview. Checked against a real WKWebView with real
  mouse events (left, ⌘, middle click all arrive as a navigation for the link's
  URL). In the browser mock the same click opens a popup tab.
- **Focus rule** (`MailFrame.tsx` `installFrameFocus`): focus never stays in a
  message frame. When it lands there (a click in the body: window `blur` with
  the frame as `activeElement`, or `focusin` on the iframe element) focus moves,
  on the next task, to the frame's wrapper `div.mail-frame` (`tabIndex -1`, no
  focus ring, `preventScroll`): not a field, so every key reaches the window
  keymap. (Not `iframe.blur()`: in WKWebView that leaves the frame focused and
  drops a drag selection in progress.) Selection is per frame, so text selected in
  the message (even a drag still in progress) survives. ⌘C / Edit ▸ Copy with
  no selection of the app's own copies the selection of the frame last clicked
  into (document `copy`: `text/plain` + `text/html` from
  `contentDocument.getSelection()`). It stays out when focus is in a field
  (input, textarea, select, contenteditable: their selection never shows in
  `document.getSelection()`, so the browser copies it) or the app has a
  selection of its own. The message selection stays copyable as long as it is
  highlighted (a click elsewhere in the app leaves it); a click into another
  message clears the old one's, so only one message selection exists. Links Peregrine draws itself (unsubscribe,
  invitation Join, onboarding) are in the main document, where handlers run:
  they call `openUrl` (`window.open` in the browser mock).
- No `allow-forms`, no `allow-top-navigation`: forms can't submit and the
  frame can't navigate the app.
- The CSP inside the frame stops all fetches (remote images, tracking pixels,
  fonts, CSS `@import`), so READ-3's default block holds even if sanitising
  misses something. `cid:` is allowed for when inline parts are resolved.
- The iframe gets `color-scheme: light` so WebKit doesn't paint an opaque
  backdrop when the app is dark.

### Mock backend

`pnpm dev` → the UI runs without Tauri. 2 accounts (Google + Microsoft),
12,000 threads by default (`?threads=100000` for scale), role mailboxes plus
labels/folders, newsletters with remote images and tracking pixels, replies
with nested `.pg-quoted` history, attachments, ~9% of messages with null
bodies that arrive 0.35–1 s after `bodies_request` via `mail:changed`, account
state startup sequence (starting → syncing with progress → idle), and new
mail / replies every 30–60 s (`?newmail=N` seconds, `0` = off). Other knobs:
`?accounts=0` (onboarding), `?latency=ms`, `?needsauth=1`. Console:
`__peregrineMock.newMail()`, `.reply()`, `.setState(id, state)`. Extension
API (used by W2): `registerMockCommand`, `emitMock`, `mockAccounts`,
`addMockAccount`.

### Measured (mock, 100,000 threads; "All mail" view = 92,780 rows)

Production build (`vite build` + `vite preview`), Browser pane, Apple Silicon:

| Interaction | p50 | p95 | max |
|---|---|---|---|
| J in list (keydown → React commit + layout) | 1.8 ms | 2.4 ms | 4.8 ms |
| Scroll step of 600 px (scroll → re-window → commit + layout) | 1.4 ms | 1.9 ms | 3.9 ms |
| J inside an open thread (next thread pre-loaded → subject on screen) | 2.4 ms | — | — |

Dev build (React dev mode + StrictMode): J 6.9 / 12 ms, scroll step
2.2 / 6 ms. DOM rows stay at 28 regardless of list size. Frame-rate numbers
weren't taken because the Browser pane throttles rAF while hidden; the work
per scroll step (< 4 ms worst case) leaves most of a 16.7 ms frame free.
In dev, `window.__pgKeyTimings` records keydown → post-paint latency for every
handled key.

### Notes for the lead

- `data-tauri-drag-region` is set on the sidebar top, the main bar and the
  onboarding strip. Tauri 2 needs `core:window:allow-start-dragging` in
  `src-tauri/capabilities/default.json` for these to drag the window
  (`core:default` doesn't include it).
- Added `vitest.config.ts` (root) excluding `third_party/**`, `build/**`,
  `src-tauri/**`: the fetched Mailspring tree ships Playwright specs that
  vitest otherwise picks up and fails on.
- `.claude/launch.json` has `peregrine-web` (`pnpm dev --bypass-lock`, so
  several agents' dev servers can coexist). Vite binds `[::1]` only; open
  `http://[::1]:1420/` if `localhost` resolves to 127.0.0.1 in your browser.
- `AccountSummary.color` is expected to be `"account-1".."account-6"`; W1
  should assign the next free one when adding an account.

## Search (`src-tauri/src/search/`, PRD SRC-1/2)

Local search over the engine DB, all accounts, re-run on every keystroke.
`search::search_thread_ids(conn, text, limit, offset)` → thread ids ordered by
`Thread.lastMessageReceivedTimestamp DESC`. Pieces: `lexer.rs` → `parser.rs` (AST in
`ast.rs`, dates in `dates.rs`) → `compile.rs` (one SQL statement + bound params).
Grammar ideas from Mailspring's `search-query-parser.ts` / `search-query-backend-local.ts`.

**Grammar.** Terms are ANDed implicitly; `OR` (upper case) binds tighter than the implicit
AND (`a b OR c` = `a AND (b OR c)`, as in Gmail); `-x` / `NOT x` negates a term, phrase,
operator or `( group )`; `"quoted phrases"` (smart quotes accepted). Operators:
`from:` `to:` `subject:` (FTS column filters; value may be `"quoted"`), `has:attachment`,
`is:unread|read|starred|unstarred`, `in:`/`label:` (role names inbox, sent, drafts, trash,
spam/junk, starred, archive, important, snoozed, all/anywhere — otherwise a folder/label
path or display name, case-insensitive, also matching under `[Gmail]/`, `INBOX/`, `INBOX.`),
`before:`/`after:` (also `older_than:`/`newer_than:`) with `YYYY-MM-DD`, `YYYY/MM/DD`,
`YYYY-MM`, `YYYY`, `dec 2026` (quoted or two words), `dec`, `today`, `yesterday`, relative
`12h`/`7d`/`2w`/`3m`/`1y`. `before:` is `<` the start of the named period, `after:` is
`>=` it (inclusive), in local time. The parser is total: unbalanced parens, dangling `OR`,
half-typed operators (`is:unr`, `from:`, `after:de`) are skipped, so results do not blank
while typing. Input is capped at 1024 chars, 48 terms, 12 levels of nesting.

**Prefix matching.** The last free-text/`subject:` token gets an FTS prefix (`"invoi"*`)
only while the user is still typing it (no trailing space, or an unclosed quote).
`from:`/`to:` always prefix-match (addresses tokenize on `.`/`@`; people type partial names).

**SQL.** `SELECT T.id FROM Thread AS T WHERE … ORDER BY T.lastMessageReceivedTimestamp DESC
LIMIT ? OFFSET ?`. Every all-text subtree (including `-term` inside an AND that has a positive
text term) is condensed into ONE FTS5 MATCH string bound as a parameter:
`T.id IN (SELECT content_id FROM ThreadSearch WHERE ThreadSearch MATCH ?)`, e.g.
`from:alice report -draft` → `((from_ : "alice"* AND "report") NOT "draft")`. A lone negated
text term becomes `NOT T.id IN (…MATCH…)`. Operator terms use Thread columns
(`unread > 0`, `starred > 0`, `hasAttachments > 0` — the columns hold counts) or a
`ThreadCategory` subquery over `Folder`/`Label` ids, so operator-only queries never touch
FTS. `in:drafts` also matches threads holding a `Message.draft = 1` (Gmail local drafts live
in All Mail, engine-protocol §5.3); `in:starred` uses `Thread.starred` (no starred folder on
Microsoft 365). Unless the query mentions Trash, Spam or `in:all`, `T.inAllMail = 1` hides
threads that exist only in Spam/Trash. User text never enters the SQL text: it is bound, and
inside the MATCH string every term is an FTS5 quoted string with `"` doubled; `%`/`_`/`\`
are escaped for the `in:` LIKE patterns.

**Speed.** `perf_50k_threads` (ignored test; run with `--release --ignored --nocapture`):
50k threads where every common word hits nearly every thread — worst case FTS queries
~50 ms, operator-only ≤ 20 ms, selective queries < 5 ms (M-series, release). Cost scales
with the number of FTS matches (the IN-set is materialised, then ordered by date).

Not yet: whole-address exact match for `from:a@b.com` (Mailspring checks Message JSON;
we prefix-match the FTS tokens), per-account scoping, a Tauri command wrapping
`search_thread_ids`, keyset pagination.

## W3 notes (db module, sanitising, fixtures)

Code: `src-tauri/src/db/{mod,queries,sanitize,css,commands,tests}.rs`,
`tools/fixtures/gen_mailbox.py` (+ README), committed `tests/fixtures/db/small.db` (1.9 MB).

**Connections.** Lazily opened `SQLITE_OPEN_READ_ONLY`, `PRAGMA query_only=1`,
`busy_timeout` 2 s, `mmap_size` 256 MB, `cache_size` 32 MB, rusqlite `rarray` module loaded
(list parameters keep every statement constant, so `prepare_cached` always hits). Pool of up
to 4 connections; commands run in `tauri::async_runtime::spawn_blocking`. Missing DB or
`user_version != 17` (first migrate still running) → empty results, never an error; a
connection whose query errored is dropped, not pooled. One extra *watcher* connection reads
`PRAGMA data_version` (changes on every engine commit).

**Contract semantics (no type changes).**
- `mailboxes_list`: every Folder and Label of every account. `name` = role title for role
  categories ("Inbox", "Sent", "All Mail", …), else the last `/` component of `path`.
  `unread`/`total` = `ThreadCounts` (threads). Sorted by role (inbox, starred, snoozed, sent,
  drafts, all, archive, important, spam, trash, then no role), then path, then account. Gmail
  shows an always-empty `[Gmail]/Starred` label (role `starred`) and the `Peregrine` container;
  the UI may hide both.
- `threads_pages(view, offsets, limit, since)` (the UI's only list read; `Db::threads_page`
  remains for Rust callers): `limit` is clamped to 1..=1000. `total` is exact when `totalExact`;
  during the B1 fast path it is provisional (see "Thread list paging"). Role views: `inbox`/`sent`/`snoozed`/`spam`/`trash` (and any other role string, e.g.
  `archive`, `important`) = ThreadCategory rows of every Folder/Label with that role
  (Gmail inbox is a Label, O365 a Folder), `inAllMail = 1` except spam/trash; `sent` is ordered
  by `lastMessageSentTimestamp`; `all` = every thread with `inAllMail = 1`; `starred` =
  `Thread.starred = 1 AND inAllMail = 1`; `drafts` = threads holding a `Message.draft = 1`
  (never the Gmail Drafts label, per engine-protocol §5.3), ordered by draft date. Mailbox views
  use the category's role for the same rules. Unknown role / id → empty page.
  Row fields: `unread`/`starred`/`hasAttachments` from the Thread columns (counts > 0);
  `lastMessageAt` = the view's sort key (lmrt, lmst for sent, draft date for drafts);
  `messageCount` = Message rows of the thread (drafts included, `deleted-*` stubs excluded);
  `snippet` = latest non-draft message's `data.snippet`, whitespace-collapsed (threads have
  none); `participants` = up to 3 latest distinct senders that are not one of the accounts'
  own addresses (from `accounts.json`), falling back to the latest message's recipients, then
  to the user.
- `thread_get(threadId)`: messages by `date` asc (`deleted-*` stubs skipped), from/to/cc/
  flags/snippet/files from `Message.data`; `bodyHtml` is `None` when the `MessageBody` row is
  missing **or** `value IS NULL` → UI calls `bodies_request`. Unknown thread → error code
  `not-found`.

### Thread list paging (B1, B3, Q1; `db/queries.rs`, `db/warm.rs`, `useThreadPages.ts`, `pageCache.ts`)

- **`threads_pages(view, offsets, limit, since)` → `ThreadPages`** (B3). Every page of one
  call is a slice of one snapshot, so a refresh never mixes versions (no torn pages: a moved
  thread can't be duplicated or lost at a page boundary) and the UI makes one IPC per refresh.
  `version` is opaque: `data_version` (pins folded in), plus a hash of the split configuration
  (rules, identities, AI labels) for split views. With `since` equal to the current version and
  the view's snapshot built, the reply is `pages: null` with the exact `total`.
- **First-page fast path** (B1). When the view has no snapshot at the current version (its
  first visit, or the first request after an engine commit) and every requested page ends
  within `FAST_MAX` = 600 rows, the rows come from the snapshot's own statement read only up to
  the rows needed (`build_prefix`): same index, same tie order, dedupe decided row by row, so it
  is exactly the snapshot's head. Inbox pins: `pins` more rows are read, pinned threads further
  down are looked up by id (`pinned_members`) and the stable sort of `with_pins` runs on prefix +
  those (`Snapshot::with_pins_and`); injected pins are added as in the snapshot. `total` is then
  provisional (`totalExact: false`) unless the read reached the end of the view (then the
  prefix *is* the snapshot and is cached): the exact count of the view's previous snapshot when
  there is one (off by the commits since), else an estimate (ThreadCounts for categories, max
  rowid for All, which counts spam/trash threads too; starred is counted exactly). The command builds the full snapshot on a background thread
  (`Db::build_in_background`, one per view, skipped when the DB moved on). Drafts have no fast
  path (the query groups every draft anyway). Equivalence tests: `db/prefix_tests.rs` (every
  view and prefix length, with and without pins incl. inject) and in `db::tests::timing_100k`
  on the 100k fixture.
- **Splits** (B1). `SplitSource::split_head` classifies only the head of the inbox (at least
  1000 threads or 8 × the rows needed, growing ×4 to 4000) with the shared feature store (no
  compaction) and serves the split's first rows if the head holds enough of them. With an earlier
  membership (same configuration) the split's density decides: a split too sparse for the
  largest head goes straight to full membership without head reads, otherwise the head starts
  at the predicted size, and the provisional total is that membership's exact count (without
  one, the head's share extrapolated). A full membership computation already running also falls
  back. `splits::tests::split_head_equals_full_membership_prefix`,
  `split_head_uses_the_last_membership_density`. Gates: `splits.first_page` (head-path samples)
  and `splits.first_page_any` (every split end to end, fallbacks included).
- **Single flight.** One build lock per view (`Db::build_gate`): concurrent first requests share
  one snapshot build. A late build of an older version never replaces a newer snapshot; this
  needs versions that only grow, and `PRAGMA data_version` restarts low on a new connection, so
  a reopened watcher continues above the last version handed out (`Db::data_version`). A
  foreground caller never waits behind a background (utility QoS) build of the same view or
  search base: it builds at its own priority instead (`db::build_lock`; parking_lot does not
  donate priority).
- **UI** (`fetcherFor` in `useThreadPages.ts`, `PageCache`). Every read goes through
  `threads_pages`; a page load sends one offset, a refresh every loaded/protected page with
  `since` = the version they share (omitted when they differ), never more than 16 offsets
  (`MAX_OFFSETS`; the cache keeps the pages nearest the screen and drops the rest, and `ensure`
  never pins more than `maxPages`). "Unchanged" keeps the rows and re-stamps their overlay
  `asOf` with the request's (they equal the DB as of then), re-rendering only when that moved,
  so an overlay entry acked meanwhile settles. While `totalExact` is false the cache refreshes
  again after 120 ms, backing off, at most 8 times; once the snapshot exists that costs an
  "unchanged" reply. A provisional total never replaces an exact count the cache already holds
  for the view (`PageCache.total` keeps the last exact one; `totalExact` is false only on a
  view's first visit before its snapshot), so the header count and scroll height don't flip
  after each commit. ⌘A select-all takes its count from `bulk_select`'s `BulkSummary.total` (in a search, from
  the refs `PageCache.fetchRows` pages through). While a whole-view select-all removal is
  pending (`Overlay.clearsView`), `ProjectedRows` skips the unloaded pages and its `ensure`
  asks only for the loaded pages holding the requested rows, never the rest of the view.
  Search fetchers have no batch and keep the per-page path.
- **Launch warm-up** (Q1, `db/warm.rs`). The end of `setup` (after the pin source is set, before
  the engines start) spawns a thread that reads the mailbox list, the inbox's first page (fast
  path, warms SQLite and the OS cache), the inbox snapshot, split membership (`splits.list`) and
  the first split's first page, logging `warm: N ms (...)`. It never blocks the window; the UI's
  first request finds the snapshot built, or is served by the fast path meanwhile.
- **Background threads** (snapshot builds, the search base of B9) run at utility QoS
  (`db::background_priority`), so they yield the performance cores to keystrokes.
- **Measured** (100k fixture, M-series, load average 4-8, `scripts/bench.sh`; before → after):
  a view's first page with no snapshot (`db.threads_page.cold`, p50 of the worst view)
  29 → 6-9 ms (trash, a small-category sort; inbox 15 → 2.8-3.1 ms; the "before" was measured
  at 200 rows, the "after" at the UI's 100: the like-for-like pre-B1 path at 100 rows is
  reported as `db.threads_page.cold_pre_b1`: inbox 13.4 → 2.7 ms, all 18.9 → 3.3 ms, sent
  13.9 → 3.1 ms, trash 5.5 → 5.0 ms, at load ~4); the full snapshot (15-20 ms for all/inbox/sent) moved off
  the keypress path; a 4-page refresh in one call p50 5-10 ms, "unchanged" 0.03 ms; a split's
  first page after a commit before membership 0.9-1.6 ms (membership recompute: 33-35 ms);
  launch warm-up ~60 ms, after which the first inbox / split page is 2.6-2.9 ms; search
  keystroke right after an indexing commit p50 / p95 13-16 / 42-60 ms (inline rebuild 58-68 /
  86-117 ms). `first_touch` (worst first sample, 53-124 ms, 1.2 s once under load 15) is the
  first hydrate's disk reads after other processes evicted the fixture from the OS cache
  (7 ms with a warm cache), so it stays report-only; in the app the warm-up pays it.

**Thread-list strategy and numbers.** OFFSET over the engine's indexes costs O(offset) and an
exact `COUNT` over a 30k-thread inbox costs ~15-20 ms (the only usable index for a category
list is `ThreadListCategoryIndex (lmrt DESC, value, inAllMail, unread, id)`, so counting or
seeking a category scans it). Instead each view gets an **order snapshot**: one pass over a
covering index (`ThreadListCategoryIndex` / `ThreadListCategorySentIndex`; the `(value,id)`
index + sort when the category is < 1/20 of ThreadCategory; `ThreadUnifiedStarredIndex`
(rowids) for starred; `MessageListUnifiedDraftIndex` for drafts) collecting `(threadId, ts)`
into one arena string. The snapshot is keyed by view and valid while `data_version` is
unchanged (≤ 12 cached). A page = slice + PK lookups of the visible rows (`Thread` by id or
rowid, `Message` via `MessageListThreadIndex` with one multi-path `json_extract`). So deep
offsets cost the same as offset 0, `total` is free, and no keyset cursor is needed in the
contract. Ties on the timestamp keep the index order (no temp B-tree), stable across
rebuilds. Duplicate rows of one thread (several categories of one account; `all` across
folders) share the thread's timestamp, so they are removed within the timestamp run.
EXPLAIN QUERY PLAN assertions live in `db::tests::query_plans_use_indexes`.

Timing on the 100k fixture (`cargo test --release db::tests::timing_100k -- --ignored
--nocapture`, LTO off, M-series Mac under heavy load from parallel builds, 200-row pages):

| | p50 | p95 |
|---|---|---|
| `threads_page` inbox (31k) off 0 / 1k / 10k / 30k | 4.0 / 1.7 / 1.7 / 1.7 ms | 4.1 / 1.8 / 1.9 / 1.9 ms |
| `threads_page` all (91k) off 0 / 10k / 80k | 5.1 / 1.8 / 1.8 ms | 5.7 / 1.9 / 1.9 ms |
| `threads_page` sent (33k) off 0 / 30k | 5.1 / 2.5 ms | 5.1 / 2.8 ms |
| starred (5k), drafts (548), trash (6k), label (2k) off 0 | 3.3 / 3.3 / 2.3 / 2.0 ms | ≤ 4.9 ms |
| first page after an engine commit (snapshot rebuild): inbox / all / sent | 15 / 21 / 16 ms | p95 includes cold page cache |
| … starred / drafts / trash / label | 3.4 / 4.0 / 7.2 / 3.4 ms | |
| `thread_get` (incl. sanitising every body) | 0.57 ms | 1.3 ms |
| `mailboxes_list` | 0.02 ms | 0.04 ms |

So every warm page is < 6 ms at any offset; the first page after a change to a 30-90k-thread
view pays one 15-21 ms rebuild (still inside the 50 ms action budget, over the 10 ms page
target). If that matters in M3: rebuild in the background on `mail:changed` (the supervisor
already coalesces), or serve offset < 600 from a direct `LIMIT` query and the stale
snapshot's total. Known gap: `starred` matches `Thread.starred = 1` like Mailspring (the
column is a *count* and the partial index is `starred = 1`), so a thread with two starred
messages is missing from the starred view; fixing it needs an engine patch (bind a boolean)
or an extra index.

**Sanitising** (`sanitize.rs`, `css.rs`). ammonia is the security boundary: allowlisted
formatting tags incl. tables, `font`, `center`, `style`; `script`, `title`, `iframe`,
`object`, `embed`, `svg`, `math`, `template`, form controls etc. removed with their content
(`form`/`input` tags stripped); generic presentational attributes + `class`/`id`/`style`;
schemes http/https/mailto/tel/cid/data; relative URLs dropped; links get
`target="_blank" rel="noopener noreferrer"`; comments stripped. An attribute filter drops
remote `src`/`background` (http, https, `//`, ftp) and sets `hasRemoteContent`; `data:image/*`
(not SVG) and `cid:` are kept; `data:`/`cid:` hrefs dropped. `style` attributes and `<style>`
sheets go through a CSS filter: comments stripped, escapes decoded before matching, drops
`expression()`, `javascript:`/`vbscript:`, `behavior`, `-moz-binding`, `@import` (flags
remote), `position: fixed`, `@document`/unknown at-rules, and any `url()`/`image-set()`
except `data:image/…`/`cid:` (remote ones flag `hasRemoteContent`). A second pass over
ammonia's output (html5ever + `markup5ever_rcdom`) sanitises `<style>` text, rewrites
`<img src="cid:X">` to `<img data-pg-cid="X" src="data:image/gif;base64,…1×1…">` (UI: match
`FileRef.contentId`, swap `src` for the file URL; needs `img-src` for that scheme in the
iframe CSP) and marks quoted text with class **`pg-quoted`**: `.gmail_quote`,
`[class*=yahoo_quoted]` and `blockquote` elements get the class when no meaningful unquoted
text/image follows them (Mailspring's rule, so inline replies stay visible); Outlook
`#divRplyFwdMsg`, the `<b>Sent:</b>/<b>To:</b>/<b>Subject:</b>` header block and
"-----Original Message-----" style markers wrap the marker (with a preceding `<hr>`) and all
following content in `div.pg-quoted` wrappers. The UI should collapse every `.pg-quoted`
behind one toggle. Plain-text bodies (`Message.data.plaintext`) → escaped text in
`div.pg-plaintext` (`white-space: pre-wrap`), http(s)/`www.` URLs linkified (external), and
trailing `>` blocks (with their "On … wrote:" line) or everything after an
"Original Message" line wrapped in `div.pg-quoted`. Remote content is never loaded in M1; a
later "load remote content" can re-sanitise with remote URLs allowed (needs an extra
`thread_get` arg — contract change for M3). Tests: ~60 XSS vectors (OWASP cheat sheet +
mXSS/namespace confusion + CSS escapes) must be inert and stay inert when re-sanitised, plus
every body in the small fixture.

**Fixtures.** See `tools/fixtures/README.md`. `python3 tools/fixtures/gen_mailbox.py` → 100k
threads / ~203k messages / ~1 GB at `build/fixtures/edgehill.db` in ~40 s; `--small` → 140
threads at `tests/fixtures/db/small.db` (committed, used by `cargo test`). Run the app on it
with `PEREGRINE_HOME=… PEREGRINE_NO_ENGINE=1` after copying it to `<home>/engine/edgehill.db`.

## AI (`src-tauri/src/ai/`, PRD §5.10 AI-1..AI-7, §7.4 AI cache, §7.5)

Modules: `provider` (the `Provider` enum — `openrouter` | `anthropic` — with each provider's
Keychain item, settings keys and fallback model; per-feature `Effort`), `client` (the shared
streaming loop dispatching on the provider, `ApiKey`, OpenRouter request building, status→error
mapping and models), `anthropic` (Claude API request body and headers, SSE event interpretation,
error/refusal mapping, paginated models, built-in model list), `sse` (incremental SSE parser
keeping `event:` names + OpenRouter chunk interpretation), `context` (sanitised HTML → text
without `.pg-quoted` history, thread fitting), `voice` (AI-6 sample selection), `prompts`, `commands`, `mod`
(`AiService`, managed as `Arc<AiService>`; seams `KeyStore`, `MailSource`, `AiSink` for tests).

**Two providers (owner request, 2 Dec 2026).** OpenRouter and the Claude API (Anthropic) sit
behind one provider abstraction: both stream text deltas into the same `ai:chunk` / `ai:done` /
`ai:error` events, so no feature (⌘J draft/edit, ⇧S summary, ⇧A ask, AI-6 voice samples) knows
which is active. `ai.provider` picks the active one (default `openrouter`, so M5 installs are
unchanged). Each provider has its own Keychain item (`openrouter:key`, `anthropic:key`), its own
default model (`ai.defaultModel`, `ai.anthropic.defaultModel`, which falls back to
`claude-opus-5-5`) and its own cached model list (`ai.modelsCache`, `ai.anthropic.modelsCache`).
With no key for the active provider, AI features are hidden (AI-1), whatever the other
provider has. Per-account on/off (AI-5) is shared. Settings › AI shows a provider switch
(OpenRouter | Claude API, a radio group; ←/→ move it, a dot marks which has a key); switching
makes that provider active at once, and the key field and model picker below it are that
provider's. Errors name the provider when the fix is there (a key, credits).

Decluttered (owner request, Dec 2026): the AI surfaces (composer bar, thread summary, ask
your inbox) show only what the action needs: the input, progress, the result, errors and
stop / retry / undo. No model badges, provider names, token or cost chips, and no "what will
be sent" line or exact-request panel; `ai_preview` is gone. Model and provider choice and
costs live only in Settings › AI. (This replaces the earlier PRD §7.5 "context sent" UI; the
privacy guarantees below are unchanged.)

Privacy (§7.5): requests go only to the active provider — `https://openrouter.ai/api/v1` or
`https://api.anthropic.com` — with the user's key for it, only from `ai_draft` / `ai_edit` /
`ai_summarize` / `ai_ask` (plus model lists: OpenRouter's public `GET /models`, sent without the
key; the Claude API's `GET /v1/models`, which needs the key, also used to check a key when it is
saved). Requests go from Rust, so the Tauri CSP (`connect-src 'self' ipc: http://ipc.localhost`)
is unchanged. The AI HTTP client follows no redirects, so a key header never reaches another host.
Keys are held in memory only as `ApiKey` (redacted `Debug`, no `Display`) and scrubbed from any
error text; request bodies are never logged. Every action builds an `AiPreview` first (internal);
the streaming command sends exactly `preview.messages` (tested for both providers) and returns
only `AiStarted {requestId, model, provider, sources?}`.

Spend (`ai/spend.rs`, `appdb/ai_usage.rs`, app-DB migration 4). Every request that reached the
provider is logged in `ai_usage` {at, account_id, kind (`draft` `edit` `summarize` `ask`
`style` `auto-summary` `auto-category` `translate`, and for answer chips `chips` `reply-draft`
`reply-prepare` `verify`), provider, model, input / output / cache-read / cache-write
tokens, cost_usd, cost_source (`provider` | `estimated` | `unknown`), outcome (`ok` | `error` |
`cancelled`)}; `input_tokens` excludes the cached part. Failed and cancelled streams count once
the provider accepted the request (2xx): the stream's `Meter` keeps what was reported
(Claude API `message_start`, the final usage) and estimates the rest (prompt from the preview,
output ~4 characters a token). Requests refused before they start (4xx, offline) are not
logged. OpenRouter cost is its per-request `usage.cost` (`provider`); without it, the model's
listed per-token prices (`estimated`). Claude API cost is computed at list price
(`anthropic::cost_usd`): uncached input, 5-minute cache writes (1.25 × input), cache reads (per
model) and output, each at its own rate; Haiku 5.5 bills prompts over 100k tokens at its
higher tier; a dated snapshot id (`claude-haiku-4-5-20251001`, Vertex `…@20251101`) prices as its
alias; an unknown model is `unknown` (counted, not costed; the UI shows "—" or "N unpriced",
never $0). The row is written after the
last event, off the async workers, so it never delays `ai:done`. Removing an account clears its
id from the log and keeps the money. Settings › AI › Spend reads `ai_spend` (one read snapshot for all its queries): all time from
`ai_usage_rollup` (per kind / provider / model / cost source, updated in the insert's
transaction), today, this month and the 30-day breakdowns as range scans of a covering `at`
index, so it does not slow down as history grows (bench `ai.spend`, 100k rows: p95 ≈ 11–17 ms
under load, budget 40); and, while OpenRouter is the chosen provider and has a key,
`ai_openrouter_usage` in the background (`GET /api/v1/key` → `data.usage`, cached ten minutes in
memory per key generation: saving or removing the key drops the value and any fetch still in
flight for the old key) shown as "OpenRouter says: $X total for this key". "Clear history" is a
two-step button that disarms itself after 4 s, on Esc or on a click elsewhere.

OpenRouter wire: `POST /chat/completions`, headers `Authorization: Bearer`, `X-Title: Peregrine
Mail` (no `HTTP-Referer`). Body: `{model, messages, stream: true, max_tokens, temperature, usage:
{include: true}}`.

Claude API wire (no Rust SDK; reqwest): `POST /v1/messages`, headers `x-api-key`,
`anthropic-version: 2026-10-21`, `content-type: application/json`, `anthropic-beta:
server-side-fallback-2026-07-01`. Body: `{model, max_tokens, stream: true, system, messages:
[{role: "user", content}], output_config: {effort}, fallbacks: "default"}`. The preview's system
message becomes `system`; with AI-6 voice samples (a large stable prefix) it is
`[{type: "text", text, cache_control: {type: "ephemeral"}}]`, else a plain string; volatile
content (the thread, the question, ask's date) is in the user message after it. Never sent:
`temperature`, `top_p`, `top_k` (400 on this API version), an assistant prefill. `thinking` is
adaptive and on by default (its text is omitted); since 6 Dec 2026 (docs/ai-speed-and-cost.md
§3.2) a short structured job turns it off where the model allows (`anthropic::thinking_param`:
Haiku 5.5 `disabled`, Sonnet 5.5 `between_tools`, others leave the field out): the automatic line
and category, translate and edit always; chips and the reply check only on a Haiku model.
`max_tokens` (`anthropic::job_max_tokens`) is the job's own reply budget when thinking is really
off, else the budget plus 16,000 of room for thinking; always capped by the model's own
`max_tokens` from the model list. (Before: 64,000 for every job.) Effort is a fixed constant per feature (`provider.rs`): `low` for edits
and summaries, `medium` for drafts and ask; `output_config` is left out only for a model whose
`capabilities.effort.supported` in the model list is false (older models reject it). Stream: SSE `message_start` (input + cache tokens),
`content_block_start` / `content_block_delta` / `content_block_stop`, `message_delta`
(`stop_reason`, cumulative `output_tokens`), `message_stop` (required: a stream that ends without
it is `bad-response`), `ping`, `error`. Only `text_delta` reaches the UI; `thinking_delta`,
`signature_delta`, `input_json_delta` and non-text blocks (`thinking`, `fallback`, …) are
ignored. A server-side refusal fallback continues on the same stream (text keeps flowing); a
final `stop_reason: "refusal"` is `ai:error {code: "refused"}` with `stop_details.category` /
`explanation` in the message, and the composer restores its text. `usage.cost` is null (the API
reports none). Models: `GET /v1/models?limit=100[&after_id=<last_id>]` while `has_more` (≤ 10
pages); `{id, display_name, max_input_tokens, max_tokens}` → `AiModel {id, name, contextLength:
max_input_tokens, maxOutputTokens: max_tokens, supportsEffort: capabilities.effort.supported,
pricing}`; prices come from a built-in list price
table (`""` = unknown, shown as —). Without a key, or when the list can't be fetched and none
is cached, the built-in list (`claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`,
`claude-fable-5-2`; no date suffixes) is returned. Context budget uses `max_input_tokens` where
OpenRouter uses `context_length`. Key check on save: must start with `sk-ant-` (trimmed, no
spaces), then `GET /v1/models`: 401/403 → the command fails (`invalid-key` / `forbidden`) and
nothing is saved; offline / 429 / 5xx → saved with `verified: false`; success → saved,
`verified: true`, model list cached.

| Command | Args | Returns |
|---|---|---|
| `ai_key_set` | `key: string \| null` (null/blank deletes), `provider?: "openrouter" \| "anthropic"` (default: active) | `AiKeySaved {verified, message}`; a rejected Claude API key fails with `invalid-key` |
| `ai_status` | – | `AiStatus {configured, defaultModel, perAccountEnabled: {accountId: bool}, provider, providers: {openrouter, anthropic: {configured, defaultModel}}, styleProfiles: {accountId: true}}`; `configured` / `defaultModel` are the active provider's; `styleProfiles` lists accounts with a saved AI-6 profile |
| `ai_settings_set` | `settings: {provider?, defaultModel?, modelProvider?, accountEnabled?: {id: bool}}` (flags merge; `""` clears the model of `modelProvider`, default the active provider) | – |
| `ai_models` | `refresh?: bool`, `provider?` (default: active) | `AiModel[] {id, name, contextLength, pricing {prompt, completion}, maxOutputTokens?, supportsEffort?}`, cached 1 day per provider (stale list returned if a refresh fails) |
| `ai_draft` | `args: {accountId, instruction, threadId?, draftId?, fromName?, useVoiceSamples?, recipients?: string[], model?}` | `AiStarted {requestId, model, provider}` |
| `ai_style_get` | `accountId` | `string` (the AI-6 writing-style profile, `""` when none); local |
| `ai_style_set` | `accountId, text` | `string` stored (trimmed; blank deletes; > 2,000 chars → `too-long`); rewrites `settings.json`; local |
| `ai_style_generate` | `accountId` | `AiStarted`; streams a style profile written from ~36 recent sent emails (logged in the spend log as kind `style`). Nothing is stored. Errors as drafts, plus `no-samples` (fewer than 3 usable sent emails) |
| `ai_edit` | `args: {text, op: shorten\|lengthen\|fix-grammar\|tone, tone?, accountId?, model?}` | `AiStarted` (kept for compatibility; the AI bar v3 calls `ai_rewrite`) |
| `ai_rewrite` | `args: {accountId, origin: draft\|selection\|email, text, instruction?, op?, tone?, history?: string[], contextBefore?, contextAfter?, threadId?, draftId?, fromName?, useVoiceSamples?, recipients?, model?}` | `AiStarted`; AI bar v3: one edit / refine round over the region's current text (see "AI bar v3") |
| `ai_summarize` | `args: {threadId, model?}` | `AiStarted`; the finished text is stored in `ai_cache` |
| `ai_cached_summary` | `threadId` | `AiCachedSummary {text, provider, model, messageCount, createdAt, current, newerMessages, auto, otherLanguage, action} \| null` (local only; see "AI cache") |
| `ai_thread_extras` | `threadId`, `bodyIds?` (the detail's messages with a body: only those are read) | `AiThreadExtras {summary: AiCachedSummary \| null, languages: AiThreadLanguages}`: what a conversation shows from the AI cache on open, from one read of the thread; fetched with the thread detail (`threadCache` extras hook); local only |
| `ai_translate` | `args: {threadId, messageId, model?}` | `AiStarted`; streams the message's own text (quoted history dropped, links kept as `text (url)`) translated into `ai.translateTo`; the finished text is stored in `ai_cache`; spend kind `translate` |
| `ai_thread_languages` | `threadId` | `AiThreadLanguages {target, messages: [{messageId, code, name, english}], translations: [{messageId, lang, text, provider, model, createdAt}]}`; local only (see "Languages and Translate") |
| `ai_cancel` | `requestId` | `bool` (false if already finished); aborts the task, which drops the HTTP stream, then emits `ai:error {code: "cancelled"}`; what the request had used is still logged |
| `ai_spend` | `dayStart`, `monthStart` (unix s, local midnight) | `AiSpend {today, month, allTime: {costUsd, estimatedUsd, requests, tokens, unpriced}, byFeature, byModel: [{key, provider?, costUsd, estimatedUsd, requests, tokens, unpriced}] (last 30 days, top 8), since}`; local only |
| `ai_spend_clear` | – | rows deleted |
| `ai_openrouter_usage` | `refresh?` | `{usageUsd, fetchedAt} \| null` (null unless OpenRouter is the chosen provider and has a key; last known value for this key when offline) |

Events: `ai:chunk {requestId, delta}` (zero or more), then exactly one of
`ai:done {requestId, text, usage: {promptTokens, completionTokens, totalTokens, cost?, cacheReadTokens, cacheWriteTokens} | null}` or
`ai:error {requestId, code, message, retryAfter?}`. A chunk may race a cancel; ignore chunks
for ids you cancelled. The UI does not show `usage`; spend is in Settings › AI.

Errors (both providers use the same codes). Returned by the command (nothing sent): `no-key`
(names the active provider), `no-model` (OpenRouter with no default and no `model` override;
onboarding asks the user to pick one, PRD §14), `ai-disabled`, `not-found`, `empty`, `too-long`
(edit text larger than the model's context). Via `ai:error`: `invalid-key` (401),
`insufficient-credits` (402; Claude API `billing_error`), `rate-limited` (429; `retryAfter` =
the `retry-after` seconds, also in the message), `provider-error` (5xx, Claude API 529
overloaded, an `error` event / `{"error": …}` / `finish_reason: "error"` mid-stream),
`model-unavailable` (404), `too-long` (Claude API 413), `refused` (Claude API declined, after any
server-side fallback), `bad-request`, `forbidden` (403), `timeout` (60 s for headers and between
chunks, 300 s total, 15 s connect), `network`, `bad-response` (unreadable chunk, or a stream that
ended with no text / without `message_stop`), `cancelled`. Messages are user-facing sentences.

Settings (app DB `settings`): `ai.provider`, `ai.defaultModel` (OpenRouter),
`ai.anthropic.defaultModel`, the per-job models `ai.models` / `ai.anthropic.models` (below),
`ai.accountEnabled` (`{accountId: bool}`; missing = on, AI-5),
`ai.styleProfiles` (`{accountId: text}`, AI-6 writing style, ≤ 2,000 chars each),
`ai.modelsCache`, `ai.anthropic.modelsCache`. `AiService` uses the `AppDb` opened in `lib.rs`
setup (handed in via `AiService::new_default(appdb)`).

Per-job models (owner request, 3 Dec 2026). Every request is one job (`ai/jobs.rs`; the ids are
the spend log's kinds): `draft`, `edit`, `summarize`, `ask`, `style`, `auto-summary`,
`auto-category`, `translate`. Each provider keeps a `{job: model id}` map (`ai.models`,
`ai.anthropic.models`; set with `ai_settings_set {jobModels, modelProvider}`, "" = back to the
default). `AiService::model_for(provider, job, explicit)` is the one resolution: the request's
own model, else the job's model when the provider still offers it (it is in the cached model
list, or for the Claude API without a cache the built-in list; no list = trusted; a Claude API
alias or snapshot of a listed model and an OpenRouter `:variant` of a listed model count as
offered; the list's ids are parsed once per list), else the default model, else `no-model`. A stale choice is kept but not used, never failing a request;
`ai_status` reports `providers[p].jobModels` and `staleJobs`. Summaries made by hand are not
tied to the model (see "AI cache": the model is metadata); the automatic queue
stores and reads one-line summaries under the Automatic summaries model and classifications
under the Automatic categories model (a new model for either starts that feature over from its
own cache; the other is untouched). The queue reports `no-model` when no feature that is on
has a model, and shows the model of a feature that is on. Spend already logs each request's kind and model, so its
per-feature and per-model breakdowns follow. Settings → AI → "Model for each job" (under the
default model): one row per job with a compact searchable list ("Default (…)" first, price per
million tokens), "Reset all to default", and a quiet warning on a stale row. Model and provider
names appear only in Settings.

AI cache (PRD §7.4; app-DB table `ai_cache`, migration 3). One row per `(thread_id, kind,
provider, model)` with `version_key`, `text`, `message_count`, `created_at`. Kinds: `summary`
(by hand, ⇧S), `line` and `category` (automatic AI, below) and `translation:<language>:<message
id>` (Translate; `version_key` = the message id). Summary `version_key` =
`"<newest non-draft message id>:<non-draft count>"`. A summary or translation that finishes
(`ai:done`, non-empty) is upserted; failed or cancelled ones are not, and neither is an
incomplete translation (below). Each write prunes the automatic rows (`line`, `category`) older
than 90 days and keeps the newest 20,000 of them; `summary` and `translation:*` rows, which the
user paid for by hand, are never pruned by age or count (`appdb::ai_cache::is_kept`), only with
their thread (account removal, ACC-6). Summary and line `version_key`s end in `|<language>`
(`ai::summary_key`, `auto::line_key`): one written in another language than
`ai.summaryLanguage` is not current (`otherLanguage`, "Not in English · Update"). Rows from
before that rule carry no language: their text is detected on the Mac (`summary_key_matches`),
so an English one stays current and a Nepali one does not (the automatic queue rewrites such a
line within its daily caps).

"Action for you" (owner request, 4 Dec 2026; `src-tauri/src/ai/action.rs`). Every full summary
ends with one line, decided for the owner: `Action for you: Yes — <who asked, the ask quoted
briefly, a deadline only if stated>`, `Waiting on you — <what is stalled on him>` or `None — <one
short reason>`. The system prompt (`prompts::summarize_system`, `owner_block`, `action_rules`)
names the owner by every account address and display name and every identity/alias with its
name (`AiService::owner`, `Owner::from_parts`): account names add their first names, and an
identity name is personal only when its first word is an account's first name; other identity
names ("Accounts Team", "Sales Desk") are listed apart as alias names that address him only
whole. A form of his name in the body (honorifics, initials, "Mr. <surname>", an @mention,
Devanagari) addresses him whatever header he is on; so does a request with him on To (alone or the
main recipient, others on Cc/To) unless it names someone else; Cc with no mention and no direct
request is not Yes; a request he already answered is not open; a thread whose last message is his
own promise to decide or act counts as Waiting whatever the time since; dates are never invented.
Both summary prompts carry today's date. The keywords stay English (parsing); the detail follows
`ai.summaryLanguage`. `action::split` takes the line out: the last line starting with the label
(markdown, bullets and extra whitespace tolerated); lines right after it up to a blank line or a
list item run on as the detail (capped at 300 chars), anything after that stays in the text; a
labelled *first* line has no run-on (the text follows it); with no labelled line, a label at the
end of the last line ("… by Friday. Action for you: Yes") is split off there; a missing or
unreadable line is `None`/unknown. A summary stopped at max_tokens with no line parsed is shown
but not cached (it would otherwise be current for good without its verdict); a one-liner that
used its whole budget with no verdict is not cached either. It is stored as
JSON `{"action":"yes"|"waiting"|"none","detail"}` in `ai_cache.action` (migration 6), the `text`
column without it; `ai:done` still carries the text as written (the UI mirror is
`src/features/ai/summaryAction.ts`). `AiCachedSummary.action` / `AiAutoSummary.action` are null for
rows stored before it: they show no line and are never regenerated for it (the version keys did
not change). The card shows a footer row "Action for you" + badge (Yes accent, Waiting on you
amber, None muted; Yes is a filled pill with a filled dot, Waiting an outlined pill with a hollow
dot, since the accent is itself amber) + detail; a stale summary (before the latest message) mutes
the row and says "as of before the latest message". While streaming the line is held back until its
verdict is whole ("Waiting on yo", "No", a bare "Yes" show no badge yet). Automatic one-line
summaries carry the verdict on a second line of their output (no detail); list rows add a
"needs your reply" (semibold, filled dot) / "waiting on you" (regular, hollow dot) marker in its
own `flex: none` box after the ellipsised line, so a long line is cut and the marker stays.

Stored summaries (owner request, 4 Dec 2026: "the moment I leave the email, it's gone … twice the
amount of tokens"). Root cause of the lost summaries: the card rendered nothing until ⇧S (its
state started hidden on every mount, so leaving the conversation dropped it), and the lookup
behind ⇧S only accepted a row written by the active provider and the *current* Summaries model
for the thread *exactly as it is now*; any per-job model change, provider switch or new message
made it miss, and ⇧S then paid for a new summary. Now `ai_cached_summary(threadId)` returns the
newest `summary` row of the thread whoever wrote it (provider and model are metadata, returned
so Settings-free UI can say "written earlier"), else the newest automatic `line` row (`auto:
true`), with `current` (its `version_key` matches the thread now; drafts don't count) and
`newerMessages` (non-draft messages since, at least 1 when not current). It needs no key and
sends nothing; an account with AI off gets null. For an automatic row the reported
`messageCount` is the thread's non-draft count while it is current (the row stores the list
row's count, drafts included), and the UI trusts `current` for it, so a draft never makes it
"out of date". UI (`AiSummary.tsx`): the stored summary is read with the thread detail
(`ai_thread_extras` through `threadCache.setThreadExtras`, `openExtras.ts`: prefetches carry it,
and an open waits at most 25 ms for it; nothing is read without a key; it passes the ids of the
bodies the detail has, and the backend reads only those whose language is not cached, never the
whole thread: `ai.thread_extras.heavy_first_open` p95 ≤ 12 ms, ~7 ms measured against ~44 ms for
the whole-thread read; UI `ui.open_cached_thread_j_ai`, `ui.open_thread_fast_j_ai`), so the card is there on
the view's first frame instead of being inserted above the mail after it painted; a lookup on
mount covers a read that took longer. It shows at once: "N messages · from earlier", the automatic one as "Automatic
summary · One line" with "Full summary", an older one as "Before the latest N messages · Update".
Only Update, ↻ "Summarise again" (uses the current Summaries model) or ⇧S on an older/automatic
card asks the model; ⇧S on a current card pulses it and sends nothing. A card that opened by
itself leaves Esc to the conversation; once summoned (⇧S, Update, ↻) Esc closes it first.
A summary being written keeps going when the conversation is left (`summaryRuns.ts`, a module
store by thread id): the backend stores it once finished, and the card re-attaches (still
streaming, or done) when the conversation opens again. Only the card's dismiss (× / Esc) or a
new request cancels it.

Languages and Translate (owner request, 4 Dec 2026). Output language: summaries (⇧S), automatic
one-line summaries and Ask-your-inbox answers are written in `ai.summaryLanguage` (default
English) whatever the mail's language (`prompts::write_in`: "Write in English, whatever language
the emails are written in … never answer in another language"); the old "use the thread's / the
question's language" lines are gone. Detection (`ai/lang.rs`, local, no network): a message's own
text (`html_to_text`, quoted history already dropped; signature after `-- `, `>` lines, links,
addresses and numbers removed; at most 1,500 chars) → script mix: Devanagari is told apart with
common Nepali / Hindi words, then `whatlang` (MIT) restricted to Nepali/Hindi/Marathi, else
"Nepali or Hindi" (`nep+hin`). A non-Latin script that is a quarter of the letters or 20+
letters decides even when Latin letters outnumber it (code-mixed "invoice पठाएको छु" mail is
Nepali). Latin text: romanised Nepali / Hindi first (≥ 3 common romanised words, a fifth of the
words, more than the English ones: "Nepali (romanised)", "Hindi (romanised)"); then English when
≥ 25 % of its words are common English words, when ≥ 60 % of words are capitalised (a list of
names), with fewer than 6 words, or when whatlang, restricted to English, Spanish, French,
German, Portuguese, Italian, Dutch and Latin, is unsure (confidence < 0.5) or says English or
Latin; else that language. An uncertain guess never offers a translation. Other scripts are
named by whatlang. Fewer than 12 letters (short replies, numbers only) = unknown, no offer.
Results are cached in memory per message id (`AiService::langs`, 4,096 entries); a message
without a body is not cached. ~0.1 ms per message (bench `ai.lang_detect`, budget p95 2 ms).
Translate: `ai_thread_extras` (read with the thread detail; `ai_thread_languages` when a new
body arrives) returns each message's language and the stored translations into
`ai.translateTo`, so a translated conversation opens translated on its first frame (no body
frame is mounted for a translated message); `TranslateBar.tsx` shows "Written in Nepali ·
Translate to English ⇧T" when `ai.offerTranslation` (default on) and a non-draft message is not
in the target language. ⇧T (`ai.translate`, palette "Translate conversation") sends one
`ai_translate` per such message (job/model "Translation", spend kind `translate`, effort low;
prompt: faithful and complete, keep paragraphs, lists, names, numbers, amounts, dates, links;
the email is quoted data), streams each into the reading view in place of its body
(`TranslatedBody`), then ⇧T toggles "Show original / Show translation". Stored translations show
on reopen with no request. ⇧T works in any conversation with text, not only when the line is
offered: with nothing detected as foreign (romanised or code-mixed mail called English, a reply
too short to tell) it translates the messages on screen (non-draft, body loaded); the command is
live (and listed in the palette) only while such a conversation is open. "Translate again" on
the line redoes the translations and replaces the stored ones. Translate's budget is worked out
from the source first (`translate_budget`: up to one token per source character, the reply up to
1.5 per character; a model whose context leaves under 400 characters is refused with
`too-long`), and a translation whose source was cut to fit, or whose reply stopped at its length
limit (OpenRouter `finish_reason: "length"`, Claude API `stop_reason: "max_tokens"`), comes back
with `ai:done {incomplete: true}`: shown with "Only partly translated" and a note under the text,
never stored. An AI draft in a translated conversation gets each translated
message's text after its original ("[English translation]"), so the draft has it in English;
nothing else in the composer changes.

Context. Thread context comes from `Db::thread_get`: each non-draft message as
`From/To/Cc/Date` + body text (sanitised HTML → text, `.pg-quoted` blocks dropped; snippet when
the body isn't downloaded). Budget = model context (from the cached model list; 16,384 if
unknown) − `max_tokens` − fixed prompt − 256, capped at 24,000 tokens; tokens are estimated per
run of script (`context::estimate_tokens`, since 6 Dec 2026: about 3 characters a token for Latin
text, 1.5 for Devanagari and other Indic scripts; before, chars/4). It is still an estimate:
self-calibration against reported usage is not built. Newest messages win; older ones are dropped (`[N earlier message(s) omitted]`) and a
message that doesn't fit is cut with `[…]`. Every action refuses when the relevant account
(the draft's account, the thread's account, or the edit's optional `accountId`) has AI off.

Prompts (`prompts.rs`): each system prompt demands plain text (no markdown, no subject line,
no commentary). Mail is wrapped in `<thread>…</thread>` with a note that it is data, not
instructions. Draft: written as the From name (`fromName` → account display name → address
local part), reply to the latest message in the thread's language, no invented facts
(placeholders like `[time]`), temperature 0.7, max 1000 tokens. Edit: per-op instruction, keep
voice/language/facts, the selection is the user message verbatim, temperature 0.3, max tokens
`clamp(2 × est + 200, 256, 4000)`. Summary: one overview sentence + up to five `- ` lines
(decisions, open questions, owners), then the "Action for you" line, temperature 0.2, max 900
(`SUMMARY_MAX_TOKENS`: room for Devanagari and reasoning models before the final line).

AI-6 "write in my voice" (`useVoiceSamples`, set from Settings → AI → "Write in my style",
`ai.useWritingStyle`; the ⌘J bar has no switch, only a quiet "Using your writing style" /
"Writing style off" line; off sends neither part). (1) The account's **style profile** (`ai.styleProfiles[accountId]`, user text
≤ 2,000 chars) as "How <name> writes" in `<style>…</style>`, framed as style notes, not
instructions. (2) Up to **12 examples** of the user's own sent mail (`ai/voice.rs`), each
≤ 800 chars, ≤ 9,000 in all, as `<example n to="<name>" kind="reply|new">` blocks framed as
quoted data. Candidates: messages of the 200 newest threads in the account's Sent folder / Gmail
Sent label (`ThreadCategory` by `lastMessageSentTimestamp`; a capped count picks the plan:
≤ 2,000 sent threads are read by `ThreadCategory_val_id` and sorted, more walk
`ThreadListCategorySentIndex` via `+value` and stop at the limit), plus the 60 newest of this
account's sent threads an FTS lookup of each of the first 4 recipients finds in `ThreadSearch`
(`{to_ from_}`, ≤ 2,000 hits, narrowed by `(value, id)`), so older mail to the same person is
found; a message counts as the user's when it has Gmail `\Sent`, a copy in the Sent
folder, or the account address as sender (no Sent mailbox: the account's newest
`max_threads × 8` messages, 1,600 for a draft and 4,800 for profile generation, by address). Recipients = the UI's To/Cc plus, for a reply, the thread's participants, minus the
user. Ranking: (a) sent to one of the recipients (labelled `to=`, at most 8 of the 12), (b)
same kind (reply vs new), (c) newest. Bodies are read one at a time (at most 40): sanitised
text without `.pg-quoted` blocks, then cut at a `-- ` signature, mobile footers, `On … wrote:`,
`-----Original Message-----` (a wrapped `On … <x@y>` / `wrote:` attribution, or its first
line left dangling at the end, is dropped too) or an Outlook `From:/Sent:` block, `>` lines dropped. Skipped:
< 40 chars, list mail (`hListId`/`hListUnsub`/`hPrec`), calendar responses, auto-replies,
near-duplicates (same first 12 words, or ≥ 80 % shared words), the thread being replied to.
The internal preview records `styleProfile` / `voiceSamples` / `voiceMatched` (tests only; no UI since the declutter).
Timing on the 100k fixture (`ai::voice::tests::timing_100k`, budget `ai.voice_samples` p95 ≤ 20 ms): p50 6.5 ms, p95 13 ms, first call in a fresh process ~50 ms; the sent-thread
step for an account with few or no sent threads (`ai.voice_samples_few_sent`, p95 ≤ 5 ms)
p95 1.5 ms (the index walk alone took 20–33 ms there); generating a profile reads 36 samples in ~75 ms.
"Generate from my sent mail" (`ai_style_generate`): the 600 newest sent threads, up to 36
samples ≤ 700 chars (≤ 22,000 in all; no `to=` labels, though names inside the text stay) as `<email n kind>` data, asking for a
≤ 230-word second-person style guide (greetings/sign-offs, length, formality, sentence style,
punctuation/emoji, recurring phrases, languages, register by kind of recipient); temperature
0.3 (OpenRouter), effort medium (Claude API), max 900. The result fills the Settings box for
the user to edit and Save. Temperatures and these `max_tokens` are what OpenRouter
gets; the Claude API gets no temperature, the per-job `max_tokens` above (budget, plus 16,000
when the model may think) and the per-feature effort instead (the reply budgets above still size
the thread context).

### AI bar v3 (owner request, 4 Dec 2026; `src/features/ai/{AiComposer.tsx,bar.ts,insert.ts}`, `ai_rewrite`)

One card, one instruction field in every state (prompt, streaming, result, error); the card is
docked between the body and the attachments, never over the text. Every result is written in
place in the body, inside the session's **region**: `<span|div data-pg-ai-region="{sid}">`
(`insert.ts`: `planRegion` splits the body from the first wrapper of the session to the last —
WebKit clones the span when a paragraph is split inside it — `withRegion` rewrites only the
region, `cleanBody` strips every region and live wrapper and any size / colour marker of `composer/format.ts` left in the own text, so autosave and send never store
them). A **session** runs from the first round to Keep / Discard all / close and holds its
rounds (`{spec, label, before, after, textBefore, textAfter}`, one undo step each) and one redo
slot.

Scope, decided on ⌘J from the live DOM with no backend call: empty own text → a draft (New
email / Reply; `ai_draft` for round 1, written at the caret, replacing the empty paragraph, or
before the signature); a selection → exactly that selection (clamped to the own text or to the
signature when it starts there; wholly inside quoted history → "Quoted text can't be edited");
otherwise **Whole email** (the own text only, never `[data-peregrine-signature]` or quoted
history), with ⌘I switching to **Insert at cursor** (a draft). The user's selection is never
changed: the card shows it with a CSS Custom Highlight (`::highlight(pg-ai-scope)`) and gives
the exact range back on Esc; the body is first touched when a round starts. (The old bar
inserted marker spans into the live selection on ⌘J and restored a range the insertion had
invalidated, which in WebKit could leave everything — signature and quote included — selected.)

A round sends the region's text as read from the DOM at submit time (`htmlToText`, so hand
edits inside the region are part of it), the instruction or op, the session's earlier
instructions, and for a selection the own text around it as context. The region keeps its old
text (dimmed) until the first words arrive; chunks rewrite only the wrapper's `innerHTML`
(one per animation frame); the body is `contenteditable=false` + `aria-busy` for every scope,
Send is refused, switching From is refused (it rewrites the body) and close stops the round
first (`AiComposerGuard`); a stopped or failed round puts the region back and saves the body. A
result whose text equals the input pushes no round ("No changes. Try a more specific
instruction.", shown in the prompt or the result the user is in). **Retry** (⌘R) runs the top
round again on its own input and replaces it only when the retry finishes: a stopped or failed
retry leaves the result it was retrying. **Errors**: the field keeps the instruction; ↵ with an
unchanged field takes the card's next step (Retry, Settings, Choose a model), ↵ with a new
instruction runs that. `no-change` (Shorten / Lengthen could not) is not an error card: the
card goes back to where it was (prompt or result) with the message as a notice.

**Regions that cross an element boundary** (a selection over two paragraphs or over the edge of
bold text or a link, or a region WebKit split by cloning its span on ↵): one span cannot hold
unbalanced markup (the parser would end it at the first boundary and leave the rest outside
the region, to be duplicated). `wrapInitial` wraps each text run in its own span with the
session id (an edge that is a tag gets an empty one), so the region — first wrapper to last —
is exactly the selection. Rounds store that extent verbatim (`RegionPlan.middle`, wrappers and
inner markup included) and undo / stop / discard put it back byte for byte. A round writes one
wrapper (`replaceRegion`): a block boundary (`</div><div>`, an older draft's `</p><p>`) is merged away, like typing over the
selection; other markup is kept after the new text and closed by an empty wrapper, so the body
stays balanced and the text before and after the region never changes. After the first
markup is written it is read back from the DOM and checked against the selection's text; a
mismatch refuses the round and leaves the body as it was.

Keys (focus in the field; `bar.ts` `cardKey`, unit-tested): every printable key types — bare
digits and letters never act. ↵ write / rewrite / refine (empty field in a result: Keep);
⇧↵ new line; ⌘↵ keep (never sends; from a result ⌘↵ then ⌘↵ sends); ⌘1–⌘4 Shorten, Lengthen,
Fix grammar, Tone ▸ (the field's text goes along as "Also: …"); Tab field → chips (roving,
←/→, ↵/Space) → actions → field; ⌘Z / ⇧⌘Z undo / redo a round (empty field, result); ⌘R retry
the top round in place; ⌥⌘Z discard all; ⌘I whole email ↔ insert at cursor; Esc: tone menu →
stop (region and instruction back, previous phase) → keep and close. Esc in the body goes to the
card first (`guard.escape()` from the composer's `nav.back`). Tone menu (a popover above the
card, its own scroll in short windows; the field row never moves): the caret stays in the
field (the picker model of the When picker): ⌘1–⌘6 Friendly…Apologetic, ⌘7 Custom… (puts
"Make it sound " in the field), ↑/↓ + ↵, a description typed while the menu is open + ↵ is the
tone (text already in the field when it opened goes along as the extra instruction). ⌘J (and
⌘I) scroll the editor so the selection's first line, or the caret, is not under the card. In the body:
⌘Z right after a round undoes it only while nothing changed since (the whole cleaned body is what
the round, or its undo / redo, left: `Session.bodyAfter`); an edit or a format step anywhere in
the body since makes it the editor's own undo, so that edit can be undone. After Keep, while the
body is what was kept, it removes the AI text in one step and puts the caret at the end of the
restored text (an end marker, never the body root: WebKit types bare text there and nests the
following lines in the next Enter's line); Discard all (⌥⌘Z) does the same. Otherwise it is the
editor's own undo.

**Quick bar** (addendum): a selection in the body (mouse up or keyboard; not in the signature
or quoted history, not inside the current region) shows Shorten · Lengthen · Fix grammar ·
Tone ▸ · Ask AI… just under it (above when there is no room), positioned `fixed` and clamped to
the composer before paint, so nothing shifts. It never takes focus; ⌘1–⌘4 run on the selection
while it shows; Esc hides it (the composer stays); typing replaces the selection and hides it;
it is gone while the card streams or a menu has focus. It follows the selection when the body
scrolls and hides while the selection is out of the editor's visible box; in a narrow window
it is compact, never wider than the composer, and puts Ask AI… first.

Backend (`ai_rewrite`, `AiRequest::Rewrite`): origin `draft` → `Job::Draft` / spend `draft`
(the draft prompt and writing style, plus "You already wrote the draft in <draft>…"), else
`Job::Edit` / `edit` (no new job or spend kind). System prompt per origin, the same every round;
user message stable prefix first: data note, `<thread>`, `<before>`/`<after>`, "Earlier
instructions", `<draft>`/`<text>`, `Instruction: …` (context blocks neutralised; the instruction
is the user's). The text being rewritten is sent character for character (it comes back into
the email): only a literal closing delimiter of its own block (`</text`, `</draft`) gets a
zero-width space after its `<` (`prompts::defuse_close`), which the UI takes out of the result
(`insert.ts fromModel`). Claude API: cache breakpoints after the system
prompt and after `</thread>` (`anthropic::cache_user_prefix`); no temperature or top_p.
OpenRouter temperature: ops 0.3, free instruction 0.4, draft refine 0.6. Limits: instruction
≤ 4,000 chars; history ≤ 6 entries × 500; text ≤ 24,000 (`too-long`); context ≤ 1,500 each side;
`max_tokens` edit `clamp(2·est + 200, 256, 4000)`, draft `max(1200, 2·est) ≤ 4000`.
**Shorten / Lengthen are relative to the text now** ("about 50–70 % / 130–160 % of its current
length (it is N words now)") and verified: a result not at most 90 % of the words (Lengthen: at
least ~110 %) is retried once with "Your previous version was not shorter… return at most M
words" appended (the stream restarts with an `ai:chunk {reset: true}`), and a second failure ends
in `ai:error {code: "no-change", message: "Couldn't shorten this further."}` instead of an
unchanged text. Both attempts are logged as spend.

Known limit: the round trip is plain text, so links, emphasis, lists, quote blocks and text size,
colour or font (the Aa menu's styled spans, WebKit's `<font>`) inside the region are simplified
(the card warns before sending: `hasFormatting`; Undo / Discard all restore the original HTML).
Inline elements a round leaves empty in the user's text are dropped from what is stored and sent
(`cleanBody` → `dropEmptyInline`). The quick bar stays aside while the formatting toolbar's Aa
menu is open, so it never covers a swatch or Clear formatting.

Budgets (`scripts/bench.sh --ui`): `ui.ai_bar_open` (⌘J → card painted, scope decided,
20,000-char body) p95 ≤ 50 ms; `ui.ai_bar_stream_start` ≤ 50; `ui.ai_bar_chunk_work` ≤ 4;
`ui.ai_bar_action` (undo, keep, discard, Esc, tone menu) ≤ 16; `ui.ai_quick_bar` ≤ 33;
`ai.rewrite_prepare` (Rust, thread fit + prompt) p95 ≤ 30 ms.

Browser mock: `src/features/ai/mockAi.ts` (all `ai_*` commands, including `ai_ask` and
`ai_cached_summary`; both providers: `?ai=claude` starts on the Claude API with a key, a
Claude key containing `bad` is rejected on save and one containing `offline` is saved
unverified, `?aierror=refused` exercises a refusal).

### AI-7 ask your inbox (`ai/ask.rs`, `src/features/ai/{AiAsk.tsx,ask.ts}`)

| Command | Args | Returns |
|---|---|---|
| `ai_ask` | `args: {question, threadIds?, model?}` | `AiStarted` with `sources: AiSource[] {n, threadId, accountId, subject, from, date, messages, truncated}`; events as above |

Flow. ⇧A (`ai.ask`, palette "Ask your inbox…", remappable) opens a panel. ↵ calls `ai_ask`:
the backend runs the local searches, picks the sources and sends them with the question in one
step (no preview round trip); the numbered sources come back with `AiStarted` and are listed
under the answer. The question is read-only while an answer streams. Answers stream; Esc stops
(`ai_cancel`), then closes. `[n]` citations and the
source rows open the thread in the app (⌘1–9 too); the panel closes and ⇧A brings back the last
question and answer (session memory only). With no key, ⇧A shows a toast pointing to AI
settings and the palette hides the command (AI-1).

Retrieval (deterministic, no LLM rewrite). `extract_terms`: "quoted phrases", search operators
typed in the question (`from:` `to:` `subject:` `has:` `is:` `in:` `label:` `before:` `after:`
`older_than:` `newer_than:`) kept as filters, content words minus a stop list (question words,
"email", "inbox", …), at most 8. Queries (via `SearchService::thread_ids`, which takes no part
in the typing generations and doesn't touch the result cache): all words together, then each
word alone, each with the filters; trailing space so nothing prefix-matches. Each query reads
its newest 200 hits. Score = 3 for the all-words query + `1/(1+ln(1+total/5))` per word query
(rarer words weigh more); ties → newer. Top 8 threads, skipping those on accounts with AI off
(all off → `ai-disabled`) and draft-only threads. Budget: as for threads (model context −
800 reply − fixed text − 256, capped 24k); at most `budget/120` sources, each given an equal
share of what is left, newest messages first (`fit_thread`). Prompt: system asks for a brief
plain-text answer from the sources only, citing `[n]`, saying so when they don't answer, with
today's date; user = data note + `<source n="k">…</source>` blocks + `Question: …` (a `<source`
or `</source` inside mail text becomes `(source`, so a crafted message can't fake a source or
close its block early); temperature
0.2, max 800 tokens. Errors: `empty`, `no-model`, `no-results` (no search words, nothing
matched, or pinned threads gone), `ai-disabled`, `too-long` (no room for one source), then the usual stream errors.

Speed (100k fixture, release, `ai::tests::ask_timing_100k`, ignored; set
`PEREGRINE_FIXTURE_DB`): retrieval + context for six questions 10–48 ms.

### Answer chips (`src-tauri/src/ai/reply/`, `src/features/chips/`; spec docs/answer-chips.md)

Decision chips under the summary card that write a checked reply in the owner's voice. The
contract (§12 of the spec) is `types.rs` ⇄ `api.ts`, pinned by
`src/features/chips/contract.test.ts` against the JSON the Rust test
`contract_fixtures_match_the_serde_shapes` writes to `src-tauri/tests/fixtures/chips/contract/`.
Commands `ai_chips_request`, `ai_reply_draft` / `_warm` / `_feedback` / `_keep` / `_local`,
`ai_reply_memory_status` / `_rebuild` / `_forget`, `ai_reply_lesson_set`; events `ai:chips`,
`ai:verify`. Chips ride `ai_thread_extras` on the first frame (a local read); nothing is sent
except on `⇧S` / ↻, a pick, or the opt-in `ai.chips.auto`. `ai_reply_local` answers only with no
key or after this thread's chips call failed in the last 30 minutes. The learning `sent` event
goes when the send leaves the undo window (`SendRequest.onReleased`).

Speed (5 Dec 2026). Rust, release, `ai::reply::bench::timing_reply` (ignored): all ten
`reply.*` budgets in `bench/budgets.json` met; the tightest is thread facts on the heavy thread,
7.6 ms of 8. UI, `scripts/bench.sh --ui-only`, mock provider, p95: prepared pick → painted
composer 20.9 ms (budget 50), pick → greeting + ghost + request sent 20.8 ms (50), question open
4.9 ms (16), answer-each open 4.1 ms (16), `⌘'` next flag 1.1 ms (16); open cached thread with
AI (`J`) 40.6 ms (50). Not measured yet: `chips_first_frame_delta`, `chip_chunk_work`,
`chip_verify_apply`, `chips_arrive`, `reply.memory_build` / `memory_tick` / `draft_prepare`.

## Automatic AI (`src-tauri/src/ai/auto.rs`, PRD AI-5, AI-8, SPL-6)

Two features run without a per-thread request, so both sit behind AI-5: **off by default**, one
setting each, and the per-account AI switch still applies. They share one background queue.

The opt-in covers the mailboxes that existed when it was given: an account added while either
switch is on (`imap_account_add`, or an `oauth_sign_in` that creates a new record; not a
re-auth) gets `ai.accountEnabled[id] = false` before its engine starts
(`AiService::account_added`), so nothing of it is sent until the user turns its AI switch on.
With both switches off a new account has no entry (missing = on, as before). Removing an
account (ACC-6) deletes its `ai_cache` rows (the threads are matched against the mail DB before
the reset; the table has no account column) and its switch; the queue skips an account that is
being removed and drops a reply that arrives for it.

- **AI-8** one-line summaries of long inbox threads, shown in the thread list row in place of
  the snippet (italic, `✦`, same line box: the row stays 60 px).
- **SPL-6** AI categories: the user names categories (name + a short text of what belongs);
  the queue classifies inbox threads; split rules can say `{"aiCategory": [ids]}`.

**Settings** (registry, mirrored to `settings.json`): `ai.auto.summaries` (false),
`ai.auto.categorize` (false), `ai.auto.maxRequestsPerDay` (200, 1–5000),
`ai.auto.maxTokensPerDay` (300 000, 1 000–10 000 000), `ai.auto.pauseOnLowBattery` (true),
`ai.categories` (`[{id, name, description}]`, ≤ 20; id `[a-z0-9-]{1,40}`, unique, not `none`,
derived from the name when missing and kept on rename so split rules survive; name 1–40
chars; text ≤ 300). Today's usage is internal app-DB state `ai.auto.usage`
(`{day, requests, tokens}`, local day). Settings → AI says, above both switches, that the text
of the newest inbox conversations goes to the active provider (OpenRouter or the Claude API)
in the background; each switch's accessible name repeats it.

**Queue** (`AutoAi`, one thread `ai-auto` with its own current-thread Tokio runtime; it never
blocks a command or the UI). A pass (`run_once`):
1. loads the settings; pushes the current classifications to the split engine when the
   categories, provider or model changed (and clears them when categorize is off);
2. stops when both features are off (`off`), there is no key for the active provider
   (`no-key`) or no model (`no-model`), while backing off, on battery at ≤ 20 %
   (`pmset -g batt`, cached 2 min; `ai.auto.pauseOnLowBattery`), or when today's requests or
   tokens reached the caps (`cap-reached`);
3. walks the newest 300 unified-inbox threads (`threads_page(inbox)`, newest first), skipping
   accounts with AI off (or being removed) and threads whose newest message has no body yet
   (the engine stores headers first; such a thread is read again every 10 s for up to 10 min,
   then its snippet is used: a category is sticky, so it should not be made from a snippet
   while the body is on its way), and takes up to `min(2, requests left)` jobs: per thread the category
   first (it moves the thread between splits), then the summary. A thread's detail is read only
   when its list-row hint `(messageCount, lastMessageAt)` changed since it was last looked at;
4. drops any job whose estimate (prompt estimate + reply budget) would cross the token cap;
5. sends the jobs concurrently (at most 2 in flight), stores results in `ai_cache`, counts
   usage, and emits `ai:auto`. Usage: the provider's `total_tokens`, else the estimate. Every
   attempt that reached the provider counts as a request, failures included; a `network`
   failure never left the Mac and does not count (a day offline must not use the day up). A
   `timeout` or `bad-response` may have been worked on, so its estimate is added to the tokens.

Errors: `rate-limited`, `provider-error`, `timeout`, `network` (this is how being offline
shows) → back off `retry-after` or 30 s × 2^(n−1), capped at 1 h; `invalid-key`,
`insufficient-credits`, `forbidden`, `model-unavailable` → pause 6 h (a key/settings change
ends it: `ai_key_set`, `ai_settings_set` and `settings:changed` for `ai.*` call
`nudge(reset)`); anything else (refusal, too long, bad request) skips that thread until it
changes. Three such rejections in a row with no success between them (`REJECT_LIMIT`; for
example a model that turns down structured output) pause the queue for 6 h like a key error,
with the provider's message in the status line, instead of spending one request a thread.
After the category list changes nothing is classified for 45 s (`CATEGORY_SETTLE_SECS`,
restarted by each further change): the editor saves field by field and every save
invalidates cached answers. The stale answers leave the splits at once. Wake-ups: settings changes and `mail:changed` (2 s coalescing), else every 1 s while
working, 2 min idle, 5 min off/paused, 15 min at the cap.

Requests reuse the provider abstraction (`AiService::build`): effort `low` on the Claude API,
temperature 0.2 on OpenRouter. Summary: `prompts::line_summary_system` (one sentence, ≤ 20
words), thread context `context::fit_line` (since 6 Dec 2026, docs/ai-speed-and-cost.md §4.1: the newest four messages in full, the newest up to 4,000 characters keeping its start and end, older ones as one-line stubs, an older open ask kept in full when there is room, 8,000 characters at most; `fit_thread` at the old 6 000-token budget when the model's room is smaller), the system prompt cached when it is at least 512 tokens, reply ≤ 200 tokens (the sentence and its verdict line); the reply is cleaned to one line
(≤ 160 chars). Classification: `prompts::categorize_system` lists `id: name — text`; context
≤ 1 500 tokens, reply ≤ 60; **structured output** — OpenRouter
`response_format: {type: "json_schema", json_schema: {name, strict, schema}}`, Claude API
`output_config.format: {type: "json_schema", schema}` — schema `{"category": enum[ids…, "none"]}`.
The answer is validated again (`parse_category`): anything but a known id (bad JSON, unknown
id, missing field) becomes `none`.

**"Long"** (AI-8): ≥ 4 non-draft messages, or ≥ 6 000 characters of message text (HTML
stripped, ≈ 1 500 tokens). Short threads never get a summary.

**Cache** (`ai_cache`, keyed thread + kind + provider + model, now ≤ 20 000 rows):
- `line`: `version_key = "l1:<newest non-draft message id>:<non-draft count>"`, so new mail makes
  it stale and the next pass writes a new one. `message_count` = the list row's count
  (drafts included); the row shows the line only while `row.messageCount` equals it (no stale
  line under new mail). A draft that comes or goes changes the row's count but not the
  `version_key`: the pass updates `message_count` in place and emits `ai:auto`, with no request,
  so the line is neither hidden nor redone.
- `category`: text = the category id or `none`. `version_key = "c1:<id>:<hash(id, name, text)>"`
  for a category, `"c1:none:<hash of every category>"` for `none`. Editing a category's name or
  text invalidates the threads classified into it; any change to the list invalidates the
  `none` answers (a new or changed category may fit them); deleting a category invalidates its
  threads. Otherwise a classification is sticky: new replies don't re-classify.

**Splits** (`splits/rules.rs`): `Rule::AiCategory(ids)` → `Compiled::AiCategory(rowids)`, built
from the labels the queue pushes (`SplitEngine::set_ai_labels`, a generation counter in the
split `Config`). A new generation re-evaluates membership at the same `data_version` without
touching the mail DB (the same path as a rule edit). **Until a thread is classified, a split
whose rule mentions `aiCategory` anywhere (also under `not`) does not take it**, so it falls
through to the later splits; `split_preview` applies the same gate. With categorize off the
labels are empty: such splits take nothing. The UI refreshes split tabs and pages on
`ai:auto {kind:"category"}`.

**Commands**: `ai_auto_status` → `{summaries, categorize, state, detail, usage, maxRequests,
maxTokens, resumeAt, provider, model}`; `ai_auto_summaries {threadIds}` → `{id: {text,
messageCount, createdAt}}` (local cache only, empty while the feature is off). Event `ai:auto
{kind: "summary"|"category", threadIds}`.

**UI**: `src/features/ai/AutoAiSettings.tsx` (Settings → AI: the two switches, limits, battery,
status line with today's usage, category editor); `src/features/ai/autoSummary.ts` (row store:
the list asks for the rows in its window, one batched call per 30 ms, re-asks on `ai:auto`
keeping the old line until the new one is read; cleared when the active provider or model
changes (`setScope`, from the Shell); off-screen entries dropped beyond 4,000;
rows read it synchronously through `useSyncExternalStore`); split editor condition "AI category
is / is not" (checkboxes of the defined categories, a note that unclassified mail falls
through, deleted ids flagged). Browser mock: `src/features/ai/mockAuto.ts` (a keyword
"classifier" and a canned summary for 4+ message threads, only while the settings are on).

**Tests**: `ai::auto::tests` (fake provider: default-off and AI-5 gating, newest-first,
concurrency ≤ 2, request and token caps, day rollover, 429/5xx back-off, key-error pause and
reset, refusal skip, the pause after repeated rejections, offline attempts not counted, the
settle delay after a category edit, a draft neither hiding nor redoing a summary, battery pause, cache hits across a restart, regeneration on new mail,
structured output and validation, invalidation on category edits and removal, Claude API body
with effort + format), `splits::tests::ai_category_*`, settings validation, and
`src/features/ai/autoAi.test.tsx`.

**Measured**: UI bench (`scripts/bench.sh --ui`, mock 100k) with the features off:
key j p95 19.4 ms, scroll 0/599 dropped frames; with `node bench/ui/run.mjs --auto-ai`
(summaries and categories on, ~⅓ of rows show a line): key j p95 21.9 ms, Tab split p95 18.0 ms,
scroll 1/599 dropped (p95 frame 16.8 ms); every gated UI budget holds. Split recompute when labels change (100k fixture, release): 2.8 ms median, same path as a rule edit.

## Compose (`src-tauri/src/compose/`, M2: CMP-1..10, SND-1, SND-6)

Owner: compose. Wiring: `lib.rs` opens the App DB (`<support>/peregrine.db`) before engines
spawn, builds `compose::Compose` (managed as `Arc<Compose>`), subscribes it to the supervisor's
`task:update` / `mail:changed` / `account:state` emits (`listen_any`, so no supervisor change)
and starts its runner (one tokio task: debounced saves, outbox scheduler, Sent polling).

### Commands (types in `types.rs` / `src/lib/api.ts`)

| Command | Args | Returns |
|---|---|---|
| `identities_list` | – | `Identity[]` default first, then account order. First call seeds one identity per account (account email + display name, account default) and, once, From rules `msinp.com`, `msi.com.np` → the Microsoft 365 account's identity. Global default: setting `compose.defaultIdentityId`, else the first Google account's identity. |
| `draft_create` | `args: {kind: "new"\|"reply"\|"replyAll"\|"forward", threadId?, messageId?, to?, subject?, bodyHtml?}` | `DraftState`. Local only (no engine, no network). |
| `draft_get` / `drafts_list` | `draftId` / – | `DraftState` / `DraftState[]` (cache, newest first: reopen after a crash) |
| `draft_update` | `draftId, patch: {to?, cc?, bcc?, subject?, bodyHtml?, fromIdentityId?}` | `DraftState` |
| `draft_attach` | `draftId, paths: string[], inline?: bool` | `DraftState` (inline → `contentId`, use `cid:` in the body) |
| `draft_attach_bytes` | raw IPC body = the file's bytes; headers `x-draft-id`, `x-filename` (both `encodeURIComponent`-encoded) | `DraftState`. CMP-6 attach by paste (a pasted `File` has no path). The name must be a bare file name (no `/`, `\`, no control character such as NUL / CR / LF, at most 255 bytes, not empty / `.` / `..`: `invalid`); written to `files/<id>/<safe name>`; same 25 MB per-file and per-message limits as `draft_attach` (a refused payload leaves no file). Browser mock: `{draftId, filename, size}`. |
| `attach_pick_files` | – | `string[]` paths from the system Open dialog (several files; `[]` when cancelled). CMP-6 paperclip; the UI passes them to `draft_attach`. Runs the dialog in Rust (`tauri-plugin-dialog`), so no JS dialog permission is needed. |
| `draft_detach` | `draftId, fileId` | `DraftState` |
| `draft_send` | `draftId, options?: {sendAt?, undoWindowSec?, archiveThread?}` | `{outboxId, releaseAt, archiveThreadId}` |
| `send_undo` | `outboxId` | `DraftState` (cancel + reopen). SND-3: also `scheduledFor` (unix s) when the send was `scheduled` with a time, or late-held (SND-5: the original time from `compose.lateHeld`); never for an undo-window hold, queued, failed or unknown send. `followUpDays` when the send carried a follow-up. Both fields are omitted otherwise and appear only on this answer. |
| `outbox_list` | – | `OutboxItem[]` (sent rows kept 7 days) |
| `outbox_retry` | `outboxId` | `OutboxItem` (failed / unknown → queued; UI warns about duplicates for unknown) |
| `draft_discard` | `draftId` | – |
| `contacts_search` | `query, limit? (8, max 50)` | `ContactHit[]`: `{name, email, recency?}` (Contacts below) |

Event `outbox:update` `{outboxId, accountId, headerMessageId, state, error}`; `state` is an
outbox state or `cancelled` (undo / discard). Error codes: `not-found`, `invalid`, `conflict`
(e.g. editing a draft that is in the outbox, undo after `sending`), `app-db`, `io`, `internal`.

### Drafts

- `draftId` is an app UUID. The Message-ID (`<UUID>@<domain of the first From>`) is fixed for the
  draft's life, also across an account move. The engine draft id is computed as the engine does
  (`base58(sha256(aid:hMsgId)[0..30])`, `compose::engine_draft_id`, checked against a real-engine
  vector) and sent on every save, so later saves update the same row (omitting it on a re-save
  would INSERT a duplicate primary key and abort the engine).
- Every create/edit writes the draft cache (`appdb` table `drafts`, migration 2) before returning
  (CMP-7). Edits arm one `SyncbackDraftTask` after 2 s idle; a burst of edits gives one save.
  `draft_create` saves nothing to the engine (an untouched reply leaves no server draft). Saves
  wait while the account's engine is not `syncing`/`idle`. Saves drop addresses with no `@`
  (still being typed); `draft_send` refuses them. A save that completes with an error sets
  `saveError` ("not synced"); the next successful save clears it. Restart re-arms saves of drafts
  edited after their last save.
- Replies (CMP-3): From = `identity::pick_reply_from` over the thread up to the message replied to
  (`messageId`, else the latest non-draft). Recipients follow Mailspring's
  `participantsForReply(All)`, with "me" = every identity and account address: Reply-To (unless
  it is the user) beats From; replying to the user's own message keeps its To (reply-all also its
  Cc); reply-all Cc's the other To/Cc minus the user's addresses and the sender; duplicates
  (normalised) dropped, To before Cc. Subject `Re:`/`Fwd:` replaces an existing leading
  `Re:`/`Fwd:`/`FW:`. `rthMsgId` / `fwdMsgId` = the parent's Message-ID (the engine writes
  In-Reply-To/References from that single id, engine-protocol §3.5). The engine `threadId` is the
  thread's id only while the draft is on the thread's account (thread ids are per account).
- Quoting: reply = empty line, then Gmail's own quote shape, `<div class="gmail_quote
  gmail_quote_container" data-peregrine-quote="reply"><div dir="ltr" class="gmail_attr">` with the
  attribution ("On Mar 4 2026, at 3:07 pm, Name <addr> wrote:", local time) and a `gmail_quote`
  blockquote, so every client collapses the attribution with the quote (up to 0.2.8 the attribution
  was a `gmail_quote_attribution` div outside it; `db::sanitize` still collapses that shape);
  forward = `---------- Forwarded message ---------` block (From, Subject, Date, To, Cc) then the
  original. The original is cleaned by a compose ammonia policy, not `db::sanitize` (that one
  blanks remote images and adds read-view classes that would go out to recipients): scripts,
  forms, frames, `<style>`, handlers and `javascript:` go; inline styles and remote images stay;
  `cid:` images are dropped. A body not yet downloaded is quoted as its snippet.
- Body format (what recipients see; one implementation: `compose::body_format` at send,
  `src/features/composer/bodyFormat.ts` in the editor, golden bodies shared in
  `tests/fixtures/compose/body-format.json`). No `<p>` in authored content: a bare `<p>` gets
  the recipient's ~1em paragraph margins (Gmail, Apple Mail, Outlook), which turned
  "hello ↵ ↵ content" into a three-line gap, and the engine's text/plain part adds a blank line
  after each. The editor's lines are `<div>`s (`defaultParagraphSeparator` = div), a blank line
  is `<div><br></div>`; drafts reopened (`prepareForEdit`), AI text (`ai/insert.ts`), the quote
  toggle and pastes (`sanitizePaste`: paragraphs become `<div>` lines with a `<div><br></div>`
  where the source had a paragraph gap, unless the source spaces with empty paragraphs; bold /
  italic / underline kept, fonts, sizes and colours dropped) all come in as `<div>` lines. At
  hand-off to the engine (so queued and scheduled sends get it too) the user's part (before the
  signature / quote) is: `<p>` → `<div>`, trailing blank lines dropped, bare lists / quote blocks
  given inline margins, wrapped in `<div data-pg-body style="font-family:…;font-size:…px;
  line-height:1.4">` (`compose.font`, `compose.fontSize`; no colour); then one
  `<div data-pg-gap><br></div>` before the signature (itself wrapped in
  `<div data-pg-sigfont style>` with the same font, its own styles winning) and one before the
  quote (never doubled). Quotes keep Gmail's shape (`div.gmail_quote > div.gmail_attr +
  blockquote.gmail_quote`). Idempotent; signature and quote bytes untouched; the editor unwraps
  the wrappers and gaps when a sent body is opened again. Formatting: ⌘B ⌘I ⌘U, ⌘⇧7/8/9, ⌘K,
  ⌘⇧> / ⌘⇧< (px size steps on spans, `composer/format.ts`), ⌘⇧X or ⌘\ (body only) clear, and
  the "Aa" menu for size, colour and clear.
- Signatures (CMP-9): `identity::apply_signature` at create and on every From switch.
- From switch (`fromIdentityId`) pins From (`fromReason {kind:"manual"}`); new mail re-runs
  `pick_new_from` on recipient changes until then (replies keep CMP-3's choice). Switching to an
  identity on another account moves the draft: `DestroyDraftTask` for the old account's engine
  draft (queued now, or kept in setting `compose.pendingDestroys` until that engine is ready),
  then the next save creates it on the new account. Replies re-evaluate `fromWarning` (CMP-10).
- Attachments are copied to `<engine>/files/<id[0:2]>/<id[2:4]>/<id>/<safe name>` with
  `localFilename` (engine-protocol §1.3; Mailspring's `safeDisplayName` rules), 25 MB per draft.
  Forward copies each original the engine has on disk; one not downloaded yet is carried as the
  original File JSON (it sends only once the engine has it). Detach/discard delete only copies
  this app wrote. Copies are kept after a confirmed send.
- `draft_discard`: DestroyDraftTask if the draft was ever saved, cancels a cancellable outbox
  row, deletes the cache row and owned copies. Refused while the send is in flight.

### Sending (SND-1, SND-6)

- `draft_send` validates (recipients, addresses, the full SendDraftTask packet), then
  `outbox_create` (UndoWindow `now + undoSendSeconds` (setting, default 10, 0..30; 0 → queued at
  once), or At `sendAt`) **before** anything else; the draft cache row keeps `outboxId` and is
  read-only until undo. `releaseAt` has 1 s granularity.
- Scheduler pass (`Compose::tick`): held/scheduled rows due → `queued`; each queued row whose
  account engine is ready → `outbox_mark_sending(new task id)` committed → SendDraftTask written
  (`perRecipientBodies: null`, `silent: false`, the outbox's stored draft re-validated by
  `tasks::draft_from_json`). A failed stdin write is certain non-delivery → `failed`.
- `task:update` for that task id: `complete` + error → `failed` (`"<key>: <what>"`); `complete`
  without error → `confirm-pending`, then a Sent lookup at once; `cancelled` → `failed`.
- Confirmation: a non-draft Message with that Message-ID whose placement is the account's
  sent Folder/Label, or All Mail with `\Sent` (`load::is_in_sent`). Checked on every
  `mail:changed` with Message changes (also for `sending` and `unknown` rows) and every 10 s;
  not found within 120 s of entering confirm-pending → `unknown`. On `sent`: draft cache row
  deleted, and any local draft row still carrying the Message-ID (a recovered send) destroyed.
- Restart: `AppDb::open` turns `sending` into confirm-pending (interrupted); the runner keeps
  held/scheduled timers (a held send whose window passed while the app was closed is released
  at startup), confirms or expires confirm-pending rows, and drops `outboxId` from drafts whose
  row was cancelled. `account:state` `starting`/`error`/`needs-auth`/`stopped` for an account
  with `sending` rows → `outbox_engine_exited` (confirm-pending, interrupted): a task still
  `local` at the crash is deleted by the engine and would never complete.
- Nothing is ever re-queued automatically; `outbox_retry` is the only path (fresh task id).
- "Send and mark done" (CMP-8): `archiveThread: true` on a reply returns `archiveThreadId`; the
  UI archives through the overlay when the send is released (or at once, and undoes it on undo).

### Contacts (CMP-5)

`ContactSearch MATCH '"w1"* "w2"*'` (each word of the query as a prefix) ∪ the address range
`email >= q AND email < q || U+10FFFF` (`ContactEmailIndex`), joined to `Contact` by primary key
(`CROSS JOIN`: left alone the planner walked `ContactBrowseIndex` over every contact, 60-200 ms),
hidden skipped, ordered by `refs DESC`, one row per address. On the 100k fixture (18,694
contacts; debug build; 10 queries × 20 runs): p50 1.7 ms, p95 10.8 ms, max 11.6 ms (worst:
one-letter queries matching ~2,400 contacts). Measure: `cargo test --lib
compose::tests::contacts_search_timing -- --ignored --nocapture` (`PEREGRINE_FIXTURE_DB` overrides
the path). `draft_create` (debug): new 0.3 ms; reply-all / forward quoting a 100 KB body 5 ms p50
(`compose::tests::draft_create_timing`, ignored).

**Recency and ranking (`compose::recency`).** Several addresses for one person ("Ana Ruiz"
at work, at home, at an old job) are told apart by how you use them. A background index, never a
scan per keystroke: one read of `Message` (read-only, `draft = 0`, no `deleted-` stubs) shortly
after launch (3 s), then incremental passes over `mail:changed` message ids on one coalescing
worker, and a full rebuild at most every 30 min or when more than 5,000 ids queue (deletes
settle). Account changes rebuild at once: removing an account empties the index before the
rebuild (`Compose::forget_account` → `RecencyIndex::invalidate`; none of its addresses or
subjects is suggested meanwhile), a `mail:changed` for Messages with no ids (the removal
announce) rebuilds, and an incremental pass that finds your addresses changed (an account or
send-as identity added) rebuilds instead, since sends are told from receipts by them. Per lower-cased address: the newest 24 dates **you sent to it** (To / Cc / Bcc of a
message from one of your addresses with Sent evidence: Gmail `\Sent` or a copy in a Sent
mailbox; a From of yours alone is unauthenticated, as in READ-3), the newest 24 dates **it
wrote to you** (From, not you, not only in Spam / Trash), totals, the newest display name seen,
and its two most recent threads (subject, date). One send stored twice (two accounts, Exchange)
counts once (row id and RFC Message-ID, hashed). The index is an `Arc` snapshot swapped or
copied-on-write; a search takes the pointer. 90-day counts are computed from the kept dates at
query time, so they never drift. 100k fixture: built in ~1.1 s (9,367 addresses).

Ranking (`recency::rank`): candidates are the contact query above (now up to 48, in `refs`
order) plus addresses you have sent to whose "name email" matches every typed word as a word
prefix (the contact list may rank them too low to fetch). Score = 100 for the exact address
typed + use (3 × freshness of your last send + freshness of their last message, freshness =
1 / (1 + days/14), + 0.8 ln(1 + sends in 90 d) + 0.3 ln(1 + received in 90 d) + 0.2 ln(1 + all
sends), below 10) + 1 when the name or the address starts with the query (vs. a later word:
surname, domain) + 0.05 ln(1 + refs); ties keep the contact order. So the exact address always
wins, the person you write to beats an unused address that merely starts with what you typed
("ruiz" finds Ana Ruiz you emailed yesterday before ruiz.b@… you never mailed; sent to two days
ago alone scores about 2.6), the prefix bonus orders addresses with little or no use, and among
one person's addresses the one you write to now comes first. Each hit carries
`recency` once the index is built (`lastSent`, `lastReceived`, `sent90`, `received90`,
`threads[{threadId, subject, date}]`; absent before the first build: no note shown).

UI (`SuggestionRow.tsx`, `recency.ts`): name, address, a quiet note ("You emailed 2d ago",
"Wrote to you yesterday", "No mail in 6 months", "No mail in over a year", "No mail yet"); a
"Recent" badge, when the list holds two or more addresses with the same display name, on the one
you emailed last, or when you emailed none of them in 180 days the one they last wrote from in
that window (the signal the ranking weighs most; no badge when none is in use, so it never sits
beside "No mail in over a year"); the highlighted row (arrows or pointer) adds its last two conversations
(subject without Re/Fwd, date), and the 90-day counts as its tooltip. The top row is
pre-highlighted; a complete typed address still commits as typed (0.2.9 rule). Timing: `contacts_search` p95 8.3 ms on the 100k fixture (release, with
the index; budget 15 ms).

### Moving recipients (To / Cc / Bcc)

`recipientMoves.ts` (shared by the three `RecipientField`s through `MovesContext`; the composer
owns the lists). A move never duplicates: an address already in the target only leaves the
source. Undo: ⌘Z on a selected chip, or in an empty recipient field, undoes the last move (back
to its old index, the chip selected there), step by step, until anything else changes the lists,
anything is typed in a recipient field, or focus leaves the recipient fields (then ⌘Z is the
field's own text undo). Tab / ⇧Tab on a selected chip move on as from its field. The window
losing focus never folds a field to one line (a selected chip beyond the cut would unmount and
focus would return to the page, where keys run mail shortcuts).

- **Drag** (pointer events, not HTML5 drag-and-drop: identical in WKWebView and Chromium, no
  Tauri drop handler involved): 4 px to start; a ghost chip follows the pointer (portal to
  `body`, the composer is transformed); the target row is washed with an accent caret where the
  chip lands (before the chip whose left half is under the pointer, or the end); dropped within
  its own field it reorders; Esc or a drop outside the fields cancels. With Cc / Bcc hidden
  (replies) the To row offers "Cc" and "Bcc" drop targets instead of making the rows appear:
  the composer is bottom-anchored, so new rows would slide the fields under the pointer.
- **Keyboard**: ← at the start of a field selects its last chip; ←/→ (Home) walk the chips, → past
  the last / End / Esc return to typing (Esc on a chip never closes the composer); ⌥⌘T / ⌥⌘C /
  ⌥⌘B move the selected chip (free in the keymap, macOS and the app menu; chip-local, not
  keymap commands); ⌫ / Delete remove it and select the neighbour; ⌘C copies the address
  (through a `copy` event, so WKWebView needs no clipboard permission).
- **Menu** (`ChipMenu.tsx`): ↵ / Space on a selected chip, a click on the selected chip, or a
  right-click: Move to (the other two fields, with their keys), Copy address, Edit (as a
  double-click: back to text), Remove. ↑/↓ Home/End, ↵ / Space, Esc back to the chip.

### Not done here

- No real-engine send from Rust: the engine side of save → send → Sent filing is covered by the
  harness scenario `patches/engine/tests/draft-syncback-send.yaml` (Dovecot); the Rust packets
  are contract-tested against engine-protocol §3.5 and `tasks.rs`.
- Snippets (CMP-11), plaintext composing, `hImportance` and identity editing commands are not
  exposed yet (`appdb` has `identity_update` / `from_rule_set`).

## M2 UI: triage + composer (`src/features/triage/`, `src/features/composer/`)

**Triage (ACT-1..5).** `TriageController` (controller.ts) owns one `Overlay`: `run(action)` dispatches
(the list repaints in the same task) then `api.tasksQueue`; `task:update` and `mail:changed` feed
`reconcile`; one timer is armed at `nextDeadline()` after every change (no polling). A task the
bridge refuses (`accepted: false` or a rejected promise) never reached the engine, so its patch is
dropped as `cancelled` (no compensation) with one notice; refused compensation tasks drop silently
(no retry loop). `ProjectedRows` (projected.ts) is what the list reads: each PageCache page
projected with the `asOf` captured before its query (PageCache now stores `asOf` per page).
Selection: `X`, `⇧J/⇧K`, `⌘A` (loaded rows; ≤ 2,400 loads them all first), Esc clears; actions apply
to the selection, else the open thread, else the cursor row; NAV-2 via `selectionAfterRemoval`, and
inside a thread a removing action moves to the next conversation. `Z` undoes the newest of {triage
action, send still in its window}. `L` = fuzzy move/label picker (Enter moves; ⇧Enter on a Gmail
label only adds it). Row hover shows Mark done / Star / Unread / Trash; the dot toggles selection.
Toasts: `src/app/toasts.tsx`. P4 toast diet: compact, bottom-left of the mail column (the sync
indicator is bottom-right; top-right under the main bar while the composer is open), 3 s
(danger 8 s), at most three. Routine E / S / U show nothing when the screen shows the change
(`app/toastPolicy.ts`: E only when the row left the list, so E in All Mail / Starred / Sent /
search keeps "Marked done · Z"; Z still undoes them, failures still toast and are listed by the
sync indicator with Undo/Retry); their undo is quiet only when the restored row is on screen
again (otherwise "Undone: …"). Only the newest toast shows the Z chip (`dropUndoKeys`; a quiet
action drops every chip). Trash, Spam, Move, Mute and select-all actions keep "… · Z / Undo".
No "Draft saved". Undo send shows "Sent · Z / Undo" for exactly the undo window, no countdown
(with an undo window of 0, "Sent" for 2 s); a send that fails before the backend accepts it
raises a new danger toast if "Sent" has already gone.

**Composer (CMP-1..10, SND-1).** Opens on the keypress with recipients/subject from the cached
thread (`provisionalFields`), while `draftCreate` runs; the backend's draft is merged without
touching fields the user already edited (`mergeServerDraft`). Editor: contenteditable +
`execCommand` (no dependency; WKWebView supports all commands used; nothing to load, so it is on
screen in ~5 ms). Autosave: `createAutosave` (500 ms debounce, one save in flight, failed patches
retried with the next). From: `⌘⇧F` switcher (default first, 1-9 quick pick); switching swaps the
signature locally (`applySignature`, TS twin of the Rust one) and sends `fromIdentityId`; the CMP-10
warning shows inline and the first `⌘↵` asks for a second one. Recipient field: per-keystroke
`contactsSearch` (latest wins, one in flight), paste of lists, Enter on a partial name before
results resolves it to the best match. Send: `draftSend(…, {archiveThread})` → toast "Sent · Undo"
on the keypress, live until `releaseAt` (no countdown; P4) → `outbox:update` (released and sent say
nothing more; failed/unknown raise a danger toast); on release (queued/sending) the returned `archiveThreadId` is
archived through the overlay ("Sent and marked done · Z"). `Z`/Undo → `sendUndo` → the composer
reopens with the returned draft; a failed send's "Open draft" also goes through `sendUndo`.
Attachments: `draftAttach(paths)` — Tauri drag-drop delivers paths (`onDragDropEvent`); the file
picker and pasted non-image files need `@tauri-apps/plugin-dialog` or a bytes upload command
(not in M2; the UI says so). Pasted images go inline as `data:` URLs — **compose: please turn
`data:` images into inline parts (`cid:`) on save/send.** Keys typed in the composer never reach
list shortcuts (the composer is its own key scope; scoped commands go through
`keymap.commandsFor(chord)`). The keymap now allows several commands per chord (Enter = open
thread, else reply all).

Measured (production build + mock, `keydown → React commit + layout`, Browser pane; dev
`__pgKeyTimings` records post-paint): J 1.8 / 5.3 ms (p50 / p95), E 1.7 / 2.2, U 1.4 / 5.0,
S 4.3 / 5.2, # 5.6 / 6.8, Z 2.3 / 5.5, X 2.9 / 5.8; composer open (C) 4.9 ms p50 (first open
75 ms, cold); autocomplete keystroke → suggestions committed 4.6 / 7 ms (dev, incl. mock latency),
results → commit 0.2 / 0.5 ms.

Review fixes folded in: PageCache refresh is single-flight with a trailing refresh, throttled to
200 ms while an account syncs, and re-reads (×2 max) when pages report different `version`s;
NAV-2 keeps the selected id and index when the id is briefly missing; `account:state` is listened
to before `accounts_list` and early events are buffered; MailFrame intercepts `area[href]` and
middle-click. Long-lived objects (PageCache, TriageController, the composer's draft promise and
autosave) are `useState` initialisers, not memos, so Fast Refresh doesn't rebuild them.


### Select all and bulk actions (ACT-4, `src/features/triage/selectAll.ts`, `src-tauri/src/db/bulk.rs`)

Current design (wave 2). ⌘A checks the loaded rows at once and calls `bulk_select`: the
selection stays in Rust (per thread: id, account, unread, starred, sort timestamp; folder /
label ids read on the first `bulk_queue`, retried if that read fails) and only a handle and
per-account counts cross the bridge. An action on the selection runs at once on the loaded rows
and, by predicate, on rows of the origin view loaded later (`BulkScope {handle, viewKey, skip,
cutoff, accounts, whole}`: not newer than `cutoff` = the summary's `newest`, not unchecked with
X, same account). Its engine work is a list of templates, one per account and kind, sent with
`bulk_queue`; Rust expands them into tasks `id.0`, `id.1`, … of ≤ 500 threads, and Task deltas
map back to the template by the `.k` suffix (`Overlay.setParts`). `BulkFilter {tasks?,
exceptTasks, unread?, starred?, has, lacks}` picks threads by their state at ⌘A: `tasks` /
`exceptTasks` name template or chunk ids of earlier tasks of the same selection (a template id
means all its threads, a chunk id that chunk's), `unread` / `starred` the prior flag, `has` /
`lacks` folder or label ids the thread had / lacked. Undo builds templates from these (Gmail
labels: one per had/lacked combination; folder moves: one per chunk with its undoPlacements;
flags: one per prior value) and waits until `bulk_queue` has answered (parts known). A failed
part reverts the patch with one notice; every failed flag part is put back locally
(`Overlay.takeCompensation`). Tasks made after a select-all action are held until its
`bulk_queue` has written its tasks, so the engine sees actions in order. E pressed before
`bulk_select` answers is shown at once (overlay hold) and runs when the selection is in; Z
cancels it. Selections live in an LRU (32 selections, 500k rows, unused ones evicted first);
the UI calls `bulk_drop` when a selection ends unused. Search has no order snapshot in Rust and
still pages light rows (`fetchRows`). The rest of this section describes the earlier
`thread_refs` design, kept for history.

⌘A checks the loaded rows at once. When the view has more rows than the list holds, it also
starts `thread_refs(view)` (in search: `PageCache.fetchRows`, paging the query's own fetcher by
1,000) and keeps the result aside as an `AllSelection {key, total, excluded, refs}`: never in the
PageCache, so §7.3.3's row cap holds. The header says "N conversations selected" with N = the
view's total; rows scrolled into view show checked; X on one leaves it out (`excluded`). Every
list action (E, #, !, U, S, L, H snooze, M mute, row buttons) goes through `withTargets`: with
everything selected it waits for the refs (normally already loaded) and runs on all of them, the
loaded rows keeping their full data; then the selection is used up. The refs are DB rows,
so before use they go through the same two steps as a list page (`overlay.project` with the
overlay version captured at ⌘A, then the snooze filter): a row a pending action or a snooze
already took out of the view is not acted on again. A key pressed before the refs are in shows
"Working on N conversations…"; the selection is consumed synchronously, so a second key press
in that gap does nothing (no double archive, no star toggled back). The selection is dropped by
Esc, a view or query change, or an empty selection. Engine tasks carry at most
`MAX_TASK_TARGETS` = 500 threads (`overlay/actions.ts` splits larger groups), so a 30k-row
archive is 60 tasks with one undo. Measured on the 100k fixture (release, report only, `db::tests::timing_100k`): `thread_refs` inbox 31k rows p50 85 ms / 9.6 MB JSON, all 91k rows p50 243 ms / 27 MB JSON; it runs while the user reaches for the action key, and an action pressed earlier waits for it. M
goes through `withTargets` like the rest, so M after ⌘A mutes (and archives) every row of the
view; the mute itself is the one ACT-6 implementation, `src/features/thread/mute.ts` (see "NAV-7
notifications, ACT-6 mute"). In Shell, `withTargets` picks the rows, `actOn` / `act` run an
action on them through `doAct(make, targets, {text, quiet})`, and `actRef` holds the latest
`doAct` for callbacks that run after the refs load (the mute path uses `{text, quiet}`).

### Attach by paste and the paperclip (CMP-6, `src/features/composer/attachments.ts`)

Paste in the body: images under 4 MB go inline (`data:` → `cid:` parts on save); other files and
larger images become attachments: one "Attaching…" chip each, bytes uploaded with
`draft_attach_bytes`, replaced by the backend's attachment or turned into an error chip. A file
over 25 MB never leaves the webview (error chip). Drop uses Tauri's drag-drop paths
(`draft_attach`). The paperclip opens the native Open dialog (`attach_pick_files` →
`draft_attach`); in a browser (mock) it uses the hidden file input and the same byte upload.

## Splits (`src-tauri/src/splits/`, PRD §5.6 SPL-1..6, M4)

Ordered inbox tabs. Splits live in appdb `splits` (position order, `rules_json`); "Other"
(id `other`) is implicit and always last. A thread lands in the **first** split it matches
(SPL-3); Other takes the rest. Pages come from `threads_pages({kind:"split", id}, …)` — the
same snapshot/hydrate path as every other view. Before membership is computed at the current
version, a split's first page is served from the classified inbox head (B1, "Thread list paging").

**Rule model** (`rules.rs`, serde, externally tagged):
`{"all":[…]}` `{"any":[…]}` `{"not":{…}}` (combinators; empty all = true, empty any = false),
`{"account":[ids]}`, `{"from":[addr|domain]}` (some sender other than the user),
`{"to":[addr|domain]}` (some To/Cc recipient other than the user), `{"addressedToMe":bool}`
(someone else sent a non-draft message with a user address in **To**, not only Cc/Bcc),
`{"mailbox":[folder/label ids]}`, `{"hasAttachment":bool}`, `{"mailingList":bool}`,
`{"internal":"sender"|"any"}` (sender — or sender/recipient — domain in the configured
internal domains), `{"aiCategory":[category ids]}` (SPL-6: the background classifier put the
thread in one of these categories; a split whose rule uses it anywhere never takes a thread
that is not classified yet — see "Automatic AI"). Addresses are `a@b.com`; domains `b.com` or `@b.com` and match subdomains.
Case-insensitive. The user's own addresses (account emails + appdb identities) never count as
senders/recipients, so replying from `msinp.com` does not make an external thread "Team".

**Defaults (SPL-5)**, created once when the list is empty (`settings["splits.defaultsSeeded"]`
then stays true, so deleting them all sticks): Important = `all[addressedToMe, not mailingList]`,
Team = `internal: sender`, News = `mailingList`, Other. Internal domains:
`settings["internalDomains"]` (JSON array), default `["msinp.com", "msi.com.np"]` (PRD §14).
Important comes first, so a colleague writing to the user directly is Important; Team gets
internal mail where the user is only Cc'd / on a group address.

**"Mailing list".** The engine does not keep raw headers. Upstream initial sync fetches ENVELOPE +
References only (patch 0005 adds the list headers, below), so `Message.data.extraHeaders` is normally `{}`. Our pinned engine
(`MailProcessor.cpp`, body processing) stores `hListUnsub` / `hListUnsubPost` (and
`hImportance`) on `Message.data` **when the body is fetched** — i.e. only inside the
body-sync window (patch 0002) or after the user opens the message. List-Id and Precedence were
never stored before 0005. So `mailingList` = any non-draft message with `hListUnsub` (or an
`extraHeaders` `List-Unsubscribe` / `List-Id`, if ever present) **or** the bulk-sender
heuristic: a sender display name "X via Y"; a role local part (`noreply`/`no-reply`/
`donotreply`, `newsletter(s)`, `news`, `digest`, `updates`, `notifications`, `alerts`,
`mailer(-daemon)`, `bounce(s)`, `marketing`, `promo(tions)`, `announce(ments)`, `list(s)`,
`info`, `hello`, …); a per-message reply token (`+` followed by ≥ 8 chars with a digit, as
the engine's `isAutomatedSender`); or a bulk subdomain as the first of ≥ 3 labels (`news.`,
`email.`, `em.`, `e.`, `mailer.`, `lists.`, `campaign.`, `marketing.`, `notifications.`, …).
The 100k fixture has no `hListUnsub` (generator predates it), so it exercises the heuristic.

*Engine patch 0005 (`patches/engine/0005-list-headers.patch`, engine-build §4) provides the
fields at header sync.* Every message synced with it carries, only when the header is
present, `Message.data.hListUnsub` (List-Unsubscribe), `hListUnsubPost`
(List-Unsubscribe-Post), `hListId` (List-Id) and `hPrec` (Precedence: `bulk` / `list` /
`junk`), unfolded and trimmed, without a body fetch; they are **not** in `extraHeaders`. The
splits rule can therefore treat `hListUnsub` or `hListId` (or `hPrec` in `bulk`/`list`) as
"mailing list" for every message; `features.rs` currently reads `$.hListUnsub` and the
`extraHeaders` keys, so it should add `$.hListId` / `$.hPrec` to its `json_extract`. The
heuristic then only matters for rows synced before 0005 whose body was never fetched.
`hListUnsubPost` = `List-Unsubscribe=One-Click` marks RFC 8058 one-click unsubscribe (READ-6).

**Evaluation.** `features.rs` keeps one compact feature row per inbox thread (account,
unread, has-attachment, list flags, direct-to-me, interned sender / recipient address ids,
category ids) plus `rowid` and `Thread.version`. Per `data_version`: take the unified inbox
order snapshot from `db` (cached there), check every known thread's version with one
rowid-sorted `Thread WHERE rowid IN rarray(?)` read (rowid and id both verified), and re-read
only new/changed threads (`Message.data` via one multi-path `json_extract`, plus
`ThreadCategory`). The engine saves the thread on every message save (`Message::afterSave`),
so flags, labels, new messages and a body fetch that adds `hListUnsub` all bump the version.
Rules are compiled to bitsets over the interned ids (domain/subdomain matching done once per
compile), so evaluating 31k threads × 4 splits is ~1.5 ms. Membership (one `Snapshot` subset
per split + unread counts) is cached per (data_version, config); a rule edit at the same
version only re-evaluates. `Db` delegates `View::Split` to the engine through the
`db::SplitSource` hook (`Db::set_split_source`), so split snapshots never enter the per-view
LRU. Split unread = threads with `Thread.unread > 0` (what the row shows bold); the sidebar
inbox count uses `ThreadCounts` (inbox-category unread), which can differ slightly.

The feature cache is persisted to `<support>/splits-features.json` after a full build or a
refresh that re-read ≥ 500 threads, and loaded on the first computation (ignored if the
user's addresses changed); every loaded row is still version-checked, so a stale file only
costs re-reads.

`split_preview(rules)` evaluates one rule on its own (ignoring earlier splits) over the inbox:
`{count, sample: ThreadRow[20]}`.

**Measured** (100k fixture, 31,130 inbox threads, release, M-series):

| | |
|---|---|
| recompute after an engine commit (inbox snapshot rebuild ~10 ms + version check of every thread + evaluate) | **~30 ms** median |
| rule edit (same data_version: evaluate only) | ~1.2 ms |
| SPL-6 AI labels changed (1,000 labelled, an AI split first; evaluate only) | 2.8 ms median (2 Dec run, rule edit 3.1 ms in the same run) |
| evaluate pass alone (31k threads, 3 rules + Other) | ~1.3–1.8 ms |
| `threads_page(split)` 50 rows, offsets 0…end | 0.5–2 ms (inbox: 1.7–4 ms) |
| `splits_list` (cached membership) / `split_preview` | 0.02 ms / ~1 ms |
| first build, no persisted cache, warm OS page cache | ~440 ms (reads 64k messages / 74 MB of `Message.data`) |
| first build, cold disk | ~1.5–2.5 s (random reads of those rows) |
| later launches (persisted cache, 2.7 MB file) | ~32 ms (load + version check, 0 re-reads) |

Defaults on the fixture: Important 19,229, News 11,901, Team 0 (no `msinp.com` mail),
Other 0 (every fixture thread is To: the user and either from a person or a bulk sender).

AppDb: lib.rs opens one `Arc<AppDb>` at startup and the split engine shares it. Inbox pins
(snooze returns, `db` pin hook) apply to splits too: membership walks the pinned inbox order.

## Workflow (M4): snooze, follow-up, late sends, menu-bar helper

> Since `remind-unify` the user sees one feature, **Remind me**, over both mechanisms below;
> its contract (UI, `remind_*` commands, App-DB v10) is docs/remind-me.md. The backend rules
> here stay true except where that document says otherwise.

`src-tauri/src/snooze/` (PRD SNZ-1..6, SND-2..5), `src-tauri/src/tray/` (SND-4, NAV-7), plus
small additions to compose (`followUpDays`, SND-5, send now / reschedule) and db (inbox pins).

### Commands (types in `types.rs` "Workflow (M4)"; UI wrappers in `src/features/snooze/api.ts`)

| Command | Args | Returns |
|---|---|---|
| `snooze_set` | `items: [{accountId, threadId}], until` | `SnoozeView[]`. All targets resolved first; unknown thread → `not-found`; account without a `snoozed` category → `unavailable`; `until <= now` → `invalid`. Re-snoozing a snoozed thread only changes `until`. |
| `snooze_cancel` | `threadIds` | – (moves back to the inbox now, no "returned" badge) |
| `snoozes_list` | – | `SnoozeView[] {id, accountId, threadId, until, createdAt, subject, participants, lastMessageAt}`, soonest first |
| `snooze_edit` | `id, until` | `SnoozeView` |
| `snooze_returned_list` | – | `ReturnedView[] {accountId, threadId, returnedAt, reason: "snooze"\|"reply"\|"followUp"}` (badges after reload) |
| `snooze_returned_clear` | `threadIds` | – (drop badge + inbox lift; call when the user opens/archives/dones a returned thread) |
| `follow_up_set` | `accountId, threadId, due, cancelOnReply?` (0.2.11; was `days`) | `FollowUpView {id, accountId, threadId, due, createdAt, subject, cancelOnReply, sentAt, recipients}`; a due not in the future or over 365 days out → `invalid` |
| `follow_up_cancel` / `follow_ups_list` | `threadIds` / – | – / `FollowUpView[]` |
| `outbox_send_now` | `outboxId` | `OutboxItem` (held/scheduled/late-held → queued) |
| `outbox_reschedule` | `outboxId, sendAt` | `OutboxItem` (held/scheduled/late-held; a past time sends now) |
| `draft_send` | `options.remind? {at? \| afterSendSecs?, ifNoReply}` (0.2.11; `followUpDays` still accepted) | as before |

Events: `snooze:returned {threadIds, items: ReturnedView[]}`; `snooze:changed {}` (any snooze /
follow-up list change, refresh lists); `outbox:late {outboxId, accountId, sendAt, lateBySec}`.
`OutboxItem` gained `needsConfirmation` and `lateSendAt`.

### Snooze (SNZ-1..4, 6)

- Server move (engine-protocol §6), chosen by the kind of the account's role-`snoozed`
  category: Label (Gmail) → `ChangeLabelsTask` +Snoozed −INBOX; return = +INBOX −Snoozed.
  Folder (Microsoft 365) → `ChangeFolderTask` to Snoozed with `sourceFolderIds` = the thread's
  folders other than Sent/Drafts/Trash/Spam/Snoozed/All (empty = every copy outside Sent and
  Drafts); return = `ChangeFolderTask` to Inbox from `[snoozed]`. The two categories are stored
  per snooze (setting `workflow.snoozeCats`), so a return never needs the mail DB.
- The original folders/labels are recorded in `snoozes`, but the thread always returns to the
  Inbox (SNZ-3).
- Tasks are written only while the account's engine is ready; otherwise they wait in
  `workflow.pendingTasks` (per-account order kept) and are written on the next scheduler pass
  or when the account reaches `syncing`/`idle`. A due snooze is marked woken at once even if its
  move must wait, so the shared timer never spins on it.
- Due (SNZ-3): returned on the scheduler pass at/after `until`, including on launch and on
  wake for anything overdue. Early (SNZ-4): a Message delta on a snoozed thread that is not a
  draft, not a deletion stub, dated ≥ the snooze's creation, from an address that is none of
  the user's (account emails + identities) returns it with reason `reply`. Replies that arrived
  while the app was closed are found at launch (`Workflow::startup`).
- **Unread is not changed on return** (decision): the badge marks it; no extra server write.
- A thread moved out of Snoozed on another device is not detected; at `until` it is moved to
  the Inbox anyway (harmless).

### "Returned" and inbox order

The engine's `lastMessageReceivedTimestamp` does not change when a thread is moved back, so the
inbox order snapshot applies pins (`db::PinSource`, implemented by `Workflow`): each returned
thread sorts at `max(own time, returnedAt)` in the unified inbox and in an account's inbox
mailbox (splits inherit it, since they are built from the inbox snapshot). Its row's
`lastMessageAt` then shows the return time. Pin changes bump a generation folded into
`Db::data_version`, so every version-keyed cache (snapshots, split membership) rebuilds. The
list (setting `workflow.returned`) is kept until `snooze_returned_clear` or 14 days.

### Follow-up (SNZ-5)

- At send (0.2.11, R12): `draft_send({remind})` stores the reminder **on the outbox row, in the
  same transaction** (`remind_at` / `remind_after_send_secs` / `remind_if_no_reply` /
  `remind_thread_id`). The old `compose.pendingFollowUps` blob is migrated onto the rows at
  startup and deleted. When the send is confirmed in Sent (R13), compose starts the follow-up on
  the sent copy's thread: relative → confirmation + offset; absolute → its own time, or none
  (notice `remind-skipped`) when that time passed first. `sent_hmid` / `sent_at` are stored.
  Undo/edit returns it in `DraftState.remind` (R14). A send that ends `failed`/`unknown` starts none.
- `follow_up_set` on an existing thread: baseline = the user's latest message in it.
- Cancels itself (`replied`) on a message from someone else dated after the baseline (live via
  `mail:changed`, at launch, and re-checked at the due time).
- Fires at the due time: Gmail → `ChangeLabelsTask` +INBOX (if not in it); Microsoft 365 →
  `ChangeFolderTask` to Inbox from its non-Inbox/Sent/Drafts/Trash/Spam folders (e.g. Archive).
  A thread with nothing to move (only the Sent copy on Microsoft 365) is lifted locally:
  injected into the unified inbox through the pin (`inject`), until cleared. Then
  `snooze:returned` with reason `followUp`.

### One scheduler (SND-2/3, SNZ-3)

No second loop: compose's runner already sleeps until `min(AppDb::next_due_at, debounced
saves, 30 s)`, and `next_due_at` covers scheduled sends, snoozes and follow-ups. `Workflow::tick`
runs as compose's post-pass hook (`Compose::set_tick_hook`); snooze/follow-up changes re-arm it
with `Compose::kick`, and so does system wake (`wake.rs` callback now also kicks; the tokio timer
is monotonic and does not count sleep). Launch: compose's first pass runs at once.

### Late sends (SND-5)

On release, a `scheduled` send more than `sendLateThresholdMinutes` (setting, default 60, min 1)
past its `sendAt` is held instead: it stays `scheduled` with `send_at = NULL` (excluded from
`due_items`/`next_due_at`; original time in setting `compose.lateHeld`), `outbox:update` +
`outbox:late` are emitted once, and `outbox_list` shows `needsConfirmation: true, lateSendAt`.
The user answers with `outbox_send_now`, `outbox_reschedule` or `send_undo` (cancel, reopen the
draft). Undo-window holds (`held`) are never held as late (a held send whose window passed while
the app was closed still goes, as before).

### Menu-bar helper and Dock badge (SND-4, NAV-7)

- Tray icon (template image): "Open Peregrine", "New Email", "Check Mail Now"; "Inbox: N unread"
  (refreshed with the Dock badge), "N scheduled sends (k waiting for you)" (on `outbox:update`),
  "Reminders: N today" (snoozes that wake plus reminders that come due before midnight; on
  `snooze:changed`, which follow-up changes also emit, / `snooze:returned` and with the badge, for
  the midnight rollover); "Settings…"; "Quit Peregrine" (⌘Q). The counts open Inbox / Scheduled /
  Reminders; everything but Open / Check / Quit is a keymap command delivered as a native intent
  (below). No Pause/Resume sync: stopping engines mid-sync is not cheap to make safe.
- Closing the main window hides it (`native::window`); sync and the scheduler keep running. In
  full screen it first leaves full screen and hides once AppKit has finished the exit (hiding a
  full-screen window in place left an empty black Space: the ⌘W "black window" bug), and goes
  back into full screen when shown. Dock click / opening the app again (`RunEvent::Reopen`),
  "Open Peregrine" and every native intent show it again. Quit from the tray, the app menu or
  ⌘Q sets the quitting flag (`RunEvent::ExitRequested`) and exits; `RunEvent::Exit` shuts the
  engines down.
- Dock badge (NAV-7) = unread conversations in the splits chosen for notifications
  (`tray::Badge::count`, pure core `tray::badge_count`): `notify.enabled` false or
  `notify.splits` `[]` → no badge; `"inbox"` in the list → Σ `ThreadCounts.unread` over
  inbox-role categories (every account); otherwise Σ `SplitSummary.unread` of the splits it
  names (id or name, `"other"`; splits partition the inbox, so nothing is counted twice).
  Refreshed (coalesced, at most every 500 ms) on `mail:changed`, on `settings:changed` for keys
  `notify.*` (emitted by `settings_set`, payload = the key) and on `splits:changed` (emitted by
  `split_create/update/delete/reorder`). Tests: `tray::tests::badge_*` (pure cases and the small
  fixture mailbox with each `notify.splits` choice).
- Launch at login (`src-tauri/src/autostart.rs`, setting `app.launchAtLogin`, default off):
  a per-user LaunchAgent `~/Library/LaunchAgents/<identifier>.plist` (`RunAtLoad`,
  `ProcessType Interactive`, `LimitLoadToSessionType Aqua`, `AssociatedBundleIdentifiers` so
  Login Items shows Peregrine). In a bundle it runs `/usr/bin/open -g -a <Peregrine.app>
  --args --hidden` (a LaunchServices launch, no focus steal; no `-j`, which would start the app
  NSApp-hidden so the tray's "Open" could not show the window without an unhide); outside one (`tauri dev`) the
  executable with `--hidden`. The main window is created hidden (`visible: false` in
  `tauri.conf.json`); setup shows it unless the process got `--hidden` and the tray exists, so a
  login launch lives in the menu-bar helper until opened (tray or Dock). `settings_set` for this
  key writes/removes the plist first and stores the value only if that worked (error code `io`,
  "Could not change the login item: …", otherwise; if storing then fails the plist is put back).
  Launch reconciles from the stored value: writes a missing plist or one whose target no longer
  exists (the app moved), removes ours when off, and leaves alone, on or off, a plist that
  launches another copy of the app that still exists, so a dev instance can neither remove nor
  take over the installed app's item. Flipping the toggle always applies, whatever the plist
  points at. SMAppService was not used: its
  main-app item cannot pass `--hidden`, and its agent form needs the plist inside a signed
  bundle. No plugin and no capability change. Tests: `autostart::tests`,
  `settings::tests::launch_at_login_applies_then_stores`.
- Not done: App Nap opt-out while hidden (timers may be coalesced by macOS while the app is in
  the background; wake and mail events still kick).

### Tests

`cargo test --lib snooze` (fixture `tests/fixtures/db/small.db` + fake engine validating each
packet like the stdin writer and the `tasks_queue` allowlist): task shapes per provider,
return at due / overdue, cancel, early return on reply (own/draft/old messages ignored),
replies found at launch, tasks waiting for the engine without timer spin, follow-up fire /
cancel / resolve-at-due, Microsoft 365 archive move vs local lift, one scheduler through
compose's pass with `next_due_at` ordering, late-send threshold and its resolution; `tray`
label test.

## Send later and Remind (0.2.11): natural-language times, reliability

> The user-facing Remind parts (`H` choosing Remind over Snooze, two pickers, two words) are
> superseded by docs/remind-me.md.

Spec: owner request "reliable send-later and remind-me-if-no-reply, natural-language scheduling".

**Parser** (`src/lib/when/`, pure, no dependency). `parseWhen(input, now, opts)` →
`{at, label, zone?: {iana, abbr, wall}, home, flags[], preview}` or `{error}`. Days are named in
the home zone (`when.homeZone`, default the system zone); a typed zone sets the clock ("the day is
the one you would name at home; the clock is theirs"). `zone.ts` does the IANA math with
`Intl.DateTimeFormat#formatToParts` (`offsetAt`, two-pass `wallToUtc` with gap/overlap flags,
fixed-table abbreviations). Grammar, bare-hour rule (candidates h / h+12, prefer
`when.workStart`–`when.workEnd`), `later` rule (+3 h to the quarter; 18:00 when sooner and ≥60
min away; raised to the morning; past 22:00 → tomorrow morning) and zone vocabulary: the header
of `parse.ts`. `corpus.test.ts` runs the corpus: the spec's 259 rows plus 51 from the 0.2.11
review (`corpus.data.ts`, generated by `tools/when/corpus.py` with Python zoneinfo). The preview is
24-hour (`Sat 5 Dec, 09:00 SGT · 06:45 your time (Kathmandu)`); when the home zone is not the
Mac's it names both (`Sat 5 Dec, 09:00 EST · tomorrow · 19:45 on this Mac`); list rows keep
`formatWhen`. Review additions: `parseWhen` never throws (durations are bounded before any date
math; anything else is `{error: "not a time"}`); an ordinal with no month is a day of the month
(`15th` = the next 15th, flagged with its date, weekday checked: `sat the 5th`); fillers (`the`,
`of`, …) are dropped before reading, so `12th of dec` / `dec the 12th` are dates; a year after a
date is this year to 2099 (`12 dec 2015` = 20:15); a date or weekday that is today follows the
explicit-today bare-hour rule (`fri 8` on a Friday afternoon = 20:00 today); a part of day with a
clock time picks the half of a bare hour or must agree (`tonight 10` = 22:00, `tom eve 9am` is
refused); `12 noon`, `12 midnight`, `midnight tonight`; `utc +8` with a space; `next weekend`
during a weekend is the coming one; letter-run splitting is memoised.

**Settings** (`when.*`, `remind.*`; registry.rs + schema.ts; UI: Settings → Sending → Scheduling
and Reminders): morning 09:00, afternoon 14:00, evening 18:00, night 21:00, work hours
07:00–20:00, later 3 h / 15 min / 22:00, date order dmy, week start Mon, weekend Sat 09:00, home
zone; remind default mode, default reminders (off | outside my domains), wait 1–7 days,
weekdays only.

**Outbox** (migrations 7 and 8, after 0.2.10's migration 6; idempotent, re-checked below the
stored version, see `IDEMPOTENT_FROM` in `appdb/migrations.rs`). New columns `scheduled_for` (send-later time, kept after release),
`remind_*`, `auto_retries`, `auto_retry_at`. New transitions: `sending → unknown` (R7) and a late
hold of a `queued` row with `scheduled_for` (R6). Scheduler pass additions (`send.rs tick_inner`):

| Req | Rule |
|---|---|
| R6 | queued + engine down ≥30 s → `outbox:notice {kind: "waiting-engine"}` once, `OutboxItem.waitingEngine`; when the engine is back and `now − scheduled_for > sendLateThresholdMinutes` → late hold + `outbox:late`. "Send now" clears `scheduled_for`. |
| R7 | `sending` with no SendDraftTask delta for its current task id: 30 s → `still-sending`; 300 s → look in Sent, else `unknown` + `stuck-unknown`. Counted in awake time (a gap of more than 60 s between passes is sleep or a clock change and is not counted) and restarted while the engine is down. A late task delta still settles an `unknown` row (`unknown → failed / confirm-pending`). |
| R8 | task error → `failed` + notice with the provider's reason; macOS notification when no window has focus. |
| R9 | task line not written (certain non-delivery) → `failed` with `auto_retry_at` at 5, 15, 45 s (`AUTO_RETRY_DELAYS`), then the user's; `next_due_at` includes it. |
| R10 | `RunEvent::ExitRequested` with sends due within 24 h (or queued) → prevented once, `app:quit-warning {count, nextAt}`; the toast's "Quit anyway" calls `app_quit`. The menu bar (`native/menu.rs`, `QUIT_ID`) builds Peregrine › Quit as an ordinary item on ⌘Q that calls `AppHandle::exit`, not AppKit's predefined Quit (which calls `terminate:` and never raises ExitRequested). Dock › Quit and AppleScript `quit` still bypass it (tao has no `applicationShouldTerminate:`). |
| R12 | Migration 8: `outbox.remind_started`, set in the transaction that inserts the follow-up (or when it is skipped). Every pass and launch starts the reminder of a `sent` row without one (counting a relative reminder from the confirmation, `updated_at`); a row failing for 10 min raises `remind-failed`. Starting one emits `snooze:changed`. |

**Follow-ups** (columns `sent_hmid`, `sent_at`, `hold_until`, `unchecked`). R16: an "if no
reply" reminder fires only after its account has finished a sync pass since launch, wake or an
engine restart (Idle state event); meanwhile `hold_until = now + 60 s` (the timer never spins),
and after 30 min of app time it fires anyway with `unchecked` ("couldn't check for replies").
Each pass detects a sleep itself (wall clock ahead of the sleep-excluding `Instant` by over a
minute) before firing anything, so it does not depend on the debounced wake hook; a wake restarts
the 30-minute wait. `follow_up_set` on a thread where someone already answered my last message
counts replies from now (else the reminder resolved as replied at once).
Engines disabled → assumed synced. D3 clause 5: a reply on **any account** cancels it when its
In-Reply-To (`rthMsgId`, set by the engine for received mail too) or its thread's References
(`ThreadReference`) names `sent_hmid`. `ReturnedView` gains `sentAt` and `unchecked` (the row
shows "No reply · sent 3 days ago").

**UI.** One `WhenPicker` for Snooze, Send later and Remind: live preview, flags, `{error}` text,
typed presets (`presetInputs`), base time, options row (Tab / ⇧Tab). Composer: ⌘⇧H (alias ⌥⌘R)
opens Remind inline; again toggles if-no-reply / regardless; ⌘1–⌘4 = 1d / 2d / 3d / 1w (they keep
the clock time, like typing them); durations count from the send (`afterSendSecs`), anything
else is absolute; footer chip with ×; a reminder not after the Send later time turns the chip to a
warning and ⌘↵ opens the picker. Toast "Sent. Reminder Mon 7 Dec, 09:00 if no reply." Threads: H
on a thread with a reminder, or outside the inbox with your message last, opens Remind; palette
"Remind me…", "Reminder settings". G H is **Reminders** (snoozes and follow-ups together, marked
by kind; H edits, ⌫ removes a reminder). A bell marks rows with a reminder (`remindStore`).
Review fixes: with Send later set only durations and presets count from the send time; anything
else is read against now and must be after the send (`validate`: "before it sends (…)"); every
Remind picker refuses a time more than a year out (the backend limit) before it closes, and ⌘↵
checks the same; the mode toggle on an existing thread reminder is saved at once; the default
reminder's "weekdays only" is worked out from the real send time; a `failed` send with an
automatic retry pending shows "Sending… trying again", not a failure (`OutboxUpdateEvent.autoRetryAt`).

## M4 UI: snooze, send later, split inbox (`src/features/{snooze,scheduled,splits}/`)

**Time picker** (`snooze/WhenPicker.tsx`, shared by H and ⌘⇧L): the caret is always in the
time field, so every printable key types into it: a digit is the start of "2w", "3d 9am" or
"dec 24" and never picks a preset (it used to, while the field was empty: typing "2w" snoozed to
preset 2 on the 2). Presets from `when.presets(now)` are ⌘1–⌘5 (from anywhere, text or not), or
↑↓ + Enter while the field is empty. Free text is parsed live by `parseWhen`, with
"2w → Thu, Dec 17, 10:24 AM" shown under the field; Enter applies the typed time when there is
text (a miss shakes, nothing happens, and the line says it can't read it; a bare "2" is not a
time), else the highlighted preset. The keys are `whenPickerKey` in `snooze/model.ts`; the hint
line reads "Type a time, or ⌘1–⌘N". Modal for snooze/reschedule, inline (anchored above the
footer) in the composer. "Remind me if no reply" (⌥⌘R) is not this picker: it cycles day
counts in the composer footer and has no text field.

**Text field + single-key menus (audit, 3 Dec 2026).** Rule: a plain printable key never acts
while the caret is in a text field; menus that have one use ⌘-digits there. When picker: fixed
(above). AI card (⌘J, AI bar v3): the caret is always in its instruction field, so digits and
letters type there in every state and never act; the chips are ⌘1–⌘4 (`cardKey`), and the tone
menu (⌘4) picks with ⌘1–⌘6, ⌘7 Custom…, ↑/↓ + ↵, or ↵ on a description typed in the field
("5th-grade level", "@team voice"; paste and IME work) (`toneKey`, both in `bar.ts`). A held
⌘-digit acts once (the held ⌘4 that opens the tone menu never picks). The quick bar under a body
selection takes only ⌘1–⌘4 and Esc. Both pickers with a field ignore an input method's keys
(`isImeKey`: composing, or WebKit's keyCode 229). Send from (1–9) has no text field, unchanged. Move/label picker (L), Change signature (⌥⌘S), the
command palette, search, recipient autocomplete, the split editor and Settings → AI → Model
pickers have no plain single-key actions in their fields (arrows, Enter, Tab, Esc only). Settings
⌘1–⌘0 are modified; the Shortcuts recorder captures every key by design while recording.

**Snooze (SNZ-1/3/6).** H → picker → `snooze_set(items, until)`. Optimistic removal is a local
hide set (`snooze/store.ts`) that `ProjectedRows` filters out of every view but Snoozed; an
entry stays until the thread returns, the snooze is cancelled/undone, or `snooze_set` fails
(rows come back + danger toast), so a requery during the server move never flashes the row.
Cursor moves past snoozed rows like triage (NAV-2). Z undoes the newest of {snooze, held send,
triage action} (`snooze_cancel` + requery). Snoozed view (G H, role `snoozed`): `snoozes_list`
grouped Today/Tomorrow/This week/Later, J/K, Enter opens, H re-snoozes (`snooze_edit`),
⌫ unsnoozes. `snooze:returned` (and `snooze_returned_list` at start) → "Returned" pill on the
row until the thread is opened or acted on (`snooze_returned_clear`).

**Follow-up (SNZ-5)**: composer footer select "Remind me if no reply…" (reached with ⌥Tab from the body, see
Composer keys below; ⌥⌘R cycles off/1/2/3/5/7/14 days) → `draft_send({followUpDays})`.

**Send later (SND-2/3/5).** ⌘⇧L or "Later" in the composer → `draft_send({sendAt})`; toast
"Scheduled for …" with Z/Undo (`send_undo` reopens it). Scheduled view (G O; a Shell panel,
not a `View`; sidebar entry after Snoozed): `outbox_list` in sections Needs you (late-held,
failed, unknown) / Scheduled (soonest first) / Sending / Sent (last day). Enter = edit
(`send_undo` → composer), H = `outbox_reschedule`, ⌘↵ = `outbox_send_now` (retry for failed),
⌫ = cancel (`send_undo`, stays in Drafts). SND-3 edit keeps the schedule: the composer
opened by Edit (or the late prompt's Edit) starts with `scheduledFor` as a "Scheduled for …" chip
(`src/features/composer/schedule.ts`); ⌘↵ / Schedule re-queues it for that time, the chip's ×
clears it (send now, with the undo window), a pick in Send later replaces it, and a time that has
passed meanwhile sends now. The follow-up it carried comes back too. Edit takes the message out of
the outbox, so closing that composer without sending while the chip is still on reports
`onClose("unscheduled")` and Shell says "No longer scheduled — it won’t be sent" (it is in
Drafts); with the chip cleared nothing is shown (P4: no "Draft saved" toast). Cancel (⌫) and its "Open"
reopen a plain draft (`plainDraft`: no schedule). Z on a just-scheduled send reopens it with the
chip, so it can be cleared or kept. `outbox:late` → modal "This was due … Send now (⌘↵) /
Keep scheduled (Esc) / Edit (E)", queued one at a time (`LatePrompt.tsx`). It appears on its own,
so it never acts on keys meant for something else: while the owner is in a field or has a
composer open it waits behind a toast "A scheduled send is held" with Review, and asks when they
leave the field / close the draft (or on Review). ⌘↵, E and Esc do nothing for 600 ms
(`ARM_MS`) after each prompt appears and never act on a key repeat; a bare Enter never sends
(it presses only a button reached with Tab). When the last prompt closes, focus goes back to the
field or composer the owner was in (the composer's own refocus, caret included). E with a composer
open asks to finish that draft first; after E the next held send waits behind the new composer.
⌘↵ in Scheduled and the composer's Send rest 700 ms after any answer (`answered.ts`), and
Scheduled's Send now also rests 700 ms (`SEND_NOW_ARM_MS`) after the list gets the keyboard back
from a composer; Enter (Edit) is taken once while an Edit is on its way.

**Composer keys (typing safety).** Tab never leaves the body (`composer.bodyTab`): in a list
Tab / ⇧Tab indent / outdent, elsewhere Tab types a tab stop (four no-break spaces), ⇧Tab goes back
to Subject; a snippet trigger expands first. ⌥Tab from the body goes to the footer's other
controls (`composer.footerKeys`: Later, the scheduled time's ×, follow-up, Signature, Mark done,
Attach, then each attachment's Remove; never Send), Tab / ⇧Tab step through them and past either
end return to the body caret. ⌘⇧⌫ discards undoably: the draft is deleted only when an 8 s window
closes; "Draft discarded" (its own toast, not cleared by later triage) Undo or Z brings it back.
Triage actions taken after it are undone first by Z, then the draft; while they sit on top the
delete waits (up to 60 s). A composer command never runs on a key repeat.

**Splits (SPL-1..4, NAV-6).** `View` now includes `{kind:"split", id}`; overlay actions treat a
split as the unified inbox. With at least one split besides Other, "Inbox" resolves to the
first split (`effectiveView`); tabs above the list show unread counts, Tab / ⇧Tab move (only in
the inbox list, no modal, no open thread). Per-split inbox zero names the next split with mail.
Split editor (tab strip "Edit splits", palette `splits.edit` / `splits.new`): ordered list
(drag, or ⌥↑/⌥↓), name, rule builder (all/any of flat, optionally negated conditions:
sent to me directly, from, sent to, from my organisation, mailing list, has attachments, in
label/folder, in account), live `split_preview` count + sample (140 ms debounce), ⌘↵ save,
inline delete confirm, Esc twice to discard edits. Rules nesting deeper than the builder are
shown read-only as JSON, never rewritten. `useSplits` (list cached module-wide, refetched per
frame on `mail:changed`) is also what the palette reads.

**Keys** (`M4_COMMANDS`): H `snooze.open`, ⌫ `snooze.cancel` / `scheduled.cancel`, G H / G O,
⌘↵ `scheduled.sendNow`, ⌘⇧L `composer.sendLater`, ⌥⌘R `composer.followUp`, Tab / ⇧Tab
`split.next` / `split.prev`, `splits.edit`, `splits.new` (palette only).

**Mock** (`snooze/mockWorkflow.ts`, installed from `mock.ts`): snoozes (server move = role
change; `?snoozefast=1` returns after 8 s; `__peregrineMock.wakeSnoozes()`), returned list,
follow-ups, splits with defaults and rule evaluation over the generated mail (internal domains
`larkhill.co`, `halyard.io`; `?splits=0` starts without splits), `split_preview`; compose mock
honours `sendAt`, `outbox_send_now`, `outbox_reschedule`; `?latesend=1` or
`__peregrineMock.lateSend()` simulates an SND-5 late send.

Measured (production build + mock, Browser pane, keydown → React commit + layout): Tab split
switch 3.3 ms p50 / 4.0 max (new split's rows on screen 4–5 ms); H picker open 1.6 ms p50
(17 ms first open, cold); J 1.7 ms p50 for comparison. Dev mode with the pane hidden is
30–65 ms for any view switch (G S, G T included), i.e. React dev + throttled scheduling.

## M3: search + palette (`src-tauri/src/search/{eval,service,commands}.rs`, `src/features/{search,palette}/`)

**Commands.** `search_threads(query, offset, limit) → ThreadPage` (rows hydrated by
`db::queries::hydrate`, identical to `threads_page`; newest first; empty query → empty page but
warms the base). A call whose query text differs from the previous one supersedes it: the older
evaluation stops and rejects with code `superseded`. `search_recent() → string[]`,
`search_recent_add(query) → string[]`, `search_recent_clear()` (app DB setting `search.recent`,
newest first, ≤ 20). State: `Arc<SearchService>` managed in `lib.rs`.

**Why not the single SQL statement.** On the 100k fixture `compile.rs`'s SQL takes ~300 ms for a
broad term (every FTS hit is looked up in `Thread` by text PK, then sorted). `eval.rs` instead:
a *base* (one sequential scan of `Thread`: id, date, flags; sorted newest first; rebuilt per
`data_version`), FTS subtrees condensed exactly as in `compile.rs` but run as
`SELECT rowid … MATCH ?` (rowid only: reading the UNINDEXED `content_id` costs a content lookup
per hit), mapped through an FTS-rowid → thread map that is rebuilt only when
`ThreadSearch_content`'s (max id, count) changes; operator terms are bitsets from the base or one
`ThreadCategory` query. Result positions are cached per (query, data_version), so paging and the
live refresh are slice + hydrate. Tests compare it with the SQL reference on every fixture query
plus 3,000 fuzzed queries.

**Search during sync (B9).** Base builds are single-flight (`Bases::get`). A *keystroke* (a first
page whose text differs from the query on screen) at a new `data_version` is answered from the
previous base while the new one is built on a background thread (`set_background_db`, set in
`lib.rs`), but only when that base was the current one less than `STALE_WINDOW` (5 s) ago, i.e.
search is in use while mail syncs. An older base (search last used a while ago, or the first
query of a session opened with text) is never served: the keystroke waits for the current base.
Results are cached by the base's own version. The query answered that way is pinned to that
base: its other pages and refreshes read the same base, so pages agree, until the background
base lands; then the pin is dropped and the app emits `search:base`, on which the session
re-runs the query on screen (`SearchSession.onBase`). AI retrieval and the warm-up call always
use the current base. So membership lags by at most one background build (plus at most 5 s of
base age) and is then corrected without user input; rows are always hydrated from the live DB. Without a background DB (tests,
tools) every call builds inline as before. Gate: `search.keystroke_after_commit` p95 ≤ 60 ms
(keystroke right after an indexing commit, 100k fixture); the inline number is reported as
`search.keystroke_after_commit_inline`, the first keystroke of a fresh service as
`search.first_keystroke`.

`cargo test --release --lib search::eval_tests::timing_100k -- --ignored --nocapture` (100k,
200-row first page incl. hydrate, M-series under parallel-build load): every keystroke of 13
typed queries p50 7.5 ms / p95 30 ms / max 89 ms (`a` = 91k hits: 38 ms); base rebuild after an
engine commit 36 ms (so a keystroke right after a commit ≈ 45-75 ms); first search after launch
(FTS map + base) ~110-140 ms, paid at idle 1.5 s after launch (Q2 warm-up call; again when the
bar opens), not on a keystroke.

**UI.** `/` (`search.open`) swaps the main-bar title for `SearchBar`; `SearchSession` (Q2: no
debounce: a keystroke with nothing in flight is sent at once; keystrokes during a query coalesce
into one trailing query for the newest text; latest wins, but the in-flight answer is still
shown when the newest text extends it; clearing the box restores the base view at once; the search base is warmed at idle 1.5 s
after launch, and again when the bar opens) installs results with `PageCache.replace(fetcher, firstPage)` (atomic, no
empty frame) on the shell's one cache, so ThreadList, J/K/Enter, selection, triage and the overlay
work unchanged; projections/actions use `SEARCH_VIEW` = role `all` (Mark done keeps a result,
Trash/Spam remove it; M365 moves use every source folder). Esc: completions → thread → leave
search (base view fetcher back, saved cursor restored). Completions: operators, `from:/to:`
people (`contacts_search`), `in:` roles + folders/labels, `before:/after:` dates; operator terms
tinted via a mirror under a transparent input (colour only, so glyph metrics match). Recent
searches are recorded on Enter and on opening a result. Mock: `src/features/search/mockSearch.ts`.

**Palette (⌘K).** Every registered command (shortcut shown), splits, folders/labels per account,
people (↵ composes to them; `ComposeInit.to`), recent searches, and "Search mail for …" (first
when the text looks like a query). Ranking (`fuzzy.ts`): exact > prefix > word start > initials
> substring > scattered, × kind weight, + recency boost (localStorage `pg.palette.usage`, 3-day
half-life). Production build, 12k mock: open p50 3 ms, first open after load 17 ms.

## Server search (SRC-4: `src-tauri/src/search/remote.rs`, engine patch 0007)

Falls back to the server for mail the local index can't find yet: bodies outside the body
window, and (with patch 0007) messages a first sync has not stored at all.

**Path.** No new network code, tokens or scopes in Rust. The pinned engine already has
`search-remote` (engine-protocol §3.2): IMAP SEARCH on a connection of its own (Gmail: X-GM-RAW),
answering `ProcessSearchResult` lines of *local* thread ids. Peregrine asks it with
`fetchLimit: 20` (the engine downloads and indexes the newest matched bodies, so those threads
turn into ordinary local hits) and `ingestLimit: 100` (patch 0007: matches with no local row get
their headers stored through the sync's own ingest path, newest first). "Only the engine writes
the mail DB" holds, and every server result is a real local thread.
Rejected alternatives: Rust-side Gmail API / Graph `$search` would need new scopes
(`gmail.readonly` or Graph `Mail.Read`; Microsoft's `Mail.ReadWrite` would do) and a second
token path, and would return rows that don't exist locally, needing a read-only preview and a
separate open path. The engine route reuses IMAP scopes already granted.

**Translation** (`plan_gmail`, `plan_imap`; parsed local query → request per account):
- Google → `gmailRaw` only: words/phrases (quoted when Gmail would read them as syntax),
  `from: to: subject:`, `has:attachment`, `is:unread/read/starred`, `-is:starred`,
  `in:inbox/sent/drafts/trash/spam/anywhere`, `in:important` → `is:important`, `in:<label>` →
  `label:<name, spaces and / as ->`, `after:/before:` → epoch seconds (exact), `-x`, `(a OR b)`.
  `folderIds` only when the query names Trash/Spam/anywhere (All Mail + Trash + Spam folders);
  otherwise the engine searches All Mail, which leaves Spam/Trash out like the local default.
- Microsoft 365 → IMAP `criteria`: `text`, `from`, `to:` → `or(to, cc)`, `subject`,
  `unread/read`, `flagged/unflagged` (also `in:starred`), `since` (day of the instant),
  `before` (that day if it is a midnight, else the next day: never narrower than local),
  `and/or/not`. A top-level `in:` picks `folderIds` (role, or path / last path segment, case-
  insensitive; `in:anywhere` = every folder); none → the engine default (all but Spam/Trash).
- Not sent (account reported `unsupported` with a reason) rather than sent broadened:
  M365 `has:attachment`, `in:` inside OR/NOT, `in:important`, `in:snoozed`, unknown folder;
  Gmail `in:archive`, `in:snoozed`; empty query; a request over the engine's 1024-byte term limit.
  Non-ASCII terms on M365 fail in the engine (no LITERAL+); shown as "only searches plain text".

**State** (`RemoteSearches`, in `SearchService.remote`): one current search, `searchId`
`pg-search-<n>` shared by its per-account packets. `start(query)` with the same trimmed text
returns the current one unless an account of it is `failed` or `not-running`, in which case it
asks again (retry); other text cancels it first (`search-remote-cancel` to accounts still
searching) and the engine also supersedes. `start` and `cancel` are serialised, and `rev` is
taken under the state lock, so revisions seen by the UI only grow.
`cancel(query)` cancels only a current search for that text: the UI's cancel for text it left
can arrive after the start for the new text and must not stop it. Results replace an account's thread list (each
result is cumulative); stale `searchId`s and unknown accounts are dropped. When an engine exits,
the supervisor sends the listener `{id:"", done, error:"engine-exited"}` for that account.
Per-account `state`: `searching | fetching | done | failed | unsupported | not-running`, plus
`detail` (user-facing reason) and `matched`.

**Merge.** `SearchService::page(query)`: when a server search for the same trimmed text has ids,
the ones the local hits don't contain (and the base knows) follow the local hits, newest first,
with `ThreadRow.server = true`; `ThreadPage.serverTotal` counts them (both fields are omitted
when false/0). Cached per (query, data version, remote rev). A server thread whose body gets
indexed becomes a local hit and leaves the server part on the next page call.

**Commands / events.**
| Command | Args | Returns |
|---|---|---|
| `search_remote_start` | `query` | `RemoteStatus \| null` (null for an empty query); returns at once |
| `search_remote_cancel` | `query?` (only that search; none = whatever is current) | `()` |
| `search_remote_status` | | `RemoteStatus \| null` |

`RemoteStatus = {searchId, query, rev, done, accounts: [{accountId, state, detail, matched}]}`;
event `search:remote` carries it on every change. Rows are read through `search_threads` as
before.

**UI** (`session.ts`, `SearchBar`, `serverStatus.ts`, `ThreadRow`). Trigger policy: the server is
asked by itself only when a query's local results are fewer than 20 (`SERVER_AUTO_BELOW`), the
trimmed text is at least 3 characters (`SERVER_AUTO_MIN_CHARS`; shorter text matches most of a
mailbox on the server and each search downloads bodies), and the text has not changed for 700 ms
after the results landed (`SERVER_AUTO_DELAY_MS`); ⌘↵ in the search input (or the "Search
server" link after the count) asks at once whatever the local count or length. When a finished
search has a failed or not-connected account the status becomes a "retry ⌘↵" button, and ⌘↵ on
the same text asks again.
Typing other text (not just whitespace) cancels it; closing search cancels it. Each
`search:remote` event for the query on screen refreshes the list only when some account has
matches. Local results never wait: the server part is appended by a later refresh. The bar shows
"N conversations · M more on the server" / "searching the server…" / "nothing more on the
server" / "server search unavailable|failed" with per-account reasons in the tooltip. Server
rows carry an "On the server" pill, the first one a rule above it; J/K, triage keys and Enter work
on them as on any row, and opening one is the normal thread view (bodies via `need-bodies`).
With nothing local the empty state says the server is being asked. The browser mock answers
after ~0.6 s with up to 3 threads sharing a word (`?serverfail=1` fails).

Not covered: Gmail search matches whole words, while the local search treats the last word as a
prefix, so a half-typed word (`invo`) finds nothing more on Gmail (IMAP `TEXT` is a substring
match and does). A match the engine can't map or ingest beyond `ingestLimit` per search (100); with an
unpatched engine (no 0007) unsynced matches are silently missing. ⌘↵ works only in the input
(from the list, `/` first). No server search for Microsoft `has:attachment` (IMAP has no
attachment criterion).

## Reading (`src-tauri/src/reading/`, PRD READ-3/4/6/7, NAV-7, ACT-6, CMP-11)

### App DB settings (key → JSON value; read on every use, so a write takes effect at once)

| Key | Type | Default | Meaning |
|---|---|---|---|
| `reading.remoteImages` | `"trusted"` \| `"block"` \| `"allow"` | `"trusted"` | READ-3 global policy. `trusted` loads remote images for people you know (below), `block` for nobody, `allow` for every message (always through the proxy, never trackers). No row = `trusted`: installs that never chose moved from the old default `block` (see "People you know"). |
| `reading.trustOrganization` | `bool` | `true` | With `trusted`: senders in your organisation. |
| `reading.trustFrequent` | `bool` | `true` | With `trusted`: people you have sent mail to at least `reading.trustFrequentMin` times. |
| `reading.trustFrequentMin` | int 1..10 | `2` | Threshold for the rule above. |
| `reading.imageAllowSenders` | `string[]` (lower-cased addresses) | `[]` | READ-3 "Always for <sender>". Matched against the message's first From address. |
| `reading.imageBlockSenders` | `string[]` (lower-cased addresses) | `[]` | READ-3 "Never for <sender>": overrides every rule (organisation, frequent, allow list, `allow`), but not an explicit "Load images" for one message. Adding an address to one list removes it from the other. |
| `reading.mutedThreads` | `[{accountId, threadId, mutedAt}]` (`mutedAt` unix s) | `[]` | ACT-6. Muted threads never notify; a new message on a muted thread that is in the inbox is archived. |
| `notify.enabled` | `bool` | `true` | NAV-7 master switch for new-mail notifications. |
| `notify.splits` | `string[]` | `["important"]` | NAV-7: which inbox splits notify. Each entry is a split id **or** a split name (case-insensitive), `"other"` for Other, or `"inbox"` for every inbox thread. `[]` = no notifications. |
| `compose.snippets` | `[{id, name, trigger, body}]` | `[]` | CMP-11. `trigger` is the `;word` shortcut without the `;`; `body` is plain text (newlines kept). |

The settings UI can write these keys directly; commands below also write the first three.

### Commands (types in `types.rs` "Reading"; UI wrappers in `src/features/thread/readingApi.ts`)

`thread_get(threadId, options?: {loadRemote: messageId[]})` — `MessageView` gains (flattened)
`remoteLoaded`, `remoteReason` ("message" | "sender" | "global" | "org" | "frequent" | "self"),
`remoteSenderBlocked` (sender on the never list), `trackersBlocked`, `unsubscribe`
(`{method: "one-click"|"mailto"|"url", target, subject?, body?}`) and `invite` (READ-7,
`InviteView | null`, below). `image_allow_sender(email, allow) → string[]` (allow list),
`image_block_sender(email, block) → string[]` (block list), `image_trust_info() → {domains,
frequentCount, ready}` (Settings: organisation domains found, people at the current threshold,
whether the background count finished); event `reading:image-trust` `{narrowed}` (the trust set
or your organisation changed; `narrowed`: someone stopped being trusted. The UI, listening from
app start in Shell and asking `image_trust_info().ready` once to catch a build that finished
first, runs `threadCache.refreshImagePolicy`),
`remote_image(url) → data: URL`, `file_ensure(fileId) → path`, `file_open(fileId)`,
`file_save(fileId, path?) → path | null` (no path = system Save dialog, Downloads first; null =
cancelled), `file_preview(items, index, token) → bool` (Quick Look over a set, toggle; docs/attachments.md), `file_preview_close()`, `file_open(fileId, confirmed) → {needsConfirm, filename}`, `file_save_to(fileIds) → {folder, folderName, paths, failed}`, `file_reveal(path)`, `file_data_url(fileId) → data: URL`,
`unsubscribe_info(messageId)`, `unsubscribe_one_click(messageId) → HTTP status`,
`thread_mute(accountId, threadIds, muted) → MutedThread[]`, `muted_list`, `snippets_list`,
`snippets_save(snippets)`. Event `file:progress {fileId, phase: downloading|ready|error, path, error}`.
Plugins: `tauri-plugin-dialog` (Save dialog) and `tauri-plugin-notification` (NAV-7), both used
from Rust only, so no capability entries.

### READ-3 remote images

- Default path unchanged: every remote reference is stripped and `hasRemoteContent` set.
- Load mode (`sanitize::RenderOpts{load_remote}` per message, chosen by `RemotePolicy`: this
  call's ids, then the sender allowlist, then the global policy): ammonia still runs with the
  same allowlist; only `<img src>` with `http(s)`/`//` survives, and the post-pass turns it into
  `src=<1×1 GIF> data-pg-remote="<normalised URL>"`. Images with width/height ≤ 2 or hidden by
  inline style (`display:none`, `visibility:hidden`, `opacity:0`) are dropped and counted
  (`trackersBlocked`). Remote CSS (`url()`, `@import`, `background=`) stays stripped in every mode.
  A message cannot forge `data-pg-*` (not in the attribute allowlist). Tests:
  `db::sanitize::tests::load_remote_*` (the whole XSS corpus is re-run in load mode).
- **Why a proxy instead of `img-src https:` in the frame CSP:** a `srcdoc` iframe inherits the
  app's CSP (`img-src 'self' data: blob:`), so allowing https in the frame alone would not work,
  and widening the app CSP would let any app context load remote images. `MailFrame` resolves
  `img[data-pg-remote]` with `remote_image` (Rust `reqwest`: no cookies, no Referer, generic UA,
  public hosts only; raster images only by magic bytes, SVG refused; ≤ 8 MB; 48 MB in-memory
  cache) and swaps in a `data:` URL. The frame CSP is unchanged (`img-src data: cid:`).
- **Outbound guard (`reading::net`, image proxy and one-click unsubscribe).** `check_static`
  refuses non-http(s), credentials, `localhost`/`.local`/`.internal`/dotless names and non-public
  IP literals. `ip_is_public` refuses private, loopback, link-local (169.254.169.254 metadata),
  CGNAT (100.100.100.200), 192.0.0.0/24, benchmarking, multicast, broadcast, reserved,
  unspecified and documentation IPv4, and IPv6 forms that embed IPv4 (mapped, compatible
  `::/96`, NAT64 `64:ff9b::/96` judged by the embedded address, `64:ff9b:1::/48` refused, 6to4
  judged by the embedded address); any other IPv6 must be global unicast `2000::/3`, minus
  `2001::/23` (Teredo, benchmarking, ORCHID) and documentation (`2001:db8::/32`,
  `3fff::/20`), which refuses ULA (fd00:ec2::254), link-local, site-local, multicast,
  discard-only, IPv4-translated and unassigned space. IP literals never reach the resolver
  (hyper connects to them directly), so `check_static` is what guards them, on the first
  request and on every redirect hop.
  **DNS rebinding:** clients come from `net::guarded_builder()`: a custom reqwest DNS resolver
  (`GuardedResolver`) resolves the name once per connection, refuses it if any address is not
  public (a mixed answer is refused whole), and returns exactly the validated addresses, so the
  socket connects to the checked IP; the URL keeps its host name, so SNI, certificate checks and
  `Host` are unchanged. `no_proxy()` so a system proxy cannot bypass the resolver. Redirects:
  ≤ 3 (`MAX_REDIRECTS`), each hop passes `check_static` in the redirect policy and its name goes
  through the same resolver when it connects. Tests (`reading::net_tests`, local fake HTTP
  server + fake resolver): pinned connect with the original `Host`, private/metadata/mapped/
  CGNAT/mixed answers refused before any request, a name that flips to private after the first
  lookup refused on the next connection, redirect hops to a private name / IP literal /
  `localhost` refused, redirect cap.
- "Load images" (⇧I / banner button) is per message for the session (`threadCache` keeps the ids
  and sends them with every `thread_get`). "Always for <sender>" writes
  `reading.imageAllowSenders`; the note under the header then offers "Stop". "Never for
  <sender>" sits in the banner's ⋯ menu and in the menu of the faint image mark shown in the
  header of a message whose images loaded by trust (no note or banner then; the mark's tooltip
  says why). A never-listed sender gets a one-line note ("Load once" / "Undo") instead of the
  banner. Palette: "Always / Never load images from this sender" (newest other sender).
  Any image-setting, identity or internal-domain change runs `refreshImagePolicy`: when it can
  stop images loading (`narrowed`, the default) cached renders that loaded images are dropped,
  so none is painted (or its images fetched) under the looser policy; the rest are marked stale
  and keep painting while refetched.

#### People you know (default policy `trusted`; `reading/trust.rs`)

Decision per message (`RemotePolicy::reason`, in this order): "Load images" for the message →
block list (none) → allow list ("sender") → `allow` ("global") → with `trusted`
(`trust::Trust::reason`): a copy in Spam / Junk or Trash (none: the provider's spam verdict is
the one authentication signal the engine keeps) → your own address as From ("self" with Sent
evidence, else none: "from yourself" forgeries) → every Reply-To must be the sender, in your
organisation or a frequent correspondent (else none) → organisation ("org") → frequent
correspondent ("frequent") → none.

- **Organisation**: the From domain equals or is a subdomain of a domain of your accounts,
  identities / aliases or `internalDomains`, minus public mail providers
  (`trust::PUBLIC_PROVIDERS` + `PROVIDER_FAMILIES` such as `hotmail.*`, `yahoo.*`, `gmx.*`; the
  one maintained list, mirrored for the browser mock in `src/features/thread/imageTrust.ts`).
  `internalDomains` unset reads its registry default, as in Settings and the Team split. The
  policy inputs (mode, toggles, threshold, allow / block sets, organisation domains, your
  addresses) are cached in `Reading` and rebuilt only when `AppDb::config_gen` (bumped by every
  setting or identity write) or the account list changes; a change of the organisation emits
  `reading:image-trust`. **Spoofing:** the engine stores no Authentication-Results / ARC / DMARC
  data (`Message.data` keeps only the envelope, References and the List-* headers of patch
  0005), so a forged From in your domain, or of someone you email often, or on your allow list,
  is trusted like a real one. Guards: Spam / Trash copies, "from yourself" without Sent
  evidence, and a Reply-To that is neither the sender, your organisation nor a frequent
  correspondent all turn the people-you-know rules off for that message. Images still only come
  through the `remote_image` proxy (no cookies, no Referer, public hosts only, trackers
  dropped), so the leak is "opened" plus your IP. Settings says so in one line.
- **Frequent correspondents**: recipients (To / Cc / Bcc, each once per message, never yourself)
  of messages you sent, with positive Sent evidence only (Gmail `\Sent` label or a copy in a
  Sent mailbox; a From of yours is not enough, since an inbound forgery "from you" would make its
  recipients trusted; drafts never), each send once by row id and RFC Message-ID (the same send
  in both mailboxes, or Exchange's duplicate Sent copy) — counted over all accounts into an
  in-memory `TrustSet` (address → count). Full build on a background thread after the launch
  warm-up (`bootstrap::start` `after`), reading the messages of threads in Sent mailboxes (no
  Sent mailbox yet: empty); then incremental per `mail:changed` (PK lookups of the changed ids
  not yet counted, coalesced on one worker; a backlog over 400 ids, such as an initial sync,
  becomes a full build at most every 2 min). If the launch build found no mail DB, the next
  change schedules it again; ids that arrive while a full build reads are applied incrementally
  after it. A full build that changes who is frequent, or an increment that makes someone
  frequent, emits `reading:image-trust`. Removals are only settled by the next full build. Not persisted (rebuilt at each launch). The set is swapped whole behind an
  `Arc`, so a `thread_get` takes a pointer and each decision is hash lookups (budget
  `reading.image_decision`, p95 ≤ 0.05 ms; build `reading.trust_build`, report only).
- **Body cache**: the sanitised-body LRU (`db/bodies.rs`) keys on the decision's outcome
  (`RenderOpts::load_remote`), so trusting or untrusting a sender never serves the other render
  (test `thread_get_trusted_policy_and_body_cache_follow_the_decision`).
- **Prefetch / hidden pre-layout** (Q4 warm, B6 `Prerender`) call the same `thread_get` and only
  cache HTML (`Prerender` uses `MailFrame measureOnly`, which resolves no images): remote images
  are only ever fetched when the message is shown, and then only per the current decision.
- **Migration** (one-shot): installs that never touched the setting have no app-DB row and read
  the new default. The `settings.json` mirror of an older build (file `version` 1) says
  `"block"` for them; the import treats a key's former default (`registry::former_default`,
  with the file version that changed it, 2) as "unchanged" when there is no row and the file is
  older, so it does not pin them to `block`. That launch rewrites the file at version 2; from
  then on a hand edit to `"block"` imports like any other value. Anyone who picked Block or Load
  automatically in the app has a row and keeps it.

### READ-4 attachments

The engine has no per-file download: `MailProcessor` writes every attachment when it fetches the
message body. `file_ensure` therefore sends `need-bodies` for the file's message straight to the
engine (patch 0009 skips a stored body only when all of the message's files are on disk, so a
missing file makes it refetch the body and rewrite the files; re-sent every 20 s because it is dropped before
the foreground worker exists), polls for `files/<id[0:2]>/<id[2:4]>/<id>/<name>` (90 s
timeout) and emits `file:progress`. Paths are built from the File row (`localFilename` or the
engine's `filenameOnDisk` replacement), with `.`/`..`/separators neutralised. Open = default app
(`tauri-plugin-opener::open_path`); Save = copy (Save dialog); **Quick Look = `/usr/bin/qlmanage -p
<file>`** (v1: a separate Quick Look window, closed by Space again — the child is killed — or its
own close button; QLPreviewPanel in-process would need an Objective-C helper). Inline images:
`img[data-pg-cid]` → `file_data_url` (raster ≤ 10 MB) → `data:` URL, same path as remote images.
Inline images referenced by the body are not repeated in the attachment list. UI: chip click =
open; hover/focus reveals Quick Look and Save; Space = Quick Look of the focused chip, else the
newest attachment (declines when there is none, so Space still scrolls); spinner while
downloading, red chip + retry on error, toast on save.

### READ-6 unsubscribe (⇧U, or the header chip)

`reading::unsub::pick`: one-click (List-Unsubscribe-Post `List-Unsubscribe=One-Click` + an https
URI) → `unsubscribe_one_click` POSTs `List-Unsubscribe=One-Click` from Rust (URL re-read from the
mail DB, not taken from the UI; public hosts only; no cookies); else mailto → `draft_create` (kind
new, to/subject/body from the URI) and the shell opens the composer on it (`pg:open-draft` window
event) so nothing is sent without the user; else https/http link → opened in the browser. Mailto
and web go through a confirmation dialog (↵ confirms, Esc cancels). One-click has no dialog (P5,
`features/thread/unsubscribeUndo.ts`): the toast "Unsubscribing from X · Z / Undo" shows at once and
the POST is held for `UNSUB_UNDO_MS` (5 s), like undo-send; Undo or Z (while it is the newest
undoable action) drops it before anything leaves the machine; closing the window only hides it
(the hold runs on), but quitting the app inside the hold drops the request (hence
"Unsubscribing", not "Unsubscribed"; a page reload tries it on `pagehide`); a failed POST raises
a danger toast.

### READ-7 calendar invitations (read-only)

Where it comes from: the engine stores a `text/calendar` part, or an `.ics` attachment, as a
File row (`File.cpp` names an unnamed one `Event.ics`) and writes its bytes under `files/` with
the body. `thread_get` calls `Reading::attach_invites` on the detail: for each message **whose
body is downloaded** it takes the calendar files (`invite::is_calendar`: `text/calendar`,
`application/ics`, `text/x-vcalendar` or `*.ics`; a `text/calendar` part before a forwarded
`.ics`), resolves the path like READ-4 and parses it if it is on disk. It never sends
`need-bodies` and never touches the network. The first candidate that is on disk **and parses**
wins (a `text/calendar` part that is not an invitation falls back to the attached `.ics`).
Parses are cached per file id in `invite::Cache` (512 entries; `None` for a file that is on
disk but is no invitation; a file that is not on disk yet is not cached, so it shows up on the
next `thread_get` after the engine wrote it). A conversation without calendar files costs one
scan of its file list and no connection. Files over 512 KB are not parsed.

Parser (`reading::invite`, hand-written RFC 5545 subset): unfolds lines (CRLF or LF + one
space/tab), splits params outside quotes, unescapes TEXT (`\n \, \; \\`, control characters
dropped, 2 000 chars max), nesting depth ≤ 8, ≤ 20 000 lines, a leading UTF-8 BOM ignored; per
event at most 400 properties plus 200 `ATTENDEE` lines are kept (capped apart, so a long guest
list cannot push out SUMMARY or DTSTART; all attendees are counted). Anything that is not a
VCALENDAR with a terminated VEVENT having a SUMMARY or a DTSTART → `None` (never an error, never
a panic; tests include every prefix of a real file). The master VEVENT (no `RECURRENCE-ID`) wins.

`InviteView` (camelCase on the wire): `method` (upper case; `PUBLISH` when absent), `kind`
(`request` | `updated` = REQUEST with SEQUENCE > 0 | `cancelled` = METHOD:CANCEL or
STATUS:CANCELLED | `reply` | `counter` | `event`), `cancelled`, `sequence`, `summary`, `start`,
`end`, `allDay`, `location`, `organizer`, `attendees` (first 200; `attendeeTotal` counts all),
`recurrence` (RRULE in English: "Every 2 weeks on Mon, Wed", "Monthly on the last Fri",
", until 31 Dec 2026", ", 5 times"; unknown → "Repeats"), `videoUrl`. People:
`{name, email, status (PARTSTAT lower case), role}`; a CN equal to the address is dropped.
Times (`InviteTime {date "YYYY-MM-DD", time "HH:MM" | null, tzid, epoch}`): `…Z` → `tzid "UTC"`
+ epoch; `TZID=` defined by a `VTIMEZONE` in the file → epoch from its STANDARD/DAYLIGHT rules
(yearly `BYMONTH`/`BYDAY` rules expanded, `UNTIL` respected); a `TZID` not defined in the file
→ no epoch, `tzid` passed on (Windows names such as "W. Europe Standard Time" mapped to IANA,
`/mozilla.org/…/` prefixes dropped) and the UI resolves it with `Intl`; floating → neither (the
UI shows the viewer's wall clock). All-day (`VALUE=DATE`): `end` is the **last day,
inclusive** (DTEND − 1), `null` for a single day. No DTEND → DURATION; neither → `end` null.
`videoUrl` = the first `https` URL in `X-GOOGLE-CONFERENCE`, `X-MICROSOFT-SKYPETEAMSMEETINGURL`,
`URL`, `LOCATION`, `DESCRIPTION` whose host is `meet.google.com`, `*.zoom.us`,
`teams.microsoft.com`, `teams.live.com`, `*.webex.com`, `whereby.com` or `meet.jit.si`, without
credentials (searched in the whole unescaped value, not the 2 000-char display text). Other
links in the invitation are not surfaced.

UI (`src/features/thread/InviteCard.tsx`, formatting in `invite.ts`): a card above the message
body: date tile, badge (Invitation / Updated / Cancelled, struck through / "<name> accepted" for
replies / Event), title, date and time in the local zone plus the invitation's own zone when its
offset differs ("9:30 – 10:30 New York"), recurrence, location, "Join on <host>" (opened in the
browser through the same external-link path as READ-6), organizer, and a `<details>` guest
list with a count summary ("5 guests · 2 accepted, 1 declined"). **No RSVP controls**: the card
says "Reply from your calendar". Mock: `mockInvite` in `mockReading.ts` adds one to the
calendar sender's threads. Tests: `reading::invite_tests` (Google with VTIMEZONE and folded
lines, Outlook update with a Windows zone and a Teams link, UTC cancel with a Zoom location,
all-day, DURATION, floating and unknown zones, REPLY, RRULE text, malformed input, 6 000
deterministic byte mutations of the fixtures, BOM, 700 attendees before the title, a join link
after 3 KB of description, look-alike hosts, File row → invite and not-downloaded → none,
`Cache::attach` gating on the body, caching and fallback) and `thread.test.tsx` "READ-7".

### Native macOS (`src-tauri/src/native/`, `src/app/nativeBridge.ts`)

- **Intents.** Everything native that should act in the UI becomes a `native::Intent`
  (`command {id}` · `compose {to, cc, bcc, subject, body}` · `openThread {threadId}` ·
  `reply {threadId}` · `search {q}`), emitted as `native:intent` after the window is shown.
  Intents raised before the UI listens (a mailto: link that launched the app) queue (newest 16)
  until the shell calls `native_ready`, which returns them; from then on they are emitted.
  `nativeBridge.handleIntent` runs a command with `keymap.run(id)` (the shortcut's own handler;
  `edit.find` runs whatever ⌘F is bound to, else `search.open`), creates a draft for compose
  (`draftCreate` + `draftUpdate` for Cc/Bcc, then `pg:open-draft`), and dispatches
  `pg:open-thread`, `pg:compose` (reply) and `pg:search` to the shell.
- **Menu bar** (`native/menu.json` → `menu::install`). Item kinds: `native` (AppKit's own:
  About, Services, Hide, Close Window ⌘W, Undo…Select All, Full Screen, Minimize, Zoom,
  Bring All to Front; Quit ⌘Q is the one exception, an ordinary item that calls
  `AppHandle::exit` so ⌘Q raises `ExitRequested` and the R10 quit warning runs), `command` (a keymap command: `keys` = its default keys, shown in the
  title; `accel` = a real key equivalent, only ⌘N for New Email), `action` (Rust: Check Mail
  Now, Find…, Peregrine Help → README). No single-key or webview chord (⌘C/V/X/A/Z, ⇧⌘Z, ⌘F,
  ⌘\, ⌘K, ⌘J, ⌘,) is ever a key equivalent (`menu::WEBVIEW_CHORDS`), so typing and the
  keymap's ⌘ shortcuts always reach the webview. The UI sends `native_menu_state {enabled,
  keys}` (every command's `keymap.isLive` and current keys, coalesced 120 ms after
  `Keymap.onChange`, only when changed): items grey out where the shortcut would do nothing and
  titles / ⌘N follow remaps. `tests/e2e-shortcuts/inventory.mjs --check` fails when menu.json's
  keys differ from the keymap defaults or an accel breaks those rules.
- **Dock menu** (`native/dock.rs`): `applicationDockMenu:` added to tao's app delegate class at
  launch (objc2 `class_addMethod`), returning New Email / Open Inbox / Check Mail Now.
- **URLs** (`native/urls.rs`, Info.plist `CFBundleURLTypes` mailto + peregrine,
  `RunEvent::Opened`): mailto (RFC 6068: `+` is literal; to/cc/bcc/subject/body; other headers
  such as `attach` ignored), `peregrine://compose|open|search`. Strict limits: ≤ 50 valid
  addresses, subject ≤ 998 chars, body cut at 100k chars, thread ids `[A-Za-z0-9:_.-]{1,128}`,
  query ≤ 500 chars with no control characters; anything else is ignored (logged by scheme only).
- **Global New Email hotkey** (`native/hotkey.rs`, tauri-plugin-global-shortcut): setting
  `app.newEmailHotkey` (keymap chord or null, default null) must hold two of ⌘/⌃/⌥ and end in a
  letter, digit or Space (one modifier would steal other apps' ⌘ shortcuts, ⌥ characters or ⌃
  caret moves). The Carbon handler matches an atomic shortcut id, never the `apply` lock
  (which is held across the plugin's main-thread calls). `settings_set` registers it first and stores only if macOS accepted it (else the old one stays).
- **Default mail app** (`native/mailapp.rs`): `native_mail_app_status` (LSCopyDefaultHandler…)
  and `native_mail_app_make_default` (LSSetDefaultHandlerForURLScheme "mailto"; only from the
  Settings button; refused outside an app bundle).
- **Check Mail Now**: `engine.wake_all()` + the compose scheduler's kick (as after a system wake).
- **Test isolation**: `PEREGRINE_KEYCHAIN_SERVICE` overrides the Keychain service
  (`paths::keychain_service()`), so a test bundle never reads or prompts for the real items.
  Debug builds only: `PEREGRINE_SELFTEST=window` drives close / reopen / full screen against the
  real window and logs `selftest:` lines plus the installed menu bar and Dock menu.
### ⌘F: find in the conversation (`src/features/thread/{FindBar.tsx,findDom.ts,findText.ts}`)

- **Keys.** `thread.find` (⌘F) opens a compact bar floating over the top right of the open
  conversation (a zero-height sticky dock with the bar absolute inside it: out of flow, so
  opening and closing never moves the text being read; WebKit has no scroll anchoring),
  focus in its field (the last search selected when it opens again; ⌘F in the open bar selects
  it). `find.next` ⌘G / `find.prev` ⇧⌘G (and ↵ / ⇧↵ in the field) step, wrapping. Esc closes
  it: in the field by its own key, with focus back in the conversation through a `nav.back`
  handler registered while it is open (the newest layer closes first). Focus goes back where it
  was before ⌘F, so J / K work at once. Outside a conversation the shell's fallback handler for
  `thread.find` (it runs only when no conversation handled it) opens mail search, as `/`: the
  list, search results, Snoozed and Scheduled.
  In the composer ⌘F does nothing (the composer is its own key scope: no in-draft find), nor in
  another text field, the sheet, Settings or the palette. Moving to another conversation closes
  the bar.
- **Typing safety.** The field is a text field, so `dispatchKey` leaves its keys alone; the bar
  also stops propagation of every key it doesn't handle. ↵ / Esc from an input method
  (`isImeKey`) only confirm or cancel the candidate. A held ↵ / ⌘G keeps stepping (they only
  move); a held ⌘F acts once.
- **What is searched, in order of the messages.** Expanded bodies: the frame's text nodes, walked
  from the parent (`allow-same-origin`; no listener or script in the frame). Collapsed messages:
  their stored body, parsed inert with `DOMParser`. The view fetches only expanded bodies (B5), so
  opening the bar reads every body once in the background (`thread_get` without `expandedOnly`;
  the cache and the view's detail are untouched) and parses them in ~8 ms slices, newest first,
  yielding between slices and searching again after each; a body joins the search once parsed.
  Until then, and for bodies the engine hasn't downloaded, the snippet. Quoted text (folded or
  not) is searched; a translation on screen is searched instead of the original. Headers are
  not. Text the mail hides itself is never counted: inline `display:none`, `visibility:hidden`,
  `max-height:0`, `opacity:0`, `hidden` (a preheader); in a frame on screen also its computed
  style, so the mail's own `<style>` rules count (`.preheader{display:none}`, mobile-only
  copies), except our own quote folding. A stored body has no layout, so a class-hidden copy
  counts until its message opens, then the count corrects. Not `mso-hide:all`: only Outlook
  hides that.
- **Matching** (`findText.ts`, pure): one folded string per message with a map back to (text node,
  offset). Case-insensitive; Latin accents ignored (U+0300–U+036F after NFD); Devanagari matched as
  written (vowel signs, viramas and nuktas change the word; NFD on both sides); whitespace runs,
  NBSP and newlines are one space; soft hyphens and zero-width spaces vanish; curly quotes match
  straight ones; block boundaries are a separator a query never contains, inline tags are not.
  Matches don't overlap. Frame indexes are cached per loaded document, stored-body indexes per HTML
  string in a cache held per conversation (`StoredIndexCache`, unbounded within it and dropped
  with it: a search touches every message every keystroke, so a smaller cap would re-parse
  every body each time): a keystroke is an `indexOf` loop and the ranges around the current match.
- **Highlights: the CSS Custom Highlight API**, in each frame's own registry
  (`frame.contentWindow.CSS.highlights`, a `Highlight` from the frame's realm, styled by
  `::highlight(pg-find)` / `::highlight(pg-find-current)` in `FRAME_BASE_CSS`; the page's registry
  for a translation). Supported by WebKit since Safari 17.2 (the app's WKWebView on macOS 26/27)
  and Chromium; checked to paint inside a script-less sandboxed same-origin frame in both. Chosen
  over `<mark>` wrappers because it never touches the message DOM: nothing can leak into a reply's
  quote, a draft, ⌘C or the stored HTML, frame heights don't change, and closing is emptying the
  registries. At most 1,500 ranges are painted at once (around the current match); the count is
  exact.
- **Current match.** Typing makes current the first match on screen at or below where the owner is
  reading (under the bar; not in a collapsed message or a folded quote), as a browser's find does,
  and scrolls only when it is outside the viewport; with none below, the first on screen (wrap);
  with none on screen, the first one, which the first ↵ / ⌘G then reveals instead of stepping:
  typing never expands or unfolds anything. Reopening with the last query (⌘F) counts and
  highlights it the same way but never scrolls; if that match is off screen the first ↵ reveals it. Stepping onto a collapsed message expands it (the
  match is found again by message and ordinal once its frame loads); onto folded quoted text it
  unfolds that message's quote; then the conversation scrolls the match to a third of the way
  down under the bar (frame offset + the match's rect in the frame). A just-revealed match is kept
  in view for 1.5 s while the conversation settles under it (a quote unfolding, a body loading
  above it): every search in that window scrolls it back if it moved out (found by message and
  ordinal, never by object, since each search builds new matches). Closing sets the bar closed at
  once, so a refresh queued in the same effect flush paints nothing.
- **Tests.** `findText.test.ts` (folding, accents, Devanagari, nukta, overlapping, inline vs block,
  surrogate pairs, many matches); e2e `cases/find-in-conversation.mjs` in Chromium and WebKit on
  the `?findthread=1` fixture (`mockFind.ts`: 24 messages, "kestrel" in three collapsed messages, a
  folded quote and a hidden preheader; a class-hidden copy and `mso-hide` text in the newest),
  including: reopen and Esc scroll and shift nothing, typing starts at the reading position,
  four fast ↵ end on screen; `findDom.test.ts` (hidden-style heuristic, the per-conversation
  cache, sliced indexing, picking from the viewport); bench `ui.find_open`, `ui.find_keystroke`
  (p95 ≤ 16 ms).

### NAV-7 notifications, ACT-6 mute

`Reading::listen` subscribes to `mail:changed` and `account:state`. Decisions are pure
(`reading::notify::decide`, tested): see the module doc. Notes: an account counts as "first sync
done" after its first `idle` since launch; messages are de-duplicated by id in memory; several new
messages in one change become one "N new messages" notification; split membership comes from
`SplitEngine::splits_of` (new, read-only). The Dock badge counts the same chosen splits (see
"Menu-bar helper and Dock badge").

Actions (`native::notify`): a notification about one message is sent with mac-notification-sys
(`NSUserNotification`; tauri-plugin-notification has actions on mobile only) with an "Actions"
menu: Mark Done (the same inbox-removal task as a muted thread, `reading::archive_thread`),
Mark Read (`ChangeUnreadTask {threadIds, unread: false}`), Reply (`Intent::Reply`); a click opens
the conversation (`Intent::OpenThread`), or the app for an "N new messages" summary. Each such
notification parks a thread until it is answered or leaves Notification Center (a banner that
slides into Notification Center keeps waiting). At most 4 wait at once and the newest always gets
actions: past the cap the oldest waiting notification is removed from Notification Center
(`removeDeliveredNotification:`, matched by title and text), which ends its wait. Only if 8
threads are still parked (evictions not ending waits) is a notification plain (plugin, no
actions). Changes made from a notification reach
the UI through the engine's delta stream (no optimistic overlay).

Mute (ACT-6, `src/features/thread/mute.ts`; commands registered in `Shell.tsx`):
- `thread.mute` (M; palette "Mute conversation") acts on the shell's targets like every triage
  command, through `withTargets`: the open conversation, else the checked selection (after ⌘A:
  every row of the view, once its refs are in), else the focused row. It groups the rows by
  account, calls `thread_mute(accountId, ids, true)` per account (optimistic marker; all or
  nothing: when one account's call fails, the accounts already done are reverted for the rows
  this call changed, the store reloads `muted_list`, and the marker is put back with "Couldn’t
  mute — put back", which also undoes the archive while it is still the newest action) and
  archives them with the normal `triage.archive` (toast "Muted · later replies
  skip the inbox", Z / Undo). Where archive cannot be built (an account without an archive
  folder) the mute happens alone with the same toast and no error. When **every** target is
  already muted, M unmutes instead.
- `thread.unmute` (palette "Unmute conversation") unmutes the muted ones among the targets
  (select-all included).
- Z: a mute is tied to the archive `Action` that went with it (`rememberMute(rows, at, action)`
  → `takeMuteOf(action)`). Whenever `triage.undo()` returns that action — as the next Z or
  later, further down the undo history — the shell also unmutes its rows
  (`thread_mute(…, false)`, toast "Undone: unmuted and put back"), so a conversation never comes
  back to the inbox still muted. A mute that archived nothing is undone on its own while it is
  the newest action (`muteUndoPlan` = "mute"); as it leaves nothing in the triage history, Z
  compares it with the last snooze and held send itself (`muteAloneIsNewest`) and unmutes
  first when it is newer than both. The toast's Undo runs the same path. Not covered:
  an archive the engine refused is dropped from the undo history by the overlay, and the mute
  that went with it stays (the row keeps its muted marker; M unmutes).
- `Reading::set_muted` serialises its read-change-write of `reading.mutedThreads` (the UI sends
  one `thread_mute` per account and an undo can overlap a mute).
- Muted state: `muteStore` loads `muted_list` at startup and is replaced by every
  `thread_mute` result; `ThreadRow` shows a mute glyph, and the conversation header button reads
  "Muted" (click = unmute) instead of "Mute".
Later replies on a muted thread that land in the inbox are archived by an engine task (Gmail
`ChangeLabelsTask` −inbox; Microsoft 365 `ChangeFolderTask` Inbox → Archive) and never notify.
Tests: `src/features/thread/mute.test.ts` (multi-account mute, unmute, load, undo plan,
unmute tied to the archive action at any depth, forgotten failed mute, partial failure across
accounts reverted, one call per account, failure rollback, against the mock
`thread_mute`/`muted_list`) and `src/features/triage/selectAll.test.ts` (M after ⌘A over a
1,500-row view in two accounts, Z unmuting with a real `TriageController` archive and not
with an unrelated action, mute where archive does not apply). There is no Shell-level
key-press test of M / Z.

### CMP-11 snippets

`src/features/thread/snippets.ts` (installed at startup): `;trigger` + Space/Tab in the composer
body replaces the trigger with the snippet (plain text, newlines → `<br>`, via `insertHTML` so the
editor saves as usual); each snippet is also a palette command "Insert snippet: <name>" while a
composer is open (inserted at the last caret position). The list is re-read whenever a composer
body gains focus, so edits from Settings apply without a restart.

## M6 Settings (`src-tauri/src/settings/`, `src/features/settings/`, PRD §5.11 SET-1..5)

**One source of truth.** Settings stay in the app DB `settings` table (key → JSON) that compose,
splits, snooze, reading and ai already read on every use; nothing is forked. The settings module
adds a registry (`registry.rs`: key, default, validation, doc), identity / From-rule editing, and
the readable file. Internal state in the same table (`compose.pendingDestroys`,
`compose.pendingFollowUps`, `compose.lateHeld`, `compose.fromRulesSeeded`, `workflow.*`,
`splits.defaultsSeeded`, `search.recent`, `ai.modelsCache`, `reading.mutedThreads`) is not
registered: it is never in the file and `settings_set` refuses it.

### Setting keys

| Key | Type | Default | Read by | Meaning |
|---|---|---|---|---|
| `undoSendSeconds` | int 0..30 | `10` | compose `undo_window` | SND-1 undo window; 0 sends at once |
| `sendLateThresholdMinutes` | int 1..10080 | `60` | compose `late_threshold_secs` | SND-5: later than this a scheduled send waits for the user |
| `compose.sendAndMarkDone` | bool | `true` | composer (`getSetting`) | CMP-8: replies start with "mark done" ticked |
| `compose.font` | `"arial"` \| `"helvetica"` \| `"system"` \| `"verdana"` \| `"georgia"` \| `"mono"` (Menlo) | `"arial"` | composer (`useSettings`), `compose::body_format` at send | Message font: shown in the editor, put on the user's text and the signature of every sent mail (`<div data-pg-body style>`, `<div data-pg-sigfont style>`) |
| `compose.fontSize` | int 12–20 (px) | `14` | same | Message font size |
| `compose.defaultIdentityId` | identity id \| null | null (first Google identity) | compose `identities` | global default From (set via `identity_set_default`) |
| `compose.snippets` | `[{id, name, trigger, body}]` | `[]` | `src/features/thread/snippets.ts` | CMP-11 (shape per "Reading") |
| `internalDomains` | domain[] (lower-case, `@`/trailing dot stripped) | `["msinp.com","msi.com.np"]` | splits `internal_domains` | Team split, "from my organisation" rule |
| `reading.remoteImages` | `"trusted"` \| `"block"` \| `"allow"` | `"trusted"` | reading | READ-3 global policy ("Load for people you know" / "Block all" / "Load all") |
| `reading.trustOrganization` | bool | `true` | reading | READ-3 trusted: your organisation |
| `reading.trustFrequent` | bool | `true` | reading | READ-3 trusted: people you email often |
| `reading.trustFrequentMin` | int 1..10 | `2` | reading | READ-3 sent messages before someone counts |
| `reading.imageAllowSenders` | address[] (lower-case) | `[]` | reading | READ-3 always load for these senders |
| `reading.imageBlockSenders` | address[] (lower-case) | `[]` | reading | READ-3 never load for these senders (overrides all rules) |
| `notify.enabled` | bool | `true` | reading (notifications) | NAV-7 master switch |
| `notify.splits` | string[] (split id or name, `"other"`, `"inbox"`) | `["important"]` | reading (notifications) | NAV-7 which splits notify; `[]` = none |
| `appearance.theme` | `"system"` \| `"light"` \| `"dark"` | `"system"` | UI (`theme.ts`) | SET-3 |
| `layout.sidebarCollapsed` | bool | `false` | UI (`layout.ts`, cached in localStorage for the first paint) | Sidebar collapsed to an icon rail (⌘\\, palette "Toggle sidebar", the button at the top of the sidebar) |
| `app.launchAtLogin` | bool | `false` | `autostart` (on change via `settings_set`, and at launch) | Open at login, hidden in the menu bar (LaunchAgent; see "Menu-bar helper") |
| `app.lastSeenVersion` | string \| null | null | UI (`updateNote.ts`, written at launch and when What’s New opens) | The version whose What’s New was last seen; null = first run (recorded, no note) |
| `app.showWhatsNew` | bool | `true` | UI (`updateNote.ts`) | After an update, a quiet "Updated to <v> · What’s new" toast once per version |
| `sync.bodyWindowDays` | `"all"` \| int 1..73000 | `"all"` | engine supervisor (`BODY_SYNC_MAX_AGE_DAYS`, at launch and on change via `settings_set`, which restarts running engines) | ACC-7: bodies kept offline. `"all"` = every body (the app's override of the engine's 90-day default); N = only the last N days are prefetched; the engine's periodic cache clean-up drops older bodies (fetched > 14 days ago), which are fetched again on open. The UI offers All mail / 1 year / 6 months / 90 days / 30 days |
| `keys.bindings` | `{commandId: string[]}` | `{}` | UI (`keymapEdit.ts` → `keymap.bind`) | SET-4 overrides only; `[]` unbinds; shortcuts in keymap syntax (`mod+k`, `g i`) |
| `ai.provider` | `"openrouter"` \| `"anthropic"` | `"openrouter"` | ai | Active AI provider (OpenRouter or the Claude API) |
| `ai.defaultModel` | string \| null | null | ai | OpenRouter default model |
| `ai.anthropic.defaultModel` | string \| null | null (= `claude-opus-5-5`) | ai | Claude API default model |
| `ai.models` | `{job: model id}` (jobs: `draft`, `edit`, `summarize`, `ask`, `style`, `auto-summary`, `auto-category`, `translate`; blank dropped) | `{}` | ai (`AiService::model_for`) | OpenRouter model per job; a job left out uses `ai.defaultModel`; a model no longer in the cached list falls back to the default (Settings shows a warning on that row) |
| `ai.anthropic.models` | same | `{}` | ai | Claude API model per job (falls back to `ai.anthropic.defaultModel`) |
| `ai.accountEnabled` | `{accountId: bool}` | `{}` | ai | AI-5 (missing = on) |
| `ai.styleProfiles` | `{accountId: text}` (each ≤ 2,000 chars, trimmed; blank dropped) | `{}` | ai (`ai_style_get` / `ai_style_set`) | AI-6 writing-style notes; sent with a draft only while "Write in my style" (`ai.useWritingStyle`) is on; dropped when the account is removed |
| `ai.summaryLanguage` | language name (2–40 letters, spaces, `-`, `()`) | `"English"` | ai (prompts) | summaries, automatic one-line summaries and Ask answers are written in it, whatever the mail's language |
| `ai.translateTo` | language name | `"English"` | ai, UI | Translate (⇧T) target; stored translations are per language |
| `ai.offerTranslation` | bool | `true` | UI | show the "Written in … · Translate" line for mail not in `ai.translateTo` (detected locally) |
| `ai.useWritingStyle` | bool | `true` | UI (composer AI bar sends `useVoiceSamples`) | AI-6 "Write in my style" (Settings → AI → Your writing style): drafts get the style notes and up to 12 sent emails. The bar shows "Using your writing style" (or "Writing style off") instead of a per-bar switch; the old per-bar `localStorage` `pg.ai.useVoice` = off migrates into it once |
| `ai.auto.summaries` | bool | `false` | ai `auto` | AI-8 automatic one-line summaries (sends mail to the provider in the background) |
| `ai.auto.categorize` | bool | `false` | ai `auto` | SPL-6 automatic AI categories (same) |
| `ai.auto.maxRequestsPerDay` | int 1..5000 | `200` | ai `auto` | daily request cap (local day) |
| `ai.auto.maxTokensPerDay` | int 1000..10000000 | `300000` | ai `auto` | daily token cap |
| `ai.auto.pauseOnLowBattery` | bool | `true` | ai `auto` | pause on battery at ≤ 20 % |
| `ai.categories` | `[{id, name, description}]` (≤ 20) | `[]` | ai `auto`, split editor | SPL-6 categories; ids referenced by `{"aiCategory": […]}` |

`null` (or blank text for the string keys) deletes the row, so owners see "unset" and use their
own default. A stored value that fails validation reads as the default in `settings_get_all`.

### Commands (`settings::commands`; TS wrappers `src/features/settings/api.ts`)

| Command | Args | Returns |
|---|---|---|
| `settings_get_all` | – | `{values, defaults, path, warnings}`: every registered key with its effective value, the defaults, the absolute `settings.json` path, and the warnings from the launch import |
| `settings_set` | `key, value` | normalised stored value. Errors: `invalid` (unknown key or bad value; the message is a user-facing sentence such as "undoSendSeconds must be between 0 and 30 seconds"), `not-found` (`compose.defaultIdentityId` naming no identity), `io` (`app.launchAtLogin`: the LaunchAgent could not be written/removed; the value is not stored) |
| `settings_reveal_file` | – | – (writes the file, then reveals it in Finder via the opener plugin) |
| `identity_save` | `identity: {id?, accountId, email?, name, signatureHtml?}` | `Identity` (appdb shape). No `id` = add an alias (address validated, unique per account). `signatureHtml` (older callers) saves that HTML in the library and makes it the identity's signature for both kinds. Signatures are cleaned with an ammonia policy (scripts, handlers, frames, `javascript:` gone; inline styles, links, images kept) |
| `identity_set_signatures` | `id, signatureId, reply, keepNew?` | `Identity`. `signatureId`: new emails (null = none); `reply`: `same` \| `none` \| a signature id; `keepNew: true` changes only the reply choice (`signatureId` ignored; a never-chosen new-email default stays never chosen). `not-found` for an unknown identity or signature |
| `signatures_list` | – | `[Signature]`: `{id, name, html, source: manual\|gmail:<address>, updatedAt, usedBy: [identityId]}`, by name |
| `signature_save` | `signature: {id?, name?, html?}` | `Signature`. No `id` = new (name defaults to "Untitled signature"); omitted fields are kept. `invalid` over 100 KB or a name over 200 characters |
| `signature_duplicate` | `id` | `Signature` (“<name> copy”, manual) |
| `signature_delete` | `id` | `[identityId]` that used it; they fall back to none |
| `identity_delete` | `id` | – (refuses an account's own address with `invalid`; clears `compose.defaultIdentityId` if it pointed there; its From rules cascade) |
| `identity_set_default` | `id` | – (that account's default + `compose.defaultIdentityId`) |
| `from_rules_list` | – | `[{domain, identityId}]` |
| `from_rule_set` / `from_rule_remove` | `domain, identityId` / `domain` | `{domain, identityId}` / bool |
| `signatures_import_status` | – | `[ImportStatus]`, one per Google account: `{accountId, state: never\|running\|ok\|error, lastImportedAt, lastAttemptAt, error: {code, message}?, editedLocally: [address], gmailDiffers: [address], updated, created}` (addresses whose Gmail library entry is edited here / differs from Gmail's) |
| `signatures_import` | `accountId, overwrite?` | `ImportStatus`. Gmail signature import ("Refresh from Gmail", `src-tauri/src/gmailsig`): `GET gmail/v1/users/me/settings/sendAs` with an in-memory access token (refresh grant at Google's token endpoint, reused until a minute before expiry); saves each send-as signature in the signature library (cleaned like any signature; hosted images stay URLs; see "Signature library"), assigns it to an identity without a signature choice, and adds verified send-as addresses as aliases. `overwrite` replaces entries edited here; without it (and in automatic imports) an entry that differs from the last imported one (hash per address, app-DB row `gmailSignatureImport:<accountId>`) is kept and listed in `gmailDiffers`. Errors: `gmail-api-disabled` ("Enable the Gmail API in your Google Cloud project …"), `offline`, `token-refused`, `scope-missing`, `oauth-client`, `busy`. Automatic runs: after a Google sign-in (3 s later, in the background) and a few seconds after launch for Google accounts never imported. Progress: event `signatures:import` (an `ImportStatus`) |

Signatures may contain pasted images as `data:image/(png|jpeg|gif|webp);base64` sources (only on
`img src`); a draft turns them into `cid:` inline parts at create and on every From switch, like
pasted body images (CMP-6). Settings warns when a signature is over 50 KB (sent with every email).
The sanitiser judges `data:` on the value as a URL parser reads it (leading controls dropped,
tab/CR/LF removed) and stores accepted images in the canonical `data:image/<type>;base64,<payload>`
form. Hosted (`https`) signature images stay URLs in stored and sent HTML; the composer (signature
block only) and the Settings editor show them through `remote_image` (`composer/hostedImages.ts`:
`data-pg-hosted` marker in the DOM, URL restored on every read), so the webview CSP stays
`img-src 'self' data: blob:`.

Gmail import, manual refresh: the UI first imports with `overwrite: false` and asks "Replace /
Keep mine" only for the returned `gmailDiffers`, then re-runs with `overwrite: true`.
`editedLocally` covers only Gmail entries in the library (an import record). An imported alias or
library entry removed here is not re-created (its import record is a tombstone). An import whose account is removed
meanwhile writes nothing (account check and writes under one lock; `SigImport` is an
`AccountDataOwner` that drops the token and anything written after the purge).

The UI reloads the composer's identity cache after edits (`invalidateIdentities()` in
`FromSwitcher.tsx`); compose itself reads identities from the app DB on every call.

### `settings.json` (SET-5)

`<support>/settings.json`, pretty-printed, rewritten atomically (tmp + rename, skipped when
unchanged) after every change: `settings_set`, identity / rule commands, **and any other writer**
of a registered key (the AppDb setting hook, `AppDb::set_setting_hook`, fires after each
committed `setting_set`/`setting_delete`, so e.g. `ai_settings_set` is mirrored too). Shape:

```json
{
  "$comment": "…edits are applied at the next launch… no secrets…",
  "version": 3,
  "settings": { "undoSendSeconds": 10, "...": "every registered key, effective value" },
  "signatures": [{ "id": "…", "name": "Gmail · me@x.com", "html": "…", "source": "gmail:me@x.com" }],
  "identities": [{ "accountId": "…", "email": "…", "name": "…", "signature": "<id or null>", "replySignature": "same | none | <id>" }],
  "fromRules": [{ "domain": "msinp.com", "identity": "me@msinp.com" }],
  "$keys": { "undoSendSeconds": "one-line doc per key" }
}
```

No secrets: tokens and the AI keys (OpenRouter, Claude API) are Keychain-only; account ids are opaque. Import runs
in `lib.rs` setup right after `AppDb::open_default`, before anything reads a setting: each
`settings` entry is validated with the same registry (unknown key → warning; invalid → warning,
current value kept); `signatures` add or update entries by id (entries missing from the file are
kept); `identities` update name and signature choices of a matching (accountId, email) or add an
alias to a known account (files before version 3 carry `signatureHtml`, which is saved in the
library and assigned for both kinds); `fromRules` replace the stored rules (entries naming an unknown identity
or a bad domain are skipped, keeping any existing rule for that domain). Malformed JSON imports
nothing. The file is then rewritten with what is actually in use, and the warnings are shown in a
banner in Settings. Not in the file: splits (their own editor/table) and internal state.

Tests: `cargo test --lib settings` (defaults + file at start, per-key validation and
normalisation, null deletes, hook mirroring of other writers, full round trip into a fresh DB,
invalid-entry import warnings, broken file, alias rules, every default validates).

### Re-authentication UI (ACC-5, `src/features/accounts/`)

`reauth.ts` keeps one shared re-auth state (`{accountId, phase: "waiting"}` or `{accountId,
phase: "error", code, message}`); `startReauth(account, deps)` calls
`api.oauthSignIn(provider, id)`, reloads the accounts and toasts on success, stays silent on
`oauth-cancelled`, and keeps any other error on that account; `cancelReauth` calls
`oauth_cancel`. Entry points, each one click from where the problem shows: the sidebar alert
under a `needs-auth` account (`ReauthAlert.tsx`: "Sign in again", then "Cancel" while waiting,
then the error), the title-bar sync warning (`summaryAction`: exactly one account needs
attention and it needs sign-in → re-auth it; otherwise open Settings › Accounts), the command
palette ("Sign in again: <email>" for each `needs-auth` account, `palette/items.ts`
`reauthItems`), and Settings › Accounts. The title bar and the palette also show a failure as a
toast, since neither the sidebar nor Settings may be on screen. Only the newest sign-in may
change the shared state when it settles (an attempt counter), so a superseded attempt for the
same account cannot clear the one that replaced it. Browser mock: `?reauthwrong=1` makes a re-auth fail with `oauth-wrong-account`;
otherwise it puts the account back to `idle` (needs `?oauth=configured`, like a real sign-in).

### UI (`src/features/settings/`)

`SettingsPanel.tsx` — a sheet over the app (Shell `settings` state; part of `modal`, so list and
triage keys are inert). Open: ⌘, (`settings.open`), palette ("Settings", "Settings: Keyboard
shortcuts / Appearance / Identities / Accounts"), and `ai.settings` now opens the AI section
(the M5 modal remains for `openAiSettings()` from the composer). Sections: Accounts (state,
"Sign in again" = `oauth_sign_in(provider, accountId)` with Cancel while the browser step is
pending and the error (including `oauth-wrong-account`) under the account, "Remove…" with an
inline confirmation → `account_remove`, Add account → the existing add-account modal, and
"Offline mail" → `sync.bodyWindowDays` (`OfflineWindow.tsx`)), Identities (saved signatures with
the rich-text editor (B/I/U/link/clear, paste); per account: name, signature pickers for new
emails and replies & forwards, Make default, add/remove alias; From rules table;
internal domains chips), Sending (undo slider 0–30 s, late threshold presets + minutes, send and
mark done, snippets), Reading (Block / Load automatically, allow-list chips), Notifications
(master switch, "Everything in the inbox" or per split), Appearance (Match macOS / Light / Dark
swatches), Shortcuts, Splits (order + "Open split editor" → `splits.edit`), AI (`AiSettings
embedded`), General ("Open at login" → `app.launchAtLogin`), What’s New (CHANGELOG.md bundled with `?raw`,
parsed by `changelog.ts` into text runs, never HTML; newest first, the running `__APP_VERSION__`
marked "You’re on this version", older versions folded, a find box; palette "What's new in
Peregrine"). ⌘1–⌘9 and ⌘0 (General) jump between the first ten sections (What’s New, last, has
no ⌘ key), ↑/↓ or J/K in the section list, Esc leaves a text field
first and then closes. Every control writes through at once (`store.ts`: local validation →
optimistic value → `settings_set` → roll back with the backend's sentence on refusal); a quiet
"Saved" confirms. `main.tsx` calls `applyCachedTheme()` + `loadSettings()` before the first
render; `loadSettings` applies the theme and the shortcut overrides.

**Shortcuts (SET-4).** `Keymap.definitions()` (new) lists every command with its default keys;
`applyOverrides` binds override-or-default for each. Click a shortcut (or +) and press keys;
plain keys may form a sequence (recording ends 0.9 s after the last key, 0.45 s after a modified
chord). Conflicts (`findConflicts`): the same sequence on another command, or a prefix clash
(`g` vs `g i`) — except pairs that share a key by default (Enter: open / reply all) and commands
in different non-global contexts (composer vs Scheduled vs Snoozed). "Use here instead" removes
the key from the others (`bindReplacing`). Refused outright (`bindingProblem`): ⌘Q/⌘W/⌘H/⌘M/⌘C/
⌘V/⌘X, Esc, more than 3 steps, and composer commands without ⌘/⌃/⌥. Overrides for unknown
command ids (older file) are ignored. Reset per command or all. Tests:
`src/features/settings/settings.test.ts` (rebinding on a live Keymap incl. sequences, minimal
overrides, conflicts, replace, refusals, form validation, theme resolution).

**Theme (SET-3).** `tokens.css` dark palette is `:root[data-theme="dark"]`; app.css /
composer.css / thread.css dark tweaks moved from the media query to the same selector (see
design-system.md).

**Mock** (`src/features/settings/mockSettings.ts`, installed from `mock.ts`): all commands above
with the same validation (`schema.ts`), values in localStorage `pg.mock.settings`
(`__peregrineMock.resetSettings()` clears it); the compose mock reads identities, the default,
From rules and `undoSendSeconds` through it. `?settingswarn=1` fakes launch-import warnings.

Not done: the main bar's ⌘K hint and the M1 design-system key table are static (they don't
follow remaps); splits aren't in `settings.json`; window chrome (`setTheme` on the Tauri window)
still follows macOS when the app theme is forced — the web content is correct.

## Performance (budget gates, PRD §4.5 / §8)

"Performance budgets are tests": `scripts/bench.sh` exits non-zero when a budget in
`bench/budgets.json` is breached (each entry has its stat, limit and a one-line why; `gate:
false` = report only; a budgeted metric that stops being reported is a breach too). Results:
`bench/results/latest.json` (merged, with host + load average) and `{rust,ui,app}-latest.json`;
logs in `build/bench-logs/`. CI: `.github/workflows/ci.yml` (macos-15 arm64) runs typecheck,
vitest, `cargo test --lib` and `scripts/bench.sh --ui` on every push/PR, the app job on
pushes/dispatch only (release + LTO build). The two bench jobs are **report-only in CI**
(`--no-gate`): GitHub's shared macOS VMs ran the same code 3-5x slower than the owner's Mac
(keypress p95 78-135 ms, 55% dropped frames headless), so the binding gate is `scripts/bench.sh`
run locally before merging. A self-hosted runner on the owner's Mac would make it a CI gate again.

```bash
scripts/bench.sh                  # Rust core queries on the 100k fixture (generated + cached if missing)
scripts/bench.sh --ui             # + headless end-to-end UI run
scripts/bench.sh --all            # + cold launch / RSS / idle CPU of the release .app
scripts/bench.sh --snapshot ...   # measure git HEAD (exported to build/bench-src) while the tree is mid-edit
scripts/bench-launch.sh --build   # rebuild the .app first
```

**Suites.**
- *Rust* (`bench/gate.py parse-rust`): the ignored timing tests (`db::tests::timing_100k`,
  `search::eval_tests::timing_100k`, `splits::tests::timing_100k`,
  `compose::tests::{contacts_search_timing,draft_create_timing}`) in release, one thread,
  `CARGO_TARGET_DIR=build/target-bench`, fixture `build/fixtures/edgehill.db` (100k threads /
  ~200k messages; `.stamp` = hash of the generator + schema, CI cache key the same). Core budgets
  sit well under the end-to-end numbers to leave room for the bridge, React and paint.
- *UI* (`bench/ui/run.mjs`, playwright-core in its own `bench/ui/package.json`): production
  build (`bench/ui/vite.bench.config.mjs` → `build/bench-dist`, production React with the
  `import.meta.env.DEV` latency hooks forced on) + the mock at `?threads=100000`, headless
  Chromium. Real key presses; keydown → post-paint from `__pgKeyTimings` (J, S, E, J inside a
  thread, ⌘K, Tab), `__pgComposerOpen` (C), `__pgAutocompleteTimings` (To field),
  `__pgSearchTimings` (typing 5 queries). Scroll: 600 frames of a rAF-driven 240 px/frame
  `scrollTop` (main-thread scroll, worst case), frames that missed vsync counted.
  **Caveats:** Chromium is a proxy for WKWebView (different JS engine and compositor): the
  numbers rank regressions, they are not shipped latency. The mock adds 2-8 ms per list call
  and 8-25 ms per thread call in place of the bridge. The mock's `search_threads` is a linear JS
  scan + sort per keystroke (~60-90 ms at 100k), so search is gated against a 12k-thread mock
  and the 100k number is report-only; 100k search cost is gated in the Rust suite.
- *App* (`scripts/bench-launch.sh` → `bench/launch.py`): runs the release bundle's binary with
  `PEREGRINE_HOME=build/dev-home PEREGRINE_NO_ENGINE=1` (the fixture, two accounts, no engines).
  Launch = exec → the `bench: first threads_page served` log line (one `log::info!`, once per
  process, in `db/commands.rs::threads_pages`); RSS of the app + the WebKit XPC processes that
  appeared with it, 10 s after launch; physical footprint via `vmmap --summary`; idle CPU =
  CPU time of the same processes over 30 s with no input. Warm disk cache (no `purge`); the
  first launch after a build also pays Gatekeeper's first-run check. The app window opens.

**Baseline** (HEAD 682d056, M-series, under heavy parallel-build load: load average 12-20):

| Metric | Measured | Budget |
|---|---|---|
| `threads_page` warm, worst view/offset (p95) | 5.5 ms | 10 ms |
| `threads_page` after a commit (snapshot rebuild, p50 of worst view) | 20.8 ms | 40 ms |
| `threads_page` first page of a view in a fresh process (max) | 145 ms (inbox) | report |
| `thread_get` incl. sanitising (p95) | 1.3 ms | 10 ms |
| search keystroke, 780 keystrokes of 13 typed queries (p95 / max) | 27 / 43 ms | 60 ms |
| search page of the current query, cached hits (p95) | 17.9 ms | 25 ms |
| search base rebuild after a commit (p95) | 36 ms | 60 ms |
| `contacts_search` (p95) | 4.7 ms | 15 ms |
| `draft_create` new / reply-all 100 KB (p50) | 0.12 / 0.55 ms | 20 / 30 ms |
| split recompute after a commit (median) / rule edit | 30 / 1.1 ms | 50 / 20 ms |
| UI J / S / E / Tab (p95, keydown → post-paint) | 20 / 16 / 19 / 18 ms | 50 ms |
| UI open cached thread (J in thread, p95) | 22 ms | 50 ms |
| UI palette ⌘K / composer C (p95) | 23 / 3.7 ms | 50 ms |
| UI autocomplete keystroke (p95) | 5.2 ms | 30 ms |
| UI search keystroke, 12k mock (p95; no debounce since Q2) | 50 ms | 60 ms |
| UI search keystroke, 100k mock (p95) | 117 ms | report (mock-bound) |
| UI scroll, dropped frames | 0 / 600 | ≤ 1 % |
| App launch → first page (median of runs; single runs 0.48-2.3 s) | 0.5-1.0 s | 1.5 s |
| App RSS (app + WebKit) / physical footprint | 350-420 / 120-130 MB | report / 300 MB (B10) |
| App idle CPU over 30 s | 0.03-0.2 % (wave 3 measured ~1.2 %: hidden sync spinner, fixed; see STATUS) | 1 % |

**Findings.**
- `search.page_cached` (paging the current query, offsets 0-19k) is 17-18 ms: ~8x a
  `threads_page` and twice a first-page keystroke. Likely culprit: `hydrate` by thread id
  (`PageKeys::Ids`) for older threads spread over the DB (TEXT-key lookups + message summaries
  with JSON parsing per message), where `threads_page` reads one contiguous index range.
- RSS is dominated by the DB mmap: the app process is ~290-340 MB RSS but ~60 MB footprint;
  `PRAGMA mmap_size=256 MB` per read connection maps `edgehill.db` twice (116 + 17 MB resident,
  clean and reclaimable). The 500 MB budget is gated on RSS (pessimistic); with engines (not
  measured here) the headroom is ~80-150 MB of RSS.
- `search.keystroke_after_commit` (145 ms) builds a fresh `SearchService`, i.e. FTS map + base:
  that is the first search after launch (pre-warmed when the bar opens), not a post-commit
  keystroke, which keeps the FTS map (~ base rebuild 36 ms + the keystroke).
- A view's first page in a fresh process costs 60-145 ms (cold SQLite/OS cache); inbox's is
  inside the launch number.

## Thread open: instant and stable (wave 3, speed plan Q4, B5, B6, P1)

**Prefetch (Q4, `src/features/thread/threadCache.ts`).** The thread-detail LRU holds 64
threads. The shell calls `warmAround([cursor, +1, +2, +3, -1])` on every cursor move, in
the direction of travel (J/K set it), with no timers; at most 3 `thread_get` run at once
and a newer call replaces the queue (latest wins). Server-only search rows are not warmed.
While search results are being replaced keystroke by keystroke (the cursor has not moved by
key), only the top hit is warmed, once results have been quiet for 100 ms. Hover intent
(65 ms, real pointer movement only: `pointerMoved()`) goes through the same queue and cap
(`warmExtra`); only explicit intent (reply, opening from Snoozed) fetches outside it. `mail:changed` marks the entries it
touches stale instead of dropping them: `peekThread` keeps returning the old detail (no
skeleton, no blank), the warm set is fetched again at once, and an open view revalidates in
place. A change that lands while a fetch of that thread is in flight (the fetch may have
read the DB before the commit) chains one more fetch, and everyone waiting on the entry gets
the newer detail. When a loaded detail's newest message has no body, `bodies_request` goes
out for it (prefetches included). Asks are deduplicated for 30 s only, and a thread being
shown asks again for its missing bodies: `bodies_request` does not report whether the engine
fetched the body, so an ask lost offline or to an engine restart must not stick.

**Bodies (B5, `src-tauri/src/db/bodies.rs`, `thread_get` options).** `thread_get` takes
`{expandedOnly, expand}`: with `expandedOnly` only the bodies the view opens expanded are
rendered (every unread message, the last one, and the ids in `expand`); the others come back
with `bodyHtml: null, bodyDeferred: true`. The view sends what it has expanded
(`wantBodies`), so a revalidation never loses a body it shows; expanding a deferred message
refetches with it in `expand` (a few ms, shown as a held-height block, not a skeleton).
`Db::thread_get` without options (AI context) renders every body. Sanitised bodies are
cached in Rust in an LRU (48 MB of HTML / 4,096 entries) keyed by message id, a keyed
SipHash and length of the raw body, the plaintext flag and the remote-image mode. The
sanitiser stays the security boundary: only its output is cached, and a policy change
(Load images, the sender allowlist, the global setting) or a rewritten body is a different
key, so it can never be served HTML rendered under another policy.

**No layout shift (B6).** The thread view is no longer remounted per J (`key={openId}` is
gone): a cached next thread replaces the old one in the keypress render; an uncached one
keeps the previous conversation on screen until it lands (the skeleton only on a first open
with nothing to show). `MailFrame` keeps frame heights per (message id, 24 px width bucket)
and starts a frame at its cached height. When the browser is idle after a conversation
opens (`requestIdleCallback`), the next one's expanded bodies (up to 200 KB of HTML) are laid
out in hidden measure-only frames. WebKit (the app) has no `requestIdleCallback`: there it
waits for 400 ms with no key pressed and takes at most 50 KB, so the hidden parse cannot land
on the next J (not yet measured in WKWebView). The frames (`.tv-prerender`: no image resolution, so no remote image ever loads
in a hidden frame; no listeners) to fill the height cache.

**Mark read on open (P1).** A conversation is marked read when it is actually on screen
(`ThreadView` `onShown`, after paint), whatever opened it: Enter, J/K inside a thread, the
next one after an action or snooze removes the open one, the Snoozed panel, an AI answer's
source, Drafts. Threads skipped past with J before they were shown, and prefetches, are never
marked. It goes through the overlay, optimistic, and is quiet
(`TriageController.run(action, {undoable: false, quiet: true})`): no toast, and a refusal or
failure puts it back without a notice or sync-indicator row. It is kept out of Z's history so
Z after E in a thread still undoes the E; U marks it unread again. Setting
`reading.markReadOnOpen` (bool, default `true`; Settings → Reading → Opening mail).

**Thread flags from the row.** The open view does not patch the cached detail for S / U. It
draws the detail with the thread-level star / unread state of the open thread's projected
row (`withThreadFlags`, `rowStarred` / `rowUnread` props), so S, U, mark-read-on-open, Z and
a rolled-back failure all show at once, and a revalidation of the not-yet-changed DB cannot
flicker them. A thread opened outside the list (Snoozed, an AI source) shows the fetched
flags until the engine's delta.

**Budgets.** `db.thread_get.heavy_expanded` (p95 ≤ 5 ms: what the UI calls, `expandedOnly`,
re-open from the body cache; ~0.6 ms), `db.thread_get.heavy_first_open` (p95 ≤ 30 ms: first
open, empty body cache, expanded bodies sanitised; measured 13-19 ms, above the plan's 10 ms
target, so the keypress relies on the Q4 prefetch paying it), `db.thread_get.heavy` (p95 ≤
15 ms: every body, the AI-context path, from the body cache; ~1.2 ms), report-only
`heavy_uncached` (the pre-B5 path, ~37 ms). These time the Rust call only, not IPC
serialisation of the bodies (about 1 MB of JSON for the all-bodies call); `ui.thread_open_to_stable` (p95 ≤ 100 ms: J in a thread
→ every open body's iframe loaded at its final height, painted; `__pgThreadStable`);
`ui.open_thread_fast_j` (0 skeleton mounts over 20 × J, 10 ms, J, 30 ms, Enter; `__pgThreadSkeletons`).
The 100k fixture now has 50 heavy conversations (`gen_mailbox.py`, one in 2,000 threads; half
with bodies of exactly ~100 KB for the bench, half 30-300 KB); the small fixture is unchanged.

## Lists: view switching, sync scoping, optimistic counts (wave 3)

Files: `src/features/threads/{viewPages,changeScope,optimisticCounts}.ts`, `useThreadPages.ts`,
`ThreadList.tsx`, `ThreadRow.tsx`; `Overlay.countPatches` in `src/lib/overlay/store.ts`.

- **B2 per-view first pages** (`viewPages.ts`). An LRU of 8 `{viewKey → page 0, total,
  totalExact, version, asOf, seq}`. The live list writes its own first page there on every
  change; an idle pass (`prefetchViews`, `requestIdleCallback` or a 30 ms timer in WKWebView)
  reads the views a key is likely to open (`prefetchTargets`: the splits next to the current
  one, the first split or Inbox, Starred, Sent, Drafts, the other splits, All mail), one view
  per idle slot, passing the held version so an unchanged view costs no rows. On a view switch
  `useThreadPages` swaps the cached page in **during the render that switches**
  (`PageCache.replace`, then `refresh()` behind it), so the first commit already shows the new
  view's rows and the cursor (NAV-2) lands on its first row; with nothing usable it resets
  (`reset`), and `ThreadList` draws nothing for 150 ms (`SKELETON_DELAY_MS`) before skeleton
  rows. Esc from search uses the same path (`restoreBase` through `useSearchMode`).
- **Staleness rule.** Every list-relevant `mail:changed` is logged with a sequence number
  (`changeSeq`) and its thread ids; every read stores the sequence number current when it was
  issued (`PageResult.stamp`). A cached page is *fresh* (no change since), *usable* (changes
  named only threads it doesn't hold, or only delivered a body for one of its rows: it may lack
  new mail, which the refresh adds) or *stale* (a change named one of its rows, named no
  threads, or fell off the 512-entry log): stale pages are never shown. This is what keeps the
  overlay's `asOf` rule sound across views: the overlay may drop a confirmed patch as soon as
  any list reads past its ack, but the confirming event names the thread, so a cached page that
  still holds the pre-action row is stale and the view is read instead. Rows are projected with
  the page's own `asOf`, so pending (unconfirmed) actions apply to cached pages as to fresh ones.
  While an account syncs the idle pass runs at most every 2 s and re-reads only stale pages.
  After a change the pass waits until input has been idle for 1 s (`INPUT_IDLE_MS`) and then
  re-reads only stale pages of the 3 likeliest targets (`CHANGE_TARGETS`); fast triage costs no
  background reads. Changes to list membership that have no `mail:changed` (split edits, snooze
  undo) call `noteViewChange(null, …)` so cached pages are stale. Esc from search falls back to
  `resetBase()` (the view's own fetcher), so the live list keeps feeding the cache.
- **Overlay gc across pages.** Pages of one list can be read at different overlay versions.
  `ProjectedRows` passes the oldest loaded page's `asOf` as `gcAsOf`, so projecting a newer page
  never collects a settled patch an older page still relies on.
- **Q3 scoped `mail:changed`** (`changeScope.ts`). `Thread` or any unknown class (or no
  classes) refreshes everything. `Message`/`MessageBody`/`File` alone (a body arrived) refreshes
  only a list holding one of the event's threads (the snippet comes from the newest message);
  splits and the sidebar skip it. `Task`, contacts, calendars and `Process*` refresh nothing.
  `Folder` alone (sync progress, or a rename) refetches the sidebar at most every 2 s; `Label`
  refetches it at once. `useSplits` takes the list's 200 ms throttle while an account syncs. A
  hidden list (a panel, Scheduled, Snoozed; not an open thread, which E / J advance through)
  only notes that it is behind and refreshes when shown. Refreshes keep equal rows' objects (and a page's array when nothing changed:
  `PageCache` `idOf`/`same`, `sameRow`), `onOpen` is stable and `now` changes once a minute, so
  memoised rows skip a no-op refresh; `myEmails` is keyed on the addresses, not the accounts
  (sync progress replaced it many times a second).
- **Q8** the selected row's highlight has no transition (in or out); hover still fades in.
- **P2 optimistic counts** (`optimisticCounts.ts`). Count reads (`mailboxes_list`,
  `splits_list`) are stamped with the overlay version captured before them.
  `Overlay.countPatches(asOf)` lists threads whose non-bulk patches that read doesn't show
  (`ackVersion` null or later): the row before them and the row after them in any view. A
  mailbox counts a thread if the row's `categoryIds` hold it (else the inbox for inbox/split
  actions, or the mailbox it was acted in); a split if the action was taken in it, or the split
  whose cached first page holds the thread. `unread` and `total` move by after - before. A
  patch the overlay drops after it completed is carried (`PatchCarry`) until a count read at or
  after its ack lands, so a badge never steps back for a frame; a failed or cancelled one is
  dropped at once. Row patches are idempotent, count deltas are not: a read may run after the
  engine committed a task but before the UI saw the confirming event, so a count read that lands
  while any count patch is unconfirmed as of its `asOf` is held (`CountGate`; the badge keeps the
  last trusted read plus the patches) and retried; a run of held reads ends after 1 s
  (`COUNT_HOLD_MAX_MS`), which can still double-count briefly. Not covered: moves *into* a folder (the destination's count follows the
  engine), select-all actions, snooze.
- **P7 hover prefetch.** A pointer resting 65 ms on a row calls `prefetchThread` (server-search
  rows excluded); leaving the row cancels it.
- **Benches** (`bench/ui/run.mjs`): `ui.view_switch_to_rows` (keydown → first paint with the
  new view's real rows, `__pgViewRows`; Tab, ⇧Tab, g s/i/t/d), `ui.view_switch_to_rows_cold`
  (cache emptied before each key, `__pgViewCacheClear`, report only), `ui.key_j_during_sync`
  (J while `__peregrineMock.syncStorm(5)` emits 5 events/s), `ui.sync_storm_reads_per_s`
  (backend reads per second during the storm, report only).

## Focus mode and Think later (`src/features/focus/`, `src-tauri/src/focus/`, `snooze/thinklater.rs`)

Design, keys and the order: [docs/focus-mode.md](focus-mode.md). Contract summary:

- **Think later** is a list in the app DB setting `workflow.thinkLater` (internal, never in
  `settings.json`), owned by `Workflow` (`snooze/thinklater.rs`): `think_later_set {items,
  resurfaceAt}`, `think_later_remove {threadIds}`, `think_later_list` (entries still in an inbox;
  an entry out of every inbox for 7 days is dropped), event `thinklater:changed`. Nothing goes to
  the engine. `db::PinSource` gained `inbox_hidden()` (parked ids, left out of the unified and
  per-account inbox snapshots and the B1 prefix, so every split too; the prefix reads that many
  more rows and its estimate subtracts them) and `pile()` (the `View::Role{role:"thinklater"}`
  snapshot: `pinned_members` of the inbox plan, newest first). Conversations that came back are
  inbox pins at their `backAt`. `AppDb::next_due_at` reads the earliest `resurfaceAt` of a
  parked entry from the setting with `json_each`, so the one scheduler timer serves it; the pass
  (`Workflow::tick`) marks them back without a `snooze:returned` event (no notification). A reply
  from someone else (`is_human_reply_from_other`, from `mail:changed`, and at launch) brings a
  parked conversation back at once.
- **Focus queue** (`focus::focus_queue {view, session, order, skip, decided, limit, from}`,
  docs/delight-and-focus.md §3): a session made by the UI (`id`, `t0` ms, `tzOffsetMin` east of
  UTC) is captured once: each row's signals (split feature cache: person / direct / senders /
  times and, new in features format 3, `primary`, the latest outside sender; `ai_cache_asks`
  read once; the READ-3 trust set) and its Smart section (Needs you, New today, This week, one
  local month at a time; Think later: Back, On the pile). The capture is frozen in an LRU of 4
  (no timer; `focus_end` drops it; an unknown session is captured again with the same `t0`).
  Each order is a sort of the frozen rows (tier, sender batch, time, id), built once. Every page
  re-checks membership against the current snapshot (I7), counts `left` per section excluding
  `decided`, starts at `from`'s first row and reports the `span` it accounts for. Features are
  never all-or-nothing: the last split membership supplies every id it covers even when older
  than the data version (version-checked, only changed threads re-read); past the read cap the
  response says `partial` and `person` / `direct` are null. `focus_counts {view, tzOffsetMin}`
  (the inbox chip) uses the same rules at now, cached per (view, data version, local day).
- **Activity** (`appdb/activity.rs`, migration 10, docs/delight-and-focus.md §6): `activity_count
  (day, kind, surface, via, n)` and `activity_day` (focus sessions / ms, caught up, zeros, inbox
  open / low / close, backlog close), counts only (no ids, subjects or addresses), 400 days.
  `activity_bump {bump}` (the UI ledger's flush; at most once a minute it also samples the
  unified inbox snapshot's size and backlog), `activity_summary {today, days}` (rows plus
  caughtUpDays7, lowestSince, start, pace7), `activity_clear`. Seconds are never stored: the UI's
  versioned time model (`features/delight/timeModel.ts`) computes them at display.
- **UI**: `focusStore` (the walk; `FocusSession` is pure and unit-tested) and `thinkLaterStore`
  (optimistic pile; `ProjectedRows` hides parked rows from inbox views and un-parked ones from the
  pile view until the requery). The shell keeps one set of key handlers: in focus `move()` skips /
  goes back, a removal (E, #, !, L, M, H, T) or a sent reply records the decision and the walk
  opens the next, Z's undo branches return to the undone conversation, and with no conversation
  on screen (lining up, the end card) list keys are off (`focusIdle`) so nothing acts on the
  hidden list's cursor row.
- **Benches**: `focus.queue_first` / `focus.queue_page` / `focus.queue_reorder` /
  `focus.counts` (Rust, 100k fixture), `activity.bump` / `activity.summary` (app DB),
  `ui.focus_decide` / `ui.focus_skip` / `ui.focus_reorder` / `ui.focus_reorder_back` /
  `ui.focus_section_jump` / `ui.focus_end_card` / `ui.zero_state` / `ui.week_popover` /
  `ui.delight_overhead` (bench/ui).

## Insights (`src/features/insights/`, `src-tauri/src/insights/`, `appdb/insights.rs`; docs/insights.md)

Commands (all off the key path; the page is a lazy chunk preloaded at idle):

| Command | Args | Returns |
|---|---|---|
| `insights_snapshot` | `range` | `{ json, inputs }` of `insight_snapshot['page:<range>']` (else the newest page), or null |
| `insights_refresh` | `{ today, tz: { name, offsets: [utcFrom, minutesEast][] }, inputs, range, focusActive, knownInputs }` | `{ data: InsightsData \| null, inputs }`; null data when `knownInputs` match. Seeds `activity_rollup` once, brings `mail_day` up to date from `mail_hw − 3 days`, starts the sliced first read, writes the snapshot |
| `insights_close` | | stops the first read at its next slice |
| `insights_people` | `{ today }` | senders (top 8), the fewest senders that bring half (≤ 20), people replied to (top 5, latency from 5), received share by split; in memory per data version |
| `insights_note` | `{ kind: records \| chapter \| tip \| recapWeek \| level, … }` | records merged (only better; today's may move until the day closes), a chapter (numbers and ids only), a dismissed tip, the recap week, an off stretch of `delight.level` |
| `insights_reset` | `disable` | false: empty `mail_day` (read again next open); true: delete every derived table |
| `insights_ai` | `{ action: preview \| send \| remove, chapterId, payload }` | the confirm sheet's provider / model / estimated cost; `send` posts the stored chapter's numbers only, keeps the text only when every number in it is in the payload |

`InsightsData`: `activity` (`activity_range`: counts, daily rows, start, rollup for 400 days),
`mail` (`mail_day`, 24 months), `records`, `chapters`, `tipsDismissed`, `offRanges`, `recapWeek`,
`mailDone`, `mailBackTo`, `mailReady`. Every card figure is worked out in `metrics.ts`, so a range
switch makes no bridge call. Ledger kinds `words_sent`, `chip_sent`, `chip_words`, `fix_*`,
`summary_shown`, `summary_msgs` are `via = auto` and outside `timeModel.ts`'s `TIME_KINDS`.
Keys: only `go.insights` (`g y`) is a keymap command; the view's own keys are a window capture
listener (scope `insights` in tests/e2e-shortcuts/annotations.mjs).

## Reading pane (docs/reading-pane.md)

The optional three-column layout and ⌘B are specified in docs/reading-pane.md (the contract):
`openId` (thread context, owns the keyboard) vs `paneId` (what the pane shows), the follow rules
in `src/features/thread/paneFollow.ts`, ThreadView `keyScope`, mark-as-read dwell
(`reading.paneMarkReadAfter`), the narrow-window fallback (`paneFits`, `clampListWidth` in
`src/features/settings/layout.ts`) and the `ui.pane_*` budgets.
