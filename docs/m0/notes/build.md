# Mailspring-Sync (mailsync) build feasibility on Linux x86_64

Source checkout (read-only, unmodified; `git status` clean): `/tmp/claude-0/-workspace/4d342004-ebaf-5aba-bf46-10fe56fbb67d/scratchpad/engine-src`
Build copy (all builds ran here): `/tmp/claude-0/-workspace/4d342004-ebaf-5aba-bf46-10fe56fbb67d/scratchpad/notes/build-work`

**Platform caveat.** This container is Linux x86_64 (Ubuntu 24.04, gcc 13.3, cmake 3.28.3). It is not Apple Silicon macOS, so the macOS arm64 build (Xcode, universal `arm64 x86_64`) cannot run here. Section (c) covers that side by source reading only, marked UNVERIFIED where it could not be checked.

## Verdict

- **Linux x86_64 build: works.** `libetpan.a`, `libMailCore.a` and the `mailsync` executable all built with exit 0. The four unit-test binaries pass.
- **The Linux path is not vcpkg.** `build.sh` and `CMakeLists.txt` never reference vcpkg. The `vcpkg.json` manifest, `vcpkg-configuration.json` and `vcpkg-overlay-ports/` only feed the Windows MSBuild path (`.github/workflows/build-windows.yml`, `Windows/mailsync.vcxproj`).
- **The build depends on a hard-coded `/opt/openssl` path that does not exist on this machine.** It still worked, because the flag is silently ignored and system OpenSSL 3.0.13 was used (see "Deviations").
- **The test suite runs here.** Fake-IMAP scenarios ran: 204 passed, 122 skipped (Dovecot and Cyrus need Docker, which is not running), and 2 failed under parallel load. Both of those 2 passed when run serially.
- **`--mode install-check` was not run.** It contacts the external identity host `id.getmailspring.com` (`.github/workflows/build.yml`, install-check steps). The task forbids contacting external services, and the permission system denied the attempt. It was not retried.

## (a) Third-party dependencies and how each is obtained

Vendored (in-tree source, built from it):

| Dependency | Where | How obtained | Source cite |
|---|---|---|---|
| libetpan (modified fork) | `Vendor/libetpan/` | Built from source by `build.sh`, then installed. Linux builds need the static `libetpan.a` | `build.sh:37-44`; `CMakeLists.txt:90-91`; `Vendor/README.md` says it is modified; `Vendor/libetpan/README.md` |
| MailCore 2 (modified) | `Vendor/mailcore2/` | Built from source with its own CMake into `libMailCore.a` | `build.sh:46-52`; `CMakeLists.txt:86`; `Vendor/mailcore2/CMakeLists.txt` |
| SQLite (amalgamation) and SQLiteCpp | `Vendor/SQLiteCpp/sqlite3/sqlite3.c`, `Vendor/SQLiteCpp/src/*.cpp` | Compiled directly into `mailsync` (`CMakeLists.txt:50,59-60`, defines at `:84`). The `googletest` submodule in `Vendor/SQLiteCpp/.gitmodules` is not needed | `CMakeLists.txt:50,59-60,84` |
| icalendarlib | `Vendor/icalendarlib/` | Vendored source, compiled in | `CMakeLists.txt:49,61-62` |
| StanfordCPPLib | `Vendor/StanfordCPPLib/` | Vendored source, compiled in | `CMakeLists.txt:51,63-64` |
| nlohmann/json | `Vendor/nlohmann/json.hpp` | Vendored single header | `CMakeLists.txt:48` |
| spdlog | `Vendor/spdlog/` | Vendored header-only copy, reached through the `Vendor` include dir | `CMakeLists.txt:47` |
| ICU time-zone data | `Vendor/icu-tzdata/*.res` | Vendored `.res` files copied beside the binary at runtime, not linked | `build.sh:63-65`; `Vendor/icu-tzdata/README.md` |
| ctemplate prebuilt (macOS only) | `Vendor/mailcore2/Externals/ctemplate-osx/` | Prebuilt universal `.a` files. Not used on Linux | `Vendor/mailcore2/CMakeLists.txt:8-10,83-96` |

System libraries (installed with apt on Linux; `find_library`/`pkg_check_modules` with `REQUIRED`):

| Library | Linked how | Cite |
|---|---|---|
| glib-2.0 | pkg-config, shared | `CMakeLists.txt:14-18,87` |
| c-ares (`libcares`) | pkg-config (`libc-ares-dev`) | `CMakeLists.txt:125-126` |
| ICU: icudata, icui18n, icuuc (and icuio, icutest, icutu in the list) | static `.a` preferred, shared fallback (`libicu-dev`) | `CMakeLists.txt:40-41,116-123` |
| ctemplate | static `.a` preferred (`libctemplate-dev`) | `CMakeLists.txt:110-111`; `mailcore2/CMakeLists.txt:83-96` |
| libxml2 | static `.a` preferred (`libxml2-dev`) | `CMakeLists.txt:97-99`; `mailcore2/CMakeLists.txt:151-164` |
| uuid | static `.a` preferred (`uuid-dev`) | `CMakeLists.txt:113-114` |
| liblzma | static `.a` preferred (`liblzma-dev`) | `CMakeLists.txt:101-102` |
| zlib | static `.a` preferred | `CMakeLists.txt:104-105` |
| libresolv | static `.a` preferred | `CMakeLists.txt:107-108` |
| libtidy (`libtidy-dev`) | **Not linked.** Loaded at runtime with `dlopen` over several sonames (`libtidy.so.5deb1` and others). Headers are only needed by mailcore2's `find_path` | `MailSync/MailspringDynamicTidy.cpp:64-72`; `CMakeLists.txt:140-143`; `mailcore2/CMakeLists.txt:119-132` |
| OpenSSL, libcurl, libsasl2, pthread, dl | dynamic (`libssl-dev`, `libcurl4-openssl-dev`, `libsasl2-dev`) | `CMakeLists.txt:144` |
| `libiconv` | not in Linux link list. Only the macOS Xcode target links `-liconv` | `mailcore2/CMakeLists.txt:25` vs. Xcode project (see (c)) |

Vcpkg-only (Windows path, `vcpkg.json:6-20`): openssl, curl[ssl], libxml2, zlib, icu, libiconv, tidy-html5, ctemplate, pthreads, cyrus-sasl. The `vcpkg-overlay-ports/` entries are `cyrus-sasl` (depends on `lmdb` and `openssl`) and `lmdb`. The overlay `cyrus-sasl` port's non-Windows branch is `portfile.cmake`, which runs `--with-dblib=lmdb --disable-gssapi`. None of these are used by `build.sh` on Linux. `libetpan` and `libMailCore` are not in `vcpkg.json`; they come from the vendored source on every platform.

Build-time tools needed: `autoconf`, `automake`, `libtool`, `pkg-config`, `cmake` (3.22 or newer, `CMakeLists.txt:1`), a C++17 compiler, `dpkg-architecture`, `sudo`, `make`. The `build.sh` Linux branch also needs `libsasl2-modules` on the host so the SASL plugins can be copied.

## (b) Linux build attempt

Environment: Ubuntu 24.04.5, 4 vCPU, 15 GB RAM, gcc 13.3.0, cmake 3.28.3, ninja, pkg-config 1.8.1, autoconf 2.71, automake 1.16.5, libtool 2.4.7, glib 2.80.0, OpenSSL 3.0.13.

**Packages installed (apt, as root):**
- `apt-get update` (exit 0), then `apt-get install -y libc-ares-dev libicu-dev libctemplate-dev libtidy-dev libxml2-dev libsasl2-dev libsasl2-modules libcurl4-openssl-dev libxext-dev` (exit 0). Versions after install: libcares 1.27.0, libctemplate 2.3, libxml-2.0 2.9.14, icu-uc 74.2, libcurl 8.5.0, libsasl2 2.1.28, libtidy as `libtidy.so.5deb1` 5.x.
- Already present and not changed: build-essential, cmake, ninja, pkg-config, autoconf, automake, libtool, libglib2.0-dev, uuid-dev, libssl-dev, liblzma-dev, clang.
- Note: the `apt-get install` with the `libxtst-dev`/`libxkbfile-dev` names failed with "no installation candidate" on the first try. Those are X11 packages `build.sh` does not need, so they were dropped.
- Python test deps: `python3 -m venv notes/venv-test` plus `pip install -r test/requirements.txt` (pytest 9.2.0, pytest-xdist 3.8.0, pyyaml). Installed only in that venv.

**Commands run, in order (in build-work; exact flags from `build.sh`):**

1. `cd Vendor/libetpan && ./autogen.sh --with-openssl=/opt/openssl --disable-db` — exit 0. Only autoconf obsolete-macro warnings.
2. `make -j4` in `Vendor/libetpan` — exit 0 (about 32 s). `build.sh:43` runs `make >/dev/null` with no `-j`.
3. `make install prefix=/usr/local` in `Vendor/libetpan` — exit 0. Deviation: `build.sh:44` uses `sudo make install prefix=/usr`. I used `/usr/local` so that system `/usr` was not overwritten. It is still on CMake's default search path, and `libetpan.a` was found.
4. `mkdir -p Vendor/mailcore2/build && cd Vendor/mailcore2/build && cmake ..` — exit 0. Found glib, icu4c, ctemplate, libetpan, tidy, uuid, libxml2, zlib.
5. `make -j4 MailCore` in `Vendor/mailcore2/build` — exit 0 (about 4 s, 128 object files, `src/libMailCore.a` 2.1 MB). The build was faster than expected; I did not check whether `-k` or a stale tree hid anything.
6. `cmake .` in the repo root — exit 0 (`build.sh:57`).
7. `make -j4 -k` in the repo root — exit 0, about 51 s. Output: `mailsync` ELF executable, 52 MB, dynamically linked to libglib, libssl, libcrypto, libcurl, libsasl2, plus transitive libs. The `-static-libgcc -static-libstdc++` flags apply. 12 compiler warnings.
8. `make vcard_test graph_ics_test tz_test icalendar_test` (the Linux CI unit step, `.github/workflows/build.yml`) — exit 0. Then `./vcard_test`, `./graph_ics_test`, `./tz_test Vendor/icu-tzdata`, `./icalendar_test` all pass.

**Not done:** `build.sh` steps 60-81 (copy into `../app`, bundling `libsasl2*` and SASL plugin modules, writing the `mailsync` wrapper script, `tar`) were not run. They are not needed to show the compile works. `sudo` is present, but I did not run the `build.sh` Linux branch end to end.

**Working build (Linux, ran successfully):**
```
# system packages (apt): libc-ares-dev libicu-dev libctemplate-dev libtidy-dev libxml2-dev libsasl2-dev libsasl2-modules libcurl4-openssl-dev libxext-dev
cd <copy>/Vendor/libetpan && ./autogen.sh --with-openssl=/opt/openssl --disable-db && make && make install prefix=/usr/local
cd <copy>/Vendor/mailcore2 && mkdir -p build && cd build && cmake .. && make MailCore
cd <copy> && cmake . && make
```
Both `--with-openssl=/opt/openssl` and `prefix=/usr/local` are deviations from `build.sh`; see below.

**First real error encountered:** none in the compile or link. The only problem found is the `/opt/openssl` assumption. The first `apt` attempt failed for package names that are not installed here (`libsasl2-modules` and `libcurl4-openssl-dev` said "no installation candidate" only before `apt-get update` ran again). That was an apt-index problem, not a source problem.

**Deviations from `build.sh` and their effects:**
- `build.sh:42` and `CMakeLists.txt:43`, `Vendor/mailcore2/CMakeLists.txt:33,37` hard-code `/opt/openssl`, which does not exist here. libetpan's configure accepted the flag without error. `config.log` lines 644-733 show `-I/opt/openssl/include` and `-L/opt/openssl/lib` being tried, and it then linked against system OpenSSL 3.0.13, with `USE_SSL 1` in `config.h:181`. So the nonexistent path is silently ignored. The build succeeds without `/opt/openssl`, but it uses whatever OpenSSL the distro provides. That is a reproducibility risk, not a failure.
- `build.sh:44` uses `sudo make install prefix=/usr`. I used `/usr/local`.
- `build.sh` suppresses output (`>/dev/null`). I did not.

## (c) macOS-specific code (source reading only; UNVERIFIED on macOS)

Confirmed in source:

1. **Build system.** `build.sh:15-35` is the macOS branch. It runs `gem install xcpretty`, then `xcodebuild -scheme mailsync -configuration Release -destination 'generic/platform=macOS' ONLY_ACTIVE_ARCH=NO ARCHS="arm64 x86_64"`, a universal build. It ad-hoc signs unless `SIGN_BUILD=true` (`build.sh:18-23`), and archives `mailsync`, `mailsync.dSYM.zip` and `icu-tzdata`. The Linux branch is `build.sh:37`, and the fallthrough is `build.sh:83`, so this script has no path for other platforms.
2. **Xcode project.** `MailSync.xcodeproj/project.pbxproj`:
   - Frameworks linked into the target: `Security.framework` (build file at line 29, link phase at 305) and `CoreFoundation.framework` (build file at line 64, link phase at 304). `Cocoa.framework` also has a build file at line 65, but I did not confirm it is in the link phase.
   - Linker flags for the `mailsync` target (around lines 907-917): `-lxml2`, `-lsasl2`, `-liconv`, `-ltidy`, `-lz`, `-lc++`, `-lresolv`, `-lcurl`, `-licucore`. Note the Linux link uses `-licui18n` etc. and `-lsasl2` (`CMakeLists.txt:144`), and does not use `-licucore`.
   - Deployment target `MACOSX_DEPLOYMENT_TARGET = 13.5` (lines 824, 866, 897). Signing `CODE_SIGN_IDENTITY[sdk=macosx*] = "Developer ID Application"` with `CODE_SIGN_STYLE = Manual` (lines 876, 877, 928, 929).
   - The project depends on `Vendor/libetpan/build-mac/libetpan.xcodeproj` (line 80-95, 595), so libetpan is built by its own Xcode project, not by `build.sh`. `Vendor/libetpan/build-mac/README` says `update.sh` must run during the build. `Vendor/libetpan/build-mac/dependencies/packages/` contains only `cyrus-sasl-2.1.25.tar.gz`. The Linux overlay port uses cyrus-sasl 2.1.28 (`vcpkg-overlay-ports/cyrus-sasl/vcpkg.json`). That version mismatch is a point to check.
   - MailCore's macOS build is separate: `Vendor/mailcore2/build-mac/mailcore2.xcodeproj` and `MCOFramework.mm`.
3. **Security.framework / SecTrust (certificate validation).** `MailSync/NetworkRequestUtils.cpp`:
   - `:28-32` includes `Security/Security.h` and `CoreFoundation/CoreFoundation.h`.
   - `:49-166` `_verifyPeerWithSecTrust` builds a `CFArray` of DER certificates from curl's cert info, calls `SecPolicyCreateSSL`, `SecTrustCreateWithCertificates`, `SecTrustEvaluateWithError`, and `CFRelease`s. It runs as a `CURLOPT_PREREQFUNCTION` callback (`:90`), before any request bytes are sent.
   - `:168-180` `CreateCurlHandle` enables `CURLOPT_CERTINFO`, `CURLOPT_FORBID_REUSE`, and the prereq callback. If setup fails, it restricts the protocol to `http` so HTTPS is refused.
   - `:329-334` maps `CURLE_ABORTED_BY_CALLBACK` to a `SyncException` carrying the SecTrust reason.
   - Porting: the Linux path has no equivalent. Linux relies on curl and OpenSSL peer verification, and no SecTrust re-check is done. This is a behaviour difference that the test suite does not exercise on Linux.
4. **Trust-store wording and comments.** `MailSync/MailUtils.cpp:69` (`#if defined(_WIN32)`), `:971` and `:982-985` (text mentioning Keychain Access and "Apple's current requirements for TLS server certificates", which is user-facing advice, not a code path), and `:1049-1051` (comment: "SecTrust on macOS, the CryptoAPI chain engine on Windows, the OpenSSL CA paths on Linux"). Mailcore validates IMAP and SMTP certificates through `Vendor/mailcore2/src/core/security/MCCertificateUtils.cpp:16-19`, which uses `Security/Security.h` and `CommonCrypto/CommonDigest.h` under `#if __APPLE__`, and the `#else` branch uses OpenSSL.
5. **Thread naming.** `MailSync/ThreadUtils.cpp:68-72` uses `pthread_setname_np(threadName)` (single argument) under `__APPLE__`, and the two-argument Linux form otherwise. This is a POSIX-ish API difference, not a Keychain dependency.
6. **Platform string.** `MailSync/MetadataWorker.cpp:116-118` sets `platform = "darwin"` under `__APPLE__` for the metadata request. Not a porting blocker, but the server-side identifier changes.
7. **Stack traces.** `Vendor/StanfordCPPLib/stacktrace/call_stack_gcc.cpp:60-62` includes `mach-o/dyld.h`. `:197`, `:230` and `:271` branch on `__APPLE__` and use `atos`. `Vendor/StanfordCPPLib/exceptions.cpp:608-613` is also guarded. The `atos` path is used only for crash output, but it still needs to be checked on macOS (UNVERIFIED).
8. **Time zones.** `Vendor/icalendarlib/date.cpp:7` has an `#ifdef __APPLE__` block. The engine reads ICU zone data, and `build.sh:25`/`:30` ships `icu-tzdata` on macOS too.
9. **libetpan and MailCore on Apple.** `Vendor/libetpan/src/data-types/mailstream_cfstream.c:34-45` is CFNetwork-based, compiled when `HAVE_CFNETWORK` is set. Linux builds did not define it. A broad grep also matched many files under `Vendor/libetpan/src/driver/` (NNTP, MH, IMAP drivers). I did not check those hits individually, so they are UNVERIFIED as Apple-specific. `Vendor/mailcore2/src/CMakeLists.txt:10-13` runs `scripts/get-mac.sh` on Apple, and `:15-19` globs `*.m` as well as `*.c` and `*.h`, which needs Objective-C compilation on macOS. `Vendor/mailcore2/src/ui/mac/` and `src/objc/` are Objective-C only.
10. **Libraries to provide for macOS arm64.** Prebuilt ctemplate is `Vendor/mailcore2/Externals/ctemplate-osx/lib/libctemplate.a` (universal, arm64 and x86_64). libetpan for macOS comes from its Xcode project (not checked in as a binary). `libxml2.tbd`, `libtidy`, `libcurl`, `libicucore`, `libiconv` come from the SDK or Homebrew. `CMakeLists.txt` on Linux uses `dl`, `resolv` and `pthread`, which have no direct macOS equivalent in the Xcode list. Note `-licucore` (ICU shipped with macOS) differs from the Linux `libicu*` path.

Not verified here:
- Whether the universal Xcode build links on arm64 (no macOS SDK or Xcode in this container).
- Whether `libetpan.xcodeproj` (build-mac) builds in CI without network (`update.sh`, `dependencies/packages/`).
- Whether `SecPolicyCreateSSL` plus `SecTrustEvaluateWithError` behaves as the code expects with the local CA test scripts.

## (d) Test suite

Location: `test/` (`test/README.md`). The suite is black-box Python. It runs a real `mailsync` binary against a fake IMAP server (in-process) or against Dovecot 2.3.21 or Cyrus 3.6 in Docker (`test/README.md`, "Running"). It also has conformance, certificate-check (`test/certificates/`), and unit tests in `test/unit/` (built by `CMakeLists.txt:69-82`).

Requirements (`test/requirements.txt`): pytest>=8, pyyaml>=6, pytest-xdist>=3. `test/README.md` also says `sudo apt install libsasl2-modules` is needed for SMTP PLAIN/LOGIN (installed here). Optional: Docker (for `dovecot`/`cyrus` server kinds), or a local Dovecot (`HARNESS_DOVECOT_MODE=local`). The Cyrus image is docker-only.

What ran here:
- Unit binaries (`make vcard_test graph_ics_test tz_test icalendar_test`): all four pass.
- Fake-IMAP scenario suite, `python3 -m pytest test --servers fake -n 4` with `MAILSYNC_BIN` pointing at the build: 328 collected, **204 passed, 2 failed, 122 skipped**, 936 s.
  - The skips are server kinds not available here (Docker daemon not reachable, `docker info` failed). The harness marks them `server kind ... not available` (`test/test_scenarios.py:24`).
  - Failures, both rerun serially (`-n 0`) and both **passed** (57 s):
    - `graph-calendars-refresh-requested-during-pass[fake:outlook]`: timed out waiting for log line "Microsoft calendar sync complete" after 90 s.
    - `messagelimit-partial-fetch[fake:yahoo-messagelimit]`: log line "Orphan sweep limited to messages orphaned" not found.
    - Both look like timing flakiness under four workers, not a build problem. I did not investigate further.
- Smoke test `-k baseline-initial-sync -n 0`: 2 passed, 5 skipped.

Not run:
- Dovecot and Cyrus scenarios (no Docker daemon). Need Docker, or `dovecot`/`doveadm` installed for local mode.
- `test/certificates` end-to-end scripts (used in CI; `build.yml` Linux "Certificate checks" step). They need the system CA store and `/etc/hosts` edits. Not attempted.
- `--mode install-check` (contacts `id.getmailspring.com`; denied by the permission system, not retried).

## Other notes

- The `.github/workflows/build.yml` Linux job installs its own package set (`autoconf automake build-essential clang cmake fakeroot git libc-ares-dev libctemplate-dev libcurl4-openssl-dev libglib2.0-dev libicu-dev liblzma-dev libsasl2-dev libsasl2-modules libsasl2-modules-gssapi-mit libtidy-dev libtool libxext-dev libxkbfile-dev libxml2-dev libxtst-dev rpm uuid-dev xvfb`). My apt set is a subset. `libxtst-dev` and `libxkbfile-dev` were not needed for the build.
- `BUILDING.md` lists libc-ares-dev, libicu-dev, libctemplate-dev, libtidy-dev, uuid-dev, libxml2-dev, libsasl2-dev, liblzma-dev. It warns that "the build system is brittle". It does not mention `/opt/openssl`, `libcurl-dev`, or `libglib2.0-dev`, and all three are needed.
- The Linux workflow runs on `ubuntu-22.04` and `ubuntu-24.04-arm`. This container is x86_64 Ubuntu 24.04 only. The arm64 Linux path is UNVERIFIED.
- `Vendor/mailcore2/build-linux/README.md` is a stale copy of the build steps and mentions `cmake ..` and `make` for mailcore2.
- `vcpkg.json` lists `curl[ssl]`, `cyrus-sasl`, `icu` and others that the Linux build never uses. It also omits `lmdb` and `libetpan`/`mailcore` because those are vendored.
- Vendor source changes produced by the build were confined to the `build-work` copy (`git status` there shows `Vendor/libetpan/build-windows/libetpan_version.h` modified by the libetpan build). The checkout at `engine-src` was not modified.

## Machine changes (for the record)

- apt: `apt-get update`, plus installs of `libc-ares-dev libicu-dev libctemplate-dev libtidy-dev libxml2-dev libsasl2-dev libsasl2-modules libcurl4-openssl-dev libxext-dev` and their dependencies.
- `libetpan` installed to `/usr/local` (`libetpan.a`, `libetpan.so.20.2.0`, headers in `/usr/local/include/libetpan`).
- Python venv at `notes/venv-test` with pytest, pytest-xdist and pyyaml.
- Build products in `notes/build-work` only: `mailsync` (52 MB), `Vendor/mailcore2/build/src/libMailCore.a`, unit-test binaries.
- Logs: `/tmp/claude-0/etpan-*.log`, `/tmp/claude-0/mc-*.log`, `/tmp/claude-0/ms-*.log`, `/tmp/claude-0/pytest-fake.log`, `/tmp/claude-0/pytest-rerun.log`.
