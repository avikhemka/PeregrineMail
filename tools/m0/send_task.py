#!/usr/bin/env python3
"""Queue a few safe tasks on a running engine, to prove the stdin task path on real mail.

    python3 tools/m0/send_task.py <email> star   [--thread-id ID] [--wait]
    python3 tools/m0/send_task.py <email> unstar [--thread-id ID] [--wait]
    python3 tools/m0/send_task.py <email> read   [--thread-id ID] [--wait]
    python3 tools/m0/send_task.py <email> unread [--thread-id ID] [--wait]
    python3 tools/m0/send_task.py <email> wake                 # wake-workers (sync now)
    python3 tools/m0/send_task.py <email> raw '<json packet or bare task>'
    python3 tools/m0/send_task.py <email> show [--thread-id ID] # read-only: the thread's flags

Without --thread-id the newest thread in the Inbox is used, and its subject is shown first.
The packet goes to the `run_engine.py <email>` process through its control socket
(~/Library/Application Support/Peregrine-M0/run/<account id>.sock, owner-checked before
connecting), which writes it to the engine's stdin. The socket only forwards wake-workers,
need-bodies and Change{Starred,Unread,Folder,Labels}Task. With --print, the JSON line is
printed instead, for pasting into the run_engine.py terminal.

With --wait, the engine database is polled until the task row says complete. It passes only
when the task's data has no "error" (the engine marks a task whose IMAP STORE failed
"complete" too, with the error in Task.data) and the thread's flag has the new value. If the
thread already had that value before the packet was sent, a pass proves only that the task
ran without error, and the tool says so.

ChangeStarredTask / ChangeUnreadTask only flip \\Flagged / \\Seen. Run the inverse command to
put the thread back the way it was.
"""
from __future__ import annotations

import argparse
import json
import socket
import sqlite3
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import m0common as c  # noqa: E402

FLAG_TASKS = {
    "star": ("ChangeStarredTask", "starred", True),
    "unstar": ("ChangeStarredTask", "starred", False),
    "read": ("ChangeUnreadTask", "unread", False),
    "unread": ("ChangeUnreadTask", "unread", True),
}


def build_flag_task(action: str, thread_ids: list) -> dict:
    """A bare task as the Mailspring client serialises it (ChangeStarredTask.toJSON etc.)."""
    cls, key, value = FLAG_TASKS[action]
    return {"__cls": cls, "threadIds": list(thread_ids), "messageIds": [], key: value, "canBeUndone": True}


def db():
    path = c.engine_db_path()
    if not path.exists():
        raise SystemExit(f"No engine database at {path}; run run_engine.py first.")
    conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True, timeout=10)
    conn.row_factory = sqlite3.Row
    return conn


def newest_inbox_thread(conn, account_id: str):
    sql = (
        "SELECT t.id, t.subject, t.starred, t.unread, t.lastMessageReceivedTimestamp ts FROM Thread t "
        "JOIN ThreadCategory tc ON tc.id = t.id "
        "WHERE t.accountId = ? AND tc.value IN ("
        "  SELECT id FROM Folder WHERE accountId = ? AND role = 'inbox' "
        "  UNION SELECT id FROM Label WHERE accountId = ? AND role = 'inbox') "
        "ORDER BY t.lastMessageReceivedTimestamp DESC LIMIT 1"
    )
    return conn.execute(sql, (account_id, account_id, account_id)).fetchone()


def thread_row(conn, thread_id: str):
    return conn.execute("SELECT id, subject, starred, unread FROM Thread WHERE id = ?", (thread_id,)).fetchone()


def send_via_socket(account_id: str, packet: dict) -> dict:
    path = c.control_socket_path(account_id)
    try:
        c.check_private_socket(path)  # never hand a packet to a socket another user planted
    except FileNotFoundError:
        raise ConnectionError(f"run_engine.py is not running for this account (no listener at {path})")
    except PermissionError as e:
        raise ConnectionError(str(e))
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(10)
    try:
        s.connect(str(path))
    except OSError:
        s.close()
        raise ConnectionError(f"run_engine.py is not running for this account (no listener at {path})")
    with s:
        s.sendall(json.dumps(packet).encode() + b"\n")
        s.shutdown(socket.SHUT_WR)
        data = b""
        while not data.endswith(b"\n"):
            chunk = s.recv(4096)
            if not chunk:
                break
            data += chunk
    try:
        reply = json.loads(data.decode("utf-8", "replace") or '{"ok": false, "error": "no reply"}')
    except ValueError:
        reply = {"ok": False, "error": "unreadable reply"}
    return reply if isinstance(reply, dict) else {"ok": False, "error": "unreadable reply"}


def task_error(data_json) -> object:
    """The error a task finished with (Task.data["error"]), or None. TaskProcessor sets
    status "complete" for failed tasks too and records the failure only here."""
    if not data_json:
        return None
    try:
        data = json.loads(data_json) if isinstance(data_json, (str, bytes)) else data_json
    except ValueError:
        return {"key": "unreadable-task-data"}
    err = data.get("error") if isinstance(data, dict) else None
    return err if err not in (None, "", {}, []) else None


def check_task(status, data_json, flag, value, seen: bool) -> tuple:
    """One poll. Returns (outcome, message): outcome is "ok", "fail" or None (keep waiting)."""
    if status is None:
        if seen:
            return "fail", "the task row disappeared before it completed"
        return None, "the engine has not stored the task yet"
    err = task_error(data_json)
    if err is not None:
        key = err.get("key") if isinstance(err, dict) else err
        info = err.get("debuginfo", "") if isinstance(err, dict) else ""
        return "fail", f"the task failed: {c.safe_text(key)} {c.safe_text(str(info))[:300]}".rstrip()
    if status == "cancelled":
        return "fail", "the task was cancelled"
    if status == "complete":
        if flag == value:
            return "ok", "the local phase updated the database and the remote phase completed on the server without an error"
        return "fail", f"the task completed but the thread's flag is {flag}, not {value}"
    return None, f"status {status}"


def wait_for(account_id: str, task_id: str, thread_id: str, key: str, value: bool, timeout: float,
             already: bool = False, poll=1.0) -> int:
    deadline = time.time() + timeout
    status, flag, seen, outcome, msg = None, None, False, None, ""
    while True:
        conn = db()
        row = conn.execute("SELECT status, data FROM Task WHERE id = ?", (task_id,)).fetchone()
        status, data_json = (row[0], row[1]) if row else (None, None)
        tr = thread_row(conn, thread_id)
        flag = bool(tr[key]) if tr else None
        conn.close()
        outcome, msg = check_task(status, data_json, flag, value, seen)
        seen = seen or status is not None
        if outcome or time.time() >= deadline:
            break
        time.sleep(poll)
    print(f"task {task_id}: status={status}  thread {key}={flag} (wanted {value})")
    if outcome == "ok":
        if already:
            print(f"OK: the task ran without an error, but the thread already had {key}={value} before it was "
                  f"sent, so this does not show a change reaching the server. Run the inverse first.")
        else:
            print(f"OK: {msg}.")
        return 0
    if outcome == "fail":
        print(f"FAILED: {msg}. See the run_engine.py output and the engine log.", file=sys.stderr)
        return 1
    print(f"Not confirmed within {timeout:.0f}s ({msg}): check the run_engine.py output and engine log.", file=sys.stderr)
    return 1


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("email")
    p.add_argument("action", choices=sorted(FLAG_TASKS) + ["wake", "raw", "show"])
    p.add_argument("payload", nargs="?", help="JSON for the raw action")
    p.add_argument("--thread-id", help="Thread to change (default: newest Inbox thread)")
    p.add_argument("--print", action="store_true", help="Print the JSON line instead of sending it")
    p.add_argument("--wait", action="store_true", help="Poll the database until the task completes")
    p.add_argument("--timeout", type=float, default=60)
    args = p.parse_args(argv)

    desc = c.load_descriptor(args.email)
    account_id = desc["id"]

    thread_id = args.thread_id
    already = False
    if args.action in FLAG_TASKS or args.action == "show":
        conn = db()
        row = thread_row(conn, thread_id) if thread_id else newest_inbox_thread(conn, account_id)
        conn.close()
        if not row:
            print("No such thread (or the Inbox has not synced yet).", file=sys.stderr)
            return 1
        thread_id = row["id"]
        print(f"thread {c.safe_text(thread_id)}  starred={bool(row['starred'])} unread={bool(row['unread'])}  "
              f"“{c.safe_text(row['subject'])}”")
        if args.action == "show":
            return 0
        if args.action in FLAG_TASKS:
            _, key, value = FLAG_TASKS[args.action]
            already = bool(row[key]) == value
            if already:
                print(f"warning: the thread already has {key}={value}; the task cannot show a change "
                      f"(run the inverse command first for a real test)", file=sys.stderr)

    if args.action == "wake":
        packet = {"type": "wake-workers"}
    elif args.action == "raw":
        if not args.payload:
            p.error("raw needs a JSON payload")
        try:
            packet = c.validate_control_packet(json.loads(args.payload), account_id)
        except ValueError as e:
            print(f"invalid packet: {e}", file=sys.stderr)
            return 1
    else:
        packet = c.queue_task_packet(build_flag_task(args.action, [thread_id]), account_id)

    if args.print:
        print(json.dumps(packet))
        return 0
    try:
        reply = send_via_socket(account_id, packet)
    except ConnectionError as e:
        print(f"{e}.\nStart it with: python3 tools/m0/run_engine.py {desc['emailAddress']}\n"
              f"or paste this line into its terminal:\n{json.dumps(packet)}", file=sys.stderr)
        return 2
    if not reply.get("ok"):
        print(f"engine runner refused the packet: {c.safe_text(reply.get('error'))}", file=sys.stderr)
        return 1
    print(f"sent {packet['type']}" + (f" {packet['task']['__cls']} (task {reply.get('taskId')})" if packet["type"] == "queue-task" else ""))
    if args.wait and args.action in FLAG_TASKS:
        _, key, value = FLAG_TASKS[args.action]
        return wait_for(account_id, packet["task"]["id"], thread_id, key, value, args.timeout, already=already)
    return 0


if __name__ == "__main__":
    sys.exit(main())
