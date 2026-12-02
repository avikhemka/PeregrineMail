#!/usr/bin/env python3
"""Performance budget gate (PRD §4.5: budgets are tests).

    gate.py parse-rust LOG OUT.json       # timing-test stdout -> metrics JSON
    gate.py check [--rust R.json] [--ui U.json] [--app A.json] [--out latest.json]

`check` compares every metric named in bench/budgets.json that is present in the inputs,
prints a table, writes the merged result, and exits 1 if any budget is breached.
A budgeted metric whose input file was given but which is missing from it is a breach
too (a renamed or deleted timing line must not silently pass the gate).
Stdlib only.
"""
import json
import re
import sys
import time
import platform
import subprocess
from pathlib import Path

HERE = Path(__file__).resolve().parent

# ── parsing the Rust timing tests ──────────────────────────────────────────

NUM = r"([\d.]+)"
DUR = r"([\d.]+)(ns|µs|us|ms|s)\b"
UNIT = {"ns": 1e-6, "µs": 1e-3, "us": 1e-3, "ms": 1.0, "s": 1e3}


def dur(v, u):
    return float(v) * UNIT[u]


def slug(s):
    return re.sub(r"[^a-z0-9]+", "_", s.lower()).strip("_")


def parse_rust(text):
    m = {}
    warm_p95, cold_p95, warm_p50, cold_p50 = [], [], [], []
    first_touch = []
    batch = {"refresh": [], "unchanged": [], "build": [], "full": []}
    for line in text.splitlines():
        line = re.sub(r"^test \S+ \.\.\. ", "", line.rstrip())  # --nocapture puts the first line after the test name
        # db B1/B3: "snapshot_build inbox  p50 ..", "pages_batch inbox refresh 4x100  p50 ..",
        # "pages_batch inbox unchanged  p50 .."
        g = re.match(r"^(snapshot_build|pages_batch) (.*?)\s+p50\s+" + NUM + r" ms\s+p95\s+" + NUM + r" ms", line)
        if g:
            kind, rest, p50, p95 = g.group(1), g.group(2).strip(), float(g.group(3)), float(g.group(4))
            if kind == "snapshot_build" and rest.endswith("(pre-B1 cold path)"):
                batch["full"].append((p50, p95))
            elif kind == "snapshot_build":
                m[f"db.snapshot_build.{slug(rest)}"] = {"p50": p50, "p95": p95}
                batch["build"].append((p50, p95))
            else:
                what = "unchanged" if rest.endswith("unchanged") else "refresh"
                m[f"db.threads_pages.{slug(rest)}"] = {"p50": p50, "p95": p95}
                batch[what].append((p50, p95))
            continue
        # db: "threads_page inbox off=0 (snapshot rebuild) [31234]   p50 x ms   p95 y ms   (n=10)"
        g = re.match(r"^(threads_page|mailboxes_list|thread_get)(.*?)\s+p50\s+" + NUM + r" ms\s+p95\s+" + NUM + r" ms", line)
        if g:
            kind, rest, p50, p95 = g.group(1), g.group(2), float(g.group(3)), float(g.group(4))
            if kind == "threads_page":
                view = re.match(r"\s*(.*?) off=(\d+)", rest)
                name, off = view.group(1), view.group(2)
                cold = "snapshot rebuild" in rest or "(cold" in rest
                key = f"db.threads_page.{slug(name)}.{'cold' if cold else 'off' + off}"
                (cold_p95 if cold else warm_p95).append(p95)
                if cold:
                    mx = re.search(r"max\s+" + NUM + " ms", line)
                    first_touch.append(float(mx.group(1)) if mx else p95)
                (cold_p50 if cold else warm_p50).append(p50)
            else:
                key = f"db.{kind}"
            m[key] = {"p50": p50, "p95": p95}
            continue
        # bulk (db/bulk.rs): "bulk_select inbox [31130 rows]  p50 x ms  p95 y ms", "ipc select_all bytes N"
        g = re.match(r"^bulk_(select|expand) (\w+) \[(\d+) rows\]\s+p50 " + NUM + r" ms\s+p95 " + NUM + " ms", line)
        if g:
            m[f"db.bulk_{g.group(1)}.{g.group(2)}"] = {"p50": float(g.group(4)), "p95": float(g.group(5)), "rows": int(g.group(3))}
            continue
        g = re.match(r"^ipc select_all bytes (\d+)", line)
        if g:
            m["ipc.select_all_bytes"] = {"value": int(g.group(1))}
            continue
        # search
        g = re.match(r"^(.*?)\s{2,}p50\s+" + NUM + r" ms\s+p95\s+" + NUM + r" ms(?:\s+max\s+" + NUM + r" ms)?", line)
        if g:
            label, p50, p95 = g.group(1).strip(), float(g.group(2)), float(g.group(3))
            mx = float(g.group(4)) if g.group(4) else None
            key = {
                "base + FTS map build (100k threads)": "search.first_build",
                "base rebuild after a commit (FTS map kept)": "search.base_rebuild",
                "ALL keystrokes (warm base)": "search.keystroke",
                "first keystroke (FTS map + base build)": "search.first_keystroke",
                "keystroke after a commit": "search.keystroke_after_commit",
                "keystroke after a commit, inline rebuild": "search.keystroke_after_commit_inline",
                "page of current query (cached hits)": "search.page_cached",
                "voice samples (draft)": "ai.voice_samples",
                "voice samples (few sent threads)": "ai.voice_samples_few_sent",
            }.get(label)
            if key is None and label.startswith("typing "):
                key = "search.typing." + slug(label[7:])
            if key:
                m[key] = {"p50": p50, "p95": p95, **({"max": mx} if mx is not None else {})}
            continue
        # generic: "BENCH <metric> p50 x ms p95 y ms max z ms" (engine supervisor timings)
        g = re.match(r"^BENCH (\S+) p50 " + NUM + r" ms p95 " + NUM + r" ms max " + NUM + r" ms", line)
        if g:
            m[g.group(1)] = {"p50": float(g.group(2)), "p95": float(g.group(3)), "max": float(g.group(4))}
            continue
        # splits
        g = re.match(r"^cold: " + NUM + r" ms total \(refresh " + NUM + r", evaluate " + NUM + r"\) for (\d+) inbox", line)
        if g:
            m["splits.cold"] = {"value": float(g.group(1)), "refresh": float(g.group(2)), "evaluate": float(g.group(3)), "inbox": int(g.group(4))}
            continue
        g = re.match(r"^cold features, warm page cache: " + NUM + " ms", line)
        if g:
            m["splits.cold_warm_cache"] = {"value": float(g.group(1))}
            continue
        g = re.match(r"^warm \(new data_version.*median " + NUM + r" ms.*; max " + NUM, line)
        if g:
            m["splits.recompute"] = {"p50": float(g.group(1)), "max": float(g.group(2))}
            continue
        g = re.match(r"^split first page from the inbox head: median " + NUM + r" ms; max " + NUM, line)
        if g:
            m["splits.first_page"] = {"p50": float(g.group(1)), "max": float(g.group(2))}
            continue
        g = re.match(r"^split first page end to end: median " + NUM + r" ms; p95 " + NUM + r" ms; max " + NUM + r" \((\d+) samples, (\d+) via full", line)
        if g:
            m["splits.first_page_any"] = {"p50": float(g.group(1)), "p95": float(g.group(2)), "max": float(g.group(3)), "samples": int(g.group(4)), "fallback": int(g.group(5))}
            continue
        g = re.match(r"^rule edit recompute: median " + NUM + " ms", line)
        if g:
            m["splits.rule_edit"] = {"p50": float(g.group(1))}
            continue
        g = re.match(r"^preview mailingList: \d+ matches, " + NUM + " ms", line)
        if g:
            m["splits.preview"] = {"value": float(g.group(1))}
            continue
        g = re.match(r"^launch warm-up: " + NUM + r" ms .*first page after it: inbox " + NUM + r" ms, split " + NUM + " ms", line)
        if g:
            m["db.launch_warm"] = {"value": float(g.group(1))}
            m["db.first_page_after_warm"] = {"max": max(float(g.group(2)), float(g.group(3))), "inbox": float(g.group(2)), "split": float(g.group(3))}
            continue
        g = re.match(r"^launch with persisted cache: " + NUM + " ms", line)
        if g:
            m["splits.launch_cached"] = {"value": float(g.group(1))}
            continue
        g = re.match(r"^\s*page (\S+)\s+\[(.*)\] ms", line)
        if g:
            vals = [float(x) for x in re.findall(r'"([\d.]+)"', g.group(2))]
            m[f"splits.page.{slug(g.group(1))}"] = {"max": max(vals)}
            continue
        # contacts (Duration Debug formatting)
        g = re.match(r"^overall p50 " + DUR + " p95 " + DUR + " max " + DUR, line)
        if g:
            m["compose.contacts_search"] = {"p50": round(dur(g.group(1), g.group(2)), 3), "p95": round(dur(g.group(3), g.group(4)), 3), "max": round(dur(g.group(5), g.group(6)), 3)}
            continue
        g = re.match(r"^ai_spend 100k rows: p50 " + DUR + " p95 " + DUR, line)
        if g:
            m["ai.spend"] = {"p50": round(dur(g.group(1), g.group(2)), 3), "p95": round(dur(g.group(3), g.group(4)), 3)}
            continue
        g = re.match(r"^draft_create (.*?): p50 " + DUR + " max " + DUR, line)
        if g:
            m["compose.draft_create." + slug(g.group(1).split("(")[0])] = {"p50": round(dur(g.group(2), g.group(3)), 3), "max": round(dur(g.group(4), g.group(5)), 3)}
            continue
    if warm_p95:
        m["db.threads_page.warm"] = {"p50": max(warm_p50), "p95": max(warm_p95), "note": "worst view/offset"}
    if cold_p95:
        # p50 of the 10 cold samples = snapshot rebuild with a warm page cache (after an engine
        # commit); the max/p95 sample is the view's first-ever page in the process (cold SQLite
        # + OS page cache), which belongs to launch / first visit of a view.
        m["db.threads_page.cold"] = {"p50": max(cold_p50), "p95": max(cold_p95), "note": "worst view, snapshot rebuilt (after an engine commit)"}
        m["db.threads_page.first_touch"] = {"max": max(first_touch or cold_p95), "note": "worst cold sample (incl. the process's first page)"}
    for what, key in (("refresh", "db.threads_pages.refresh"), ("unchanged", "db.threads_pages.unchanged"), ("build", "db.snapshot_build"), ("full", "db.threads_page.cold_pre_b1")):
        if batch[what]:
            m[key] = {"p50": max(x[0] for x in batch[what]), "p95": max(x[1] for x in batch[what]), "note": "worst view"}
    tr = re.search(r"test result: (\w+)\. (\d+) passed; (\d+) failed", text)
    if tr:
        m["_tests"] = {"result": tr.group(1), "passed": int(tr.group(2)), "failed": int(tr.group(3))}
    return m


# ── checking ───────────────────────────────────────────────────────────────

def get(metric, stat):
    if metric is None:
        return None
    if stat in metric:
        return metric[stat]
    return metric.get("value")


def check(inputs, out):
    budgets = json.loads((HERE / "budgets.json").read_text())
    merged = {"time": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "host": host(), "suites": {}, "breaches": [], "missing": []}
    rows = []
    for suite, path in inputs.items():
        if not path:
            continue
        data = json.loads(Path(path).read_text())
        metrics = data.get("metrics", data)
        merged["suites"][suite] = data
        if suite == "rust" and metrics.get("_tests", {}).get("failed"):
            merged["breaches"].append({"metric": "rust._tests", "why": "a timing test failed (its own assert or a panic)"})
        for name, b in budgets.get(suite, {}).items():
            if name.startswith("_"):
                continue
            stat = b.get("stat", "p95")
            val = get(metrics.get(name), stat)
            limit = b["max"]
            if val is None:
                status = "MISSING"
                merged["missing"].append(f"{suite}:{name}")
                if b.get("required", True):
                    merged["breaches"].append({"metric": name, "why": "not reported"})
                    status = "FAIL"
            else:
                status = "ok" if val <= limit else "FAIL"
                if status == "FAIL":
                    merged["breaches"].append({"metric": name, "stat": stat, "value": val, "budget": limit, "unit": b.get("unit", "ms")})
            rows.append((suite, name, stat, val, limit, b.get("unit", "ms"), status, b.get("gate", True)))
    w = max([len(r[1]) for r in rows] + [10])
    print(f"{'suite':<5} {'metric':<{w}} {'stat':<5} {'value':>9} {'budget':>9}  status")
    for suite, name, stat, val, limit, unit, status, gate in rows:
        v = "-" if val is None else f"{val:.2f}" if isinstance(val, float) else str(val)
        print(f"{suite:<5} {name:<{w}} {stat:<5} {v:>9} {limit:>9}  {status}{'' if gate else ' (report only)'} {unit if unit != 'ms' else ''}".rstrip())
    # report-only budgets do not fail the build
    gated = {n for s in budgets.values() if isinstance(s, dict) for n, b in s.items() if isinstance(b, dict) and b.get("gate", True)}
    merged["breaches"] = [b for b in merged["breaches"] if b["metric"] in gated or b["metric"] == "rust._tests"]
    Path(out).parent.mkdir(parents=True, exist_ok=True)
    Path(out).write_text(json.dumps(merged, indent=2))
    if merged["breaches"]:
        print(f"\nBUDGET BREACH ({len(merged['breaches'])}):", file=sys.stderr)
        for b in merged["breaches"]:
            print("  ", json.dumps(b), file=sys.stderr)
        return 1
    print(f"\nall budgets met; wrote {out}")
    return 0


def host():
    h = {"os": platform.platform(), "machine": platform.machine()}
    try:
        h["cpu"] = subprocess.run(["sysctl", "-n", "machdep.cpu.brand_string"], capture_output=True, text=True).stdout.strip()
        h["load_avg"] = [round(x, 2) for x in __import__("os").getloadavg()]
        h["git"] = subprocess.run(["git", "rev-parse", "--short", "HEAD"], capture_output=True, text=True, cwd=HERE).stdout.strip()
    except Exception:
        pass
    return h


def main(argv):
    if len(argv) >= 3 and argv[0] == "parse-rust":
        m = parse_rust(Path(argv[1]).read_text(errors="replace"))
        Path(argv[2]).write_text(json.dumps({"metrics": m}, indent=2))
        print(f"parsed {len(m)} rust metrics -> {argv[2]}")
        return 0 if m else 1
    if argv and argv[0] == "check":
        a = {"rust": None, "ui": None, "app": None}
        out = str(HERE / "results/latest.json")
        it = iter(argv[1:])
        for k in it:
            if k == "--out":
                out = next(it)
            else:
                a[k.lstrip("-")] = next(it)
        return check(a, out)
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
