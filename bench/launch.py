#!/usr/bin/env python3
"""Cold launch, memory and idle CPU of the Peregrine app (PRD §8).

    launch.py --app build/.../Peregrine.app [--home build/dev-home] [--runs 3] [--idle 30] [--out app.json]

Each run starts Contents/MacOS/<binary> directly (so stderr is ours) with
PEREGRINE_HOME=<home> PEREGRINE_NO_ENGINE=1 (fixture DB, no engines, see
tools/fixtures/README.md) and measures:

  launch_ms    exec -> the `bench: first threads_page served` log line
               (src-tauri/src/db/commands.rs; the `bootstrap` command logs it too):
               Rust + webview + JS boot + first query.
               Disk cache is warm (no `purge`, it needs root); run 1 is the coldest.
  rows_ms      exec -> `bench: first rows painted` (src/lib/launchMark.ts, forwarded through
               ui_log): the first frame showing real list rows, what the user sees (B4).
               Logged only with PEREGRINE_DEBUG_TIMINGS=1, which this script sets. A run
               whose rows reached the DOM without a frame (window not on screen) logs
               `bench: first rows in DOM, no frame` instead: it is recorded as
               rows_outcome "no_frame" and is not a paint time. The gated median needs a
               real paint in more than half the runs, else it is None (a breach).
  rss_mb       RSS of the app process + the WebKit XPC processes that appeared with it
               (WebContent / Networking / GPU are launchd children, not ours, so they are
               matched by name and by "not running before launch"), 10 s after launch.
  idle_cpu_pct CPU time used by the same processes over `--idle` seconds with no input,
               as % of one core.
Stdlib only.
"""
import argparse
import json
import os
import plistlib
import re
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path

MARK = "bench: first threads_page served"
ROWS = "bench: first rows painted"
ROWS_OTHER = {"bench: first rows in DOM, no frame": "no_frame", "bench: list empty": "empty", "bench: no rows painted": "gave_up"}
WEBKIT = re.compile(r"com\.apple\.WebKit\.(WebContent|Networking|GPU)")


def procs():
    out = subprocess.run(["ps", "-axo", "pid=,ppid=,rss=,time=,comm="], capture_output=True, text=True).stdout
    rows = {}
    for line in out.splitlines():
        parts = line.split(None, 4)
        if len(parts) == 5:
            pid, ppid, rss, cpu, comm = parts
            rows[int(pid)] = (int(ppid), int(rss), cputime(cpu), comm)
    return rows


def cputime(s):
    # [[dd-]hh:]mm:ss.cc
    d = 0
    if "-" in s:
        d, s = s.split("-", 1)
    parts = [float(p) for p in s.split(":")]
    secs = 0.0
    for p in parts:
        secs = secs * 60 + p
    return int(d) * 86400 + secs


def footprint_mb(pid):
    """Physical footprint (what Activity Monitor shows as Memory); None if vmmap can't read it."""
    try:
        out = subprocess.run(["vmmap", "--summary", str(pid)], capture_output=True, text=True, timeout=30).stdout
    except Exception:
        return None
    g = re.search(r"Physical footprint:\s+([\d.]+)([KMG])", out)
    if not g:
        return None
    return float(g.group(1)) * {"K": 1 / 1024, "M": 1, "G": 1024}[g.group(2)]


def tree(rows, root, webkit_new):
    pids = {root}
    changed = True
    while changed:
        changed = False
        for pid, (ppid, *_r) in rows.items():
            if ppid in pids and pid not in pids:
                pids.add(pid)
                changed = True
    pids |= {p for p in webkit_new if p in rows}
    return pids


def one_run(exe, home, idle, settle):
    before = {p for p, r in procs().items() if WEBKIT.search(r[3])}
    env = dict(os.environ, PEREGRINE_HOME=str(home), PEREGRINE_NO_ENGINE="1", PEREGRINE_DEBUG_TIMINGS="1", RUST_LOG=os.environ.get("RUST_LOG", "info"))
    t0 = time.perf_counter()
    p = subprocess.Popen([str(exe)], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True, bufsize=1)
    seen = threading.Event()
    rows_seen = threading.Event()
    when = {}
    log = []

    def reader():
        for line in p.stderr:
            log.append(line.rstrip())
            if MARK in line and not seen.is_set():
                when["t"] = time.perf_counter()
                seen.set()
            if not rows_seen.is_set():
                if ROWS in line:
                    when["rows"] = time.perf_counter()
                    when["rows_outcome"] = "painted"
                    rows_seen.set()
                else:
                    for text, outcome in ROWS_OTHER.items():
                        if text in line:
                            when["rows_outcome"] = outcome
                            rows_seen.set()

    threading.Thread(target=reader, daemon=True).start()
    ok = seen.wait(30)
    launch_ms = round((when["t"] - t0) * 1000, 1) if ok else None
    rows_ok = rows_seen.wait(max(0.1, 30 - (time.perf_counter() - t0)))
    rows_ms = round((when["rows"] - t0) * 1000, 1) if rows_ok and "rows" in when else None
    rows_outcome = when.get("rows_outcome", "missing")
    time.sleep(max(0, settle - (time.perf_counter() - t0)))
    rows = procs()
    webkit_new = {q for q, r in rows.items() if WEBKIT.search(r[3]) and q not in before}
    pids = tree(rows, p.pid, webkit_new)
    rss = {rows[q][3].rsplit("/", 1)[-1]: 0 for q in pids}
    for q in pids:
        rss[rows[q][3].rsplit("/", 1)[-1]] += rows[q][1]
    rss_mb = round(sum(rows[q][1] for q in pids) / 1024, 1)
    fps = {q: footprint_mb(q) for q in pids}
    footprint = round(sum(v for v in fps.values() if v), 1) if any(fps.values()) else None
    rows = procs()
    cpu0 = sum(rows[q][2] for q in pids if q in rows)
    w0 = time.perf_counter()
    samples = []
    # sample every 5 s so a periodic wake-up shows as a spike, not just an average
    while time.perf_counter() - w0 < idle:
        time.sleep(min(5, idle - (time.perf_counter() - w0)))
        r = procs()
        samples.append(round(sum(r[q][2] for q in pids if q in r), 3))
    rows2 = procs()
    cpu1 = sum(rows2[q][2] for q in pids if q in rows2)
    idle_pct = round(100 * (cpu1 - cpu0) / (time.perf_counter() - w0), 2)
    rss_after_idle = round(sum(rows2[q][1] for q in pids if q in rows2) / 1024, 1)
    p.send_signal(signal.SIGTERM)
    try:
        p.wait(5)
    except subprocess.TimeoutExpired:
        p.kill()
    return {
        "launch_ms": launch_ms,
        "rows_ms": rows_ms,
        "rows_outcome": rows_outcome,
        "rss_mb": rss_mb,
        "rss_mb_after_idle": rss_after_idle,
        "rss_by_process_kb": rss,
        "footprint_mb": footprint,
        "footprint_by_pid_mb": {str(q): (round(v, 1) if v else None) for q, v in fps.items()},
        "idle_cpu_pct": idle_pct,
        "idle_cpu_cumulative_s": samples,
        "processes": len(pids),
        "log_tail": log[-8:] if not ok else [],
    }


def painted_median(runs):
    """Median exec -> rows painted over the runs that really painted; None unless more than
    half of all runs did (a run with no frame, an empty list or no rows is not a paint)."""
    rm = sorted(x["rows_ms"] for x in runs if x.get("rows_outcome") == "painted" and x["rows_ms"] is not None)
    if not runs or len(rm) * 2 <= len(runs):
        return None
    return rm[len(rm) // 2]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--app", required=True)
    ap.add_argument("--home", default="build/dev-home")
    ap.add_argument("--runs", type=int, default=3)
    ap.add_argument("--idle", type=float, default=30)
    ap.add_argument("--settle", type=float, default=10)
    ap.add_argument("--out", default="bench/results/app-latest.json")
    a = ap.parse_args()
    app = Path(a.app)
    info = plistlib.loads((app / "Contents/Info.plist").read_bytes())
    exe = app / "Contents/MacOS" / info["CFBundleExecutable"]
    home = Path(a.home).resolve()
    if not (home / "engine/edgehill.db").exists():
        sys.exit(f"{home}/engine/edgehill.db missing (see tools/fixtures/README.md)")
    runs = []
    for i in range(a.runs):
        r = one_run(exe, home, a.idle if i == 0 else min(a.idle, 10), a.settle)
        print(f"app run {i + 1}: launch {r['launch_ms']} ms, rows {r['rows_ms']} ms ({r['rows_outcome']}), rss {r['rss_mb']} MB, footprint {r['footprint_mb']} MB ({r['processes']} procs), idle cpu {r['idle_cpu_pct']} %", file=sys.stderr)
        runs.append(r)
        time.sleep(1)
    lm = sorted(x["launch_ms"] for x in runs if x["launch_ms"] is not None)
    rows_median = painted_median(runs)
    first = runs[0]
    metrics = {
        "app.cold_launch_ms": {"value": first["launch_ms"], "note": "run 1 (coldest available without purge)"},
        "app.launch_ms_median": {"value": lm[len(lm) // 2] if lm else None, "runs": [x["launch_ms"] for x in runs]},
        "app.launch_to_rows_ms": {"value": rows_median, "runs": [x["rows_ms"] for x in runs], "outcomes": [x["rows_outcome"] for x in runs], "note": "exec -> first frame painted with real list rows (median of painted runs; None unless more than half the runs painted)"},
        "app.cold_launch_to_rows_ms": {"value": first["rows_ms"], "outcome": first["rows_outcome"], "note": "run 1 (coldest available without purge); report only"},
        "app.rss_mb": {"value": max(x["rss_mb"] for x in runs), "by_process_kb": first["rss_by_process_kb"], "note": "10 s after launch, app + its WebKit processes, two fixture accounts, no engines; report only (counts the clean mmap of the DB)"},
        "app.footprint_mb": {"value": max((x["footprint_mb"] or 0) for x in runs) or None, "note": "physical footprint (Activity Monitor 'Memory'), the memory gate; RSS also counts the clean, reclaimable mmap of edgehill.db (PRAGMA mmap_size=256 MB per connection)"},
        "app.idle_cpu_pct": {"value": first["idle_cpu_pct"], "window_s": a.idle, "cumulative_cpu_s": first["idle_cpu_cumulative_s"]},
    }
    out = {"metrics": metrics, "env": {"app": str(app), "home": str(home), "engines": "disabled (PEREGRINE_NO_ENGINE=1)"}, "runs": runs}
    Path(a.out).parent.mkdir(parents=True, exist_ok=True)
    Path(a.out).write_text(json.dumps(out, indent=2))
    print(f"app: wrote {a.out}", file=sys.stderr)


if __name__ == "__main__":
    main()
