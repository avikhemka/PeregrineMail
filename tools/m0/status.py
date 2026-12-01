#!/usr/bin/env python3
"""Evidence for the M0 exit test: what the engine has synced into SQLite.

    python3 tools/m0/status.py            # every account in the engine database
    python3 tools/m0/status.py <email>    # one account
    python3 tools/m0/status.py --json     # machine-readable

Opens ~/Library/Application Support/Peregrine-M0/engine/edgehill.db read-only (safe while the
engine is running) and prints, per account: folders / labels with message and thread counts
and initial-sync progress, total threads and messages, messages with and without a stored body,
oldest / newest message date, and the database size. Ends with an M0 checklist per account.
"""
from __future__ import annotations

import argparse
import datetime as _dt
import json
import sqlite3
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import m0common as c  # noqa: E402
from run_engine import folder_progress  # noqa: E402


def connect_ro(path: Path) -> sqlite3.Connection:
    conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=10)
    conn.row_factory = sqlite3.Row
    return conn


def _date(ts) -> str:
    if ts is None:
        return "-"
    try:
        return _dt.datetime.fromtimestamp(float(ts)).strftime("%Y-%m-%d %H:%M")
    except (ValueError, OSError, OverflowError):
        return str(ts)


def _tables(conn) -> set:
    return {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type IN ('table','view')")}


def _json(text) -> dict:
    try:
        v = json.loads(text) if text else {}
        return v if isinstance(v, dict) else {}
    except ValueError:
        return {}


def db_size(path: Path) -> int:
    total = 0
    for suffix in ("", "-wal", "-shm"):
        p = Path(str(path) + suffix)
        if p.exists():
            total += p.stat().st_size
    return total


def collect(conn, account_id: str) -> dict:
    tables = _tables(conn)
    q = lambda sql, *a: conn.execute(sql, a)  # noqa: E731
    counts = {}
    if "ThreadCounts" in tables:
        counts = {r["categoryId"]: (r["total"], r["unread"]) for r in q("SELECT categoryId, total, unread FROM ThreadCounts")}

    msgs_per_folder = {}
    xgm = {}
    if "MessageFolder" in tables:
        for r in q("SELECT folderId, COUNT(DISTINCT messageId) n FROM MessageFolder WHERE accountId = ? GROUP BY folderId", account_id):
            msgs_per_folder[r["folderId"]] = r["n"]
        try:
            for r in q(
                "SELECT j.value v, COUNT(DISTINCT mf.messageId) n FROM MessageFolder mf, json_each(mf.remoteXGMLabels) j "
                "WHERE mf.accountId = ? GROUP BY j.value",
                account_id,
            ):
                xgm[r["v"]] = r["n"]
        except sqlite3.OperationalError:
            pass

    folders = []
    for r in q("SELECT id, path, role, data FROM Folder WHERE accountId = ? ORDER BY path", account_id):
        ls = _json(r["data"]).get("localStatus") or {}
        p = folder_progress(ls)
        total, unread = counts.get(r["id"], (None, None))
        folders.append(
            {
                "path": r["path"],
                "role": r["role"] or "",
                "messages": msgs_per_folder.get(r["id"], 0),
                "remote_messages": ls.get("messageCount"),
                "threads": total,
                "unread_threads": unread,
                "initial_sync": None if p is None else round(p, 4),
                "busy": bool(ls.get("busy")),
                "bodies_present": ls.get("bodiesPresent"),
                "bodies_wanted": ls.get("bodiesWanted"),
            }
        )

    labels = []
    if "Label" in tables:
        for r in q("SELECT id, path, role FROM Label WHERE accountId = ? ORDER BY path", account_id):
            total, unread = counts.get(r["id"], (None, None))
            path = r["path"] or ""
            role = r["role"] or ""
            n = xgm.get(path)
            if n is None and role:
                n = xgm.get("\\" + role.capitalize())
            labels.append({"path": path, "role": role, "messages": n, "threads": total, "unread_threads": unread})

    m = q(
        "SELECT COUNT(*) n, SUM(draft = 1) drafts, SUM(unread = 1) unread, SUM(starred = 1) starred, "
        "MIN(date) oldest, MAX(date) newest FROM Message WHERE accountId = ?",
        account_id,
    ).fetchone()
    b = q(
        "SELECT SUM(mb.value IS NOT NULL) with_body, SUM(mb.id IS NOT NULL AND mb.value IS NULL) placeholder, "
        "SUM(mb.id IS NULL) no_row FROM Message m LEFT JOIN MessageBody mb ON mb.id = m.id WHERE m.accountId = ?",
        account_id,
    ).fetchone()
    threads = q("SELECT COUNT(*) FROM Thread WHERE accountId = ?", account_id).fetchone()[0]
    extra = {}
    for table in ("Contact", "Event", "Calendar", "Task"):
        if table in tables:
            extra[table.lower() + "s"] = q(f"SELECT COUNT(*) FROM `{table}` WHERE accountId = ?", account_id).fetchone()[0]
    tasks_by_status = {}
    if "Task" in tables:
        tasks_by_status = {r[0]: r[1] for r in q("SELECT status, COUNT(*) FROM Task WHERE accountId = ? GROUP BY status", account_id)}

    with_body = b["with_body"] or 0
    return {
        "account_id": account_id,
        "folders": folders,
        "labels": labels,
        "threads": threads,
        "messages": m["n"] or 0,
        "drafts": m["drafts"] or 0,
        "unread_messages": m["unread"] or 0,
        "starred_messages": m["starred"] or 0,
        "with_body": with_body,
        "without_body": (m["n"] or 0) - with_body,
        "body_fetch_attempted_empty": b["placeholder"] or 0,
        "oldest": m["oldest"],
        "newest": m["newest"],
        "tasks_by_status": tasks_by_status,
        **extra,
    }


def checklist(info: dict) -> list:
    folders = info["folders"]
    # Gmail exposes the inbox as a label (only All Mail, Spam and Trash are folders).
    roles = {f["role"] for f in folders} | {lab["role"] for lab in info["labels"]}
    complete = [f for f in folders if f["initial_sync"] == 1.0 and not f["busy"]]
    checks = [
        ("folder list synced", len(folders) > 0, f"{len(folders)} folders"),
        ("inbox present", "inbox" in roles, ""),
        ("messages synced", info["messages"] > 0, f"{info['messages']:,} messages / {info['threads']:,} threads"),
        ("initial sync complete in every folder", bool(folders) and len(complete) == len(folders),
         f"{len(complete)}/{len(folders)} folders"),
        ("message bodies stored", info["with_body"] > 0, f"{info['with_body']:,} with body"),
    ]
    return checks


def print_account(email: str, provider: str, info: dict) -> None:
    print(f"\n=== {email}  (account {info['account_id']}, {provider}) ===")
    print(f"{'folder':<34} {'role':<8} {'msgs':>8} {'server':>8} {'threads':>8} {'unread':>7} {'sync':>6} {'bodies':>12}")
    for f in info["folders"]:
        sync = "-" if f["initial_sync"] is None else f"{f['initial_sync'] * 100:.0f}%"
        if f["busy"]:
            sync += "*"
        bodies = f"{f['bodies_present']}/{f['bodies_wanted']}" if f["bodies_wanted"] else "-"
        print(
            f"{c.safe_text(f['path'])[:34]:<34} {c.safe_text(f['role'])[:8]:<8} {f['messages']:>8,} "
            f"{('-' if f['remote_messages'] is None else format(f['remote_messages'], ',')):>8} "
            f"{('-' if f['threads'] is None else format(f['threads'], ',')):>8} "
            f"{('-' if f['unread_threads'] is None else format(f['unread_threads'], ',')):>7} {sync:>6} {bodies:>12}"
        )
    if info["labels"]:
        print(f"\n{'label':<34} {'role':<8} {'msgs':>8} {'threads':>8} {'unread':>7}")
        for lab in info["labels"]:
            n = "-" if lab["messages"] is None else format(lab["messages"], ",")
            t = "-" if lab["threads"] is None else format(lab["threads"], ",")
            u = "-" if lab["unread_threads"] is None else format(lab["unread_threads"], ",")
            print(f"{c.safe_text(lab['path'])[:34]:<34} {c.safe_text(lab['role'])[:8]:<8} {n:>8} {t:>8} {u:>7}")
    print()
    print(f"threads   {info['threads']:,}")
    print(f"messages  {info['messages']:,}  (drafts {info['drafts']:,}, unread {info['unread_messages']:,}, starred {info['starred_messages']:,})")
    pct = (100.0 * info["with_body"] / info["messages"]) if info["messages"] else 0
    print(f"bodies    {info['with_body']:,} stored ({pct:.0f}%), {info['without_body']:,} without "
          f"({info['body_fetch_attempted_empty']:,} attempted/pending)")
    print(f"dates     oldest {_date(info['oldest'])}   newest {_date(info['newest'])}")
    extras = [f"{k} {info[k]:,}" for k in ("contacts", "calendars", "events") if k in info]
    if extras:
        print("other     " + "   ".join(extras))
    if info["tasks_by_status"]:
        print("tasks     " + "   ".join(f"{k} {v}" for k, v in sorted(info["tasks_by_status"].items())))
    print("\nM0 checks:")
    for name, ok, detail in checklist(info):
        print(f"  [{'x' if ok else ' '}] {name}" + (f" — {detail}" if detail else ""))
    print("  (* = folder busy; 'sync' is initial-sync progress from the folder's localStatus)")


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("email", nargs="?", help="Only this account")
    p.add_argument("--db", help="Path to edgehill.db (default: the M0 engine database)")
    p.add_argument("--json", action="store_true", help="Print JSON instead of tables")
    args = p.parse_args(argv)

    path = Path(args.db).expanduser() if args.db else c.engine_db_path()
    if not path.exists():
        print(f"No engine database at {path} yet. Run: python3 tools/m0/run_engine.py <email>", file=sys.stderr)
        return 1
    conn = connect_ro(path)

    descriptors = {d["id"]: d for d in c.list_descriptors()}
    ids = [r[0] for r in conn.execute("SELECT DISTINCT accountId FROM Folder WHERE accountId IS NOT NULL")]
    for d in descriptors.values():
        if d["id"] not in ids:
            ids.append(d["id"])
    if args.email:
        wanted = args.email.lower()
        ids = [i for i in ids if descriptors.get(i, {}).get("emailAddress", "").lower() == wanted or i == wanted]
        if not ids:
            print(f"No synced data or descriptor for {args.email}", file=sys.stderr)
            return 1

    report = {"database": str(path), "size_bytes": db_size(path), "accounts": []}
    for account_id in ids:
        d = descriptors.get(account_id, {})
        info = collect(conn, account_id)
        info["email"] = d.get("emailAddress", "(no descriptor)")
        info["provider"] = d.get("provider", "?")
        info["checks"] = {name: ok for name, ok, _ in checklist(info)}
        report["accounts"].append(info)

    if args.json:
        print(json.dumps(report, indent=2, default=str))
        return 0
    print(f"database  {path}")
    print(f"size      {c.fmt_bytes(report['size_bytes'])} (including WAL)")
    for info in report["accounts"]:
        print_account(info["email"], info["provider"], info)
    all_ok = report["accounts"] and all(all(a["checks"].values()) for a in report["accounts"])
    print(f"\nOverall: {'all M0 checks pass' if all_ok else 'not all M0 checks pass yet'} "
          f"for {len(report['accounts'])} account(s).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
