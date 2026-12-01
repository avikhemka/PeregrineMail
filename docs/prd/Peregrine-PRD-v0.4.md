**Product Requirements Document**

**Peregrine**

A local-first email client: a Superhuman-style shell on the Mailspring sync engine. The name is provisional.

  ------------------------------------------------------------------------------------------------------------
  **Field**          **Value**
  ------------------ -----------------------------------------------------------------------------------------
  Version            0.4 draft, personal build only

  Date               1 December 2026

  Owner              Abhinav Khemka

  Builder            Owner, solo, with AI coding agents

  Platform (v1)      macOS, Apple Silicon first

  Stack              Tauri 2 (Rust core) + React + TypeScript, with Mailspring-Sync (C++) as the mail engine

  Scope              Built for the owner's own use. Public release and any product come later
  ------------------------------------------------------------------------------------------------------------

# 1. Summary

Peregrine (working name) is a keyboard-first desktop email client with the speed and workflow of Superhuman, built for the owner's own use. The app does not implement email protocols. It runs Mailspring's open-source sync engine (Mailspring-Sync) as a background process per account. That engine syncs Gmail and Microsoft 365 over IMAP/SMTP with OAuth into a local SQLite database, and the app is a fresh, fast UI over that database.

The first user is the owner, who has one Google Workspace mailbox and one Microsoft 365 mailbox for the same job and wants one inbox, the right From address on every reply, and no Outlook. The product is done when he uses it as his only email client.

## Decisions already made

  --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  **Decision**      **Choice**                                                        **Why**
  ----------------- ----------------------------------------------------------------- --------------------------------------------------------------------------------------------------------------
  Mail engine       Mailspring-Sync, upstream, pinned to a release                    Avoids writing Gmail API and Microsoft Graph integrations. The local SQLite store is what makes the UI fast.

  App shell         Tauri 2 + React                                                   Small and quick to start. The Rust core can read SQLite directly and supervise the engine.

  Platform          macOS only in v1                                                  Owner's platform. The engine also targets Windows and Linux, so the door stays open.

  Hosting model     No server. Everything runs on the user's Mac                      Keeps mail private and avoids Google's security assessment for server-side apps.

  OAuth             The owner's own Google and Microsoft app credentials              For personal use there is no need for verified OAuth apps.

  AI                OpenRouter, user's own key                                        No AI cost or infrastructure for the project.

  v1 features       Split inbox, snooze and follow-up, send later and undo send, AI   Selected by the owner as must-haves.

  Scheduling        Local only. No relay server                                       Scheduled sends and snoozes run on the Mac. Accepted that they wait until the Mac is on.

  Offline history   All mail kept offline, bodies included                            Reading and search never depend on the network.

  AI default        On for every account once a key is entered                        Owner preference. Can be turned off per account.

  Distribution      Build from source first                                           No Apple Developer account needed to start. Signed builds later.
  --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

# 2. Problem, goals and non-goals

## Problem

-   Superhuman is the best email experience the owner has used, but costs USD 30 to 40 a month.

-   He now has two mailboxes on two providers (Google Workspace and Microsoft 365) and will have for two to three years. Mail arrives in both, and replies must go out from the address the sender used.

-   Gmail is removing "Send mail as" for third-party accounts and POP fetching in January 2027, so Gmail cannot be the hub for both mailboxes.

-   Open-source clients exist, but none combines local-first speed with a Superhuman-style keyboard workflow.

## Goals

1.  **Speed.** Every common action responds in under 50 ms. This is the product.

2.  **One inbox, two or more accounts.** Unified inbox across Gmail and Microsoft 365 with correct send-from behaviour.

3.  **Keyboard-first.** Everything reachable from the keyboard and from a command palette.

4.  **Fast to build.** No protocol code. Reuse the sync engine unmodified where possible.

5.  **Built for one user.** v1 only has to work for the owner on his Mac with his two mailboxes.

## Non-goals for v1

-   Windows, Linux and mobile apps.

-   Any hosted service, account system, or cloud sync of settings.

-   A public release, support for other users, or anything to do with turning this into a product. All of that is decided later.

-   Calendar, contacts management, read receipts and link tracking, team features (shared threads, comments).

-   Being a general IMAP client for every provider. Generic IMAP may work because the engine supports it, but only Gmail and Microsoft 365 are tested.

-   Copying Superhuman's visual design or branding. The interaction model is the reference. The look is the project's own.

# 3. Users

  -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  **User**                **Needs**                                                                                                                                  **v1 priority**
  ----------------------- ------------------------------------------------------------------------------------------------------------------------------------------ ------------------------------------------
  Owner (primary)         Two work mailboxes in one fast inbox. Reply from the right address automatically. Clear a busy inbox by keyboard. AI help with drafting.   Everything is tuned for this user first.

  Technical self-hoster   Clone, add own OAuth credentials and OpenRouter key, run. Clear setup guide. No telemetry.                                                 Later. Not a v1 concern.

  Contributor             Readable architecture, documented engine protocol, tests and a performance harness that guard the speed budget.                            Later. Not a v1 concern.
  -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

# 4. Product principles

1.  **Local first.** The UI reads only from local storage and memory. No user action waits for the network.

2.  **Optimistic always.** The screen changes on the keypress. The engine and the server catch up afterwards. Failures roll back with a clear message.

3.  **Every action has a shortcut, every shortcut is discoverable.** The command palette shows the shortcut next to each command.

4.  **Everything is undoable.** Archive, trash, move, snooze and send can all be reversed with one key.

5.  **Performance budgets are tests.** A change that breaks a budget fails the build.

6.  **Private by default.** No telemetry. Nothing leaves the machine except mail traffic to the provider and AI requests the user triggers.

# 5. Functional requirements

Priority: **P0** is required to ship v1. **P1** should ship in v1 if time allows. **P2** is planned for later.

## 5.1 Accounts and setup

  ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  **ID**    **Requirement**                                                                                                                                                                         **Priority**
  --------- --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- --------------
  ACC-1     Add a Google Workspace or Gmail account by OAuth (system browser, loopback redirect, PKCE) using a Google client ID the user supplies.                                                  P0

  ACC-2     Add a Microsoft 365 account by OAuth using an Entra app registration the user supplies. Mail access over IMAP and SMTP with OAuth tokens.                                               P0

  ACC-3     Support several accounts at once, shown as one unified inbox with an account indicator on each thread.                                                                                  P0

  ACC-4     Store all tokens and keys in the macOS Keychain. Never in files or logs.                                                                                                                P0

  ACC-5     Show per-account sync state (syncing, up to date, offline, needs sign-in) and offer one-step re-authentication.                                                                         P0

  ACC-6     Removing an account deletes its local mail data and Keychain entries.                                                                                                                   P0

  ACC-7     All mail is kept offline with full message bodies by default. The engine's own default is three months, so the app overrides it. A setting can shorten the window to save disk space.   P0

  ACC-8     The first sync downloads recent mail first and shows progress per account, so the app is usable within minutes while older mail fills in.                                               P0

  ACC-9     Generic IMAP/SMTP account with password.                                                                                                                                                P2
  ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

## 5.2 Inbox and navigation

  ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  **ID**    **Requirement**                                                                                                                                           **Priority**
  --------- --------------------------------------------------------------------------------------------------------------------------------------------------------- --------------
  NAV-1     Virtualised thread list that stays at 60 fps with 100,000 threads. Each row shows sender, subject, snippet, time, unread, star, attachment and account.   P0

  NAV-2     Move with J and K, open with Enter, back with Esc. Selection is never lost after an action: the next thread is selected automatically.                    P0

  NAV-3     Command palette on Cmd+K: fuzzy search over every command, folder, label, split and contact, with the shortcut shown beside each command.                 P0

  NAV-4     Go-to shortcuts for Inbox, Starred, Drafts, Sent, Done (all mail), Snoozed, Scheduled, Trash and Spam.                                                    P0

  NAV-5     New mail appears without a refresh, within seconds of arriving at the server.                                                                             P0

  NAV-6     Clear "inbox zero" state when a split is empty.                                                                                                           P1

  NAV-7     Native macOS notifications and dock badge, limited to chosen splits.                                                                                      P1
  ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

## 5.3 Reading

  -----------------------------------------------------------------------------------------------------------------------------------------------------
  **ID**    **Requirement**                                                                                                              **Priority**
  --------- ---------------------------------------------------------------------------------------------------------------------------- --------------
  READ-1    Conversation view with earlier messages collapsed and quoted text hidden behind a toggle.                                    P0

  READ-2    HTML email is sanitised and rendered in a sandboxed frame with scripts disabled.                                             P0

  READ-3    Remote images are blocked by default, with load-once and always-load-for-sender options. This also blocks tracking pixels.   P0

  READ-4    Attachments: list, open, save, and Quick Look with Space.                                                                    P0

  READ-5    The next and previous threads are pre-loaded so opening them is instant.                                                     P0

  READ-6    One-key unsubscribe when the message carries a List-Unsubscribe header.                                                      P1

  READ-7    Read-only display of calendar invitations.                                                                                   P2
  -----------------------------------------------------------------------------------------------------------------------------------------------------

## 5.4 Compose and send

  --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  **ID**    **Requirement**                                                                                                                                                           **Priority**
  --------- ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- --------------
  CMP-1     Compose (C), reply (R), reply all (Enter in a thread), forward (F). The composer opens instantly, in place.                                                               P0

  CMP-2     From switcher on Cmd+Shift+F listing every identity across all accounts.                                                                                                  P0

  CMP-3     **Replies default to the address the message was sent to.** If a thread has used both addresses, use the one on the latest message addressed to the user.                 P0

  CMP-4     New messages pick the From address by rule: recipient domain to identity (for example, internal domains use the Microsoft 365 address), otherwise the default identity.   P0

  CMP-5     Recipient autocomplete from local contacts in under 30 ms.                                                                                                                P0

  CMP-6     Rich text basics: bold, italic, lists, links, quotes, inline images. Attach by drag and drop or paste.                                                                    P0

  CMP-7     Drafts save automatically, survive a crash, and sync to the server Drafts folder.                                                                                         P0

  CMP-8     Send with Cmd+Enter. "Send and mark done" is the default for replies.                                                                                                     P0

  CMP-9     A signature per identity.                                                                                                                                                 P0

  CMP-10    Warn before sending if the From address differs from the one the thread has been using.                                                                                   P1

  CMP-11    Snippets: reusable text blocks inserted from the palette or with ; shortcuts.                                                                                             P1
  --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

## 5.5 Triage actions

  ----------------------------------------------------------------------------------------------------------------------------------
  **ID**    **Requirement**                                                                                           **Priority**
  --------- --------------------------------------------------------------------------------------------------------- --------------
  ACT-1     Mark done (archive) E, trash #, toggle unread U, star S, spam !, move or label L.                         P0

  ACT-2     Every action applies on screen immediately and syncs in the background.                                   P0

  ACT-3     Undo the last action with Z, including across a short history of actions.                                 P0

  ACT-4     Multi-select with X and Shift+J/Shift+K, select all with Cmd+A, then apply any action to the selection.   P0

  ACT-5     If the server rejects an action, the thread returns to its previous state and a message explains why.     P0

  ACT-6     Mute a thread so later replies skip the inbox.                                                            P1
  ----------------------------------------------------------------------------------------------------------------------------------

## 5.6 Split inbox

  ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  **ID**    **Requirement**                                                                                                                                                                        **Priority**
  --------- -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- --------------
  SPL-1     The inbox is divided into ordered tabs (splits). Tab and Shift+Tab move between them. Each shows an unread count.                                                                      P0

  SPL-2     A split is a saved rule over local data: account, sender address or domain, addressed to me directly, label or folder, has attachment, is a mailing list (List-Unsubscribe present).   P0

  SPL-3     A thread appears in the first split it matches. A final "Other" split catches the rest.                                                                                                P0

  SPL-4     Create, edit, reorder and delete splits in settings and from the palette.                                                                                                              P0

  SPL-5     First-run defaults: Important (people writing to me directly), Team (configured internal domains), News (mailing lists), Other.                                                        P0

  SPL-6     Splits based on an AI category.                                                                                                                                                        P2
  ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

## 5.7 Snooze and follow-up

  ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  **ID**    **Requirement**                                                                                                                                                             **Priority**
  --------- --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- --------------
  SNZ-1     Snooze with H: presets (later today, tomorrow, next week) and typed times such as "mon 9am" or "2h".                                                                        P0

  SNZ-2     A snoozed thread leaves the inbox on the server as well (moved to a Snoozed folder or label), so it also disappears on the phone.                                           P0

  SNZ-3     At the due time the thread returns to the top of the inbox, marked as returned. If the Mac was asleep it returns on wake.                                                   P0

  SNZ-4     A new reply on a snoozed thread brings it back early.                                                                                                                       P0

  SNZ-5     Follow-up reminder when sending: "remind me if no reply in N days". The thread resurfaces if nobody has replied by then, and the reminder cancels itself if someone does.   P0

  SNZ-6     Snoozed view listing everything snoozed with its due time, editable.                                                                                                        P1
  ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

## 5.8 Send later and undo send

  --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  **ID**    **Requirement**                                                                                                                                                                             **Priority**
  --------- ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- --------------
  SND-1     Undo send: every send waits a configurable window (default 10 seconds, 0 to 30). Z or the toast cancels and reopens the draft.                                                              P0

  SND-2     Send later with Cmd+Shift+L, using the same time picker as snooze.                                                                                                                          P0

  SND-3     Scheduled view listing queued messages, each editable, reschedulable or cancellable.                                                                                                        P0

  SND-4     A menu-bar helper keeps the scheduler running when the main window is closed.                                                                                                               P0

  SND-5     If the Mac was off at the scheduled time, the message sends on wake when it is less than one hour late. Later than that, it is held and the user is asked. The threshold is configurable.   P0

  SND-6     A send is never lost and never duplicated, including across crashes and restarts.                                                                                                           P0
  --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

Decided: there is no server, so scheduled sends and snooze returns run locally and only fire while the Mac is on. A relay is not planned.

## 5.9 Search

  ----------------------------------------------------------------------------------------------------------------------------------
  **ID**    **Requirement**                                                                                           **Priority**
  --------- --------------------------------------------------------------------------------------------------------- --------------
  SRC-1     Search with /. Results from the local index appear as you type, across all accounts.                      P0

  SRC-2     Operators: from:, to:, subject:, has:attachment, in:, is:unread, is:starred, before:, after:.             P0

  SRC-3     Triage actions and shortcuts work inside search results.                                                  P0

  SRC-4     Fall back to server-side search for mail that is not downloaded yet, for example during the first sync.   P1

  SRC-5     Recent searches in the palette.                                                                           P1
  ----------------------------------------------------------------------------------------------------------------------------------

## 5.10 AI (OpenRouter)

  ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  **ID**    **Requirement**                                                                                                                                                                                                **Priority**
  --------- -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- --------------
  AI-1      The user enters an OpenRouter API key (stored in Keychain) and picks a default model. With no key, AI features are hidden.                                                                                     P0

  AI-2      Draft with AI on Cmd+J in the composer: write from a short instruction, using the thread as context. Output streams in.                                                                                        P0

  AI-3      Edit selected text: shorten, lengthen, fix grammar, change tone.                                                                                                                                               P0

  AI-4      Summarise a thread on demand, shown above the thread.                                                                                                                                                          P0

  AI-5      AI is on by default for every account once a key is entered, and can be turned off per account. Nothing is sent to OpenRouter unless the user triggers an AI action or has switched on an automatic feature.   P0

  AI-6      Write in the user's voice: a local sample of the user's recent sent mail is included as style examples.                                                                                                        P1

  AI-7      Ask your inbox: a question is answered from mail found by local search, with links to the source threads.                                                                                                      P1

  AI-8      Automatic one-line summaries for long threads, off by default.                                                                                                                                                 P2
  ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

## 5.11 Settings

  ------------------------------------------------------------------------------------------------------------
  **ID**    **Requirement**                                                                     **Priority**
  --------- ----------------------------------------------------------------------------------- --------------
  SET-1     Identities and signatures, From-address rules, internal domains.                    P0

  SET-2     Undo-send window, late-send threshold, notification choices, remote image policy.   P0

  SET-3     Light and dark themes, following the system by default.                             P0

  SET-4     Remappable shortcuts.                                                               P1

  SET-5     Settings stored as a readable local file so they can be backed up or shared.        P1
  ------------------------------------------------------------------------------------------------------------

# 6. Default keyboard map

Defaults follow the conventions Superhuman and Gmail users already know. All are remappable (SET-4).

  ----------------------------------------------------------------------------------------------------
  **Key**           **Action**                                  **Key**        **Action**
  ----------------- ------------------------------------------- -------------- -----------------------
  Cmd+K             Command palette                             C              Compose

  J / K             Next / previous                             R              Reply

  Enter             Open thread, or reply all inside a thread   F              Forward

  Esc               Back                                        Cmd+Enter      Send

  Tab / Shift+Tab   Next / previous split                       Cmd+Shift+F    Change From address

  E                 Mark done                                   Cmd+Shift+L    Send later

  \#                Trash                                       Cmd+J          AI draft or edit

  H                 Snooze / remind                             /              Search

  U                 Toggle unread                               X              Select

  S                 Star                                        Z              Undo

  L                 Move or label                               Space          Quick Look attachment
  ----------------------------------------------------------------------------------------------------

# 7. Architecture

## 7.1 Components

  -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  **Component**     **Technology**                                        **Responsibility**
  ----------------- ----------------------------------------------------- -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  UI                React, TypeScript, in the Tauri webview (WKWebView)   Views, shortcut engine, command palette, virtualised lists, composer, optimistic state.

  Core              Rust, inside the Tauri process                        Starts and supervises one engine process per account. Parses the engine's change stream. Serves read-only queries on the mail database. Owns the app database, scheduler, OAuth, Keychain access and the OpenRouter client.

  Mail engine       Mailspring-Sync, C++, pinned upstream release         All IMAP and SMTP work, the mail database, task execution and retries.

  Menu-bar helper   Same binary, background mode                          Keeps sync and the scheduler alive when the window is closed.
  -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

## 7.2 How the engine is driven

These facts come from the upstream documentation and define the contract the app is built against.

-   One engine process runs per account. Authentication and connection failures simply end the process, and the supervisor restarts it with back-off.

-   The app sends **tasks** to the engine as newline-separated JSON on stdin. Upstream task types include SendDraftTask, DestroyDraftTask, ChangeFolderTask, ChangeLabelsTask, ChangeStarredTask, ChangeUnreadTask and SyncbackMetadataTask.

-   Each task has a **local** phase (immediate database change) and a **remote** phase (network, retried). Task states are local, remote, complete and cancelled.

-   Whenever the engine changes data it writes the changed objects to stdout as newline-separated JSON. The app uses this stream to update the UI.

-   Only the engine writes to the mail database. The app opens it read-only (SQLite in WAL mode allows this while the engine writes).

-   Tables hold a full JSON copy of each object in a data column plus separate queryable columns.

-   Gmail is synced over IMAP using All Mail, Spam and Trash, with labels applied through Gmail's label extension.

## 7.3 The speed layer

Upstream Mailspring waits for the engine's local phase before the screen changes. This app does not wait. That is the main architectural difference and where the Superhuman feel comes from.

1.  **Optimistic overlay.** On a keypress the UI applies the change to an in-memory overlay on top of query results and repaints at once. The task goes to the engine in parallel.

2.  **Reconcile.** When the matching change arrives on the engine's stream, the overlay entry is dropped. If the task fails, the overlay entry is reversed and the user is told.

3.  **Hot data in memory.** The current split's thread rows and the bodies of the open thread and its neighbours are held in memory. Lists are windowed so the webview never holds more than a few hundred rows.

4.  **Prepared queries.** The core prepares its SQL statements once and reuses them. Payloads across the Rust-to-webview bridge are kept small (list rows, not full objects).

5.  **No idle work.** No polling timers in the UI. Everything is driven by the engine's change stream.

## 7.4 Storage

  --------------------------------------------------------------------------------------------------------------------------------------------------------------
  **Store**                **Owner**                **Contents**
  ------------------------ ------------------------ ------------------------------------------------------------------------------------------------------------
  Mail database (SQLite)   Engine. App reads only   Threads, messages, bodies, folders, labels, contacts, tasks.

  App database (SQLite)    App                      Splits, snoozes, follow-up reminders, scheduled sends, undo history, From rules, AI cache, search history.

  Keychain                 App                      OAuth refresh tokens, OAuth client secrets, OpenRouter key.

  Settings file            App                      Readable preferences and keymap.
  --------------------------------------------------------------------------------------------------------------------------------------------------------------

Snooze, follow-up and send-later state lives in the app database, not in Mailspring's hosted identity service. Upstream uses that service to sync such metadata between computers. This app does not depend on it, which means this state does not sync between two Macs in v1.

## 7.5 Security and privacy

-   No telemetry, analytics or crash reporting unless the user opts in.

-   Tauri command allow-list and a strict content security policy. Email HTML never runs in the app's own context.

-   Engine logs are scrubbed of tokens before being shown or saved.

-   AI requests go only to OpenRouter, only with the user's key, and the composer shows what context will be sent.

# 8. Performance budgets

Measured on an Apple Silicon MacBook with a synthetic mailbox of 200,000 messages across two accounts. The benchmark harness runs in CI from milestone 3 onward. The memory figure is an initial target to be confirmed in the spike.

  --------------------------------------------------------------------------------------------
  **Interaction**                                                  **Budget (p95)**
  ---------------------------------------------------------------- ---------------------------
  Keypress to visible result (move, archive, star, open palette)   50 ms

  Open a thread that is already cached                             50 ms

  Open the composer                                                50 ms

  Local search results while typing                                100 ms

  Recipient autocomplete                                           30 ms

  Cold launch to usable inbox                                      1.5 s

  Thread list scrolling                                            60 fps, no dropped frames

  Idle CPU with window open                                        Near zero

  Memory, two accounts, including engine processes                 500 MB
  --------------------------------------------------------------------------------------------

# 9. Design direction

-   Minimal, with a clear and recognisable identity of its own. Not a grey, sterile mail client and not a copy of Superhuman's look.

-   Function and clarity before style. Strong hierarchy, generous spacing, colour used to carry meaning (account, split, state).

-   Calm and unintimidating: one main thing on screen, no dense toolbars. The keyboard and palette replace buttons.

-   A small design system (type scale, spacing, colour tokens, motion rules) is defined in milestone 1 so every later screen inherits it.

-   Motion is fast and functional: under 120 ms, never blocking input.

# 10. One-time setup

One-time, about an hour. In v1 only the owner does this. Short notes in the README are enough.

1.  **Google.** Create a Google Cloud project and an OAuth client of type Desktop app. For a Google Workspace domain, set the consent screen user type to Internal: no Google verification is needed and tokens do not expire weekly. With an External app left in Testing mode, Google expires refresh tokens after seven days, so personal Gmail users must sign in again weekly or publish their app.

2.  **Microsoft 365.** Register an app in Entra ID as a public client with delegated IMAP, SMTP and offline access permissions. The tenant must allow IMAP for the mailbox, and an administrator may need to grant consent.

3.  **OpenRouter.** Create a key. Optional.

4.  **Run.** Build from source with the documented commands, paste the credentials into onboarding, sign in to each account. Signed downloads come later.

# 11. Milestones

Sized for one developer working with AI coding agents. Durations are rough estimates of focused time, not commitments. The app becomes the owner's daily client at the end of milestone 3.

  ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  **Milestone**            **Scope**                                                                                                                                                                                                                      **Exit test**                                                                                                            **Estimate**
  ------------------------ ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ ------------------------------------------------------------------------------------------------------------------------ ---------------
  M0 Spike                 Build or obtain the engine for Apple Silicon. Run it from the command line against both mailboxes. Write docs/engine-protocol.md (stdin messages, change stream, schema). Answer the open technical questions in section 13.   Both mailboxes sync into SQLite with no Mailspring app and no Mailspring account, or the required patch is documented.   2 to 3 days

  M1 Read-only client      Tauri shell, engine supervisor, onboarding and OAuth, unified thread list, thread view, live updates, design tokens.                                                                                                           Both inboxes readable. New mail appears within seconds.                                                                  1 to 2 weeks

  M2 Actions and compose   Task sending, optimistic overlay, undo, composer, identities and From rules, attachments, drafts.                                                                                                                              A full working day of email without opening Gmail or Outlook.                                                            2 weeks

  M3 Speed layer           Full keymap, command palette, search, pre-loading, benchmark harness in CI.                                                                                                                                                    All budgets in section 8 pass. Owner switches over.                                                                      1 to 2 weeks

  M4 Workflow              Split inbox, snooze, follow-up, send later, undo send, menu-bar helper.                                                                                                                                                        Sections 5.6 to 5.8 P0 items pass, including crash and sleep tests.                                                      1 to 2 weeks

  M5 AI                    OpenRouter key and model, draft, edit, summarise.                                                                                                                                                                              Section 5.10 P0 items pass.                                                                                              1 week

  M6 Settings and polish   Settings screens, remappable shortcuts, fixes from daily use.                                                                                                                                                                  Two weeks of daily use with no blocking issue.                                                                           1 week

  Later                    Public open-source release, other platforms, any product.                                                                                                                                                                      Not planned yet.                                                                                                         Not scheduled
  ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

## Success measures

-   The owner uses the app as his only email client for 14 consecutive working days.

-   All performance budgets pass in CI on every merge.

-   Zero lost or duplicated sends.

-   No reply goes out from the wrong address without a warning.

# 12. Testing

-   **Core (Rust):** unit tests for the change-stream parser, query layer, scheduler and From-address rules.

-   **Engine contract:** recorded engine output replayed in tests, so an upstream upgrade that changes the protocol fails loudly. Upstream also has an automated test suite that runs the engine against Dovecot, Cyrus and fake IMAP servers, which can be reused.

-   **UI:** component tests for the shortcut engine, palette, overlay and reconcile logic.

-   **Performance:** scripted keypress benchmarks against the 200,000-message fixture, run in CI.

-   **Failure cases:** engine crash mid-task, network loss, expired token, Mac sleep across a scheduled send, server rejecting a move.

-   **Repository conventions:** a CLAUDE.md with architecture, commands and rules, so agents work consistently.

# 13. Risks and open technical questions

  ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  **Risk or question**                                                                                         **Impact**              **Plan**
  ------------------------------------------------------------------------------------------------------------ ----------------------- -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  The engine expects a Mailspring identity and identity server. It may not run cleanly without one.            High                    Resolve in M0. If needed, carry a small patch that disables the identity and metadata thread. GPLv3 permits this.

  Exact stdin message formats and OAuth token handling are not fully documented.                               Medium                  Read the Mailspring app source (mailsync-process.ts, mailsync-bridge.ts) in M0 and write the protocol document.

  The Microsoft 365 tenant has IMAP or SMTP sign-in disabled.                                                  Medium                  IT will register the Entra app and enable IMAP. Confirm SMTP sign-in as well. If SMTP stays off, Mailspring 2.0 (release candidate, November 2026) can send through Microsoft Graph, so pin to that line.

  Upstream changes the protocol or schema. Mailspring 2.0 is at release-candidate stage.                       Medium                  Pin an exact engine version. Contract tests catch changes on upgrade.

  WKWebView rendering is slower than Chromium for some list and editor work.                                   Medium                  Benchmark in M1 with the real list. Electron remains a fallback because the core logic is in Rust and the UI is plain React.

  The engine downloads bodies for only the last three months by default, and the limit is set in its source.   Medium                  Find the setting in M0. Override it by configuration if possible, otherwise carry a small patch. Expect a long first sync and several GB of disk for a large mailbox.

  Scheduled sends and snoozes need the Mac to be on.                                                           Accepted                Menu-bar helper and the late-send rule (SND-5). No relay planned.

  The engine is GPLv3, which matters once the app is shared with anyone.                                       None for personal use   Nothing to do now. Revisit before any public release or product.

  Scope creep toward full Superhuman parity.                                                                   High                    The P0 list is fixed. New ideas go to a backlog until M6 ships.
  ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

# 14. Decisions and open questions

## Decided on 1 December 2026

  -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  **Question**                                    **Decision**
  ----------------------------------------------- -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
  Scheduled sends when the Mac is off             Local only. Sends and snoozes fire when the Mac is on. No relay.

  AI on work mail                                 On by default.

  Offline history                                 Everything, with full bodies.

  Microsoft 365 access                            IT will register the app and enable IMAP.

  Distribution                                    Build from source first. Signed builds later.

  Internal domains (owner's setup, recommended)   msinp.com and msi.com.np count as Team. New mail to either domain goes out from the Microsoft 365 address, and all other new mail from the Google address. Replies always follow the address the message was sent to.
  -----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

## Still open

1.  **Name.** Peregrine is the working name. A check for conflicts can wait until there is a public release.

2.  **Default AI model.** Which OpenRouter model is the default? Until this is decided, onboarding asks the user to pick one.

# 15. Licence

Mailspring-Sync is GPLv3. Using it privately carries no obligations. The licence matters only once the app is given to someone else, at which point an app that ships and drives the engine should be released under GPLv3 too. That question is deferred along with the public release.

# 16. Sources

-   [Mailspring-Sync repository and README (engine design, licence)](https://github.com/Foundry376/Mailspring-Sync)

-   [Mailspring CLAUDE.md (engine communication, task system, read-only database)](https://raw.githubusercontent.com/Foundry376/Mailspring/HEAD/CLAUDE.md)

-   [Mailspring 2.0.0-rc1 release notes (Graph sending, server-side search)](https://github.com/Foundry376/Mailspring/releases/tag/2.0.0-rc1)

-   [Mailspring 1.26.0 release notes (sync reliability, test suite)](https://github.com/Foundry376/Mailspring/releases/tag/1.26.0)

-   [Google: changes to third-party email account support in Gmail](https://support.google.com/mail/answer/17101213?hl=en)

-   [Google: restricted scope verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification)
