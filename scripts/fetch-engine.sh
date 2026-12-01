#!/usr/bin/env bash
#
# fetch-engine.sh - check out the Mailspring-Sync engine (GPLv3, C++) at the
# pinned commit into third_party/ and apply Peregrine's patches on top.
#
# The patches are committed inside the checkout (`git am`, fixed author and
# dates, so the resulting commit is reproducible), one commit per patch, and
# the stamp file records the pin, the sha256 of every patch and that commit.
#
# Idempotent: it does nothing when all of these hold
#   - the stamp matches the pin and the current patches,
#   - HEAD is the commit the stamp recorded, N patch commits above the pin,
#   - `git status --porcelain --untracked-files=no` is empty, apart from the two
#     libetpan files every build rewrites (BUILD_DIRTIED below).
# Otherwise the stamp is deleted first, the checkout is reset to the pin
# (local edits there are discarded), the patches are re-applied and the stamp
# is written again, atomically, only after the last patch applied. An
# interrupted or failed run therefore never leaves a matching stamp behind.
#
# It only manages a directory it created: one it initialised (marker
# .git/peregrine-managed) or one carrying its stamp. It refuses to take over an
# existing non-empty directory or a git checkout it did not create, unless
# FORCE=1 (which then discards everything untracked in that directory).
#
# Usage:
#   scripts/fetch-engine.sh           fetch / repair as needed
#   scripts/fetch-engine.sh --check   only verify; exit 0 if up to date, 1 if not
#
# Environment overrides:
#   ENGINE_SHA   commit to check out          (default: the pin below)
#   ENGINE_REPO  git URL or local path         (default: upstream GitHub)
#   ENGINE_DIR   checkout location             (default: third_party/Mailspring-Sync-build)
#   FORCE=1      take over a directory this script did not create
#
# The engine vendors all its dependencies under Vendor/ (no git submodules at
# this commit); `git submodule update --init --recursive` is still run so a
# future pin that adds submodules keeps working.
set -euo pipefail

# Pin: the Mailspring-Sync commit that the Mailspring 2.0.0 app (Foundry376/Mailspring,
# app/package.json "version": "2.0.0") records as its `mailsync` submodule, i.e. the
# engine the 2.0 client ships and downloads prebuilt from S3. See docs/engine-build.md.
DEFAULT_ENGINE_SHA="beea1dba87d8a8cf82e1d34e06e4f19a75df0b50"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
ENGINE_SHA="${ENGINE_SHA:-$DEFAULT_ENGINE_SHA}"
ENGINE_REPO="${ENGINE_REPO:-https://github.com/Foundry376/Mailspring-Sync.git}"
ENGINE_DIR="${ENGINE_DIR:-$ROOT/third_party/Mailspring-Sync-build}"
PATCH_DIR="$ROOT/patches/engine"
STAMP_NAME=".peregrine-engine-stamp"
STAMP="$ENGINE_DIR/$STAMP_NAME"
MARKER="$ENGINE_DIR/.git/peregrine-managed"
# Tracked files the libetpan "prepare" build phase rewrites on every build; a build
# must not make the checkout look edited.
BUILD_DIRTIED=(
  ':(exclude)Vendor/libetpan/libetpan-config.h.in'
  ':(exclude)Vendor/libetpan/build-windows/libetpan_version.h'
)
# Fixed identity and dates for the patch commits, so HEAD is the same on every machine.
export GIT_AUTHOR_NAME="Peregrine" GIT_AUTHOR_EMAIL="dev@peregrine.invalid"
export GIT_COMMITTER_NAME="Peregrine" GIT_COMMITTER_EMAIL="dev@peregrine.invalid"
export GIT_COMMITTER_DATE="2000-01-01T00:00:00Z"

[[ "$ENGINE_SHA" =~ ^[0-9a-f]{40}$ ]] || { echo "[fetch-engine] ENGINE_SHA must be a full 40-hex commit id" >&2; exit 2; }

CHECK_ONLY=0
case "${1:-}" in
  --check) CHECK_ONLY=1 ;;
  "") ;;
  *) echo "usage: $0 [--check]" >&2; exit 2 ;;
esac

log() { printf '[fetch-engine] %s\n' "$*" >&2; }
g() { git -C "$ENGINE_DIR" "$@"; }

shopt -s nullglob
PATCHES=("$PATCH_DIR"/*.patch)
shopt -u nullglob

# The wanted source state: pinned SHA + content of every patch.
want_stamp() {
  echo "sha=$ENGINE_SHA"
  for p in "${PATCHES[@]+"${PATCHES[@]}"}"; do
    echo "patch=$(basename "$p") $(shasum -a 256 "$p" | cut -d' ' -f1)"
  done
}
WANT_STAMP="$(want_stamp)"

# Prints why the checkout is not up to date; prints nothing (and returns 0) if it is.
why_stale() {
  [[ -d "$ENGINE_DIR/.git" ]] || { echo "no checkout"; return; }
  [[ -f "$STAMP" ]] || { echo "no stamp (never completed, or interrupted)"; return; }
  [[ "$(grep -v '^head=' "$STAMP")" == "$WANT_STAMP" ]] || { echo "pin or patches changed"; return; }
  local head stamped
  head="$(g rev-parse -q --verify HEAD 2>/dev/null || true)"
  stamped="$(sed -n 's/^head=//p' "$STAMP")"
  [[ -n "$head" && "$head" == "$stamped" ]] || { echo "HEAD ${head:0:12} is not the stamped ${stamped:0:12}"; return; }
  [[ "$(g rev-parse -q --verify "HEAD~${#PATCHES[@]}" 2>/dev/null || true)" == "$ENGINE_SHA" ]] ||
    { echo "HEAD is not ${#PATCHES[@]} patch commit(s) above the pin"; return; }
  [[ ! -d "$ENGINE_DIR/.git/rebase-apply" ]] || { echo "a patch apply was interrupted"; return; }
  local dirty
  dirty="$(g status --porcelain --untracked-files=no -- . "${BUILD_DIRTIED[@]}")"
  [[ -z "$dirty" ]] || { echo "working tree differs from pin+patches: $(echo "$dirty" | head -3 | tr '\n' ' ')"; return; }
}

reason="$(why_stale)"
if [[ -z "$reason" ]]; then
  log "up to date: $ENGINE_DIR at ${ENGINE_SHA:0:12} + ${#PATCHES[@]} patch(es) (HEAD $(g rev-parse --short=12 HEAD))"
  exit 0
fi
if [[ $CHECK_ONLY == 1 ]]; then
  log "not up to date: $reason"
  exit 1
fi

# Only manage a directory this script created (or one it stamped before the marker existed).
if [[ -e "$ENGINE_DIR" && ! -d "$ENGINE_DIR" ]]; then
  log "refusing: $ENGINE_DIR exists and is not a directory"; exit 1
fi
if [[ -d "$ENGINE_DIR" && ! -f "$MARKER" && ! -f "$STAMP" ]]; then
  if [[ -n "$(ls -A "$ENGINE_DIR")" && "${FORCE:-0}" != 1 ]]; then
    if [[ -d "$ENGINE_DIR/.git" ]]; then
      log "refusing to take over $ENGINE_DIR: a git checkout this script did not create."
    else
      log "refusing to take over $ENGINE_DIR: a non-empty directory this script did not create."
    fi
    log "Its uncommitted and untracked files would be discarded. Point ENGINE_DIR elsewhere,"
    log "use SKIP_FETCH=1 with build-engine.sh to build it as it is, or set FORCE=1."
    exit 1
  fi
fi

log "updating $ENGINE_DIR: $reason"
# The stamp goes first: from here until the new one is written, the checkout is unstamped.
rm -f "$STAMP" "$STAMP.tmp"

mkdir -p "$ENGINE_DIR"
if [[ ! -d "$ENGINE_DIR/.git" ]]; then
  log "initialising $ENGINE_DIR"
  git init -q "$ENGINE_DIR"
fi
: > "$MARKER"
g remote set-url origin "$ENGINE_REPO" 2>/dev/null || g remote add origin "$ENGINE_REPO"

if ! g cat-file -e "${ENGINE_SHA}^{commit}" 2>/dev/null; then
  log "fetching ${ENGINE_SHA:0:12} from $ENGINE_REPO"
  # GitHub serves any reachable SHA directly; fall back to a full fetch for
  # servers (or local repos) that refuse a bare-SHA want.
  g fetch -q --depth 1 origin "$ENGINE_SHA" 2>/dev/null ||
    g fetch -q origin '+refs/heads/*:refs/remotes/origin/*'
fi

log "checking out ${ENGINE_SHA:0:12} (discarding any local changes in the checkout)"
[[ -d "$ENGINE_DIR/.git/rebase-apply" ]] && { g am --abort >/dev/null 2>&1 || rm -rf "$ENGINE_DIR/.git/rebase-apply"; }
g checkout -q --force --detach "$ENGINE_SHA"
g reset -q --hard "$ENGINE_SHA"
g clean -q -fdx
g submodule -q update --init --recursive

for p in "${PATCHES[@]+"${PATCHES[@]}"}"; do
  log "applying $(basename "$p")"
  # The patch's own Date: is the author date; the committer date is fixed above.
  if ! g -c core.hooksPath=/dev/null am -q --whitespace=nowarn "$p"; then
    g am --abort >/dev/null 2>&1 || true
    log "patch $(basename "$p") does not apply to ${ENGINE_SHA:0:12}; checkout left unstamped"
    exit 1
  fi
done

grep -qx "/$STAMP_NAME*" "$ENGINE_DIR/.git/info/exclude" 2>/dev/null ||
  echo "/$STAMP_NAME*" >> "$ENGINE_DIR/.git/info/exclude"
{ printf '%s\n' "$WANT_STAMP"; echo "head=$(g rev-parse HEAD)"; } > "$STAMP.tmp"
mv -f "$STAMP.tmp" "$STAMP"

reason="$(why_stale)"
[[ -z "$reason" ]] || { log "internal error: fresh checkout fails its own check: $reason"; rm -f "$STAMP"; exit 1; }
log "ready: $ENGINE_DIR at ${ENGINE_SHA:0:12} + ${#PATCHES[@]} patch(es) (HEAD $(g rev-parse --short=12 HEAD))"
