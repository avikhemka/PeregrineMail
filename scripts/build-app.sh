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
# Sign the whole bundle, engine included (Tauri's bundle has only the linker's signature on the
# main executable, which `codesign --verify` rejects).
#
# Identity: a stable code-signing certificate when this Mac has one, so the app's designated
# requirement ("com.peregrine.app, signed by <you>") is the same for every build and Keychain
# "Always Allow" keeps working across updates. An ad-hoc signature's requirement is the build's
# cdhash, so every new build was a stranger to the Keychain and asked once per item again.
# Choose with PEREGRINE_SIGN_IDENTITY (a name or SHA-1 from `security find-identity -v -p
# codesigning`, or "-" for ad-hoc); default: the first "Apple Development" identity, else ad-hoc.
SIGN_ID="${PEREGRINE_SIGN_IDENTITY:-}"
if [[ -z "$SIGN_ID" ]]; then
  SIGN_ID="$(security find-identity -v -p codesigning 2>/dev/null \
    | sed -nE 's/^ *[0-9]+\) ([0-9A-F]{40}) "Apple Development: .*/\1/p' | tail -1)"
  SIGN_ID="${SIGN_ID:--}"
fi
if [[ "$SIGN_ID" == "-" ]]; then
  SIGN_NAME="ad-hoc"
else
  SIGN_NAME="$(security find-identity -v -p codesigning 2>/dev/null | grep -F "$SIGN_ID" | sed -nE 's/.*"(.*)".*/\1/p' | head -1)"
  SIGN_NAME="${SIGN_NAME:-$SIGN_ID}"
fi
codesign --force --deep --timestamp=none --sign "$SIGN_ID" "$APP" >/dev/null 2>&1 \
  || { echo "[build-app] signing with $SIGN_NAME failed (set PEREGRINE_SIGN_IDENTITY=- for ad-hoc)" >&2; exit 1; }
codesign --verify --deep --strict "$APP" || { echo "[build-app] signature does not verify" >&2; exit 1; }
log "signed ($SIGN_NAME) and verified"
log "designated requirement: $(codesign -dr - "$APP" 2>&1 | sed -n 's/^designated => //p')"

log "done: $APP"
if [[ $INSTALL == 1 ]]; then
  "$ROOT/scripts/install-app.sh"
elif [[ $OPEN == 1 ]]; then
  open "$APP"
fi
exit 0
