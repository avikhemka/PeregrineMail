#!/usr/bin/env python3
"""Run the Mailspring-Sync engine (build/engine/mailsync) for one signed-in mailbox.

    python3 tools/m0/run_engine.py <email>                 # migrate, then sync until Ctrl-C
    python3 tools/m0/run_engine.py <email> --mode test     # IMAP + SMTP login check, then exit
    python3 tools/m0/run_engine.py <email> --mode reset    # delete this account's synced data (sync stopped first)
    python3 tools/m0/run_engine.py <email> --verbose       # engine logs IMAP/SMTP traffic too

Reads the descriptor written by oauth.py and the refresh token from the Keychain, builds the
account JSON the way Mailspring's onboarding does, and passes it (with identity `null`: no
Mailspring ID, so the metadata workers stay off) on the engine's stdin, as Mailspring's
mailsync-process.ts does, so tokens never appear in `ps`.

While syncing:
  - every stdout line (scrubbed) is appended to logs/<email>/deltas.jsonl (rotated at 64 MB)
  - one summary line per delta is printed (model counts, per-folder initial-sync progress)
  - lines typed on stdin are forwarded to the engine: a JSON packet such as
    {"type":"wake-workers"}, or a bare task {"__cls":"ChangeStarredTask",...} which is wrapped
    in queue-task. Shortcuts: :wake  :quit  :help
  - send_task.py can queue tasks from another terminal through run/<account id>.sock; that
    socket only forwards wake-workers, need-bodies and Change{Starred,Unread,Folder,Labels}Task,
    and every packet (terminal or socket) is shape-checked first: a wrong-typed envelope field
    makes the engine abort()
  - a refresh token the provider rotates (ProcessAccountSecretsUpdated) is saved to Keychain
  - offline is shown from ProcessState.connectionError (the process stays up while offline)
  - a token-endpoint refusal the engine retries forever (4xx other than 401/403/invalid_grant)
    is reported from its stderr exception lines, since it never exits for it
When the engine stops, the exit is classified by signal plus the last stderr exception: every
fatal runtime error is SIGABRT. --mode reset refuses to run while this account's sync is up.
The binary is launched by its absolute path; BUILD-INFO.txt beside it must list patches 0001
(IDENTITY_SERVER=disabled) and 0003 (no argv[0] check).
The engine's own log is engine/mailsync-<account id>.log.
"""
from __future__ import annotations

import argparse
import datetime as _dt
import json
import os
import re
import signal
import socket
import stat
import socketserver
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Optional

sys.path.insert(0, str(Path(__file__).resolve().parent))
import m0common as c  # noqa: E402

BUILD_HINT = "build the engine first: scripts/build-engine.sh"
STACK_FRAME_RE = re.compile(r"^\*\*\* +(\S+\.(cpp|hpp|h|mm?):\d+|0x[0-9a-f]+) ")

# The subset of Mailspring's LocalizedErrorStrings (mailsync-process.ts) that OAuth mailboxes hit.
ERROR_TEXT = {
    "ErrorConnection": "Connection error: could not reach the server / port.",
    "ErrorInvalidAccount": "The account is invalid, or the Inbox / All Mail folder could not be found.",
    "ErrorTLSNotAvailable": "TLS is not available.",
    "ErrorCertificate": "Certificate error.",
    "ErrorAuthentication": "Authentication error: the server rejected the login.",
    "ErrorGmailIMAPNotEnabled": "Gmail IMAP is not enabled for this account.",
    "ErrorGmailExceededBandwidthLimit": "Gmail bandwidth limit exceeded; try again later.",
    "ErrorGmailTooManySimultaneousConnections": "Too many simultaneous Gmail connections; close other IMAP clients.",
    "ErrorOutlookLoginViaWebBrowser": "Outlook says you must sign in via a web browser.",
    "ErrorNoImplementedAuthMethods": "The SMTP server does not offer an auth method the engine supports.",
    "ErrorSendMessageNotAllowed": "Sending is not enabled for this account.",
    "ErrorIdentityMissingFields": "Identity JSON is missing fields.",
}


# ----------------------------------------------------------------------------------------
# Engine binary
# ----------------------------------------------------------------------------------------


REQUIRED_PATCHES = {
    "0001": "optional identity server (IDENTITY_SERVER=disabled turns Mailspring's identity/metadata server off)",
    "0003": "executable-path check removed (upstream release builds exit 2 unless argv[0] contains 'mailspring')",
}


def find_engine() -> Path:
    binary = c.engine_binary()
    if not binary.exists():
        raise SystemExit(f"Engine binary not found at {binary}\n{BUILD_HINT}")
    if not os.access(binary, os.X_OK):
        raise SystemExit(f"Engine binary at {binary} is not executable\n{BUILD_HINT}")
    return binary.resolve()


def build_patches(binary: Path) -> Optional[set]:
    """Patch numbers listed in BUILD-INFO.txt next to the binary (scripts/build-engine.sh
    writes it), or None when there is no BUILD-INFO.txt."""
    info = binary.parent / "BUILD-INFO.txt"
    try:
        text = info.read_text()
    except OSError:
        return None
    return set(re.findall(r"^patch=(\d{4})-", text, re.M))


def check_engine_patches(binary: Path) -> Optional[str]:
    """None when the build is known to carry the patches M0 depends on; otherwise a warning
    (no BUILD-INFO.txt) or raises SystemExit (BUILD-INFO.txt lists them and some are missing)."""
    patches = build_patches(binary)
    if patches is None:
        return (f"warning: no BUILD-INFO.txt beside {binary}, so it is not known whether patches "
                f"{', '.join(sorted(REQUIRED_PATCHES))} are applied. Without 0003 the engine exits 2 at once; "
                f"without 0001 IDENTITY_SERVER=disabled is not understood. {BUILD_HINT}")
    missing = [f"{n} ({why})" for n, why in sorted(REQUIRED_PATCHES.items()) if n not in patches]
    if missing:
        raise SystemExit(f"{binary} was built without patch " + "; ".join(missing) + f".\n{BUILD_HINT}")
    return None


# ----------------------------------------------------------------------------------------
# Output helpers
# ----------------------------------------------------------------------------------------


def last_json_response(stdout: str) -> Optional[dict]:
    """Port of mailsync-process.ts lastJSONResponse: the last stdout line that parses."""
    for line in reversed(stdout.split("\n")):
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            return json.loads(line)
        except ValueError:
            continue
    return None


def extract_updated_refresh_token(obj: dict) -> Optional[str]:
    """The refresh token in a ProcessAccountSecretsUpdated delta, or None."""
    if not isinstance(obj, dict) or obj.get("modelClass") != "ProcessAccountSecretsUpdated":
        return None
    for m in obj.get("modelJSONs") or []:
        token = ((m or {}).get("settings") or {}).get("refresh_token")
        if isinstance(token, str) and token:
            return token
    return None


class RotatingJsonl:
    def __init__(self, path: Path, max_bytes: int = 64 * 1024 * 1024, backups: int = 5):
        self.path = path
        self.max_bytes = max_bytes
        self.backups = backups
        c.ensure_private_dir(path.parent)
        self._fh = open(path, "a", encoding="utf-8")
        os.chmod(path, 0o600)
        self._lock = threading.Lock()

    def write(self, line: str) -> None:
        with self._lock:
            self._fh.write(line.rstrip("\n") + "\n")
            self._fh.flush()
            if self._fh.tell() >= self.max_bytes:
                self._rotate()

    def _rotate(self) -> None:
        self._fh.close()
        for i in range(self.backups - 1, 0, -1):
            src = self.path.with_name(f"{self.path.name}.{i}")
            if src.exists():
                src.replace(self.path.with_name(f"{self.path.name}.{i + 1}"))
        self.path.replace(self.path.with_name(f"{self.path.name}.1"))
        self._fh = open(self.path, "a", encoding="utf-8")
        os.chmod(self.path, 0o600)

    def close(self) -> None:
        with self._lock:
            self._fh.close()


def folder_progress(local_status: dict) -> Optional[float]:
    """Initial-sync progress of one folder, 0..1, from its localStatus. The engine walks
    UIDs downward from uidnext; syncedMinUID <= 1 means the whole folder has been scanned."""
    if not isinstance(local_status, dict):
        return None
    uidnext = local_status.get("uidnext")
    smin = local_status.get("syncedMinUID")
    if not isinstance(smin, (int, float)):
        return None
    if smin <= 1:
        return 1.0
    if not isinstance(uidnext, (int, float)) or uidnext <= 1:
        return 0.0
    return max(0.0, min(1.0, 1.0 - (smin - 1) / (uidnext - 1)))


class DeltaSummary:
    """Keeps running totals of what the engine streamed and renders one line per delta."""

    def __init__(self):
        self.persisted: dict = {}   # modelClass -> set of ids
        self.unpersisted: dict = {}  # modelClass -> count
        self.folders: dict = {}  # id -> {"name", "role", "status"}
        self.workers: dict = {}
        self.connection_error = False
        self.deltas = 0

    # -- folders --
    def _note_folders(self, models: list) -> None:
        for m in models:
            if not isinstance(m, dict) or "id" not in m:
                continue
            self.folders[m["id"]] = {
                "name": m.get("path") or m.get("name") or m["id"],
                "role": m.get("role") or "",
                "status": m.get("localStatus") or {},
            }

    def folder_line(self, limit: int = 3) -> str:
        if not self.folders:
            return ""
        done, active = 0, []
        for f in self.folders.values():
            p = folder_progress(f["status"])
            busy = bool(f["status"].get("busy"))
            if p is not None and p >= 1.0 and not busy:
                done += 1
            else:
                active.append((f, p, busy))
        parts = [f"folders {done}/{len(self.folders)} synced"]
        active.sort(key=lambda x: (x[0]["role"] != "inbox", x[0]["role"] != "all", x[0]["name"]))
        for f, p, busy in active[:limit]:
            pct = "?" if p is None else f"{p * 100:.0f}%"
            bw = f["status"].get("bodiesWanted")
            bp = f["status"].get("bodiesPresent")
            bodies = f" bodies {bp}/{bw}" if isinstance(bw, int) and bw else ""
            parts.append(f"{c.safe_text(f['name'])} {pct}{bodies}{' busy' if busy and p == 1.0 else ''}")
        if len(active) > limit:
            parts.append(f"+{len(active) - limit} more")
        return " · ".join(parts)

    def counts_line(self) -> str:
        order = ["Message", "Thread", "Folder", "Label", "Contact", "Event", "Task"]
        keys = [k for k in order if k in self.persisted] + sorted(k for k in self.persisted if k not in order)
        return "  ".join(f"{k} {len(self.persisted[k]):,}" for k in keys)

    def handle(self, obj: dict) -> Optional[str]:
        """Returns the line to print for this stdout object (None to print nothing)."""
        if not isinstance(obj, dict):
            return None
        if obj.get("type") == "worker-state":
            worker = obj.get("worker", "?")
            if "handled" in obj:
                return f"engine handled {obj.get('count')}× {obj.get('handled')}"
            state = obj.get("state")
            prev = self.workers.get(worker)
            self.workers[worker] = state
            if state == prev:
                return None
            err = " (after an error)" if obj.get("error") else ""
            return f"worker {c.safe_text(worker)}: {c.safe_text(state)}{err}"
        cls = obj.get("modelClass")
        if not cls:
            if obj.get("error"):
                return f"engine error: {c.safe_text(obj.get('error'))}"
            return None
        models = obj.get("modelJSONs") or []
        if cls == "ProcessState":
            for m in models:
                ce = bool((m or {}).get("connectionError"))
                if ce != self.connection_error:
                    self.connection_error = ce
                    if ce:
                        return ("OFFLINE: ProcessState.connectionError is set; the engine cannot reach the mail or "
                                "token server and retries every 120 s (`:wake` retries now)")
                    return "online again: ProcessState.connectionError cleared"
            return None
        if cls == "ProcessAccountSecretsUpdated":
            return "provider rotated the refresh token; saved to Keychain"
        if cls.startswith("Process"):
            return f"{cls}"
        self.deltas += 1
        kind = obj.get("type", "?")
        if kind == "persist":
            ids = self.persisted.setdefault(cls, set())
            for m in models:
                if isinstance(m, dict) and "id" in m:
                    ids.add(m["id"])
            if cls == "Folder":
                self._note_folders(models)
        elif kind == "unpersist":
            self.unpersisted[cls] = self.unpersisted.get(cls, 0) + len(models)
        sign = "+" if kind == "persist" else "-"
        head = f"{sign}{cls} ×{len(models)}"
        tail = self.folder_line()
        return f"{head:<16} | {self.counts_line()}" + (f" | {tail}" if tail else "")


def classify_failure(text: str) -> str:
    """A readable cause and next step, from the engine's log / stderr / last JSON."""
    t = text or ""
    if "AADSTS65001" in t:
        return _refusal_advice(t)
    if "invalid_client" in t or "unauthorized_client" in t or "AADSTS700016" in t or "AADSTS7000218" in t:
        return ("The provider rejected the OAuth client (wrong client ID / secret, deleted client, or a "
                "confidential app). Check the client settings in the runbook, then sign in again: "
                "python3 tools/m0/oauth.py google|microsoft")
    if "AADSTS50194" in t:
        return ("The Entra app is single-tenant but the token URL is /common or /organizations. Sign in "
                "again with --tenant <tenant id>: python3 tools/m0/oauth.py microsoft --tenant <id>")
    auth_markers = ("invalid_grant", "invalid-xoauth2-resp", "AADSTS", "interaction_required", "consent_required",
                    "Invalid Response Code: 401", "Invalid Response Code: 403")
    if any(m in t for m in auth_markers):
        return ("The provider refused the stored refresh token (revoked, expired, or consent changed). "
                "Sign in again: python3 tools/m0/oauth.py google|microsoft")
    if "ErrorGmailIMAPNotEnabled" in t or "Required folder not found" in t or "ErrorInvalidAccount" in t:
        return ("Gmail IMAP looks disabled or All Mail is hidden from IMAP. Workspace admin: Apps > Google "
                "Workspace > Gmail > End User Access > enable IMAP; user: Gmail settings > Labels > All Mail "
                "'Show in IMAP'.")
    if "ErrorAuthentication" in t:
        return ("The IMAP/SMTP server rejected the OAuth login although a token was issued. Microsoft 365: "
                "IMAP (and SMTP AUTH, unless sending via Graph) must be enabled for the mailbox "
                "(Set-CASMailbox -ImapEnabled $true; Set-CASMailbox -SmtpClientAuthenticationDisabled $false). "
                "Otherwise re-run oauth.py.")
    if "ErrorConnection" in t or "Couldn't resolve" in t or "offline" in t.lower():
        return "Network problem reaching the mail servers. Check connectivity and retry."
    if "ErrorCertificate" in t or "ErrorTLSNotAvailable" in t:
        return "TLS / certificate problem talking to the mail server (proxy or captive portal?)."
    return "See the engine log for details."


EXC_LINE_RE = re.compile(r"^\*\*\* (\{.*\})\s*$")
TOKEN_URL_RE = re.compile(r"(oauth2/v\d(\.\d)?/token|googleapis\.com/oauth2/v4/token|oauth2\.googleapis\.com/token|/token\b)")


def parse_exception_line(line: str) -> Optional[dict]:
    """The JSON in a stderr '*** {...}' line: SyncException::toJSON (what, key, debuginfo,
    retryable, offline), printed by logCurrentExceptionWithStackTrace for every exception the
    workers catch, recovered from or not."""
    m = EXC_LINE_RE.match(line.strip())
    if not m:
        return None
    try:
        obj = json.loads(m.group(1))
    except ValueError:
        return None
    return obj if isinstance(obj, dict) and "key" in obj else None


def last_exception(text: str) -> Optional[dict]:
    last = None
    for line in (text or "").splitlines():
        obj = parse_exception_line(line)
        if obj is not None:
            last = obj
    return last


def _http_code(key: str) -> Optional[int]:
    m = re.match(r"Invalid Response Code: (\d{3})", key or "")
    return int(m.group(1)) if m else None


def token_refusal(exc: dict) -> Optional[dict]:
    """If exc is the OAuth token endpoint refusing a refresh, returns
    {"code", "grant", "retryable", "body"}. ValidateRequestResp raises it as
    "Invalid Response Code: <status>" with debuginfo "<url> RETURNED <body>"; it is
    non-retryable (the engine aborts) for 401, 403 or a body containing invalid_grant, and
    retryable otherwise: the worker then sleeps 120 s and asks again, forever, without exiting
    and without a connectionError."""
    if not isinstance(exc, dict):
        return None
    code = _http_code(str(exc.get("key", "")))
    debug = str(exc.get("debuginfo", ""))
    url = debug.split(" RETURNED ", 1)[0]
    if code is None or not (400 <= code < 500) or not TOKEN_URL_RE.search(url):
        return None
    body = debug.split(" RETURNED ", 1)[1] if " RETURNED " in debug else ""
    return {"code": code, "grant": "invalid_grant" in body, "retryable": bool(exc.get("retryable")),
            "body": body}


def _provider_error_summary(body: str) -> str:
    try:
        j = json.loads(body)
        if isinstance(j, dict):
            return f"{j.get('error')}: {str(j.get('error_description', ''))[:240]}"
    except ValueError:
        pass
    return body[:240]


def token_loop_notice(exc: dict) -> Optional[str]:
    """A message for a token refusal the engine will NOT exit on (it retries every 120 s)."""
    t = token_refusal(exc)
    if not t or not t["retryable"]:
        return None
    return (f"the token endpoint refused the refresh (HTTP {t['code']}: {_provider_error_summary(t['body'])}). "
            "The engine does not exit on this: it retries every 120 s and mail does not sync meanwhile. "
            + _refusal_advice(t["body"]) + " Stop with Ctrl-C once fixed and start again.")


def _refusal_advice(text: str) -> str:
    if "AADSTS65001" in text or "consent" in text.lower():
        return ("Consent is missing for a scope the engine asks for (IMAP.AccessAsUser.All + SMTP.Send on every "
                "mail-token refresh, also with Graph send): grant it in Entra, then sign in again: "
                "python3 tools/m0/oauth.py microsoft")
    if "AADSTS50194" in text:
        return "The Entra app is single-tenant: sign in again with --tenant <tenant id>."
    if any(k in text for k in ("invalid_client", "unauthorized_client", "AADSTS700016", "AADSTS7000218")):
        return ("The provider rejected the OAuth client (wrong client ID / secret, deleted client, or not a "
                "public client). Fix the client, then sign in again: python3 tools/m0/oauth.py google|microsoft")
    if "invalid_scope" in text or "AADSTS70011" in text:
        return "The provider rejected the requested scope; check the app's API permissions, then sign in again."
    return "Check the client registration (runbook section 1 or 2), then sign in again: python3 tools/m0/oauth.py google|microsoft"


def classify_exit(code: Optional[int], stderr_text: str = "", log_text: str = "", stopping: bool = False) -> tuple:
    """(category, message) for a finished `--mode sync` engine. The engine has no meaningful
    exit codes for runtime failures: every fatal path is abort(), i.e. SIGABRT (-6 here, 134
    in a shell), and the cause is the last '*** {json}' exception on stderr (also in the log).
    Categories: stopped, normal, config, unpatched, orphaned, reauth, consent, client, auth,
    certificate, tls, bad-packet, fatal, crash, signal, exit."""
    if code is None:
        return "running", "engine still running"
    if stopping and code in (0, -signal.SIGTERM, -signal.SIGINT, -signal.SIGKILL):
        return "stopped", "engine stopped"
    if code == 0:
        return "normal", "engine exited normally"
    if code == 1:
        return "config", ("engine exited 1: it refused its launch configuration (CONFIG_DIR_PATH, account or "
                          "identity JSON). " + classify_failure(stderr_text + "\n" + log_text))
    if code == 2:
        return "unpatched", ("engine exited 2: upstream's executable-path check, which patch 0003 removes. This "
                             "binary is not the patched build; " + BUILD_HINT)
    if code == 141:
        return "orphaned", "engine exited 141: it lost its stdin (the parent went away) for over 30 s"
    if code in (-signal.SIGSEGV, 139, -signal.SIGBUS, 138):
        return "crash", "engine crashed (segfault/bus error); see the stderr log for the stack trace"
    if code in (-signal.SIGABRT, 134):
        text = stderr_text + "\n" + log_text
        exc = last_exception(stderr_text) or last_exception(log_text) or {}
        key = str(exc.get("key", ""))
        what = str(exc.get("what", ""))
        debug = str(exc.get("debuginfo", ""))
        t = token_refusal(exc)
        if t:
            body = t["body"]
            if "AADSTS65001" in body:
                return "consent", "engine aborted: the token endpoint refused the refresh for missing consent. " + _refusal_advice(body)
            if t["grant"]:
                return "reauth", ("engine aborted: the provider refused the stored refresh token (invalid_grant: "
                                  "revoked, expired, password changed or consent withdrawn). Sign in again: "
                                  "python3 tools/m0/oauth.py google|microsoft")
            return "client", f"engine aborted: the token endpoint answered HTTP {t['code']}. " + _refusal_advice(body)
        if key == "invalid-xoauth2-resp":
            if "no longer does server-side token refresh" in debug:
                return "config", "engine aborted: the account has no refresh_client_id. Sign in again with oauth.py."
            if "AADSTS65001" in debug:
                return "consent", "engine aborted: " + _refusal_advice(debug)
            if any(k in debug for k in ("invalid_client", "unauthorized_client", "AADSTS700016", "AADSTS7000218")):
                return "client", "engine aborted: the provider returned an OAuth error. " + _refusal_advice(debug)
            return "reauth", ("engine aborted: the provider returned an OAuth error instead of an access token "
                              "(refresh token revoked or expired?). Sign in again: python3 tools/m0/oauth.py google|microsoft")
        if key == "ErrorAuthentication":
            return "auth", ("engine aborted after the third rejected IMAP login (about 2.5 min of retries). "
                            + classify_failure("ErrorAuthentication"))
        if key == "ErrorCertificate":
            return "certificate", ("engine aborted: the mail server's TLS certificate was not trusted (captive portal or "
                                   "TLS-intercepting proxy?). This is not a sign-in problem; retry on another network.")
        if key == "ErrorTLSNotAvailable":
            return "tls", "engine aborted: TLS/STARTTLS could not be negotiated with the mail server (proxy or captive portal?)."
        if "type_error" in what or "type_error" in text or "runListenOnMainThread" in text:
            return "bad-packet", ("engine aborted on a stdin packet with a wrong-typed or missing field (a tooling bug; "
                                  "the last packet sent is in deltas.jsonl as m0-sent).")
        return "fatal", "engine aborted on an unrecoverable error: " + classify_failure(f"{key} {debug}\n{text}")
    if code < 0:
        return "signal", f"engine killed by signal {-code}"
    return "exit", f"engine exited {code}: " + classify_failure(stderr_text + "\n" + log_text)


def explain_exit(code: int, context: str = "") -> str:
    """For the one-shot modes (migrate/test/reset): context is their stdout+stderr."""
    return classify_exit(code, context)[1]


def tail_text(path: Path, max_lines: int = 40, max_bytes: int = 256 * 1024) -> str:
    try:
        with open(path, "rb") as fh:
            fh.seek(0, os.SEEK_END)
            size = fh.tell()
            fh.seek(max(0, size - max_bytes))
            data = fh.read().decode("utf-8", "replace")
    except OSError:
        return ""
    return "\n".join(data.splitlines()[-max_lines:])


def ts() -> str:
    return _dt.datetime.now().strftime("%H:%M:%S")


MAX_PACKET_BYTES = 256 * 1024


def socket_alive(path: Path) -> bool:
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(2)
    try:
        s.connect(str(path))
        return True
    except OSError:
        return False
    finally:
        s.close()


def pidfile_path(account_id: str) -> Path:
    return c.run_dir() / f"{account_id}.pid"


def write_pidfile(account_id: str) -> Path:
    path = pidfile_path(account_id)
    c.ensure_private_dir(path.parent)
    path.write_text(f"{os.getpid()}\n")
    os.chmod(path, 0o600)
    return path


def remove_pidfile(path: Optional[Path]) -> None:
    try:
        if path and path.read_text().strip() == str(os.getpid()):
            path.unlink()
    except OSError:
        pass


def _pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def sync_running(account_id: str) -> Optional[str]:
    """Why this account's `run_engine.py <email>` sync looks alive, or None: its control
    socket answers, or its pid file names a live process."""
    sock = c.control_socket_path(account_id)
    if (sock.exists() or sock.is_symlink()) and socket_alive(sock):
        return f"its control socket {sock} answers"
    pf = pidfile_path(account_id)
    try:
        pid = int(pf.read_text().strip())
    except (OSError, ValueError):
        return None
    if pid != os.getpid() and _pid_alive(pid):
        return f"process {pid} from {pf} is running"
    return None


# ----------------------------------------------------------------------------------------
# Runner
# ----------------------------------------------------------------------------------------


class EngineRun:
    def __init__(self, email: str, mode: str, verbose: bool, quiet: bool, bodies: Optional[str] = None):
        self.desc = c.load_descriptor(email)
        self.email = self.desc["emailAddress"]
        self.mode = mode
        self.verbose = verbose
        self.quiet = quiet
        self.secret = c.keychain_get(self.email)
        if not self.secret or not self.secret.get("refresh_token"):
            cli = "google" if self.desc["provider"] == "gmail" else "microsoft"
            raise SystemExit(
                f"No refresh token in the Keychain for {self.email} (service {c.KEYCHAIN_SERVICE}).\n"
                f"Sign in again: python3 tools/m0/oauth.py {cli}"
            )
        self.scrub = c.Scrubber([self.secret.get("refresh_token"), self.secret.get("client_secret")])
        self.binary = find_engine()
        self.argv0 = self.binary  # absolute path; patch 0003 removed the argv[0] check
        warning = check_engine_patches(self.binary)
        if warning:
            print(warning, file=sys.stderr)
        c.ensure_private_dir(c.engine_config_dir())
        self.env = c.engine_env(self.desc, self.secret.get("client_secret"), bodies=bodies)
        self.log_dir = c.ensure_private_dir(c.logs_dir() / self.email)
        self.engine_log = c.engine_config_dir() / f"mailsync-{self.desc['id']}.log"
        self.proc: Optional[subprocess.Popen] = None
        self._stdin_lock = threading.Lock()
        self.summary = DeltaSummary()
        self.stderr_tail: list = []
        self.stopping = False
        self.token_loops: dict = {}

    # -- one-shot modes --
    def stdin_payload(self) -> str:
        account = c.build_account_json(self.desc, self.secret["refresh_token"])
        return json.dumps(account) + "\nnull\n"

    def migrate(self) -> bool:
        r = subprocess.run([str(self.argv0), "--mode", "migrate"], env=self.env, capture_output=True,
                           text=True, timeout=1800)
        out = self.scrub.scrub(r.stdout + r.stderr)
        resp = last_json_response(r.stdout)
        if r.returncode != 0 or not resp or resp.get("error") is not None:
            print(f"Database migration failed — {explain_exit(r.returncode, out)}", file=sys.stderr)
            print(c.safe_text(out[-2000:], keep_newlines=True), file=sys.stderr)
            return False
        notes = " ".join(l.strip() for l in r.stdout.splitlines() if l.strip() and not l.strip().startswith("{"))
        if notes:
            print(f"migrate: {c.safe_text(self.scrub.scrub(notes))[:300]}", flush=True)
        return True

    def run_oneshot(self) -> int:
        args = [str(self.argv0), "--mode", self.mode] + (["--verbose"] if self.verbose else [])
        proc = subprocess.Popen(args, env=self.env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, text=True)
        try:
            out, err = proc.communicate(self.stdin_payload(), timeout=300)
        except subprocess.TimeoutExpired:
            proc.kill()
            out, err = proc.communicate()
            print("engine did not finish within 300s", file=sys.stderr)
        resp = last_json_response(out) or {}
        self._maybe_save_token_from_test(resp)
        scrubbed_log = self.scrub.scrub(str(resp.get("log") or ""))
        if self.mode == "test":
            log_path = self.log_dir / "test-mode.log"
            log_path.write_text(scrubbed_log + ("\n--- stderr ---\n" + self.scrub.scrub(err) if err.strip() else ""))
            os.chmod(log_path, 0o600)
        if proc.returncode == 0 and resp.get("error") is None and resp:
            if self.mode == "test":
                print(f"PASS  {self.email}: IMAP and SMTP sign-in work "
                      f"({self.desc['settings']['imap_host']}, "
                      f"{'Graph send' if self.desc['settings'].get('graph_send') else self.desc['settings']['smtp_host']})")
                if self.verbose:
                    print(c.safe_text(scrubbed_log, keep_newlines=True))
                print(f"Next: python3 tools/m0/run_engine.py {self.email}")
            else:
                print(f"{self.mode}: done for {self.email}")
            return 0
        error = resp.get("error")
        if not resp:
            print(f"FAIL  {self.email}: {explain_exit(proc.returncode, self.scrub.scrub(out + err))}", file=sys.stderr)
            print(c.safe_text(self.scrub.scrub((out + "\n" + err).strip())[-3000:], keep_newlines=True), file=sys.stderr)
            return proc.returncode or 1
        svc = f" ({str(resp.get('error_service')).upper()})" if resp.get("error_service") else ""
        text = ERROR_TEXT.get(error, error)
        print(f"FAIL  {self.email}: {c.safe_text(text)}{c.safe_text(svc)}", file=sys.stderr)
        if resp.get("error_advice"):
            print(f"      {c.safe_text(self.scrub.scrub(str(resp['error_advice'])))}", file=sys.stderr)
        print(f"      {classify_failure(str(error) + ' ' + scrubbed_log)}", file=sys.stderr)
        tail = "\n".join(scrubbed_log.splitlines()[-30:])
        if tail:
            print("--- engine log (last 30 lines, scrubbed) ---", file=sys.stderr)
            print(c.safe_text(tail, keep_newlines=True), file=sys.stderr)
        if self.mode == "test":
            print(f"(full log: {self.log_dir / 'test-mode.log'})", file=sys.stderr)
        return proc.returncode or 1

    def _maybe_save_token_from_test(self, resp: dict) -> None:
        account = resp.get("account") if isinstance(resp, dict) else None
        token = ((account or {}).get("settings") or {}).get("refresh_token")
        if token and token != self.secret.get("refresh_token"):
            self._save_refresh_token(token)

    def _save_refresh_token(self, token: str) -> None:
        self.scrub.add(token)
        updated = dict(self.secret)
        updated["refresh_token"] = token
        try:
            c.keychain_set(self.email, updated)
            self.secret = updated
        except c.KeychainError as e:
            print(f"warning: could not save the rotated refresh token: {e}", file=sys.stderr)

    # -- sync --
    def send(self, packet: dict) -> None:
        if not self.proc or self.proc.poll() is not None:
            raise RuntimeError("engine is not running")
        line = json.dumps(packet)
        with self._stdin_lock:
            self.proc.stdin.write(line + "\n")
            self.proc.stdin.flush()
        self.jsonl.write(json.dumps({"type": "m0-sent", "t": time.time(), "packet": self.scrub.scrub_obj(packet)}))

    def _print(self, msg: str) -> None:
        print(f"{ts()} {msg}", flush=True)

    def _read_stdout(self) -> None:
        for raw in self.proc.stdout:
            line = raw.rstrip("\n")
            if not line.strip():
                continue
            obj = None
            if line.lstrip().startswith("{"):
                try:
                    obj = json.loads(line)
                except ValueError:
                    obj = None
            if obj is None:
                self.jsonl.write(json.dumps({"type": "m0-stdout-text", "t": time.time(), "text": self.scrub.scrub(line)}))
                if not self.quiet and "Waiting for" not in line:
                    self._print("engine: " + c.safe_text(self.scrub.scrub(line))[:300])
                continue
            token = extract_updated_refresh_token(obj)
            if token:
                self._save_refresh_token(token)
            self.jsonl.write(self.scrub.scrub(line))
            msg = self.summary.handle(obj)
            if msg and (not self.quiet or msg.startswith("OFFLINE") or msg.startswith("online again")):
                self._print(c.safe_text(self.scrub.scrub(msg)))

    def _read_stderr(self) -> None:
        path = self.log_dir / "engine-stderr.log"
        with open(path, "a", encoding="utf-8") as fh:
            os.chmod(path, 0o600)
            for raw in self.proc.stderr:
                line = self.scrub.scrub(raw.rstrip("\n"))
                fh.write(line + "\n")
                fh.flush()
                self.stderr_tail = (self.stderr_tail + [line])[-200:]
                # The engine prints every exception it catches (also ones it recovers from) as a
                # "*** Mailspring Sync" block plus a stack trace; show just the exception itself.
                if line.startswith("*** {"):
                    print(f"{ts()} engine exception: {c.safe_text(line[4:304])}", file=sys.stderr, flush=True)
                    self._note_exception(parse_exception_line(line))

    def _note_exception(self, exc: Optional[dict]) -> None:
        """Token refusals the engine retries forever (no exit, no connectionError) are only
        visible here: say so on the first one and every 5th repeat."""
        notice = token_loop_notice(exc) if exc else None
        if not notice:
            return
        sig = notice[:120]
        n = self.token_loops[sig] = self.token_loops.get(sig, 0) + 1
        if n == 1 or n % 5 == 0:
            again = f" (seen {n}×)" if n > 1 else ""
            print(f"{ts()} SIGN-IN PROBLEM{again}: {c.safe_text(self.scrub.scrub(notice))}", file=sys.stderr, flush=True)

    def _read_terminal(self) -> None:
        for raw in sys.stdin:
            line = raw.strip()
            if not line:
                continue
            if line in (":q", ":quit", ":exit"):
                self.stop()
                return
            if line in (":h", ":help", "help"):
                print("Type a JSON packet, a bare task with __cls, or :wake / :quit. "
                      "See tools/m0/send_task.py --help for ready-made tasks.", flush=True)
                continue
            try:
                if line == ":wake":
                    packet = {"type": "wake-workers"}
                else:
                    packet = c.normalize_packet(json.loads(line), self.desc["id"])
                self.send(packet)
                tid = packet.get("task", {}).get("id")
                self._print(f"sent {packet['type']}" + (f" {packet['task']['__cls']} id={tid}" if tid else ""))
            except (ValueError, RuntimeError) as e:
                print(f"not sent: {e}", file=sys.stderr, flush=True)
        # stdin closed (e.g. piped input ran out): keep the engine's stdin open regardless.

    def _serve_socket(self) -> None:
        path = c.control_socket_path(self.desc["id"])
        c.ensure_private_dir(path.parent)
        st = os.lstat(path.parent)
        if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077:
            self._print(f"warning: {path.parent} is not a private directory owned by you; send_task.py socket disabled")
            return
        if path.exists() or path.is_symlink():
            # Another run_engine for this account still listening?
            if socket_alive(path):
                self._print(f"warning: another run_engine.py is already serving {path}; send_task.py goes there")
                return
            path.unlink()
        runner = self

        class Handler(socketserver.StreamRequestHandler):
            timeout = 30

            def handle(self):
                while True:
                    raw = self.rfile.readline(MAX_PACKET_BYTES + 1)
                    if not raw:
                        return
                    try:
                        if len(raw) > MAX_PACKET_BYTES:
                            raise ValueError(f"packet longer than {MAX_PACKET_BYTES} bytes")
                        packet = c.validate_control_packet(json.loads(raw.decode("utf-8")), runner.desc["id"])
                        runner.send(packet)
                        tid = packet.get("task", {}).get("id", "")
                        runner._print(f"queued from send_task.py: {packet['type']} "
                                      f"{packet.get('task', {}).get('__cls', '')} {c.safe_text(tid)}".rstrip())
                        self.wfile.write(json.dumps({"ok": True, "taskId": tid}).encode() + b"\n")
                    except Exception as e:  # report every failure to the client
                        self.wfile.write(json.dumps({"ok": False, "error": str(e)}).encode() + b"\n")
                        if len(raw) > MAX_PACKET_BYTES:
                            return

        old_umask = os.umask(0o177)
        try:
            self.server = socketserver.ThreadingUnixStreamServer(str(path), Handler)
        finally:
            os.umask(old_umask)
        self.socket_path = path
        self.server.daemon_threads = True
        self.server.serve_forever(poll_interval=0.5)

    def stop(self) -> None:
        self.stopping = True
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()

    def run_sync(self) -> int:
        self.jsonl = RotatingJsonl(self.log_dir / "deltas.jsonl")
        args = [str(self.argv0), "--mode", "sync"] + (["--verbose"] if self.verbose else [])
        self.proc = subprocess.Popen(args, env=self.env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.PIPE, text=True, bufsize=1)
        with self._stdin_lock:
            self.proc.stdin.write(self.stdin_payload())
            self.proc.stdin.flush()
        self.socket_path = None
        self.server = None
        self.pidfile = write_pidfile(self.desc["id"])
        threads = [
            threading.Thread(target=self._read_stdout, daemon=True),
            threading.Thread(target=self._read_stderr, daemon=True),
            threading.Thread(target=self._serve_socket, daemon=True),
        ]
        if sys.stdin and not sys.stdin.closed:
            threads.append(threading.Thread(target=self._read_terminal, daemon=True))
        for t in threads:
            t.start()

        def on_signal(signum, frame):
            if self.stopping:
                self.proc.kill()
            self.stop()

        signal.signal(signal.SIGTERM, on_signal)
        signal.signal(signal.SIGINT, on_signal)
        self._print(f"syncing {self.email} (account {self.desc['id']}, pid {self.proc.pid}); Ctrl-C to stop")
        self._print(f"deltas → {self.log_dir / 'deltas.jsonl'}; engine log → {self.engine_log}")
        self._print(f"queue tasks: type JSON here, or python3 tools/m0/send_task.py {self.email} --help")

        while True:
            try:
                code = self.proc.wait(timeout=0.5)
                break
            except subprocess.TimeoutExpired:
                continue
        threads[0].join(timeout=5)
        threads[1].join(timeout=2)
        for pipe in (self.proc.stdin, self.proc.stdout, self.proc.stderr):
            try:
                pipe.close()
            except (OSError, ValueError):
                pass
        if self.server:
            self.server.shutdown()
            self.server.server_close()
        if self.socket_path and self.socket_path.exists():
            self.socket_path.unlink()
        remove_pidfile(self.pidfile)
        self.jsonl.close()

        stderr_text = self.scrub.scrub("\n".join(self.stderr_tail))
        log_text = self.scrub.scrub(tail_text(self.engine_log, 200))
        category, message = classify_exit(code, stderr_text, log_text, stopping=self.stopping)
        if category == "stopped":
            self._print(f"stopped. Summary: {self.summary.counts_line()}")
            self._print("evidence: python3 tools/m0/status.py")
            return 0
        print(f"\n{ts()} [{category}] {c.safe_text(message)}", file=sys.stderr)
        tail = "\n".join(l for l in log_text.splitlines()[-120:] if not STACK_FRAME_RE.match(l))
        tail = "\n".join(tail.splitlines()[-25:])
        if tail:
            print(f"--- {self.engine_log.name} (last 25 lines, scrubbed) ---\n{c.safe_text(tail, keep_newlines=True)}",
                  file=sys.stderr)
        return code if code > 0 else 1


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("email", help="Signed-in address (see ~/Library/Application Support/Peregrine-M0/accounts)")
    p.add_argument("--mode", choices=["sync", "test", "reset"], default="sync")
    p.add_argument("--verbose", action="store_true", help="Engine logs all IMAP/SMTP traffic (except AUTH payloads)")
    p.add_argument("--quiet", action="store_true", help="Do not print a line per delta")
    p.add_argument("--no-migrate", action="store_true", help="Skip `--mode migrate` before sync")
    p.add_argument("--bodies", metavar="all|DAYS",
                   help="Background body download window (BODY_SYNC_MAX_AGE_DAYS); engine default 90 days")
    args = p.parse_args(argv)
    if args.bodies and args.bodies != "all" and not args.bodies.isdigit():
        p.error("--bodies takes 'all' or a number of days")

    if args.mode == "reset":
        desc = c.load_descriptor(args.email)
        why = sync_running(desc["id"])
        if why:
            print(f"Refusing --mode reset: the sync for {desc['emailAddress']} is still running ({why}).\n"
                  "Reset deletes every row of the account under a live writer. Stop that run_engine.py "
                  "first (Ctrl-C in its terminal), then run the reset again.", file=sys.stderr)
            return 3
    runner = EngineRun(args.email, args.mode, args.verbose, args.quiet, args.bodies)
    # The client runs `--mode migrate` before every launch; it is the only mode that creates
    # or upgrades the schema.
    if not args.no_migrate and not runner.migrate():
        return 1
    if args.mode in ("test", "reset"):
        return runner.run_oneshot()
    return runner.run_sync()


if __name__ == "__main__":
    sys.exit(main())
