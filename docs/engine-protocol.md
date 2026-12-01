# Mailspring-Sync engine protocol (wire contract for Peregrine)

Status: M0 draft, written from source. Not yet checked against a live sync of the owner's mailboxes.
Companion: `/workspace/docs/m0-spike.md` (M0 report). PRD reference: section 7.2 (`prd.md`).

## Conventions

- Citations are `file:line`. Engine paths are relative to `MailSync/` in the engine checkout (`engine-src/MailSync/`) unless stated otherwise. App paths are relative to the app checkout root (`app-src/`), so `app/src/...` means `app-src/app/src/...`.
- Items marked **UNVERIFIED** could not be confirmed from source or from a run in this environment.
- Items marked **LIVE** were observed by running the engine binary built in this environment (Linux x86_64). Nothing else was run live.
- The app-side spawn code lives at `app/src/mailsync-process.ts` (not under `flux/`). The bridge is at `app/src/flux/mailsync-bridge.ts`.

## 0. Scope and pinned upstream version

| Item | Value |
|---|---|
| Engine repository | Mailspring-Sync (`https://github.com/Foundry376/Mailspring-Sync`, GPLv3) |
| Engine commit read and built | `e735c44bc1e92325aed8d54f77a86f0274460048` (`git -C engine-src rev-parse HEAD`) |
| Engine commit date and subject | 2026-11-26, "Skip DAV discovery when the guessed root answers with a redirect (#207)" |
| Engine tags | None. `git describe --tags --always` returns the short hash only. No release tag is present in this checkout. |
| Engine working tree | Clean at the time of reading (`git status --short` empty) |
| App checkout read for client behaviour | `aefbe602e25d3493f4d3d72614d80c8db3b19395`, dated 2026-11-30 |
| App CHANGELOG top entry | `1.26.2 (10/22/2026)` (`app-src/CHANGELOG.md:3`). No 2.0 section was found. |

Recommendation: pin the engine to `e735c44bc1e92325aed8d54f77a86f0274460048` for M0 and record it in Peregrine's build config. The PRD (section 13) asks to pin an exact engine version. Whether that pin should be a later release is a decision for the owner. The "Mailspring 2.0 rc1" line named in the PRD is UNVERIFIED from these checkouts (see `m0-spike.md`).

Scope of this document: the stdin control messages, the task types, the task lifecycle, the stdout change stream, the SQLite schema the app reads, the read-only access rules, token handling, the body window and known gaps. It does not describe the IMAP/SMTP wire protocol.

## 1. Launch and process model

### 1.1 One process per account

- The app keeps one client per account, keyed by account id (`app/src/flux/mailsync-bridge.ts:141`, `:381-382`). `ensureClients` launches a process for each account with no client and kills clients whose account was deleted (`app/src/flux/mailsync-bridge.ts:207-227`).
- The engine reads exactly one account JSON per process (`MailSync/main.cpp:1263-1279`). Each process runs several threads (sync worker, calendar and contacts, metadata, metadata expiration, and the stdin loop on the main thread) (`main.cpp:1376-1414`).
- All processes share one SQLite file (section 5). Each process is a read-write writer to it, coordinated by `BEGIN IMMEDIATE` and a 60-second busy timeout (`MailSync/MailStore.cpp:95`, `:107`).
- Peregrine's Rust core should follow the same model: one supervised child per account. Engine-side retry and back-off are in section 3.4. The app-side restart behaviour is at `app/src/flux/mailsync-bridge.ts:402-410` (SIGTERM exits are not recorded as crashes; other exits go to the crash tracker). The supervisor restart policy Peregrine needs is a **gap**: it is not specified here.

### 1.2 Executable path guard (LIVE)

In non-DEBUG builds the engine exits with code 2 unless the lowercased executable path contains the string `mailspring` (`MailSync/main.cpp:1204-1211`).

- LIVE: `./mailsync --help` run from a directory without `mailspring` in its path returned exit 2 and printed nothing.
- LIVE: the same binary copied to a path containing `mailspring-bin/` printed the usage text and exited 0.

Peregrine must place the engine binary at a path that contains `mailspring`, or carry a patch. This is a build and packaging constraint, not a protocol feature.

### 1.3 Command line

Source: `MailSync/main.cpp:152-161` (option table), parsed at `main.cpp:1222-1230`. Usage text as printed by the binary (LIVE):

```
USAGE: CONFIG_DIR_PATH=/path IDENTITY_SERVER=https://id.getmailspring.com
mailsync [options]
  --help          Print usage and exit.
  --identity, -i  Required: Mailspring Identity JSON with credentials.
  --account, -a   Required: Account JSON with credentials.
  --mode, -m      Required: sync, test, reset, calendar, migrate, or install-check.
  --orphan, -o    Optional: allow the process to run without a parent bound to stdin.
  --verbose, -v   Optional: log all IMAP and SMTP traffic for debugging purposes.
```

- The usage text says `--identity` and `--account` are required. The code does not enforce this. `--identity` is read from stdin line 2 if the flag is absent (`main.cpp:1295-1302`). `--account` is read from stdin line 1 if absent (`main.cpp:1263-1270`). The string `null` is accepted as the identity (`main.cpp:1304-1306`). See `identity.md`.
- Modes handled in code: `migrate` (`main.cpp:1250`), `install-check` (`:1257`), `reset` (`:1288`), `test` (`:1373`), `sync` (`:1376`).
- `calendar` is listed in the usage text but has no code path. An unrecognised mode reads stdin and returns 0 silently (`main.cpp:1418`).
- Unknown options are ignored. `parse.error()` is set only for `ARG_ILLEGAL` (`MailSync/optionparser.h:1268-1282`).
- The app passes `--info <email>`. The engine has no such option and ignores the value (`app/src/mailsync-process.ts:227-229`).

### 1.4 Environment variables

Complete list of variables read (`getEnvUTF8` / `getenv`):

| Variable | Read at | Required | Purpose |
|---|---|---|---|
| `CONFIG_DIR_PATH` | `main.cpp:1234`, `MailStore.cpp:94`, `MailUtils.cpp:543` | Yes. Missing value prints usage and exits 1 (`main.cpp:1237-1241`). | Config and data root. Holds the database, logs and `files/`. |
| `IDENTITY_SERVER` | `main.cpp:1235`, `NetworkRequestUtils.cpp:684` | Yes, must be non-empty (`main.cpp:1237`). Any value works. | Base URL for identity, metadata and DAV-host calls. |
| `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET` | `NetworkRequestUtils.cpp:232-233` | Needed only for the built-in Gmail client | OAuth client for Gmail token refresh. |
| `SASL_PATH` | `main.cpp:581`, `:799` | No | SASL plugin directory (diagnostics). |
| `ICU_TIMEZONE_FILES_DIR` | `main.cpp:1173` | No | Overrides the ICU zone-file directory. |
| `MS_OAUTH_TOKEN_URL`, `MS_GRAPH_URL` | `NetworkRequestUtils.cpp:200`, `:376` | No | Test overrides for Microsoft endpoints. |
| `ORPHAN_SWEEP_MAX_WAIT` | `SyncWorker.cpp:66` | No | Orphan-sweep floor, seconds. |
| `CALENDAR_SYNC_NOW` | `Models/Event.cpp:52-53` | No | Test harness pins "now" for the calendar window. |
| `WORKER_STATE_EVENTS=1` | `DeltaStream.cpp:247-263` | No | Emits `worker-state` lines on stdout (test only). |

The engine reads no config file.

### 1.5 Files under CONFIG_DIR_PATH (LIVE where marked)

- `edgehill.db` (plus `-wal` and `-shm`) (`MailStore.cpp:94`, `:114`). LIVE: created by `--mode migrate`.
- `mailsync-<accountId>.log` in sync mode without `--orphan`, rotating at 5 MiB, 3 files (`main.cpp:1323`, `:1335`, `:1337`).
- `files/` for attachments and message files (`MailUtils.cpp:542-546`).
- SQLite temp files go to `CONFIG_DIR_PATH` (`main.cpp:1245`).
- Task-supplied output paths (`GetMessageRFC2822Task.filepath`, `GetManyRFC2822Task.outputDir`) are written as given. No validation was seen (`TaskProcessor.cpp:3130-3131`, `:3240-3242`). **UNVERIFIED** beyond the lines read.

### 1.6 Startup sequence (`MailSync/main.cpp`)

1. `SIGPIPE` ignored (`:1193`). Path guard (`:1204-1211`). Option parse (`:1222-1230`). Env check (`:1234-1241`).
2. `--mode migrate` returns here, before any stdin read (`:1250-1254`). LIVE: migrate prints `Running Setup` and `{"error":null}` and exits 0.
3. `--mode install-check` (`:1257`). This contacts the identity host and is not run in M0.
4. Account from argv or stdin line 1 (`:1263-1279`). `Account::valid()` (`:1282-1286`).
5. `--mode reset` returns here, before identity is read (`:1288-1292`).
6. Identity from argv or stdin line 2 (`:1295-1303`). `"null"` clears the global identity (`:1305-1306`). Validity check (`:1316-1321`).
7. Logger (`:1323-1361`). `MailUtils::setBaseIDVersion` (`:1364`). curl init (`:1370`).
8. `--mode test` (`:1373`), or `--mode sync` (`:1376-1415`). In sync mode the engine starts the background sync worker, calendar and contacts worker, metadata and metadata-expiration threads, then `runListenOnMainThread` (`:1412`). The foreground IDLE thread starts after the first background pass (`main.cpp:281-287`).

### 1.7 Exit codes

| Code | Meaning | Source |
|---|---|---|
| 0 | Success | |
| 1 | Handled failure: bad JSON, missing env, test failure | `main.cpp:1237-1241` |
| 2 | Executable path guard | `main.cpp:1210` |
| 141 | Stdin has been closed (EOF) for more than 30 seconds | `main.cpp:1009-1012` |
| abort | Non-`SyncException` exception, non-retryable `SyncException` in the fg or bg loops, or any exception escaping a stdin command | `main.cpp:233-235`, `:243-246`, `:307-309`, `:315-318`, `:1129-1131` |

There is no shutdown message. Shutdown is stdin EOF, which takes 30 seconds to become an exit (141), or a SIGTERM from the supervisor (the app uses SIGTERM via `kill()`, `app/src/mailsync-process.ts`, `kill` method).

## 2. Stdin contract

### 2.1 Startup input

When the account and identity are not passed as flags, the engine prints a prompt and reads one line each (`MailSync/main.cpp:1269-1270`, `:1301-1302`):

```
Waiting for Account JSON:
<account JSON line>
Waiting for Identity JSON:
<identity JSON line or the literal null>
```

The app does not pass the account on argv. It writes the two lines to stdin after the first chunk of stdout arrives (`app/src/mailsync-process.ts`, `stdout.once('data')` block around line 243). The engine must print something to stdout before the app writes. Peregrine must preserve this order, or pass the account and identity as flags. Passing them as flags exposes secrets in the process list, so the stdin route is preferred.

The app writes `JSON.stringify(account) + "\n" + JSON.stringify(identity) + "\n"`. The identity is `null` when logged out (`app/src/mailsync-process.ts`, the same block).

### 2.2 Framing

- Newline-delimited. `DeltaStream::waitForJSON` does `getline`, then `json::parse`. Blank lines, parse errors and any exception return `{}` and the line is dropped silently (`MailSync/DeltaStream.cpp:119-135`).
- Non-object JSON is also ignored: `type` becomes `""` and matches no branch (`main.cpp:1018`, `:1126`).
- Every command is an object with a `type` string. A bare task object is ignored. Tasks must be wrapped in `{"type":"queue-task","task":{...}}` (`main.cpp:1021-1022`).

### 2.3 Account JSON

Presence is checked by `Account::valid()` (`MailSync/Models/Account.cpp:43-48`, call at `main.cpp:1282-1286`). It does not check value types, and it does not check `emailAddress`:

| Key | Requirement |
|---|---|
| `id` | Required (presence only) |
| `settings` | Required, object |
| `provider` | Required (presence only) |
| `emailAddress` | Not checked by `valid()`. Read unchecked at `Account.cpp:78`. |
| `settings.refresh_token` **or** `settings.imap_password` | One required |
| `settings.refresh_token` **or** `settings.smtp_password` | One required |
| `settings.imap_port`, `imap_host`, `imap_username` | Required |
| `settings.smtp_port`, `smtp_host` | Required |
| `settings.imap_allow_insecure_ssl` | Required, boolean |

Settings used elsewhere:

- `refresh_client_id` (read by `Account::refreshClientId`, `MailSync/Models/Account.cpp:91-98`). **The app sets this** (`app/internal_packages/onboarding/lib/onboarding-helpers.ts:356` for Gmail with `GMAIL_CLIENT_ID`, `:491` for Microsoft with `O365_CLIENT_ID`). It is missing from the app's settings type list (`app/src/flux/models/account.ts:96-119`), so that list is incomplete. Peregrine's account JSON must include `refresh_client_id` for OAuth accounts. Without it the engine cannot refresh the token (`XOAuth2TokenManager.cpp:121-124`).
- `graph_send` (Microsoft only): when true, mail is sent through Microsoft Graph rather than SMTP (`MailSync/Models/Account.cpp:182-188`).
- `imap_certificate_sha256`, `smtp_certificate_sha256`: optional pins.
- `container_folder`, `imap_security` (`'SSL / TLS' | 'STARTTLS' | 'none'`), `smtp_security`, `imap_allow_insecure_ssl`, `smtp_allow_insecure_ssl` are set by the app (`app/src/flux/models/account.ts:96-119`).

### 2.4 Identity JSON

Required: `emailAddress` and `token` (`MailSync/Models/Identity.cpp:40-45`). `createdAt` is read for the message-ID scheme (`Identity.cpp:47-55`, `main.cpp:1363`). The literal `null` clears the identity (`main.cpp:1305-1306`). With no identity the engine uses scheme 1 (`MailUtils.cpp:717-723`). Identity objects are never stored in SQLite (`Models/Identity.cpp:71-89`). Peregrine can run with `--identity null` (see `identity.md`).

### 2.5 Command table

Dispatch is at `MailSync/main.cpp:1016-1130`. Nothing else is accepted.

| `type` | Payload | Required fields | Handler | Behaviour |
|---|---|---|---|---|
| `queue-task` | `task`: object (section 3) | `task` | `main.cpp:1021-1041` | Forces `task.v = 0` (`:1022`). Runs `performLocal` synchronously on the main thread (`:1024`). Schedules a foreground wake 300 ms later (`:1032-1040`). |
| `cancel-task` | `taskId`: string | `taskId` | `main.cpp:1044-1048` | Sets `should_cancel` on the task row (`TaskProcessor.cpp:1030-1040`). Takes effect only if the remote phase has not started, or when the task polls it. |
| `wake-workers` | none | none | `main.cpp:1050-1064` | Marks all workers for a full pass, wakes them and interrupts foreground IDLE. The app sends it via `sendSyncMailNow` (`app/src/flux/mailsync-bridge.ts:265-269`). Callers: `app/src/flux/stores/online-status-store.ts:80`, `app/src/window-event-handler.ts:88`, `app/internal_packages/notifications/lib/items/offline-notification.tsx:42`, `app/internal_packages/preferences/lib/tabs/preferences-account-details.tsx:337`. A system-resume trigger is UNVERIFIED. |
| `need-bodies` | `ids`: array of string | `ids` | `main.cpp:1066-1074` | Queues message bodies for the foreground worker (`SyncWorker::idleQueueBodiesToSync`, `SyncWorker.cpp:115-120`). Used to fetch bodies outside the window on demand. |
| `sync-calendar` | none | none | `main.cpp:1076-1103` | One calendar pass on its own thread, coalesced. Calendars only; contacts are not included (`:1087-1094`). |
| `search-remote` | see below | `searchId`, `criteria` | `main.cpp:1105-1115`, `SearchWorker.cpp:275-310` | Partly verified (section 4.4). |
| `search-remote-cancel` | `searchId` | `searchId` | `main.cpp:1116-1118` | Cancels that search. |
| `test-crash`, `test-segfault` | none | none | `main.cpp:1119-1124` | Test harness only. |

`search-remote` fields:

| Field | Type | Required | Source |
|---|---|---|---|
| `searchId` | string | Yes | `SearchWorker.cpp:137-143` |
| `criteria` | object | Yes (read with `at()`) | `SearchWorker.cpp:307` |
| `limit` | unsigned, greater than 0 | No | `SearchWorker.cpp:277-281` |
| `gmailRaw` | string | No | `SearchWorker.cpp:283` |
| `fetchLimit` | unsigned | No | `SearchWorker.cpp:288-291` |
| `folderIds` | array | No | `SearchWorker.cpp:742` |

Acknowledgements: after most commands the main thread emits a `worker-state` record (`handled`, `count`, `interrupted`, `wake`) (`main.cpp:960-971`, `:1126-1128`). It is gated by `WORKER_STATE_EVENTS=1`, so normal clients never see it (`DeltaStream.cpp:247-252`).

## 3. Tasks

### 3.1 Task envelope and common fields

```json
{"type":"queue-task","task":{"__cls":"<TaskClass>","id":"<string>","aid":"<accountId>","status":"local","v":0, ...}}
```

- `__cls`: task class name. Set by the app and by the engine constructor (`MailSync/Models/Task.cpp:24`).
- `id`: string. Unique per task.
- `aid`: account id (`Task::accountId()`, `TaskProcessor.cpp:790`).
- `status`: set to `local` by the client before sending (`app/src/flux/mailsync-bridge.ts:447-454`). The engine does not default it (`Models/Task.cpp:31-33`).
- `v`: forced to 0 by the engine (`main.cpp:1022`).

Fields the engine writes back are listed in the last column of the table below. They are saved and streamed with the task.

"Required" means the code reads the key without a presence check, so absence throws and the task completes with an error. "Optional" means a `count()` or `is_*` guard.

### 3.2 Task types

| Task (`__cls`) | Phase used | Client fields | Required | Engine writes back |
|---|---|---|---|---|
| `ChangeUnreadTask` | local, remote | `unread` (bool). Selector: `threadIds[]` or `messageIds[]` (strings); `threadIds` wins. | `unread` if any message matches (`TaskProcessor.cpp:410`, `:417`). Selector `threadIds` or `messageIds` (`:1103-1121`). | none |
| `ChangeStarredTask` | local, remote | `starred` (bool). Same selectors. | `starred` if any message matches (`:428`, `:435`) | none |
| `ChangeFolderTask` | local, remote | `folder`: `{id, role?, path?}`. `sourceFolderIds[]`, `restorePlacements`. Same selectors. | `folder.id` (`:545`) | `undoPlacements` (`:801`, `:598`) |
| `ChangeLabelsTask` | local, remote | `labelsToAdd[]`, `labelsToRemove[]`, each `{role, path}`. Same selectors. | Each label's `role` and `path` (`TaskProcessor.cpp:631-639`) | none |
| `SyncbackDraftTask` | local only (remote no-op, `:929`) | `draft`: object. `body` string (stored to `MessageBody`, `:1358-1361`). | `draft.aid` and `draft.hMsgId` when `draft.id` is absent (`:1065-1066`) | `draft` (`inflateClientDraftJSON`) |
| `DestroyDraftTask` | local, remote | `messageIds[]` | `messageIds` (`:1389`) | `stubIds[]` (`:1435`) |
| `SendDraftTask` | remote only (local empty, `TaskProcessor.cpp:819-822`) | `draft`: `body` (string), `plaintext` (bool), `aid`, `id` or `hMsgId`, `subject`, `to[]`, `cc[]`, `bcc[]`, `replyTo[]`, optional `replyToHeaderMessageId`, `forwardedHeaderMessageId`. Optional `perRecipientBodies` (must contain `self` when present). | `draft.body` (`:2653`), `draft.plaintext` (`:2655`), `draft.aid`, `draft.id` or `hMsgId` (`:1065`, `:2659-2661`) | `_performRemoteRan` (`:2647`), draft and task re-saved |
| `SyncbackMetadataTask` | local and remote | `modelId`, `modelClassName` (`message`, `thread`, `contact` only), `pluginId`, `value` (any JSON), optional `modelHeaderMessageId` | Listed fields. Other class names reach `assert(false)` (`MailStore.cpp:1568`, `:1588`). That aborts only where assert is active. With NDEBUG the function falls off the end, which is undefined behaviour (whether release builds set NDEBUG is UNVERIFIED). | `modelMetadataNewVersion` (`TaskProcessor.cpp:2090`) |
| `SyncbackCategoryTask` | remote only | `path` (string), optional `existingPath` (rename) | `path` (`:2022`) | `created` (`:2049`, `:2069`) |
| `DestroyCategoryTask` | remote only | `path` | `path` (`:2139`). Deletes deepest first. | none |
| `ChangeRoleMappingTask` | local (remote no-op) | `path`, `role` | Both (`:3070-3071`) | none |
| `ExpungeAllInFolderTask` | remote only | `folder`: `{path, id}` | Both (`:3106-3107`) | none |
| `GetMessageRFC2822Task` | remote only (local empty) | `messageId`, `filepath` | Both (`:3130-3131`) | none |
| `GetManyRFC2822Task` | remote only | `folderId`, `folderPath`, `outputDir` | All three (`:3240-3242`) | `progress` (`:3397`), `result` (`:3419`) |
| `SendFeatureUsageEventTask` | remote only | `feature` | `feature` (`:3059`). Posts to identity. Skipped without identity (`:3055-3057`). | none |
| `EventRSVPTask` | remote only | `ics`, `subject`, `to`. Optional `icsRSVPStatus`, `method`, `comment`. | `ics`, `subject`, `to` (`:3559-3560`) | none |
| `SyncbackEventTask` | local and remote | `calendarId`, `event`: `{id?, ics?, rsvp?}` | `calendarId` (`:1802`). `ics` for a new event (`:1848`). | `event.id` (`:1846`, `:1906`), `previousIcs` (`:1785`), `baseEtag` (`:1817`) |
| `DestroyEventTask` | remote (local nothing) | `events[]`, each `{id}` | `id` each (`:1965-1966`) | none |
| `SyncbackContactTask` | local and remote | `contact`: `{id?, ...}` | none beyond the contact JSON (`:1723`, `:1730`) | `previousInfo` (`:1739`), `contact.id` (`:1751`) |
| `DestroyContactTask` | local and remote | `contacts[]`, each `{id}` | `id` each (`:1475-1477`) | none |
| `ChangeContactGroupMembershipTask` | local and remote | `group.id`, `direction` (`"add"`, else remove), `contacts[]` | `group.id` (`:1664`, `:1701`) | none |
| `SyncbackContactGroupTask` | local and remote | `group`: `{name, id?}` | `name` (`:1543`) | `group.id` (gmail `:1551`; other providers `:1597`). No `googleResourceName` is written on this path. |
| `DestroyContactGroupTask` | local and remote | `group.id` | `group.id` (`:1626`, `:1639`) | `googleResourceName` (gmail only, `:1632`) |

Notes:

- The contact-group Graph refusal (`_refuseGraphContactGroups`, `TaskProcessor.cpp:1467-1472`) gates on contact source, which `_contactSource` (`:1457`) derives from the account provider. Gmail-only branches gate directly on provider (`TaskProcessor.cpp:1547`, `:1631`, `:1641`).
- `SyncbackMetadataTask` remote phase POSTs to `IDENTITY_SERVER/metadata/<accountId>/<modelId>/<pluginId>` (`TaskProcessor.cpp:2101-2127`). It is skipped without identity (`:2103-2105`). This is network traffic to the identity service, not IMAP.
- The engine adds `_performRemoteRan`, `stubIds`, `undoPlacements`, `previousIcs`, `baseEtag` and similar keys to the task object. These are persisted and streamed.
- The full JSON the app sends per type, beyond the common fields, was checked only for the keys above. **UNVERIFIED** for the app's task classes in `app/src/flux/tasks/` (not read in full).

### 3.3 Lifecycle

Status values: `local`, `remote`, `complete`, `cancelled` (`MailSync/Models/Task.cpp:25`, `:44-46`, `:81-84`). `MailSync/constants.h:223` is only the `Task` table DDL and defines no status values.

1. **Queued (client).** The app sets `status = local` and sends the task (`app/src/flux/mailsync-bridge.ts:447-456`).
2. **Local phase.** `TaskProcessor::performLocal` (`TaskProcessor.cpp:777`):
   - Saves the task row first, as-is (`:783`). This emits a `Task` persist delta.
   - Runs the per-type local code.
   - On success sets `remote` (`:869`). On `SyncException` sets `complete` plus `error` (`:872-876`). On `SQLite::Exception` logs and rethrows (`:877-884`), which leaves the task `local` and aborts the engine (section 1.7). On other exceptions sets `complete` plus `error` (`:887-897`). Final save at `:899`.
   - Unknown type: `TaskProcessor.cpp:864-866` logs an error; the fall-through at `:868-869` sets `remote`.
3. **Remote phase.** `performRemote` (`TaskProcessor.cpp:904`) runs on the foreground thread. `SyncWorker::idleCycleIteration` selects `status = "remote" AND rowid > ?` until empty (`SyncWorker.cpp:213-230`).
   - Pre-check `shouldCancel()` sets `cancelled` (`:913-914`).
   - Otherwise the per-type code runs, then `cancelled` (`:994-996`) or `complete` (`:998-999`).
   - Any `SyncException` sets `complete` plus `error` (`:1003-1006`). `SQLite::Exception` rethrows and leaves `remote` (`:1008-1013`).
4. **Cleanup.** At launch every `local` task for the account is deleted through `store->remove`, which emits `unpersist` (`TaskProcessor.cpp:731-740`). Completed and cancelled tasks are capped at 100 (`:743-775`), run each foreground pass (`SyncWorker.cpp:211`).

Error JSON (`MailSync/SyncException.cpp:107-114`): `{what, key, debuginfo, retryable, offline}`.

### 3.4 Retry

- The task layer does not retry. Remote failures end at `complete` (`TaskProcessor.cpp:1003-1006`). Retry is user-initiated (`:2643-2645`).
- HTTP: `PerformGraphRequest` retries throttled or unavailable responses after `Retry-After`, at most twice (`NetworkRequestUtils.hpp:68-71`). Sends use `GraphRetry::ThrottledOnly` (429 only, `TaskProcessor.cpp:2527`); other requests use `ThrottledOrUnavailable` (`NetworkRequestUtils.hpp:65-68`).
- Sent-copy polling: `_waitForSentCopies` (`TaskProcessor.cpp:2620-2631`). `_graphDraftWasSubmitted` retries after 1, 2 and 4 seconds (`:2471-2475`).
- Sync level: background and foreground loops sleep 120 s after a retryable failure (`main.cpp:320`, `:241`).
- Login rejected (`ErrorAuthentication`): retry after 30 s, then 120 s (`main.cpp:169`). The count resets after a 10-minute gap between rejections (`main.cpp:173`, `:193-195`), and wake-triggered waits have a 30 s minimum (`:178`, `:215`). After the second retry, `retryDelayAfterLoginRejected` returns -1 (`:197-199`) and the rejection goes to the generic handler: a non-retryable error aborts (`main.cpp:302-309`), and a retryable one sleeps 120 s (`:320`).
- Calendar and contacts: Google quota sleeps 4 h (`main.cpp:411-413`). Other non-retryable errors sleep 90 min (`:421-423`). 401 or 403 stops the thread (`:415-419`).

### 3.5 Crash behaviour

- **Crash during local phase.** The task row was already saved as `local` (`TaskProcessor.cpp:783`). Writes inside a `MailStoreTransaction` roll back. Earlier non-transactional saves persist. On next launch the `local` task is deleted, not retried (`:731-740`).
- **Crash during remote phase.** Status stays `remote`. On next launch it is re-run from the start (`SyncWorker.cpp:215`). Non-send tasks have no guard.
- **`SendDraftTask`.** `performRemoteSendDraft` sets `_performRemoteRan` and saves before sending (`TaskProcessor.cpp:2646-2648`). A re-run returns early (`:2646`) and is marked `complete` (`:998-999`). **Inference, not verified:** a crash between the flag save and the send ends as `complete` with no send. The code shows no recovery step. Peregrine's send path needs its own idempotency check (Message-ID based) before relying on this. See `m0-spike.md`.

## 4. Stdout change stream

### 4.1 Line format

One JSON object per line, flushed after each line (`MailSync/DeltaStream.cpp:137-151`):

```
{"modelClass":"<class>","modelJSONs":[<object>, ...],"type":"persist"|"unpersist"|"metadata-expiration"}
```

- Keys are emitted in lexicographic order because `nlohmann::json` uses `std::map` (`engine-src/Vendor/nlohmann/json.hpp:3526-3527`, serializer `DeltaStream.cpp:101-107`).
- A line is a batch: one `type`, one `modelClass`, a list of model JSONs (`DeltaStream.cpp:101-106`). Consecutive items with the same type and class are concatenated (`:69-77`, `:187-196`).
- Within a batch, two saves of the same `id` merge their keys, later values winning (`:79-99`).
- Flush delay: 500 ms for workers (`SyncWorker.cpp:80`, `MailStore.cpp:100`), 5 ms for the main-thread store (`main.cpp:980`).

Example lines. These are **constructed** from the shape at `DeltaStream.cpp:101-106` and `test/harness/mailsync.py:370-374`, which parses the same fields. They are not captured from a run.

```
{"modelClass":"Thread","modelJSONs":[{"__cls":"Thread","aid":"<accountId>","id":"<threadId>","v":3,...}],"type":"persist"}
{"modelClass":"Task","modelJSONs":[{"__cls":"ChangeStarredTask","aid":"<accountId>","id":"<taskId>","status":"remote","v":1,...}],"type":"persist"}
{"modelClass":"Folder","modelJSONs":[{"__cls":"Folder","aid":"<accountId>","id":"<folderId>","path":"INBOX","role":"inbox","v":1,...}],"type":"unpersist"}
```

### 4.2 Record types

- **`persist`**: full model JSON after `MailStore::save` (`MailStore.cpp:879-939`, emit at `:939`).
- **`unpersist`**: full model JSON, not an id. `MailStore::remove` (`MailStore.cpp:964-986`, emit `:985`) and `remove<T>(Query)` (`MailStore.hpp:284-287`) both send the full object. No id-only path was found (grep for `DELTA_TYPE_UNPERSIST` and `DeltaStreamItem(`). This contradicts `CLAUDE.md:97`.
- **`metadata-expiration`**: full model JSON, `modelClass` is the table name (`MetadataExpirationWorker.cpp:95`).

Pseudo-models, all with `type: "persist"`:

| `modelClass` | Payload | Emitted at | App handler |
|---|---|---|---|
| `ProcessState` | `{accountId, id, connectionError}`, partial by design | `DeltaStream.cpp:224-238` | `app/src/flux/mailsync-bridge.ts:508-510` |
| `ProcessAccountSecretsUpdated` | `[account JSON]` containing rotated secrets | `DeltaStream.cpp:210-214`, `XOAuth2TokenManager.cpp:148` | `app/src/flux/mailsync-bridge.ts:512-515` |
| `ProcessIdentityRefreshNeeded` | `[]` | `DeltaStream.cpp:216-218`, `MetadataWorker.cpp:194` | `app/src/flux/mailsync-bridge.ts:517-519` |
| `ProcessSearchResult` | Progress: `[{id, accountId, done, phase, threadIds, errors, candidates, fetched, skipped}]` (`SearchWorker.cpp:733`). Terminal error: `[{id, accountId, done: true, error}]` (`SearchWorker.cpp:802`). | `DeltaStream.cpp:220-222` | `app/src/flux/mailsync-bridge.ts:521-523` |

`worker-state` objects appear only when `WORKER_STATE_EVENTS=1` (section 2.5).

**Security:** `ProcessAccountSecretsUpdated` puts a refresh token and, if present, passwords on stdout in clear text. Peregrine's core must not log stdout lines verbatim.

### 4.3 Message and model JSON

- Every model's JSON is its `_data` plus `__cls` (`MailModel.cpp:113-120`). Common keys: `id`, `aid` (account id), `v` (version, incremented on each save at `MailStore.cpp:882`).
- `__cls` is the table name, or the task class for `Task` (`Models/Task.cpp:24`).
- No `partial` flag exists. Conditional keys (`Models/Message.cpp:604-624`):
  - `body` whenever a body is being dispatched (`Message.cpp:606-607`). `fullSyncComplete: true` only when the body was just fetched (`Message.cpp:610-611`). It is deprecated in favour of `rulesReady` (`Message.cpp:608-609`).
  - `rulesReady: true` only on the save that triggers mail rules.
  - `headersSyncComplete: true` only when `v == 1`.
- Because of key merging (`DeltaStream.cpp:86-94`), an absent key means "not included in this delta", not "removed". `ProcessState` is partial by construction.

### 4.4 Non-delta stdout

Consumers must tolerate:

- Prompts: `"\nWaiting for Account JSON:\n"` and `"\nWaiting for Identity JSON:\n"` (`main.cpp:1269`, `:1301`).
- Migration progress: `Running ...` (`MailStore.cpp:237`, `:361`), and the final `{"error": ...}` JSON for `migrate` and `reset` (`main.cpp:664-675`). LIVE: `{"error":null}` on success.
- JSON results for `test` (`main.cpp:600-620`, `:629-662`) and `install-check` (`:950-957`).
- spdlog output goes to stdout when the log file is not used (`--orphan`, or a non-sync mode; `main.cpp:1323`, `:1340-1347`). `main.cpp:1351-1356` is the spdlog error return and the stderr sink.
- Stderr exception reports begin with `*** Mailspring Sync` (`engine-src/Vendor/StanfordCPPLib/exceptions.cpp:647`, `:698`, `:769`), which the app parses (`app/src/mailsync-process.ts`, error-parse code).

Peregrine's stdout reader should skip any line that does not start with `{` and parse, and should log but not fail on JSON parse errors. This is what the app does (`app/src/flux/mailsync-bridge.ts:480-498`).

### 4.5 Stream consumption rules for the Rust core

- Split on `\n`, using a buffer. The app's reader decodes each chunk separately with no UTF-8 `StringDecoder` (`app/src/mailsync-process.ts`, streaming path around line 411). A multi-byte character split across chunks would be corrupted. Peregrine should decode bytes after splitting on the `0x0A` byte.
- Treat absent keys as "not in this delta".
- Apply `persist` as an upsert on `(modelClass, id)`, and `unpersist` as a delete on the same key.

### 4.6 Search results (partly verified)

`ProcessSearchResult` is emitted for `search-remote` (section 2.5). Two shapes: progress (`SearchWorker.cpp:733`) and the terminal error (`SearchWorker.cpp:802`, `{id, accountId, done: true, error}`, with no `phase`, `threadIds` or `errors`). The payload beyond those keys is **UNVERIFIED** (`SearchWorker.cpp:275-310` read only in part).

## 5. SQLite schema

### 5.1 Location and pragmas

- File: `$CONFIG_DIR_PATH/edgehill.db` (`MailStore.cpp:94`). Shared by every account process.
- Writers (`MailStore.cpp:92-124`): `BEGIN IMMEDIATE TRANSACTION` (`:95`), `busy_timeout` 60 s (`:107`), `journal_mode = WAL` (`:114`), `page_size = 4096` (`:115`), `cache_size = 10000` (`:116`), `synchronous = NORMAL` (`:117`), `journal_size_limit = 64 MiB` (`:124`).
- `user_version` is `CURRENT_VERSION = 17` (`MailStore.cpp:127`, set at `:291`). Migrations V1 to V17 run in `MailStore::migrate` (`MailStore.cpp:~215-300`).
- `VACUUM` every 30 days (`MailStore.cpp:128-129`).

LIVE: `--mode migrate` on an empty `CONFIG_DIR_PATH` produced a database with `user_version = 17` and `journal_mode = wal`, and the tables listed below.

### 5.2 Model tables (LIVE column lists)

Model tables have a `data` column with the full JSON, plus queryable columns. The LIVE columns come from `PRAGMA table_info` on the migrated database.

| Table | Live columns | Notes |
|---|---|---|
| `Message` | `id, accountId, version, data, headerMessageId, gMsgId, gThrId, subject, date, draft, unread, starred, replyToHeaderMessageId, threadId` | `save()` does not write `gThrId` or `replyToHeaderMessageId` (`Models/Message.cpp:502-511`, `bindToQuery`; read list at `Models/Message.cpp:498-499`; DDL `constants.h:186-199`). `data` has no body. Bodies are in `MessageBody`. Placements are in `MessageFolder`. |
| `Thread` | `id, accountId, version, data, gThrId, subject, snippet, unread, starred, firstMessageTimestamp, lastMessageTimestamp, lastMessageReceivedTimestamp, lastMessageSentTimestamp, inAllMail, isSearchIndexed, participants, hasAttachments` | `snippet`, `participants` and `isSearchIndexed` are in the DDL (`constants.h:133-150`). `columnsForQuery` (`Models/Thread.cpp:342`) does not list them. |
| `Folder` | `id, accountId, version, data, path, role, createdAt, updatedAt` | `columnsForQuery` is `id, data, accountId, version, path, role` (`Models/Folder.cpp:61-62`). `createdAt` and `updatedAt` come from the DDL (`constants.h:120-121`). |
| `Label` | `id, accountId, version, data, path, role, createdAt, updatedAt` | Same as Folder. |
| `Contact` | `id, accountId, version, data, email, refs, hidden, source, bookId, etag` | `Models/Contact.cpp:170` |
| `ContactBook` | `id, accountId, data, version` | |
| `ContactGroup` | `id, accountId, bookId, data, version, name` | |
| `Event` | `id, data, accountId, etag, calendarId, recurrenceStart, recurrenceEnd, icsuid, recurrenceId` | `Models/Event.cpp:218` |
| `Calendar` | `id, data, accountId` | |
| `Task` | `id, version, data, accountId, status` | `Models/Task.cpp:78` |
| `File` | `id, version, data, accountId, filename` | |
| `Account` | `id, data, accountId, email_address` | Table exists (`constants.h:184`). `Account::columnsForQuery` asserts (`Models/Account.cpp:215-217`). **UNVERIFIED** whether any path writes it. |

Some model tables have a `data` column typed BLOB, others TEXT (per DDL in `constants.h`). Peregrine should read `data` as text JSON, since the engine calls `toJSON().dump()` (`MailModel.cpp:127-135`).

### 5.3 Non-model tables (LIVE)

| Table | Live columns | Meaning |
|---|---|---|
| `MessageFolder` | `rowid, accountId, messageId, folderId, remoteUID, unread, starred, draft, remoteXGMLabels, pendingFolderId` | One row per physical copy of a message. Unique index on `(accountId, folderId, remoteUID) WHERE remoteUID > 0` (`constants.h:272-282`, `:359`). |
| `MessageBody` | `id, value, fetchedAt` | Body text for messages whose body was fetched (`constants.h:213`). |
| `MessageOrphan` | `messageId, accountId, since` | (`constants.h:283-288`) |
| `ThreadCategory` | `id, value, inAllMail, unread, lastMessageReceivedTimestamp, lastMessageSentTimestamp` | Folder and label join for threads. PK `(id, value)` (`constants.h:167-175`). |
| `ThreadCounts` | `categoryId, unread, total` | Per-folder counts (`constants.h:180`). |
| `ThreadReference` | `threadId, accountId, headerMessageId` | (`constants.h:161-165`) |
| `ModelPluginMetadata` | `id, accountId, objectType, value, expiration` | (`constants.h:207`) |
| `DetatchedPluginMetadata` | `objectId, objectType, accountId, pluginId, value, version` | (`constants.h:211`) |
| `ContactContactGroup` | `id, value` | (`constants.h:255`) |
| `_State` | `id, value` | Key-value store (`VACUUM_TIME`, `graph-contacts-delta-<accountId>`) (`MailStore.cpp:758-776`) |
| `EventSearch`, `ThreadSearch`, `ContactSearch` | FTS5 virtual tables with `_content`, `_data`, `_idx`, `_docsize`, `_config` shadows | (`constants.h:111`, `:182`, `:219`) |

LIVE, the migrated database also contains the FTS shadow tables for the three FTS tables.

### 5.4 Indexes that matter for reads

From `constants.h:109-262` and `:350-364` (names per DDL):

- `ThreadDateIndex (lastMessageReceivedTimestamp DESC)`, `ThreadUnreadIndex`, `ThreadUnifiedUnreadIndex` (partial, `unread=1 AND inAllMail=1`), `ThreadStarredIndex`, `ThreadUnifiedStarredIndex`, `ThreadGmailLookup (gThrId)`.
- `ThreadCategory_val_id` (UNIQUE on `value, id`), `ThreadListCategoryIndex`, `ThreadListCategorySentIndex`.
- `MessageListThreadIndex (threadId, date)`, `MessageListHeaderMsgIdIndex (headerMessageId)`, `MessageListDraftIndex` and `MessageListUnifiedDraftIndex` (partial on `draft=1`), `MessageListDateIndex (accountId, date DESC)`.
- `MessageFolderUIDIndex`, `MessageFolderMessageIndex (messageId)`.
- `TaskByStatus (accountId, status)`.

### 5.5 Gmail placement rules that affect reads

- Gmail system mailboxes: `constants.h:466-490`. All Mail is role `all` and is never a label.
- Mailboxes flagged All, Spam or Trash become `Folder` rows. Other Gmail mailboxes become `Label` rows (`SyncWorker.cpp:1000-1010`, `MailUtils.cpp:375-384`).
- Gmail keeps one placement per message in one of All, Spam or Trash (`MailStore.cpp:1237-1244`, `removePlacementsOutsideFolder`). Labels arrive as `X-GM-LABELS` on each placement (`MailSync/Placement.cpp:27-32`) and are unioned into the message's labels (`MailStore.cpp:1098-1148`).
- Spam and Trash bodies are never cached (`SyncWorker.cpp:1589-1594`).

## 6. Read-only access rules

- The app opens the database with `readonly: true` and `timeout: 10000` (`app/src/flux/stores/database-store.ts:58`). It then runs `journal_mode = WAL` and sets `mmap_size` (`database-store.ts:60-75`).
- Non-SELECT statements go through the same readonly handle (`database-store.ts:284-317`) and fail. The app does not write mail data.
- Peregrine's core should use the same rule: a read-only handle for all reads, WAL mode, a busy timeout of at least 10 s. All writes to mail data go through tasks on stdin.
- The engine is the only writer of mail data. The app-side `TaskQueue` learns about completion by watching the `Task` table through the change stream (`app/src/flux/stores/task-queue.ts:63-95`).
- Peregrine's own database (accounts list, drafts that have not been sent, overlay state, AI settings) must be a separate file. Do not add tables to `edgehill.db`.

## 7. Control messages and shutdown

- Control messages are listed in section 2.5: `cancel-task`, `wake-workers`, `need-bodies`, `sync-calendar`, `search-remote`, `search-remote-cancel`, and the test-only `test-crash` and `test-segfault`.
- There is no shutdown, config, account-update or ping message. Account secret updates flow from engine to app on stdout (section 4.2).
- Shutdown: stdin EOF is tolerated for 30 seconds, then the engine exits with 141 (`main.cpp:1009-1012`). A SIGTERM also stops it. The app sends SIGTERM and does not restart on a SIGTERM exit (`app/src/flux/mailsync-bridge.ts:406-408`).
- Peregrine should keep stdin open for the life of the child and write a newline-terminated JSON per message. Closing stdin is the only graceful stop.
- Not run here: the stop-on-EOF timing and a live stdin session. The test harness drives the engine over stdin (`test/harness/mailsync.py:347`, `:370-374`), which is the nearest evidence (source-level, from the read of the harness only). **UNVERIFIED** for a live Peregrine child.

## 8. Token handling

### 8.1 Where secrets live

- Keychain (app side): the app stores `imap_password`, `smtp_password` and `refresh_token` under keys `${emailAddress}-imap`, `${emailAddress}-smtp` and `${emailAddress}-refresh-token` (`app/src/key-manager.ts:76-85`).
- Engine memory: the account JSON from stdin, at startup. The engine keeps the access token in memory (`XOAuth2TokenManager`).
- Peregrine: the Rust core would hold the same secrets in macOS Keychain and pass them at spawn time through the stdin account JSON.

### 8.2 Access token refresh (engine side, verified)

- The engine refreshes OAuth tokens itself, on demand (`MailSync/XOAuth2TokenManager.cpp:104-160`, `partsForAccount`).
- A cached token is reused while its expiry is more than 60 seconds away (`XOAuth2TokenManager.cpp:116-117`). Otherwise the engine calls `MakeOAuthRefreshRequest` (`:128`) using `refresh_client_id` and `refresh_token` from settings (`:121-128`). With no client id it throws (`:121-124`).
- `expires_in` defaults to 3600 s when absent (`XOAUTH2_ASSUMED_EXPIRES_IN`, `XOAuth2TokenManager.cpp:~26-30`).
- Refresh request (`MailSync/NetworkRequestUtils.cpp:197-240`):
  - Gmail: POST to `https://www.googleapis.com/oauth2/v4/token`, body `grant_type=refresh_token&client_id=...&refresh_token=...`. No `scope` is sent (`:205`, `:213`).
  - Gmail client secret: appended only when `client_id` equals the built-in `GMAIL_CLIENT_ID` (`:236-239`). A Peregrine-owned Google client id therefore needs no secret from the environment. **UNVERIFIED** that Google accepts this for a Desktop client.
  - Microsoft: token URL defaults to `https://login.microsoftonline.com/common/oauth2/v2.0/token`, overridable by `MS_OAUTH_TOKEN_URL` (`:200-202`).
  - Microsoft mail audience (IMAP and SMTP): `scope=https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send` (`:227-228`).
  - Microsoft Graph audiences: Mail (`Mail.ReadWrite`, `Mail.Send`, `:221-222`), Calendars (`:223-224`), Contacts (`:225-226`). Graph base URL is `https://graph.microsoft.com/v1.0` (`:375-377`).
- A rotated refresh token is saved and sent to the app as `ProcessAccountSecretsUpdated` (`XOAuth2TokenManager.cpp:143-151`, `:148`).
- `invalidateTokenForAccount` (`:163-166`) clears the Mail audience. Callers retry an IMAP login after a refusal.
- IMAP: XOAUTH2 with the username and token (`MailSync/MailUtils.cpp:1020-1027`). SMTP: same, with `smtp_username` if set (`:1077-1085`). CalDAV and CardDAV: Bearer header (`MailSync/DAVWorker.cpp:2354-2358`).

### 8.3 Token handling in the app (verified)

- The app does not refresh tokens. No refresh-grant code exists in `app/src`. `app/src/oauth-revocation.ts:42-47` posts the stored refresh token to a revocation endpoint when a Gmail account is removed. The function returns early unless the provider is `gmail` (`oauth-revocation.ts:33-34`), and it is called from `app/src/flux/stores/account-store.ts:192`.
- The app never sends a new token to a running engine. No stdin message updates secrets. A restarted engine reads the keychain again (`app/src/flux/mailsync-bridge.ts:384`).
- The app redacts `access_token` in logs (`app/src/mailsync-process.ts`, `_stripSecrets`, around line 262-285), although nothing in the app sets it.

### 8.4 Peregrine requirements derived from the above

1. Store `refresh_token` and `refresh_client_id` in Keychain, per account.
2. Pass both in the stdin account JSON. Do not pass secrets as argv.
3. On `ProcessAccountSecretsUpdated`, write the new `refresh_token` back to Keychain. Do not log the line.
4. Restarting the engine after a token rotation is the only way to deliver a rotated token from Peregrine to the engine. The engine does not accept secret updates on stdin.
5. Log lines from the engine: `Fetching XOAuth2 access token (<provider>, ...) for <accountId>` (`XOAuth2TokenManager.cpp`, near line 127). The access token is not in that line. Whether any other log line writes a token to `CONFIG_DIR_PATH/mailsync-<id>.log` is **UNVERIFIED**.

## 9. Body window

- The window is hard-coded at 90 days: `SyncWorker::maxAgeForBodySync` returns `24 * 60 * 60 * 30 * 3` seconds, with the comment `// three months TODO pref!` (`MailSync/SyncWorker.cpp:1585-1587`, declared `SyncWorker.hpp:141`). There is no config key. The README says "configurable in the SyncWorker" (`README.md:80-83`), which means source.
- Where the cutoff applies:
  - Body download (`SyncWorker.cpp:1646-1660`, `syncMessageBodies`). Recent-candidates query is `Message.date > ?` (`:1622-1623`). Drafts older than the cutoff use a second query (`Message.date <= ?`).
  - Cache purge (`cleanMessageCache`, `SyncWorker.cpp:1535-1552`). Bodies fetched more than 14 days ago, with message dates older than the cutoff, are deleted (`:1546-1548`). Attachment files are removed too (`:1568-1575`).
  - Body count statistics (`countBodiesNeeded`, `:1627-1635`).
  - Spam and Trash never cache bodies (`:1589-1594`).
- Header and envelope sync is not windowed. The initial sync walks UIDs down to 1 in every folder (`SyncWorker.cpp:582-600`). Only bodies and attachments are windowed.
- On-demand fetch of older bodies works. The app sends `need-bodies` (`MailSync/main.cpp:1066-1072`). Search with `fetchLimit` downloads bodies newest first (`SearchWorker.cpp:405`, `:450-453`; `:284-292` only parses `fetchLimit`). `Message.cpp:368-372` concerns Spam and Trash bodies and is not evidence for out-of-window fetch.
- No app-side override exists. A search of `app/` for `bodyWindow`, `syncMonths` and `maxAge` found nothing. The PRD's statement that "the app overrides it" (PRD section 5.1, Accounts and setup; line number UNVERIFIED) is not supported by this checkout.
- Lifting the limit: change `maxAgeForBodySync` to return a constant large enough that `time(0) - maxAge` is at or below 0. The cutoff then falls before 1970, and every message with a non-negative date is a candidate (`SyncWorker.cpp:1548`, `:1585-1587`, `:1622-1623`, `:1635`). The function returns a constant, so `time(0) + 1` is not a value it can return. Side effects: the cache purge stops removing old bodies, and the first body pass downloads the whole mailbox. A configurable setting is cleaner than a constant. Patch size is one function, plus a setting if wanted.
- Initial sync time and disk use: no estimate in either checkout. **UNVERIFIED.** The PRD's "several GB" is an estimate (PRD section 13, Risks; line number UNVERIFIED).

PRD conflict to resolve: PRD section 14 decides "Offline history: everything, with full bodies." The engine default (90 days) does not meet that decision without the patch above.

## 10. Known gaps and UNVERIFIED items

Protocol and source gaps:

1. `CLAUDE.md:97` says `unpersist` carries `[{"id": ...}]`. The code sends the full object (`MailStore.cpp:985`).
2. `CLAUDE.md:96` and `README.md:40-45` describe one object per line. The unit is a batch (`DeltaStream.cpp:101-106`).
3. `CLAUDE.md:109` lists four stdin commands. The code handles nine (section 2.5).
4. `CLAUDE.md:62` lists modes `sync, test, reset, migrate`. The code also has `install-check`. `main.cpp:159` lists `calendar`, which has no path.
5. `engine-src/docs/CODE_REVIEW_TASKPROCESSOR.md` omits some task types and has stale line numbers. Do not cite it.
6. `README.md` and `CLAUDE.md` say the identity is required. The code accepts `null` (section 2.4; `identity.md`).
7. The app passes `--info`, which the engine ignores (`app/src/mailsync-process.ts`).
8. The app settings list omits `refresh_client_id` (section 2.3).
9. The notes files `protocol.md` and `identity.md` cite `app/src/flux/mailsync-process.ts`. That path does not exist. The file is `app/src/mailsync-process.ts`.

UNVERIFIED items:

- `_moveMessagesResilient`, `_resolveNewUIDs` and the retry loops inside IMAP move and flag tasks were not read line by line.
- `SearchWorker` payload beyond the keys in section 2.5 (`SearchWorker.cpp:275-310`, `:733`, `:802`).
- `performRemoteGetManyRFC2822` progress and result shape beyond the cited lines (`TaskProcessor.cpp:3239-3420`).
- Whether any path writes the `Account` table.
- Exact JSON the app sends for each task type, beyond `status`, `aid`, `id` and `__cls` (`app/src/flux/tasks/` not read in full).
- `Event` JSON keys beyond the columns listed.
- Whether `MailStore::migrate` V1 to V17 has side effects visible to a client beyond the `Running ...` line (`MailStore.cpp:226-304`).
- Whether the engine contains a protocol version field or handshake. None was seen in the lines read. Protocol version is not in the stdout stream.
- Engine behaviour on live IMAP, Gmail and Microsoft accounts. Not run (no credentials, and the owner's Mac is not available here).
- Whether Microsoft accepts the token audience `outlook.office.com` with the hosts `outlook.office365.com` and `smtp.office365.com` for every tenant. The app ships this pairing. **UNVERIFIED** for the owner's tenant.
- Whether the identity server accepts an unauthenticated `POST /api/resolve-dav-hosts` (`DAVWorker.cpp:691`, `:853`). **UNVERIFIED** against production.
- Error path of `_sendViaGraph` (`TaskProcessor.cpp:2554-2557`), not traced.
- How a task exception from identity-gated calls (`TaskProcessor.cpp:2101-2121`, `:3054-3066`) is retried. Not traced.
- The engine's "abort on non-retryable metadata error" path (`MetadataWorker.cpp:75`, `:83`). Reachable only when an identity is present and the server rejects it. Peregrine runs with no identity, so this path is avoided, but it is UNVERIFIED for future identity use.

Corrections to the earlier notes, found while writing this document: the `flux/` path error (item 9) and the missing `refresh_client_id` in the app settings list (item 8).
