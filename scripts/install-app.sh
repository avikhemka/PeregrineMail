#!/usr/bin/env bash
# Install the latest build into /Applications:
#   1. quit Peregrine (a normal quit, so drafts and pending actions are saved),
#   2. delete the previous /Applications/Peregrine.app,
#   3. copy build/app/Peregrine.app there,
#   4. open the installed copy again (--no-open to skip).
# The build stays in build/app as well. Run after scripts/build-app.sh, or use
# scripts/build-app.sh --install.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$ROOT/build/app/Peregrine.app"
DEST="/Applications/Peregrine.app"
OPEN=1
for arg in "$@"; do
  case "$arg" in
    --no-open) OPEN=0 ;;
    -h|--help) sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

say() { echo "[install-app] $*"; }
[[ -d "$SRC" ]] || { echo "No build at $SRC. Run scripts/build-app.sh first." >&2; exit 1; }
VERSION="$(/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$SRC/Contents/Info.plist")"

# Every running Peregrine, wherever it was started from (build/app or /Applications).
running() { pgrep -f "Peregrine.app/Contents/MacOS/peregrine" || true; }

if [[ -n "$(running)" ]]; then
  say "quitting Peregrine"
  osascript -e 'tell application id "com.peregrine.app" to quit' >/dev/null 2>&1 || true
  for _ in $(seq 1 75); do [[ -z "$(running)" ]] && break; sleep 0.2; done
  if [[ -n "$(running)" ]]; then
    say "still running after 15 s; sending SIGTERM"
    pkill -TERM -f "Peregrine.app/Contents/MacOS/peregrine" || true
    for _ in $(seq 1 50); do [[ -z "$(running)" ]] && break; sleep 0.2; done
  fi
  [[ -z "$(running)" ]] || { echo "Peregrine did not quit; not installing." >&2; exit 1; }
fi
# Engines are children of the app and stop with it; wait for any stragglers.
for _ in $(seq 1 50); do pgrep -f "Peregrine.app/Contents/Resources/engine/mailsync" >/dev/null || break; sleep 0.2; done

if [[ -e "$DEST" ]]; then
  OLD="$(/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$DEST/Contents/Info.plist" 2>/dev/null || echo '?')"
  say "removing previous $DEST ($OLD)"
  rm -rf "$DEST"
fi
say "copying $VERSION to $DEST"
ditto "$SRC" "$DEST"
codesign --verify --deep --strict "$DEST"

GOT="$(/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$DEST/Contents/Info.plist")"
[[ "$GOT" == "$VERSION" ]] || { echo "Installed version $GOT != built $VERSION" >&2; exit 1; }
say "installed Peregrine $GOT in /Applications (also in build/app)"

if [[ $OPEN == 1 ]]; then
  open "$DEST"
  say "opened $DEST"
fi
