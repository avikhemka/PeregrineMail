#!/usr/bin/env bash
#
# build-engine.sh - build the Mailspring-Sync engine (`mailsync`) for macOS from the
# pinned, patched checkout that scripts/fetch-engine.sh produces, and install it as
#
#   build/engine/mailsync          the binary (ad-hoc signed)
#   build/engine/icu-tzdata/       ICU time zone data the engine loads from beside its binary
#   build/engine/BUILD-INFO.txt    pin, patches, arch, size, sha256
#
# Idempotent: re-running re-uses Xcode's incremental build in build/engine-dd and only
# re-copies the product.
#
# Environment overrides:
#   ENGINE_DIR     checkout to build              (default: third_party/Mailspring-Sync-build)
#   ENGINE_ARCHS   architectures                  (default: arm64; "arm64 x86_64" for universal)
#   ENGINE_CONFIG  Xcode configuration            (default: Release)
#   SKIP_FETCH=1   don't run fetch-engine.sh first (the tree is still checked with
#                  `fetch-engine.sh --check`; BUILD-INFO says UNVERIFIED if it fails)
#   SIGN_IDENTITY  codesign identity              (default: "-" = ad-hoc; anything else also
#                  gets --options runtime --timestamp, as notarization requires)
#   ENGINE_OUT     install directory              (default: build/engine)
#   ENGINE_DERIVED xcodebuild DerivedData + log   (default: build/engine-dd, build/engine-build.log)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
ENGINE_DIR="${ENGINE_DIR:-$ROOT/third_party/Mailspring-Sync-build}"
ENGINE_ARCHS="${ENGINE_ARCHS:-arm64}"
ENGINE_CONFIG="${ENGINE_CONFIG:-Release}"
SIGN_IDENTITY="${SIGN_IDENTITY:--}"
DERIVED="${ENGINE_DERIVED:-$ROOT/build/engine-dd}"
OUT="${ENGINE_OUT:-$ROOT/build/engine}"
if [[ -n "${ENGINE_DERIVED:-}" ]]; then LOG="$DERIVED.log"; else LOG="$ROOT/build/engine-build.log"; fi

log() { printf '[build-engine] %s\n' "$*" >&2; }

[[ "$(uname -s)" == "Darwin" ]] || { log "macOS only (the Linux build is cmake; see docs/engine-build.md)"; exit 1; }
command -v xcodebuild >/dev/null || { log "xcodebuild not found: install Xcode"; exit 1; }

if [[ "${SKIP_FETCH:-0}" != "1" ]]; then
  ENGINE_DIR="$ENGINE_DIR" "$ROOT/scripts/fetch-engine.sh"
fi
# Provenance: is the tree exactly pin + patches/engine? (Checked again after the build.)
SOURCE_STATE="verified by fetch-engine.sh --check"
if ! ENGINE_DIR="$ENGINE_DIR" "$ROOT/scripts/fetch-engine.sh" --check; then
  SOURCE_STATE="UNVERIFIED: the tree is not exactly the pin + patches/engine (see fetch-engine.sh --check)"
  log "warning: building a tree that is not exactly pin + patches; BUILD-INFO will say UNVERIFIED"
fi
[[ -f "$ENGINE_DIR/MailSync.xcodeproj/project.pbxproj" ]] || { log "no engine checkout at $ENGINE_DIR"; exit 1; }

mkdir -p "$ROOT/build" "$OUT" "$(dirname "$LOG")"
# The project's "copy to app" build phase copies the product to ${PROJECT_DIR}/../app (the
# Mailspring client checkout's layout); give it that directory so the phase succeeds.
mkdir -p "$(dirname "$ENGINE_DIR")/app"

log "xcodebuild -scheme mailsync ($ENGINE_CONFIG, $ENGINE_ARCHS) -> $LOG"
# - CODE_SIGN_IDENTITY=- / DEVELOPMENT_TEAM=: the project signs Release with Mailspring's
#   Developer ID (team X9RJ36K9D4); ad-hoc signing instead, as upstream build.sh does for
#   unsigned builds. arm64 binaries must carry at least an ad-hoc signature to launch.
# - CPPFLAGS/CFLAGS/LDFLAGS cleared: libetpan's configure (run by the libetpan-prepare
#   script outside the SDK sysroot) must not pick up a Homebrew Berkeley DB header
#   (upstream fixed this after the pin with --disable-db, commit 59692ef).
# - -derivedDataPath keeps intermediates in build/ instead of ~/Library/Developer.
set +e
env -u CPPFLAGS -u CFLAGS -u CXXFLAGS -u LDFLAGS \
  xcodebuild -project "$ENGINE_DIR/MailSync.xcodeproj" -scheme mailsync \
    -configuration "$ENGINE_CONFIG" -destination 'generic/platform=macOS' \
    -derivedDataPath "$DERIVED" \
    ONLY_ACTIVE_ARCH=NO ARCHS="$ENGINE_ARCHS" \
    CODE_SIGN_IDENTITY="$SIGN_IDENTITY" DEVELOPMENT_TEAM= \
    > "$LOG" 2>&1
status=$?
set -e
if [[ $status -ne 0 ]]; then
  log "xcodebuild failed ($status); last errors:"
  grep -E "error:|\*\* BUILD FAILED" "$LOG" | tail -20 >&2 || tail -40 "$LOG" >&2
  exit $status
fi

PRODUCT="$DERIVED/Build/Products/$ENGINE_CONFIG/mailsync"
[[ -x "$PRODUCT" ]] || { log "build reported success but $PRODUCT is missing"; exit 1; }

install -m 0755 "$PRODUCT" "$OUT/mailsync"
rm -rf "$OUT/icu-tzdata"
mkdir -p "$OUT/icu-tzdata"
cp "$ENGINE_DIR/Vendor/icu-tzdata/"*.res "$OUT/icu-tzdata/"
SIGN_ARGS=(--force --sign "$SIGN_IDENTITY")
[[ "$SIGN_IDENTITY" == "-" ]] || SIGN_ARGS+=(--options runtime --timestamp)
if ! codesign "${SIGN_ARGS[@]}" "$OUT/mailsync"; then
  log "codesign with identity '$SIGN_IDENTITY' failed; $OUT/mailsync is not usable"
  exit 1
fi

# Smoke test, in a clean environment (env -i: nothing from the caller's shell, in particular
# no IDENTITY_SERVER) and from a copy whose path does not contain "mailspring":
# - `--mode migrate` creating a fresh database proves the binary starts, that patch 0001 made
#   IDENTITY_SERVER optional (unpatched: usage + exit 1) and that patch 0003 removed the argv[0]
#   check (unpatched Release: exit 2, no output);
# - the patches' strings must be in the binary (0001, 0002, 0006, 0007, 0008, 0009, 0011-0015);
# - the schema version migrate leaves (PRAGMA user_version) must be the core's
#   ENGINE_SCHEMA_VERSION, which decides when the core skips migrate (engine-protocol §5.5).
SMOKE="$(mktemp -d "${TMPDIR:-/tmp}/peregrine-engine-smoke.XXXXXX")"
trap 'rm -rf "$SMOKE"' EXIT
mkdir -p "$SMOKE/peregrine-smoke" "$SMOKE/config"
cp "$OUT/mailsync" "$SMOKE/peregrine-smoke/engine"
cp -R "$OUT/icu-tzdata" "$SMOKE/peregrine-smoke/"
smoke_fail() { log "smoke test failed: $*"; cat "$SMOKE/out.txt" >&2 2>/dev/null || true; exit 1; }
shopt -s nocasematch
[[ "$SMOKE/peregrine-smoke/engine" != *mailspring* ]] ||
  smoke_fail "temp path $SMOKE contains 'mailspring', so it cannot prove patch 0003; set TMPDIR"
shopt -u nocasematch
set +e
env -i PATH=/usr/bin:/bin CONFIG_DIR_PATH="$SMOKE/config" \
  "$SMOKE/peregrine-smoke/engine" --mode migrate > "$SMOKE/out.txt" 2>&1
smoke=$?
set -e
case $smoke in
  0) ;;
  1) smoke_fail "migrate exited 1 (usage with IDENTITY_SERVER unset = patch 0001 missing?)" ;;
  2) smoke_fail "migrate exited 2 (no output = the argv[0] 'mailspring' check; patch 0003 missing?)" ;;
  *) smoke_fail "migrate exited $smoke" ;;
esac
grep -q '"error":null' "$SMOKE/out.txt" || smoke_fail "migrate did not print {\"error\":null}"
[[ -s "$SMOKE/config/edgehill.db" ]] || smoke_fail "migrate created no edgehill.db"
core_schema=$(sed -nE 's/^pub const ENGINE_SCHEMA_VERSION: i64 = ([0-9]+);.*/\1/p' "$ROOT/src-tauri/src/engine/mod.rs")
engine_schema=$(/usr/bin/sqlite3 "$SMOKE/config/edgehill.db" "PRAGMA user_version" 2>/dev/null)
[[ -n "$core_schema" && "$engine_schema" == "$core_schema" ]] ||
  smoke_fail "migrate left schema version '$engine_schema' but src-tauri/src/engine/mod.rs ENGINE_SCHEMA_VERSION is '$core_schema'; update the constant with the pin"
for marker in "Identity server: disabled" "BODY_SYNC_MAX_AGE_DAYS" "peregrineBodyBacklog" "X_MAILER" "----=_Peregrine_" "search ingestLimit must be a non-negative integer" \
    "Foreground deltas flush within" "is already stored" "body fetches for work the client queued" \
    "before the first folder list" "headers first; body prefetch waits" "CALENDAR_CONTACTS_SYNC" \
    "a file of it is missing" "login-rejected"; do
  LC_ALL=C grep -aq -- "$marker" "$OUT/mailsync" || smoke_fail "binary lacks '$marker' (a patch in patches/engine not compiled in?)"
done
log "smoke test passed (clean env, path without 'mailspring', patch strings present)"

# The build rewrites only the files fetch-engine.sh excludes; anything else is a real change.
if [[ "$SOURCE_STATE" == verified* ]] && ! ENGINE_DIR="$ENGINE_DIR" "$ROOT/scripts/fetch-engine.sh" --check; then
  SOURCE_STATE="UNVERIFIED: the tree changed during the build"
fi
STAMP="$(cat "$ENGINE_DIR/.peregrine-engine-stamp" 2>/dev/null || echo "sha=$(git -C "$ENGINE_DIR" rev-parse HEAD) (unstamped)")"
MINOS="$(otool -l "$OUT/mailsync" | awk '/LC_BUILD_VERSION/{f=1} f && $1=="minos"{print $2; exit}')"
{
  echo "engine: Mailspring-Sync"
  echo "$STAMP"
  echo "source: $SOURCE_STATE"
  echo "built: $(date -u +%Y-%m-%dT%H:%M:%SZ) with $(xcodebuild -version | tr '\n' ' ')"
  echo "macOS SDK: $(xcrun --sdk macosx --show-sdk-version) deployment target (LC_BUILD_VERSION minos): ${MINOS:-unknown}"
  echo "config: $ENGINE_CONFIG archs: $(lipo -archs "$OUT/mailsync")"
  echo "size_bytes: $(stat -f %z "$OUT/mailsync")"
  echo "sha256: $(shasum -a 256 "$OUT/mailsync" | cut -d' ' -f1)"
  echo "signature: $(codesign -dv "$OUT/mailsync" 2>&1 | grep -E '^Signature=' | cut -d= -f2)"
} > "$OUT/BUILD-INFO.txt"

log "installed $OUT/mailsync"
cat "$OUT/BUILD-INFO.txt"
file "$OUT/mailsync"
