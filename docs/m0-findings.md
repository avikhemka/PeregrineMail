# M0 findings: answers to PRD §13 open technical questions

Status: source analysis complete and adversarially reviewed (2026-12-01; eight load-bearing
claims each checked by two independent verifiers, `build/m0-review.json`).
- Runtime evidence comes from `docs/engine-build.md`: the patched engine at the pin, a Dovecot
  password account, and recorded sessions in `tests/fixtures/engine/`.
- Items that need the real Gmail and M365 mailboxes are marked
  **Runtime confirmation: pending (owner, `docs/m0-runbook.md`)**. See "M0 exit test status".

Pinned engine (M0): **`beea1dba87d8a8cf82e1d34e06e4f19a75df0b50`** + `patches/engine/0001-0003`.
Current pin (bumped 2 Dec 2026, Decision 1): **`e735c44bc1e92325aed8d54f77a86f0274460048`** +
`patches/engine/0001-0015`. The `E:` citations in this file are still `beea1db` line numbers;
`docs/engine-protocol.md` carries the `e735c44` ones.

The full contract is in `docs/engine-protocol.md`. Citation tags are the same:
- `E:` is engine source at the pin, read with `git -C third_party/Mailspring-Sync-build show beea1db:<path>`;
- `A:` is `third_party/Mailspring/app` at 2.0.0.

## Summary

| # | Question | Answer (short) | Patch needed? |
|---|---|---|---|
| a | Does the engine need a Mailspring identity or identity server? | No. Run with identity `null`. Gmail and Microsoft accounts don't contact the identity server (except Microsoft shared mailboxes' DAV discovery). Upstream only requires `IDENTITY_SERVER` to be a non-empty string. | Not strictly. Peregrine runs patch 0001 with `IDENTITY_SERVER=disabled` (Decision 3). |
| b | stdin formats and OAuth token handling | Fully documented in engine-protocol §2-§4. The engine refreshes tokens itself and reports rotated refresh tokens on stdout. | No |
| c | M365 with SMTP AUTH disabled | `graph_send: true` sends through Graph `Mail.Send`/`Mail.ReadWrite`. This exists at the pinned commit. The Entra app still needs **`SMTP.Send` consented**, because the IMAP token request includes it. | No |
| d | Engine version pin | App 2.0.0 pins `beea1db`. HEAD `e735c44` adds 15 bug fixes with the same protocol and schema (v17). Pinned `beea1db` for M0; **bumped to `e735c44` on 2 Dec 2026** (Decision 1). | — |
| e | 3-month body window | Hard-coded at `E:MailSync/SyncWorker.cpp:1565-1567`. No setting or env var. | Yes, patch 0002 (`BODY_SYNC_MAX_AGE_DAYS`, `all`) |
| f | Other surprises | Shared DB, local-only drafts (Gmail drafts placed in All Mail), server-side Snoozed helper folder re-created every pass, alphabetical delta ordering, a crash during send looks like success, `need-bodies` dropped early after launch, some token errors loop silently, cal/contacts thread can't be disabled, binary-name check. | 0003 (path check). Drafts upload (M2, Decision 5). X-Mailer: done, 0006. Optional: cal/contacts off |

**Blockers for M0:** none at source level. M0 exit ("both mailboxes sync with no Mailspring
app and no Mailspring account") is achievable with:
- the patched engine,
- identity `null`,
- Peregrine's own Google Desktop client (`GMAIL_CLIENT_ID`/`GMAIL_CLIENT_SECRET` env),
- Peregrine's own Entra public-client app (with `MS_OAUTH_TOKEN_URL` set to the tenant endpoint
  and `SMTP.Send` in the consented scopes).

The open dependency is external: **M365 IT must enable IMAP for the mailbox and consent to
`IMAP.AccessAsUser.All` + `SMTP.Send` (+ Graph `Mail.Send`, `Mail.ReadWrite`)** (see c).

---

## M0 exit test status

M0 exit: "both mailboxes sync with no Mailspring app and no Mailspring account".

**Proven locally** (`docs/engine-build.md` §1-§6, `tests/fixtures/engine/`):
- **Build.** `scripts/build-engine.sh` builds `beea1db` + patches 0001-0003 for arm64 with
  stock Xcode; `--mode migrate` is the smoke test; the migrated schema matches
  engine-protocol §5 (`tests/fixtures/engine/schema.sql`).
- **Null-identity sync into SQLite** against a local Dovecot password account, patched and
  unpatched: initial sync, Folder/Message/Thread rows and deltas, no identity-server request
  with patch 0001, process idle and stable for 150 s.
- **Tasks over stdin.** ChangeStarred, ChangeUnread and ChangeFolder round-trip to `complete`
  with `error:null`. `need-bodies` fetches old bodies on demand in the unpatched run (in the
  patched fixture the bodies were already prefetched, so its flag proves nothing). The
  upstream harness gives 257 pass / 1 known fail on the patched build.
- **Body window patch.** With `BODY_SYNC_MAX_AGE_DAYS=all`, 403- and 203-day-old bodies are
  prefetched without `need-bodies`.

**Remaining for the owner** (needs the real accounts; follow `docs/m0-runbook.md`):
1. Sign in to the real Gmail and M365 accounts with Peregrine's own OAuth clients and run
   initial sync for each, with no Mailspring app or account.
2. Check on each: tasks round-trip on real mail; `nettop` shows only Google/Microsoft hosts;
   `Peregrine/Snoozed` is created; a `ProcessAccountSecretsUpdated` arrives on a Microsoft
   rotation and is stored.
3. M365: the Mail-audience refresh works with SMTP AUTH disabled; a `graph_send` send lands in
   Sent exactly once. Gmail: an SMTP send lands in Sent exactly once.
4. Record IDLE latency, first-sync time, disk and CPU with `BODY_SYNC_MAX_AGE_DAYS=all`.

**PRD changes recommended:**
- **CMP-7** ("drafts ... sync to the server Drafts folder"): add the caveat that drafts are
  local-only until the M2 engine patch (Decision 5). Drafts from other devices are visible and
  deleting or sending them syncs, but edits made here do not reach the server.
- **§7.2**: replace "Authentication and connection failures simply end the process" with:
  connection failures are retried inside the engine (offline state comes from
  `ProcessState`); authentication and other fatal errors end it by SIGABRT after the engine's
  own retries; the supervisor classifies exits by signal and stderr (Decision 8). Also correct
  "remote phase (network, retried)": a failed remote phase is not retried; the task completes
  with an error.

---

## Decisions

Made by the lead on the owner's behalf during M0. Each is reversible; change it here and in
the documents it points to.

1. **Engine pin.** Pin `beea1db` (Mailspring 2.0.0's engine) for M0, then bump to `e735c44`.
   **Done 2 Dec 2026:** `DEFAULT_ENGINE_SHA` is `e735c44bc1e9…`, the patches are regenerated
   against it, it builds, migrate gives the same schema, and the harness and engine tests pass
   against the new binary (engine-build §1, §8; d).
2. **Keep patch 0003** (removes the `argv[0]` "mailspring" check). Fine for a personal build;
   revisit before any public release.
3. **Identity.** Run with identity `null` and `IDENTITY_SERVER=disabled` via patch 0001. Never
   a dummy identity (a).
4. **Offline bodies.** `BODY_SYNC_MAX_AGE_DAYS=all`, per the PRD's offline decision (e).
5. **Drafts.** PRD CMP-7 needs an engine patch implementing `SyncbackDraftTask`'s remote phase:
   IMAP APPEND of the draft MIME to the Drafts folder with `\Draft`, replacing the previous
   server copy and recording the new UID on the placement in place of the UID-0 marker.
   Graph accounts can use the same IMAP path. Scheduled for M2; until then drafts are
   local-only (f.2).
6. **Sends.** An app-side outbox state machine; never auto-requeue; confirm delivery via Sent.
   Undo-send and send-later (SND-*) are held app-side and only queued to the engine at send
   time (f.5).
7. **Snooze folder.** Keep the helper folder with `container_folder:"Peregrine"`, giving
   `Peregrine/Snoozed`. Snooze code finds it by role `snoozed` (f.3).
8. **PRD §7.2 correction.** Connection failures don't end the engine; the supervisor
   classifies exits by signal + stderr (f.6).
9. **Microsoft Entra app** must include `SMTP.Send` even when sending via Graph (c).

---

## a. Mailspring identity and identity server

**Finding: not required. No patch is strictly needed for Gmail and Microsoft 365, but
Peregrine runs patch 0001 (Decision 3).**

- `main.cpp` accepts the literal `null` for the identity and stores no global identity
  (`E:MailSync/main.cpp:1287-1292`). The Mailspring 2.0 client does exactly this when the user
  skips Mailspring ID sign-in: `IdentityStore.identity()` returns null
  (`A:src/flux/stores/identity-store.ts:74-77`), and it is serialised as `null` on stdin
  (`A:src/mailsync-process.ts:246`). The upstream test harness always runs this way
  (`E:test/harness/mailsync.py:227-240`).
- Upstream does require the `IDENTITY_SERVER` env var to be **non-empty**, or the process exits 1 with usage text
  (`main.cpp:1217-1223`).
- What a null identity changes:

| Code path | With identity `null` | Ref |
|---|---|---|
| Message-id scheme | `createdAt = time(0)` → scheme 1, the same as any modern Mailspring install. **No effect.** | `main.cpp:1346-1347`; `MailUtils.cpp:713-724` |
| `MetadataWorker` (sync of plugin metadata with id.getmailspring.com) | Returns immediately: "Metadata sync disabled, not logged in." | `MetadataWorker.cpp:43-50` |
| `SyncbackMetadataTask` remote phase | Skipped. The local phase still writes the metadata into the DB. | `TaskProcessor.cpp:2098-2102` |
| `SendFeatureUsageEventTask` remote phase | Skipped | `TaskProcessor.cpp:2972-2976` |
| `MetadataExpirationWorker` | **Still runs locally.** It emits `metadata-expiration` deltas for local metadata, so Mailspring-style snooze, send-later and reminders keep working on one machine. | `MetadataExpirationWorker.cpp:55-139` |
| DAV discovery (`/api/resolve-dav-hosts`, no auth header) | Generic IMAP accounts, and Microsoft shared mailboxes (a distinct `smtp_username` turns off Graph calendars, `Account.cpp:192-198`). Gmail uses a fixed CalDAV host and the People API; other Microsoft accounts use Graph. | `DAVWorker.cpp:401-425`, `588`, `664-668`; `main.cpp:1369-1382` |
| `--mode install-check` | Pings `$IDENTITY_SERVER/ping` (skipped under patch 0001). Peregrine doesn't use this mode. | `main.cpp:679-708` |

- **What breaks:** cross-machine sync of plugin metadata (snooze, send-later, reminders,
  open and link tracking). The PRD already accepts this (§7.4). Tracking pixels and link
  rewriting also need Mailspring's servers; that is client-side and not used by Peregrine.
- **Do not pass a dummy identity.** `MetadataWorker` would call the server with it.
  - Against an unreachable server, it retries forever with backoff of 3 s up to 300 s. This was
    observed at runtime.
  - Against a reachable server, a 401 or 403 is non-retryable and `abort()`s the whole process
    (`MetadataWorker.cpp:73-76`, `NetworkRequestUtils.cpp:360`). A dummy without `createdAt` crashes at startup
  (`Models/Identity.cpp:47-53`).

**Minimal configuration without patching:** identity `null` and a non-empty, unreachable
`IDENTITY_SERVER`, for example `http://127.0.0.1:9/unreachable` (connection refused), which is
what the upstream harness (`E:test/harness/mailsync.py`) uses. An unpatched binary given a
bare word such as `disabled` would treat it as a host name and resolve it.
`tools/m0/m0common.py` instead sets `IDENTITY_SERVER=disabled`, which relies on patch 0001.

**Patch 0001** (`patches/engine/0001-optional-identity-server.patch`) is defence in depth.
It applies cleanly to both `beea1db` and `e735c44`. Intended behaviour:
1. `NetworkRequestUtils.{hpp,cpp}`: adds `bool IdentityServerDisabled()`, which returns
   true for any `IDENTITY_SERVER` value that does not start with `http://` or `https://`
   (unset, `""`, `disabled`, a typo), so no sentinel value can leak data to a stray host.
2. `main.cpp` (env check before `sqlite3_temp_directory`): only `CONFIG_DIR_PATH` is required.
3. `MetadataWorker::run()`: returns when `IdentityServerDisabled()`.
4. `DAVWorker::resolveAddressBook()` / `resolveCalendarHomeURL()`: skip discovery (keep the
   stored book, or return `""`) when disabled.
5. `TaskProcessor::performRemoteSyncbackMetadata` / `performRemoteSendFeatureUsageEvent`:
   also return when disabled.
6. `install-check` skips its `/ping` when disabled.

With it, Peregrine sets `IDENTITY_SERVER=disabled` and the engine cannot contact any
Mailspring host.

**Runtime confirmation: done on Dovecot** (`docs/engine-build.md` §6;
`tests/fixtures/engine/identity-null-unpatched.summary.json`,
`dummy-identity-unpatched.summary.json`, `dovecot-basic-session.summary.json`).

- **Unpatched engine**, `--identity null`, `IDENTITY_SERVER=http://127.0.0.1:9/unreachable`:
  - initial sync in 0.16 s;
  - Star, Unread and Move tasks all ended `complete` with `error: null`;
  - `need-bodies` worked;
  - still running after 150 s idle, with nothing on stderr;
  - the metadata thread logged exactly one line, "Metadata sync disabled, not logged in.";
  - the log records "Identity created at ... - using ID Schema 1".
- **Dummy identity:** MetadataWorker retried forever, as predicted above.
- **Patched engine** with `IDENTITY_SERVER=""`: "CardDAV/CalDAV discovery skipped: no identity
  server". No identity-server request is made.

**Still pending (owner, `docs/m0-runbook.md`):** the same check against the real Gmail and
M365 accounts, with `nettop` confirming that only Google and Microsoft hosts are contacted.

---

## b. stdin formats and OAuth token handling

Everything is in `docs/engine-protocol.md`:

- **Launch** (§1): `mailsync --mode sync [--verbose]`. Write the account JSON line and then
  `null` on stdin, exactly as Mailspring does (`A:src/mailsync-process.ts:243-250`). This keeps
  the refresh token out of argv. Env: `CONFIG_DIR_PATH`, `GMAIL_CLIENT_ID`/`GMAIL_CLIENT_SECRET`,
  `MS_OAUTH_TOKEN_URL`, `BODY_SYNC_MAX_AGE_DAYS`. Always run `--mode migrate` first.
- **stdin commands** (§3.2): `queue-task`, `cancel-task`, `wake-workers`, `need-bodies`,
  `sync-calendar`, `search-remote`, `search-remote-cancel` (and `test-crash`/`test-segfault`).
  One JSON object per line. Non-JSON lines and unknown types are ignored silently; a known
  command with missing or wrongly typed envelope fields `abort()`s the engine (§3.1), so build
  packets from typed structs. `need-bodies` is dropped until the foreground worker exists.
- **Tasks** (§3.3-§3.5): the envelope is `{__cls, id, aid, v:0, status:"local", ...}`. Note
  **`aid`**, not `accountId`. Exact shapes are given for
  `ChangeUnread/Starred/Folder/Labels`, `SyncbackDraft`, `SendDraft`, `DestroyDraft`,
  `SyncbackMetadata`, `ExpungeAllInFolder`, and the category and role tasks.
  - Lifecycle: `local` → `remote` → `complete` or `cancelled`.
  - Failure: `status:"complete"` with `error:{key,what,debuginfo,retryable,offline}`, and only
    in a `Task` persist delta.
  - Remote failures are never retried.
- **stdout** (§4): `{"type":"persist"|"unpersist"|"metadata-expiration","modelClass","modelJSONs"}`
  plus the `Process*` pseudo-classes (`ProcessState`, `ProcessAccountSecretsUpdated`,
  `ProcessSearchResult`, `ProcessIdentityRefreshNeeded`). Deltas are coalesced, and one flush
  writes classes in alphabetical order.
- **OAuth** (§2.4):
  - The engine refreshes access tokens itself, per audience, and keeps them in memory only.
  - Google: `www.googleapis.com/oauth2/v4/token`. It adds `client_secret` only if
    `refresh_client_id == $GMAIL_CLIENT_ID`.
  - Microsoft: `$MS_OAUTH_TOKEN_URL`, default `/common`. It never sends a client secret, and
    asks for explicit per-audience scopes.
  - A rotated refresh token is reported **only** via the stdout message
    `ProcessAccountSecretsUpdated` (full account JSON), in every mode including `--mode test`.
    The Rust core must save it to the Keychain and scrub it from all logs and fixtures.
  - The app must do the initial authorization-code + PKCE flow itself; the engine only refreshes.

**Runtime confirmation: partly done.** `tests/fixtures/engine/dovecot-basic-session.jsonl`
is a 46-line verbatim stdin/stdout transcript of the patched engine against Dovecot.

It confirms:
- the delta envelope;
- `Folder`, `File`, `Message` and `Thread` persists on initial sync;
- `queue-task` round trips for ChangeStarred, ChangeUnread and ChangeFolder (INBOX→Archive).
  Each produces Message, Task and Thread persists for the local phase, then Task `complete`
  after the remote phase;
- `need-bodies`;
- `worker-state` lines when `WORKER_STATE_EVENTS=1` is set.

In that run the account was passed with `--account`. Production must use stdin, as
engine-build.md §9 also recommends. The full upstream harness on the patched build gives 257
pass / 1 fail; the failure, `search-remote-noop-refused`, also fails unpatched at this pin.

**Still pending (owner, `docs/m0-runbook.md`):** sessions against real Gmail and M365 (OAuth), including:
- a `ProcessAccountSecretsUpdated` from a Microsoft refresh-token rotation;
- a `SendDraftTask` (SMTP for Gmail, Graph for M365).

---

## c. Microsoft 365 with SMTP AUTH disabled

**Finding: covered on this engine version.** `graph_send` exists at both `beea1db` and `e735c44`.

- Everything here applies to provider `outlook` (personal Microsoft accounts) as well as
  `office365`.
- When `settings.graph_send === true` (`E:MailSync/Models/Account.cpp:182-188`), `SendDraftTask`
  does not use SMTP (`TaskProcessor.cpp:2710-2728`). Instead it:
  1. creates a Graph draft from the same MIME, without Bcc;
  2. PATCHes `bccRecipients`, `from` (alias fix) and PidTagDeleteAfterSubmit;
  3. uploads large attachments separately (upload sessions from 3 MB);
  4. calls `/send`, retried only on 429, and after a 5xx checks whether the draft was submitted;
  5. APPENDs its own Sent copy over IMAP.

  See `E:CLAUDE.md` "Microsoft Graph Sending" and `TaskProcessor.cpp:2224-2478`.
  Graph sends one body to every recipient, so `perRecipientBodies` may only hold `self`.
- `--mode test` for a `graph_send` account skips SMTP and checks Graph by reading Sent Items.
  It retries AADSTS65001 for about 20 s while consent replicates (`main.cpp:511-540`).
- Without `graph_send`, a tenant with SMTP AUTH disabled fails every send with the task error
  key **`smtp-auth-disabled`** (5.7.139) (`TaskProcessor.cpp:2528-2531`).

**Scopes the engine requests on refresh** (`E:MailSync/NetworkRequestUtils.cpp:218-229`).
Each audience is a separate, in-memory-cached refresh. The source assumes that Entra refuses
a refresh asking for a scope the grant lacks (`NetworkRequestUtils.hpp:46-49`); that is
expected Entra behaviour but not yet tested against a real tenant:

| Audience | Scopes | Required for |
|---|---|---|
| Mail (IMAP+SMTP) | `https://outlook.office.com/IMAP.AccessAsUser.All` **+ `https://outlook.office.com/SMTP.Send`** | **All mail sync.** Requested even with `graph_send`. |
| Graph mail | `https://graph.microsoft.com/Mail.ReadWrite` + `Mail.Send` | `graph_send` |
| Graph calendars | `Calendars.ReadWrite` + `Calendars.ReadWrite.Shared` | Calendar thread (optional: fails on its own, mail continues) |
| Graph contacts | `Contacts.ReadWrite` | Contacts (optional: fails on its own) |

**What the Entra app registration needs:**
- **Platform: Mobile and desktop applications** (public client). Redirect URI
  `http://localhost` (loopback; Mailspring uses `http://localhost:12141/desktop`). The engine
  never sends a client secret, so a Web or confidential app fails to refresh (AADSTS7000218).
- **Supported account types:** single tenant is fine. Spawn the engine with
  `MS_OAUTH_TOKEN_URL=https://login.microsoftonline.com/<tenant-id>/oauth2/v2.0/token` (the
  whole URL is used as-is), because `/common` is the default and single-tenant apps reject it
  with AADSTS50194 (`invalid_request`). The engine does **not** abort on that: it retries
  every 120 s forever without a `ProcessState` delta (engine-protocol §1.5), so a missing
  variable looks like a healthy process that never syncs. Use the tenant URLs for authorize
  and token during onboarding too.
- **Delegated permissions:**
  - Office 365 Exchange Online: `IMAP.AccessAsUser.All`, `SMTP.Send`.
  - Microsoft Graph: `offline_access`, `openid`, `email`, `profile`, `User.Read`,
    `Mail.ReadWrite`, `Mail.Send`.
  - Optional: `Calendars.ReadWrite`, `Calendars.ReadWrite.Shared`, `Contacts.ReadWrite`.
  - Grant **admin consent** if the tenant blocks user consent.
- **Mailbox:** IMAP must be enabled (`Set-CASMailbox -ImapEnabled $true`). SMTP AUTH may stay
  disabled at tenant or mailbox level: `SMTP.Send` only has to be *consented* so the Mail token
  can be issued. This needs a runtime check (below).

**What the account JSON must carry:** `provider:"office365"`, `refresh_client_id` = Entra
client id, `refresh_token`, `graph_send:true` (set only if the granted `scope` contains
`Mail.Send` and `Mail.ReadWrite`, as in `grantsGraphSend`,
`A:internal_packages/onboarding/lib/onboarding-helpers.ts:398-411`), and IMAP
`outlook.office365.com:993 SSL / TLS`. SMTP `smtp.office365.com:587 STARTTLS` is still
required by `Account::valid()`. Example: engine-protocol §2.3.

**Runtime confirmation: pending (owner, `docs/m0-runbook.md`).** This needs the real M365
tenant and Peregrine's Entra app; the Dovecot runs cannot exercise it. Three things to confirm:
1. The Mail-audience refresh succeeds with SMTP AUTH disabled on the mailbox (consent present).
2. A `graph_send` send succeeds and the Sent copy appears exactly once.
3. Optional: what happens if `SMTP.Send` consent is missing. Expected from source: Entra
   answers the Mail refresh with HTTP 400 `invalid_grant` (AADSTS65001), which
   `ValidateRequestResp` makes non-retryable, so the process aborts with
   `Invalid Response Code: 400 ... invalid_grant` in stderr (not `invalid-xoauth2-resp`).
   Decision 9 avoids the case by always consenting `SMTP.Send`. If a tenant ever refuses it,
   the fix is a one-line patch to `MakeOAuthRefreshRequest` (`NetworkRequestUtils.cpp:228`)
   that drops `SMTP.Send` from the Mail scope when `graph_send` is set.

---

## d. Engine version pinning

- The Mailspring app pins the engine as a git submodule (`A:../.gitmodules` → `mailsync`,
  `https://github.com/Foundry376/Mailspring-Sync.git`). For `app/package.json` version 2.0.0
  (commit `aefbe60`, 2026-11-30), the submodule is
  **`beea1dba87d8a8cf82e1d34e06e4f19a75df0b50`** (2026-11-12). Run
  `git -C third_party/Mailspring ls-tree HEAD mailsync` to check.
- Builds download a prebuilt binary keyed by the submodule hash, from
  `https://mailspring-builds.s3.amazonaws.com/mailsync/<hash8>/<platform>/mailsync.tar.gz`
  (`A:../scripts/postinstall.js:66-70`). Peregrine builds from source instead.
- `e735c44` (engine HEAD, 2026-11-26) is a descendant of `beea1db` with 15 commits:
  - crash and robustness fixes: `13fc8ce` non-UTF-8 server responses no longer abort; `2399b4b`
    unsaved-changes counter can't go negative; `c11ac48`/`75cf4a7` STATUS before IDLE; header
    insert throttling;
  - `854270d`: deleting a folder deletes its subfolders;
  - DAV and contact fixes. `dba9d81` keeps calendar sync running when contact sync fails, which
    matters for Gmail without the contacts scope.

  There are **no changes** to the schema (`CURRENT_VERSION` is 17 in both), the stdin commands,
  the delta format or the task data keys. `git diff --stat beea1db e735c44 -- MailSync`
  touches 9 files: `DAVWorker.cpp`, `DAVWorker.hpp`, `DavXML.cpp`, `NetworkRequestUtils.cpp`,
  `NetworkRequestUtils.hpp`, `SyncException.cpp`, `SyncWorker.cpp`, `TaskProcessor.cpp` and
  `main.cpp` (engine-protocol §0).
- Patches 0001 and 0002 touch some of those files, but all three Peregrine patches apply
  cleanly to `e735c44` (`git apply --check`, done read-only).

**Decision for M0** (Decision 1): the pin is **`beea1db`** (`scripts/fetch-engine.sh`). It is
exactly what Mailspring 2.0.0 ships, it is built and verified, and every engine-protocol
citation refers to it.

**Bump to `e735c44`** (or later) as the first M1 task. **Done 2 Dec 2026** (engine-build §1).
- It has the same protocol as the 2.0.0 app, with only fixes on top.
- `dba9d81` and `13fc8ce` remove two ways the calContacts thread or the whole process can die.
- It was thought to fix the harness failure `search-remote-noop-refused` at `beea1db`; it does
  not (an unpatched `e735c44` build fails it too, engine-build §8).
- The patches already apply cleanly to it.
- Only the §0 differences in engine-protocol.md would change, along with line numbers.

For any pin:
- pin by full SHA in `scripts/fetch-engine.sh`;
- record the SHA and `PRAGMA user_version` in contract-test fixtures;
- update engine-protocol.md together with any pin bump;
- re-run the recorded-session contract tests (PRD §12).

**Runtime confirmation: done.**
- `scripts/build-engine.sh` builds `beea1db` + patches for arm64 with stock Xcode 27.2, in about
  55 s (`docs/engine-build.md` §1-§3). Every patch was `git apply --check`ed.
- `--mode migrate` is the build smoke test.
- `tests/fixtures/engine/schema.sql`, the schema after migrate at the pin, is identical to the
  reconstruction in engine-protocol §5: 88 `sqlite_master` entries, with the same SQL for every
  table and index (compared during M0).

---

## e. Body download window

- **Where:** `SyncWorker::maxAgeForBodySync`, `E:MailSync/SyncWorker.cpp:1565-1567`:
  `return 24 * 60 * 60 * 30 * 3; // three months TODO pref!`
- **Used by:**
  - `syncMessageBodies`, the background prefetch. It takes up to 30 messages per folder per
    pass, newest first, plus drafts of any age (`SyncWorker.cpp:1626-1680`).
  - `countBodiesNeeded`, the progress counters (`1607-1621`).
  - `cleanMessageCache`, which **deletes** bodies (and their attachment files) for messages
    older than the window whose body was fetched more than 14 days ago (`1514-1560`).

  Spam and Trash are never prefetched (`shouldCacheBodiesInFolder`, `1569-1575`).
- **Override:** there is none. The function ignores its argument and reads no setting or env var.
- `need-bodies` fetches any message on demand regardless of age. Bodies are then stored, but
  without the patch they are purged again once they are 14 days old.
- **Patch:** `patches/engine/0002-body-sync-window-env.patch` replaces the body of
  `maxAgeForBodySync` with a value read once from the env var `BODY_SYNC_MAX_AGE_DAYS`:

  | Value | Effect |
  |---|---|
  | unset or invalid | 90 days (upstream behaviour) |
  | `N` | N days |
  | `all` | No window: every body outside Spam and Trash is prefetched and nothing is purged. Prefetch uses a bounded per-folder backlog walk, because the stock query relies on the date bound and would otherwise re-scan the whole account for every folder on every pass. |

  The PRD decision "Offline history: everything, with full bodies" (§14) means Peregrine
  spawns with `BODY_SYNC_MAX_AGE_DAYS=all` (Decision 4). Spam and Trash bodies still come only
  from `need-bodies`.
- **Expect:**
  - The first full sync is slow. Prefetch takes 30 messages per folder per background pass
    plus Inbox bodies on the foreground connection, so a large mailbox takes hours.
  - Several GB of disk, including attachments, which are written to `files/` on every body fetch.
  - Search improves over time, as `ThreadSearch.body` fills in for each fetched body.
  - Folder `bodiesPresent/bodiesWanted` progress can stay below 100% (failed fetches stay
    "wanted") or exceed it; clamp it in the UI.

**Runtime confirmation: done on Dovecot** (`docs/engine-build.md` §6, the `bodies_after_sync`
field of the summaries).
- **Unpatched:** after the initial sync, the 403-day and 203-day old messages had
  `has_body: false`. They were fetched only on `need-bodies`.
- **Patched, `BODY_SYNC_MAX_AGE_DAYS=all`:** all 14 messages, the old ones included, had bodies
  after the background pass, with no `need-bodies` sent.

**Still pending:** time and disk for a full sync of the real mailboxes.

---

## f. Other findings that affect M1

1. **One database for all accounts.** Every account process writes
   `$CONFIG_DIR_PATH/edgehill.db` (`MailStore.cpp:93`). Peregrine reads that single file
   read-only. Run `--mode migrate` once per app launch, before starting any sync process, and
   never on a per-account restart (it can run FTS optimize + VACUUM under live writers); `sync`,
   `reset` and `test` never migrate. A fresh DB has no tables until then. `--mode reset` deletes
   one account's rows and must run only while that account's process is stopped.
2. **Drafts are local only** (confirmed by both verifiers). `SyncbackDraftTask`'s remote phase
   is a no-op (`TaskProcessor.cpp:928-929`) and no setting enables an upload, so drafts written
   here never reach the server's Drafts folder or the phone. The local placement goes to the
   Drafts **Folder**, or All Mail: on Gmail always All Mail, because `draftsFolder()` ignores
   Labels, so Drafts views must come from `Message.draft = 1`. Server drafts from other clients
   are synced down; editing them stays local, while `DestroyDraftTask` and `SendDraftTask` do
   delete their server copies. CMP-7 therefore needs an engine patch (Decision 5). Building
   replies, quoting, the From address and signatures are all client work (engine-protocol §7).
3. **The engine creates `<container>/Snoozed` on the server**, and the container where needed,
   on **every** folder pass in which no folder has role `snoozed`, so a deleted folder comes
   back (`SyncWorker.cpp:904-947`, called from `SyncWorker.cpp:425` and `main.cpp:275`). On
   Gmail it is a nested label. `container_folder` sets the parent (default `Mailspring`); the
   leaf is always `Snoozed`. Only `create_helper_folders:false` stops it, which also disables
   snooze. For SNZ-2 this is useful: the folder gets role `snoozed`, and snooze is just a move
   or label change (engine-protocol §6). **Decided** (Decision 7): `container_folder:"Peregrine"`
   → `Peregrine/Snoozed`, found by role. Any server folder under `Mailspring/`, `[Mailspring]/`
   or the container gets its last path component as its role (`MailUtils.cpp:468-487`), so a
   previous Mailspring install's `Mailspring/Snoozed` is used instead if present.
4. **Snooze, follow-up and send-later.** The engine's local metadata-expiration mechanism works
   with a null identity, but the PRD stores this state in Peregrine's app DB. Either way:
   - **SNZ-4** (a new reply brings the thread back) is client work: watch new `Message` persist
     deltas for snoozed threads. On Gmail, a new reply also gets the Inbox label, so the thread
     shows in both views until it is unsnoozed.
   - **SNZ-5** (follow-up if no reply) is client work: watch for a newer received message in
     the thread.
   - **SND-1..5** (undo send, send later) are held app-side and only queued to the engine at
     send time (Decision 6).
5. **A crash during a send looks like success.** `SendDraftTask` sets and saves
   `_performRemoteRan` before it loads the draft or connects (`TaskProcessor.cpp:2560-2567`).
   On restart `cleanupTasksAfterLaunch` deletes only `local` tasks, so the `remote` task re-runs,
   returns at once and is marked `complete` **with no error**, whether or not the server got
   the message. The engine is at-most-once and never re-sends; a client re-queue is the only
   way to duplicate (apart from a narrow power-loss case, WAL `synchronous=NORMAL`). Not
   finding the message in Sent is not proof it wasn't sent: Graph sends and providers like
   iCloud/Fastmail rely on the engine's own APPEND, which a crash can skip. So Peregrine keeps
   its own outbox state keyed by task `id` + `headerMessageId`, never auto-requeues, confirms
   via Sent, and shows "may not have been sent" with a user-initiated re-send otherwise
   (engine-protocol §3.5; Decision 6).
6. **Connection failures don't end the process.** The engine retries every 120 s and emits
   `ProcessState{connectionError}`. Login failures are retried after 30 s and 120 s before the
   process aborts (≈2.5 min). Fatal errors end it by SIGABRT, never with an exit code, and the
   reason is in stderr. Some token-endpoint errors (e.g. AADSTS50194 from a missing
   `MS_OAUTH_TOKEN_URL`) neither abort nor emit `ProcessState`: they loop silently, so the
   supervisor needs a "no progress" health check. Certificate/TLS failures (captive portals)
   abort. Details in engine-protocol §1.5. PRD §7.2 should be corrected (Decision 8).
7. **Delta ordering.** One flush writes model classes in alphabetical order, not in the order
   they happened, and coalesces repeated saves (`DeltaStream.hpp:54`, `DeltaStream.cpp:69-99`).
   The reconciler must apply each line idempotently and treat the `Task` delta as the signal,
   not rely on Message-before-Thread ordering.
8. **Some malformed stdin aborts the engine.** Non-JSON lines, non-objects and unknown types
   are ignored silently (no error, no ack). A known command with a missing or wrongly typed
   envelope field aborts the whole process: non-string `type`, `cancel-task` without a string
   `taskId`, `need-bodies` with a non-string id, `queue-task` without a `task` object or whose
   task lacks string `__cls`, `id`, `aid` or `status` (`main.cpp:1001-1055`, `1112-1115`;
   `TaskProcessor.cpp:777-783`). Errors inside a valid task payload are contained as a task
   error. Build packets from typed structs and contract-test each case (engine-protocol §3.1).
9. **Secrets on stdout.** `ProcessAccountSecretsUpdated` contains the new refresh token (and the
   whole account JSON, passwords included) in plain text. It is emitted in every mode that
   refreshes, `--mode test` included, and is the only copy. Microsoft rotates often and per
   audience, so expect several an hour. Store it at once, scrub it from logs, and never record
   it raw in fixtures.
10. **The calendar and contacts thread always runs.** It starts 15 s after launch, does calendar
    every 15 min and contacts every 75 min. Gmail uses CalDAV and the People API; Microsoft
    uses Graph (`main.cpp:341-417`, `1369-1382`). There is no setting to turn it off.
    - Without the `calendar`/`contacts` (Google) or `Calendars.*`/`Contacts.*` (Graph) scopes,
      it logs failures and stops itself ("Stopping sync - unable to authenticate"). It never
      affects mail, as shown by `E:test/scenarios/graph-calendars-not-consented.yaml` and
      `graph-contacts-not-consented.yaml`.
    - At `beea1db`, a Gmail People API 403 also stops calendar sync for the session. Fixed by
      `dba9d81` at `e735c44`.
    - **Recommendation for v1:** don't request calendar or contacts scopes, and accept the log
      noise. An optional small patch could skip `calContactsThread` when an env var such as
      `DISABLE_CAL_CONTACTS=1` is set (`main.cpp:1369-1382`).
    - Contacts for autocomplete come from mail regardless (`Contact.source='mail'`, scored from
      From, To and Cc; `MailProcessor.cpp:843-900`). Those updates emit **no deltas**: query the DB.
11. **The engine's own polling.**
    - The foreground connection IDLEs on Inbox. On Gmail that is **All Mail**, because Inbox is
      a Label, not a Folder (`SyncWorker.cpp:236-245`).
    - Other folders are picked up by background passes every 120 s: a shallow scan every 2 min
      and a deep scan every 10 min (`SyncWorker.cpp:30-36`; `main.cpp:320`). On M365, mail that
      server-side rules file into subfolders therefore appears in up to about 2 minutes.
    - Send `wake-workers` on resume, on network change and on user "sync now". Don't add
      Peregrine-side polling.
    - The foreground worker (which runs task remote phases and `need-bodies`) starts only after
      the first full folder-list pass, on every launch. Until then tasks wait in `remote` state
      and `need-bodies` requests are **discarded**, so Peregrine keeps a pending-bodies set and
      re-sends it (engine-protocol §3.2).
12. **Binary-name check.** Release builds exit 2 silently unless argv[0] contains "mailspring"
    (`main.cpp:1187-1195`). Patch 0003 removes the check (Decision 2). `argv[0]` is still used to
    find `icu-tzdata/`, so spawn the engine by absolute path.
13. **Mailspring branding in traffic.**
    - Outgoing mail carries `X-Mailer: Mailspring` (mailcore's `setUserAgent`; `TaskProcessor.cpp:2624`, `3644`).
    - The IMAP ID "Mailspring" is only sent to Coremail servers (`MailUtils.cpp:1031-1039`).
    - Message-IDs come from the client. Mailspring uses `@getmailspring.com`
      (`A:src/flux/stores/draft-factory.ts:66`), but Peregrine picks its own domain.

    The X-Mailer is cosmetic. **Done:** patch 0006 (2 Dec 2026) makes it `Peregrine`,
    configurable with `X_MAILER` (engine-build §4).
14. **Schema quirks.**
    - Threads have no snippet: use the newest message's `data.snippet`.
    - The `Thread.snippet`, `Thread.participants`, `Message.gThrId` and
      `Message.replyToHeaderMessageId` columns are always NULL.
    - Timestamps are unix seconds.
    - `Thread.unread` and `Thread.starred` are counts.
    - Deletion stubs (`id LIKE 'deleted-%'`) must be filtered out.
    - `MessageBody.value IS NULL` is a fetch placeholder (engine-protocol §5).
15. **Thread lists.** They come from the `ThreadCategory` join table, keyed by folder or label
    id. On Gmail, Inbox, Sent, Drafts and user labels are `Label` rows. Only All Mail, Spam
    and Trash are `Folder` rows. Archive differs by provider: remove the inbox label on Gmail,
    move to the `archive` folder on M365 (engine-protocol §6).
16. **`--mode test` output.** It contains log lines before the JSON result. Parse the last line
    of stdout that starts with `{` (`A:src/mailsync-process.ts:93-115`).
17. **Startup delays.**
    - Background sync starts 0-4 s after launch, depending on the first character of the
      account id (`Models/Account.cpp:33-40`). Peregrine's patch 0010 makes it 0 (no delay).
    - Calendar and contacts start after 15 s, metadata expiration after 15 s.

    Expect "New mail appears within seconds" (M1) only once the initial folder pass is done.
    On a large Gmail account the first pass walks All Mail in chunks, and headers for the whole
    history are fetched over hours (`SyncWorker.cpp:572-609`).

**Runtime evidence so far** (Dovecot, `docs/engine-build.md` §6):
- idle RSS is about 11-15 MB per process;
- the calContacts thread logs and backs off without affecting mail when discovery fails (item 10);
- the process survived 150 s idle with no busy-looping.

The harness account sets `create_helper_folders:false`, so item 3 was not exercised.

**Runtime confirmation: pending (owner, `docs/m0-runbook.md`)** against the real accounts:
- the `Peregrine/Snoozed` folder or label is created on both servers (item 3);
- IDLE latency for new Inbox mail on Gmail (All Mail IDLE) and M365 (item 11);
- calendar and contacts failures without those scopes are non-fatal (item 10);
- time and disk for the first full sync with `BODY_SYNC_MAX_AGE_DAYS=all`.

---

## OAuth: endpoints and scopes Mailspring uses (match these in onboarding)

### Google (`A:internal_packages/onboarding/lib/onboarding-constants.ts:5-36`, `onboarding-helpers.ts:326-369`, `520-532`)

| Step | Value |
|---|---|
| Authorize | `https://accounts.google.com/o/oauth2/auth`, with `response_type=code`, `access_type=offline`, `prompt=select_account consent`, PKCE `S256`, `state`, and `redirect_uri=http://127.0.0.1:12141` (loopback) |
| Scopes | `https://mail.google.com/` (IMAP/SMTP XOAUTH2), `https://www.googleapis.com/auth/userinfo.email`, `https://www.googleapis.com/auth/userinfo.profile`, `https://www.googleapis.com/auth/contacts`, `https://www.googleapis.com/auth/calendar` |
| Code exchange | `POST https://www.googleapis.com/oauth2/v4/token` with `code`, `client_id`, `client_secret`, `redirect_uri`, `code_verifier`, `grant_type=authorization_code` |
| Profile | `GET https://www.googleapis.com/oauth2/v1/userinfo?alt=json` (Bearer) → `email`, `name` |
| Account | `provider:"gmail"`, `settings.refresh_client_id` = client id, `settings.refresh_token`, `imap.gmail.com:993 SSL / TLS`, `smtp.gmail.com:587 STARTTLS` |
| Engine refresh | `POST https://www.googleapis.com/oauth2/v4/token` (client secret from `GMAIL_CLIENT_SECRET` when the id matches) |

**Peregrine:**
- Use its own "Desktop app" OAuth client.
- Scopes: the minimum is `https://mail.google.com/` + `openid email profile`. Add `contacts` and
  `calendar` only if wanted (see f.10).
- For Google Workspace, set the consent screen to **Internal**. The `mail.google.com` scope is
  restricted, and an External app in Testing mode has its refresh tokens expire after 7 days.
- Pass the client id and secret to the engine through `GMAIL_CLIENT_ID`/`GMAIL_CLIENT_SECRET`.
- Never reuse Mailspring's client id or secret.

### Microsoft (`onboarding-constants.ts:38-65`, `onboarding-helpers.ts:374-511`, `534-547`)

| Step | Value |
|---|---|
| Authorize | `https://login.microsoftonline.com/common/oauth2/v2.0/authorize`, with `response_type=code`, `response_mode=query`, `prompt=select_account`, PKCE `S256`, `state`, and `redirect_uri=http://localhost:12141/desktop` |
| Scopes (authorize) | `openid email profile user.read offline_access Contacts.ReadWrite Contacts.ReadWrite.Shared Calendars.ReadWrite Calendars.ReadWrite.Shared https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send`, plus `Mail.ReadWrite Mail.Send` (graph send) |
| Code exchange | `POST https://login.microsoftonline.com/common/oauth2/v2.0/token` with `code`, `client_id`, `code_verifier`, `grant_type=authorization_code`, `redirect_uri`, and `scope` = the same list **minus the `outlook.office.com` scopes**, so the access token is a Graph token for `/me`. No client secret. |
| Profile | `GET https://graph.microsoft.com/v1.0/me` → `mail`, `userPrincipalName` or `id_token` claims; `displayName` |
| Account | `provider:"office365"`, `refresh_client_id`, `refresh_token`, `graph_send: grantsGraphSend(scope)`, `outlook.office365.com:993 SSL / TLS`, `smtp.office365.com:587 STARTTLS` |
| Engine refresh | `POST $MS_OAUTH_TOKEN_URL` (default `/common`) with per-audience scopes (see c) |

**Peregrine:**
- Use its own Entra public-client app, and use the **tenant** endpoints
  (`https://login.microsoftonline.com/<tenant>/oauth2/v2.0/{authorize,token}`) both in
  onboarding and in `MS_OAUTH_TOKEN_URL`.
- Request `offline_access`, `IMAP.AccessAsUser.All` and **`SMTP.Send`** (required even with
  `graph_send`, Decision 9) plus `Mail.ReadWrite Mail.Send`. Calendar and contact scopes are
  optional.
- Treat `offline_access` as required.

`tools/m0/m0common.py` follows these conventions (tenant authority, `MS_OAUTH_TOKEN_URL`,
`IDENTITY_SERVER=disabled` with patch 0001, `container_folder:"Peregrine"`).
