#!/usr/bin/env bash
# Cold launch, RSS and idle CPU of the release .app against build/dev-home (fixture DB,
# PEREGRINE_NO_ENGINE=1). Budgets (bench/budgets.json): launch 1.5 s, rows on screen 0.8 s,
# footprint 300 MB, idle CPU ~0.
#
#   scripts/bench-launch.sh [--build] [--app PATH] [--runs N] [--idle SECONDS] [--out FILE]
#
# --build (or no bundle yet) runs `tauri build --bundles app` from $BENCH_SRC_ROOT (default:
# the repo; scripts/bench.sh --snapshot sets it to the HEAD export) into $CARGO_TARGET_DIR.
# The launch markers are the `bench: first threads_page served` log line
# (src-tauri/src/db/commands.rs, also logged by `bootstrap`) and `bench: first rows painted`
# (src/lib/launchMark.ts, B4: app.launch_to_rows_ms). Memory is gated on footprint; RSS is
# report only. Note: the app window opens on screen while it runs.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# python resolved before the PATH tweak below (a broken Homebrew python3 can shadow it)
PY="${PYTHON:-$(command -v python3)}"
export PATH="/opt/homebrew/opt/rustup/bin:/opt/homebrew/bin:$HOME/.cargo/bin:$PATH"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$ROOT/build/target-bench}"
SRC="${BENCH_SRC_ROOT:-$ROOT}"
APP="$CARGO_TARGET_DIR/release/bundle/macos/Peregrine.app"
BUILD=0 RUNS=3 IDLE=30 OUT="$ROOT/bench/results/app-latest.json"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --build) BUILD=1 ;;
    --app) APP="$2"; shift ;;
    --runs) RUNS="$2"; shift ;;
    --idle) IDLE="$2"; shift ;;
    --out) OUT="$2"; shift ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
  shift
done

mkdir -p "$ROOT/build/bench-logs" "$(dirname "$OUT")"
if [[ $BUILD == 1 || ! -d "$APP" ]]; then
  if ! grep -q "first threads_page served" "$SRC/src-tauri/src/db/commands.rs"; then
    # Sources predating the marker (a HEAD export): add the same hook to the export only.
    "$PY" - "$SRC/src-tauri/src/db/commands.rs" <<'PYEOF'
import re, sys
p = sys.argv[1]; s = open(p).read()
s, n = re.subn(
    r"(pub async fn threads_page\([^)]*\) -> CmdResult<ThreadPage> \{\n(?:.*\n)*?)(    blocking\(&state\.db, move \|db\| db\.threads_page\(&view, offset, limit, &me\)\)\.await)\n\}",
    r'\1    let page = \2;\n    static FIRST_PAGE: std::sync::Once = std::sync::Once::new();\n    FIRST_PAGE.call_once(|| log::info!("bench: first threads_page served"));\n    page\n}',
    s, count=1)
if not n:
    sys.exit("bench-launch: could not add the launch marker to threads_page")
open(p, "w").write(s)
PYEOF
  fi
  echo "bench-launch: building release .app from $SRC (several minutes on a cold target dir)"
  # vite build only (no tsc): the gate measures, typecheck is its own CI step.
  (cd "$SRC" && "$ROOT/node_modules/.bin/tauri" build --bundles app \
      -c '{"build":{"beforeBuildCommand":"node_modules/.bin/vite build"}}') \
    > "$ROOT/build/bench-logs/app-build.log" 2>&1 \
    || { tail -30 "$ROOT/build/bench-logs/app-build.log" >&2; exit 1; }
fi

HOME_DIR="$ROOT/build/dev-home"
FIX="$ROOT/build/fixtures/edgehill.db"
mkdir -p "$HOME_DIR/engine"
if [[ ! -f "$HOME_DIR/engine/edgehill.db" || "$FIX" -nt "$HOME_DIR/engine/edgehill.db" ]]; then
  cp "$FIX" "$HOME_DIR/engine/edgehill.db"
fi
if [[ ! -f "$HOME_DIR/accounts.json" ]]; then
  # the two fixture accounts (tools/fixtures/README.md)
  cat > "$HOME_DIR/accounts.json" <<'EOF'
{"version":1,"accounts":[
 {"id":"g7f3a9c1","provider":"google","email":"alex@acme-workspace.test","displayName":"Alex (Workspace)","color":"account-1","graphSend":false},
 {"id":"m2e8b4d6","provider":"microsoft","email":"alex.rivera@contoso-corp.test","displayName":"Alex (M365)","color":"account-2","graphSend":true}
]}
EOF
fi

"$PY" "$ROOT/bench/launch.py" --app "$APP" --home "$HOME_DIR" --runs "$RUNS" --idle "$IDLE" --out "$OUT"
