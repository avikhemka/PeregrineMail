#!/usr/bin/env bash
# Build a release Peregrine.app with the mail engine inside it.
#
#   scripts/build-app.sh            # build (engine first if missing or stale), then the app
#   scripts/build-app.sh --open     # ... and open it
#   scripts/build-app.sh --install  # ... then quit Peregrine, replace /Applications/Peregrine.app
#                                   # with this build and open it (scripts/install-app.sh)
#
# The engine (build/engine/mailsync + icu-tzdata) is copied to
# Peregrine.app/Contents/Resources/engine/, where release builds look for it
# (src-tauri/src/paths.rs engine_binary). The overlay src-tauri/tauri.engine.json adds
# those resources; the base tauri.conf.json stays engine-free so `pnpm tauri dev` and CI
# work without an engine build.
#
# Output: build/app/Peregrine.app (ad-hoc signed; runs on this Mac without Gatekeeper
# prompts because it is built locally, not downloaded).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
OPEN=0
INSTALL=0
for a in "$@"; do
  case "$a" in
    --open) OPEN=1 ;;
    --install) INSTALL=1 ;;
    -h|--help) sed -n '2,17p' "$0"; exit 0 ;;
    *) echo "unknown option $a" >&2; exit 2 ;;
  esac
done

log() { echo "[build-app] $*"; }
export PATH="/opt/homebrew/opt/rustup/bin:/opt/homebrew/bin:$HOME/Library/pnpm:$PATH"
PNPM="$(command -v pnpm || echo "$HOME/Library/pnpm/pnpm")"

# 1. Engine: build-engine.sh re-fetches and rebuilds when the pin or a patch changed and is
#    a quick no-op otherwise.
log "engine"
scripts/build-engine.sh
[[ -x build/engine/mailsync && -d build/engine/icu-tzdata ]] || { echo "[build-app] engine build missing" >&2; exit 1; }

# 2. App (release), with the engine as a bundle resource.
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$ROOT/build/target-app}"
log "installing UI dependencies"
"$PNPM" install --frozen-lockfile >/dev/null
log "tauri build (release)"
"$PNPM" tauri build --bundles app --config src-tauri/tauri.engine.json

APP_SRC="$CARGO_TARGET_DIR/release/bundle/macos/Peregrine.app"
[[ -d "$APP_SRC" ]] || { echo "[build-app] no bundle at $APP_SRC" >&2; exit 1; }

# 3. Copy to a stable place and check the engine is inside and runs from there.
mkdir -p build/app
rm -rf build/app/Peregrine.app
cp -R "$APP_SRC" build/app/Peregrine.app
APP="$ROOT/build/app/Peregrine.app"
ENGINE="$APP/Contents/Resources/engine/mailsync"
[[ -x "$ENGINE" ]] || { echo "[build-app] engine not executable inside the app: $ENGINE" >&2; exit 1; }
[[ -d "$APP/Contents/Resources/engine/icu-tzdata" ]] || { echo "[build-app] icu-tzdata missing from the app" >&2; exit 1; }
SMOKE="$(mktemp -d "${TMPDIR:-/tmp}/peregrine-app-smoke.XXXXXX")"
trap 'rm -rf "$SMOKE"' EXIT
env -i PATH=/usr/bin:/bin CONFIG_DIR_PATH="$SMOKE" IDENTITY_SERVER=disabled \
  ICU_TIMEZONE_FILES_DIR="$APP/Contents/Resources/engine/icu-tzdata" \
  "$ENGINE" --mode migrate >"$SMOKE/out.txt" 2>&1 || true
grep -q '"error":null' "$SMOKE/out.txt" || { cat "$SMOKE/out.txt" >&2; echo "[build-app] bundled engine failed --mode migrate" >&2; exit 1; }
# The bundle Tauri makes carries only the linker's ad-hoc signature on the main executable
# (no sealed resources), which `codesign --verify` rejects. Ad-hoc sign the whole bundle,
# engine included, so it verifies and opens cleanly on this Mac.
codesign --force --deep --sign - "$APP" >/dev/null 2>&1 || { echo "[build-app] ad-hoc signing failed" >&2; exit 1; }
codesign --verify --deep --strict "$APP" || { echo "[build-app] signature does not verify" >&2; exit 1; }
log "signed (ad-hoc) and verified"

log "done: $APP"
if [[ $INSTALL == 1 ]]; then
  "$ROOT/scripts/install-app.sh"
elif [[ $OPEN == 1 ]]; then
  open "$APP"
fi
exit 0
