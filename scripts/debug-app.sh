#!/usr/bin/env bash
# Run Peregrine with debug logging, writing everything to one log file.
#
#   scripts/debug-app.sh          # the built app (build/app/Peregrine.app; run build-app.sh first)
#   scripts/debug-app.sh --dev    # `pnpm tauri dev` instead (also gives webview devtools: Cmd+Opt+I)
#
# The log gets the core (debug), the engine's stderr and change stream (scrubbed of
# tokens by the core), and the UI's errors and warnings (target `ui`, via
# src/lib/logForward.ts), plus (B10, PEREGRINE_DEBUG_TIMINGS=1) `timing:` lines: keypress ->
# paint and thread open, measured in the release WKWebView (src/lib/timings.ts):
#   grep 'timing:' ~/Library/Logs/Peregrine/latest.log
# It goes to ~/Library/Logs/Peregrine/debug-<time>.log, with latest.log pointing at the
# newest. Override the filter with RUST_LOG.
# The engine's own log files stay in <support dir>/engine.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
MODE=app
for arg in "$@"; do
  case "$arg" in
    --dev) MODE=dev ;;
    -h|--help) sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

LOG_DIR="$HOME/Library/Logs/Peregrine"
mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/debug-$(date +%Y%m%d-%H%M%S).log"
: > "$LOG"
ln -sf "$LOG" "$LOG_DIR/latest.log"

export RUST_LOG="${RUST_LOG:-info,peregrine_lib=debug,peregrine=debug,ui=debug}"
# B10: the UI logs keypress -> paint and thread-open timings (`timing:` lines, target ui).
export PEREGRINE_DEBUG_TIMINGS="${PEREGRINE_DEBUG_TIMINGS:-1}"
export RUST_BACKTRACE=1
SUPPORT="${PEREGRINE_HOME:-$HOME/Library/Application Support/Peregrine}"

if pgrep -qf "Peregrine.app/Contents/MacOS/peregrine"; then
  echo "Peregrine is already running. Quit it first (Cmd+Q, or the tray icon -> Quit)." >&2
  exit 1
fi

{
  echo "# Peregrine debug session $(date '+%Y-%m-%d %H:%M:%S')"
  echo "# mode=$MODE RUST_LOG=$RUST_LOG"
  echo "# git $(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null || echo '?')"
  echo "# engine logs: $SUPPORT/engine"
} | tee -a "$LOG"
echo "Logging to $LOG (also $LOG_DIR/latest.log). Ctrl+C here quits the app."

if [[ "$MODE" == app ]]; then
  BIN="$ROOT/build/app/Peregrine.app/Contents/MacOS/peregrine"
  if [[ ! -x "$BIN" ]]; then
    echo "No built app at $BIN. Run scripts/build-app.sh first, or use --dev." >&2
    exit 1
  fi
  "$BIN" 2>&1 | tee -a "$LOG"
else
  PNPM="$(command -v pnpm || echo "$HOME/Library/pnpm/pnpm")"
  cd "$ROOT"
  "$PNPM" tauri dev 2>&1 | tee -a "$LOG"
fi
