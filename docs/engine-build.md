# Engine build (M0 spike): Mailspring-Sync on Apple Silicon

Status, 1 Dec 2026: **it works.** The engine builds from source for arm64 with stock Xcode
and no extra dependencies. It syncs a password IMAP account (Dovecot 2.3 in Docker) into
SQLite from the command line, with no Mailspring app, no Mailspring identity and no reachable
Mailspring server. Two of the three patches below are optional hardening/product changes.
The third makes the body-download window configurable.

Revised 1 Dec 2026 after the adversarial M0 review: `fetch-engine.sh` now verifies the
working tree (§3), `build-engine.sh` smoke-tests in a clean environment (§3), patch 0001
treats any non-http(s) `IDENTITY_SERVER` as disabled and skips install-check's `/ping`,
patch 0002 walks an "all"/long window as a bounded per-folder backlog instead of an
account-wide scan (§4), and the fixtures replay the real stdin handshake (§7).

| | |
|---|---|
| Engine | [Foundry376/Mailspring-Sync](https://github.com/Foundry376/Mailspring-Sync), C++17, GPLv3 |
| Pinned SHA | `e735c44bc1e92325aed8d54f77a86f0274460048` (upstream master, 26 Nov 2026; bumped from `beea1db` on 2 Dec 2026, §1) |
| Patches | `patches/engine/0001..0015` (committed inside the checkout by `scripts/fetch-engine.sh`; HEAD `1782e5208ad7`) |
| Output | `build/engine/mailsync` (arm64, ad-hoc signed) + `build/engine/icu-tzdata/` + `BUILD-INFO.txt` |
| Binary size | 10,403,568 bytes (9.9 MiB) at `e735c44` + 0001..0007 (HEAD `929c024`), arm64 only (the size and sha256 vary slightly with the checkout's path, which the binary embeds: 10,387,408 from a deeper path). Links only system libraries and frameworks |
| Idle RSS | ~11–15 MB once synced and idle; ~19–22 MB peak during a sync pass (14-message account) |
| Clean build time | ~55 s wall on this machine (M-series, Xcode 27.2). An incremental no-op build takes ~7 s |

## 1. Why this commit

The Mailspring app repo (`third_party/Mailspring`, `app/package.json` version **2.0.0**,
HEAD `aefbe60`, 30 Nov 2026) records the engine as a git submodule `mailsync` at
`beea1dba87d8`. Its `scripts/postinstall.js` downloads the prebuilt engine for exactly that
hash from `https://mailspring-builds.s3.amazonaws.com/mailsync/<hash8>/osx/mailsync.tar.gz`.
So `beea1db` is the engine the Mailspring 2.0 client ships, Microsoft Graph sending
included. That made it the "Mailspring 2.0 line" pin the PRD asks for, and it was the M0 pin.

**Current pin: upstream `master` `e735c44` (26 Nov), bumped on 2 Dec 2026** (M0 Decision 1).
It is a descendant of `beea1db` with 15 commits, all bug fixes: a non-UTF-8 server response
abort, DAV discovery, insert throttling, STATUS before IDLE, the unsaved-changes counter,
folder delete with subfolders and a libetpan `--disable-db` build fix. None of them changes
the CLI, the environment, the stdin/stdout protocol or the schema (v17); the full list of
behaviour differences is in engine-protocol §0. `e735c44` adds no identity-server call sites:
the same five `CreateIdentityRequest`/`PerformIdentityRequest` callers exist, all guarded by
0001.

How the bump was done and verified:
- Patches 0001-0005 applied to `e735c44` with `git am` unchanged (offsets only). They were then
  regenerated against `e735c44` (`git format-patch -N --zero-commit --no-signature
  e735c44..HEAD` in a scratch clone), so the hunk offsets and blob ids are exact; their
  descriptions and code are unchanged. 0006 is new (§4). In review, 0004 was amended once
  more: it had left upstream's "Polls the Sent folder…" comment above `_buildDraftMIME`
  (and 0006 then put `_setXMailer` under it); the comment now sits on `_waitForSentCopies`
  again. Comment-only, so the code of every patch is as before.
- `fetch-engine.sh` with `ENGINE_REPO=third_party/Mailspring-Sync` (a local clone that already
  has the commit) and `ENGINE_DIR=build/gap-engine-work/src` produced the same patched HEAD
  twice (reproducible commits).
- `build-engine.sh` (with the new `ENGINE_OUT`/`ENGINE_DERIVED` knobs pointing into
  `build/gap-engine-work/`) built it with `** BUILD SUCCEEDED **`, the smoke test passed, and
  BUILD-INFO says `source: verified by fetch-engine.sh --check`.
- `--mode migrate` on a fresh database gives `user_version` 17 and a `.schema` byte-identical
  to `tests/fixtures/engine/schema.sql` (recorded at `beea1db`).
- The upstream harness and the repo's engine tests were re-run against the new binary (§8).

We did not need the upstream prebuilt binary, because the source build worked first time.

## 2. Toolchain

- macOS 27.0.1 (arm64), Xcode 27.2 (27B52), macOS SDK 27.2. The project's deployment target
  is 13.5 and was not changed.
- No Homebrew libraries are used. Everything else is either vendored in `Vendor/` (mailcore2,
  libetpan, SQLiteCpp with its own sqlite3, spdlog, nlohmann/json, icalendarlib,
  StanfordCPPLib, a prebuilt ctemplate `.a`) or comes from the SDK: libxml2, libsasl2,
  libiconv, libtidy, libz, libcurl, libicucore, libresolv, Security/Foundation/CFNetwork.
  `otool -L build/engine/mailsync` lists only `/usr/lib` and `/System/Library` entries.
- At this pin the engine has no git submodules, because all of `Vendor/` is checked in.
- For the integration harness: Docker (Docker Desktop, arm64) and Python 3.11 with
  `pytest pyyaml pytest-xdist` in `build/venv`.

## 3. Build steps

```bash
scripts/fetch-engine.sh    # clone @ pinned SHA into third_party/Mailspring-Sync-build, apply patches
scripts/build-engine.sh    # runs fetch-engine.sh, then xcodebuild, installs build/engine/mailsync
```

`fetch-engine.sh`:

- Fetches only the pinned commit (`git fetch --depth 1 origin <sha>`) into
  `third_party/Mailspring-Sync-build`. The docs agent's `third_party/Mailspring-Sync` is
  never touched.
- Runs `git submodule update --init --recursive`, in case a future pin adds submodules.
- Applies `patches/engine/*.patch` in order with `git am`, one commit per patch, with a fixed
  committer identity and date, so the patched HEAD is the same on every machine
  (`331f57b9c5b3` for the current pin and patches). Patches must therefore be
  `git format-patch` files.
- Writes a stamp (`.peregrine-engine-stamp`): the SHA, the sha256 of every patch and the
  resulting `head=`. The stamp is written to a temp file and renamed, only after the last
  patch applied.
- A re-run exits at once ("up to date") only if the stamp matches the pin and patches, HEAD
  is the stamped commit and sits exactly N patch commits above the pin, no `git am` is in
  progress, and `git status --porcelain --untracked-files=no` is empty apart from the two
  tracked libetpan files every build rewrites (`Vendor/libetpan/libetpan-config.h.in`,
  `Vendor/libetpan/build-windows/libetpan_version.h`). An edited file, reverted patches, an
  extra commit or a reset to the pin all fail the check.
- Otherwise it deletes the stamp **first**, aborts any half-finished `git am`, hard-resets and
  cleans the checkout to the pin, and re-applies. An interrupted or failed run therefore
  leaves no stamp, and the next run repairs it.
- It only manages a directory it created (marker `.git/peregrine-managed`, or an older stamp).
  An existing non-empty directory, or a git checkout without our marker/stamp, is refused
  unless `FORCE=1` (which then discards its untracked and uncommitted files). An empty
  directory is fine. The `origin` remote is set with `set-url || add`, so a run interrupted
  between `git init` and the remote setup recovers.
- `scripts/fetch-engine.sh --check` only verifies (exit 0 up to date, 1 not, with the reason).
- Overrides: `ENGINE_SHA` (a full 40-hex SHA), `ENGINE_REPO` (a URL or local path),
  `ENGINE_DIR`, `FORCE=1`.

Failure-case test (`build/fetch-tests.sh`, output `build/fetch-tests.out`; throwaway copies, `ENGINE_REPO` = the local build
tree, `ENGINE_DIR` containing a space): **30/30 passed**. Cases: fresh clone; no-op re-run;
build-dirtied libetpan files tolerated; edited file (`--check` fails, run repairs, edit gone);
`git checkout <pin> -- .` (patches reverted in the worktree); `git reset --hard <pin>`; an
extra local commit; a run killed with SIGTERM after patch 2 of 3 (exit 143, no stamp left,
`--check` fails, next run repairs); a `git am` left in progress; a non-empty plain directory
(refused, untouched); a foreign clone with uncommitted work (refused, work kept; taken over
with `FORCE=1`, then managed without it); an empty directory; `ENGINE_DIR` naming a file
(refused); `git init` done but no `origin` (recovers); a pre-marker stamped checkout
(updated); a short `ENGINE_SHA` (refused). HEAD was identical across every fresh apply.

`build-engine.sh` runs the following command, with `CPPFLAGS`/`CFLAGS`/`CXXFLAGS`/`LDFLAGS`
removed from the environment:

```bash
xcodebuild -project third_party/Mailspring-Sync-build/MailSync.xcodeproj -scheme mailsync \
  -configuration Release -destination 'generic/platform=macOS' -derivedDataPath build/engine-dd \
  ONLY_ACTIVE_ARCH=NO ARCHS=arm64 CODE_SIGN_IDENTITY=- DEVELOPMENT_TEAM=
```

It then:

0. Before the build it runs `fetch-engine.sh` (unless `SKIP_FETCH=1`) and then
   `fetch-engine.sh --check`; if the tree is not exactly pin + patches, BUILD-INFO says
   `source: UNVERIFIED …` and a warning is printed. The check runs again after the build.
1. Copies the product and `Vendor/icu-tzdata/*.res` to `build/engine/` and re-signs the
   binary (ad-hoc; any other `SIGN_IDENTITY` also gets `--options runtime --timestamp`, which
   notarization requires). A codesign failure stops the script with a message.
2. Smoke test, from a copy at `$TMPDIR/…/peregrine-smoke/engine` (the script asserts the path
   has no "mailspring") under `env -i PATH=/usr/bin:/bin CONFIG_DIR_PATH=<temp>`:
   `--mode migrate` must exit 0, print `{"error":null}` and create `edgehill.db`. With
   `IDENTITY_SERVER` absent that proves 0001 (unpatched: usage, exit 1) and the path proves
   0003 (unpatched Release: exit 2, no output). The binary must also contain the 0001/0002/0006/0007
   strings (`Identity server: disabled`, `BODY_SYNC_MAX_AGE_DAYS`, `peregrineBodyBacklog`, `X_MAILER`,
   `----=_Peregrine_`, `search ingestLimit must be a non-negative integer`); 0004 and 0005 have no
   smoke check. The temp dir is removed by an `EXIT` trap, also on failure.
3. Writes `BUILD-INFO.txt` (stamp with `head=`, `source:` verification, Xcode/SDK, deployment
   target read from the binary's `LC_BUILD_VERSION minos`, `lipo -archs`, size, sha256,
   signature) and prints it. The engine has no `--version` flag, so `BUILD-INFO.txt` is the
   version record.

Overrides: `ENGINE_ARCHS="arm64 x86_64"` (universal, as upstream CI builds),
`ENGINE_CONFIG`, `SIGN_IDENTITY` (a Developer ID for release), `SKIP_FETCH=1` (build the tree
as it is, e.g. your own clone via `ENGINE_DIR`; BUILD-INFO records whether it verified),
`ENGINE_OUT` (install directory instead of `build/engine`) and `ENGINE_DERIVED`
(DerivedData instead of `build/engine-dd`; the log goes to `$ENGINE_DERIVED.log`). With
`ENGINE_DIR`, `ENGINE_OUT` and `ENGINE_DERIVED` a trial build (another pin, a patch under
review) leaves `third_party/` and `build/engine` untouched; put `ENGINE_DIR` one level down
(`build/x/src`), since the project's copy phase writes to `$ENGINE_DIR/../app`.

Both scripts were run twice: once from scratch and once as a no-op.

- Fetch: 18 s cold, then `up to date`.
- Build: 56 s cold, 7 s warm.

### Fixes needed for the build

The upstream instruction `xcodebuild -scheme mailsync -configuration Release` builds with no
source changes. The following settings are needed to make it work outside Mailspring's CI
and checkout layout:

1. **Signing.** The project's Release config signs with "Developer ID Application" for
   Mailspring's team `X9RJ36K9D4`, which fails without their certificate. We pass
   `CODE_SIGN_IDENTITY=- DEVELOPMENT_TEAM=` (ad-hoc), as upstream `build.sh` does for
   unsigned builds. arm64 binaries must be signed, at least ad-hoc, or macOS kills them on
   launch.
2. **Architecture.** `ARCHS=arm64 ONLY_ACTIVE_ARCH=NO` and `-destination
   'generic/platform=macOS'`. Upstream builds universal (`arm64 x86_64`), which also works
   and only costs time.
3. **`../app` post-build phase.** A "copy to app" shell phase copies the product and
   tzdata to `${PROJECT_DIR}/../app`, which is the Mailspring client checkout layout. The
   build script creates `third_party/app/` so that phase succeeds (it is gitignored
   clutter), and takes the binary from DerivedData instead.
4. **libetpan Berkeley DB probe.** libetpan's `configure` runs outside the SDK sysroot. If
   it sees a Homebrew `berkeley-db` header through `CPPFLAGS`, the build fails with about
   20 errors in `mail_cache_db.c`. Upstream fixed this after our pin (`59692ef`,
   `--disable-db`). We avoid it by clearing the compiler-flag env vars. This machine has no
   berkeley-db installed, so the problem did not occur here.
5. **DerivedData location.** `-derivedDataPath build/engine-dd` keeps the 316 MB of
   intermediates inside the repo's gitignored `build/`. The upstream harness's
   `find_binary()` does not look there, so pass `MAILSYNC_BIN`.

The build produces about 150 warnings (deprecated `sprintf`/SASL/`SecTrustEvaluate`, and
`-Wdocumentation` in vendored sqlite) and no errors.

## 4. Patches (`patches/engine/`)

All sixteen are `git format-patch` files against the pin `e735c44` (fixed author/date, zero `From`
hash, no `[PATCH n/m]` numbering), applied in order, one concern each. They are regenerated
from commits in a scratch clone (`git format-patch -N --zero-commit --no-signature
e735c44..HEAD`), never hand-edited. Harness scenarios a patch adds live inside the patch
(`test/scenarios/`) with copies in `patches/engine/tests/`.

| Patch | sha256 |
|---|---|
| `0001-optional-identity-server.patch` | `d8551087411e30ed761d12805b9c4e1bdd52d4a96a35cb0561786a4af4a213e5` |
| `0002-body-sync-window-env.patch` | `be24738d229a1b7663c148b29fc234f18f923c787ef22d72b77156497416c082` |
| `0003-remove-executable-path-check.patch` | `4bca407f4eba4c33c57dfa53ec24c7b8bcb6e68b6dff5db5ba905c8d94e978db` |
| `0004-upload-drafts.patch` | `25a72678c77476d0c93acbc44664df738a4982cf7d8dc5ad96a5aea0f8f2a4d9` |
| `0005-list-headers.patch` | `15b8654ce5b81bf0086853af9bd81dc773148231dd2981411a18fa8d2bba5052` |
| `0006-x-mailer.patch` | `8b750506ef50a0a626a85c971d4fce0034d0793271f1ec01635d0de5e5ed4be2` |
| `0007-search-remote-ingest-unsynced.patch` | `777d7d9b11d3a8cda94579ee518a3566c9ac6e99725aa4eab8cce0657f6208ac` |
| `0008-foreground-stream-delay.patch` | `6cc9dd46969c367f76c3427cbdbc0f097194afce9579fc17a522955422aeae44` |
| `0009-need-bodies-dedupe.patch` | `bf1d84b24caf2cc03373dbe44925942620e52cb5d6065e9f91e082357c2ad97a` |
| `0010-no-start-delay.patch` | `fe1447cffc146b96af189be86f211bc13d4857f299d02932f9e30ff7ac7af926` |
| `0011-interruptible-foreground-bodies.patch` | `8898152bcad21c57353ecde53865a360d1084c07b055d8410217f02bab427157` |
| `0012-foreground-first.patch` | `ed93d5a5f3119faea96ca1d00457ef1815e60a4e5de517f053fd401c5ba55ff3` |
| `0013-headers-before-bodies.patch` | `c19740261b23672fb7bbbeba750a0dcee91d9cde68167065bfef76fd6995ee25` |
| `0014-calendar-contacts-env.patch` | `fad0f7d30c93cfba11ce7e938d17108be717a1cbb9a3c2369461a1446354d308` |
| `0015-login-retry-worker-state.patch` | `ceff29d88b35e46c476ddc8173fee5e2391abe09944051d9e511766e32738a19` |
| `0016-background-body-batches.patch` | `37b56a5d5871ebaaf267cd16a75073a680138a8404043bffa34440799318c008` |

### 0001-optional-identity-server.patch: no Mailspring server traffic

Upstream needs no patch to run without an identity (see §6). However, upstream:

- refuses to start when `IDENTITY_SERVER` is empty (it prints usage and exits 1), and
- with `--identity null` still POSTs the account's email domain and IMAP host to
  `$IDENTITY_SERVER/api/resolve-dav-hosts`. This is a Mailspring server-side DNS SRV
  lookup, used for CardDAV/CalDAV discovery in `DAVWorker::resolveAddressBook` and
  `resolveCalendarHomeURL`.

The patch makes `IDENTITY_SERVER` optional. It is **disabled unless it starts with `http://`
or `https://`** (case-insensitive), so unset, empty, `disabled`, `none`, `off`, `Disabled `
with stray whitespace or a typo can never turn into a hostname
(`IdentityServerDisabled()`). When disabled, every identity-server request is skipped:

- `MetadataWorker` exits.
- Metadata syncback and feature-usage tasks become no-ops.
- DAV discovery logs `CardDAV/CalDAV discovery skipped` and keeps any stored address book.
- `--mode install-check` reports `"http_check":{"skipped":"IDENTITY_SERVER disabled"}`
  and makes no `/ping` request (verified with `disabled`, `none` and empty; its IMAP/SMTP
  checks against Gmail are upstream's and unchanged).
- `CreateIdentityRequest` throws (non-retryable) as a backstop for any unguarded call site.
- Sync mode logs the mode once at startup: `- Identity server: disabled (…)` or
  `- Identity server: <url>`.

With an http(s) `IDENTITY_SERVER`, behaviour is unchanged. Cost: generic IMAP accounts get no
automatic CardDAV/CalDAV discovery. Upstream's behaviour against an unreachable server is
the same, so nothing is lost relative to running unpatched. A later milestone can replace the
lookup with local DNS SRV.

### 0002-body-sync-window-env.patch: configurable body window

The window is hard-coded in `SyncWorker::maxAgeForBodySync` (`SyncWorker.cpp:1585` at `e735c44`):
`return 24 * 60 * 60 * 30 * 3; // three months TODO pref!`. Nothing in config, env or the
account settings overrides it. The window drives three things:

- `syncMessageBodies`: the background prefetch of the newest 30 missing bodies per pass,
  newer than the cutoff, plus drafts of any age.
- `countBodiesNeeded`: the folder sync-progress counters.
- `cleanMessageCache`: deletes stored bodies (and attachment files) of messages older than
  the cutoff once they were fetched more than 14 days ago.

Older bodies are therefore only fetched on demand (stdin `need-bodies`, which the client
sends when a message is opened) and are later purged again.

The patch reads `BODY_SYNC_MAX_AGE_DAYS` once (trimmed, case-insensitive) and logs the
result once (`- Body sync window: …`):

| Value | Window |
|---|---|
| unset or empty | 90 days (upstream default). Every body query runs exactly as upstream's |
| `N`, 1–73000 | N days |
| `all` | No age limit: every body is prefetched **except in Spam and Trash**, and none is purged |
| anything else (`-5`, `0`, `abc`, `99999`) | Logs `Ignoring invalid BODY_SYNC_MAX_AGE_DAYS=…` and uses 90 days |

Spam and Trash: `shouldCacheBodiesInFolder` returns false for those roles whatever the
window, so their bodies are never prefetched (fetched on demand only). That is left as
upstream has it.

**Cost of a long window, and the backlog walk.** Upstream's prefetch query
(`RECENT_BODY_CANDIDATES`: newest 30 missing bodies with a copy in the folder, driven by the
account-wide `MessageListDateIndex`) is fast only because of its date bound. The first
version of this patch simply moved the cutoff ~100 years back, so every folder on every
background pass (and the inbox on every foreground idle cycle) walked the whole account, and
every 30-message batch of the backlog re-walked the part already fetched. A window longer
than 90 days is now fetched in two tiers:

1. Upstream's newest-first query, still bounded to the last 90 days (plus drafts of any
   age, unchanged). This is all the foreground worker runs.
2. On the background worker only, a resumable per-folder walk of the older backlog through
   `MessageFolderUIDIndex` (`accountId, folderId, remoteUID`), with marks in the folder's
   `localStatus.peregrineBodyBacklog = {uidvalidity, low, high, complete}`: placements above
   `high` (new arrivals, moved-in mail) ascending, then below `low` descending, `NOT EXISTS`
   a body row (and inside the window for `N` days). A batch reads about as many rows as it
   queues; a finished folder costs two index seeks.
   - The marks advance only after the batch was fetched, so an error re-walks it.
   - `low` stops at `LS_SYNCED_MIN_UID` while the header scan is still walking down, so
     headers that arrive later are still walked.
   - The walk restarts on a UIDVALIDITY change, and when the hourly count finds a body
     missing behind a completed walk (a fetch released after an error or at launch).
   - Log: `Body backlog in <folder>: N queued, UIDs low-high walked[, complete]`; with
     `--verbose` (or when it takes ≥ 100 ms) also `Body candidates in <folder>: n recent,
     m backlog, selected in T ms` every pass.

In that mode `bodiesWanted`/`bodiesPresent` (the client's progress) are counted from the
folder's placements in one walk, as upstream's `countBodiesDownloaded` already does, instead
of the account-wide date walk. Wanted excludes messages whose fetch failed for good (an empty
body row with `fetchedAt` set is never retried), and present is clamped to wanted, also
between cleanups. With the variable unset these counts are upstream's, so Peregrine's UI
should still clamp `present/wanted` to [0, 1].

`peregrineBodyBacklog` appears in Folder `localStatus` deltas; clients should ignore it.

Evidence (`build/backlog-proof/`: `backlog_proof.py`, `summary.json`, log, DB copy; `BODY_SYNC_MAX_AGE_DAYS=all`,
Dovecot, 3,000 INBOX messages aged 0–3,000 days with 20-line bodies, 500 in Archive, 20 in
Junk):

- All 3,500 non-spam placements had bodies after 9.8 s, including all 3,412 older than 90
  days; the 20 Junk messages had none (by design). The INBOX walk went
  `starting a walk down from UID 3001` → `28 queued, UIDs 2972-3000` → … →
  `1 queued, UIDs 1-3000 walked, complete` (122 batch lines in all, each one step below the
  previous: no rescans). `bodiesPresent = bodiesWanted` = 3000 (INBOX) and 500 (Archive).
- Three further background passes after completion (wake-workers, wait for quiescence): 0
  body FETCH commands, 0 `Body backlog` lines, and all 12 `Body candidates` lines show 0
  candidates selected in 0–1 ms.
- The same queries timed with sqlite3 on a copy of that DB (all bodies cached, 3,520
  messages, mean of 200 runs, `build/backlog-proof/query-timing.txt`):

  | Folder | old 0002 `all` (unbounded date walk) | upstream 90-day bound | backlog walk, finished |
  |---|---|---|---|
  | INBOX | 5.86 ms | 0.25 ms | 0.003 ms |
  | Archive | 4.80 ms | 0.05 ms | 0.004 ms |
  | Drafts | 4.45 ms | 0.31 ms | 0.008 ms |

  The unbounded walk grows linearly with the account (the review's 180k-message benchmark:
  ~130 ms per folder per pass, vs ~19 ms bounded). The per-pass cost with `all` is now the
  bounded 90-day query plus two index seeks per folder. The hourly stats walk the folder's
  placements once, like upstream's existing `countBodiesDownloaded`. Measure on a real 100k+
  account in M1 before offering `all` in the UI.

Because each account runs in its own engine process, this setting is per account.

### 0003-remove-executable-path-check.patch: launch from any path

Release builds `return 2` with no output unless `argv[0]` contains "mailspring". This is an
obfuscated check in `main.cpp`: `USAGE_STRING.substr(59,4)+USAGE_IDENTITY.substr(33,6)`. It
exists to stop forks from shipping the engine under another name, and the GPLv3 licence
allows us to modify it. The patch removes it, so `Peregrine.app/Contents/MacOS/mailsync`
starts.

The no-patch alternative is to launch through a path or symlink containing "mailspring", as
the upstream harness does.

After 0003 nothing in MailSync checks the name, but the engine still uses `argv[0]` to find
`icu-tzdata/` (`useShippedZoneFiles` → `executableDirectory(argv[0])`). Spawned by bare name
through `PATH`, or by a relative path from another cwd, it silently falls back to macOS's
own zone data (the log says `Time zone data … (platform's own)` instead of `(shipped)`).
Peregrine must spawn it by absolute path, or set `ICU_TIMEZONE_FILES_DIR` to the bundled
`icu-tzdata` directory (§9). The fixtures in §7 spawn by absolute path and log `(shipped)`. **Product/legal note:** someone should confirm we are comfortable
removing it. That decision is a naming/trademark question, not a technical one.

### 0004-upload-drafts.patch: drafts reach the server Drafts folder (CMP-7)

Upstream's `SyncbackDraftTask` remote phase is empty ("right now we don't syncback drafts",
`TaskProcessor.cpp:928`), so drafts were local-only (m0-findings Decision 5). The patch
implements it in `TaskProcessor::performRemoteSyncbackDraft`:

1. **Coalesce.** If a later `SyncbackDraftTask` or `SendDraftTask` for the same draft (same
   `draft.id` or `hMsgId`), or a `DestroyDraftTask` naming it, is queued (`local`/`remote`,
   higher Task rowid), the task does no remote work (logs `Draft <id> not uploaded: a later
   task for it is queued`, sets `peregrineSuperseded` in the task data) and completes with no
   error. It also does nothing if the draft row is gone or no longer a draft.
2. **Build.** The MIME is built from the **stored** row and `MessageBody` (the latest local
   state, not the task's snapshot), by `_buildDraftMIME`, the builder factored out of
   `performRemoteSendDraft` (same headers, importance, attachments; `Bcc` kept, as SendDraft
   writes it too; `perRecipientBodies` are never used, so no tracking pixels). Unlike a send,
   an empty From is left out and a missing attachment file is skipped with a warning.
3. **APPEND** with `\Draft \Seen` to `draftsFolder()` (role `drafts`, else `all`). On Gmail
   the target is the `[Gmail]/Drafts` **Label** (role `drafts`; Gmail's view), and the copy
   is recorded in All Mail, as Gmail keeps one placement per message.
4. **Find the new copy** where the sync worker sees it: APPENDUID (non-Gmail, UIDPLUS),
   else `findUIDsOfRecentHeaderMessageID` (re-SELECT, newest 16, Message-ID) in Drafts / All
   Mail, taking the highest UID the draft did not already have. Its flags (and X-GM-LABELS)
   are fetched so the placement matches what the next scan reads.
5. **Replace.** Only once the new copy is found: the previous server copies (every non-zero
   UID placement of the draft) are deleted with `_removeMessagesResilient` (`\Deleted` + MOVE
   to Trash + UID EXPUNGE, as DestroyDraftTask does; on Gmail this deletes the old All Mail
   copy for good), then in one transaction the new `(folder, UID)` is upserted on the draft
   and the old placements and the UID-0 marker are removed. One row, one placement, no
   orphan. If the draft was destroyed or sent during the upload, the new copy is deleted.

**Ids.** A client-created draft's id is `base58(sha256(aid + ":" + hMsgId))` and never
changes, whatever the subject or recipients. The server copy's header hash
(`MailUtils::idForMessage`: Date, Subject, To/Cc/Bcc, Message-ID) changes on every save
(Date is rewritten each save). So `MailProcessor::idForRemoteMessage` (used by
`insertFallbackToUpdateMessage` and the heavy-scan id check in `syncFolderUIDRange`) maps a
server copy that is a draft (`\Draft` flag or Gmail `\Draft` label) and whose Message-ID is
that of a local `Message` row with `draft = 1` onto that row. The uploaded copy is therefore
recorded on the existing draft even if the scan sees it before the task records it, and a
draft first synced down from another client keeps its original (header-hash) id when it is
edited here. Non-draft mail, and server drafts no local draft row claims, keep the header
hash. A draft keeps its Message-ID across edits; the client must not change `hMsgId` when it
saves a new version (Mailspring's client does not).

**Failure.** A failed APPEND throws (`ErrorConnection` etc.: `retryable: true,
offline: true`) before anything local changes, so the task completes with that error and
the draft keeps its row, body and previous placement. The engine does not retry a failed
remote phase; the next save (the client autosaves) uploads again. If the new copy cannot be
found after a successful APPEND (logs `could not find the new copy`), old copies are left
and the next scan records the new one on the draft via `idForRemoteMessage`; the next save
deletes the extras.

**Send / destroy.** Unchanged code: `SendDraftTask` deletes the draft's non-zero-UID copies
once (`_removeMessageCopiesResilient`, now exactly the uploaded copy) and files Sent;
`DestroyDraftTask`'s stub takes over the uploaded copy's placement and deletes it. A save
queued before a send/destroy is skipped by step 1, so no copy is uploaded only to be deleted.
`performRemoteSendDraft` now calls `_buildDraftMIME` (`strict`: From required, missing
attachment fails); the Graph path's `bcc` array is rebuilt from the draft as before.

**Harness** (in the patch; copies in `patches/engine/tests/`): `draft-syncback`
(fake:dovecot, fake:plain, dovecot:qresync: create → one server copy with `\Draft \Seen`;
two saves queued back to back → the first is superseded, one copy with the latest subject;
destroy → gone), `draft-syncback-send` (fake:dovecot, dovecot:qresync: Drafts 0, Sent 1,
one SMTP message, the draft copy deleted exactly once), `draft-syncback-gmail` (fake:gmail:
APPEND to `[Gmail]/Drafts`, placement on All Mail with `\Draft`, edit replaces it, send),
`draft-syncback-append-fails` (fake:dovecot: connection dropped at APPEND → task error
`ErrorConnection`, local draft intact, next save uploads). `synced-draft-destroy{,-courier}`
now expect the client's draft on the server (Drafts 3 before the destroys). Harness
additions: `server_has` accepts `subject` (truth carries the Subject header), and a draft
in `client.task` may give `id_of: <Message-ID>` to save over the existing row.

Results (1 Dec 2026, `--servers fake,dovecot`): the four new scenarios pass on every server
listed; `-k "draft or send or task or baseline or sent-copy or gmail"`: **60 passed, 0
failed, 11 skipped** (Cyrus/Graph-only kinds) in 67 s (`build/harness-0004-targeted.log`),
including send-draft, the Graph sends, gmail-send-*, sent-copy-*, the client-task scenarios
and synced-draft-destroy.

Limits: no Graph/EWS draft API (Microsoft 365 accounts use the IMAP path too); a failed
upload is not retried until the next save or send; edits made to the same draft on two
devices are last-writer-wins (both copies are recorded on one row, and the next save here
deletes the other device's copy); Gmail's `[Gmail]/Drafts` must be visible over IMAP, else
the copy is APPENDed to All Mail with `\Draft`, which Gmail may not show as a draft;
`findUIDsOfRecentHeaderMessageID` only looks at the newest 16 messages, so a burst of mail
arriving in All Mail during the upload can hide the copy until the next scan.

### 0005-list-headers.patch: list headers at header sync (SPL-2, READ-6)

Upstream header sync fetches the ENVELOPE plus `BODY.PEEK[HEADER.FIELDS (References)]`, so
`List-Unsubscribe` reached `Message.data` (`hListUnsub`, `hListUnsubPost`) only when a body was
fetched (`MailProcessor` body path), and `List-Id` / `Precedence` were never stored. A message
outside the body window (patch 0002) therefore never looked like list mail. The patch:

1. **Fetch.** Every sync fetch that requests headers (`syncFolderUIDRange`'s range scan and
   heavy fetch, `syncFolderChangesViaCondstore`'s CONDSTORE/QRESYNC delta) passes
   `MailUtils::syncExtraHeadersFor(kind)` as mailcore's extra headers, so the one header section
   becomes `HEADER.FIELDS (References List-Unsubscribe List-Unsubscribe-Post List-Id
   Precedence)`. Flags-only fetches (`kind` without `Headers`) stay flags-only. Same request on
   Gmail (X-GM-* attributes unchanged) and plain IMAP. mailcore then parses the section with
   `importHeadersData` instead of `importIMAPReferences`; that parser only sets fields present
   in the section, so the envelope fields and `References` are unchanged, and the message id
   hash (Date, Subject, recipients, Message-ID) is unaffected. Other header fetches
   (TaskProcessor's move/sent-copy lookups) are untouched.
2. **Store.** `Message::applyListHeaders(header)` writes `hListUnsub`, `hListUnsubPost`,
   `hListId`, `hPrec`: the raw header value (MIME-decoded by mailcore), every whitespace run
   (including CRLF folds) collapsed to one space, trimmed; a key is written only when the
   header is present and non-empty. Header names match case-insensitively. These four headers
   are **not** also copied into `extraHeaders` (which stays `{}` at header sync).
3. **Body fetch.** The body path now calls the same function on the full parsed header (it set
   `hListUnsub` / `hListUnsubPost` itself before). It adds keys (so messages synced before the
   patch gain `hListId` / `hPrec` once their body is fetched) and never removes one; values are
   normalized the same way, so a body fetch does not change them.

**Cost.** The FETCH command grows by ~55 bytes (per command, not per message). The response
already carried a header-fields literal for References, so a message without these headers
costs nothing extra; a list message costs its header lines on the wire and typically 100–400
bytes of JSON (`hListUnsub` dominates). No new table, column or index; existing rows are not
backfilled except by a later body fetch (or a resync).

**Harness** (in the patch; copy in `patches/engine/tests/`): `list-headers-at-header-sync`
(fake:dovecot, fake:plain, fake:gmail, dovecot:qresync, dovecot:plain): messages 200 days old
(outside the 90-day body window) get all four keys with no body stored, a folded
`List-Unsubscribe` is unfolded, lower-case header names work, a message with no list headers
gets no keys, `extraHeaders` stays `{}`, a recent list message keeps identical values after
its body fetch, and a list message appended after the initial sync (delta / new-UID path) gets
the keys. Harness addition: `message_data` expectation (`{Message-ID: {key: value | null,
_body: bool}}`).

Results (1 Dec 2026, `--servers fake,dovecot`): the new scenario passes on all five servers;
`-k "list-headers or baseline or body or gmail or rules-ready or search-index or condstore or
modseq or new-mail or remote-flag or thread or draft or send or sent-copy or two-folders or
uidvalidity or heavy"`: **97 passed, 0 failed, 19 skipped** (Cyrus/Graph-only kinds) in 84 s
(`build/harness-0005-targeted.log`).

Limits: only these four headers; `List-Post`, `List-Archive`, `List-Help` and `Auto-Submitted`
are not fetched. Values are stored as sent (not validated, not length-capped).

### 0006-x-mailer.patch: outgoing mail says Peregrine, not Mailspring

Upstream sets `X-Mailer: Mailspring` (mailcore's `MessageHeader::setUserAgent` writes
`X-Mailer`, not `User-Agent`) in two places in `TaskProcessor.cpp`: `_buildDraftMIME`, which
builds SendDraftTask's message (SMTP and Graph) and, with 0004, the Drafts upload; and
`performRemoteSendRSVP`, the emailed iTIP REPLY/COUNTER. The patch adds `_setXMailer(header)`:
the value is the `X_MAILER` environment variable, or `Peregrine` when it is unset; set to the
empty string, the header is left out. Control characters (CR, LF, ...) in the value become
spaces, so the variable cannot add a header. The RSVP's hand-built MIME boundary prefix
`----=_Mailspring_` becomes `----=_Peregrine_`. The Rust core spawns the engine with
`env_clear()` and does not set `X_MAILER`, so outgoing mail says `X-Mailer: Peregrine`.

Left alone: the IMAP `ID` identity in `MailUtils.cpp` (`name Mailspring`, vendor `Foundry 376`),
which mailcore sends only to Coremail servers (they reject SELECT without it); neither of
Peregrine's providers is Coremail. Nothing else in a sent message names Mailspring (the
`Message-ID` is `hMsgId`, which the Rust core makes as `<uuid>@<sender domain>`).

**Harness** (in the patch; copies in `patches/engine/tests/`): `x-mailer-default`
(fake:dovecot, dovecot:qresync: a SendDraftTask and an EventRSVPTask REPLY over SMTP both carry
`X-Mailer: Peregrine`), `x-mailer-env` (fake:dovecot: `X_MAILER="Peregrine Test\r\nBcc:
leak@example.net"` gives `X-Mailer: Peregrine Test Bcc: leak@example.net` (mailcore writes the
run of spaces as one) and no `Bcc` header), `x-mailer-empty` (fake:dovecot: `X_MAILER=""` gives no `X-Mailer`). The smoke test in
`build-engine.sh` also checks that `X_MAILER` and `----=_Peregrine_` are in the binary.

### 0007-search-remote-ingest-unsynced.patch: server search finds mail the sync has not stored (SRC-4)

**Problem.** `search-remote` (upstream `SearchWorker`) runs IMAP SEARCH / X-GM-RAW on its own
connection and maps the matched UIDs to local messages through `MessageFolder`; a UID with no
local placement is dropped. During a first sync, or for mail in a folder the background worker
has not scanned this pass, those are exactly the messages a server search is for.

**Change** (`SearchWorker.cpp/.hpp`; opt-in, a request without the key behaves as upstream):
- New request key `ingestLimit` (non-negative integer, else the search fails with
  `search ingestLimit must be a non-negative integer`).
- `collectLocalMessages` also returns the matched UIDs that have no local placement.
- `ingestUnsynced` takes up to `ingestLimit` of them per search (counted across folders),
  highest UIDs first, fetches their headers with `MailUtils::messagesRequestKindFor(caps, true)`
  and `syncExtraHeadersFor(kind)` (the sync's own header request, so 0005's list headers and
  Gmail labels/thread ids come too) and stores each through
  `MailProcessor::insertFallbackToUpdateMessage`, the call the header scan uses. The later
  scan of that range then finds the rows unchanged. The stored messages join the result like
  any match, so `fetchLimit` downloads their bodies too.
- A failed header fetch is a folder error in `errors` (the search goes on); a dropped
  connection fails the search, as in the rest of `SearchWorker`.
- Log: `Search <id>: stored headers of S of M unsynced match(es) in <folder>`.

**Harness** (in the patch; copy in `patches/engine/tests/`): `client.search` passes
`ingestLimit` through; scenario `search-remote-ingest-unsynced` (fake:dovecot, fake:plain,
dovecot:qresync, dovecot:plain): three messages appended to Archive after the initial sync
(the background worker is asleep, so they stay unsynced) are not in a plain search's result;
`ingestLimit: ten` is refused; `ingestLimit: 2` stores and returns the two newest; a fourth
search stores the last one and, with `fetchLimit`, downloads all three bodies; the next sync
pass leaves them as they are (the harness invariants pass) and local FTS finds all three.

Results (2 Dec 2026, `--servers fake`, `-k search`): **42 passed, 1 failed, 16 skipped**. The
one failure, `search-remote-noop-refused[fake:dovecot]`, fails the same way with the unpatched
pin + 0001..0005 binary (pre-existing; not caused by 0007). The Docker Dovecot kinds were not
run for this patch.

### 0008..0014: the speed round (speed plan Q5, Q6, Q7, B7)

Seven small patches, one concern each, all aimed at what the user waits on: pushed mail,
opened bodies, queued actions and the first sync after launch. Each adds a harness scenario
(in the patch, copies in `patches/engine/tests/`). The Rust side that goes with them is in
`src-tauri/src/engine/mod.rs` (engine-protocol §1.2, §1.6, §3.2, §4.4).

**0008-foreground-stream-delay.patch** (Q5). Every `SyncWorker` store batches deltas for up to
500 ms (`SyncWorker.cpp:80`). The foreground worker's store now flushes within 25 ms
(`SyncWorker::setStreamDelay`, `FOREGROUND_STREAM_DELAY_MS` in `main.cpp`); the background
keeps 500 ms, the main thread 5 ms. `DeltaStream::flushWithin` flushes at the earliest
deadline queued, so a foreground delta also carries out older background deltas. About
250 ms average (475 ms worst) off every pushed mail, on-demand body and task result. Log:
`- Foreground deltas flush within 25 ms`. Scenario `foreground-stream-delay` (fake:dovecot,
dovecot:qresync).

**0009-need-bodies-dedupe.patch** (Q6). The foreground fetched every `need-bodies` id it was
sent, repeats and already-stored bodies included (a real session: 18 fetches for 3 messages).
Now `idleQueueBodiesToSync` moves an already-queued id to the back (fetched first) instead of
queueing it twice, and the fetch loop skips a message whose `MessageBody.value` is set and
whose attachment files are all on disk (log `- Body for message ID <id> is already stored`).
A stored body with a missing or empty file is fetched again (log `... is stored but a file of
it is missing; fetching again`): `need-bodies` is the only path that rewrites an attachment
file, which Peregrine's on-demand attachment download (m1-design READ-4) relies on. Scenario
`need-bodies-missing-file` (fake:dovecot, dovecot:qresync; harness step `files.remove`). `runForegroundSyncWorker` also emits a
foreground `worker-state` `busy` event when it starts, so the client knows when
`need-bodies` stops being discarded. Scenario `need-bodies-repeated` (fake:dovecot,
dovecot:qresync): three overlapping requests and one after the body is stored give exactly
two fetches for two messages (the previous engine: 5). Two upstream scenarios relied on need-bodies re-fetching a
stored body and are adjusted in the patch: `search-index-body-fetched-again` also accepts
the skip, and `search-index-legacy-length` first clears the stored body to an attempted row
(value NULL, `fetchedAt` set), which neither the prefetch nor the skip touches.

**0010-no-start-delay.patch** (Q7). `Account::startDelay()` returns 0. Upstream waits 1-4 s
keyed on the account id's first character before the background's first pass (and 15 s plus
that before the calendar/contacts pass) to spread many accounts' SQLite opens; Peregrine runs
two. The patch also adds a harness expectation, `log_within: {regex: seconds}` (first match
within N s of the process start). Scenario `no-start-delay` (fake:dovecot, account id
`9eadbeef-harness`): the first `Marking all folders as busy` within 2.5 s (previous engine:
4.1 s).

**0011-interruptible-foreground-bodies.patch** (B7a). After new mail the foreground prefetches
up to 30 bodies of its idle folder in one `syncMessageBodies` batch, and a task the user
queued meanwhile waited for all of them (72 s to reach the server in a real session). The
batch now checks `idleShouldReloop` before each message; when set, it releases the
reservations not yet attempted (as after an error; log `- Released N body fetches for work
the client queued.`), keeps the flag so `idleCycleIteration` reloops into the task, and does
not advance the 0002 backlog marks. Only the foreground's flag is ever set, so the
background's batches are unchanged. Scenario `foreground-body-batch-yields-to-task`
(fake:dovecot, body FETCHes held 0.5 s each): the star completes within 8 s (previous engine:
times out behind the batch) and every released body is fetched afterwards.

**0012-foreground-first.patch** (B7b). The foreground started only after the background's
first `syncFoldersAndLabels`, and the first `syncNow` listed the folders again. Now, when the
database already has a folder to idle on (`SyncWorker::hasIdleFolder`: inbox, else all), the
foreground starts before any network work (log `- Starting the foreground worker before the
first folder list`). A new account still lists first (without that folder
`idleCycleIteration` throws the non-retryable `no-inbox`) and its first `syncNow(listed)`
reuses that list. Scenario `foreground-starts-before-folder-list` (fake:dovecot): on a
relaunch with the LIST held 4 s, the foreground idles and a star completes before the first
pass ends.

**0013-headers-before-bodies.patch** (B7c). Each background pass over a folder still walking
down to UID 1 fetched a header chunk and then up to 30 bodies; the bodies dominated, so a 30k
mailbox took tens of minutes to be listed. While a folder's walk is unfinished
(`syncedMinUID > 1`) the background now skips its body prefetch (log `- <path>: headers first;
body prefetch waits for the walk (at UID n)`); prefetch resumes in the pass that finishes the
walk. The foreground still fetches the newest bodies of its idle folder and `need-bodies`
fetches any body at once. Scenario `headers-before-bodies-initial-sync` (fake:dovecot, 3000
messages: a multi-pass walk, then the 40 recent bodies).

**0014-calendar-contacts-env.patch** (B7d). `CALENDAR_CONTACTS_SYNC=0` leaves out the
CalContacts thread (CalDAV/CardDAV, Google People, Graph calendars and contacts) and logs
`- Calendar and contact sync: off (CALENDAR_CONTACTS_SYNC=0)`. Unset or any other value is
upstream's behaviour; `sync-calendar` and event/contact tasks are unaffected. **Peregrine
leaves it on** (the owner uses those APIs); the core passes `CALENDAR_CONTACTS_SYNC=0` only
when its own environment has `PEREGRINE_CALENDAR_CONTACTS_SYNC=0` (tests and benches, no
setting). Scenario `calendar-contacts-sync-off` (fake:dovecot).

**0015-login-retry-worker-state.patch** (review of the sync-state contract). After a
rejected login both workers wait 30 s, then 120 s, before retrying (`sleepBeforeRetryingLogin`)
and emitted no worker-state around it, so `engine:sync-state` kept showing the last
`running`/`busy` as syncing. Each worker now emits `{"state":"sleeping","error":true,
"reason":"login-rejected"}` before the wait (the foreground `busy` after it; the background's
next pass `running`), which the core reports as `error` / "login rejected; retrying".
Scenario `login-rejected-worker-state` (fake:dovecot; harness expectation `worker_states`).

**0016-background-body-batches.patch** (owner report: "Syncing · 100%" for hours). With
"Keep message bodies for: All mail" the background drained the offline backlog at about one
body a second (30 reserved per pass, one UID FETCH round trip each; log `Body backlog in
[Gmail]/All Mail: 30 queued` every 30-60 s), and since the pass set the folder's `busy` for
body work as well, the core showed a fully listed account as syncing for the whole backlog.
- The background (`syncMessageBodies(..., includeBacklog=true)`) reserves up to 150 messages
  per folder per pass and fetches them in `SyncWorker::fetchBodiesInBatches`, newest first:
  one `UID FETCH <set> (UID RFC822.SIZE)` for the batch, then 10 bodies per `UID FETCH <set>
  BODY.PEEK[]` (mailcore's `fetchMessagesRawByUID`, which the search worker already uses), a
  chunk at most 2 MB unless one message is larger. A pass stops after 32 MB or 90 s and
  releases the rest; `syncNow` already reruns at once while a folder did work, so there is no
  wait between passes and the other folders' headers are still checked between them. Log:
  `Fetched N bodies from <path> in K FETCHes, T ms (S KB[, yielded Y ms to the foreground][,
  released R for the next pass])`.
- Before each chunk the background waits while the foreground worker is busy (a task, a
  `need-bodies`, new mail in its idle folder), at most 5 s per chunk. `DeltaStream` remembers
  the foreground's last worker state for this (`foregroundBusy()`), whether or not
  `WORKER_STATE_EVENTS` is on. The two workers use separate IMAP connections; the wait gives
  the user's work the bandwidth and the database's write lock.
- A message the batch could not get (no copy in this folder, left out of the response, a
  chunk refused NO/BAD) is fetched alone by `syncMessageBody`, which tries its other copies. A
  connection or parse error releases the chunk and everything after it and throws, as the
  per-message loop does; the 0002 backlog marks advance only when the whole batch was fetched.
- `localStatus.busy` is header work only (`syncedMinUID > 1` or an unfinished deep scan); a
  folder whose last pass still fetched bodies has `localStatus.peregrineBodiesBusy: true`.
  `markFolderStatusSynced` and the STATUS-failed skip clear both. The core reads the pair to report "Up to date" plus a
  separate offline-download percentage (engine-protocol §4.4).
- A message is stamped attempted (`fetchedAt`) only once its chunk's FETCH has returned, just
  before it is stored or fetched alone. A SIGTERM mid-FETCH (quit, restart, a body-window
  change) leaves the chunk as unattempted reservations, which `releaseUnattemptedBodyFetches`
  frees at the next launch; stamping the chunk up front left up to 10 bodies "failed for good"
  per quit (review finding).
- The first pass after `markAllFoldersBusy` (launch, wake, error retry) checks every folder's
  headers and clears its `busy` without background body prefetch (log `- <path>: headers first
  after marking all folders busy; body prefetch on the next pass`). Otherwise folder k's `busy`
  stayed true through the body passes (up to 90 s each) of folders 1..k-1, and the account read
  "Syncing" for minutes after every launch or wake. The pass reruns at once only when a
  folder's last pass still had body work (`peregrineBodiesBusy`, or no flag yet); other
  folders' new bodies wait for the next regular pass (at most 120 s; log `body prefetch not
  pending`), so a wake with no backlog costs no second pass. An unconditional rerun also broke
  upstream's `sent-copy-cleanup-store-refused`, whose refused STORE must survive one pass.
- The foreground's batches are unchanged (30, one FETCH each, interruptible by queued work,
  0011).
Scenarios `background-body-batch-interrupted-by-quit` (SIGTERM during a 10-body FETCH: the
chunk is released at launch and fetched, `unfetched_bodies: 0`; fails with the chunk stamped
up front, 10 left) and `background-bodies-after-headers-on-restart` (two folders with a
backlog, restart mid-backlog: both folders' header checks log before the first body batch).
Review re-run (3 Dec 2026, 0001..0016 with the fixes, sha256 above): full suite on fake and
dovecot, `-n 8`: **300 passed, 2 failed, 61 skipped**. `search-remote-noop-refused` is
upstream's (§8). `search-remote-fetch-dropped-twice` is a log-timing flake made likelier by
0016's quicker wake pass: the engine logs `connection lost ..., reconnecting` at ~0.05 s, but
the final check (~1.6 s) can run before the engine's debounced log flush; it passed 5 of 5 with
the check delayed 2.5 s, and 4 of 4 on 0001..0015. With the first version of the fix (an
unconditional rerun after every wake) `sent-copy-cleanup-store-refused` failed every time.
Scenario `background-body-backlog-batches` (fake:dovecot, `BODY_SYNC_MAX_AGE_DAYS=all`, 120
messages 200 days old): 12 batched FETCHes and no single-UID body FETCH, every body stored,
`busy` and `peregrineBodiesBusy` false at the end; 120 bodies in ~0.4 s. Upstream's
`body-fetch-connection-dropped` dropped the connection only on single-UID body FETCHes, which
the background no longer sends; it now matches batched ones too (`UID FETCH [\d:,]+
BODY.PEEK[]`) and passes (the chunk and the rest are released, then fetched).

**Full suite with 0001..0016 (3 Dec 2026),** `pytest test --servers fake,dovecot -n 6`
(Docker Dovecot up, `build/harness-0016-full.log`): **297 passed, 3 failed, 61 skipped** in
7 min 32 s. `search-remote-noop-refused[fake:dovecot]` is upstream's (above).
`conformance probe_idle` and `search-remote-fetch-dropped-twice[fake:dovecot]` passed when
re-run (3/3 for the latter; its engine log was identical to the 0015 build's in the failed
run, the harness simply did not count the line), so timing under `-n 6`.

`build-engine.sh`'s smoke test also checks that the schema version the built engine's
migrate leaves (`PRAGMA user_version`) equals `ENGINE_SCHEMA_VERSION` in
`src-tauri/src/engine/mod.rs`, which decides when the core skips migrate (Q7).

**Harness results (2 Dec 2026, Docker Dovecot up).** The 7 new scenarios on their 9 server
kinds: **9 passed** with the patched build (`build/harness-new.log`), and **9 failed** with
the previous build (pin + 0001..0007), so each one tests its patch
(`build/harness-new-oldengine.log`: need-bodies 5 fetches instead of 2, the first pass at
4.1 s, the task stuck behind the body batch, and the missing log lines).

**Full suite with 0001..0014 (2 Dec 2026),** `pytest test --servers fake,dovecot -n 6`
(`build/harness-full.log`, load average about 20 from parallel builds): **291 passed, 5
failed, 61 skipped** in 8 min 15 s. Four failures were the two search-index scenarios above
(fake:dovecot, fake:plain, dovecot:qresync; legacy-length on fake:dovecot), which waited for
a re-fetch 0009 now skips; with the adjusted scenarios all 5 search-index cases pass. The
fifth, `search-remote-noop-refused[fake:dovecot]`, is upstream's and fails the same way on
the unpatched pin (above).


## 5. Integration harness

The engine ships a black-box harness in `test/`. It contains a scriptable fake IMAP server,
Dovecot 2.3 and Cyrus in Docker, and 172 YAML scenarios. It always runs the engine as
`--identity null` with `IDENTITY_SERVER=http://127.0.0.1:9/unreachable`.

```bash
python3 -m venv build/venv && build/venv/bin/pip install -r third_party/Mailspring-Sync-build/test/requirements.txt
cd third_party/Mailspring-Sync-build
MAILSYNC_BIN=$PWD/../../build/engine/mailsync ../../build/venv/bin/python -m pytest test --servers fake,dovecot -n 8
# one scenario, serially, artifacts kept:
MAILSYNC_BIN=... HARNESS_KEEP=1 HARNESS_RUNS_DIR=../../build/harness-runs ../../build/venv/bin/python -m pytest test -n 0 -k baseline-initial-sync
```

Docker Desktop must be running. The Dovecot image (`mailsync-harness-dovecot:2.3.21-*`,
Alpine, arm64-native) builds automatically on first use. Artifacts for each case go under
`HARNESS_RUNS_DIR`: the engine log with the full IMAP transcript, `edgehill.db`, and the
server log.

Results on this machine:

- **Unpatched build:** `baseline-initial-sync`, `client-task-move` and
  `mark-read-fans-out-to-all-placements` passed on `fake:dovecot` and `fake:plain` (6/6).
  The same scenarios plus `client-task-trash-and-expunge` passed on real
  `dovecot:qresync` / `dovecot:plain` (5/5).
- **Patched build, fake + Dovecot:** see §8.

## 6. Results: running without a Mailspring identity

The engine was driven by `tests/fixtures/engine/record_session.py`. The script reuses the
harness's Dovecot container and process driver. It populates INBOX with 11 recent messages
(including a thread and an attachment), 2 old messages (200 and 400 days old) and 1 unread
message, and puts 1 message in Archive. It launches the engine the way the real client
does (current version of the script, used for the committed `dovecot-*` fixtures):

```
env -i PATH=/usr/bin:/bin CONFIG_DIR_PATH=<work>/config WORKER_STATE_EVENTS=1 \
  /abs/path/mailsync --mode migrate                      # once, no account
env -i PATH=/usr/bin:/bin CONFIG_DIR_PATH=<work>/config WORKER_STATE_EVENTS=1 \
  /abs/path/mailsync --mode sync --verbose               # no --account / --identity
stdout: "Waiting for Account JSON:"   ->  stdin: <account json>\n null\n
```

`IDENTITY_SERVER` is unset (Peregrine's mode with 0001) unless `--identity-server` is given.
After the initial sync, the script queues ChangeStarredTask, ChangeUnreadTask and
ChangeFolderTask (INBOX→Archive), sends `need-bodies` for the old messages, idles while
sampling RSS every 5 s, and then sends SIGTERM. Each run's summary is checked in next to the
fixtures as `*.summary.json`.

The two `*-unpatched.summary.json` evidence runs below predate this and were made with the
older version of the script: account and identity on argv (`--identity null --account …`)
and `IDENTITY_SERVER=http://127.0.0.1:9/unreachable`.

### Q: Does mailsync run cleanly with no identity and no reachable IDENTITY_SERVER?

**Yes, with no patch.** Run `identity-null-unpatched`: unpatched build, `--identity null`,
`IDENTITY_SERVER=http://127.0.0.1:9/unreachable`.

- Initial sync finished in 0.16 s. All 3 tasks finished `complete` with `error: null` on
  the server. `need-bodies` fetched the old bodies. The process was still running after
  150 s idle, with nothing on stderr.
- Log lines per thread: `main` 9, `metadata` **1**, `metadataExpiration` 2, `calContacts`
  5, background 158, foreground 90. Nothing spins.

```
[main] [info] Identity created at 1796136573 - using ID Schema 1
[metadata] [info] Metadata sync disabled, not logged in.          <- MetadataWorker::run returns immediately
[metadataExpiration] [info] Scanning for expired metadata           <- local only (snooze/reminder expiry); no network
[metadataExpiration] [info] -- Will wake for next expiration in 7200sec
[calContacts] [info] Performing full CardDAV address book discovery
[calContacts] [info] CardDAV server unreachable during discovery (Couldn't connect to server), skipping contact sync
[calContacts] [info] CalDAV server unreachable during discovery (Couldn't connect to server), will retry next cycle
```

Things to know:

- **`--identity null` is supported upstream.** `main.cpp` maps the literal `null` to
  `Identity::SetGlobal(nullptr)`. Every identity-dependent path checks for this:
  `MetadataWorker::run`, `performRemoteSyncbackMetadata` and `SendFeatureUsageEvent`.
- **The identity argument must be given.** Without `--identity`, the engine blocks reading
  an identity line from stdin. The Mailspring client sends `<account json>\n<identity
  json>\n` as the first two stdin lines (`mailsync-process.ts`), and a null identity
  serializes as `null`.
- **Message IDs stay stable with a null identity.** The ID schema version comes from
  `Identity.createdAt`, and a null identity uses `time(0)`. Any time after the schema-1
  start date selects ID Schema 1, so IDs are stable across launches. No patch is needed.
- **Without patch 0001, `IDENTITY_SERVER` must be non-empty.** Set it to an unreachable URL
  rather than to `id.getmailspring.com`; the real server would receive the DAV lookup
  (email domain and IMAP host).
- **A dummy identity is worse than `null`.** Run `dummy-identity-unpatched`: a fake
  `{emailAddress, token, createdAt}` against an unreachable server. `MetadataWorker` then
  retries forever with backoff (`Will retry in 3, 3, 5, 10, 20, 30, 60 … 300 sec`). It
  neither crashes nor spins, but it wakes up for nothing. Use `null`.

**Patched build** (run `dovecot-basic-session`, `IDENTITY_SERVER` unset): no network request
leaves for any identity server.

```
[main] [info] - Identity server: disabled (no metadata sync, DAV host lookup or feature usage)
[metadata] [info] Metadata sync disabled, not logged in.
[calContacts] [info] CardDAV discovery skipped: no identity server for the DAV host lookup.
[calContacts] [info] CalDAV discovery skipped: no identity server for the DAV host lookup.
```

### Q: The body-download window

Upstream's window is **90 days, hard-coded with no override** (see 0002 above). Evidence
from the summaries:

- **Default window** (`dovecot-basic-session`, patched, `BODY_SYNC_MAX_AGE_DAYS` unset, as
  upstream): after the initial sync and the background pass every recent message has its
  body; "Old message A" (≈400 days) and "Old message B" (≈200 days) have
  `has_body: false` (`need_bodies.precondition_old_messages_without_body: true`). After
  `need-bodies` (stdin seq 45) both arrive in a Message persist delta **carrying `body`**
  (seq 48): `need_bodies.result: "fetched on demand"`. The check is judged on the delta
  stream, and reports `n/a` instead of passing when the bodies were already there.
- **`BODY_SYNC_MAX_AGE_DAYS=all`** (`dovecot-body-sync-all`): all 14 messages, the two old
  ones included, have bodies after the first background pass with no `need-bodies`; the log
  shows `Body backlog in INBOX: 2 queued, UIDs 1-13 walked, complete` and every folder's
  `bodiesPresent == bodiesWanted`. The large-mailbox evidence is in §4 (0002).

### Memory and size

- Binary: 10,376,960 bytes (arm64, `e735c44` + 0001..0006); 10,314,256 at `beea1db` + 0001..0005;
  10,232,080 for the first M0 build.
- RSS of the idle, synced process on the small test account, sampled every 5 s over
  90–150 s:

  | Run | RSS |
  |---|---|
  | null identity, unpatched | 14.8–21.5 MB, settling at 15.1 MB |
  | patched | 11.7–19.2 MB, settling at 11.7 MB |
  | dummy identity | 11.1–21.6 MB |
  | patched, re-recorded (`dovecot-basic-session`, 60 s idle) | 17.0–18.8 MB, settling at 17.0 MB |

  RSS will grow with mailbox size because of SQLite page cache and mailcore buffers. This
  needs a real 10k+ message mailbox to measure (M1).

## 7. Recorded session for contract tests (`tests/fixtures/engine/`)

| File | Contents |
|---|---|
| `dovecot-basic-session.jsonl` | 52 lines: the full stdin/stdout transcript of `--mode migrate` and then `--mode sync` (patched engine, default body window), in order. Each line is `{"seq", "t_ms", "mode": "migrate"\|"sync", "dir": "stdin"\|"stdout", "line": "<verbatim, scrubbed>"}` |
| `dovecot-basic-session.summary.json` | That run: launch argv, effective env, migrate output, task statuses, body state, `need_bodies` delta check, folder body counters, log excerpts, RSS |
| `dovecot-body-sync-all.jsonl` / `.summary.json` | 14 lines: a short second session with `BODY_SYNC_MAX_AGE_DAYS=all` (no tasks, no need-bodies): old bodies prefetched, backlog walk complete |
| `schema.sql` | `sqlite3 edgehill.db .schema` after the basic session (migrated to the pin's schema version) |
| `identity-null-unpatched.summary.json` | Evidence run for §6, upstream engine (older script: argv launch) |
| `dummy-identity-unpatched.summary.json` | Evidence run for §6, upstream engine (older script: argv launch) |
| `record_session.py` | Regenerates the fixtures (see its docstring) |

The `dovecot-basic-session.jsonl` transcript contains, in order:

- `migrate`: `Running Setup`, `{"error":null}`;
- `sync`: `Waiting for Account JSON:` on stdout, then the **handshake**: the account JSON
  (secrets scrubbed) and `null` as the first two stdin lines, then `Waiting for Identity
  JSON:` (the engine prints it although the line is already buffered; a stdout parser must
  skip both non-JSON prompt lines);
- worker-state events; Folder ×6, File, Message ×14 and Thread ×12 persists for the initial
  sync;
- `queue-task` ChangeStarredTask, then its Message/Task/Thread persists, the main-thread
  "handled" event, and the Folder/Task persists of the remote phase; the same for
  ChangeUnreadTask (2 messages) and ChangeFolderTask (→ Archive). All three are
  **message-scoped and omit `threadIds` entirely** (only `messageIds`);
- `need-bodies` (seq 45) and the Message persist carrying both old bodies (seq 48);
- idle worker-state events and a later background pass.

`WORKER_STATE_EVENTS=1` was on (the harness's quiescence signal), so the
`{"type":"worker-state"}` lines are part of the stream. A client that leaves this off does
not get them. The summary's `engine_env` is the complete environment the engine saw
(`PATH`, `CONFIG_DIR_PATH`, `WORKER_STATE_EVENTS`, plus `BODY_SYNC_MAX_AGE_DAYS` for the
`all` session), with any value whose name matches `TOKEN|PASS|SECRET|KEY` scrubbed; nothing
is inherited from the recording shell.

Scrubbing is structural: each recorded line that parses as JSON is walked;
`imap_password`/`smtp_password`/`refresh_token`/`access_token` values and any string equal
to the password become `<scrubbed-password>`, `imap_port`/`smtp_port` equal to the run's
port become `"<port>"`, `127.0.0.1:<port>`-style strings are rewritten with an anchored
regex (`(?<![\w.])host:PORT(?!\d)`), and the work directory becomes `<work>`. Non-JSON lines
get only the anchored rewrite. Numbers elsewhere (sizes, dates) are never touched. Secrets
are scrubbed before a line is stored, even in memory. IDs, timestamps and dates differ on
every run, so tests should assert on shape and sequence, not values.

To regenerate (needs Docker):

```bash
build/venv/bin/python tests/fixtures/engine/record_session.py --mailsync build/engine/mailsync \
  --name dovecot-basic-session --schema --idle 60
build/venv/bin/python tests/fixtures/engine/record_session.py --mailsync build/engine/mailsync \
  --name dovecot-body-sync-all --env BODY_SYNC_MAX_AGE_DAYS=all --no-tasks --no-need-bodies --idle 10
```

## 8. Patched build, upstream harness

**`e735c44` + 0001..0006, full suite (2 Dec 2026).** Binary from §1 (sha256 `24a66dcd…`),
`MAILSYNC_BIN=build/gap-engine-work/engine/mailsync pytest test --servers fake,dovecot -n 8`
(`build/gap-engine-work/harness-full.log`): **279 passed, 4 failed, 61 skipped** (Cyrus and
Graph-only kinds not selected) in 5 min 12 s. The failures:
- `x-mailer-env[fake:dovecot]`: the scenario's first expectation had two spaces where mailcore
  writes one; fixed in the scenario, then it passed.
- `graph-calendars-listing-fails[fake:outlook]` and
  `graph-calendars-refresh-requested-during-pass[fake:outlook]`: timing under `-n 8`; both
  passed when re-run (`-n 4`, with the x-mailer scenarios and noop-refused: 6 passed, 1 failed).
- `search-remote-noop-refused[fake:dovecot]`: upstream's, not ours. It fails the same way with
  an **unpatched** `e735c44` build (`build/gap-engine-unpatched/`), as it did at `beea1db`, so
  the bump did not fix it.
The same unpatched build fails `x-mailer-default` (`X-Mailer = 'Mailspring'`), so that
scenario does test patch 0006. All the patch scenarios (`draft-syncback*`,
`list-headers-at-header-sync`, `x-mailer-*`) pass with the patched build.

**Review re-run (2 Dec 2026), from a fresh `fetch-engine.sh` clone.** Full suite with the
review's build of `e735c44` + 0001..0006 (HEAD `3fac5aee0bb9`, the fixed x-mailer-env
scenario): **281 passed, 2 failed, 61 skipped** in 4 min 56 s. Failures:
`search-remote-noop-refused[fake:dovecot]` (upstream's, above) and
`search-remote-failures[fake:dovecot]` (idle-disconnect timing under `-n 8`; it passed 3 of 3
runs alone with this binary and with the unpatched `e735c44` build, while noop-refused failed
all 6). The graph-calendars scenarios passed this time. After the 0004 comment move (§1;
HEAD `a74683259080`, rebuilt, smoke test passed, BUILD-INFO verified):
`-k "x-mailer or draft-syncback or list-headers or send or rsvp or body or task or identity"`
on fake and dovecot gave **67 passed, 5 skipped**, `tools/m0` 101 OK, and `--mode migrate`
still matches `tests/fixtures/engine/schema.sql` (user_version 17).

Also re-run against the new binary: `PEREGRINE_MAILSYNC=<binary> /usr/bin/python3 -m unittest
discover tools/m0` (101 tests, OK, the engine plumbing tests included), and `--mode migrate`
(schema identical to `tests/fixtures/engine/schema.sql`, §1). The `tests/fixtures/engine/`
recorded sessions were not re-recorded: they need Docker Dovecot and are consumed by the Rust
contract tests as recorded at `beea1db`; the protocol did not change.

**Earlier runs at `beea1db` (historical).**

**Current patches (after the review), targeted scenarios.** Per the M0 lead, only the
scenarios the patches touch were re-run, on `fake` and `dovecot`:
`-k "body or bodies or task or baseline or identity or metadata or search-index or mark-read or vanished-during"`
(body fetch/purge/interrupt, search-index body refetch, need-bodies with remote search,
client tasks, baseline sync, mark-read fan-out).

- Default environment (`BODY_SYNC_MAX_AGE_DAYS` unset): **29 passed, 8 skipped, 0 failed**
  in 43 s (`build/harness-targeted.log`).
- Same selection with `BODY_SYNC_MAX_AGE_DAYS=all`: **26 passed, 3 failed, 8 skipped**
  (`build/harness-targeted-all.log`). The 3 failures are `body-purge-removes-attachment-files`
  (fake:plain, fake:dovecot) and `body-purge-keeps-files-when-delete-fails` (fake:dovecot),
  which wait for `2 message bodies deleted from local cache`: with `all` nothing is ever
  purged, by design. Everything else, including body-fetch-connection-dropped,
  body-fetch-interrupted-by-quit and qresync-vanished-during-body-fetch, passes with the
  backlog walk on.
- `BODY_SYNC_MAX_AGE_DAYS` parsing (baseline scenario, log checked): `-5`, `0`, `abc`,
  `99999` → warning + 90 days; ` ALL ` → all; `365` → 365 days with the backlog walk.

**First patch set, full suite (historical).** `MAILSYNC_BIN=build/engine/mailsync pytest test
--servers fake,dovecot -n 8` (`build/harness-patched-full.log`): **257 passed, 1 failed, 59
skipped** (Cyrus and Graph-only server kinds were not selected) in 5 min 14 s. The one
failure, `search-remote-noop-refused[fake:dovecot]`, is not caused by our patches: it fails
the same way, 2 runs out of 2, with the unpatched upstream build (the engine does not retry a
search on a fresh connection after a refused NOOP; a known gap at this pin and one more
reason to bump it). The full suite was not re-run for the revised patches.

The harness drives the engine with `IDENTITY_SERVER=http://127.0.0.1:9/unreachable` (still an
enabled identity server under 0001's http(s) rule) and through a "mailspring" symlink, so
0001's disabled path and 0003 are not exercised there; with `BODY_SYNC_MAX_AGE_DAYS` unset,
0002 runs upstream's queries. The suite therefore confirms that the patches change nothing
by default. The patched paths are exercised by the §6/§7 sessions, the §4 backlog evidence
and the build smoke test.

## 9. Notes for the integration (M1)

- **Pass the account JSON on stdin, not with `--account`.** Process arguments are visible to
  every local user through `ps`, and the account JSON holds the IMAP/SMTP password or
  OAuth refresh token. Spawn `mailsync --mode sync` with no `--account`/`--identity`; on the
  first stdout data (`Waiting for Account JSON:`) write `<account json>\n` and then `null\n`
  (the identity) as the first two stdin lines, as Mailspring's client does and as
  `dovecot-basic-session.jsonl` records it.
- **One shared `CONFIG_DIR_PATH`, one `edgehill.db` for all accounts.** Run one `sync`
  process per account, all with the same `CONFIG_DIR_PATH`, as Mailspring does; the
  unified-inbox SQL in engine-protocol §5.4 depends on the single database. Logs are
  `mailsync-<accountId>.log`, rotated at 5 MB × 3.
- **Run `--mode migrate` once at app start, before spawning any `sync` process, and never
  per restart.** Do not migrate when the supervisor restarts one crashed account while the
  others run: migrate can run the 30-day FTS optimize + VACUUM on the database other engine
  processes are writing.
- **Spawn the engine by absolute path, or set `ICU_TIMEZONE_FILES_DIR`.** Ship `icu-tzdata/`
  next to the binary; the engine finds it from `argv[0]`'s directory, and a bare name via
  `PATH` or a relative path silently falls back to macOS's zone data (`(platform's own)` in
  the log instead of `(shipped)`). Alternatively set `ICU_TIMEZONE_FILES_DIR` to the bundled
  directory explicitly.
- **Leave `IDENTITY_SERVER` unset** (or any non-http(s) value) and check the startup line
  `- Identity server: disabled`. Set `BODY_SYNC_MAX_AGE_DAYS` per account; the engine logs
  the effective window once (`- Body sync window: …`). Clamp the progress
  `bodiesPresent / bodiesWanted` to [0, 1] in the UI and ignore `peregrineBodyBacklog` in
  Folder `localStatus`.
- **Spawn with a minimal environment.** The fixtures were recorded with only `PATH`,
  `CONFIG_DIR_PATH` (plus `WORKER_STATE_EVENTS`, `BODY_SYNC_MAX_AGE_DAYS`); add
  `GMAIL_CLIENT_ID`/`GMAIL_CLIENT_SECRET` as needed rather than inheriting the app's env.
- **OAuth refresh does not use Mailspring's server.** `XOAuth2TokenManager` refreshes
  directly with the provider using the account's `refreshClientId`. The Gmail client
  ID/secret come from the `GMAIL_CLIENT_ID`/`GMAIL_CLIENT_SECRET` environment variables. A
  Gmail/O365 test is still outstanding: it needs real accounts and Peregrine's own OAuth
  client IDs.
- **Sign for release.** `SIGN_IDENTITY="Developer ID Application: …" scripts/build-engine.sh`
  signs with `--options runtime --timestamp` (hardened runtime, secure timestamp); then
  notarize. Upstream CI signs the binary inside the post-build phase.
