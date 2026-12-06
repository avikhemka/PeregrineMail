#!/usr/bin/env bash
# Performance budget gate (PRD §4.5 "Performance budgets are tests", §8 budgets).
#
#   scripts/bench.sh                 Rust core-query budgets on the 100k fixture (CI gate)
#   scripts/bench.sh --ui            + headless end-to-end UI run (bench/ui/run.mjs)
#   scripts/bench.sh --app           + cold launch / RSS / idle CPU of the .app (scripts/bench-launch.sh)
#   scripts/bench.sh --all           all three
#   scripts/bench.sh --snapshot      measure `git HEAD` (exported to build/bench-src), not the
#                                    working tree: use while other work is mid-edit
#   scripts/bench.sh --no-gate       report only, exit 0 on breach
#
# Budgets: bench/budgets.json. Result: bench/results/latest.json (+ rust/ui/app-latest.json).
# Logs: build/bench-logs/. Exit 1 on any breach. Docs: docs/m1-design.md, "Performance".
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
# python resolved before the PATH tweak below (a broken Homebrew python3 can shadow it)
PY="${PYTHON:-$(command -v python3)}"
export PATH="/opt/homebrew/opt/rustup/bin:/opt/homebrew/bin:$HOME/.cargo/bin:$PATH"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$ROOT/build/target-bench}"

RUST=1 UI=0 APP=0 SNAPSHOT=0 GATE=1
for a in "$@"; do
  case "$a" in
    --ui) UI=1 ;;
    --app) APP=1 ;;
    --all) UI=1; APP=1 ;;
    --ui-only) RUST=0; UI=1 ;;
    --app-only) RUST=0; APP=1 ;;
    --snapshot) SNAPSHOT=1 ;;
    --no-gate) GATE=0 ;;
    -h|--help) sed -n '2,14p' "$0"; exit 0 ;;
    *) echo "unknown option $a" >&2; exit 2 ;;
  esac
done

LOGS="$ROOT/build/bench-logs"
RES="$ROOT/bench/results"
mkdir -p "$LOGS" "$RES"

# ── sources: working tree, or a clean export of HEAD ─────────────────────
SRC="$ROOT"
if [[ $SNAPSHOT == 1 ]]; then
  SRC="$ROOT/build/bench-src"
  head="$(git rev-parse HEAD)"
  if [[ "$(cat "$SRC/.bench-head" 2>/dev/null)" != "$head" ]]; then
    echo "bench: exporting HEAD ${head:0:7} to $SRC"
    rm -rf "$SRC" && mkdir -p "$SRC"
    git archive HEAD | tar -x -C "$SRC"
    echo "$head" > "$SRC/.bench-head"
  fi
  ln -sfn "$ROOT/node_modules" "$SRC/node_modules"
fi
export BENCH_SRC_ROOT="$SRC"

# ── fixture: 100k threads / ~200k messages, cached by generator hash ─────
FIX="$ROOT/build/fixtures/edgehill.db"
STAMP="$FIX.stamp"
want="$(cat "$SRC/tools/fixtures/gen_mailbox.py" "$SRC/tests/fixtures/engine/schema.sql" | shasum -a 256 | cut -c1-16)"
if [[ ! -f "$FIX" ]] || { [[ -f "$STAMP" ]] && [[ "$(cat "$STAMP")" != "$want" ]]; }; then
  echo "bench: generating 100k fixture (~40 s)"
  mkdir -p "$(dirname "$FIX")"
  "$PY" "$SRC/tools/fixtures/gen_mailbox.py" --out "$FIX.tmp"
  mv "$FIX.tmp" "$FIX"
fi
[[ -f "$STAMP" ]] || echo "$want" > "$STAMP" # an existing unstamped fixture is trusted once
export PEREGRINE_FIXTURE_DB="$FIX" PEREGRINE_BENCH_DB="$FIX"

args=()

# ── Rust core-query timings (release) ────────────────────────────────────
if [[ $RUST == 1 ]]; then
  echo "bench: rust timing tests (release, $CARGO_TARGET_DIR)"
  set +e
  cargo test --release --lib --manifest-path "$SRC/src-tauri/Cargo.toml" -- \
    --ignored --nocapture --test-threads=1 --exact \
    db::tests::timing_100k db::tests::timing_thread_get_heavy search::eval_tests::timing_100k splits::tests::timing_100k \
    compose::tests::contacts_search_timing compose::recency::tests::build_timing_100k compose::tests::draft_create_timing \
    ai::voice::tests::timing_100k ai::tests::rewrite_prepare_timing ai::tests::thread_extras_open_timing reading::trust::tests::timing_100k reading::export::tests::timing_materialize \
    appdb::ai_usage::tests::spend_timing ai::lang::tests::timing_bench \
    engine::sup_tests::timing_engine ai::reply::bench::timing_reply \
    db::bulk::tests::timing_100k focus::tests::timing_100k appdb::activity::tests::timing insights::tests::timing_100k snooze::tests::remind_tests::timing_remind_2000 \
    > "$LOGS/rust.log" 2>&1
  rc=$?
  set -e
  if [[ $rc != 0 ]] && ! grep -q "test result:" "$LOGS/rust.log"; then
    tail -30 "$LOGS/rust.log" >&2
    echo "bench: rust timing tests did not build/run (exit $rc), see $LOGS/rust.log" >&2
    exit 1
  fi
  "$PY" "$ROOT/bench/gate.py" parse-rust "$LOGS/rust.log" "$RES/rust-latest.json"
  args+=(--rust "$RES/rust-latest.json")
fi

# ── headless UI end-to-end ───────────────────────────────────────────────
if [[ $UI == 1 ]]; then
  echo "bench: UI end-to-end (headless Chromium, mock at 100k threads)"
  if [[ ! -d "$ROOT/bench/ui/node_modules/playwright-core" ]]; then
    (cd "$ROOT/bench/ui" && pnpm install --ignore-workspace --frozen-lockfile 2>/dev/null || pnpm install --ignore-workspace)
  fi
  node "$ROOT/bench/ui/run.mjs" --out "$RES/ui-latest.json" 2> >(tee "$LOGS/ui.log" >&2)
  args+=(--ui "$RES/ui-latest.json")
fi

# ── app: cold launch, RSS, idle CPU ──────────────────────────────────────
if [[ $APP == 1 ]]; then
  "$ROOT/scripts/bench-launch.sh" --out "$RES/app-latest.json"
  args+=(--app "$RES/app-latest.json")
fi

set +e
"$PY" "$ROOT/bench/gate.py" check "${args[@]}" --out "$RES/latest.json"
rc=$?
set -e
[[ $GATE == 0 ]] && exit 0
exit $rc
