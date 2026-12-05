# Mailspring-Sync engine protocol (Peregrine contract)

Status: M0, written from source and corrected after an adversarial review (`build/m0-review.json`).
Runtime-verified items are marked in `docs/m0-findings.md`. The Rust must-dos are collected in §8.

This is the contract the Peregrine Rust core is built against: how to launch the
`mailsync` engine, what goes in on stdin, what comes out on stdout, and what the
mail database looks like. Treat it as the source of truth and update it whenever
the engine pin changes.

## 0. Pinned engine, sources and citations

**Pinned engine: Mailspring-Sync `e735c44bc1e92325aed8d54f77a86f0274460048` (upstream master,
2026-11-26)**, plus `patches/engine/0001-0015`. It is 15 bug-fix commits past `beea1db`, the
commit the Mailspring 2.0.0 app records as its `mailsync` submodule (the M0 pin; the bump and
what it changes are below). `scripts/fetch-engine.sh` checks it out and commits the patches on
top in `third_party/Mailspring-Sync-build`. Build and runtime evidence: `docs/engine-build.md`.

| Tag | Path | Version |
|---|---|---|
| `E:` | Mailspring-Sync engine, C++. **Line numbers refer to the pinned `e735c44`, unpatched** (remapped from `beea1db` through `git diff -U0 beea1db e735c44` when the pin moved; no cited line fell inside a changed hunk). Read them with `git -C third_party/Mailspring-Sync-build show e735c44:<path>` (that checkout is created by `scripts/fetch-engine.sh`; each patch is a commit on top of `e735c44`, so `git show e735c44:<path>` gives the unpatched lines and `git log -p e735c44..HEAD` the patches). | `e735c44` |
| `A:` | `third_party/Mailspring/app/` (Mailspring client, TS) | `app/package.json` 2.0.0, commit `aefbe60` |

Citations look like `E:MailSync/main.cpp:1021`. In the patched tree
(`third_party/Mailspring-Sync-build`), line numbers in the files the patches touch shift by a
few lines (`main.cpp`, `DAVWorker.cpp`, `MetadataWorker.cpp`, `NetworkRequestUtils.*`,
`TaskProcessor.cpp`, `SyncWorker.cpp`, `MailUtils.*`, `MailProcessor.cpp`, `Models/Message.*`).

**What the bump from `beea1db` (M0) to `e735c44` changed** (2 Dec 2026, re-checked against the
full diff). `git diff beea1db e735c44 --stat -- MailSync` changes only these files:
`DAVWorker.cpp/.hpp`, `DavXML.cpp`, `NetworkRequestUtils.cpp/.hpp`, `SyncException.cpp`,
`SyncWorker.cpp`, `TaskProcessor.cpp` and `main.cpp`. `constants.h`, `MailStore.*`,
`DeltaStream.*`, the models and every other file cited here are identical at both commits.

The 15 commits leave the following **unchanged**: the schema (`CURRENT_VERSION = 17`, no
`Vn_SETUP_QUERIES` change), the CLI arguments and environment variables, the stdin commands,
the delta format, the task set and the task data keys. The behaviour differences that matter
to this document:

- `854270d`: `DestroyCategoryTask` also deletes the folder's subfolders (deepest first, read
  from LIST). If any child holds a role (Trash, Sent, Snoozed...) nothing is deleted and the
  task fails with the **new error key `folder-has-role-children`** (non-retryable; debuginfo
  names the child). At `beea1db` it deleted only the named folder.
- `dba9d81`: a contacts failure no longer stops calendar sync (logged as
  `-X Contact sync failed; retrying on the contact cadence`). At `beea1db`, a contacts 401/403
  ended the calContacts thread for the session; mail was unaffected.
- `13fc8ce`: a non-UTF-8 server response no longer aborts the process. `SyncException` key and
  debuginfo are made valid UTF-8 (invalid bytes become `?`), so task `error` JSON is always
  valid UTF-8.
- `c11ac48`: a refused STATUS before IDLE no longer stores zeroed counters (no spurious
  re-fetch of the inbox); it logs a warning and still IDLEs.
- `2399b4b`: a task's release can no longer drive a message's unsaved-changes counter (`_suc`)
  below zero, which had left `_sa` 24 h ahead after the next task.
- `6deee59`, `95f04e9`: insert throttling in `syncFolderUIDRange` uses wall time (yield 50 ms
  every 500 ms), so other writers to `edgehill.db` (the Rust core never writes it, but other
  accounts' engines do) get the write lock during a big initial sync.
- `f5bb723`, `4898f4f`, `66b3b0a`, `9e743df`, `b12aa4d`, `e735c44`: CardDAV/CalDAV discovery
  and fetch fixes (retry discovery after a network failure, pick the user's own address book,
  fetch events by the listed href, skip discovery when the guessed root redirects). They can
  change which Contact/Event rows a DAV account gets, not their shape. `4898f4f` also makes
  the existing key `Unable to parse CalDav XML` retryable (it was thrown as a pointer and
  non-retryable) and its debuginfo is now the URL, size and a preview, not the whole body. Peregrine's two
  providers do not use the generic DAV path (v1 has no calendar/contacts UI, and with patch
  0001 generic-IMAP DAV host lookup is skipped).
- `59692ef`: libetpan is configured with `--disable-db` (build only).

**Peregrine patches** (`patches/engine/`). They are `git format-patch` output against
`e735c44` (regenerated at the bump; before it they were against `beea1db` and applied to
`e735c44` with offsets only) and `git am` cleanly in order. Each place they apply is marked
**[patch 000N]** below:

| Patch | Change | Adds / changes env |
|---|---|---|
| 0001-optional-identity-server | `IdentityServerDisabled()`: metadata sync, metadata and feature-usage syncback, DAV host lookup and `install-check`'s `/ping` are all skipped. `main` no longer requires `IDENTITY_SERVER`. | `IDENTITY_SERVER` becomes optional. **Any value that does not start with `http://` or `https://`** (unset, `""`, `disabled`, a typo) means no identity-server traffic. Peregrine sets `disabled`. |
| 0002-body-sync-window-env | `SyncWorker::maxAgeForBodySync` reads the env var. With `all`, body prefetch uses a bounded per-folder backlog walk instead of re-scanning the whole account on every pass. | **new** `BODY_SYNC_MAX_AGE_DAYS` = `N` days, or `all`. Unset or invalid means 90 days. Spam and Trash bodies are never prefetched, whatever the value. |
| 0003-remove-executable-path-check | Removes the check that `argv[0]` contains "mailspring", which made Release builds exit 2 | — |
| 0004-upload-drafts | `SyncbackDraftTask`'s remote phase APPENDs the draft to Drafts (§3.5). | — |
| 0005-list-headers | Header sync also fetches `List-Unsubscribe(-Post)`, `List-Id`, `Precedence` into `Message.data` (§5). | — |
| 0006-x-mailer | Mail the engine builds (sent drafts, uploaded drafts, RSVP replies) carries `X-Mailer: Peregrine` instead of `Mailspring`; the RSVP MIME boundary prefix is `----=_Peregrine_`. | **new** `X_MAILER`: unset means `Peregrine`; any other value replaces it (control characters become spaces); `""` omits the header. Peregrine leaves it unset. |
| 0007-search-remote-ingest-unsynced | `search-remote` accepts an optional `ingestLimit` (non-negative integer; absent or 0 keeps upstream behaviour). Up to N matched UIDs with no local row, newest first and counted across the whole search, get their headers fetched the way the header scan fetches them, stored through `MailProcessor::insertFallbackToUpdateMessage`, and returned like any other match (§3). Any other value fails the search with `search ingestLimit must be a non-negative integer`; a failed header fetch is a folder error in `errors`. | — |
| 0008-foreground-stream-delay | The foreground worker's deltas reach stdout within 25 ms (background stays 500 ms, main 5 ms) (§1.6). | — |
| 0009-need-bodies-dedupe | `need-bodies`: a queued id is not queued twice (it moves to the front) and a stored body is not fetched again unless one of the message's attachment files is missing on disk; the foreground emits a `worker-state` `busy` as it starts (§3.2, §4.4). | — |
| 0010-no-start-delay | `Account::startDelay()` is 0: no 1-4 s wait before the first pass (§1.6). | — |
| 0011-interruptible-foreground-bodies | A stdin command interrupts the foreground's body prefetch batch at the next message; the rest is released for later (§1.6). | — |
| 0012-foreground-first | With an inbox/all folder in the DB, the foreground starts before the first folder list; the first pass lists once (§1.6). | — |
| 0013-headers-before-bodies | No background body prefetch for a folder whose initial walk to UID 1 is unfinished (§1.6). | — |
| 0014-calendar-contacts-env | `CALENDAR_CONTACTS_SYNC=0` leaves out the calendar/contacts worker (§1.6). | **new** `CALENDAR_CONTACTS_SYNC`; Peregrine leaves it unset. |
| 0015-login-retry-worker-state | A worker waiting to retry a rejected login emits a `worker-state` sleeping with `error` and `reason: "login-rejected"` (§4.4). | — |
| 0016-background-body-batches | The background's body prefetch takes up to 150 messages per folder per pass and fetches them 10 per UID FETCH (one RFC822.SIZE FETCH first; ≤ 2 MB a chunk, ≤ 32 MB or 90 s a pass), waiting before each chunk (≤ 5 s) while the foreground is busy. Folder `localStatus.busy` is header work only; body work left is the new `localStatus.peregrineBodiesBusy` (§4.4, §5.1). | — |

The patch descriptions above are the intended behaviour of the current patch set; see
`docs/engine-build.md` for what each patch file does at a given revision.

---

## 1. Process launch

### 1.1 Binary and arguments

The options table is at `E:MailSync/main.cpp:152-163`:

| Option | Arg | Meaning |
|---|---|---|
| `--mode`, `-m` | required | One of `sync`, `test`, `reset`, `migrate`, `install-check`. `calendar` appears in the usage text but is not implemented: it reads the account and identity, then exits 0 (`main.cpp:1372-1418`). |
| `--account` | optional | Account JSON (§2). **If omitted, the engine prints `\nWaiting for Account JSON:\n` and reads one line from stdin** (`main.cpp:1264-1271`). |
| `--identity` | optional | Identity JSON, or the literal `null`. If omitted, the engine prints `\nWaiting for Identity JSON:\n` and reads one line from stdin (`main.cpp:1296-1303`). |
| `--verbose`, `-v` | flag | Logs IMAP/SMTP traffic to the log file, except AUTH payloads (`main.cpp:1365-1367`). |
| `--orphan`, `-o` | flag | Runs without a stdin parent. It also sends logs to **stdout** instead of the log file (`main.cpp:1323`, `1394-1398`). **Peregrine must not use it.** |
| `--help` | flag | Prints usage and exits 0. |

**Use long option names only.** The descriptor table declares `IDENTITY` with short option
`a`, ahead of `ACCOUNT`, which also uses `a` (`main.cpp:157-158`). The parser takes the first
match, so `-a <json>` sets the **identity**, not the account. No descriptor has `i`, so `-i`
is ignored as unknown, even though the usage text advertises it (`main.cpp:150`). `--account
<json>` and `--account=<json>` both work.

Unknown options such as `--info <email>` are accepted and ignored. The Mailspring client
passes `--info <email>` only so `ps` shows which account a process belongs to
(`A:src/mailsync-process.ts:227-229`).

**Pass secrets on stdin, not argv.** The Mailspring client never uses `--account` or
`--identity`. It spawns the engine and, on the first stdout chunk (the "Waiting for" prompt),
writes `JSON(account)\nJSON(identity)\n` to stdin (`A:src/mailsync-process.ts:243-250`).
argv can be read by any process of the same user, and the account JSON holds the refresh
token. Peregrine should do the same: spawn the engine, write the two lines (identity is
`null`), then keep stdin open for commands. Writing the lines immediately also works,
because the pipe buffers them. The stdout parser must skip the non-JSON prompt lines. (The
committed fixture `tests/fixtures/engine/dovecot-basic-session.jsonl` was recorded with the
harness, which passes `--account`/`--identity` on argv, so it has no handshake lines; the
stdin handshake described here is the contract.)

**Executable path check [patch 0003].** Without the patch, a Release build exits **2**
with no output unless the lowercased `argv[0]` contains `mailspring`
(`main.cpp:1204-1212`). The string is assembled from substrings of the usage text.
The upstream test harness gets around it with a symlink named `mailspring-bin/mailsync`
(`E:test/harness/mailsync.py:215-225`). Debug builds (`-DDEBUG=1`) skip the check.

### 1.2 Environment variables

| Var | Required | Used at | Meaning |
|---|---|---|---|
| `CONFIG_DIR_PATH` | **yes** | `main.cpp:1234-1240`, `MailStore.cpp:93`, `MailUtils.cpp:542` | Data directory. Holds the DB, logs, attachment files and SQLite temp files (`main.cpp:1245`). |
| `IDENTITY_SERVER` | yes upstream; optional with **[patch 0001]** | `main.cpp:1235-1240`, `NetworkRequestUtils.cpp:682-700` | Base URL of the Mailspring identity server. Upstream exits 1 with usage text if it is empty. With a null identity it is contacted for generic-IMAP and Microsoft shared-mailbox DAV discovery (§2.6) and by `install-check`. **Peregrine sets `IDENTITY_SERVER=disabled` (patch 0001).** Unpatched, the value must be a non-empty, unreachable URL such as `http://127.0.0.1:9/unreachable` (what the upstream harness uses, `E:test/harness/mailsync.py:227-237`); a bare word like `disabled` would be resolved as a host name. |
| `GMAIL_CLIENT_ID` / `GMAIL_CLIENT_SECRET` | for Gmail | `NetworkRequestUtils.cpp:232-240` | `client_secret` is added to the Google refresh request **only if `provider == "gmail"` and `settings.refresh_client_id` equals `GMAIL_CLIENT_ID` byte for byte**. Set both to Peregrine's own Google Desktop client. If the id matches but the secret is unset, an empty `client_secret=` is sent. |
| `MS_OAUTH_TOKEN_URL` | optional | `NetworkRequestUtils.cpp:200-203` | Replaces the **whole** URL `https://login.microsoftonline.com/common/oauth2/v2.0/token` (no tenant substitution). **Set it to `https://login.microsoftonline.com/<tenant-id>/oauth2/v2.0/token` for a single-tenant Entra app.** Single-tenant apps reject `/common` with AADSTS50194, which the engine retries forever (§1.5). |
| `MS_GRAPH_URL` | optional | `NetworkRequestUtils.cpp:374-377` | Overrides `https://graph.microsoft.com/v1.0`. Only for the fake test server. |
| `BODY_SYNC_MAX_AGE_DAYS` | optional, **[patch 0002]** | `SyncWorker.cpp:1585-1587` (patched function) | `N` days, or `all`. Unset means 90 days. `all` prefetches every body outside Spam and Trash (those are only fetched on demand, `SyncWorker.cpp:1589-1595`) and purges none. Peregrine always sets it, from the setting `sync.bodyWindowDays` (default `all`, ACC-7; m1-design "Body window"); a change restarts the sync processes, since the engine reads it once at launch. |
| `X_MAILER` | optional, **[patch 0006]** | `TaskProcessor.cpp` `_setXMailer` (patched) | The `X-Mailer` header value on mail the engine builds. Unset means `Peregrine`; `""` omits the header; CR/LF and other control characters become spaces. Upstream hard-codes `Mailspring` (`TaskProcessor.cpp:2706`, `3726`). |
| `ORPHAN_SWEEP_MAX_WAIT` | optional | `SyncWorker.cpp:66` | Seconds before an orphaned message is swept even while a folder is uncovered. Default 24 h. |
| `WORKER_STATE_EVENTS` | optional | `DeltaStream.cpp:247-263` | `1` makes the engine emit `{"type":"worker-state",...}` lines (§4.4). Upstream's client never sets it; **Peregrine always sets `1`**: the lines drive `engine:sync-state` and tell the core when `need-bodies` is kept (§3.2, §4.4). Each one also flushes the buffered deltas first. |
| `CALENDAR_CONTACTS_SYNC` | optional, **[patch 0014]** | `main.cpp` (sync mode, CalContacts thread) | `0` leaves out the periodic calendar/contact worker (CalDAV/CardDAV, Google People, Graph). Anything else, or unset, keeps it. Peregrine leaves it unset (calendar and contacts on); the core sets it only when its own environment has `PEREGRINE_CALENDAR_CONTACTS_SYNC=0` (tests, benches). |
| `CALENDAR_SYNC_NOW` | test-only | `Models/Event.cpp:52` | Pins "now" for calendar tests. |
| `SASL_PATH` | Windows/Linux | `main.cpp:581` | Location of the SASL plugins. Not needed on macOS. |
| `ICU_TIMEZONE_FILES_DIR` | optional | `main.cpp:1172-1186` | Without it, ICU zone files are read from `icu-tzdata/` in the directory of `argv[0]`. If the engine is spawned by bare name or a relative path, that lookup fails and ICU silently falls back to macOS's own zone data. **Always spawn with an absolute path**, or set this variable. |

The Mailspring client sets `CONFIG_DIR_PATH`, `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET` and
`IDENTITY_SERVER` (`A:src/mailsync-process.ts:212-221`). Variables are visible in
`ps eww` to the same user. A Google "Desktop app" client secret is not confidential
(Google's own position, and Mailspring embeds its own), so env is acceptable for it.
Never put a refresh token in env or argv.

**Peregrine launch recipe (patched pin):**

```
env -i HOME=$HOME CONFIG_DIR_PATH=<data dir> IDENTITY_SERVER=disabled BODY_SYNC_MAX_AGE_DAYS=all \
    WORKER_STATE_EVENTS=1 GMAIL_CLIENT_ID=<id> GMAIL_CLIENT_SECRET=<secret> \
    MS_OAUTH_TOKEN_URL=https://login.microsoftonline.com/<tenant>/oauth2/v2.0/token \
    /absolute/path/to/<bundle>/mailsync --mode sync --info <email>
stdin line 1: <account JSON>
stdin line 2: null
```

- Set only the Gmail vars for a Gmail account and only the Microsoft var for a Microsoft one.
- `IDENTITY_SERVER=disabled` relies on patch 0001.
- Ship `icu-tzdata/` next to the binary and spawn it by absolute path.
- `--mode migrate` must already have run, once, for this `CONFIG_DIR_PATH` at app start (§1.4).

**Unpatched upstream** additionally needs:
- `IDENTITY_SERVER=http://127.0.0.1:9/unreachable`;
- a path containing "mailspring" in argv[0].

### 1.3 Files under `CONFIG_DIR_PATH`

| Path | Writer | Notes |
|---|---|---|
| `edgehill.db` (+ `-wal`, `-shm`) | engine | **One database shared by every account process**, every mode and every worker thread (`MailStore.cpp:93`). The file name is fixed; accounts are separated only by `accountId` columns, so a separate database needs a separate `CONFIG_DIR_PATH`. WAL mode, `synchronous=NORMAL`, busy timeout 60 s, `journal_size_limit` 64 MB (`MailStore.cpp:107-125`). The processes coordinate only through WAL and `BEGIN IMMEDIATE`. |
| `mailsync-<accountId>.log` (+ `.1`, `.2`, `.3`) | engine | Only in `sync` mode without `--orphan`. Rotating, 5 MB × 3 (`main.cpp:1323-1338`). Format is `%P %+` (pid, then spdlog's default format). |
| `files/<id[0:2]>/<id[2:4]>/<id>/<filename>` | engine | Attachments. The id is lowercased, and the file name has `[\/:\|?*><"#]` replaced with `-` unless the File has `localFilename` (`MailUtils.cpp:542-558`, `Models/File.cpp:98-108`). `SendDraftTask` reads outgoing attachments from this same path, so the client must copy attachments there before sending (`TaskProcessor.cpp:2763-2770`). |

The engine always logs `critical` messages to **stderr**, and that includes every caught
exception with a stack trace (`main.cpp:1357-1359`,
`E:Vendor/StanfordCPPLib/exceptions.cpp:691-755`). The text starts with
`*** Mailspring Sync`. The client keeps only the text after the last such header to
classify an exit (`A:src/mailsync-process.ts:117-130`).

### 1.4 Modes

| Mode | Reads account | Reads identity | stdout | Exit |
|---|---|---|---|---|
| `migrate` | no (handled before any account JSON is read) | no | Progress lines `\nRunning Setup`, `\nRunning Migration`, `\nMigration Vnn: ...` and `\nRunning Vacuum`, then `\n{"error":null}` or `\n{"error":"<what>"}` (`main.cpp:664-675`, `1233-1238`; `MailStore.cpp:222-311`) | 0 ok, 1 error |
| `sync` | yes | yes | Deltas (§4) | Never exits normally; see 1.5 |
| `test` | yes | yes | Log noise, then one JSON line: `{"error":null\|"<code>","error_service":"imap"\|"smtp"\|"microsoft graph","log":"...","account":{...}\|null,"error_advice"?,"certificates"?,"error_offline"?}` (`main.cpp:450-662`) | 0 ok, 1 fail |
| `reset` | yes | no | `\n{"error":null}` | 0/1. Deletes every row of the account (`E:MailSync/constants.h:78-101`). Run it only while that account's sync process is stopped. |
| `install-check` | no | no | JSON with `http_check`, `imap_check`, `smtp_check`, `tidy_check` and `tz_check`. Pings `$IDENTITY_SERVER/ping` (`main.cpp:701`; skipped under patch 0001 when disabled), `imap.gmail.com` and `smtp.gmail.com` (`main.cpp:677-960`). | 0/1. Peregrine should not use it. |

**Run `--mode migrate` exactly once per app launch, before any `sync`, `reset` or `test`
process, and never on a per-account restart.**
- All schema creation and upgrades live in `MailStore::migrate()` (`MailStore.cpp:222-311`),
  which only `--mode migrate` calls (`main.cpp:1246-1251`). `sync`, `reset` and `test` never
  migrate or check `user_version`: on a fresh or old DB they fail on missing tables (observed:
  `reset` → `{"error":"no such table: ThreadCounts"}`; `sync` → critical "database is locked").
- Run it on every launch, not just first install, so a newer engine's schema bump is applied.
  Wait for exit 0 and a final `{"error":null}`. A failure blocks sync startup; Mailspring then
  offers "Rebuild", which deletes `edgehill.db`, `-wal` and `-shm`
  (`A:src/browser/application.ts:123-124`, `388-390`).
- **Peregrine skips it when there is nothing to do** (speed plan Q7, ~360 ms per launch):
  `engine::migrate_needed` opens the DB read-only and skips only when `PRAGMA user_version`
  equals `ENGINE_SCHEMA_VERSION` (17, update with the pin) and `_State.VACUUM_TIME` is under
  29 days old (migrate VACUUMs after 30). A missing DB, another version, a due or missing
  VACUUM time, or any error runs it as before.
- It is idempotent, but every 30 days it runs FTS `optimize` and `VACUUM` (§5.5). The engine
  has no lock against running sync processes beyond SQLite's 60 s busy timeout, so running it
  while other accounts sync (for example when the supervisor restarts one crashed account) can
  block their writers or fail.

To parse `test` and `migrate` output, scan stdout **backwards for the last line that starts with
`{` and parses as JSON**. Log lines (for example `Identity created at ...`) and progress text
come before it, and the last line has no trailing newline (`A:src/mailsync-process.ts:93-115`).

`test` with a `graph_send` account skips SMTP. It reads Graph Sent Items instead, and
retries AADSTS65001 four times at 5 s intervals while consent replicates
(`main.cpp:528-557`). For SMTP accounts with `smtp_verification:"login"`, it logs in
without sending the test message (`main.cpp:564-572`).

### 1.5 How a `sync` process ends

**There are no meaningful exit codes for runtime failures.** Every fatal path in `sync` mode
calls `abort()`. The Stanford signal handler logs a `*** ...` block with a stack trace to
stderr and re-raises, so the process dies by **SIGABRT** (Rust `ExitStatus::signal() ==
Some(6)`; a shell shows 134) (`E:Vendor/StanfordCPPLib/exceptions.cpp:637-673`). Classify an
exit by **signal plus the last stderr exception**, not by code. Exit codes only appear for
launch-time errors and for stdin loss.

| Outcome | Cause | Evidence | Peregrine action |
|---|---|---|---|
| exit **0** | `--help`, no args, or the unimplemented `calendar` mode | `main.cpp:1372-1418` | n/a |
| exit **1**, stdout `{"error":"Invalid Account JSON: ..."}`, `{"error":"Account is missing required fields:<what>"}`, `{"error":"Invalid Identity JSON..."}`, `{"error":"ErrorIdentityMissingFields"}`, or usage text | Bad launch config (also missing `CONFIG_DIR_PATH`, logger setup failure) | `main.cpp:1219-1320` | Don't restart. Configuration bug. |
| exit **2**, no output | argv[0] check (unpatched Release build only; removed by patch 0003) | `main.cpp:1204-1212` | Configuration bug. |
| exit **141** | stdin closed/bad for more than 30 s (parent gone), via `std::exit`, so no handlers run | `main.cpp:1003-1015` | Expected on shutdown. Don't restart. |
| **SIGABRT**, stderr `ErrorAuthentication` | IMAP login refused 3 times in one episode: at once, then after 30 s, then after 120 s (episodes are separated by gaps over 10 min). OAuth accounts get a fresh token on each retry. Measured ≈151 s from first rejection to exit. | `main.cpp:169-216`, `226-235`, `300-309` | **Auth failure.** Show re-auth. Don't prompt on the first failure: the engine is still retrying. |
| **SIGABRT**, stderr `Invalid Response Code: 401`/`403`, or `Invalid Response Code: 4xx` with `invalid_grant` in the debuginfo | Token endpoint refused the refresh (revoked/expired refresh token, AADSTS70008, AADSTS65001 consent missing). Non-2xx responses go through `ValidateRequestResp`, which marks only 401, 403 and `invalid_grant` non-retryable. | `NetworkRequestUtils.cpp:348-371` | **Auth failure.** Show re-auth. |
| *No exit*: worker sleeps 120 s and retries **forever** | Token endpoint answered another 4xx: `invalid_request` (e.g. AADSTS50194, single-tenant app hitting `/common` because `MS_OAUTH_TOKEN_URL` is unset), `unauthorized_client`, `invalid_scope`. Retryable but `offline=false`, so **no `ProcessState` delta** is emitted. | `NetworkRequestUtils.cpp:361-369`; `SyncException.hpp:31` | **Health check needed**: no Folder/Thread deltas N minutes after launch, or repeated `Invalid Response Code: 4xx` for the token URL in stderr or `mailsync-<id>.log` → configuration error. |
| SIGABRT, stderr `invalid-xoauth2-resp` with an OAuth `"error"` object | A **2xx** token response with no access token but an `error` key | `XOAuth2TokenManager.cpp:130-141` | **Auth failure.** |
| SIGABRT, stderr `invalid-xoauth2-resp ... XOAuth2 token expired and Mailspring no longer does server-side token refresh` | `settings.refresh_client_id` empty; thrown before any request | `XOAuth2TokenManager.cpp:121-124` | Configuration bug. |
| SIGABRT, stderr `ErrorCertificate` or `ErrorTLSNotAvailable` | TLS certificate rejected, or STARTTLS refused/failed. **A captive portal or TLS-intercepting proxy produces this.** | `SyncException.cpp:79-97`; `E:Vendor/mailcore2/src/core/imap/MCIMAPSession.cpp:797-860` | Relaunch with backoff after a network change; show "certificate not trusted" without marking the account auth-failed. |
| SIGABRT, anything else | `no-inbox`; other non-retryable `SyncException`s or any non-`SyncException` in a mail worker, including a SQLite error rethrown by `performRemote`; a malformed stdin packet (§3.1); `test-crash` | `main.cpp:233-246`, `307-318`, `1112-1115` | Restart with backoff. A stack frame in `runListenOnMainThread` means **Peregrine sent a bad packet**: log the last stdin line, don't resend it. |
| SIGSEGV | `test-segfault`, or an engine crash | `main.cpp:1120-1125` | Restart with backoff. |
| *No exit*: `ProcessState{connectionError:true}`, sleep 120 s or until `wake-workers`, retry | Network down: no route, DNS failure, refused/reset connection, stream dropped mid-command (mailcore `ErrorConnection`); token endpoint unreachable (curl transport errors). `connectionError:false` follows the next success. | `SyncException.cpp:55-97`; `main.cpp:236-242`, `310-320` | Show offline from `ProcessState`, never from process liveness. Send `wake-workers` on network-up, wake and resume. |
| *No exit*, no `ProcessState` | `ErrorParse`, `ErrorFetch` (retryable, not offline); a 2xx non-token body such as a captive-portal page (retryable) | `SyncException.cpp:79-97`; `XOAuth2TokenManager.cpp:130-141` | Same health check as above. |
| *No exit* | SMTP or Graph send failure | Becomes a task error (`send-failed`, `smtp-auth-disabled`, `send-partially-failed`) on the `SendDraftTask`, which is marked `complete` (§3.4) | Handle in the outbox (§3.5). |
| *No exit* | Calendar/contacts failure. A 401/403 or `invalid_grant` ends only that thread; other errors sleep 90 min. | `main.cpp:403-432` (its `abort()` calls are commented out) | None. |

Retryable errors also write critical stack traces to stderr while the process keeps running,
so stderr content alone is not a crash signal. `worker-state` lines with `error:true` exist
only with `WORKER_STATE_EVENTS=1` (§4.4), so production cannot use them.

PRD §7.2 says authentication and connection failures end the process. **Connection
failures don't**, and authentication failures end it only after the retries above.

**Restart policy** (`A:src/flux/mailsync-bridge.ts:55-136`, `376-430`): Mailspring treats
an exit as an auth failure when the error text contains `Response Code: 401`,
`Response Code: 403`, `invalid_grant`, `ErrorAuthentication` or `ErrorCertificate`.
It stops relaunching after 5 exits within 5 minutes, or 2 auth-failure exits within
30 minutes, and marks the account `SYNC_STATE_AUTH_FAILED` or `SYNC_STATE_ERROR`.
It never restarts after SIGTERM. Otherwise it relaunches immediately; the
retry/backoff is inside the engine. Peregrine should copy this policy with an exponential
backoff added (for example 2 s → 5 min), add `invalid-xoauth2-resp` with an `"error"` object
to the auth-failure keys, and treat `ErrorCertificate`/`ErrorTLSNotAvailable` as
"network or certificate" rather than auth. **Defer any supervisor-initiated restart while a
`SendDraftTask` is in `remote` state** (§3.5).

**Shutdown:** send SIGTERM. The Mailspring client calls `kill()` (SIGTERM) on unload
(`mailsync-bridge.ts:609-615`). The engine has no graceful-quit command. SQLite WAL
keeps the database consistent, and tasks left in `remote` state are resumed on the next
launch (§3.4).

### 1.6 Threads inside one process (for reasoning about timing)

- **main**: the stdin loop (`main.cpp:976-1134`).
- **background**: upstream waits 0-4 s (`Account::startDelay`, from the first character of
  the account id); **[patch 0010]** it starts at once. When the DB already has a folder to
  idle on it starts the foreground thread first **[patch 0012]**; otherwise (a new account) it
  lists folders, then starts the foreground. It runs `syncNow()` passes back to back (the
  first one reusing that list), then sleeps 120 s or until woken (`main.cpp:250-322`). While
  a folder's initial walk to UID 1 is unfinished, its pass fetches headers only, no bodies
  **[patch 0013]**. A shallow scan runs every 2 min and a deep scan every
  10 min (`SyncWorker.cpp:30-36`).
- **foreground**: IDLEs on Inbox (Gmail: All Mail if there is no Inbox folder). It runs
  tasks' remote phases, `need-bodies` and Inbox body fetches (`SyncWorker.cpp:131-363`).
  Upstream creates it only after the background worker's first folder list, on every launch
  and restart; with **[patch 0012]** that holds only for a new account (no inbox/all folder
  yet). **Tasks queued before then stay in `remote` state until it starts, and `need-bodies`
  sent before then is discarded** (§3.2); its first `worker-state` event (patch 0009) marks
  the moment. Its deltas reach stdout within 25 ms instead of 500 ms **[patch 0008]**. Its
  body prefetch batch (up to 30) stops at the next message when a stdin command interrupts
  it, releasing the rest **[patch 0011]**.
- **calContacts**: waits 15 s, then runs calendar passes every 15 min and contact passes
  every 75 min. Gmail uses CalDAV (`apidata.googleusercontent.com`) and the People API.
  Microsoft uses Graph (`main.cpp:341-434`, `1369-1382`). `CALENDAR_CONTACTS_SYNC=0` leaves
  it out **[patch 0014]**; Peregrine keeps it on.
- **metadata**: exits immediately when the identity is null (`MetadataWorker.cpp:47-50`).
- **metadataExpiration**: always runs. It emits `metadata-expiration` deltas for local
  metadata whose `expiration` has passed (§4.2), using `MetadataExpirationWorker.cpp:55-139`.

---

## 2. Account JSON and identity

### 2.1 Account schema

Checked by `Account::valid()` (`E:MailSync/Models/Account.cpp:42-71`) and read by the
accessors in the same file.

| Key | Type | Req | Notes |
|---|---|---|---|
| `id` | string | **yes** | Stable account id. It is the `accountId`/`aid` in every row. Mailspring uses the first 8 hex characters of `sha256(email + JSON{imap_username,imap_host,smtp_username,smtp_host})` (`A:internal_packages/onboarding/lib/onboarding-helpers.ts:38-51`). The first character sets the start delay. |
| `provider` | string | **yes** | `gmail`, `office365`, `outlook` (personal MSA), `imap`, and others. `gmail` selects the Google token endpoint, Google contacts and Gmail CalDAV. `office365` and `outlook` select Microsoft (`Account.cpp:136-138`; `NetworkRequestUtils.cpp:199-206`). |
| `emailAddress` | string | **yes** in practice | Read everywhere. It is not checked by `valid()`, so a missing value throws later and the process aborts. |
| `__cls` | `"Account"` | recommended | Echoed back in `ProcessAccountSecretsUpdated`. |
| `name`, `label`, `aliases` | | no | Not read by the engine. Peregrine can keep its own copies. |
| `settings` | object | **yes** | See below. |

`settings`:

| Key | Req | Secret | Notes |
|---|---|---|---|
| `refresh_token` | OAuth | **SECRET** | When it is present, IMAP and SMTP use XOAUTH2 (`MailUtils.cpp:1019-1025`, `1076-1086`). |
| `refresh_client_id` | OAuth | no | OAuth client id sent on refresh. If it is missing, the token cannot be refreshed (§1.5). |
| `imap_password` / `smtp_password` | password accounts | **SECRET** | Each is required unless `refresh_token` is set (`Account.cpp:52-57`). |
| `imap_host`, `imap_port`, `imap_username` | **yes** | no | The port can be a number or a numeric string. For XOAUTH2 the username is the mailbox address (`XOAuth2TokenManager.cpp:155`). |
| `imap_security`, `smtp_security` | **yes** (not checked by `valid()`, but `.get<string>()` throws) | no | `"SSL / TLS"`, `"STARTTLS"`, or anything else for cleartext (`MailUtils.cpp:1040-1046`). |
| `imap_allow_insecure_ssl`, `smtp_allow_insecure_ssl` | **yes, must be boolean** | no | Only lowers the OpenSSL security level. It never disables certificate validation. |
| `smtp_host`, `smtp_port` | **yes** (even with `graph_send`) | no | |
| `smtp_username` | no | no | A distinct SMTP identity for O365 shared mailboxes. If set and different from `emailAddress`, Graph calendars and contacts are turned off and the account falls back to **DAV discovery through the identity server** (§2.6; `Account.cpp:190-202`). Otherwise keep it equal to the mailbox address. |
| `graph_send` | no | no | `true` sends mail through Microsoft Graph (`Account.cpp:185-188`). Only for `office365`/`outlook`. |
| `container_folder` | no | no | **Parent** path of the engine's helper folder; the leaf is always `Snoozed`. `""` or `Mailspring` means `Mailspring`; other values are split on `/` (`SyncWorker.cpp:876-890`). Side effect: any non-empty value makes a folder whose path is exactly `All Mail` a duplicate view that is not synced (`MailUtils.cpp:381-384`, a Proton Bridge workaround). **Peregrine sets `"Peregrine"`** (§6). Use a single path component. |
| `create_helper_folders` | no | no | Default `true`: `<container>/Snoozed` is created on the server, **on every folder pass in which no folder has role `snoozed`** (`Account.cpp:177-180`, `SyncWorker.cpp:915-958`). `false` disables creation and therefore snooze. |
| `smtp_verification` | no | no | `"login"` makes `--mode test` log in to SMTP without sending a test message. |
| `imap_certificate_sha256`, `smtp_certificate_sha256` | no | no | Pins a certificate the user accepted. |

### 2.2 Example: Google Workspace / Gmail (XOAUTH2)

This mirrors `A:.../onboarding-helpers.ts:326-369`. Hosts come from the mailcore provider
template, which matches Google MX records for Workspace domains:
`A:.../mailcore-provider-settings.json` "gmail" gives IMAP 993 SSL and SMTP 587 STARTTLS.

```json
{
  "__cls": "Account",
  "id": "3fa1c2d4",
  "provider": "gmail",
  "emailAddress": "owner@example.com",
  "name": "Owner Name",
  "label": "owner@example.com",
  "aliases": [],
  "settings": {
    "refresh_client_id": "<peregrine-google-client-id>.apps.googleusercontent.com",
    "refresh_token": "<SECRET: Google refresh token from Keychain>",
    "imap_host": "imap.gmail.com",
    "imap_port": 993,
    "imap_username": "owner@example.com",
    "imap_security": "SSL / TLS",
    "imap_allow_insecure_ssl": false,
    "smtp_host": "smtp.gmail.com",
    "smtp_port": 587,
    "smtp_username": "owner@example.com",
    "smtp_security": "STARTTLS",
    "smtp_allow_insecure_ssl": false,
    "container_folder": "Peregrine",
    "create_helper_folders": true
  }
}
```
Spawn it with `GMAIL_CLIENT_ID` set to the same client id as `refresh_client_id`, and
`GMAIL_CLIENT_SECRET` set to that client's secret.

### 2.3 Example: Microsoft 365 (IMAP/SMTP via XOAUTH2, sending through Graph)

This mirrors `A:.../onboarding-helpers.ts:413-511`. The hosts are the `office365` entry in
`A:.../mailspring-provider-settings.json`.

```json
{
  "__cls": "Account",
  "id": "9b07e1aa",
  "provider": "office365",
  "emailAddress": "owner@contoso.com",
  "name": "Owner Name",
  "label": "owner@contoso.com",
  "aliases": [],
  "settings": {
    "refresh_client_id": "<entra-application-client-id>",
    "refresh_token": "<SECRET: Microsoft refresh token from Keychain>",
    "graph_send": true,
    "imap_host": "outlook.office365.com",
    "imap_port": 993,
    "imap_username": "owner@contoso.com",
    "imap_security": "SSL / TLS",
    "imap_allow_insecure_ssl": false,
    "smtp_host": "smtp.office365.com",
    "smtp_port": 587,
    "smtp_username": "owner@contoso.com",
    "smtp_security": "STARTTLS",
    "smtp_allow_insecure_ssl": false,
    "container_folder": "Peregrine",
    "create_helper_folders": true
  }
}
```
For a single-tenant app, spawn it with
`MS_OAUTH_TOKEN_URL=https://login.microsoftonline.com/<tenant-id>/oauth2/v2.0/token`.
Set `graph_send` only when the granted scopes include both `Mail.Send` and
`Mail.ReadWrite`, using the same test as `grantsGraphSend()` in
`A:.../onboarding-helpers.ts:398-411`.

### 2.4 Token refresh (inside the engine)

`XOAuth2TokenManager::partsForAccount` (`E:MailSync/XOAuth2TokenManager.cpp:104-160`) is the
only caller of `MakeOAuthRefreshRequest`, so every OAuth consumer goes through it: IMAP,
SMTP, Graph send, `--mode test`, DAV, Google contacts and the Graph calendar/contacts workers.
- Access tokens are cached **in memory, per process**, keyed `accountId:audience`, and
  reused until 60 s before `expires_in` (default 3600 s). Nothing is persisted, so every new
  process refreshes on first use. Expect a refresh about hourly per audience, not per
  connection.
- **IMAP and SMTP share the one Mail-audience token** (`MailUtils.cpp:1021`, `1078`). After an
  IMAP login is refused, only the Mail key is dropped (`XOAuth2TokenManager.cpp:163-166`).
- An empty `settings.refresh_client_id` throws `invalid-xoauth2-resp` before any request.

The request is built in `MakeOAuthRefreshRequest` (`E:MailSync/NetworkRequestUtils.cpp:197-252`):

| Provider | Endpoint | Body |
|---|---|---|
| `gmail` | `https://www.googleapis.com/oauth2/v4/token` (hard-coded) | `grant_type=refresh_token&client_id=<refresh_client_id>&refresh_token=...`, plus `&client_secret=$GMAIL_CLIENT_SECRET` (not URL-escaped) only if `refresh_client_id == $GMAIL_CLIENT_ID`. There is no `scope`, so the token carries every scope that was granted. |
| `office365` **and** `outlook` | `$MS_OAUTH_TOKEN_URL` (whole URL), default `https://login.microsoftonline.com/common/oauth2/v2.0/token` | `grant_type=refresh_token&client_id=...&refresh_token=...&scope=<audience>`. **No client secret and no redirect_uri are ever sent**, so the Entra app must be a public client (Mobile & desktop platform). |
| anything else | `""` | Cannot refresh. |

Microsoft audiences (`NetworkRequestUtils.hpp:50-52`, `.cpp:216-229`). Each one is a
separate refresh with its own cache key.

| Audience | Scopes requested | Used by |
|---|---|---|
| Mail | `https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send` | IMAP and SMTP, and therefore **all mail sync** |
| MicrosoftGraphMail | `https://graph.microsoft.com/Mail.ReadWrite https://graph.microsoft.com/Mail.Send` | `graph_send` sending (`TaskProcessor.cpp:2318`); `--mode test` |
| MicrosoftGraphCalendars | `.../Calendars.ReadWrite .../Calendars.ReadWrite.Shared` | Calendar worker |
| MicrosoftGraphContacts | `.../Contacts.ReadWrite` | Contacts worker |

**The Mail audience always requests `SMTP.Send`**, hard-coded, even when `graph_send` is true
and even in tenants where SMTP AUTH is disabled. No flag turns it off. The source assumes
(comment at `NetworkRequestUtils.hpp:46-49`) that Entra refuses a refresh asking for a scope
the grant lacks; that is expected Entra behaviour (AADSTS65001, returned as `invalid_grant`)
but **not yet verified against a real tenant**. If it holds, a grant without `SMTP.Send` fails
every Mail refresh with `Invalid Response Code: 400 ... invalid_grant`, the process aborts
(§1.5), and mail never syncs, while Graph calendars and contacts can still get tokens. So the
Entra app must include `SMTP.Send` and the user's (or admin's) consent must cover it.
Consenting to `SMTP.Send` does not enable SMTP AUTH on the mailbox; the two are separate.

**Rotated refresh tokens.** When a token response carries a string `refresh_token` that
differs from the current one, the engine updates its in-memory account, logs "Saving updated
XOAuth2 refresh token" (without the value) and emits one stdout line, flushed immediately
(`XOAuth2TokenManager.cpp:143-152`, `DeltaStream.cpp:209-214`):

```json
{"type":"persist","modelClass":"ProcessAccountSecretsUpdated","modelJSONs":[{ <full account JSON, settings.refresh_token = NEW SECRET> }]}
```

- It is emitted **in every mode that refreshes, including `--mode test`**. Mailspring reads
  only the last JSON line of `test` output, so it loses a token rotated there; Peregrine must
  scan every stdout line in every mode.
- It is the **only** record of the new token: nothing goes to the DB, the log or stderr, and
  there is no ack or retry. If the line is lost, the next spawn uses the stale token from the
  Keychain. No line is emitted when the provider returns no token or the same one.
- Microsoft rotates on most refreshes and each audience refreshes separately, so expect
  several lines per hour. Keep the last.
- The line contains the **whole account JSON** as supplied, including any `imap_password` /
  `smtp_password`. Store the secrets in the Keychain immediately, then use the updated account
  JSON on the next spawn; never log, record or forward the raw line. Mailspring handles it in
  `KeyManager.extractAndStoreAccountSecrets` (`A:src/flux/mailsync-bridge.ts:512-515`).

Login retry (`main.cpp:169-216`): after `ErrorAuthentication` the cached Mail token is
dropped and login is retried after 30 s and then 120 s. Outlook.com sometimes rejects a
valid token, which is why the retries exist.

### 2.5 Identity JSON

The identity is a Mailspring ID: `{id, token, firstName, lastName, emailAddress, createdAt,
stripePlan, featureUsage...}` (`A:src/flux/stores/identity-store.ts:16-32`). The engine
needs `emailAddress` and `token` (`E:MailSync/Models/Identity.cpp:40-45`) and reads
`createdAt` as `%Y-%m-%dT%H:%M:%S.000Z` (`Identity.cpp:47-53`).

It is used in these places:

1. `MailUtils::setBaseIDVersion(createdAt)` (`main.cpp:1363-1364`, `MailUtils.cpp:713-724`). With
   identity `null` it gets `time(0)`, which selects **message-id scheme 1**. That is what
   any identity created after 2018-02-15 gets, and it matches the current Mailspring client.
2. `MetadataWorker` streams plugin metadata to and from `$IDENTITY_SERVER/metadata`,
   `/deltas`. With a null identity it returns immediately (`MetadataWorker.cpp:43-50`).
3. `performRemoteSyncbackMetadata` and `performRemoteSendFeatureUsageEvent` return immediately when
   the identity is null (`TaskProcessor.cpp:2101-2105`, `2972-2976`).
4. `CreateIdentityRequest` adds `Authorization: Basic base64(token:)`, or sends no auth if the identity is
   null (`NetworkRequestUtils.cpp:682-700`).

**Peregrine passes `null`.** The Mailspring 2.0 client does the same when the user skips
sign-in (`identity-store.ts:74-77`, `mailsync-process.ts:246`). Never pass a dummy
identity: `MetadataWorker` would call the identity server with it.
- If the server is unreachable, it retries forever with backoff of 3 s up to 300 s. This was
  observed in the run `dummy-identity-unpatched` (`docs/engine-build.md` §6).
- If the server is reachable, a 401 or 403 is non-retryable and `abort()`s the process
  (`MetadataWorker.cpp:73-76`, `NetworkRequestUtils.cpp:363`). A dummy without `createdAt` crashes at startup
(`Identity.cpp:50`).

### 2.6 Other calls to the identity server with a null identity

`POST $IDENTITY_SERVER/api/resolve-dav-hosts {domain, imapHost}` is used for CardDAV and
CalDAV discovery (`DAVWorker.cpp:690`, `664-668`). It is **not reached for `gmail`, or for
`office365`/`outlook` accounts whose `smtp_username` is empty or equal to `emailAddress`**:

- Gmail calendars use a fixed host (`DAVWorker.cpp:441-449`, `1434-1441`).
- Contacts return early for Gmail and Microsoft (`DAVWorker.cpp:455-465`).
- Microsoft calendars use Graph (`main.cpp:1386-1399`).

**Exception:** a Microsoft account with a distinct `smtp_username` (a shared mailbox) does not
sync calendars via Graph (`Account::syncsCalendarsViaGraph`, `Account.cpp:192-198`), so its
calContacts thread runs `DAVWorker::resolveCalendarHomeURL()` and would POST the domain and
IMAP host to the identity server. Generic IMAP accounts always do. `install-check` also GETs
`$IDENTITY_SERVER/ping` (`main.cpp:701`).

With patch 0001 and `IDENTITY_SERVER=disabled` (or any value not starting with `http://` /
`https://`), discovery is skipped and `install-check` skips the ping, so no identity-server
request is possible. Unpatched, every one of these calls goes to whatever `IDENTITY_SERVER`
names.

---

## 3. stdin protocol

### 3.1 Framing and robustness

Each command is one JSON object per line, UTF-8, `\n`-terminated (`DeltaStream.cpp:119-135`,
`main.cpp:976-1134`). There is no acknowledgement of any command.

What the engine does with a bad line (verified against the built binary):

| Input | Result |
|---|---|
| Not JSON (garbage, truncated JSON, empty or whitespace line) | **Ignored silently.** `waitForJSON` swallows the parse error and returns `{}` (`DeltaStream.cpp:119-135`); the `catch (std::invalid_argument)` at `main.cpp:991-998` is dead code for this. No error is printed. |
| JSON that is not an object, `{}`, an object without `type`, an unknown `type` string | Ignored silently. |
| A **known** `type` whose envelope fields are missing or have the wrong JSON type | **SIGABRT.** The nlohmann `type_error` reaches `catch (...) { abort(); }` (`main.cpp:1129-1132`) and kills every worker in the process. |
| A valid envelope with a bad task payload (wrong `aid`, bad `messageIds`, missing payload fields) | Contained: the task is persisted `complete` with an `error` (often `unhandled-exception`), and the engine keeps running (`TaskProcessor.cpp:789-897`). A SQLite exception there is rethrown and aborts. |

**Required envelope types (anything else aborts):**

| Command | Fields that must be present with these types |
|---|---|
| every command | `type`: string (`main.cpp:1018`; `{"type":5}` aborts) |
| `queue-task` | `task`: object, with `__cls`, `id`, `aid` and `status` all **strings**. These are read with `.get<string>()` outside `performLocal`'s try (`TaskProcessor.cpp:777-783`; `Models/Task.cpp:40-41`, `69-71`, `83`; `MailModel.cpp:54`, `59`). `status` is required even though only the engine uses it; send `"local"`. |
| `cancel-task` | `taskId`: string (`main.cpp:1044`) |
| `need-bodies` | `ids`: array of strings (`main.cpp:1069-1072`). A missing `ids` is harmless (no-op). |
| `search-remote`, `search-remote-cancel` | none: a missing or non-string `searchId` is ignored (`SearchWorker.cpp:137-144`) |

So the Rust writer must build every packet from typed structs, never pass raw strings
through, and contract-test each abort case. Because non-JSON lines and unknown types vanish
without an error, the absence of an error is not an acknowledgement: correlate task ids
through the `Task` persist deltas. A malformed account or identity line **at startup** is
different: the engine prints `{"error":"Invalid Account JSON: ..."}` and exits 1 (§1.5).

`test-crash` and `test-segfault` crash the engine on purpose. If stdin is closed or bad for
more than 30 s the engine calls `exit(141)` (`main.cpp:1003-1015`).

The client raises the stdin highWaterMark to 1 MB because draft tasks can be large
(`mailsync-process.ts:232-239`).

After each handled command except `queue-task`, the engine emits a `worker-state`
`{"worker":"main","handled":type,...}` event. This only happens with
`WORKER_STATE_EVENTS=1` (`main.cpp:962-974`, `1109-1111`).

### 3.2 Commands

| `type` | Shape | Effect | Line |
|---|---|---|---|
| `queue-task` | `{"type":"queue-task","task":{<Task>}}` | Sets `task.v=0`, saves the task, runs the local phase synchronously on the main thread, then interrupts the foreground IDLE 300 ms later so the remote phase runs. Peregrine (B8): while the account's engine is starting, migrating, in restart backoff or restarting, `tasks_queue` accepts tasks and holds them in memory, in order, writing them right after the next handshake and before anything queued later (so an undo stays behind its original); held tasks get a failed `task:update` (`error.key: "engine-not-running"`) if the run ends for good (or the account is forgotten), exactly once, sent under the same lock that takes them out, so they are out before any later task is rejected for want of a run; a held task is never dropped silently (a stdin channel that closed under a flush leaves them held, in order). Every task written to a process's stdin (held or not) is tracked until its first Task delta; if the process exits first, the ones not in the mail DB's `Task` table go back to the front of the held queue, in order, for the next process (or fail as above if the run ends for good). One the DB shows the engine saved is left to the engine, which re-runs it on its next start (a second `queue-task` with the same id would fail the engine's INSERT); if the run has ended for good it waits for the next launch with no failure event. After a bad-packet abort nothing is re-sent: the unacknowledged tasks not in the DB fail. A held task's `TaskQueueResult` (and its template's `BulkQueued`) says `held: true`, so the UI does not time the change out while it waits. An account with no run at all (stopped, needs sign-in) is still rejected with `engine-not-running`. Not persisted across app quit. | `main.cpp:1021-1042`; `src-tauri/src/engine/mod.rs` `queue_task` |
| `cancel-task` | `{"type":"cancel-task","taskId":"<id>"}` | Sets `should_cancel=true` on the stored task. Has no effect if the remote phase already ran. A long `GetManyRFC2822Task` checks it mid-run. | `main.cpp:1044-1048`, `TaskProcessor.cpp:1030-1039` |
| `wake-workers` | `{"type":"wake-workers"}` | Marks every folder `busy`, wakes the 120 s sleepers and interrupts IDLE. Mailspring sends it on "Sync now", on resume from sleep and on coming online. | `main.cpp:1050-1064`; `A:src/flux/mailsync-bridge.ts:265-270` |
| `need-bodies` | `{"type":"need-bodies","ids":["<messageId>",...]}` | **Fire-and-forget.** If the foreground worker exists, queues the ids in its memory and interrupts IDLE. Each fetched body arrives as a `Message` persist delta with `body` included, plus a `MessageBody` row. Works for messages of any age. **[patch 0009]** An id already queued moves to the front instead of being queued twice, and a message whose body is already stored is skipped (log `- Body for message ID <id> is already stored`), **unless one of its attachment files is missing or empty on disk**: then the body is fetched again, which writes the files (log `... is stored but a file of it is missing; fetching again`). This is how Peregrine downloads an attachment on demand (m1-design READ-4), and how a forward of a message whose body or files are not downloaded yet gets them (`Compose::draft_create` / `draft_refresh_files`, docs/attachments.md §3.5). **Before the foreground worker exists** the ids are **discarded**: `if (fgWorker) ...`, nothing is stored or retried, and the `worker-state` ack reports `handled:"need-bodies", interrupted:false`. With patch 0009 the foreground announces itself with a `worker-state` `{"worker":"foreground","state":"busy"}` as it starts; Peregrine holds requests until that event, sends them once then, sends new ones at once afterwards, and re-sends what is still missing every 60 s (§7 item 8). The in-memory queue is lost if the process dies. | `main.cpp` `need-bodies`; `SyncWorker::idleQueueBodiesToSync`, `idleCycleIteration`; patch 0009 |
| `sync-calendar` | `{"type":"sync-calendar"}` | Runs one calendar pass now (no contacts). | `main.cpp:1076-1103` |
| `search-remote` | `{"type":"search-remote","searchId":"s1","criteria":[...],"folderIds"?:[...],"limit"?:N,"fetchLimit"?:N,"gmailRaw"?:"...","ingestLimit"?:N}` | Server-side IMAP SEARCH on a separate connection. A newer request supersedes the one in flight. Results come back as `ProcessSearchResult` (§4.3). Matches with no local row are dropped unless `ingestLimit` > 0 **[patch 0007]**: then up to N of them (newest first) get their headers stored like a header scan and are returned too. | `main.cpp:1105-1114`; `SearchWorker.cpp:274-401`; patch 0007 |
| `search-remote-cancel` | `{"type":"search-remote-cancel","searchId":"s1"}` | | `main.cpp:1116-1118` |
| `test-crash`, `test-segfault` | | Deliberate abort or SIGSEGV. For supervisor tests only. | `main.cpp:1120-1125` |

`search-remote` criteria are a prefix tree (`SearchWorker.cpp:809-857`):
- `["and"|"or", c1, c2, ...]` and `["not", c]`
- `["all"]`, `["unread"]`, `["read"]`, `["flagged"]`, `["unflagged"]`
- `["from"|"to"|"cc"|"bcc"|"subject"|"text"|"body", "term"]`
- `["header", "Name", "value"]`
- `["since"|"before", "YYYY-MM-DD"]` (received date)
- `["larger"|"smaller", bytes]`

On Gmail, `gmailRaw` (X-GM-RAW) replaces `criteria`. Without `folderIds`, every folder
except Spam and Trash is searched. On Gmail that means All Mail.

Peregrine (`src-tauri/src/search/remote.rs`) builds these packets from typed structs only
(`OutPacket::SearchRemote`, validated against this grammar in `protocol.rs`); they never come
from UI JSON. Google accounts get `gmailRaw` only, Microsoft 365 `criteria` (+ `folderIds` for
an `in:`). Every request carries `limit: 200`, `fetchLimit: 20`, `ingestLimit: 100`.

### 3.3 Task envelope

A task is the client's `Model.toJSON()` (`A:src/flux/models/model.ts:41-57`, `106-124`;
`A:src/flux/tasks/task.ts`). The engine reads it through `MailModel` and `Task`
(`E:MailSync/Models/MailModel.cpp:52-65`, `Models/Task.cpp`).

| Key | Req | Notes |
|---|---|---|
| `__cls` | **yes** (string) | Task class name. Dispatched in `TaskProcessor.cpp:794-865`. Unknown names are logged and marked `remote`, then `complete`, with no error. |
| `id` | **yes** (string) | Any unique string. Mailspring uses `generateTempId()`. Use a UUID. |
| `aid` | **yes** (string) | Account id. The JSON key for `accountId` is **`aid`**, not `accountId`. It must equal the process's account id, or the task fails with "You must provide an account id." |
| `v` | set by engine | Forced to 0 on queue (`main.cpp:1022`). |
| `status` | **yes**: send `"local"` (missing aborts, §3.1) | Engine values: `local` → `remote` → `complete` or `cancelled`. |
| `error` | engine-written | `{what, key, debuginfo, retryable, offline}` (`SyncException.cpp:107-115`), or `key:"unhandled-exception"` (`TaskProcessor.cpp:700-722`). |
| `should_cancel` | engine-written | Set by `cancel-task`. |
| `source`, `taskDescription`, `canBeUndone`, `isUndo`, `origin`, ... | optional | Client-only. Stored and echoed back unchanged. Use them to correlate overlay entries. |

The client also sends `"metadata": []` on every task. The harness does the same
(`E:test/harness/mailsync.py:338-348`).

### 3.4 Task lifecycle and error reporting

1. `queue-task` → `performLocal` saves the task. The task is emitted with `status:"local"`
   (`TaskProcessor.cpp:777-788`).
2. The local phase runs. On success the status becomes `remote`. On a `SyncException` or
   other exception the status becomes **`complete` with `error` set**, and the remote
   phase is skipped. A SQLite error leaves the task in `local` and rethrows, which aborts
   the process (`TaskProcessor.cpp:865-902`). The save emits a `Task` persist delta.
   This save, and any model changes from the local phase, are flushed within about 5 ms
   (the main-thread store's stream delay, `main.cpp:980`). The `local` and `remote`
   versions of the task usually coalesce into a single delta (§4.2).
3. The foreground worker runs `performRemote` for every task with `status = "remote"`, in
   rowid order. A task queued while a remote phase is running is picked up in the same
   loop (`SyncWorker.cpp:203-229`). The outcome is `complete` (with or without
   `error`) or `cancelled`. **Failed remote phases are not retried.** The task is marked
   `complete` with `error`, and the client is expected to tell the user or queue a new
   task (`TaskProcessor.cpp:904-1028`). Optimistic local changes are rolled back by the
   engine itself: copies that were not moved are put back where the server has them,
   and flags are corrected by the next full scan (`TaskProcessor.cpp:1182-1195`).
4. **The client learns the outcome only from `Task` deltas**: `persist`, `modelClass:"Task"`,
   and `status === "complete"` with `error != null` meaning failure. Mailspring calls
   `task.onError(task.error)` or `task.onSuccess()` there
   (`A:src/flux/mailsync-bridge.ts:544-562`).
5. At startup, `cleanupTasksAfterLaunch` deletes tasks still in `local` (the engine crashed
   during their local phase), so they never reach `complete` (`TaskProcessor.cpp:731-741`,
   called from `main.cpp:986`). Tasks in `remote` survive the restart and run when the
   foreground worker starts (`SyncWorker.cpp:203-229`). For `SendDraftTask` that re-run is a
   no-op reported as success (§3.5). Only the last 100 `complete` or `cancelled`
   tasks per account are kept (`TaskProcessor.cpp:743-775`).

Error keys Peregrine should handle. Most are in `TaskProcessor.cpp`:

| Key | Meaning |
|---|---|
| `send-failed` | Sending failed. `what`/`debuginfo` hold the reason. |
| `send-partially-failed` | Some per-recipient sends succeeded. The successful ones follow `:::` (`TaskProcessor.cpp:2609`). |
| `smtp-auth-disabled` | 5.7.139 (`TaskProcessor.cpp:2610-2613`). Reconnect with Graph scopes. |
| `no-sent-folder` | No folder or label with role `sent`. |
| `no-drafts-folder` | No **Folder** row with role `drafts` or `all`. Labels are never considered (§3.5). |
| `no-matching-folder` | The destination folder is gone. |
| `bad-accountid` | The draft's `aid` doesn't match the process. |
| `unhandled-exception` | Any other exception. |
| `Error*` | A mailcore code, such as `ErrorAuthentication` or `ErrorConnection`. |

### 3.5 Tasks Peregrine needs in v1

Common to every message task (`ChangeMailTask`: `A:src/flux/tasks/change-mail-task.ts:19-40`;
engine `inflateMessages`, `TaskProcessor.cpp:1103-1122`):

- Send **exactly one of the two keys**: `threadIds: string[]` or `messageIds: string[]`.
  **The engine branches on whether the `threadIds` key exists, not on whether it is empty**
  (`if (data.count("threadIds")) ... else if (data.count("messageIds"))`). A message-scoped
  task that also carries `"threadIds": []` ignores `messageIds`, changes nothing, and still
  completes with no error, so the optimistic overlay would reconcile as success (verified
  against the built binary). Mailspring's `ChangeMailTask` always serialises both arrays, so
  do not copy its shape. In Rust, model the target as an enum (`Threads(Vec)` |
  `Messages(Vec)`) that serialises exactly one key, and contract-test that a task never carries
  both.
- With `threadIds`, every message in each thread is affected and thread counters are rebuilt
  (`recomputeThreadAttributes`).

Each local phase sets `_sa` (syncedAt) to now + 24 h and increments `_suc` on every
affected message. Scans then don't revert the optimistic change before the remote phase
runs (`TaskProcessor.cpp:1135-1141`).

**ChangeUnreadTask** (`TaskProcessor.cpp:409-425`)
```json
{"__cls":"ChangeUnreadTask","id":"<uuid>","aid":"<acct>","status":"local","v":0,
 "threadIds":["<threadId>"],"unread":false,"canBeUndone":true,"source":"peregrine"}
```
Sets or clears `\Seen` on **every copy** (placement) of each message.

**ChangeStarredTask** (`TaskProcessor.cpp:427-443`): same shape with `"starred": true|false`. Sets `\Flagged`.
Message-scoped example (no `threadIds` key at all):
```json
{"__cls":"ChangeStarredTask","id":"<uuid>","aid":"<acct>","status":"local","v":0,
 "messageIds":["<messageId>"],"starred":true,"canBeUndone":true,"source":"peregrine"}
```

**ChangeFolderTask** (`TaskProcessor.cpp:459-628`; `A:src/flux/tasks/change-folder-task.ts`)
```json
{"__cls":"ChangeFolderTask","id":"<uuid>","aid":"<acct>","status":"local","v":0,
 "threadIds":["<threadId>"],
 "folder":{"__cls":"Folder","id":"<destFolderId>","aid":"<acct>","path":"Archive","role":"archive"},
 "sourceFolderIds":["<folderId the user was viewing>"]}
```
- `folder` is a full Folder JSON. `id` is required. `role` must be a string or absent;
  `"trash"` or `"spam"` moves **every** copy.
- `sourceFolderIds` (optional) limits which copies move. If it is empty, every copy outside
  Sent and Drafts moves. Never include the destination.
- The engine writes `undoPlacements: { messageId: [{folderId, bits}] }` into the task during
  the local phase. It arrives in the first Task delta (`TaskProcessor.cpp:585-598`, `800-802`).
  `bits` are 1 = unread, 2 = starred, 4 = draft.
- **Undo:** queue a new ChangeFolderTask with the same target key (`threadIds` or `messageIds`), `folder`
  = the first folder in `undoPlacements` (display only), `sourceFolderIds` = `[original
  destination id]`, and `restorePlacements` = the original task's `undoPlacements`. Each copy
  then goes back to the folder it came from (`TaskProcessor.cpp:459-523`;
  `change-folder-task.ts:179-213`). If `undoPlacements` never arrived, fall back to one
  task per original source folder.
- The local phase marks placements `pendingFolderId`, so the Message and Thread deltas show
  the destination at once. The remote phase uses MOVE, or COPY + `\Deleted` + EXPUNGE, and
  rewrites the UIDs.

**ChangeLabelsTask** (Gmail only; `TaskProcessor.cpp:631-698`; `A:src/flux/tasks/change-labels-task.ts`)
```json
{"__cls":"ChangeLabelsTask","id":"<uuid>","aid":"<acct>","status":"local","v":0,
 "threadIds":["<threadId>"],
 "labelsToAdd":[{"__cls":"Label","id":"<id>","aid":"<acct>","path":"Clients/Acme","role":""}],
 "labelsToRemove":[{"__cls":"Label","id":"<inboxLabelId>","aid":"<acct>","path":"INBOX","role":"inbox"}]}
```
- Both arrays are required. Every label needs **string** `path` and `role` (`""` if none). A
  null role throws, and the task fails.
- A label maps to its X-GM-LABELS value: role `inbox` → `\Inbox`, role `important` →
  `\Important`, anything else → `path` (`TaskProcessor.cpp:631-641`).
- Mailspring refuses `messageIds` for this task (`change-labels-task.ts:91-94`). Use `threadIds`.
- Undo: swap `labelsToAdd` and `labelsToRemove`.

**SyncbackDraftTask**: save a draft locally and upload it (`TaskProcessor.cpp:1329-1369`, `1049-1090`; remote phase: patch 0004)
```json
{"__cls":"SyncbackDraftTask","id":"<uuid>","aid":"<acct>","status":"local","v":0,
 "headerMessageId":"<uuid>@peregrine.local",
 "draft":{"__cls":"Message","v":0,"aid":"<acct>","id":"<omit on first save>","hMsgId":"<uuid>@peregrine.local",
   "subject":"Hi","body":"<p>html</p>","plaintext":false,"draft":true,
   "from":[{"name":"Owner","email":"owner@example.com"}],"to":[{"name":"A","email":"a@x.com"}],
   "cc":[],"bcc":[],"replyTo":[],"files":[],"rthMsgId":null,"fwdMsgId":null,"threadId":"","metadata":[]}}
```
- **`draft.v` is required (send 0).** `inflateClientDraftJSON` builds a new draft's base
  without `v`, and the `Message` constructor reads `version()` with `.get<int>()`, so a draft
  with no `v` fails every SyncbackDraftTask and SendDraftTask with `[json.exception.type_error.302]
  type must be number, but is null` (found on real Gmail, 2 Dec 2026; the fake engine accepted
  it). For an existing draft the engine keeps its stored version and bumps it.
- On the **first save, omit `draft.id`**. The engine assigns `id = base58(sha256(aid + ":" + hMsgId))`
  (`MailUtils.cpp:687-693`), and the Message persist delta carries it. Later saves send it.
- `body` is written to `MessageBody`. Keys the client sends take precedence over stored keys.
  `folders` is always discarded. `date` is set to now.
- **Drafts are uploaded** (Peregrine patch 0004; upstream's remote phase was empty, "right
  now we don't syncback drafts", `TaskProcessor.cpp:928-929`). The remote phase APPENDs the
  draft's stored state (row + `MessageBody`, MIME built like a send, Bcc kept) with
  `\Draft \Seen` to the Drafts folder (Gmail: to the `[Gmail]/Drafts` label), deletes the
  previous server copy after the new one exists, and moves the draft's placement to the new
  UID. A save superseded by a later queued save/send/destroy of the same draft skips the
  upload. A failed APPEND completes the task with the IMAP error (`retryable`/`offline` for
  network errors) and leaves the local draft as it was; the engine does not retry, the next
  save uploads. Details: engine-build §4 (0004).
- The local phase (`performLocalSaveDraft`) saves the Message row and `MessageBody`, then
  `ensureDraftPlacement` adds a placement with **remoteUID 0** ("not on the server"; it also
  keeps the orphan sweep from deleting the draft) in the Folder returned by `draftsFolder()`
  (`TaskProcessor.cpp:1092-1101`, `1365-1375`). After the upload that placement is replaced by
  the real UID. `draftsFolder()` searches **only the `Folder` table**: role `drafts`, then role
  `all`. On Gmail `[Gmail]/Drafts` is a Label, so **Gmail drafts are placed in the All Mail
  Folder** (after upload with the `\Draft` label in the placement's labels). Build every
  Drafts view and count from `Message.draft = 1` (§5.3). `no-drafts-folder` is raised only
  when no Folder has role `drafts` or `all`.
- **The draft's id is stable.** It stays `base58(sha256(aid + ":" + hMsgId))` (or, for a draft
  first synced from another client, the id it was synced under) through every save and
  upload, whatever changes in subject or recipients: a server copy flagged `\Draft` whose
  Message-ID matches a local draft row is recorded on that row (`idForRemoteMessage`). Keep
  `hMsgId` fixed for the life of a draft; a new `hMsgId` is a new draft.
- Server drafts made by other clients are synced down like any folder and can be edited
  here; the next save replaces their server copy with this client's version.
- Drafts survive loss of the local database once a save has reached the server (the task
  completed with no error).
- `rthMsgId` (In-Reply-To) and `fwdMsgId` are used when sending to set
  `In-Reply-To`/`References`. Only the single parent id is used; the full chain is not
  (`TaskProcessor.cpp:2711-2718`).
- Optional `hImportance`: `"high"` or `"low"`.

**SendDraftTask** (`TaskProcessor.cpp:2638-3052`; `A:src/flux/tasks/send-draft-task.ts`)
```json
{"__cls":"SendDraftTask","id":"<uuid>","aid":"<acct>","status":"local","v":0,
 "headerMessageId":"<hMsgId>","draft":{ <the full draft Message JSON incl. id, body, plaintext, from[0]> },
 "perRecipientBodies":null,"silent":false}
```
- `draft.body` (string), `draft.plaintext` (bool) and `draft.from[0]` are required. Without
  them the task fails.
- `perRecipientBodies` should be `null`. It is used for per-recipient tracking and must
  contain `self`. Graph accounts reject it when it has more than one entry.
- The local phase does nothing. The remote phase runs **at most once**: before it loads the
  draft, builds MIME or connects, `performRemoteSendDraft` sets `_performRemoteRan` and saves
  the task; if the flag is already set it returns at once (`TaskProcessor.cpp:2642-2649`).
  `performRemote` then marks the task `complete` **with no error** (`TaskProcessor.cpp:995-1027`).
  The engine never retries or re-sends; a re-send is always a new task.
- Failures that are caught (SMTP/Graph errors) give `complete` + `error` (`send-failed`,
  `smtp-auth-disabled`, `send-partially-failed`). They are not retried.
- Sending goes through SMTP, or through Graph when `graph_send` is set
  (`TaskProcessor.cpp:2792-2810`). Afterwards the engine deletes the draft's server copies,
  finds or APPENDs the Sent copy, and moves the draft's local placement to the sent message.
  The persist and unpersist deltas follow.
- Draft `metadata` entries are copied to the sent message, or to the thread when the
  `pluginId` starts with `thread:` (`TaskProcessor.cpp:3022-3050`).
- Attachments: `draft.files[]` File JSON. Each file must exist at the §1.3 path.
- Headers the engine adds: `Message-ID` (`draft.hMsgId`), `Date` (send time), `X-Mailer:
  Peregrine` (**[patch 0006]**, `X_MAILER` in §1.2), `In-Reply-To`/`References` as above. The
  uploaded Drafts copy (patch 0004) is built by the same function and carries the same headers.

**What a crash or kill during a send leaves** (DB is WAL + `synchronous=NORMAL`, so committed
writes survive a process kill):

| Process died | On restart | What really happened |
|---|---|---|
| While the task was `local` (tiny window: the local phase is empty) | `cleanupTasksAfterLaunch` deletes it; it never completes | Not sent |
| In `remote`, before the `_performRemoteRan` save committed | Runs normally, once | Sent once |
| After the flag save, before SMTP DATA / Graph `/send` was accepted | **`complete`, no error** | **Not sent.** The local draft row remains. |
| After the server accepted the message, before Sent filing and draft cleanup | **`complete`, no error** | Sent, but draft copies remain and there may be **no Sent copy**: Graph sends use DeleteAfterSubmit and the engine APPENDs the Sent copy itself; iCloud and Fastmail do not file one by default. A multi-recipient `perRecipientBodies` send can be partly delivered. |
| After the Sent copy exists, before the final status save | `complete`, no error | Sent |

The same false success follows any `abort()` while the flag is set, including a SQLite
exception inside `performRemote` (rethrown, `main.cpp:243-246`). An OS crash or power loss can
lose the last WAL commits, undo the flag save and cause a real second send after reboot: a
narrow residual duplicate risk.

**So `complete` with no error is not proof of delivery, and the app must keep its own outbox
state** (§8): record the send, keyed by task `id` + `headerMessageId`, before queueing; never
auto-requeue (a client re-queue is the only way the engine can send twice); mark a send
"possibly interrupted" if the engine exited while its task was `remote`; confirm delivery by
finding a `Message` with that `hMsgId` in Sent (Gmail: All Mail with `\Sent`); treat "not in
Sent" as **unknown**, not "not sent", and let the user choose to re-send with a duplicate
warning. The engine log ("Running SendDraftTask performRemote" and the SMTP/Graph lines for that
task id) is the only record of whether the server accepted it. Do not copy Mailspring's
`onSuccess` deletion of the draft's attachment files (`A:src/flux/stores/attachment-store.ts:56-58`)
until delivery is confirmed, or a lost send cannot be retried. Clean up a leftover local draft
after a recovered send so it cannot be sent again by accident.

**DestroyDraftTask** (`TaskProcessor.cpp:1388-1454`)
```json
{"__cls":"DestroyDraftTask","id":"<uuid>","aid":"<acct>","status":"local","v":0,"messageIds":["<draftId>"]}
```
The local phase removes the draft. Unpersist is emitted, and a hidden `deleted-<random>`
stub message takes over its server placements; its ids are written to `stubIds`. The
remote phase **does reach the server**: it deletes every server copy with a non-zero UID
(for example a draft another client saved) and the stubs (`TaskProcessor.cpp:383-405`,
`1438-1449`).

**SyncbackMetadataTask** (`TaskProcessor.cpp:2076-2124`; `A:src/flux/tasks/syncback-metadata-task.ts`)
```json
{"__cls":"SyncbackMetadataTask","id":"<uuid>","aid":"<acct>","status":"local","v":0,
 "modelId":"<threadId|messageId>","modelClassName":"thread","modelHeaderMessageId":null,
 "pluginId":"peregrine-snooze","value":{"expiration":1767225600}}
```
- The local phase upserts `{pluginId, value, v}` into the model's `metadata` array, writes
  `ModelPluginMetadata` (whose `value` column holds the **pluginId**) and emits a model
  persist delta.
- If `value.expiration` is a **number (unix seconds)**, the expiration worker emits a
  `metadata-expiration` delta for the model when that time passes. It keeps emitting one
  every 15 s or more until the expiration is cleared (§4.2).
- The remote phase uploads to the identity server. **With a null identity it is skipped**,
  so the metadata is local-only and does not sync between machines.
- `modelClassName` is lowercase (`thread` or `message`). An empty `value` (`{}`) removes the
  index row but keeps the version.

**Other tasks**

| Task | Shape | Notes |
|---|---|---|
| `ExpungeAllInFolderTask` | `{"folder":{id,path,...}}` | Empties Trash or Spam (`TaskProcessor.cpp:3103-3126`). Needed for "Empty trash". |
| `SyncbackCategoryTask` | `{"path":"New/Name","existingPath":"Old/Name"?}` | Creates or renames a folder or label. The engine writes `created` (`TaskProcessor.cpp:2015-2074`). |
| `DestroyCategoryTask` | `{"path":"Name"}` | Deletes the named folder or label (`TaskProcessor.cpp:2136-2216`). From `e735c44` it also deletes subfolders and refuses role-holding children. |
| `ChangeRoleMappingTask` | `{"path":"...","role":"archive"}` | Assigns a role to a folder locally (`TaskProcessor.cpp:3069-3101`). |
| `GetMessageRFC2822Task` | `{"messageId":"...","filepath":"/abs/out.eml"}` | Writes the raw message ("show original" / export). |
| `GetManyRFC2822Task` | | Bulk export. Cancellable. |
| `EventRSVPTask`, `SyncbackEventTask`, `DestroyEventTask`, `SyncbackContactTask`, `DestroyContactTask`, `*ContactGroup*` | | Calendar and contacts. Out of v1 scope. |

**Never send `SendFeatureUsageEventTask`.** It is Mailspring billing telemetry. With a
null identity it is a no-op, but it has no use for Peregrine (`TaskProcessor.cpp:3054-3067`).

**Undo semantics for the other tasks.** The client builds the inverse task; the engine
has no undo of its own:
- ChangeUnread/Starred: same task with the boolean flipped (`change-starred-task.ts:56-60`).
- ChangeLabels: swap the two arrays.
- ChangeFolder: `restorePlacements` (above).
- SyncbackMetadata: swap `value` and `undoValue` (`syncback-metadata-task.ts:122-128`).

Peregrine's optimistic overlay should key on the task `id` and drop the entry when the
`Task` delta with that id reaches `complete` or `cancelled`.

---

## 4. stdout protocol

### 4.1 Framing

stdout carries one JSON object per line, `\n`-terminated (`DeltaStream.cpp:142-151`).
**Split on `\n` and skip lines that don't start with `{`.** In `sync` mode the only
non-JSON lines are the startup prompts `Waiting for Account JSON:` and
`Waiting for Identity JSON:`, plus blank lines (`A:src/flux/mailsync-bridge.ts:480-498`).
Lines can be many megabytes (a Message delta with an HTML body, or a batch of a few
hundred threads). Use an unbounded line reader.

### 4.2 Delta envelope

```json
{"type":"persist"|"unpersist"|"metadata-expiration","modelClass":"<Class>","modelJSONs":[{...},...]}
```
(`DeltaStream.cpp:101-108`; type constants at `DeltaStream.hpp:32-34`)

- `persist`: full current JSON of each object, the same as the row's `data` column plus a few
  dispatch-only keys (below).
- `unpersist`: the object was deleted. `modelJSONs` holds the full last JSON.
  Only `id` is guaranteed.
- `metadata-expiration`: a model whose local metadata `expiration` passed. The JSON is the
  full model. Find which plugin expired by looking for `metadata[].value.expiration <= now`
  (`MetadataExpirationWorker.cpp:66-99`).

**`modelClass` values** (`TABLE_NAME` in `E:MailSync/Models/*.cpp`): `Message`, `Thread`,
`Folder`, `Label`, `Contact`, `ContactBook`, `ContactGroup`, `Calendar`, `Event`, `File`,
`Task`. **Process\* pseudo-classes:** see §4.3. `Account` is never emitted as a model. It
only appears inside `ProcessAccountSecretsUpdated`.

Dispatch-only keys on `Message` (`Models/Message.cpp:604-624`):

| Key | When |
|---|---|
| `body` | The body was just fetched or read back. |
| `fullSyncComplete: true` | The body was just fetched. Deprecated. |
| `rulesReady: true` | Once per incoming message, when it is ready for mail rules. |
| `headersSyncComplete: true` | `v == 1`, the first save. |

**Coalescing and batching** (`DeltaStream.cpp:69-99`, `137-208`; `MailStore.cpp:1549-1555`,
`860-876`):

- Deltas are buffered and flushed within a delay that depends on the store:
  - 5 ms for the main/stdin thread (`main.cpp:980`)
  - 500 ms for the sync workers (`SyncWorker.cpp:80`)
  - 500 ms default for calendar, contacts and metadata (`MailStore.cpp:99`)
  - 0 ms for `Process*` messages, which also flush everything buffered.
- Inside a `MailStoreTransaction`, deltas are held until commit and then emitted together.
- Consecutive items with the same `type` and `modelClass` merge into one line.
- Within one line, repeated saves of the same `id` **merge keys** into a single entry. The
  last value wins per key, and keys that only appear on some saves (`body`, `rulesReady`) are
  kept.
- **Ordering:** the buffer is a `std::map<modelClass, vector<item>>` (`DeltaStream.hpp:54`), so
  **one flush writes classes in alphabetical order** (`File`, `Folder`, `Label`, `Message`,
  `Task`, `Thread`, ...), not in the order they happened. Within a class, order is preserved.
  A persist followed by an unpersist of the same class produces two lines in that order.
  Separate flushes are in time order.
- The consumer must therefore not assume a `Thread` delta comes after the `Message` that
  caused it, or that a `Task` completion comes after its model changes. Apply each line as
  an upsert or delete keyed on `(modelClass, id)`. Reconcile the overlay on `Task` status,
  and re-query affected list views once the whole line batch has been applied.

### 4.3 Non-model messages (`Process*`)

These use the same envelope with `type:"persist"`. Mailspring's handling is in
`A:src/flux/mailsync-bridge.ts:506-524`.

| `modelClass` | `modelJSONs[0]` | Meaning / action | Emitted at |
|---|---|---|---|
| `ProcessState` | `{"id":acct,"accountId":acct,"connectionError":true\|false}` | Offline or online indicator. `false` is sent only after a `true`. | `DeltaStream.cpp:224-238`; `main.cpp:225`, `237`, `276`, `298`, `311` |
| `ProcessAccountSecretsUpdated` | full account JSON with the new `refresh_token` (and any passwords) | **Persist the secrets to the Keychain** (§2.4). Emitted in every mode that refreshes tokens, `test` included. Never log it. | `DeltaStream.cpp:210-214` |
| `ProcessIdentityRefreshNeeded` | `[]` | Identity server push. Never emitted with a null identity. | `DeltaStream.cpp:216-218`; `MetadataWorker.cpp:187-196` |
| `ProcessSearchResult` | `{"id":searchId,"accountId","done":bool,"phase":"searching"\|"fetching"\|"done","threadIds":[...],"errors":[...],"candidates","fetched","skipped"}`, or `{"id","accountId","done":true,"error":"..."}` | Result of `search-remote`. `threadIds` are local thread ids, so query the DB for the rows. | `SearchWorker.cpp:719-735`, `798-807` |

### 4.4 Worker-state lines and `engine:sync-state`

When `WORKER_STATE_EVENTS=1` (Peregrine always sets it), the engine writes
`{"type":"worker-state","worker":"background"|"foreground"|"main",...}` lines
(`DeltaStream.cpp:240-263`), flushing the buffered deltas first:
- background: `{"state":"running","wake":n}` at the start of each pass,
  `{"state":"sleeping","wake":n,"error":bool}` when it sleeps (error: after a failure);
- foreground: `busy` (as it starts, patch 0009, and after each IDLE), `idle` (entering IDLE),
  `{"state":"sleeping","error":true}` after a failure;
- either worker, while it waits 30-120 s to retry a rejected login **[patch 0015]**:
  `{"state":"sleeping","error":true,"reason":"login-rejected"}` (then foreground `busy` /
  background `running` when it tries again);
- main: `{"handled":"<type>","count":n,"interrupted":bool,"wake":n}` per stdin command.

The core parses them (`EngineLine::WorkerState`) and emits the Tauri event
**`engine:sync-state`**, the contract with the UI's sync indicator:

```
{accountId: string, state: "idle" | "syncing" | "offline" | "error", detail: string | null, at: number /* unix ms */}
```

Emitted only when `state` or `detail` changes (`src-tauri/src/engine/sync_state.rs`).
**The UI listens, then reads the snapshot** (a newer `at` wins, so an event that lands
before the snapshot answer is not overwritten): command `engine_sync_states` returns the
last event of every account (`[{accountId, state, detail, at}]`), since events emitted before
the webview's listener exists (app launch, where spawn is ~3 ms after setup; a reload) are
lost and an account that needs sign-in emits its `error` only once.
- process spawned → `syncing`; before the background's first event it counts as syncing;
- `offline` while `ProcessState.connectionError` is true;
- `error` (`detail: "login rejected; retrying"`) while a worker waits after a rejected login
  (patch 0015);
- `error` (`detail: "sync failed; retrying"`) while the last background or foreground event
  is a sleep with `error: true`;
- `syncing` while the background is running or the foreground is busy, else `idle`. A change
  to `syncing` that comes from worker-state lines is emitted only after it has lasted 1 s
  (`SYNCING_SHOWN_AFTER`), and dropped if anything else is set first: the foreground leaves
  IDLE for every task, `need-bodies` and pushed message, and most 120 s background passes are
  quick, so without it the indicator would flash on every keypress. Spawn's `syncing` and
  every other change are immediate. The core owns this debounce: the UI shows an
  `engine:sync-state` "syncing" at once (its own 1 s wait applies to overlay, outbox and other
  work, and to the `account:state` stand-in before the first event);
- process exit: stopped → `idle` with `detail: "stopped"`; a network exit → `offline`; any
  other exit (restart backoff), a failed migrate or launch, or a needed sign-in → `error` with
  the reason.
- **[patch 0016]** once every folder's headers are current (the `account:state` header
  summary below is done), a running background counts as idle: with a long body window it
  loops over the offline body backlog for hours, and that is not "syncing". The foreground's
  `busy` still is. A wake (`wake-workers`, launch, an error retry) marks every folder `busy`,
  which makes the background's header work count again until each folder's pass clears it;
  the pass after it checks every folder's headers before fetching any backlog body (rerunning
  at once only for folders whose last pass had body work), so that takes one quick pass, not
  the sum of the folders' body passes.

**Header sync vs the offline body download (`account:state`, patch 0016).** The core folds
the Folder deltas' `localStatus` (`src-tauri/src/engine/coalesce.rs`) into `account:state`
`{accountId, state, detail, progress, bodies}`:
- header sync: `syncing` with `progress` (mean folder progress, floored to 0.01) until every
  folder has `syncedMinUID <= 1` and `busy: false`, then `idle` ("Up to date"). With patch
  0016 `busy` is header work only (the walk to UID 1, an unfinished deep scan), so a body
  backlog no longer keeps an account "Syncing · 100%".
- the offline body download: while any folder's last pass reported
  `peregrineBodiesBusy: true`, `bodies` is `{have, want, fraction}`: messages in the body
  window (`BODY_SYNC_MAX_AGE_DAYS`, drafts of any age) with a server copy outside spam and
  trash, and how many of them have a `MessageBody` row (stored, failed for good, or being
  fetched). Counted read-only from the mail DB (`engine::bodies::progress`, an index probe per
  message, ~0.3 s on 30k messages) on a blocking thread, at most every 30 s
  (`BODY_PROGRESS_EVERY`), never awaited by the stdout loop. `null` when no backlog runs, the
  process exits or the account stops; a count that finishes after the backlog ended is
  dropped (generation checked and written under the state lock, which also orders the
  `account:state` events). A Folder `unpersist` delta drops that folder from the summary, so a
  folder deleted mid-backlog leaves no stale `busy` or `peregrineBodiesBusy`. It never makes the account `syncing` and never drives
  `engine:sync-state`; the UI shows it as a quiet secondary line ("Downloading for offline ·
  55%", `src/lib/syncStatus.ts`) in Settings → Accounts, the sidebar account tooltip and the
  sync indicator's popover (an info row, which does not show the indicator).

---

## 5. Database schema (version 17)

`PRAGMA user_version = 17` (`MailStore.cpp:127`). The DDL is spread across
`E:MailSync/constants.h:103-394` and the migration functions in `MailStore.cpp:222-640`.
The final shape of a fresh database is the combination V1 + V3 + V4 + V6-V9 +
V10_SETUP + V10_INDEX. That shape was reconstructed by running those statements in
order; the result is below.

**Conventions:**
- Every model table has `id` (PK), `accountId` (named `aid` inside JSON), usually
  `version`, and **`data`**: the full model JSON, which is what the deltas carry. The
  other columns are indexed copies of a few fields.
- **Only the columns in each model's `columnsForQuery()` are written. The rest are always
  NULL.** `Thread.snippet`, `Thread.participants`, `Thread.isSearchIndexed`,
  `Message.gThrId` and `Message.replyToHeaderMessageId` are never written: read those
  values from `data` (`Models/Thread.cpp:341-357`, `Models/Message.cpp:498-512`).
- Timestamps are **unix seconds as REAL/INTEGER**, even in columns declared `DATETIME`.
  The exception is `MessageBody.fetchedAt`, an SQLite `datetime('now')` text value.
- JSON booleans are true/false. Indexed boolean columns are 0/1.

### 5.1 Mail tables

```sql
CREATE TABLE Thread (id VARCHAR(42) PRIMARY KEY, accountId VARCHAR(8), version INTEGER, data TEXT,
  gThrId VARCHAR(20), subject VARCHAR(500), snippet VARCHAR(255) /*unused*/, unread INTEGER, starred INTEGER,
  firstMessageTimestamp DATETIME, lastMessageTimestamp DATETIME, lastMessageReceivedTimestamp DATETIME,
  lastMessageSentTimestamp DATETIME, inAllMail TINYINT(1), isSearchIndexed TINYINT(1) /*unused*/,
  participants TEXT /*unused*/, hasAttachments INTEGER);
-- indexes: ThreadDateIndex(lastMessageReceivedTimestamp DESC); ThreadUnreadIndex(accountId,lmrt DESC) WHERE unread=1 AND inAllMail=1;
-- ThreadUnifiedUnreadIndex(lmrt DESC) WHERE unread=1 AND inAllMail=1; ThreadStarredIndex / ThreadUnifiedStarredIndex (same, starred=1);
-- ThreadGmailLookup(gThrId); ThreadIsSearchIndexedIndex; ThreadIsSearchIndexedLastMessageReceivedIndex
```
`Thread.data` keys: `id`, `aid`, `v`, `__cls`, `subject`, `unread` (**count** of unread messages),
`starred` (count), `inAllMail` (bool: at least one copy outside Spam/Trash, `Thread.cpp:257`),
`lmt`, `lmrt`, `lmst` and `fmt` (last, last-received, last-sent and first message times),
`participants` (`[{name,email}]`), `attachmentCount`, `gThrId`, `searchRowId`, and `metadata`.
It also has `folders` and `labels`: arrays of Folder/Label JSON, each with `_refs` (number of
messages in it) and `_u` (unread count in it) (`Thread.cpp:263-335`).
**Threads have no snippet.** Use the latest message's `data.snippet`.

```sql
CREATE TABLE Message (id VARCHAR(40) PRIMARY KEY, accountId VARCHAR(8), version INTEGER, data TEXT,
  headerMessageId VARCHAR(255), gMsgId VARCHAR(255), gThrId VARCHAR(255) /*unused*/, subject VARCHAR(500),
  date DATETIME, draft TINYINT(1), unread TINYINT(1), starred TINYINT(1),
  replyToHeaderMessageId VARCHAR(255) /*unused*/, threadId VARCHAR(40));
-- MessageListThreadIndex(threadId, date ASC); MessageListHeaderMsgIdIndex(headerMessageId);
-- MessageListDraftIndex(accountId, date DESC) WHERE draft=1; MessageListUnifiedDraftIndex(date DESC) WHERE draft=1;
-- MessageListDateIndex(accountId, date DESC)
```
`Message.data` keys (`Models/Message.cpp:62-130`): `id`, `aid`, `v`, `__cls`, `hMsgId`,
`subject`, `date`, `threadId`, `gMsgId`, `rthMsgId`, `fwdMsgId`, `from`/`to`/`cc`/`bcc`/`replyTo`
(`[{name,email}]`), `unread`/`starred`/`draft` (OR over all copies), `folders`
(`{folderId: bits}`, where 1 = unread, 2 = starred and 4 = draft per copy), `labels` (Gmail
X-GM-LABELS strings such as `\\Inbox` or `Work/Acme`), `files` (File JSON), `snippet` and
`plaintext` (both set when the body is fetched), `extraHeaders`, `metadata`, plus
engine-internal `_sa`, `_suc`, `rr`, `_asc`.

List headers (Peregrine patch 0005; engine-build §4): `hListUnsub` (List-Unsubscribe),
`hListUnsubPost` (List-Unsubscribe-Post, e.g. `List-Unsubscribe=One-Click`, RFC 8058),
`hListId` (List-Id) and `hPrec` (Precedence, e.g. `bulk` / `list`). Strings, set at **header
sync** (no body fetch needed) and again at body fetch, unfolded and trimmed, present only when
the message has that header (absent key = no header; read with `json_extract`, which gives
NULL). They are not duplicated in `extraHeaders`. Rows synced before 0005 have them only after
a body fetch (`hListUnsub` / `hListUnsubPost` were already set there upstream).

The message `id` is a deterministic hash of headers, so it is stable across moves
(`MailUtils.cpp:753-800`). Deletion stubs have ids starting `deleted-` and subject
`Deleting...`. **Exclude them from views.**

```sql
CREATE TABLE MessageBody (id VARCHAR(40) PRIMARY KEY, value TEXT, fetchedAt DATETIME);
```
`value` is HTML. For plain-text messages it is the text and `Message.data.plaintext` is true
(`MailProcessor.cpp:424-437`). **`value IS NULL` is a placeholder** for a fetch that is in
progress or failed (`SyncWorker.cpp:1696-1702`). Send `need-bodies` for those, and for missing rows.

```sql
CREATE TABLE MessageFolder (rowid INTEGER PRIMARY KEY, accountId VARCHAR(8) NOT NULL, messageId VARCHAR(40) NOT NULL,
  folderId VARCHAR(40) NOT NULL, remoteUID INTEGER NOT NULL, unread TINYINT(1) NOT NULL DEFAULT 0,
  starred TINYINT(1) NOT NULL DEFAULT 0, draft TINYINT(1) NOT NULL DEFAULT 0,
  remoteXGMLabels TEXT NOT NULL DEFAULT '[]', pendingFolderId VARCHAR(40) NULL);
-- MessageFolderUIDIndex UNIQUE(accountId, folderId, remoteUID) WHERE remoteUID > 0; MessageFolderMessageIndex(messageId)
CREATE TABLE MessageOrphan (messageId VARCHAR(40) PRIMARY KEY, accountId VARCHAR(8) NOT NULL, since INTEGER NOT NULL);
```
These are engine bookkeeping: one row per server copy. The UI should read
`Message.data.folders` instead (see `E:CLAUDE.md` "Message Identity and Placements").

```sql
CREATE TABLE Folder (id VARCHAR(40) PRIMARY KEY, accountId VARCHAR(8), version INTEGER, data TEXT,
  path VARCHAR(255), role VARCHAR(255), createdAt DATETIME /*unused*/, updatedAt DATETIME /*unused*/);
CREATE TABLE Label  (same columns as Folder);
```
The id is `base58(sha256(accountId + ":" + path))` (`MailUtils.cpp:639-644`). `role` is one of
`inbox`, `sent`, `drafts`, `spam`, `trash`, `archive`, `all`, `important`, `starred`,
`snoozed`, or `""` (`MailUtils.cpp:371-373`). `data.localStatus` holds sync progress: `busy`,
`uidnext`, `syncedMinUID`, `bodiesPresent`, `bodiesWanted`, `messageCount` and so on
(`constants.h:34-51`). With patch 0016 `busy` means header work only, and
`peregrineBodiesBusy` (bool) says the folder's last background pass still fetched bodies
(§4.4); it is cleared with `busy` when the folder's STATUS fails and the pass skips it.

```sql
CREATE TABLE ThreadCategory (id VARCHAR(40) /*threadId*/, value VARCHAR(40) /*folderId or labelId*/,
  inAllMail TINYINT(1), unread TINYINT(1) /*thread unread in THIS category*/,
  lastMessageReceivedTimestamp DATETIME, lastMessageSentTimestamp DATETIME, PRIMARY KEY (id, value));
-- ThreadCategory_val_id UNIQUE(value, id); ThreadListCategoryIndex(lmrt DESC, value, inAllMail, unread, id);
-- ThreadListCategorySentIndex(lmst DESC, value, inAllMail, unread, id)
CREATE TABLE ThreadCounts (categoryId TEXT PRIMARY KEY, unread INTEGER /*threads*/, total INTEGER /*threads*/);
CREATE TABLE ThreadReference (threadId VARCHAR(42), accountId VARCHAR(8), headerMessageId VARCHAR(255),
  PRIMARY KEY (accountId, headerMessageId, threadId)) WITHOUT ROWID;
```
`ThreadCategory` is the join table behind every folder or label list. It is rewritten in
`Thread::afterSave` (`Thread.cpp:359-388`). `ThreadCounts` is kept by diffing
(`Thread.cpp:390-418`), and a row exists for every folder and label (`Models/Folder.cpp:74-91`).

```sql
CREATE VIRTUAL TABLE ThreadSearch USING fts5(tokenize='porter unicode61', content_id UNINDEXED, subject, to_, from_, categories, body);
CREATE VIRTUAL TABLE ContactSearch USING fts5(tokenize='porter unicode61', content_id UNINDEXED, content);
CREATE VIRTUAL TABLE EventSearch   USING fts5(tokenize='porter unicode61', content_id UNINDEXED, title, description, location, participants);
```
`ThreadSearch` has one row per thread (`content_id = Thread.id`). It is filled when headers
are ingested and extended when a body is fetched; `body` holds at most 15000 UTF-16 units per
message (`MailProcessor.cpp:243`, `521`, `745-809`; `constants.h:56-60`). `categories` is the
roles, or the paths for folders without a role, separated by spaces (`Thread.cpp:137-156`).

### 5.2 Other tables

```sql
CREATE TABLE Contact (id VARCHAR(40) PRIMARY KEY, data BLOB, accountId VARCHAR(8), email TEXT, version INTEGER,
  refs INTEGER DEFAULT 0, hidden TINYINT(1) DEFAULT 0, source VARCHAR(10) DEFAULT 'mail', bookId VARCHAR(40), etag VARCHAR(40));
-- ContactEmailIndex(email); ContactAccountEmailIndex(accountId, email); ContactBrowseIndex(hidden, refs, accountId)
CREATE TABLE ContactBook (id, accountId, data BLOB, version INTEGER, PRIMARY KEY(id));
CREATE TABLE ContactGroup (id, accountId, bookId, data BLOB, version INTEGER, name varchar(300), PRIMARY KEY(id));
CREATE TABLE ContactContactGroup (id, value, PRIMARY KEY (id, value));
CREATE TABLE File (id VARCHAR(40) PRIMARY KEY, version INTEGER, data BLOB, accountId VARCHAR(8), filename TEXT);
CREATE TABLE Task (id VARCHAR(40) PRIMARY KEY, version INTEGER, data BLOB, accountId VARCHAR(8), status VARCHAR(255));  -- TaskByStatus(accountId, status)
CREATE TABLE Calendar (id VARCHAR(40) PRIMARY KEY, data BLOB, accountId VARCHAR(8));
CREATE TABLE Event (id VARCHAR(40) PRIMARY KEY, data BLOB, accountId VARCHAR(8), etag VARCHAR(40), calendarId VARCHAR(40),
  recurrenceStart INTEGER, recurrenceEnd INTEGER, icsuid VARCHAR(150), recurrenceId VARCHAR(50) DEFAULT '');
CREATE TABLE ModelPluginMetadata (id VARCHAR(40) /*model id*/, accountId VARCHAR(8), objectType VARCHAR(15),
  value TEXT /*= pluginId*/, expiration DATETIME, PRIMARY KEY (value, id));
CREATE TABLE DetatchedPluginMetadata (objectId, objectType, accountId, pluginId, value BLOB, version INTEGER, PRIMARY KEY (objectId, accountId, pluginId));
CREATE TABLE Account (id VARCHAR(40) PRIMARY KEY, data BLOB, accountId VARCHAR(8), email_address TEXT);  -- unused (Account is never saved)
CREATE TABLE _State (id VARCHAR(40) PRIMARY KEY, value TEXT);  -- engine key/value (cursors, VACUUM_TIME)
```

`Contact.source` is `mail`, `gpeople`, `graph` or `carddav`. **Contacts found in mail**
(`source='mail'`) are created and scored from From, To and Cc. `refs` adds **10 per message
the user sent** to the address. A received message adds 1 only while `refs % 10 < 9`, so the
received contribution saturates at 9 and a received-only contact always ranks below anyone
the user has written to. Address-book contacts start at 100000, the cap. Drafts,
mail only in Spam or Trash, mail with more than 25 addresses, and automated senders are not
counted (`MailProcessor.cpp:843-900`, `Models/Contact.cpp:145-155`, `Models/Contact.hpp:30-39`).
These contact updates emit **no deltas** (`MailProcessor.cpp:852-859`). Read them from the DB.

### 5.3 Which tables Peregrine's UI queries

| UI need | Tables |
|---|---|
| Thread list for a folder or label, across accounts | `ThreadCategory` ⨝ `Thread` (+ `Folder`/`Label` to resolve ids by role) |
| Unread badges | `ThreadCounts` |
| Thread view | `Message` (by `threadId`) ⟕ `MessageBody`, `File` via `Message.data.files` |
| Sidebar | `Folder`, `Label`, `ThreadCounts` |
| Autocomplete | `ContactSearch` → `Contact` |
| Local search | `ThreadSearch` → `Thread` |
| Drafts list and count | `Message WHERE draft = 1` (`MessageListUnifiedDraftIndex`). **Not** the Drafts label's `ThreadCategory`/`ThreadCounts`: on Gmail, locally created drafts are placed in All Mail (§3.5). |
| Task outcomes after a restart | `Task` |

### 5.4 Example read-only SQL

Open the database with `SQLITE_OPEN_READONLY` (WAL). The Mailspring client opens it the
same way and sets `journal_mode=WAL`, `cache_size` and `mmap_size`
(`A:src/flux/stores/database-store.ts:56-87`). All of these queries were checked for
syntax against a v17 schema.

**Unified inbox, one page (keyset pagination)**
```sql
WITH inbox AS (
  SELECT id FROM Folder WHERE role = 'inbox'      -- Microsoft 365 (folder)
  UNION ALL
  SELECT id FROM Label  WHERE role = 'inbox'      -- Gmail (INBOX is a Label)
)
SELECT Thread.id, Thread.accountId, Thread.data,
       TC.unread AS unreadHere, TC.lastMessageReceivedTimestamp AS sortKey
FROM ThreadCategory AS TC
JOIN Thread ON Thread.id = TC.id
WHERE TC.value IN (SELECT id FROM inbox)
  AND TC.inAllMail = 1
  AND (TC.lastMessageReceivedTimestamp < :cursorTs
       OR (TC.lastMessageReceivedTimestamp = :cursorTs AND TC.id < :cursorId))
ORDER BY TC.lastMessageReceivedTimestamp DESC, TC.id DESC
LIMIT 50;
```
For the first page, drop the cursor clause. A thread appears once per matching category.
Add `DISTINCT` when several categories from the same account are selected, as the
Mailspring client does (`A:src/mailbox-perspective.ts:394-418`). For Sent, order by
`lastMessageSentTimestamp`. For Spam and Trash, drop `inAllMail = 1`. Starred:
`Thread.starred > 0 AND Thread.inAllMail = 1`. Unread view: `TC.unread = 1`.

**Unread counts**
```sql
SELECT categoryId, unread, total FROM ThreadCounts
WHERE categoryId IN (SELECT id FROM Folder WHERE role='inbox' UNION ALL SELECT id FROM Label WHERE role='inbox');
```

**Open a thread (messages and bodies)**
```sql
SELECT Message.id, Message.data, MessageBody.value AS body, MessageBody.fetchedAt
FROM Message
LEFT JOIN MessageBody ON MessageBody.id = Message.id
WHERE Message.threadId = :threadId
  AND Message.id NOT LIKE 'deleted-%'
ORDER BY Message.date ASC;
-- body IS NULL (row missing or placeholder) → send {"type":"need-bodies","ids":[...]} to that account's engine
```

**Autocomplete** (matches `ContactStore.searchContacts`, `A:src/flux/stores/contact-store.ts:39-78`;
`Matcher.Search`, `A:src/flux/attributes/matcher.ts:329-367`)
```sql
SELECT Contact.id, Contact.accountId, Contact.email, json_extract(Contact.data, '$.name') AS name, Contact.refs
FROM Contact
WHERE Contact.id IN (SELECT content_id FROM ContactSearch WHERE ContactSearch MATCH :q)  -- :q = '"ali"*'
  AND Contact.refs > 0 AND Contact.hidden = 0
ORDER BY Contact.refs DESC
LIMIT 30;   -- then de-duplicate by lower(email) across accounts and keep the top 10
```

**Full-text search**
```sql
SELECT Thread.id, Thread.accountId, Thread.data
FROM Thread
WHERE Thread.id IN (SELECT content_id FROM ThreadSearch WHERE ThreadSearch MATCH :q LIMIT 1000)
ORDER BY Thread.lastMessageReceivedTimestamp DESC
LIMIT 50;
-- :q examples: '"quarterly report"*'    'from_ : "alice"* AND body : "invoice"*'    'categories : inbox'
```
Escape user input by doubling `"` inside a quoted FTS phrase. Mailspring's structured
search compiler is `LocalSearchQueryBackend` (`A:src/flux/attributes/matcher.ts:300-327`).
For mail not yet synced locally, use the `search-remote` command (§3.2).

### 5.5 Schema version and migrations

- Version 17 (`MailStore.cpp:127`). `migrate()` runs every step from the current
  `user_version` upward, then sets it to 17. Every 30 days it also runs FTS `optimize` and
  `VACUUM` (`MailStore.cpp:222-311`).
- Progress text on stdout (`Running Migration`, `Running Vacuum`) tells the UI to show a
  "please wait" window (`A:src/mailsync-process.ts:536-552`).
- V10 needs 1.5× the database size free on disk (`MailStore.cpp:340-361`). Downgrading past
  V10 is not supported; the fix is to delete the database and resync.
- Peregrine contract tests should assert `PRAGMA user_version = 17` and the column set above.
  An engine upgrade that changes either must update this document.

---

## 6. Gmail vs Microsoft 365

| Aspect | Gmail / Google Workspace | Microsoft 365 (Exchange Online) |
|---|---|---|
| Folders synced | Only **All Mail, Spam, Trash**. Everything else is a **Label** row (`E:CLAUDE.md` "Gmail-Specific Behavior"; `SyncWorker.cpp:998-1025`). | Every IMAP folder is a **Folder** row. No Labels. |
| Inbox | `Label` with role `inbox` (path `INBOX`) | `Folder` with role `inbox` |
| Placement | Exactly one per message: All Mail, Spam or Trash. Labels are X-GM-LABELS on it. | One per copy. The same message can be in several folders (Inbox plus Sent for mail to yourself). Exchange can also store duplicate Sent copies. |
| Roles | Only from Gmail's special-use LIST flags (`GMAIL_SYSTEM_MAILBOXES`, `constants.h:467-489`) plus INBOX by name. User labels never get a role (`MailUtils.cpp:502-522`). | From special-use flags, otherwise from localized names (`COMMON_FOLDER_NAMES`, `constants.h:396-463`): Inbox, Sent Items, Drafts, Deleted Items → trash, Junk Email → spam, Archive. |
| Archive | `ChangeLabelsTask` removing the inbox Label (`A:src/flux/tasks/task-factory.ts:67-96`) | `ChangeFolderTask` to the `archive` Folder, with `sourceFolderIds` set to the current view |
| Trash / Spam | `ChangeFolderTask` to the Trash or Spam **Folder**. Every copy moves. | Same |
| Move to label / folder | `ChangeLabelsTask` (add the label; to "move", also remove the inbox label) | `ChangeFolderTask` |
| Not spam | `ChangeFolderTask` to All Mail, with `sourceFolderIds=[spam]` (`task-factory.ts:48-59`) | `ChangeFolderTask` to Inbox, with `sourceFolderIds=[spam]` |
| Star | `\Flagged`, which shows as `\Starred` | `\Flagged` (Outlook flag) |
| Sending | SMTP XOAUTH2 (`smtp.gmail.com:587`). Gmail files its own Sent copy, which the engine finds in All Mail. | SMTP XOAUTH2, or **Graph** with `graph_send`. Graph sending sets DeleteAfterSubmit, and the engine APPENDs its own Sent copy. |
| Drafts | Uploaded on save (patch 0004, §3.5): APPENDed to the `[Gmail]/Drafts` label, placement recorded on the **All Mail Folder** copy (Labels are never used for placements); UID 0 until the first upload. Server drafts from other clients are synced down. | Uploaded on save to the Drafts Folder (IMAP path, also for Graph-send accounts); UID 0 until the first upload. |
| Snoozed (SNZ-2) | With `container_folder:"Peregrine"` the engine creates the nested label `Peregrine/Snoozed` and gives it role **`snoozed`** (`SyncWorker.cpp:915-958`; `MailUtils.cpp:468-522`). Snooze is a `ChangeLabelsTask` adding the snoozed label and removing inbox. Unsnooze is the reverse. | The engine creates the folder `Peregrine/Snoozed` (path built with the server's namespace and delimiter, so possibly `Peregrine.Snoozed` or `INBOX.Peregrine.Snoozed`) with role `snoozed`. Snooze is a `ChangeFolderTask` to it with `sourceFolderIds=[inbox]`. Unsnooze is a `ChangeFolderTask` to Inbox with `sourceFolderIds=[snoozed]`. This is Mailspring's own logic (`A:internal_packages/thread-snooze/lib/snooze-utils.ts:28-58`). |
| Thread ids | `gThrId` (X-GM-THRID) is stored. Threading still uses references, and `ThreadGmailLookup` exists. | Threading by References / In-Reply-To (`ThreadReference`) |
| Contacts | People API (`gpeople`). Needs the `contacts` scope, otherwise it fails quietly. | Graph contacts (`graph`). Needs `Contacts.ReadWrite`. |
| Calendar | CalDAV at `apidata.googleusercontent.com`. Needs the `calendar` scope. | Graph calendars. Needs `Calendars.ReadWrite(.Shared)`. |
| Token refresh | No scope parameter. Client secret needed for Desktop clients. | Per-audience scopes, no client secret, `/common` unless overridden. |

**The helper folder.** On every `syncFoldersAndLabels()` pass (once at worker start, then
every background loop iteration, `SyncWorker.cpp:436`; `main.cpp:275`), if
`create_helper_folders` is true and no folder has role `snoozed`, the engine creates
`<container>` if missing, then `<container>/Snoozed` on the **server**
(`SyncWorker.cpp:818-843`, `904-947`). A folder the user deletes comes back on the next pass.
Creation errors are only logged (at error level, as is success) and sync continues.
- Any folder under `[Mailspring]/`, `Mailspring/` or the container (case-insensitive) gets
  its last path component as its role (`MailUtils.cpp:468-487`). So an existing
  `[Mailspring]/Snoozed` or `Mailspring/Snoozed` from a previous Mailspring install keeps
  role `snoozed`, and then no `Peregrine/Snoozed` is created.
- **Peregrine finds the snooze folder by role `snoozed`, never by path**, and disables snooze
  for an account that has none (helper folders off, or creation failed).
- `create_helper_folders:false` stops creation and therefore snooze (meant for O365 shared
  mailboxes, where every member would see the folder).
- Use a single-component container name: a multi-level value on a server whose delimiter is
  `.` probably never matches its own role check (inferred from code, untested).

---

## 7. What the Mailspring app does that Peregrine must replicate

1. **Migrate before syncing.** Run `--mode migrate` once per app launch, before any `sync`,
   `reset` or `test` process, and never on a per-account restart (§1.4). Show progress when
   `Running Setup`, `Running Migration` or `Running Vacuum` is printed.
2. **Supervision.** One process per account. Write account and identity JSON on stdin.
   Restart policy as in §1.5. Send `wake-workers` on system wake, network change and
   manual "sync now". SIGTERM on quit. Re-launch after account settings change, but not while
   a `SendDraftTask` is `remote`.
3. **Secrets.** Read the refresh token from the Keychain into the account JSON at spawn.
   Persist `ProcessAccountSecretsUpdated` back to the Keychain, in every mode (§2.4). Scrub `refresh_token`,
   `access_token`, `imap_password` and `smtp_password` from any log or error text
   (`A:src/mailsync-process.ts:253-285`).
4. **OAuth onboarding.** The engine only refreshes tokens. The app runs the authorization-code
   + PKCE flow with a loopback redirect, exchanges the code, reads the user's address, builds
   the account JSON, and validates it with `--mode test` (`A:.../onboarding-helpers.ts:326-577`).
   See m0-findings §OAuth for the endpoints and scopes.
   **Peregrine (ACC-9)** uses `--mode test` for password (`provider: "imap"`) accounts only:
   `Supervisor::test_account` writes the account JSON and `null` on stdin, after the
   once-per-launch migrate, with a 90 s timeout. The JSON line echoes the whole account
   (`imap_password`/`smtp_password` included) in `account`, and `log` is the IMAP/SMTP
   transcript, so Peregrine keeps only `error`, `error_service`, `error_advice` and
   `error_offline`, scrubbed, and never logs or stores the rest. With
   `smtp_verification: "login"` SMTP is only logged in to (no test message is sent). Success
   = exit 0 and `error: null`. Error codes seen against the harness's fake servers:
   `ErrorAuthentication` (service `imap`), `ErrorConnection` (closed port). OAuth sign-ins
   are not re-checked with `--mode test`.
5. **Draft creation flow** (`A:src/flux/stores/draft-factory.ts:57-91`; `draft-store.ts:395-425`, `560-720`):
   - Create a draft with a new `hMsgId` (Mailspring uses `<UUID>@getmailspring.com`; Peregrine should use its own domain), `from:[defaultMe]`, `draft:true`, `body`, and `plaintext`.
   - For replies, set `rthMsgId` to the parent's `headerMessageId`, the subject to `Re: ...`, recipients by reply or reply-all rules, and quote the body. For forwards, set `fwdMsgId` and copy the attachments into `files/`.
   - Queue `SyncbackDraftTask` without an `id`. Read the engine-assigned id from the Message persist delta, and send it on later saves. Debounce saves.
   - To send: final `SyncbackDraftTask`, then `SendDraftTask` with the full draft, through the app's outbox (§3.5, §8). Undo-send and send-later (SND-1..5) are held **in the app** and queued to the engine only at send time. Mailspring does it with a `send-later` metadata expiration on the draft.
   - Discard: `DestroyDraftTask {messageIds:[id]}`.
   - The engine does not build replies, quote, sign, or choose a From address. All of that is client work.
6. **Optimistic UI.** The engine's local phase already updates the DB within milliseconds,
   but Peregrine's overlay (PRD §7.3) must key on the task id and reconcile on the `Task`
   delta. On failure (`complete` + `error`), reverse the overlay and show `error.key` /
   `error.what`.
7. **Undo.** Build the inverse task (§3.5). For ChangeFolderTask, wait for the first Task
   delta so you have `undoPlacements`.
8. **Bodies on demand.** Send `need-bodies` for any message without a stored body when it
   is displayed or about to be. Mailspring batches these per account and sends once
   (`mailsync-bridge.ts:581-590`); Peregrine must do better, because the engine drops the
   request before its foreground worker exists (§3.2). Keep a **pending-bodies set per
   account**. Remove an id only when a `Message` persist delta with `body` arrives or
   `MessageBody.value` is non-NULL. Peregrine sends them once the engine's foreground is up
   (its first `worker-state` event), at once afterwards, and re-sends what is still missing
   every 60 s; the engine dedupes repeats (patch 0009). Spam/Trash messages, and older ones without `all`, always need this.
9. **Snooze, follow-up and send-later state** (SNZ, SND). Mailspring keeps these as plugin
   metadata with `expiration` and acts on `metadata-expiration` deltas; it uses the identity
   server only for multi-machine sync (`A:internal_packages/thread-snooze/lib/snooze-store.ts`,
   `A:internal_packages/send-later/lib/main.ts`). The PRD puts this state in Peregrine's app
   DB with Peregrine's scheduler. The engine is then used only for the server-side move
   (§6). The engine's local metadata + expiration mechanism works with a null identity and
   could be used instead, but its data is lost on `--mode reset` and is tied to engine ids.
   **The engine does not do SNZ-4 (bring a thread back early on a new reply) or SNZ-5
   (follow-up if no reply).** Peregrine must watch `Message` persist deltas with
   `headersSyncComplete` for threads it has snoozed or is tracking.
10. **Contacts ranking.** The engine maintains `Contact.refs`. The app does the query and
    ranking: FTS prefix match, `refs > 0`, `hidden = 0`, order by `refs DESC`, de-duplicate
    across accounts. It also needs its own "recently used" boosting if wanted
    (`A:src/flux/stores/contact-store.ts:39-95`). Contacts get no deltas, so re-query the DB.
11. **Mail rules.** The engine only marks `rulesReady`. Rules run in the client. Not in v1.
12. **Attachments.** Opening a file means finding `File` JSON on the message and reading
    `files/...` (§1.3). Files are written when the body is fetched. Composing means copying
    the file into `files/<id>` and adding File JSON to `draft.files` before sending.
13. **Roles.** If a role is missing (for example no Archive folder on Microsoft 365), let the
    user pick one and send `ChangeRoleMappingTask`. Mailspring shows "Preferences > Folders".
14. **Never send `SendFeatureUsageEventTask`**, and never pass an identity.

---

## 8. Rust core checklist for M1

Every must-do above, in one place.

**Launch and lifecycle**
- [ ] One shared `CONFIG_DIR_PATH`, one `edgehill.db` for all accounts; read it with a
      read-only, WAL-aware connection with a busy timeout, filtering by `accountId` (§1.3).
- [ ] Run `--mode migrate` once per app launch, before any `sync`/`reset`/`test` process; wait
      for exit 0 + `{"error":null}`; block startup on failure and offer Rebuild. Never migrate
      on a per-account restart or while sync processes run (§1.4).
- [ ] Spawn by absolute path with `env -i` plus `CONFIG_DIR_PATH`, `IDENTITY_SERVER=disabled`,
      `BODY_SYNC_MAX_AGE_DAYS=all`, and the Gmail or Microsoft vars (§1.2).
- [ ] Write the account JSON, then `null`, on stdin; never `--account`/`--identity`, never
      short options, never a dummy identity (§1.1, §2.5).
- [ ] `--mode reset` only while that account's `sync` process is stopped.
- [ ] SIGTERM on quit; defer supervisor restarts while any `SendDraftTask` is `remote`.

**Exit classification and health (§1.5)**
- [ ] Classify by signal + last stderr exception, not exit code: 1 = config, 141 = orphaned,
      2 = unpatched build, SIGABRT = fatal.
- [ ] Auth failure keys: `ErrorAuthentication`, `Invalid Response Code: 401|403`,
      `invalid_grant`, `invalid-xoauth2-resp` with an `"error"` object. Don't prompt for
      re-auth before the engine's ~2.5 min of retries end.
- [ ] `ErrorCertificate`/`ErrorTLSNotAvailable`: network/certificate, relaunch with backoff
      on network change; not auth.
- [ ] A `runListenOnMainThread` frame in the abort stack = Peregrine sent a bad packet; log
      it, don't resend it.
- [ ] Crash-loop limits (5 exits / 5 min, 2 auth exits / 30 min) with exponential backoff.
- [ ] Offline state from `ProcessState.connectionError` only; send `wake-workers` on
      network-up, wake and resume.
- [ ] Health check for silent loops: no Folder/Thread deltas N minutes after launch, or
      repeated `Invalid Response Code: 4xx` for the token URL in stderr/log → configuration
      error (e.g. missing `MS_OAUTH_TOKEN_URL`).

**stdin (§3.1)**
- [ ] Build packets from typed structs only. Enforce: `type` string; `queue-task.task` object
      with string `__cls`, `id`, `aid` (= account id), `status:"local"`; `cancel-task.taskId`
      string; `need-bodies.ids` string array.
- [ ] Message tasks serialise exactly one of `threadIds`/`messageIds`; never an empty
      `threadIds` alongside `messageIds` (§3.5).
- [ ] Contract tests for each abort case and for the one-key rule.
- [ ] No command is acknowledged: correlate tasks only through `Task` persist deltas.

**stdout (§2.4, §4)**
- [ ] Unbounded line reader; skip non-`{` lines; apply each line idempotently by
      `(modelClass, id)`; don't rely on class order within a flush.
- [ ] In **every** mode, including `test`, catch `ProcessAccountSecretsUpdated`, write its
      secrets to the Keychain immediately, use that account JSON on the next spawn, and never
      log or forward the line.
- [ ] Scrub `refresh_token`, `access_token`, `imap_password`, `smtp_password` from all logs.

**Bodies**
- [x] Per-account pending-bodies set; sent when the foreground comes up, re-sent every 60 s
      until a body arrives (§3.2, §7 item 8).

**Sending (§3.5)**
- [ ] App-side outbox keyed by task `id` + `headerMessageId`, recorded before queueing.
- [ ] Undo-send and send-later held in the app; queue `SendDraftTask` only at send time.
- [ ] Never auto-requeue. `complete` without error is not delivery: confirm via Sent (Gmail:
      All Mail with `\Sent`); missing from Sent = unknown; user-initiated re-send with a
      duplicate warning.
- [ ] Mark sends whose engine died while `remote` as "possibly interrupted"; keep draft
      attachments until delivery is confirmed; clean up leftover local drafts after recovery.

**Drafts and folders**
- [ ] Drafts upload on save (patch 0004): keep `hMsgId` fixed per draft, autosave via
      SyncbackDraftTask, surface a save's task error as "not synced"; Drafts views and counts come from
      `Message.draft = 1`, never the Gmail Drafts label (§3.5, §5.3).
- [ ] `container_folder:"Peregrine"`; find the snooze folder by role `snoozed`; disable snooze
      when an account has none (§6).
- [ ] Re-query `Contact` for autocomplete (no deltas); rank with the saturating `refs` (§5.2).

**OAuth and accounts**
- [ ] Gmail: `GMAIL_CLIENT_ID` byte-equal to `settings.refresh_client_id`, plus
      `GMAIL_CLIENT_SECRET`.
- [ ] Microsoft (`office365` and `outlook`): public-client Entra app whose consent includes
      `IMAP.AccessAsUser.All`, **`SMTP.Send`** and `offline_access` (plus Graph
      `Mail.ReadWrite`/`Mail.Send` for `graph_send`); full tenant `MS_OAUTH_TOKEN_URL`.
- [ ] Account JSON carries `id` and `refresh_client_id`; `smtp_username` equal to the mailbox
      address unless it is a shared mailbox (§2.1, §2.6).
