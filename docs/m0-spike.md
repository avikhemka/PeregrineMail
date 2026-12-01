# Peregrine M0 spike report

Status: written in a Linux x86_64 container. Not run on the owner's Apple Silicon Mac. No live mailbox was synced.
Companion: `/workspace/docs/engine-protocol.md` (wire contract). PRD: `prd.md` section 11 (M0), section 13 (risks).

Conventions: citations are `file:line` against the read-only checkouts. Engine paths are under `engine-src/MailSync/`. App paths are under `app-src/app/src/`. Items marked UNVERIFIED were not confirmed. Items marked LIVE were run in this environment.

## 1. What this run achieved

| Area | Result | Evidence |
|---|---|---|
| Source read | Done for the five notes and the PRD. Source checked for the points where notes conflicted or were thin. | Notes in `scratchpad/notes/`, source at `scratchpad/engine-src` and `scratchpad/app-src` |
| Pinned engine | Recorded: `e735c44bc1e92325aed8d54f77a86f0274460048` (2026-11-26). Working tree clean. No release tag. | `git -C engine-src rev-parse HEAD`, `git -C engine-src status --short` |
| Pinned app (for client behaviour) | `aefbe602e25d3493f4d3d72614d80c8db3b19395` (2026-11-30) | `git -C app-src rev-parse HEAD` |
| Linux x86_64 build | Built in an earlier pass. The binary is on disk (52 MB). The build was not repeated in this pass. | `scratchpad/notes/build.md` section (b), `scratchpad/notes/build-work/mailsync` |
| Unit tests (Linux) | Four unit binaries pass | `build.md` section (d) |
| Fake-IMAP suite (Linux) | 204 passed, 2 failed, 122 skipped (Docker servers not available). Both failures passed when rerun serially. | `/tmp/claude-0/pytest-fake.log` (last line `2 failed, 204 passed, 122 skipped`), `/tmp/claude-0/pytest-rerun.log` (`2 passed`) |
| Engine path guard | Confirmed live: the binary exits 2 unless its path contains `mailspring` | LIVE, `engine-protocol.md` section 1.2 |
| Run without identity | Migrate-only, LIVE: `--mode migrate` with `IDENTITY_SERVER` set to an unreachable address and no identity exits 0, prints `{"error":null}`, and creates `edgehill.db` with `user_version` 17 in WAL mode. It is migrate-only: it returns at `main.cpp:1250-1255`, before identity is read (`main.cpp:1295-1308`), so identity handling is not exercised | LIVE, `scratchpad/notes/run-check/cfg/edgehill.db` |
| Schema | Read live from the migrated database (tables and columns) | LIVE, `engine-protocol.md` section 5 |
| Stdin protocol and change stream | Documented from source. Not yet confirmed on a live sync. | `engine-protocol.md` sections 2 to 4 |
| Token handling | Engine-side refresh read from source. Not exercised, because no credentials were used. | `engine-protocol.md` section 8 |

Nothing in this run contacted an external service. `--mode install-check` was not run. It pings `IDENTITY_SERVER` (default `id.getmailspring.com`, `main.cpp:700-701`, `:149`) and runs an SMTP test against a Gmail address (`main.cpp:774`, `:785`). The earlier note that the permission system denied that call is UNVERIFIED: no source or notes file checked here records it.

## 2. Source-level findings

These are the findings that matter for the Peregrine design. Each cites the engine or app source. The full list is in `engine-protocol.md`.

1. **The engine runs without an identity.** `--identity null` is accepted (`MailSync/main.cpp:1305-1306`). Metadata sync and feature-usage events are skipped without identity (`TaskProcessor.cpp:2102-2105`, `:3055-3058`). The engine needs a non-empty `IDENTITY_SERVER` value only to start (`main.cpp:1235-1240`). The test harness runs sync this way (`test/harness/mailsync.py:186-195`, `:231-240`).
2. **The engine refreshes OAuth tokens itself.** Refresh is lazy, with a 60-second early-expiry margin (`XOAuth2TokenManager.cpp:104-160`). The refresh token and client id come from account settings. A rotated refresh token goes back to the app as `ProcessAccountSecretsUpdated` (`XOAuth2TokenManager.cpp:143-151`, send at `:148`; message built at `DeltaStream.cpp:210-213`). No stdin message updates secrets, so a token rotated during a run is delivered to the engine only on restart.
3. **The stdin format has one non-obvious rule.** Tasks must be wrapped in `{"type":"queue-task","task":{...}}` (`main.cpp:1021-1022`). The account and identity are read as two lines when not given as flags (`main.cpp:1269`, `:1301`). The app writes them only after the first stdout chunk (`app/src/mailsync-process.ts`, `stdout.once('data')`).
4. **The stdout stream is batches, not one object per line.** A line is one `{type, modelClass, modelJSONs}` batch (`DeltaStream.cpp:101-106`, `dump()`). Stdout also carries non-JSON prompts and migration text. `unpersist` carries the full object, not only an id (`MailStore.cpp:985`). The engine docs (`CLAUDE.md:96-97`) are wrong on both points.
5. **The body window is hard-coded at 90 days.** `SyncWorker::maxAgeForBodySync` returns three months with the comment `// three months TODO pref!` (`SyncWorker.cpp:1585-1587`). There is no config key, and the app does not override it (no match in `app-src/app`). The PRD decision "Offline history: everything, with full bodies" (PRD section 14) needs a source patch to be met.
6. **Retry and back-off are thinner than the PRD states.** PRD section 7.2 says the supervisor restarts an engine that exits "with back-off". The app restarts immediately, with no delay, throttled to 100 ms (`app/src/flux/mailsync-bridge.ts:397-421`, `ensureClients` `:207-227`). The engine adds a crash tracker: five exits in five minutes, or two auth failures in 30 minutes, stop automatic restarts (`mailsync-bridge.ts:68`, `:85-137`). Peregrine's supervisor must add its own back-off.
7. **A send can be lost on crash.** A send task marks `_performRemoteRan` before sending. A crash between that save and the send leaves the task `complete` without a send (`TaskProcessor.cpp:2646-2648`, `:998-999`). The code shows no recovery. This is **inference** from the code, not reproduced. Peregrine needs its own idempotency check before relying on a re-run.
8. **Abort paths.** A rethrown `SQLite::Exception` in the local phase and any non-retryable sync exception abort the engine (`TaskProcessor.cpp:877-884`; local phase: `main.cpp:1017`, `:1023`, `:1129-1131`; sync loops: `main.cpp:233-235`, `:307-309`). Peregrine must treat any child exit as possible and reconcile on restart.
9. **Path guard.** The binary must be at a path containing `mailspring` (`main.cpp:1204-1211`, confirmed live). Packaging must respect this, or the engine must be patched.
10. **Account JSON needs `refresh_client_id`.** The app sets it (`app-src/app/internal_packages/onboarding/lib/onboarding-helpers.ts:356`, `:491`). The app's settings type list leaves it out (`app/src/flux/models/account.ts:96-119`). Peregrine must write it.
11. **Provider strings.** The engine gates Gmail behaviour on `"gmail"` (`DAVWorker.cpp:447`; `TaskProcessor.cpp:1457` is the Gmail contacts-source mapping in `_contactSource`, not a behaviour gate) and Microsoft behaviour on `"office365"` or `"outlook"` (`MailSync/Models/Account.cpp:137`).
12. **Stdout secrets.** `ProcessAccountSecretsUpdated` puts tokens on stdout in clear text (`DeltaStream.cpp:210-214`). Peregrine's log path must not write those lines.
13. **Multi-byte split.** The app decodes stdout chunks without a `StringDecoder` (`app/src/mailsync-process.ts`, streaming path). Peregrine should split on the newline byte first, then decode.

## 3. Linux build result

From the build notes, reproduced here without rerunning the build:

- Dependencies installed with apt on Ubuntu 24.04 (gcc 13.3, cmake 3.28.3, OpenSSL 3.0.13). Package list in `build.md` section (b).
- `libetpan.a`, `libMailCore.a` and the `mailsync` executable built with exit 0. The `mailsync` binary is 52 MB.
- Two deviations from `build.sh` were needed, and both are recorded. First, `--with-openssl=/opt/openssl` points at a path that does not exist here, and the flag was silently ignored (`config.log` lines 644-733), so the system OpenSSL was used. Second, libetpan was installed to `/usr/local` rather than `/usr`. The build is not reproducible until the hard-coded `/opt/openssl` is removed or documented (`build.md`, Deviations).
- The build does not use vcpkg on Linux. `vcpkg.json` feeds the Windows build only.
- Not built: the `build.sh` Linux packaging steps (copying into `../app`, bundling SASL, writing the wrapper script, and `tar`).

## 4. What could not be done here

| Item | Why | What it would take |
|---|---|---|
| Apple Silicon (arm64 and universal) build | Container is Linux x86_64. No Xcode or macOS SDK. | The owner's Mac, running `build.sh` on macOS (section 6 below) |
| Live sync of the owner's two mailboxes | Needs OAuth credentials for each account and the owner's network. Not given to this run. | The owner's Mac, plus a refresh token for each account (section 6) |
| `install-check` | Pings `IDENTITY_SERVER` (default `id.getmailspring.com`, `main.cpp:700-701`, `:149`) and runs an SMTP test against a Gmail address (`main.cpp:774`, `:785`). The earlier permission-system denial is UNVERIFIED. | Not needed for M0. Skip it. |
| Dovecot and Cyrus test scenarios | No Docker daemon in the container. | Docker on a Mac, or a local Dovecot (`HARNESS_DOVECOT_MODE=local`) |
| Certificate-check scripts (`test/certificates/`) | Need the system CA store and `/etc/hosts` edits. | Run on the Mac if certificate pinning matters for Peregrine |
| Microsoft 365 tenant behaviour | No tenant access. | IT registers the Entra app and enables IMAP (PRD section 14) |
| Gmail OAuth token refresh | No credentials. | Owner's Google OAuth client and refresh token |

## 5. PRD section 13 technical rows

### 5.1 The engine needs a Mailspring identity and identity server

**Verdict: resolved at source and fake-IMAP harness level. No patch needed for mail sync. Live sync without identity is UNVERIFIED.** The engine runs with `--identity null` and an unreachable `IDENTITY_SERVER` (sections 2.1 and 2.4 of `engine-protocol.md`). The degraded features are:

- Plugin metadata sync: skipped (`MetadataWorker.cpp:47-49`).
- Feature-usage events: skipped (`TaskProcessor.cpp:3055-3058`).
- CardDAV and CalDAV host discovery for generic IMAP accounts: the call goes out unauthenticated, and on failure it retries next cycle (`DAVWorker.cpp:691`, `:853-855`, `:483-491`). Gmail does not use this lookup (`DAVWorker.cpp:442`). Whether production accepts the unauthenticated call is **UNVERIFIED**.

Risk to keep in view: if an identity is ever present and the metadata server rejects it with a non-retryable error, the engine calls `abort()` (`MetadataWorker.cpp:75`, `:83`). Peregrine runs with no identity, so this is avoided. The optional guard is in `identity.md` section 5 (a flag check at `main.cpp:1400-1404` and a guard at `MetadataWorker.cpp:47`). It is not needed for M0.

Plan: run with `--identity null` in M1. Decide in M1 whether Peregrine needs engine-side calendar and contacts. If not, leave DAV discovery degraded. If so, point `IDENTITY_SERVER` at a local stub that answers `POST /api/resolve-dav-hosts` (the engine's fake server does this for tests, `test/fakeimap/graph.py:50-52`, `:313`).

Evidence: the fake-IMAP harness runs sync with `identity=None` (default at `test/harness/mailsync.py:186-187`, environment at `:231-233`). The LIVE migrate run is migrate-only and does not reach identity handling (see section 1). The `baseline-initial-sync` scenario passed (2 passed, 5 skipped), per the build notes.

### 5.2 Exact stdin message formats and OAuth token handling

**Verdict: resolved at source level. Live check still needed.**

- Formats: section 2 of `engine-protocol.md`. Stdin is newline-delimited JSON. Account and identity are two lines, or flags. Tasks are `queue-task` envelopes. The command table is complete (nine types, `main.cpp:1016-1130`).
- OAuth: the engine refreshes tokens itself (`XOAuth2TokenManager.cpp:104-160`). Peregrine must supply `refresh_token` and `refresh_client_id` in the account JSON, keep them in Keychain, and write back `ProcessAccountSecretsUpdated` rotations.
- Gmail: refresh uses `https://www.googleapis.com/oauth2/v4/token` with no `scope` parameter (`NetworkRequestUtils.cpp:205`, `:213`). The client secret is sent only for the built-in client id (`:236-239`). Whether Google accepts a Peregrine-owned Desktop client without a secret is **UNVERIFIED**.
- Microsoft: refresh uses the `outlook.office.com` audience for IMAP and SMTP (`NetworkRequestUtils.cpp:227-228`). Graph audiences are separate (`:221-226`).
- Expiry: PRD section 10 says that with a Google External app in Testing mode, refresh tokens expire after seven days. Peregrine's owner should use an Internal workspace consent screen or publish the app. This was not tested.

Plan: M1 builds the Keychain-backed token store and the account JSON writer. M0's live step (section 6) confirms that one refresh per account works.

### 5.3 Microsoft 365 IMAP and SMTP

**Verdict: plan with two checks. UNVERIFIED for the owner's tenant.**

- The engine uses XOAUTH2 for IMAP and SMTP (`MailUtils.cpp:1020-1027`, `:1077-1085`). The hosts come from the app's provider table: `outlook.office365.com` for IMAP and `smtp.office365.com` for SMTP (`app-src/app/internal_packages/onboarding/lib/mailcore-provider-settings.json:1141`, `:1148`).
- The token audience is `outlook.office.com`, while the hosts are `office365.com`. The app ships this pairing. Acceptance for every tenant is **UNVERIFIED**.
- If SMTP AUTH is disabled for the tenant, the engine can send through Microsoft Graph. This needs `graph_send` true, which the app sets only when the user consented to `Mail.Send` and the mailbox is not shared (`onboarding-helpers.ts:487-493`). The send path is `TaskProcessor.cpp:2796-2812` and `:2491-2503`. Graph send rejects separate per-recipient bodies (`:2797-2799`).
- The PRD says Mailspring 2.0 (release candidate) adds Graph sending, and asks to pin to that line. The checkout already contains the Graph send path (above). The app's CHANGELOG top entry is 1.26.2 (2026-10-22). Whether this checkout is the 2.0 line is **UNVERIFIED**. The PRD's 2.0 release notes link was not read.

Plan: (1) IT enables IMAP for the mailbox and registers the Entra app with IMAP, SMTP and offline access (PRD section 10). (2) Test SMTP AUTH with the owner's account. If it fails, set `graph_send: true` and reconsent with `Mail.ReadWrite` and `Mail.Send`. The Graph path is in the pinned engine, so Peregrine need not build Graph send.

### 5.4 Upstream protocol drift

**Verdict: real risk, manageable by pinning and contract tests.**

- Upstream docs already disagree with the code (`engine-protocol.md` section 10). The contract is the code, not the docs.
- The engine checkout has no release tag. Pinning is to a commit (`e735c44bc1e92325aed8d54f77a86f0274460048`).
- The app and engine must be checked together, since the app is the engine's only client. The app's CHANGELOG top entry is 1.26.2. The engine commit is from late November 2026.

Plan:

1. Pin the engine commit in Peregrine's build config. Do not float to `main`.
2. Record stdout fixtures from the pinned engine against the fake IMAP server, and replay them in the Rust core's contract tests (PRD section 12). A change in the batch shape or the record set then fails the build.
3. On every upgrade, rerun the upstream fake-IMAP suite. The baseline in this environment is 204 passed, with two timing-sensitive failures under `-n 4`. Both passed serially.
4. Re-read `engine-protocol.md` sections 2, 4 and 5 on every bump.

### 5.5 The three-month body window

**Verdict: confirmed hard-coded. Decision needed.**

- Source: `SyncWorker.cpp:1585-1587`. No config key. The app does not override it.
- Old bodies are fetched on demand (`need-bodies`, `main.cpp:1066-1072`). Search with `fetchLimit` fetches newest first (`SearchWorker.cpp:405`, `:450-453`; `:284-292` only parses `fetchLimit`).
- Headers are not windowed. The initial sync walks every UID (`SyncWorker.cpp:582-600`). The cost of the initial sync and disk use are not measured (UNVERIFIED).
- Conflict: PRD section 14 says offline history is "everything, with full bodies". The 90-day default does not meet that.

Plan: a one-function patch to `maxAgeForBodySync`, read from an environment variable or account setting, carried as a patch file in the Peregrine repository (GPLv3 permits this, PRD section 15). Two side effects follow and must be accepted or handled: the cache purge (`cleanMessageCache`, `SyncWorker.cpp:1535-1552`) stops removing old bodies, and the first body pass downloads the whole mailbox. Measure the disk use during the live step in section 6.

### 5.6 WKWebView rendering (M1 scope)

**Not assessed in M0.** This row belongs to M1 (PRD section 13, risk table: "Benchmark in M1 with the real list"). No UI was built in M0.

## 6. M0 exit test status

PRD exit test for M0: "Both mailboxes sync into SQLite with no Mailspring app and no Mailspring account, or the required patch is documented."

**Status: PARTIAL.**

Met:

- The engine builds on Linux x86_64 and passes its unit tests and most of the fake-IMAP suite (section 1).
- The engine runs with no Mailspring identity in the fake-IMAP harness's no-identity sync scenarios. The LIVE migrate run does not exercise identity handling.
- The path-guard constraint is documented (section 2, item 9). The body-window change is a candidate patch, not a decided requirement (section 5.5; PRD section 14 is the open decision), so it is not counted here. The identity patch is not needed.
- The protocol document exists (`engine-protocol.md`).

Not met:

- No live sync of either mailbox. This needs the owner's Mac and credentials (section 4).
- No Apple Silicon build. The Linux binary is not the shipping target.

Which OR branch applies: neither is met in full. Branch 1 (both mailboxes sync with no app and no account) is not met, because no live sync was run. Branch 2 (required patch documented) is not claimed, because the only candidate patch, the body window, is undecided (section 5.5), and the path guard is a packaging constraint rather than a patch. PARTIAL reflects the source and fake-IMAP work done. Under a strict reading of the OR, the verdict could be NOT MET instead; that is for the owner to decide.

Reason for PARTIAL rather than NOT RUN: the document and identity parts ran, and the sync was exercised against fake servers only.

## 7. Steps to close M0 on the owner's Mac

Run these in Terminal on the Apple Silicon Mac. Use placeholders for all account values. Do not paste real tokens into chat or into files that are committed.

### 7.1 Record the environment

```
sw_vers
uname -m
xcodebuild -version
```

Pass: `uname -m` prints `arm64`, and `xcodebuild -version` prints a version. Output is saved to `~/peregrine-m0/env.txt`.

### 7.2 Get the pinned engine

```
mkdir -p ~/peregrine-m0 && cd ~/peregrine-m0
git clone https://github.com/Foundry376/Mailspring-Sync.git engine
cd engine
git checkout e735c44bc1e92325aed8d54f77a86f0274460048
git rev-parse HEAD
git status --short
```

Pass: `git rev-parse HEAD` prints `e735c44bc1e92325aed8d54f77a86f0274460048`, and `git status --short` prints nothing.

### 7.3 Build the universal binary

`build.sh` writes its output to `../app` relative to the engine directory.

```
cd ~/peregrine-m0/engine
mkdir -p ~/peregrine-m0/app/dist
./build.sh
lipo -archs ~/peregrine-m0/app/mailsync
```

Pass: `lipo -archs` prints both `arm64` and `x86_64`, and `build.sh` exits 0.

If it fails, save the full output to `~/peregrine-m0/build-error.txt` and stop. Do not edit the engine checkout. Known risk: `build.sh` relies on `Vendor/libetpan/build-mac`, which needs `update.sh` and a dependency tarball. Whether this works offline is **UNVERIFIED** (`build.md` section (c)).

### 7.4 Place the binary at a path the engine accepts

The engine exits with code 2 unless its path contains `mailspring`.

```
mkdir -p ~/peregrine-m0/mailspring-bin
cp ~/peregrine-m0/app/mailsync ~/peregrine-m0/mailspring-bin/mailsync
~/peregrine-m0/mailspring-bin/mailsync --help; echo "exit=$?"
```

Pass: usage text is printed and the line reads `exit=0`.

### 7.5 Migrate a fresh database with no identity

```
export CONFIG_DIR_PATH=~/peregrine-m0/cfg
export IDENTITY_SERVER=http://127.0.0.1:9/unreachable
mkdir -p "$CONFIG_DIR_PATH"
~/peregrine-m0/mailspring-bin/mailsync --mode migrate; echo "exit=$?"
sqlite3 "$CONFIG_DIR_PATH/edgehill.db" 'PRAGMA user_version;'
sqlite3 "$CONFIG_DIR_PATH/edgehill.db" 'PRAGMA journal_mode;'
```

Pass: migrate prints `{"error":null}` and `exit=0`. `user_version` prints `17`. `journal_mode` prints `wal`.

### 7.6 Create the account files

One file per mailbox, in `~/peregrine-m0/accounts/`. Use `chmod 600`. Delete them when the spike ends.

Gmail example (placeholders only):

```json
{"id":"<account-id>","provider":"gmail","emailAddress":"<gmail-address>","settings":{"refresh_token":"<refresh-token>","refresh_client_id":"<google-desktop-client-id>","imap_host":"imap.gmail.com","imap_port":993,"imap_username":"<gmail-address>","imap_security":"SSL / TLS","imap_allow_insecure_ssl":false,"smtp_host":"smtp.gmail.com","smtp_port":465,"smtp_username":"<gmail-address>","smtp_security":"SSL / TLS","smtp_allow_insecure_ssl":false}}
```

Microsoft 365 example (placeholders only). Use `"provider":"office365"`. Set `"graph_send":true` only if SMTP AUTH is off (section 5.3).

```json
{"id":"<account-id>","provider":"office365","emailAddress":"<work-address>","settings":{"refresh_token":"<refresh-token>","refresh_client_id":"<entra-app-client-id>","imap_host":"outlook.office365.com","imap_port":993,"imap_username":"<work-address>","imap_security":"SSL / TLS","imap_allow_insecure_ssl":false,"smtp_host":"smtp.office365.com","smtp_port":587,"smtp_username":"<work-address>","smtp_security":"STARTTLS","smtp_allow_insecure_ssl":false}}
```

Refresh tokens: this spike has no OAuth helper yet. Obtain each refresh token with a one-off OAuth flow using the owner's own client (Google Desktop client; Entra public client with IMAP and SMTP delegated scopes plus `offline_access`). Alternatively the owner may read the existing refresh token from the Keychain item `<email>-refresh-token` if Mailspring is still installed (`app/src/key-manager.ts:76-85`). That exposes the token to the spike, so it is the owner's decision. The M0 exit test does not pass without a token.

Pass for this step: each file parses with `python3 -m json.tool < file` and contains a non-empty `refresh_token`.

### 7.7 Sync one mailbox

Hold stdin open with a FIFO. Without this, the engine exits 30 seconds after stdin closes.

```
mkfifo ~/peregrine-m0/gmail.in
~/peregrine-m0/mailspring-bin/mailsync --mode sync --identity null \
  < ~/peregrine-m0/gmail.in \
  > ~/peregrine-m0/gmail.out 2> ~/peregrine-m0/gmail.err &
echo $! > ~/peregrine-m0/gmail.pid
exec 3> ~/peregrine-m0/gmail.in
cat ~/peregrine-m0/accounts/gmail.json >&3
```

Repeat with `office.in`, `office.out`, `office.err` for the Microsoft account. Both processes share `$CONFIG_DIR_PATH`, which is the intended model (`engine-protocol.md` section 1.1).

Stop a process when done: `kill -TERM $(cat ~/peregrine-m0/gmail.pid)`.

### 7.8 Check the results

Wait at least 10 minutes, then run these with the database opened read-only:

```
sqlite3 -readonly "$CONFIG_DIR_PATH/edgehill.db" \
  "select accountId, count(*) from Message group by accountId;"
sqlite3 -readonly "$CONFIG_DIR_PATH/edgehill.db" \
  "select accountId, role, path from Folder;"
sqlite3 -readonly "$CONFIG_DIR_PATH/edgehill.db" \
  "select count(*) from MessageBody;"
grep -c '"modelClass":"Message"' ~/peregrine-m0/gmail.out
grep -c '\*\*\* Mailspring Sync' ~/peregrine-m0/gmail.err
```

Pass, per account:

- `Message` rows exist for both account ids, and the row count is not zero.
- `Folder` rows include `inbox` and `sent` for both accounts. The Gmail account also has `all`, `spam` and `trash` (`engine-protocol.md` section 5.5).
- `gmail.err` has no `*** Mailspring Sync` lines (count `0`). Any other output is recorded.
- Repeat the `Message` count 10 minutes later. It should not fall.

Check the network: `lsof -nP -i -a -p $(cat ~/peregrine-m0/gmail.pid)`. Pass: the remote endpoints are IMAP, SMTP and Google or Microsoft hosts. There are no connections to `id.getmailspring.com`, which is unreachable by design (`IDENTITY_SERVER=127.0.0.1:9`).

Check the body window: `MessageBody` count is informational. Compare with the count of messages dated in the last 90 days. The difference should be zero for the default build.

Record disk use: `du -sh ~/peregrine-m0/cfg`. Record it in the M0 notes. It answers section 5.5.

### 7.9 Optional: run the upstream suite on the Mac

```
cd ~/peregrine-m0/engine
python3 -m venv .venv
.venv/bin/pip install -r test/requirements.txt
MAILSYNC_BIN=~/peregrine-m0/app/mailsync .venv/bin/python -m pytest test --servers fake -n 4
```

Pass: no failures other than the two timing-sensitive tests named in section 5.4. Docker-based servers are optional.

### 7.10 What counts as M0 passed

All of these:

1. Steps 7.1 to 7.5 pass (build, path, no-identity migrate).
2. Step 7.7 runs for both accounts, and step 7.8 passes for both.
3. The output files (`env.txt`, `build` log, `gmail.out`, `gmail.err`, the SQL results and `du` output) are attached to the M0 notes. No token or address goes into the notes.
4. Section 5.5 disk figure and first-sync time are recorded.

Then update the exit-test status in section 6 of this report from PARTIAL to PASS.

## 8. Open items

- UNVERIFIED: live behaviour of the owner's Gmail and Microsoft 365 accounts (sections 4, 5.2, 5.3).
- UNVERIFIED: whether the pinned engine is the 2.0 line the PRD mentions (section 5.3).
- UNVERIFIED: production acceptance of the unauthenticated DAV host lookup (section 5.1).
- UNVERIFIED: initial sync time and disk use (section 5.5).
- Inference only: the send-on-crash risk (section 2, item 7).
- Not yet written: the OAuth helper that obtains refresh tokens for the spike (section 7.6).
- The app-side spawn path in the notes was wrong and is corrected in `engine-protocol.md` (item 9 of its section 10).
