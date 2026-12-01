#!/usr/bin/env python3
"""
Record a mailsync engine session for Peregrine's contract tests (M0 spike).

Starts a throwaway Dovecot 2.3 container (the engine's own integration-harness image,
test/servers/dovecot), fills it with a small deterministic mailbox and runs a mailsync binary
against it the way the real client launches it:

  1. `mailsync --mode migrate` (no account, no identity), once, before the sync process;
  2. `mailsync --mode sync --verbose` with NO --account / --identity on argv: on the engine's
     first stdout line ("Waiting for Account JSON:") the script writes the account JSON and then
     the identity (`null`) as the first two stdin lines, as Mailspring's mailsync-process.ts
     does. Credentials therefore never appear in argv (`ps`);
  3. a minimal environment (env -i style): PATH, CONFIG_DIR_PATH, WORKER_STATE_EVENTS=1 (the
     harness's quiescence signal), IDENTITY_SERVER only if --identity-server is given, plus
     --env values. The binary is spawned by absolute path, so it finds icu-tzdata/ beside it.

It writes:

  <out>/<name>.jsonl        every line on stdin and stdout of both processes, in order:
                            {"seq", "t_ms", "mode": "migrate"|"sync", "dir": "stdin"|"stdout",
                             "line": <verbatim text, scrubbed>}
  <out>/schema.sql          `sqlite3 edgehill.db .schema` of the resulting database (--schema)
  <out>/<name>.summary.json what happened: effective env, counts, task outcomes, body-window
                            evidence (need-bodies checked against Message persist deltas),
                            identity/metadata log lines, idle RSS samples

Scrubbing is structural, never a blind substring replace: every recorded line that parses as
JSON is walked, and imap_password/smtp_password/refresh_token/access_token values and any
string equal to the account password become "<scrubbed-password>", imap_port/smtp_port values
equal to the run's port become "<port>", "127.0.0.1:<port>"-style host:port strings are
rewritten with an anchored regex, and the work dir becomes <work>. Env values whose name looks
secret (TOKEN|PASS|SECRET|KEY) are scrubbed in the summary. The raw artifacts (engine log,
database) stay under build/engine-session/<name>/ (gitignored).

Differences from the production client that remain: WORKER_STATE_EVENTS=1 is on (the
worker-state lines are part of the stream; a client that leaves it off does not get them),
--verbose is on, and the account is a password IMAP account on a local Dovecot.

Reuses the engine's harness (third_party/Mailspring-Sync-build/test/harness) for the server
and the process driver; nothing here touches engine source.

Usage (both fixtures, as committed):
  build/venv/bin/python tests/fixtures/engine/record_session.py --mailsync build/engine/mailsync \
      --name dovecot-basic-session --schema --idle 90
  build/venv/bin/python tests/fixtures/engine/record_session.py --mailsync build/engine/mailsync \
      --name dovecot-body-sync-all --env BODY_SYNC_MAX_AGE_DAYS=all --no-tasks --no-need-bodies --idle 10
"""
import argparse
import json
import os
import re
import subprocess
import sys
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
ENGINE_DIR = Path(os.environ.get("ENGINE_DIR", ROOT / "third_party" / "Mailspring-Sync-build"))
sys.path.insert(0, str(ENGINE_DIR / "test"))

from harness import mailgen  # noqa: E402
from harness.mailsync import MailsyncError, MailsyncProcess, account_json, describe_exit  # noqa: E402
from harness.servers.dovecot import DovecotServer  # noqa: E402

PASSWORD_PLACEHOLDER = "<scrubbed-password>"
PORT_PLACEHOLDER = "<port>"
SECRET_KEYS = {"imap_password", "smtp_password", "refresh_token", "access_token", "token", "password"}
SECRET_ENV = re.compile(r"TOKEN|PASS|SECRET|KEY", re.I)


class Scrubber:
    """Structural scrubbing of recorded lines and of the summary."""

    def __init__(self, work: Path, port: int, password: str):
        self.work, self.port, self.password = str(work), port, password
        self.hostport = re.compile(rf"(?<![\w.])(127\.0\.0\.1|localhost|\[::1\]):{port}(?!\d)")

    def text(self, s: str) -> str:
        s = s.replace(self.work, "<work>")
        return self.hostport.sub(lambda m: f"{m.group(1)}:{PORT_PLACEHOLDER}", s)

    def value(self, v, key=None):
        if isinstance(v, dict):
            return {k: self.value(x, k) for k, x in v.items()}
        if isinstance(v, list):
            return [self.value(x) for x in v]
        if key in SECRET_KEYS and isinstance(v, str) and v:
            return PASSWORD_PLACEHOLDER
        if key in ("imap_port", "smtp_port") and v == self.port:
            return PORT_PLACEHOLDER
        if isinstance(v, str):
            return PASSWORD_PLACEHOLDER if v == self.password else self.text(v)
        return v

    def line(self, line: str) -> str:
        """A recorded stdin/stdout line: JSON lines are re-serialised compactly in the engine's
        own key order after scrubbing; anything else gets only the anchored text rewrite."""
        try:
            parsed = json.loads(line)
        except (json.JSONDecodeError, ValueError):
            return self.text(line)
        scrubbed = self.value(parsed)
        if scrubbed == parsed:
            return line
        return json.dumps(scrubbed, separators=(",", ":"), ensure_ascii=False)


class _Tee:
    """Wraps the engine's stdout so the harness parses it while we keep the verbatim lines."""

    def __init__(self, inner, on_line):
        self.inner, self.on_line = inner, on_line

    def __iter__(self):
        for line in self.inner:
            self.on_line(line.rstrip("\n"))
            yield line


class RecordingProcess(MailsyncProcess):
    """MailsyncProcess launched like the real client (see the module docstring), recording
    every stdin/stdout line."""

    def __init__(self, *a, identity_server=None, **kw):
        self.identity_server = identity_server
        super().__init__(*a, **kw)
        self.transcript = []
        self._rec_lock = threading.Lock()
        self._rec_t0 = None
        self._handshake_done = threading.Event()
        self.migrate_returncode = None
        self.scrub = None   # set once the server port is known

    # -- launch ---------------------------------------------------------------------------

    def _launchable_binary(self, binary: Path) -> Path:
        # Patch 0003 removed the argv[0] 'mailspring' check: no symlink, and the absolute path
        # lets the engine find icu-tzdata/ beside the binary.
        return binary

    def _env(self) -> dict:
        env = {"PATH": "/usr/bin:/bin", "CONFIG_DIR_PATH": str(self.config_dir), "WORKER_STATE_EVENTS": "1"}
        if self.identity_server is not None:
            env["IDENTITY_SERVER"] = self.identity_server
        env.update(self.extra_env)
        return env

    def effective_env(self) -> dict:
        return {k: (PASSWORD_PLACEHOLDER if SECRET_ENV.search(k) and v else v) for k, v in sorted(self._env().items())}

    def migrate(self):
        r = subprocess.run([str(self.binary), "--mode", "migrate"], env=self._env(),
                           capture_output=True, text=True, timeout=120)
        self.migrate_returncode = r.returncode
        self.migrate_output = " ".join(r.stdout.split())
        for line in r.stdout.splitlines():
            self.record("migrate", "stdout", line)
        if r.returncode != 0 or '"error":null' not in r.stdout.replace(" ", ""):
            raise MailsyncError(f"migrate failed ({describe_exit(r.returncode)}): {r.stdout[-500:]} {r.stderr[-500:]}")

    def start(self):
        self.migrate()
        args = [str(self.binary), "--mode", "sync"]
        if self.verbose:
            args.append("--verbose")
        self._t0 = time.monotonic()
        self.proc = subprocess.Popen(
            args, env=self._env(), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=open(self.stderr_path, "wb"), bufsize=1, text=True,
        )
        for target in (self._read_stdout, self._tail_log):
            t = threading.Thread(target=target, daemon=True)
            t.start()
            self._threads.append(t)
        if not self._handshake_done.wait(30):
            raise MailsyncError("engine never asked for the account JSON on stdout")

    def _on_stdout(self, line):
        self.record("sync", "stdout", line)
        if not self._handshake_done.is_set() and "Waiting for Account JSON" in line:
            # mailsync-process.ts: on the first stdout data, `${account}\n${identity}\n`.
            account_line = json.dumps(self.account)
            identity_line = json.dumps(self.identity)  # None -> "null"
            self.record("sync", "stdin", account_line)
            self.record("sync", "stdin", identity_line)
            self.proc.stdin.write(account_line + "\n" + identity_line + "\n")
            self.proc.stdin.flush()
            self._handshake_done.set()

    def _read_stdout(self):
        self.proc.stdout = _Tee(self.proc.stdout, self._on_stdout)
        super()._read_stdout()

    # -- recording ------------------------------------------------------------------------

    def record(self, mode, direction, line):
        if not line.strip():
            return
        line = self.scrub.line(line)   # secrets never reach the transcript, even in memory
        with self._rec_lock:
            if self._rec_t0 is None:
                self._rec_t0 = time.monotonic()
            self.transcript.append({
                "seq": len(self.transcript) + 1,
                "t_ms": int((time.monotonic() - self._rec_t0) * 1000),
                "mode": mode,
                "dir": direction,
                "line": line,
            })

    def send(self, packet):
        self.record("sync", "stdin", json.dumps(packet))
        super().send(packet)

    def last_seq(self):
        with self._rec_lock:
            return self.transcript[-1]["seq"] if self.transcript else 0

    def message_persists_with_body(self, ids, after_seq):
        """{message id: seq of the first Message persist delta after `after_seq` that carries
        a non-empty body for it}."""
        found = {}
        with self._rec_lock:
            records = [r for r in self.transcript if r["seq"] > after_seq and r["dir"] == "stdout"]
        for r in records:
            try:
                d = json.loads(r["line"])
            except (json.JSONDecodeError, ValueError):
                continue
            if d.get("modelClass") != "Message" or d.get("type") != "persist":
                continue
            for m in d.get("modelJSONs", []):
                if m.get("id") in ids and m.get("body") and m["id"] not in found:
                    found[m["id"]] = r["seq"]
        return found


def rss_kb(pid):
    out = subprocess.run(["ps", "-o", "rss=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()
    return int(out) if out else None


def wait_task(ms, task_id, timeout=60):
    def done():
        with ms.db() as c:
            row = c.execute("SELECT status FROM Task WHERE id = ?", (task_id,)).fetchone()
        return row is not None and row[0] in ("complete", "cancelled")
    ms.wait_for(done, timeout, f"task {task_id}")
    with ms.db() as c:
        row = c.execute("SELECT status, data FROM Task WHERE id = ?", (task_id,)).fetchone()
    data = json.loads(row[1])
    return {"status": row[0], "error": data.get("error")}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--mailsync", required=True)
    ap.add_argument("--name", default="dovecot-basic-session")
    ap.add_argument("--out", default=str(ROOT / "tests" / "fixtures" / "engine"))
    ap.add_argument("--idle", type=int, default=90, help="seconds to stay idle at the end (RSS, metadata/DAV threads)")
    ap.add_argument("--env", action="append", default=[], help="NAME=value added to the engine's environment")
    ap.add_argument("--identity-json", default=None, help="identity JSON instead of null (to test a dummy identity)")
    ap.add_argument("--identity-server", default=None,
                    help="IDENTITY_SERVER value; default: unset (Peregrine's mode with patch 0001)")
    ap.add_argument("--no-tasks", action="store_true", help="skip the three tasks")
    ap.add_argument("--no-need-bodies", action="store_true", help="skip the need-bodies check")
    ap.add_argument("--schema", action="store_true", help="also write schema.sql")
    ap.add_argument("--no-fixtures", action="store_true", help="evidence run only: write the summary, no jsonl/schema")
    args = ap.parse_args()

    work = ROOT / "build" / "engine-session" / args.name
    if work.exists():
        subprocess.run(["rm", "-rf", str(work)], check=True)
    work.mkdir(parents=True)

    server = DovecotServer("qresync", work_dir=str(work / "dovecot")).start()
    summary = {"name": args.name, "server": "dovecot 2.3.21 (qresync profile, docker)"}
    try:
        # A small, deterministic mailbox: 6 recent singles, a 3-message thread, one with an
        # attachment, and 2 messages older than the default 90-day body window.
        recent = mailgen.messages(6)
        thread = mailgen.thread(20, 2)
        attach = [mailgen.message(30, subject="Invoice attached", attachment=("invoice.pdf", b"%PDF-1.4 fake\n"))]
        old = [mailgen.message(40, subject="Old message A", age_days=400),
               mailgen.message(41, subject="Old message B", age_days=200)]
        inbox_uids = server.populate("INBOX", recent + thread + attach + old)
        server.populate("INBOX", [mailgen.message(50, subject="Unread one")], flags=())
        server.populate("Archive", [mailgen.message(60, subject="Already archived")])
        old_mids = [mailgen.message_id(r) for r in old]

        env = dict(kv.split("=", 1) for kv in args.env)
        identity = json.loads(args.identity_json) if args.identity_json else None
        account = account_json(**server.account_kwargs())
        ms = RecordingProcess(account, work, binary=Path(args.mailsync).resolve(), verbose=True, identity=identity,
                              env=env, identity_server=args.identity_server)
        ms.scrub = Scrubber(work, server.port, server.password)
        summary["launch"] = {
            "argv": ["<abs path>/mailsync", "--mode", "sync", "--verbose"],
            "migrate_argv": ["<abs path>/mailsync", "--mode", "migrate"],
            "handshake": "account JSON, then identity JSON (null), as the first two stdin lines "
                         "after 'Waiting for Account JSON:'",
        }
        summary["engine_env"] = ms.effective_env()
        summary["identity"] = "null" if identity is None else "<dummy identity JSON>"

        t_start = time.monotonic()
        ms.start()
        summary["migrate_stdout"] = ms.scrub.text(ms.migrate_output)
        ms.wait_quiescent(timeout=180)
        summary["initial_sync_seconds"] = round(time.monotonic() - t_start, 2)

        def ids_for(uids):
            with ms.db() as c:
                rows = c.execute(
                    "SELECT MessageFolder.messageId, MessageFolder.remoteUID FROM MessageFolder "
                    "JOIN Folder ON Folder.id = MessageFolder.folderId WHERE Folder.path = 'INBOX'").fetchall()
            by_uid = {r[1]: r[0] for r in rows}
            return [by_uid[u] for u in uids]

        def archive_folder():
            with ms.db() as c:
                return json.loads(c.execute("SELECT data FROM Folder WHERE path = 'Archive'").fetchone()[0])

        if not args.no_tasks:
            # All three are message-scoped: `messageIds` only, no `threadIds` key at all (a task
            # that also sends `threadIds: []` is a different case, see engine-protocol.md).
            tasks = {}
            tid = ms.queue_task({"__cls": "ChangeStarredTask", "messageIds": ids_for([inbox_uids[0]]), "starred": True})
            tasks["ChangeStarredTask"] = wait_task(ms, tid)
            tid = ms.queue_task({"__cls": "ChangeUnreadTask", "messageIds": ids_for(inbox_uids[1:3]), "unread": True})
            tasks["ChangeUnreadTask"] = wait_task(ms, tid)
            tid = ms.queue_task({"__cls": "ChangeFolderTask", "messageIds": ids_for([inbox_uids[3]]), "folder": archive_folder()})
            tasks["ChangeFolderTask"] = wait_task(ms, tid)
            ms.wait_quiescent(timeout=120)
            summary["tasks"] = tasks
            summary["task_shape"] = "message-scoped: messageIds only, threadIds omitted"

        # Body window: which messages have a stored body after the background pass?
        def body_state():
            with ms.db() as c:
                rows = c.execute(
                    "SELECT Message.subject, Message.date, Message.headerMessageId, MessageBody.value IS NOT NULL "
                    "FROM Message LEFT JOIN MessageBody ON MessageBody.id = Message.id ORDER BY Message.date").fetchall()
            return [{"subject": r[0], "age_days": round((time.time() - r[1]) / 86400), "has_body": bool(r[3])} for r in rows]
        summary["bodies_after_sync"] = body_state()
        with ms.db() as c:
            hm = {(r[1] or "").strip("<>"): r[0] for r in c.execute("SELECT id, headerMessageId FROM Message")}
            folders = c.execute("SELECT path, data FROM Folder ORDER BY path").fetchall()
        summary["folder_body_status"] = {
            p: {k: v for k, v in json.loads(d).get("localStatus", {}).items()
                if k in ("bodiesPresent", "bodiesWanted", "peregrineBodyBacklog")}
            for p, d in folders}
        old_ids = [hm[m.strip("<>")] for m in old_mids]
        old_have_body = {s["subject"]: s["has_body"] for s in summary["bodies_after_sync"] if s["subject"].startswith("Old message")}
        summary["old_messages_have_body_before_need_bodies"] = old_have_body

        if not args.no_need_bodies:
            # need-bodies is what the client sends to fetch an out-of-window body on demand. The
            # check is only meaningful if the old messages have no body yet, and it is judged on
            # the delta stream (a Message persist carrying the body), not on DB rows.
            nb = {"precondition_old_messages_without_body": not any(old_have_body.values())}
            ms.need_bodies(old_ids)
            nb["stdin_seq"] = ms.last_seq()
            try:
                ms.wait_for(lambda: len(ms.message_persists_with_body(old_ids, nb["stdin_seq"])) == len(old_ids),
                            60, "Message persist deltas with body for the need-bodies ids")
            except Exception as e:  # noqa: BLE001
                nb["error"] = str(e)
            found = ms.message_persists_with_body(old_ids, nb["stdin_seq"])
            nb["message_persist_seq_with_body"] = [found.get(i) for i in old_ids]
            if not nb["precondition_old_messages_without_body"]:
                nb["result"] = "n/a: the old messages already had bodies before need-bodies"
            elif len(found) == len(old_ids):
                nb["result"] = "fetched on demand"
            else:
                nb["result"] = "FAILED: no body delta for every requested id"
            summary["need_bodies"] = nb
            ms.wait_quiescent(timeout=60)

        # Idle: let the calContacts thread (starts after 15 s) and the metadata threads run,
        # and sample memory.
        samples = []
        t_idle = time.monotonic()
        while time.monotonic() - t_idle < args.idle:
            if not ms.running:
                break
            samples.append(rss_kb(ms.proc.pid))
            time.sleep(5)
        summary["idle_seconds"] = round(time.monotonic() - t_idle)
        summary["still_running_after_idle"] = ms.running
        samples = [s for s in samples if s]
        if samples:
            summary["idle_rss_kb"] = {"min": min(samples), "max": max(samples), "last": samples[-1], "n": len(samples)}
        exit_code = ms.stop()
        summary["exit_code_after_sigterm"] = exit_code

        log = ms.log_path.read_text(errors="replace")
        engine_lines = [l for l in log.splitlines() if re.match(r"^\d+ \[", l)]
        summary["log_lines_by_thread"] = {}
        for l in engine_lines:
            m = re.match(r"^\d+ \[[^\]]+\] \[([^\]]+)\] \[([^\]]+)\]", l)
            if m:
                key = f"{m.group(1)}/{m.group(2)}"
                summary["log_lines_by_thread"][key] = summary["log_lines_by_thread"].get(key, 0) + 1
        interesting = re.compile(r"\[(metadata|metadataExpiration|calContacts|main)\]|Identity|identity|resolve-dav|Metadata|"
                                 r"Body sync window|Body backlog|Bodies:|critical|\[error\]")
        summary["identity_metadata_dav_body_log"] = [
            re.sub(r"^\d+ \[[^\]]+\] ", "", l)[:300] for l in engine_lines
            if interesting.search(l) and "Waking all workers" not in l and "is further in future" not in l][:80]
        summary["stderr"] = (work / "stderr.log").read_text(errors="replace")[-2000:]

        with ms.db() as c:
            summary["counts"] = {t: c.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0]
                                 for t in ("Message", "Thread", "Folder", "MessageBody", "MessageFolder", "Task", "Contact")}
        summary["transcript_lines"] = {
            f"{mode}/{d}": sum(1 for r in ms.transcript if r["mode"] == mode and r["dir"] == d)
            for mode in ("migrate", "sync") for d in ("stdin", "stdout")}

        summary = ms.scrub.value(summary)
        out = Path(args.out)
        out.mkdir(parents=True, exist_ok=True)
        if not args.no_fixtures:
            with open(out / f"{args.name}.jsonl", "w") as f:
                for r in ms.transcript:
                    f.write(json.dumps(r, ensure_ascii=False) + "\n")
            if args.schema:
                schema = subprocess.run(["sqlite3", str(ms.db_path), ".schema"], capture_output=True, text=True, check=True).stdout
                (out / "schema.sql").write_text(schema)
        (out / f"{args.name}.summary.json").write_text(json.dumps(summary, indent=2, ensure_ascii=False) + "\n")
        print(json.dumps({k: summary[k] for k in summary
                          if k not in ("identity_metadata_dav_body_log", "bodies_after_sync", "stderr")}, indent=2))
        print("artifacts:", work)
    finally:
        server.stop()


if __name__ == "__main__":
    main()
