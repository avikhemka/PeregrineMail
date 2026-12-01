# How the Mailspring app drives the mailsync engine

Scope: app side only. Paths are relative to `app-src/app/src/` unless noted. Engine source (`app-src/mailsync/`) was not analysed, so engine-side behaviour is marked UNVERIFIED.

Key files:
- `mailsync-process.ts` (588 lines): child-process wrapper, one instance per spawn.
- `flux/mailsync-bridge.ts` (615 lines): per-account client map, restart policy, message routing.
- `flux/stores/task-queue.ts`: local-phase and remote-phase promises.
- `key-manager.ts`: keychain-backed secrets.

## 1. Spawn

- **Binary path**: `path.join(resourcePath, 'mailsync')`, with `app.asar` replaced by `app.asar.unpacked` (`mailsync-process.ts:156`). `resourcePath` comes from `AppEnv.getLoadSettings()` (`mailsync-bridge.ts:366-374`).
- **Spawn call**: `spawn(this.binaryPath, args, { env })` (`mailsync-process.ts:230`). No `cwd` and no `stdio` option are passed, so the child inherits the parent's cwd and gets Node's default pipes for stdin, stdout and stderr (`:230`). Inherited cwd and default pipes are standard Node behaviour, not verified against the engine.
- **Args** (`mailsync-process.ts:223-229`):
  - `--mode <mode>` (always).
  - `--verbose` (only when verbose logging is on, `:224-226`).
  - `--info <emailAddress>` (only when `this.account` is set, `:227-229`).
- **Modes seen**: `sync` (`:407`), `migrate` (`:539`, no account, from `browser/application.ts:123-124`), `reset` (`:555`), `test` (`:559`).
- **Env** (`mailsync-process.ts:212-221`). It is built on a null-prototype object copied from `process.env`, plus:
  - `CONFIG_DIR_PATH` = `configDirPath`.
  - `GMAIL_CLIENT_ID` and `GMAIL_CLIENT_SECRET` (from `onboarding-constants`).
  - `IDENTITY_SERVER` = `'unknown'`, or `rootURLForServer('identity')` when running in the renderer (`:218-220`).
- **One process per account**: `MailsyncBridge._clients` is keyed by `accountId` (`mailsync-bridge.ts:141`). `_launchClient` creates a new `MailsyncProcess` per account and stores it synchronously, "so we never spawn two" (`:381-382`). `ensureClients` (`:207-227`) launches a client for every account that lacks one and kills clients whose account was deleted (`:224-226`). `resetCacheForAccount` creates a separate reset-mode client that replaces the sync client in the map (`:307-315`).

## 2. Account configuration sent to the engine (stdin)

- **Timing**: the config is written on the first stdout chunk, not at spawn (`mailsync-process.ts:243-249`, `stdout.once('data')`). The engine must therefore print something to stdout before it receives its config. This is a startup dependency to preserve in Peregrine. The write happens only when `this.account` is set.
- **Format**: two newline-terminated JSON lines (`:245-248`):
  1. `JSON.stringify(this.account)`.
  2. `JSON.stringify(this.identity)`.
- **Account object**: `fullAccountJSON = (await KeyManager.insertAccountSecrets(account, keys)).toJSON()` (`mailsync-bridge.ts:384`, assigned at `:393`). The `Account` model attributes are `name`, `provider`, `emailAddress`, `settings`, `label`, `autoaddress`, `aliases`, `defaultAlias`, `syncState`, `syncError`, `authedAt`, `color` (`flux/models/account.ts`, attribute list). `id` comes from the base model.
- **Settings keys** (`flux/models/account.ts:96-119`): `imap_host`, `imap_port`, `imap_username`, `imap_password`, `imap_allow_insecure_ssl`, `imap_security` (`'SSL / TLS' | 'STARTTLS' | 'none'`), `smtp_host`, `smtp_port`, `smtp_username`, `smtp_password`, `smtp_allow_insecure_ssl`, `smtp_security`, `imap_certificate_sha256?`, `smtp_certificate_sha256?`, `refresh_token`, `graph_send?` (Microsoft only), `container_folder`.
- **Secret injection** (`key-manager.ts:76-85`): `imap_password`, `smtp_password` and `refresh_token` are read from the keychain hash under the keys `${emailAddress}-imap`, `${emailAddress}-smtp` and `${emailAddress}-refresh-token`.
- **Identity object**: `IIdentity` (`mailsync-process.ts:14`). The `Identity` model (`flux/models/identity.ts:17-21`) has `id`, `token`, `firstName`, `lastName`, `emailAddress`. The full field list is UNVERIFIED. It is obtained from `IdentityStore.identity()` (`mailsync-bridge.ts:394`).
- **Other stdin messages**: every message is `JSON.stringify(json) + '\n'` (`mailsync-process.ts:521-524`). Types the app sends:
  - `queue-task` with the task object (`mailsync-bridge.ts:456`).
  - `cancel-task` with `taskId` (`:476`).
  - `need-bodies` with `ids` (`:588`).
  - `wake-workers` (`:268`).
  - `sync-calendar` (`:285`).
- **Stdin buffer**: `highWaterMark` is 1 MB (`mailsync-process.ts:232-239`).

## 3. OAuth tokens

- **The app does not refresh tokens.** No refresh-grant code was found in `app/src`. `oauth-revocation.ts:40-44` only posts the stored refresh token to a revocation endpoint when an account is removed.
- **Initial delivery**: the stored `refresh_token` reaches the engine as `settings.refresh_token` in the stdin account JSON (see section 2). No access token is stored or sent by the app. Redaction lists `access_token` (`mailsync-process.ts:266`), but nothing in the app sets it.
- **Access token origin**: UNVERIFIED. The engine presumably derives it from the refresh token plus `GMAIL_CLIENT_ID` and `GMAIL_CLIENT_SECRET` from the env (`:214-215`). Confirm in the engine.
- **Rotated tokens, engine to app**: the engine emits a `ProcessAccountSecretsUpdated` delta. The bridge handles it at `mailsync-bridge.ts:512-515`. It calls `KeyManager.extractAndStoreAccountSecrets` (`key-manager.ts:59-74`), which writes `imap`, `smtp` and `refresh-token` to the keychain and strips the secrets from the account object.
- **Rotated tokens, app to engine**: no live push. No stdin message type updates secrets. The engine keeps its in-memory token until restart. On the next spawn, `insertAccountSecrets` (`mailsync-bridge.ts:384`) reads the keychain again.
- **Redaction**: `_stripSecrets` (`mailsync-process.ts:262-285`) redacts the four JSON keys and literal cached values before any log or error leaves the process.

## 4. Stdout parsing

**Streaming path (`sync()`, `mailsync-process.ts:406-515`)**:
- Each stdout chunk is decoded with `data.toString()` and appended to `outBuffer` (`:411-419`). There is no `StringDecoder`, so a multi-byte UTF-8 character split across chunks would be corrupted. Worth fixing in Peregrine.
- When the chunk contains `\n`, the buffer is split. Complete lines are emitted as `'deltas'` (`:421-425`), and the trailing partial line stays in the buffer.
- Stderr is kept as `errBuffer = lastLoggedException(...)`, capped at 100 KB (`:428-441`, helper at `:127-130`).

**Bridge parse (`mailsync-bridge.ts:480-542`, `_onIncomingMessages`)**:
- Empty lines are skipped (`:482`).
- Lines not starting with `{` are logged and skipped. `Waiting for…` lines are skipped silently (`:485-490`).
- `JSON.parse` failure is logged and the line is skipped. It is not fatal (`:492-498`).
- Lines missing `type`, `modelJSONs` or `modelClass` are logged and skipped (`:500-504`).
- Special classes are handled inline: `ProcessState` (`:508-511`), `ProcessAccountSecretsUpdated` (`:512-515`), `ProcessIdentityRefreshNeeded` (`:517-520`), `ProcessSearchResult` (`:521-524`).
- Other messages are rebroadcast to other windows (`:527`).
- `convertDeltaModels` (`:34-54`) drops entries that fail to inflate and reports the first failure per class to Sentry.
- Records become `DatabaseChangeRecord`s (`:529-540`, `:544-563`).

**Exit-time parse (`onStreamCloseOrExit`, `:470-504`)**:
- The leftover `outBuffer` is parsed with `JSON.parse`. Failure only warns (`:486-487`).
- If the parsed object has `error`, that becomes the exit error. Otherwise the buffer is emitted as deltas (`:489-495`).
- Any non-empty stderr sets `error` on the close event, even on exit code 0 (`:498-500`).

**One-shot modes (`_spawnAndWait`, `:287-385`)**:
- `lastJSONResponse` (`:103-115`) scans stdout backwards for the last line that starts with `{` and parses.
- Exit code 0 resolves. Non-zero with a JSON `error` rejects with a mapped message and flags (`:328-377`).
- No JSON at all rejects with `_buildCrashError` (`:392-399`).

## 5. Restart, back-off, shutdown, dead-engine detection

**Restart** (`mailsync-bridge.ts:397-421`, the client `'close'` handler):
- The client is removed from the map (`:404`). `OnlineStatusStore.onSyncProcessExited` is called (`:405`).
- `SIGTERM` exits are ignored and not restarted (`:406-408`).
- The crash is recorded (`:409`).
- If `tooManyFailures`, the account is marked `SYNC_STATE_AUTH_FAILED` or `SYNC_STATE_ERROR` with `syncError` (`:411-417`).
- Otherwise `ensureClients()` runs immediately (`:419`). There is **no delay or exponential back-off**. `ensureClients` is `_.throttle(…, 100)` (`:207-227`), so relaunch is at most throttled to 100 ms.

**Crash tracker** (`:23`, `:68`, `:85-137`):
- `MAX_CRASH_HISTORY = 10`.
- Too many failures if there are 5 or more exits within 5 minutes (`:126`), or 2 or more auth failures within 30 minutes (`:68`, `:116-127`).
- `isAuthFailureExit` (`:56-66`) matches 401, 403, `invalid_grant`, `ErrorAuthentication` and `ErrorCertificate`.
- Once tripped, no restart happens until `forgetCrashes`. That is triggered by a forced relaunch (`:386-387`), restart from the UI (`:232-240`), or app restart (doc comment `:75-79`).
- The key is `JSON.stringify({id, settings, authedAt})` (`:105-107`). Changing settings or re-authing resets the count.
- At launch, a tripped account is silently not started (`:388-391`).

**Shutdown and cancel**:
- `kill()` is `this._proc.kill()`, which sends SIGTERM by default (`mailsync-process.ts:401-404`).
- On quit, `_onReadyToUnload` kills every client and clears the map (`mailsync-bridge.ts:609-614`).
- `_onBeforeUnload` delays quit by 400 ms when other windows are open so drafts can save (`:592-607`).
- `cancel-task` is a per-task cancel sent over stdin (`:476`), not a process kill.

**Dead-engine detection**:
- Child `'error'` event: `code: -1`, close emitted (`mailsync-process.ts:506-512`).
- Child `'close'` and `'exit'` both call `onStreamCloseOrExit`, guarded by `cleanedUp` (`:513-514`, guard at `:471`). The first event to fire wins. `'exit'` can fire before stdout is fully drained, so the exit-time parse may run on incomplete data. This is a race to avoid. `_spawnAndWait` uses only `'close'` (`:316`).
- Stdin `'error'` (EPIPE): kill and emit close with `code: -2` (`:461-467`).
- `sendMessage` write failure with "socket has been ended" or EPIPE: kill and emit close with `code: -2` (`:523-533`).
- Child `'error'` is only logged in sync mode, to avoid an unhandled EventEmitter throw (`:451-453`).
- No heartbeat or watchdog was found in the files read. UNVERIFIED for the whole app.

## 6. Task queueing

- **Entry**: `Actions.queueTask` (`flux/actions.ts:112`) reaches `MailsyncBridge._onQueueTask` (`mailsync-bridge.ts:432-457`). It validates the registry entry, `id` and `accountId`, then calls `willBeQueued()`. It sets `status = 'local'` and `origin` (`:451-454`), then sends `{type:'queue-task', task}` to the account's client (`:456`).
- **No client**: `sendMessageToAccount` shows an error dialog and drops the task (`:289-300`). The task is not queued.
- **Persistence**: `TaskQueue` is a DB-backed store. It subscribes to a `Task` query (`flux/stores/task-queue.ts:63-68`) and rebuilds `_queue` and `_completed` in a 150 ms throttle (`:70-95`).
- **Local-phase signal**: the engine writes the Task row back as a `persist` change. `_onIncomingChangeRecord` (`mailsync-bridge.ts:550-561`) calls `onError` or `onSuccess` once the status is complete. `hasRunLocally()` is `status !== 'local'` (`flux/tasks/task.ts:63-65`).
- **Resolution**: `_onQueueChangedDebounced` (`task-queue.ts:76-83`) resolves every `_waitingForLocal` entry whose task `hasRunLocally()`, with the DB row.
- **Where the UI waits**: `waitForPerformLocal` (`task-queue.ts:130-145`) returns immediately if already local-run (`:137-140`), or under `PLAYWRIGHT` (`:133-135`). Otherwise it pushes a resolver (`:142-144`). It never rejects and has no timeout. Call sites:
  - `flux/stores/draft-store.ts:232` (reply): waits, then `Actions.sendDraft`.
  - `flux/stores/draft-store.ts:407` (draft sync): waits before `_onPopoutDraft`.
  - `flux/stores/draft-editing-session.ts:472` and `:535`.
  - `flux/stores/undo-redo-store.ts:102` and `:127`.
  - `mail-rules-processor.ts:282-287`: races against `PERFORM_LOCAL_TIMEOUT_MS = 10000` (defined at `mail-rules-processor.ts:24`).
- **Remote phase**: `waitForPerformRemote` (`task-queue.ts:147-161`) resolves when the task reaches `_completed`, which includes `complete` and `cancelled` (`:71`, `:85-92`).
- **Cancel race**: `draft-store.ts:670-672` notes that the local-phase promise can resolve on cancel before the draft row commits, so it retries once after 150 ms.

**Summary of the PRD question**: the upstream UI waits on `TaskQueue.waitForPerformLocal` in the callers listed above, not inside the bridge. The promise resolves when the DB row's status leaves `'local'`, which arrives via the engine's `persist` delta. Resolution is never a rejection, so failures surface through `task.error` and `onError`.

## UNVERIFIED items
- Full `IIdentity` field list beyond `id`, `token`, `firstName`, `lastName`, `emailAddress`.
- Whether the engine derives the access token from the refresh token and client credentials.
- Whether the engine persists rotated tokens itself.
- Process `cwd` and stdio defaults, beyond Node defaults.
- Engine-side handling of stdin lines and of `Waiting for` output.
- Whether any watchdog exists outside the files read.
