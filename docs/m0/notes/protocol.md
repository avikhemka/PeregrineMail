# Mailspring-Sync wire contract

Source: `/tmp/claude-0/-workspace/4d342004-ebaf-5aba-bf46-10fe56fbb67d/scratchpad/engine-src` (engine, paths below are relative to `MailSync/` unless prefixed).
Client: `/tmp/claude-0/-workspace/4d342004-ebaf-5aba-bf46-10fe56fbb67d/scratchpad/app-src/app/src` (app side, cited as `app/src/...`).
Citations are `file:line` against the checkouts as they stand. "UNVERIFIED" marks anything not confirmed from source.

Docs read: `engine-src/README.md`, `engine-src/CLAUDE.md`, `app-src/CLAUDE.md` (app-level; not protocol-relevant), `engine-src/docs/*.md` (five code-review docs and a vendor workflow). The review docs cite line numbers that no longer match the code (for example `TaskProcessor.cpp:1462` for `performRemoteSendDraft`, which is at `TaskProcessor.cpp:2638` now) and their task-type list omits `SyncbackEventTask`, `DestroyEventTask`, `GetManyRFC2822Task` and `EventRSVPTask`. Do not cite them as current. `engine-src/CLAUDE.md` and `README.md` are mostly accurate; the exceptions are listed in section 8.

---

## 1. Launch

**Executable.** The app spawns `path.join(resourcePath,'mailsync')` with `app.asar` replaced by `app.asar.unpacked` (`app/src/flux/mailsync-process.ts:156`). Spawn call: `spawn(this.binaryPath, args, { env })` at `mailsync-process.ts:230`. No `cwd` option is given, so the child inherits the Electron process working directory. The engine never calls `chdir` and reads no path relative to cwd.

**Path guard.** In non-DEBUG builds, `main` lowercases `argv[0]` and exits with code 2 unless it contains the string `"mailspring"`. The string is built as `USAGE_STRING.substr(59,4) + USAGE_IDENTITY.substr(33,6)` = `"mail" + "spring"` (`main.cpp:1204-1211`; substring values verified by computing them from the literals at `main.cpp:149-150`).

**Arguments** (`main.cpp:152-161`, option table; parsed at `main.cpp:1222-1230`):

| Option | Meaning | Notes |
|---|---|---|
| `--mode`, `-m <mode>` | Required. | Usage text lists `sync, test, reset, calendar, migrate, or install-check` (`main.cpp:159`). Code handles `migrate` (`main.cpp:1250`), `install-check` (`:1257`), `reset` (`:1288`), `test` (`:1373`), `sync` (`:1376`). **`calendar` has no code path**, and any unrecognised mode reads stdin and then returns 0 silently (`main.cpp:1418`). |
| `--identity`, `-i <json>` | Identity JSON. | If absent, read from stdin line 2 (`main.cpp:1301-1302`). |
| `--account`, `-a <json>` | Account JSON. | If absent, read from stdin line 1 (`main.cpp:1269-1270`). |
| `--orphan`, `-o` | Do not listen on stdin; block on the bg thread (`main.cpp:1411-1414`). Also disables the log file (`main.cpp:1323`). |
| `--verbose`, `-v` | Log all IMAP/SMTP traffic (`main.cpp:1365-1366`). |
| `--help` | Usage, exit 0 (`main.cpp:1228-1230`). |

Parse error or `ARG_ILLEGAL` returns 1 (`main.cpp:1225`). Only `ARG_ILLEGAL` sets `parse.error()` (`MailSync/optionparser.h:1268-1282`), so unknown options are collected and ignored; `main` never checks `options[UNKNOWN]`.

**App invocation.** Mode `sync` with `--mode sync` plus `--verbose` when the preference is on (`mailsync-process.ts:223-226`). The app also passes `--info <email>` (`mailsync-process.ts:227-229`). The engine has no `--info` option, so the flag and the email value are ignored. The app runs `migrate` (`:539`), `reset` (`:555`) and `test` (`:559`) through the same spawner (`_spawnAndWait`, `:287`). Account and identity are not passed as arguments. The app writes them as the first two stdin lines, after the first stdout chunk arrives (`mailsync-process.ts:243-249`). Account JSON is written as `JSON.stringify(this.account)\n`, then `JSON.stringify(this.identity)\n`.

**Environment variables read** (complete list from `getEnvUTF8` / `getenv`):

| Variable | Where read | Set by app | Purpose |
|---|---|---|---|
| `CONFIG_DIR_PATH` | `main.cpp:1234`, `MailStore.cpp:94`, `MailUtils.cpp:543` | yes (`mailsync-process.ts:213`) | Required. Config/data root. Missing it prints usage and returns 1 (`main.cpp:1237-1241`). |
| `IDENTITY_SERVER` | `main.cpp:1235`, `NetworkRequestUtils.cpp:684` | yes, `'unknown'` in main process, real URL in renderer (`mailsync-process.ts:216-220`) | Required (checked at `main.cpp:1237`). Base URL for identity/metadata calls. |
| `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET` | `NetworkRequestUtils.cpp:232-233` | yes (`mailsync-process.ts:214-215`) | OAuth client for Gmail token refresh. |
| `SASL_PATH` | `main.cpp:581`, `:799` | no | SASL plugin directory (diagnostics only in the code shown). |
| `ICU_TIMEZONE_FILES_DIR` | `main.cpp:1173` | no | Overrides the shipped ICU zone-file directory. |
| `MS_OAUTH_TOKEN_URL`, `MS_GRAPH_URL` | `NetworkRequestUtils.cpp:200`, `:376` | no | Test-harness overrides for Microsoft endpoints (CLAUDE.md:336). |
| `ORPHAN_SWEEP_MAX_WAIT` | `SyncWorker.cpp:66` | no | Orphan-sweep floor override, seconds (CLAUDE.md:183). |
| `CALENDAR_SYNC_NOW` | `Models/Event.cpp:52-53` | no | Test harness pins "now" for the calendar window. |
| `WORKER_STATE_EVENTS=1` | `DeltaStream.cpp:247-263` | no | Emits `worker-state` lines on stdout (test harness only). |

**Working directory and file paths.**
- Database: `$CONFIG_DIR_PATH/edgehill.db`, opened read-write with create (`MailStore.cpp:94`). SQLite WAL side files `edgehill.db-wal` and `edgehill.db-shm` are created beside it (`MailStore.cpp:114`; app deletes all three at `app/src/browser/application.ts:388-390`).
- SQLite temp directory: `$CONFIG_DIR_PATH` (`main.cpp:1245`).
- Log file, sync mode without `--orphan` only: `$CONFIG_DIR_PATH/mailsync-<accountId>.log`, rotating at 5 MiB, 3 files (`main.cpp:1323`, `:1335`, `:1337`).
- Attachment/message files: `$CONFIG_DIR_PATH/files` (`MailUtils.cpp:542-543`, `directoryForFile` at `:546`).
- ICU zone data: `<directory of argv[0]>/icu-tzdata` if `zoneinfo64.res` exists there (`main.cpp:1172-1182`).
- Task-supplied output paths are written as given: `GetMessageRFC2822Task.filepath` and `GetManyRFC2822Task.outputDir` (`TaskProcessor.cpp:3130-3131`, `:3240-3242`). No validation was seen (UNVERIFIED beyond the lines read).
- The engine reads no config file. Everything comes from argv, stdin, env, and the database.

**Startup sequence** (`main.cpp`): `signal(SIGPIPE, SIG_IGN)` (`:1193`); guard; parse; env check; `migrate` returns here before any stdin read (`:1250-1254`); `install-check` (`:1257`); account from argv or stdin line 1 (`:1263-1279`); `account->valid()` (`:1282-1286`); `reset` returns here before identity is read (`:1288-1292`); identity from argv or stdin line 2 (`:1295-1303`); `"null"` clears the global identity (`:1305-1306`); identity validity check, `ErrorIdentityMissingFields` (`:1316-1321`); logger setup (`:1323-1361`); `MailUtils::setBaseIDVersion` (`:1364`); curl init (`:1370`); `test` (`:1373`); `sync` (`:1376-1415`).

In `sync` mode (`main.cpp:1376-1414`): background thread (`SyncWorker`, `runBackgroundSyncWorker`, `:250`), calendar and contacts thread (`runCalContactsSyncWorker`, `:365`), metadata thread, metadata-expiration thread, then `runListenOnMainThread` (`:1412`) on the main thread. The foreground IDLE thread starts only after the first background pass completes (`main.cpp:281-287`).

**Exit codes and abort.**
- 0 success; 1 handled failure (test mode, bad JSON, missing env).
- 2 path guard (`main.cpp:1210`).
- 141 when stdin has been closed for more than 30 seconds (`main.cpp:1009-1012`). This is the only shutdown path. There is no shutdown message.
- `abort()` on any non-SyncException, on non-retryable SyncException in the fg/bg loops (`main.cpp:233-235`, `:243-246`, `:307-309`, `:315-318`), and on any exception escaping a stdin command (`main.cpp:1129-1131`, the `catch (...)` around the command switch).

---

## 2. Stdin contract

**Framing.** Newline-delimited. `DeltaStream::waitForJSON` does `getline`, `json::parse`, and returns `{}` on blank lines, parse errors and any exception (`DeltaStream.cpp:119-135`). Malformed lines are silently dropped. Non-object JSON is also dropped because `packet.count("type")` fails (`main.cpp:1017`).

**Envelope.** Every command is an object with a `type` string. Tasks use `{"type":"queue-task","task":{...}}`. A bare task object is ignored.

**Command dispatch** (`main.cpp:1016-1130`):

| `type` | Payload | Handler | Notes |
|---|---|---|---|
| `queue-task` | `task`: object (see section 3) | `main.cpp:1021-1041` | Forces `task.v = 0` (`:1022`). Runs `performLocal` synchronously on the main thread (`:1024`). Then wakes the foreground after 300 ms (`:1032-1040`, `finishCommands` at `:960-971`). |
| `cancel-task` | `taskId`: string | `main.cpp:1044-1048` | Calls `TaskProcessor::cancel` (`TaskProcessor.cpp:1030-1040`): sets `should_cancel` on the row. Takes effect only if the remote phase has not started yet, or when the task polls it. |
| `wake-workers` | none | `main.cpp:1050-1064` | Sets `bgWorkerShouldMarkAll`, calls `MailUtils::wakeAllWorkers()`, interrupts foreground IDLE. Sent on system resume by the app (`mailsync-bridge.ts:265-269`). |
| `need-bodies` | `ids`: array of string | `main.cpp:1066-1074` | Queues message bodies for fetch on the fg worker, then interrupts it. Sent by the app at `mailsync-bridge.ts:588`. |
| `sync-calendar` | none | `main.cpp:1076-1103` | Runs one calendar pass on its own thread; coalesced. Contacts are not included (`:1081-1084`). |
| `search-remote` | `searchId` (string, required, `SearchWorker.cpp:137-143`), `criteria` (object, required via `at()`, `:307`), `limit` (unsigned > 0, optional, `:277-281`), `gmailRaw` (string, optional, `:283`), `fetchLimit` (unsigned, optional, `:288-291`), `folderIds` (array, optional, `:742`) | `main.cpp:1105-1115`; `SearchWorker.cpp:275-310` | Partially verified. Results are emitted as `ProcessSearchResult` persist items (section 4). |
| `search-remote-cancel` | `searchId` | `main.cpp:1116-1118` | Cancels that search. |
| `test-crash`, `test-segfault` | none | `main.cpp:1119-1124` | Test harness only. |

Nothing else is accepted. There is no `config`, `update-account`, `shutdown` or `ping` message. Account secret updates flow the other way, from the engine to the app (`ProcessAccountSecretsUpdated`, section 4). Shutdown is EOF on stdin, which the engine tolerates for 30 seconds and then exits 141 (`main.cpp:1009-1012`). The app force-kills the process on quit (`README.md:101-104`).

**Acknowledgements on stdout.** After most commands, the main thread emits a `worker-state` record with `handled`, `count`, `interrupted`, `wake`, through `emitWorkerState` (`main.cpp:960-971`, `:1126-1128`). This is gated by `WORKER_STATE_EVENTS=1`, so clients never see it (`DeltaStream.cpp:247-252`).

**Account JSON** (`Models/Account.cpp:42-64`, checked by `main.cpp:1274-1285`). Required:
- `id` (string), `settings` (object), `provider` (string), `emailAddress` (string; read unchecked at `Account.cpp:78`).
- `settings` must contain: (`refresh_token` or `imap_password`), (`refresh_token` or `smtp_password`), `imap_port`, `imap_host`, `imap_username`, `smtp_port`, `smtp_host`, and `imap_allow_insecure_ssl` (boolean). The lines after `Account.cpp:64` were not read.
- Optional settings used elsewhere include `graph_send` (CLAUDE.md:334-336) and `*_certificate_sha256`.

**Identity JSON** (`Models/Identity.cpp:40-45`). Required: `emailAddress`, `token`. The literal `"null"` clears the global identity (`main.cpp:1305-1306`). `createdAt` is read for the base ID version (`Identity.cpp:47-55`, `main.cpp:1363`).

---

## 3. Task types and their fields

### 3.1 Lifecycle and status values

Status values are `local`, `remote`, `complete`, `cancelled`. They live in the `Task` table `status` column (`constants.h:223`) and the `status` key of the stored JSON (`Models/Task.cpp:25`, `:44-46`, `:81-84`).

- **Client-supplied.** The app sets `task.status = 'local'` before sending (`app/src/flux/mailsync-bridge.ts:447-454`). The engine does not set `local` itself. `Task(json)` copies the client's fields and does not default `status` (`Models/Task.cpp:31-33`).
- **Local phase** (`TaskProcessor::performLocal`, `TaskProcessor.cpp:777`): first `store->save(task)` at `:783` (persisted as-is, emits a `Task` persist). Then the per-type local code runs. On success it sets `remote` (`:869`). On `SyncException` it sets `complete` plus `error` (`:872-876`). On `SQLite::Exception` it logs and **rethrows** (`:877-884`), leaving the task `local`, which escapes to `abort()` (section 5). On other `std::exception` or unknown, `complete` with `error` (`:887-897`). Final `store->save(task)` at `:899`.
- **Remote phase** (`performRemote`, `TaskProcessor.cpp:904`): runs on the foreground thread from `SyncWorker::idleCycleIteration` (`SyncWorker.cpp:213-230`), which selects `status = "remote" AND rowid > ?` in a loop until empty. Pre-check `shouldCancel()` sets `cancelled` (`:913-914`). Otherwise per-type code, then `shouldCancel()` again sets `cancelled` (`:994-996`) or `complete` (`:998-999`). Any `SyncException` gives `complete` plus `error` (`:1003-1006`). `SQLite::Exception` rethrows and leaves `remote` (`:1008-1013`).
- **Error JSON** (`SyncException.cpp:107-114`): `{what, key, debuginfo, retryable, offline}`.
- **Unknown type** (`performLocal` else-branch, `TaskProcessor.cpp:~896`): logs and still becomes `remote`. `performRemote` logs and marks `complete` (`:~941-1000`).
- **Cleanup.** At launch, every `local` task for the account is deleted through `store->remove`, which emits `unpersist` (`TaskProcessor.cpp:731-740`, `:964-982` in MailStore). Completed and cancelled tasks are capped at 100 (`TaskProcessor.cpp:743-775`, run each foreground pass at `SyncWorker.cpp:211`).

**Retry and back-off.**
- No task is retried by the task layer. Remote failures end at `complete` (`TaskProcessor.cpp:1003-1006`). Retry is user-initiated, which the code states at `TaskProcessor.cpp:2643-2645`.
- HTTP layer: `PerformGraphRequest` retries throttled or unavailable responses after `Retry-After`, at most twice (`NetworkRequestUtils.hpp:68-71`).
- Sent-copy polling: `_waitForSentCopies` sleeps through `delays` (`TaskProcessor.cpp:2620-2631`); `_graphDraftWasSubmitted` retries with 1, 2, 4 second delays (`:2471-2475`).
- Sync-level: bg and fg loops sleep 120 s after a retryable failure (`main.cpp:320`, `:241`).
- Login rejected (`ErrorAuthentication`): retry after 30 s then 120 s, then exit (`main.cpp:169-206`).
- Calendar and contacts: Google quota sleeps 4 h (`main.cpp:411-413`); non-retryable sleeps 90 min (`:421-423`); auth 401/403 stops the thread (`:415-419`).

**What happens to a task if the engine crashes.**
- Crash during the local phase: the task row was already saved as `local` (`TaskProcessor.cpp:783`). Partial local writes roll back if they were inside a `MailStoreTransaction` (MailStore destructor rollback; the transaction is not committed). Non-transactional saves before the crash persist. On next launch the task is deleted, not retried (`TaskProcessor.cpp:731-740`).
- Crash during the remote phase: status stays `remote`. On next launch it is selected again by `SyncWorker.cpp:215` and re-run from the start. Non-send tasks have no guard, so they are re-executed.
- `SendDraftTask` is guarded. `performRemoteSendDraft` sets `_performRemoteRan` and saves the task before sending (`TaskProcessor.cpp:2646-2648`). After a crash, the re-run returns early (`:2646`), and `performRemote` then marks it `complete` (`:998-999`). **Inference:** a crash between the flag save and the SMTP/Graph send ends as `complete` with no send. The comment at `:2643-2645` says send tasks never run twice. The code does not show a recovery step.
- Crash inside `runListenOnMainThread`: process aborts (no catch for the local-phase rethrow).

### 3.2 Task JSON shape

Common fields: `id` (string), `aid` (string, the account ID; used by `Task::accountId()`, `TaskProcessor.cpp:790`), `status` (string), `__cls` (task class name, set by the app and by `Task(constructorName,...)` at `Models/Task.cpp:24`). `v` is forced to 0 by the engine. Engine-written fields are listed per type below.

"Required" means the code reads the key without a presence check, so absence throws and the task completes with an error. "Optional" means a `count()` or `is_*` guard. Where absence only matters if there are messages to act on, that is noted.

| Task (`__cls`) | Phase that uses it | Client fields | Engine writes back |
|---|---|---|---|
| **ChangeUnreadTask** | local, remote | `unread` bool, required if any message matched (`TaskProcessor.cpp:410`, `:417`). Selector: `threadIds[]` string or `messageIds[]` string; `threadIds` wins (`:1103-1121`). | none |
| **ChangeStarredTask** | local, remote | `starred` bool, same rule (`:428`, `:435`). Same selectors. | none |
| **ChangeFolderTask** | local, remote | `folder` object: `id` string required (`:545`), `role` string optional (`:546`), `path` for fallback (`:605`). `sourceFolderIds[]` optional (`:549-551`). `restorePlacements` object optional (`:540-541`). Same selectors. | `undoPlacements` `{messageId: [{folderId, bits}]}` (`:801`, `:598`) |
| **ChangeLabelsTask** | local, remote | `labelsToAdd[]`, `labelsToRemove[]` (optional; null iterates as empty). Each label object needs `role` string and `path` string (`_xgmKeyForLabel`, `TaskProcessor.cpp:631-639`). Same selectors. | none |
| **SyncbackDraftTask** | local only (remote is a no-op, `:929`) | `draft` object: `aid` and `hMsgId` required when `id` absent (`inflateClientDraftJSON`, `:1065-1066`); `id` optional; `body` string optional (stored to `MessageBody`, `:1358-1361`). | `draft` (via `inflateClientDraftJSON`) |
| **DestroyDraftTask** | local, remote | `messageIds[]` string, required (`:1389`). | `stubIds[]` (`:1435`) |
| **SendDraftTask** | remote only | `draft` object: `body` string required (`:2653`), `plaintext` bool required (`:2655`), `aid` required, `id` or `hMsgId` (`:1065`, `:2659-2661`), `subject`, `to[]`, `cc[]`, `bcc[]`, `replyTo[]`, optional `replyToHeaderMessageId`, `forwardedHeaderMessageId`. `perRecipientBodies` object optional; when present it must have `self` (`:2652`, `:2688-2689`). | `_performRemoteRan` (`:2647`), plus the draft and task are re-saved |
| **SyncbackMetadataTask** | local and remote | `modelId` string, `modelClassName` string (findGeneric accepts `message`, `thread`, `contact` only; others hit `assert(false)` and fall off, `MailStore.cpp:1557-1588`), `pluginId` string, `value` (any JSON; null is accepted), `modelHeaderMessageId` string optional. | `modelMetadataNewVersion` (`TaskProcessor.cpp:2090`) |
| **SyncbackCategoryTask** | remote only | `path` string required (`:2022`), `existingPath` string optional (rename; otherwise create). Path is normalised to the server delimiter and namespace prefix (`:2022-2038`). | `created` (model JSON or null, `:2049`, `:2069`) |
| **DestroyCategoryTask** | remote only | `path` string required (`:2139`). Deletes the folder and its children, deepest first (`:2136-2222` region). | none |
| **ChangeRoleMappingTask** | local (remote no-op) | `path` string, `role` string, both required (`:3070-3071`). Finds a Folder or Label by path and sets its role. | none |
| **ExpungeAllInFolderTask** | remote only | `folder` object: `path` string and `id` string, both required (`:3106-3107`). | none |
| **GetMessageRFC2822Task** | remote only | `messageId` string, `filepath` string, both required (`:3130-3131`). Writes an RFC 2822 file. | none |
| **GetManyRFC2822Task** | remote only | `folderId`, `folderPath`, `outputDir` strings, all required (`:3240-3242`). Output is per message. | `progress` (`:3397`), `result` (`:3419`); task is saved as it goes |
| **SendFeatureUsageEventTask** | remote only | `feature` string required (`:3059`). POSTs to identity (`/api/feature_usage_event`, `:3061-3064`). Skipped if no identity (`:3055-3057`). | none |
| **EventRSVPTask** | remote only | `ics`, `subject`, `to` must all be present or the task fails `missing-json` (`:3559-3560`). Optional `icsRSVPStatus`, `method`, `comment` (`:3567-3574`, `:3704-3705`). | none |
| **SyncbackEventTask** | local and remote | `calendarId` string required (`:1802`). `event` object: `id` optional (`:1805`); `ics` optional for an existing event (`:1814`), required for a new one (`:1848`); read in remote for an existing one (`:1936`). `rsvp` key presence optional (`:1921`). | `event.id` (`:1846`, `:1906`, `:1911`, `:1945`), `previousIcs` (`:1785`), `baseEtag` (`:1817`), `createdAnswer` read (`:1952`) |
| **DestroyEventTask** | local nothing; remote | `events[]` object, each with `id` string required (`:1965-1966`). | none |
| **SyncbackContactTask** | local and remote | `contact` object: `id` optional, rest is a Contact JSON (`:1723`, `:1730`). | `previousInfo` (`:1739`), `contact.id` (`:1751`) |
| **DestroyContactTask** | local and remote | `contacts[]` object, each with `id` string required (`:1475-1477`). | none |
| **ChangeContactGroupMembershipTask** | local and remote | `group.id` string required (`:1664`, `:1701`), `direction` string, `"add"` or else remove (`:1663`, `:1670`), `contacts[]` each with `id` (`:1660-1661`). | none |
| **SyncbackContactGroupTask** | local and remote | `group` object: `name` string required (`:1543`), `id` optional (`:1542`). | `group.id` for new groups (`:1551`, `:1597`), `googleResourceName` (`:1632`) |
| **DestroyContactGroupTask** | local and remote | `group.id` string required (`:1626`, `:1639`). | `googleResourceName` (`:1642-1646` reads it) |

Remaining notes:
- Gmail-only and Graph-only behaviour is gated by account provider (`:1467-1472`, `:1639-1649`).
- SyncbackMetadataTask's remote phase POSTs to `IDENTITY_SERVER/metadata/<accountId>/<modelId>/<pluginId>` with `{objectType, version, value, headerMessageId?}` (`TaskProcessor.cpp:2101-2127`, `NetworkRequestUtils.cpp:684`). Skipped if no identity (`:2103-2105`). This is network traffic to the identity service, not IMAP.
- The engine adds a `_performRemoteRan`, `stubIds`, `undoPlacements`, `previousIcs`, `baseEtag` and similar fields to the task object. These are persisted and streamed as part of the `Task` JSON.

---

## 4. Stdout change stream

**Line format.** One JSON object per line, flushed after each line (`DeltaStream.cpp:137-151`), in this shape:

```
{"modelClass":"<class>","modelJSONs":[<object>,...],"type":"persist"|"unpersist"|"metadata-expiration"}
```

Keys are emitted in lexicographic order, because `nlohmann::json` defaults to `std::map` (`Vendor/nlohmann/json.hpp:3526-3527`; serialiser at `DeltaStream.cpp:101-107`). CLAUDE.md:96-97 shows `type` first and is only cosmetically wrong.

**Lines are batches, not objects.** Each line is one `DeltaStreamItem` (`DeltaStream.cpp:36-50`): one `type`, one `modelClass`, and a list of model JSONs. The buffer is keyed by `modelClass` (`DeltaStream.hpp:54`, `:137-151`). Consecutive items with the same type and class are concatenated (`DeltaStream.cpp:69-77`, `:187-196`). Within an item, two saves of the same `id` merge their keys, so the later values win (`DeltaStream.cpp:79-99`). Flush delay is 500 ms for workers (`SyncWorker.cpp:80`, `MailStore.cpp:100`) and 5 ms for the main-thread store (`main.cpp:980`).

**Record types.**
- `persist`: full model JSON after `MailStore::save` (`MailStore.cpp:879-939`, `:939` emits `DeltaStreamItem(DELTA_TYPE_PERSIST, model)` which calls `toJSONDispatch`, `DeltaStream.cpp:52-56`).
- `unpersist`: `MailStore::remove` (`MailStore.cpp:964-986`, `:985`) and `remove<T>(Query)` (`MailStore.hpp:284-287`). **Both send the full model JSON**, not only `{id}` as CLAUDE.md:97 shows. No code path emits an id-only unpersist (grep for `DELTA_TYPE_UNPERSIST` and `DeltaStreamItem(`).
- `metadata-expiration`: `MetadataExpirationWorker.cpp:95`, full model JSON, `modelClass` is the model table name.
- Pseudo-models, all `type:"persist"`:
  - `ProcessState` `{accountId, id, connectionError}`, partial by design (`DeltaStream.cpp:224-238`). App handler: `mailsync-bridge.ts:508-510`.
  - `ProcessAccountSecretsUpdated` `[account JSON]` (`DeltaStream.cpp:210-214`; `XOAuth2TokenManager.cpp:148`). App handler `:512-515`.
  - `ProcessIdentityRefreshNeeded` `[]` (`DeltaStream.cpp:216-218`; `MetadataWorker.cpp:194`). App handler `:517-519`.
  - `ProcessSearchResult` `[{id, accountId, done, phase, threadIds, errors, ...}]` (`DeltaStream.cpp:220-222`; `SearchWorker.cpp:733`, `:802`). App handler `:521-523`.
- `worker-state` objects (test only, section 2).

**Model JSON shape.** Every model's JSON is `_data` plus `__cls` (`MailModel.cpp:113-120`). Common keys: `id`, `aid` (account ID), `v` (version, incremented on each save at `MailStore.cpp:882`). `__cls` is the table name, or the task class name for `Task` (`Task.cpp:24`).

**Full versus partial objects.** There is no `partial` flag. The rules are:
- Every model is streamed whole by `toJSONDispatch`, which for `Message` adds conditional keys (`Models/Message.cpp:604-624`):
  - `body` only when a body was just fetched; `fullSyncComplete: true` only in that case.
  - `rulesReady: true` only on the one save that triggers mail rules.
  - `headersSyncComplete: true` only when `v == 1`.
- Because of key merging (`DeltaStream.cpp:86-94`), a consumer must treat an absent `body`, `rulesReady`, `fullSyncComplete` or `headersSyncComplete` as "not included in this delta", not "removed". CLAUDE.md:92 documents `rulesReady`.
- `ProcessState` is the only record that is partial by construction.

**Non-delta lines on stdout** (consumers must tolerate these):
- Prompts: `"\nWaiting for Account JSON:\n"` and `"\nWaiting for Identity JSON:\n"` (`main.cpp:1269`, `:1301`).
- Migration progress text (`MailStore.cpp:237`, `:361`, `"Running " + verb`), and the final `{"error": ...}` JSON for `migrate`/`reset` (`main.cpp:664-675`).
- The JSON result for `test` (`main.cpp:600-620`, `:629-662`) and `install-check` (`:950-957`).
- In `sync` mode with `--orphan`, spdlog output goes to stdout (`main.cpp:1323` disables the file sink; the stdout sink is added at `:1351-1356`). The stderr sink at `critical` level is always added (`main.cpp:1357-1359`).
- Engine exception reports to stderr begin with `*** Mailspring Sync` (`Vendor/StanfordCPPLib/exceptions.cpp:647`, `:698`, `:769`), which the app parses (`app/src/flux/mailsync-process.ts:118`).

---

## 5. SQLite mail database

**Location.** `$CONFIG_DIR_PATH/edgehill.db` (`MailStore.cpp:94`). Shared by every account's process. The app reads the same file (`app/src/flux/stores/database-store.ts:90-92`, `:58`).

**Open and pragmas** (`MailStore.cpp:92-124`):
- `BEGIN IMMEDIATE TRANSACTION` used for transactions (`:92`).
- `setBusyTimeout(60 * 1000)` (`:107`).
- `journal_mode = WAL` (`:114`).
- `main.page_size = 4096` (`:115`), `main.cache_size = 10000` (`:116`), `main.synchronous = NORMAL` (`:117`).
- `journal_size_limit = 67108864` (`:124`).
- `user_version` set to `CURRENT_VERSION = 17` (`MailStore.cpp:127`, `:~291`). Migrations are numbered V1 to V17 in `constants.h` and run in `MailStore::migrate` (`MailStore.cpp:~ 215-300`).
- `VACUUM` every 30 days (`MailStore.cpp:129`, `VACUUM_TIME` key in `_State`, `MailStore.cpp:128`).
- Temp directory set to `CONFIG_DIR_PATH` (`main.cpp:1245`).

The app opens the file with `readonly: true`, `timeout: 10000` (`database-store.ts:58`; also `database/database-agent.js:13`). It sets `journal_mode = WAL`, `main.page_size = 8192`, `main.cache_size = 20000`, `main.synchronous = NORMAL`, and `mmap_size = 2147418112` (`database-store.ts:60-75`). Its non-SELECT statements also go through `run` on the readonly handle (`database-store.ts:284-317`), so app-side writes fail.

**Tables.** Model tables have a `data` column holding the full JSON, plus queryable columns. Current columns (DDL in `constants.h` plus later `ALTER`s, and `columnsForQuery` in `Models/*.cpp`):

| Table | `data` type | Queryable columns (from `columnsForQuery`) | Notes |
|---|---|---|---|
| `Message` | TEXT | `id, data, accountId, version, headerMessageId, subject, gMsgId, date, draft, unread, starred, threadId` (`Models/Message.cpp:499`) | DDL also has `gThrId` and `replyToHeaderMessageId` (`constants.h:186-199`, V10 rebuild `:318-349`). `save()` never writes them (not in `columnsForQuery`). UNVERIFIED whether any reader uses them. Location columns were removed in V10; placements live in `MessageFolder`. |
| `Thread` | TEXT | `id, data, accountId, version, gThrId, unread, starred, inAllMail, subject, lastMessageTimestamp, lastMessageReceivedTimestamp, lastMessageSentTimestamp, firstMessageTimestamp, hasAttachments` (`Models/Thread.cpp:342`) | DDL also has `snippet`, `participants`, `isSearchIndexed` (`constants.h:133-150`). Not in `columnsForQuery`. |
| `Folder` | TEXT | `id, data, accountId, version, path, role` (`Models/Folder.cpp:62`) | |
| `Label` | TEXT | Inherits `Folder::columnsForQuery` (`Models/Label.hpp:24`, no override in `Label.cpp`). | |
| `Contact` | BLOB | `id, data, accountId, version, refs, email, hidden, source, etag, bookId` (`Models/Contact.cpp:170`) | |
| `ContactBook` | BLOB | `id, accountId, version, data` (`Models/ContactBook.cpp:75`) | |
| `ContactGroup` | BLOB | `id, accountId, version, data, name, bookId` (`Models/ContactGroup.cpp:65`) | |
| `Event` | BLOB | `id, data, icsuid, recurrenceId, accountId, etag, calendarId, recurrenceStart, recurrenceEnd` (`Models/Event.cpp:218`) | Rebuilt at V6, `constants.h:236-240`. |
| `Calendar` | BLOB | `id, data, accountId` (`Models/Calendar.cpp:119`) | |
| `Task` | BLOB | `id, data, accountId, version, status` (`Models/Task.cpp:78`) | |
| `File` | BLOB | `id, data, accountId, version, filename` (`Models/File.cpp:127`) | |
| `Account` | BLOB | none; `Account::columnsForQuery` asserts (`Models/Account.cpp:215-217`) | Table is created (`constants.h:184`) but the model is never persisted. UNVERIFIED whether anything writes it. |

Non-model tables (no `data` column, not "full JSON copies"):
- `MessageFolder`: one row per physical copy. `(rowid, accountId, messageId, folderId, remoteUID, unread, starred, draft, remoteXGMLabels, pendingFolderId)` (`constants.h:272-282`). Unique index `MessageFolderUIDIndex` on `(accountId, folderId, remoteUID) WHERE remoteUID > 0`.
- `MessageOrphan(messageId PK, accountId, since)` (`constants.h:283-288`).
- `MessageBody(id PK, value TEXT, fetchedAt)` (`constants.h:213`, V3 `:227`).
- `ThreadReference(threadId, accountId, headerMessageId)` WITHOUT ROWID, PK `(accountId, headerMessageId, threadId)` (`constants.h:161-165`; rebuilt V14).
- `ThreadCategory(id, value, inAllMail, unread, lastMessageReceivedTimestamp, lastMessageSentTimestamp)` PK `(id, value)` (`constants.h:167-175`). This is the folder/label join for threads.
- `ThreadCounts(categoryId PK, unread, total)` (`constants.h:180`).
- `ModelPluginMetadata(id, accountId, objectType, value, expiration)` (`constants.h:207`).
- `DetatchedPluginMetadata(objectId, objectType, accountId, pluginId, value BLOB, version)` (`constants.h:211`).
- `ContactContactGroup(id, value)` (`constants.h:255`).
- `_State(id PK, value TEXT)`: key-value store, used for `VACUUM_TIME`, `graph-contacts-delta-<accountId>` and similar (`MailStore.cpp:758-776`; CLAUDE.md:335-344).
- FTS5 virtual tables: `EventSearch`, `ThreadSearch`, `ContactSearch` (`constants.h:111`, `:182`, `:219`; rebuilt V14 `:392-393`).

**Indexes** (all `IF NOT EXISTS`, names per CLAUDE.md:284):
- Thread: `ThreadDateIndex(lastMessageReceivedTimestamp DESC)`, `ThreadUnreadIndex` and `ThreadUnifiedUnreadIndex` (partial, `unread=1 AND inAllMail=1`), `ThreadStarredIndex` and `ThreadUnifiedStarredIndex` (partial), `ThreadGmailLookup(gThrId) WHERE gThrId IS NOT NULL`, `ThreadIsSearchIndexedIndex`, `ThreadIsSearchIndexedLastMessageReceivedIndex` (`constants.h:152-159`).
- ThreadCategory: `ThreadCategory_val_id` (UNIQUE on `value, id`), `ThreadListCategoryIndex`, `ThreadListCategorySentIndex` (`constants.h:176-178`).
- Message: `MessageListThreadIndex(threadId, date)`, `MessageListHeaderMsgIdIndex(headerMessageId)`, `MessageListDraftIndex` and `MessageListUnifiedDraftIndex` (partial on `draft=1`), `MessageListDateIndex(accountId, date DESC)` (`constants.h:202-205`, `:350-364`).
- MessageFolder: `MessageFolderUIDIndex`, `MessageFolderMessageIndex(messageId)` (`constants.h:359-360`).
- MessageOrphan: `MessageOrphanSinceIndex(accountId, since)` (`constants.h:361`).
- Event: `EventIsSearchIndexedIndex`, `EventETag(calendarId, etag)`, `EventUID(accountId, icsuid)`, `EventRecurrenceId(calendarId, icsuid, recurrenceId)` (`constants.h:109`, `:239`, `:244`, `:262`).
- Contact: `ContactEmailIndex`, `ContactAccountEmailIndex`, `ContactBrowseIndex(hidden, refs, accountId)` (`constants.h:216-217`, `:253`).
- Task: `TaskByStatus(accountId, status)` (`constants.h:233`).
- ModelPluginMetadata: `ModelPluginMetadata_id`, `ModelPluginMetadata_expiration` (partial on `expiration IS NOT NULL`) (`constants.h:208-209`).

**Save semantics.** `save()` increments `v` first. `v == 1` after increment means INSERT with `columnsForQuery`. `v > 1` means UPDATE of the same columns, keyed by `id` (`MailStore.cpp:882-919`). `data` is `toJSON().dump()` (`MailModel.cpp:127-135`). Deltas are queued in transactions and flushed on commit (`MailStore.cpp:859-877`).

---

## 6. Other stdin control messages

Listed in section 2. Summary: `wake-workers`, `need-bodies`, `sync-calendar`, `search-remote`, `search-remote-cancel`, `cancel-task`, and the test-only `test-crash` and `test-segfault`. There is no shutdown, config or account-update message. Shutdown is stdin EOF for 30 seconds (`main.cpp:1009-1012`). Account secret updates go out on stdout (`ProcessAccountSecretsUpdated`).

---

## 7. PRD claims

**(a) One engine process per account.** Holds. `main` reads one account JSON (`main.cpp:1269-1279`). The app keeps one client per account in `this._clients[account.id]` (`app/src/flux/mailsync-bridge.ts:382`). Caveat: each process runs about six threads, and all processes share `edgehill.db`.

**(b) Tasks are newline-separated JSON on stdin.** Holds for framing (`DeltaStream.cpp:119-135`). Qualification: each task must be wrapped as `{"type":"queue-task","task":{...}}` (`main.cpp:1021-1022`). A bare task line is ignored. The first two stdin lines are account and identity JSON when they are not passed as arguments (`main.cpp:1269`, `:1301`).

**(c) Each task has local and remote phases.** Holds, with two qualifications. First, a local failure completes the task and skips remote (`TaskProcessor.cpp:872-876`). Second, several tasks have empty phases: `SendDraftTask` and `GetMessageRFC2822Task` have an empty local phase, and `SyncbackDraftTask` and `ChangeRoleMappingTask` have an empty remote phase (`TaskProcessor.cpp:819-822`, `:929`, `:949-950`).

**(d) Changed objects are written to stdout as newline-separated JSON.** Holds for model changes, but with a correction. A line is a batch of objects of one type and one `modelClass`, not one object per line (`DeltaStream.cpp:137-151`). Stdout also carries non-JSON text (prompts, migration output, `--orphan` logs, and in `test`/`reset` a trailing JSON result). See section 4.

**(e) Only the engine writes the database; the app opens it read-only in WAL mode.** Holds for the app. The app opens `readonly: true` and runs WAL pragmas (`app/src/flux/stores/database-store.ts:58-63`). Writes from the app would fail and are not used. Caveat: the engine is not a single writer. Each account's process is a read-write writer to the same `edgehill.db`, coordinated by `BEGIN IMMEDIATE` and a 60-second busy timeout (`MailStore.cpp:92`, `:107`).

**(f) Tables hold a full JSON copy in a `data` column plus queryable columns.** Holds for model tables (section 5). It does not hold for `MessageFolder`, `MessageOrphan`, `ThreadCategory`, `ThreadCounts`, `ThreadReference`, `MessageBody`, plugin-metadata tables, `_State`, or the FTS tables. `Message.data` has no body. `MessageBody` holds it. Some DDL columns (`Message.gThrId`, `replyToHeaderMessageId`, `Thread.snippet`) are not written by `save()`.

**(g) Gmail is synced over IMAP using All Mail, Spam and Trash, with labels via X-GM-LABELS.** Holds. Mailboxes flagged All, Spam or Trash become `Folder` rows that the sync loop walks (`SyncWorker.cpp:1000-1010`, `:371`). Every other Gmail mailbox becomes a `Label` (`SyncWorker.cpp:1000-1010`, `MailUtils.cpp:375-384`). Gmail keeps exactly one placement per message, in one of the three folders (`MailProcessor.cpp:320-324`, CLAUDE.md:224). Labels are written through `storeLabelsByUID` (`TaskProcessor.cpp:668-700`). `README.md:97-99` and `CLAUDE.md:330-331` agree.

**Summary of PRD verdicts.** No PRD claim is flatly false. (b) needs the `queue-task` envelope. (c) needs the "phase may be empty or skipped" qualification. (d) is wrong as written. Lines are batches, and stdout is not pure JSON. (e) needs the multi-writer caveat. (f) holds only for model tables.

---

## 8. Documentation discrepancies found

- CLAUDE.md:97 says `unpersist` carries `[{"id": ...}]`. The code sends full JSON (`MailStore.cpp:985`, `MailStore.hpp:286`).
- CLAUDE.md:96 and README.md:40-45 describe one JSON object per line. The actual unit is a batch (`DeltaStream.cpp:36-50`).
- CLAUDE.md:109 lists stdin commands `queue-task, cancel-task, wake-workers, need-bodies`. The code also handles `sync-calendar`, `search-remote`, `search-remote-cancel`, `test-crash`, `test-segfault` (`main.cpp:1076-1128`).
- CLAUDE.md:62 lists modes `sync, test, reset, migrate`. The code also has `install-check`, and `main.cpp:159` lists `calendar`, which has no code path.
- `engine-src/docs/CODE_REVIEW_TASKPROCESSOR.md` omits `SyncbackEventTask`, `DestroyEventTask`, `GetManyRFC2822Task`, and names `EventRSVPTask` as `SendRSVP`. Its line numbers are stale.
- `app-src` passes `--info <email>` (`mailsync-process.ts:228`). The engine ignores it. Harmless but unneeded.

## 9. Open items (UNVERIFIED)

- `_moveMessagesResilient`, `_resolveNewUIDs` and the retry loops inside IMAP move/flag tasks were not read line by line.
- `SearchWorker` payload beyond the keys listed in section 2 was only partly read (`SearchWorker.cpp:275-310`, `:733`, `:802`).
- `performRemoteGetManyRFC2822` progress and result shape beyond the lines cited (`TaskProcessor.cpp:3239-3420`) was not read in full.
- Whether the `Account` table is written by any path (no write found in the lines read).
- The exact JSON that the app sends for each task type, beyond `status`, `aid`, `id` and the `__cls` class name (`app/src/flux/mailsync-bridge.ts:447-456`). Task classes live in the app's `flux/tasks` directory (not read).
- `Event` model's JSON keys beyond the columns listed.
- Whether `MailStore::migrate` for V1 through V17 has any side effects visible to a client beyond the `Running Setup` line (`MailStore.cpp:226-304`).
