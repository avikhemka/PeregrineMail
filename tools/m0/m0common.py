"""Shared helpers for the Peregrine M0 tooling (oauth.py, run_engine.py, status.py, send_task.py).

Python 3.9+ standard library only. Everything that touches secrets lives here so the rules
are in one place:

- Refresh tokens and the Google client secret live only in the macOS Keychain (generic
  password, service "peregrine-m0", account = email address). They are handed to the engine
  on its stdin, never on argv (argv is visible to every local user through `ps`).
- Nothing the tools print or write to disk passes through without `Scrubber.scrub`, and text
  that comes from mail, servers or providers goes through `safe_text` before it reaches a
  terminal (no escape sequences).

Keychain limits (M0 only): the items are written with /usr/bin/security, so the application
on each item's ACL is /usr/bin/security itself. Any process running as the same user can run
`security find-generic-password -s peregrine-m0 -a <email> -w` and read the refresh token
(and the Google client secret) with no prompt. That is the same protection as a 0600 file in
an unlocked login session: the user boundary is the only boundary. Keeping the tokens out of
argv, logs and the descriptors is still worth it; it is not protection from other same-user
processes. The shipping app writes these items from its signed binary through the Security
framework, with an ACL / access group that trusts only Peregrine (and the engine), and
deletes any existing item before writing so it never inherits a pre-created item's ACL.
keychain_set below does that delete-first step too.

The account JSON mirrors what Mailspring's onboarding builds
(third_party/Mailspring/app/internal_packages/onboarding/lib/onboarding-helpers.ts):
buildGmailAccountFromAuthResponse / buildMicrosoftAccountFromAuthResponse +
expandAccountForSetup + finalizeAndValidateAccount.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import secrets
import subprocess
import time
from pathlib import Path
from typing import Iterable, Optional

# ----------------------------------------------------------------------------------------
# Paths
# ----------------------------------------------------------------------------------------

REPO_ROOT = Path(__file__).resolve().parents[2]
KEYCHAIN_SERVICE = "peregrine-m0"


def m0_home() -> Path:
    """~/Library/Application Support/Peregrine-M0, overridable for tests."""
    override = os.environ.get("PEREGRINE_M0_HOME")
    if override:
        return Path(override).expanduser()
    return Path.home() / "Library" / "Application Support" / "Peregrine-M0"


def accounts_dir() -> Path:
    return m0_home() / "accounts"


def engine_config_dir() -> Path:
    """CONFIG_DIR_PATH for mailsync: holds edgehill.db, mailsync-<id>.log, files/."""
    return m0_home() / "engine"


def logs_dir() -> Path:
    return m0_home() / "logs"


def run_dir() -> Path:
    return m0_home() / "run"


def engine_db_path() -> Path:
    return engine_config_dir() / "edgehill.db"


def engine_binary() -> Path:
    override = os.environ.get("PEREGRINE_MAILSYNC")
    if override:
        return Path(override).expanduser()
    return REPO_ROOT / "build" / "engine" / "mailsync"


def ensure_private_dir(path: Path) -> Path:
    path.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(path, 0o700)
    except OSError:
        pass
    return path


def descriptor_path(email: str) -> Path:
    return accounts_dir() / f"{email.lower()}.json"


def check_private_socket(path: Path) -> None:
    """Raises PermissionError unless the socket and its directory belong to this user and the
    directory is not writable by group / others. Used before connecting, so a socket another
    user pre-created (the /tmp fallback below) never receives a packet."""
    import stat as _stat

    uid = os.getuid()
    try:
        dst = os.lstat(path.parent)
    except FileNotFoundError:
        raise FileNotFoundError(f"no directory {path.parent}")
    if not _stat.S_ISDIR(dst.st_mode) or dst.st_uid != uid or dst.st_mode & 0o022:
        raise PermissionError(f"{path.parent} is not a private directory owned by you; refusing to use it")
    st = os.lstat(path)  # FileNotFoundError when nothing listens
    if not _stat.S_ISSOCK(st.st_mode) or st.st_uid != uid:
        raise PermissionError(f"{path} is not a socket owned by you; refusing to connect")


def control_socket_path(account_id: str) -> Path:
    """AF_UNIX paths are limited to 104 bytes on macOS: key by the 8-char account id, and
    fall back to a private directory under /tmp when the home path is too long."""
    path = run_dir() / f"{account_id}.sock"
    if len(str(path).encode()) <= 100:
        return path
    return Path("/tmp") / f"peregrine-m0-{os.getuid()}" / f"{account_id}.sock"


# ----------------------------------------------------------------------------------------
# PKCE (RFC 7636) and OAuth state
# ----------------------------------------------------------------------------------------


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode("ascii").rstrip("=")


def make_pkce_pair() -> tuple:
    """Returns (verifier, challenge). 32 random bytes -> a 43-char verifier, the RFC minimum,
    exactly as Mailspring's onboarding-constants.ts does; challenge is S256."""
    verifier = _b64url(secrets.token_bytes(32))
    return verifier, pkce_challenge(verifier)


def pkce_challenge(verifier: str) -> str:
    return _b64url(hashlib.sha256(verifier.encode("ascii")).digest())


def make_state() -> str:
    return _b64url(secrets.token_bytes(32))


# ----------------------------------------------------------------------------------------
# Provider constants (mirroring Mailspring's choices)
# ----------------------------------------------------------------------------------------

GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth"
GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token"
GOOGLE_USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo"

# Mailspring GMAIL_SCOPES: mail.google.com (IMAP/SMTP XOAUTH2), userinfo.email/profile, and
# contacts + calendar, which the engine's GoogleContactsWorker (People API) and DAVWorker
# (Google CalDAV) use with the same refresh token. "email"/"profile" are the OIDC aliases of
# userinfo.email/userinfo.profile.
GOOGLE_MAIL_SCOPES = ["openid", "email", "profile", "https://mail.google.com/"]
GOOGLE_CALCONTACTS_SCOPES = [
    "https://www.googleapis.com/auth/contacts",
    "https://www.googleapis.com/auth/calendar",
]


def microsoft_authority(tenant: str) -> str:
    return f"https://login.microsoftonline.com/{tenant}/oauth2/v2.0"


GRAPH_ME_URL = "https://graph.microsoft.com/v1.0/me"

# Mailspring O365_SCOPES / O365_GRAPH_SEND_SCOPES. The authorize request asks for all of
# them (one consent screen across both resources); the code exchange may only ask for one
# resource, so like Mailspring it asks for the Graph ones and the engine later trades the
# refresh token for an outlook.office.com token (IMAP/SMTP) at refresh time
# (NetworkRequestUtils.cpp MakeOAuthRefreshRequest).
MS_BASE_SCOPES = ["openid", "email", "profile", "offline_access", "User.Read"]
MS_OUTLOOK_SCOPES = [
    "https://outlook.office.com/IMAP.AccessAsUser.All",
    "https://outlook.office.com/SMTP.Send",
]
MS_CALCONTACTS_SCOPES = [
    "Contacts.ReadWrite",
    "Contacts.ReadWrite.Shared",
    "Calendars.ReadWrite",
    "Calendars.ReadWrite.Shared",
]
MS_GRAPH_SEND_SCOPES = ["Mail.ReadWrite", "Mail.Send"]


def google_scopes(mail_only: bool = False) -> list:
    return GOOGLE_MAIL_SCOPES + ([] if mail_only else GOOGLE_CALCONTACTS_SCOPES)


def microsoft_scopes(mail_only: bool = False, graph_send: bool = True) -> list:
    scopes = list(MS_BASE_SCOPES)
    if not mail_only:
        scopes += MS_CALCONTACTS_SCOPES
    scopes += MS_OUTLOOK_SCOPES
    if graph_send:
        scopes += MS_GRAPH_SEND_SCOPES
    return scopes


def microsoft_exchange_scopes(scopes: Iterable[str]) -> list:
    """The code exchange asks for everything except the outlook.office.com resource."""
    return [s for s in scopes if not s.startswith("https://outlook.office.com")]


def grants_graph_send(scope: Optional[str]) -> bool:
    """Port of onboarding-helpers.ts grantsGraphSend."""
    granted = set()
    for s in (scope or "").split(" "):
        if not s or s.startswith("https://outlook.office.com/"):
            continue
        granted.add(s.split("/")[-1].lower())
    return "mail.send" in granted and "mail.readwrite" in granted


# Server settings. Workspace domains match the Mailcore "gmail" template by MX
# (imap.gmail.com:993 SSL, smtp.gmail.com:587 STARTTLS); Microsoft 365 tenants fall through
# to the Mailspring "office365" template.
SERVER_SETTINGS = {
    "gmail": {
        "imap_host": "imap.gmail.com",
        "imap_port": 993,
        "imap_security": "SSL / TLS",
        "smtp_host": "smtp.gmail.com",
        "smtp_port": 587,
        "smtp_security": "STARTTLS",
    },
    "office365": {
        "imap_host": "outlook.office365.com",
        "imap_port": 993,
        "imap_security": "SSL / TLS",
        "smtp_host": "smtp.office365.com",
        "smtp_port": 587,
        "smtp_security": "STARTTLS",
    },
}

# Mailspring uses provider "office365" for Microsoft 365 work/school accounts
# (buildO365AccountFromAuthResponse) and "outlook" only for personal Microsoft accounts. The
# engine treats both the same for token refresh (NetworkRequestUtils.cpp: office365 || outlook).
PROVIDER_FOR_CLI = {"google": "gmail", "microsoft": "office365"}

# settings.container_folder (Account::containerFolder). The engine creates its helper folder
# <container>/Snoozed (a nested label on Gmail, a folder on Microsoft 365) on every folder-list
# pass when no folder has role "snoozed" (SyncWorker::syncFoldersAndLabels). Peregrine keeps
# helper folders because server-side snooze needs that folder, but names the parent
# "Peregrine" instead of Mailspring's default. Notes from the engine source:
#   - "" or "Mailspring" means the default; other values are split on "/" (keep it one
#     component: multi-level names may never match on servers whose delimiter is ".").
#   - existing "[Mailspring]/Snoozed" or "Mailspring/Snoozed" folders still win, so a mailbox
#     that already has one keeps using it and no Peregrine/Snoozed is created.
#   - any non-empty value also makes a top-level folder named exactly "All Mail" count as a
#     duplicate view (a Proton Bridge workaround). Gmail's is "[Gmail]/All Mail", not affected.
#   - settings.create_helper_folders=false would stop the creation, and snooze with it.
# Mailspring's onboarding sets it the same way: applyContainerFolderDefault fills an empty
# settings.container_folder from the "Default Container Folder" preference.
CONTAINER_FOLDER = "Peregrine"


def id_for_account(email: str, settings: dict) -> str:
    """Port of onboarding-helpers.ts idForAccount: sha256(email + JSON.stringify({...}))[:8].
    JSON.stringify drops undefined keys, so do the same with None."""
    critical = {}
    for key in ("imap_username", "imap_host", "smtp_username", "smtp_host"):
        if settings.get(key) is not None:
            critical[key] = settings[key]
    blob = email + json.dumps(critical, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(blob.encode("utf-8")).hexdigest()[:8]


def build_settings(provider: str, email: str, client_id: str, graph_send: bool = False) -> dict:
    """Non-secret account settings (no refresh_token). Order mirrors Mailspring: the
    OAuth fields first, then the template defaults."""
    if provider not in SERVER_SETTINGS:
        raise ValueError(f"unsupported provider {provider!r}")
    t = SERVER_SETTINGS[provider]
    settings = {"refresh_client_id": client_id}
    if provider == "office365":
        settings["graph_send"] = bool(graph_send)
    settings.update(
        {
            "imap_host": t["imap_host"],
            "imap_port": t["imap_port"],
            "imap_username": email,
            "imap_security": t["imap_security"],
            "imap_allow_insecure_ssl": False,
            "smtp_host": t["smtp_host"],
            "smtp_port": t["smtp_port"],
            "smtp_username": email,
            "smtp_security": t["smtp_security"],
            "smtp_allow_insecure_ssl": False,
            "container_folder": CONTAINER_FOLDER,
        }
    )
    return settings


def make_descriptor(
    provider: str,
    email: str,
    name: str,
    client_id: str,
    scopes: list,
    granted_scope: str = "",
    tenant: Optional[str] = None,
    graph_send: bool = False,
) -> dict:
    """The non-secret account descriptor written to accounts/<email>.json."""
    settings = build_settings(provider, email, client_id, graph_send=graph_send)
    desc = {
        "schema": 1,
        "id": id_for_account(email, settings),
        "provider": provider,
        "emailAddress": email,
        "name": name or "",
        "client_id": client_id,
        "requested_scopes": scopes,
        "granted_scope": granted_scope or "",
        "settings": settings,
        "keychain_service": KEYCHAIN_SERVICE,
        "authed_at": int(time.time()),
    }
    if provider == "office365":
        desc["tenant"] = tenant or "organizations"
    return desc


def build_account_json(descriptor: dict, refresh_token: str) -> dict:
    """The --account JSON for mailsync, as Mailspring's Account.toJSON() would serialise it."""
    if not refresh_token:
        raise ValueError("refresh token is empty")
    settings = dict(descriptor["settings"])
    if not settings.get("container_folder"):
        # Descriptors written before the container decision carry "".
        settings["container_folder"] = CONTAINER_FOLDER
    settings["refresh_token"] = refresh_token
    email = descriptor["emailAddress"]
    return {
        "id": descriptor["id"],
        "__cls": "Account",
        "name": descriptor.get("name") or "",
        "provider": descriptor["provider"],
        "emailAddress": email,
        "settings": settings,
        "label": email,
        "autoaddress": {"type": "bcc", "value": ""},
        "aliases": [],
        "syncState": "ok",
        "authedAt": descriptor.get("authed_at", 0),
        "color": "",
    }


def engine_env(descriptor: dict, client_secret: Optional[str], base: Optional[dict] = None,
               bodies: Optional[str] = None) -> dict:
    """Environment for mailsync (mailsync-process.ts _spawnProcess, minus the Mailspring ids).
    bodies: BODY_SYNC_MAX_AGE_DAYS (patches/engine/0002): None = engine default (90 days),
    "all", or a number of days."""
    env = dict(os.environ if base is None else base)
    env.pop("BODY_SYNC_MAX_AGE_DAYS", None)
    if bodies:
        env["BODY_SYNC_MAX_AGE_DAYS"] = str(bodies)
    env["CONFIG_DIR_PATH"] = str(engine_config_dir())
    # Peregrine never talks to Mailspring's identity server. Upstream main() refuses to start
    # without a non-empty value; patches/engine/0001 treats "disabled" as off (no metadata
    # sync, no DAV host lookup). With --identity null the metadata workers exit at once anyway.
    env["IDENTITY_SERVER"] = "disabled"
    env["WORKER_STATE_EVENTS"] = "1"
    for key in ("GMAIL_CLIENT_ID", "GMAIL_CLIENT_SECRET", "MS_OAUTH_TOKEN_URL"):
        env.pop(key, None)
    if descriptor["provider"] == "gmail":
        # The engine adds client_secret to the refresh request only when refresh_client_id
        # equals GMAIL_CLIENT_ID (NetworkRequestUtils.cpp MakeOAuthRefreshRequest).
        env["GMAIL_CLIENT_ID"] = descriptor["client_id"]
        if client_secret:
            env["GMAIL_CLIENT_SECRET"] = client_secret
    else:
        # The engine defaults to /common, which single-tenant app registrations reject.
        env["MS_OAUTH_TOKEN_URL"] = microsoft_authority(descriptor.get("tenant") or "organizations") + "/token"
    return env


# ----------------------------------------------------------------------------------------
# Descriptors
# ----------------------------------------------------------------------------------------


def save_descriptor(desc: dict) -> Path:
    ensure_private_dir(accounts_dir())
    path = descriptor_path(desc["emailAddress"])
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(desc, indent=2) + "\n")
    os.chmod(tmp, 0o600)
    tmp.replace(path)
    return path


def load_descriptor(email: str) -> dict:
    path = descriptor_path(email)
    if not path.exists():
        known = ", ".join(sorted(p.stem for p in accounts_dir().glob("*.json"))) or "none"
        raise SystemExit(
            f"No account descriptor for {email} at {path}.\n"
            f"Sign in first: python3 tools/m0/oauth.py google|microsoft   (known accounts: {known})"
        )
    return json.loads(path.read_text())


def list_descriptors() -> list:
    if not accounts_dir().exists():
        return []
    out = []
    for p in sorted(accounts_dir().glob("*.json")):
        try:
            out.append(json.loads(p.read_text()))
        except (OSError, ValueError):
            continue
    return out


# ----------------------------------------------------------------------------------------
# Keychain (via /usr/bin/security). Secrets go in on stdin (`security -i`), never argv.
# ----------------------------------------------------------------------------------------


class KeychainError(RuntimeError):
    pass


# See the module docstring: any same-user process can read these items through the security
# CLI without a prompt. M0 only; the app writes them from its signed binary with an ACL.


def _security_quote(value: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9@._+:/=\- ]*", value):
        raise KeychainError(f"refusing to pass unusual characters to security: {value!r}")
    return '"' + value + '"'


def encode_secret(payload: dict) -> str:
    return base64.b64encode(json.dumps(payload, separators=(",", ":")).encode("utf-8")).decode("ascii")


def decode_secret(blob: str) -> dict:
    return json.loads(base64.b64decode(blob.strip().encode("ascii")).decode("utf-8"))


def keychain_set(account: str, payload: dict, service: str = KEYCHAIN_SERVICE, runner=subprocess.run) -> None:
    """Stores payload (a dict of secrets) as base64 JSON, so the value only contains
    characters that survive `security -i` quoting."""
    blob = encode_secret(payload)
    # Delete first so the new item gets a fresh ACL instead of inheriting the ACL of an item
    # someone else may have pre-created (-U alone updates the data in place and keeps the ACL).
    cmd = (
        f"delete-generic-password -a {_security_quote(account)} -s {_security_quote(service)}\n"
        f"add-generic-password -U -a {_security_quote(account)} -s {_security_quote(service)} "
        f"-l {_security_quote('Peregrine M0 ' + account)} -w {_security_quote(blob)}\n"
    )
    r = runner(["/usr/bin/security", "-i"], input=cmd, capture_output=True, text=True)
    if r.returncode != 0:
        raise KeychainError(f"security add-generic-password failed ({r.returncode})")
    # `security -i` exits 0 even when the command inside fails, so read it back.
    if keychain_get(account, service=service, runner=runner) != payload:
        raise KeychainError("Keychain write did not round-trip")


def keychain_get(account: str, service: str = KEYCHAIN_SERVICE, runner=subprocess.run) -> Optional[dict]:
    r = runner(
        ["/usr/bin/security", "find-generic-password", "-a", account, "-s", service, "-w"],
        capture_output=True,
        text=True,
    )
    if r.returncode != 0:
        return None
    try:
        return decode_secret(r.stdout)
    except (ValueError, UnicodeDecodeError):
        raise KeychainError(f"Keychain item {service}/{account} is not in the expected format")


def keychain_delete(account: str, service: str = KEYCHAIN_SERVICE, runner=subprocess.run) -> bool:
    r = runner(
        ["/usr/bin/security", "delete-generic-password", "-a", account, "-s", service],
        capture_output=True,
        text=True,
    )
    return r.returncode == 0


# ----------------------------------------------------------------------------------------
# Scrubbing
# ----------------------------------------------------------------------------------------

REDACTED = "*********"

_SENSITIVE_KEYS = (
    "refresh_token",
    "access_token",
    "id_token",
    "client_secret",
    "imap_password",
    "smtp_password",
    "code_verifier",
    "token",
    "password",
)
_JSON_KEY_RE = re.compile(r'("(?:%s)"\s*:\s*")(?:\\.|[^"\\])+(")' % "|".join(_SENSITIVE_KEYS))
_FORM_KEY_RE = re.compile(r"\b((?:refresh_token|access_token|id_token|client_secret|code_verifier|code)=)[^&\s\"']+")
_TOKEN_PATTERNS = [
    re.compile(r"(Bearer\s+)[A-Za-z0-9\-._~+/=!*$]{8,}", re.I),
    re.compile(r"((?:AUTHENTICATE|AUTH)\s+XOAUTH2\s+)[A-Za-z0-9+/=]{8,}", re.I),
    re.compile(r"\bya29\.[A-Za-z0-9\-._]{10,}"),            # Google access token
    re.compile(r"\b1//[A-Za-z0-9\-_]{20,}"),                  # Google refresh token
    re.compile(r"\bGOCSPX-[A-Za-z0-9\-_]{10,}"),              # Google client secret
    re.compile(r"\beyJ[A-Za-z0-9\-_]{8,}\.[A-Za-z0-9\-_]{8,}\.[A-Za-z0-9\-_]*"),  # JWT
    re.compile(r"\b(?:0|1)\.A[A-Za-z0-9\-_.*!$]{60,}"),       # Microsoft refresh token
    re.compile(r"\bEw[A-Za-z0-9+/]{100,}={0,2}"),             # Microsoft compact access token
]


class Scrubber:
    """Removes tokens from text. Known secret values are replaced literally; anything shaped
    like a token, or under a sensitive JSON / form key, is replaced by pattern."""

    def __init__(self, known: Iterable[str] = ()):
        self._known: set = set()
        for k in known:
            self.add(k)

    def add(self, value: Optional[str]) -> None:
        if isinstance(value, str) and len(value) >= 6:
            self._known.add(value)

    def scrub(self, text: str) -> str:
        if not text:
            return text
        out = text
        for value in sorted(self._known, key=len, reverse=True):
            if value in out:
                out = out.replace(value, REDACTED)
        out = _JSON_KEY_RE.sub(lambda m: m.group(1) + REDACTED + m.group(2), out)
        out = _FORM_KEY_RE.sub(lambda m: m.group(1) + REDACTED, out)
        for pat in _TOKEN_PATTERNS:
            if pat.groups:
                out = pat.sub(lambda m: m.group(1) + REDACTED, out)
            else:
                out = pat.sub(REDACTED, out)
        return out

    def scrub_obj(self, obj):
        """Deep-copies obj with sensitive keys redacted (for JSON we re-serialise)."""
        if isinstance(obj, dict):
            return {
                k: (REDACTED if k in _SENSITIVE_KEYS and isinstance(v, str) and v else self.scrub_obj(v))
                for k, v in obj.items()
            }
        if isinstance(obj, list):
            return [self.scrub_obj(v) for v in obj]
        if isinstance(obj, str):
            return self.scrub(obj)
        return obj


# ----------------------------------------------------------------------------------------
# Tasks (stdin protocol: {"type": "queue-task", "task": {...}})
# ----------------------------------------------------------------------------------------

_task_counter = [0]


def complete_task(task: dict, account_id: str) -> dict:
    """Fills the fields every Task model needs, the way the client (and the engine's test
    harness) does: id, aid (accountId), status, v, metadata."""
    t = dict(task)
    _task_counter[0] += 1
    t.setdefault("id", f"m0-{int(time.time() * 1000)}-{os.getpid()}-{_task_counter[0]}")
    t.setdefault("aid", account_id)
    t.setdefault("status", "local")
    t.setdefault("v", 0)
    t.setdefault("metadata", [])
    return t


def queue_task_packet(task: dict, account_id: str) -> dict:
    return {"type": "queue-task", "task": complete_task(task, account_id)}


def normalize_packet(packet: dict, account_id: str) -> dict:
    """Accepts a full stdin packet, or a bare task (has __cls) which is wrapped in queue-task,
    and checks the envelope shape (validate_packet_shape) so the engine is never sent a line
    that would abort it."""
    if not isinstance(packet, dict):
        raise ValueError("packet must be a JSON object")
    if "type" not in packet and "__cls" in packet:
        packet = queue_task_packet(packet, account_id)
    elif packet.get("type") == "queue-task":
        if not isinstance(packet.get("task"), dict) or "__cls" not in packet["task"]:
            raise ValueError("queue-task needs a task object with __cls")
        packet = {"type": "queue-task", "task": complete_task(packet["task"], account_id)}
    elif "type" not in packet:
        raise ValueError('packet needs a "type" (queue-task, wake-workers, need-bodies, ...) or a task "__cls"')
    validate_packet_shape(packet, account_id)
    return packet


def _string_list(value, what: str, allow_empty: bool = False) -> None:
    if not isinstance(value, list) or not all(isinstance(x, str) and x for x in value):
        raise ValueError(f"{what} must be an array of non-empty strings")
    if not value and not allow_empty:
        raise ValueError(f"{what} must not be empty")


def validate_packet_shape(packet: dict, account_id: str) -> None:
    """The envelope rules the engine's stdin loop needs (main.cpp runListenOnMainThread).
    A wrong-typed or missing envelope field there throws json::type_error into a
    catch(...){abort();}, which kills every sync worker in the process. Unparseable lines and
    unknown types are dropped silently by the engine, so they are refused here too, loudly."""
    t = packet.get("type")
    if not isinstance(t, str) or not t:
        raise ValueError('"type" must be a non-empty string')
    if t == "cancel-task":
        if not isinstance(packet.get("taskId"), str) or not packet["taskId"]:
            raise ValueError('cancel-task needs a string "taskId"')
    elif t == "need-bodies":
        _string_list(packet.get("ids"), "need-bodies ids")
    elif t == "queue-task":
        task = packet.get("task")
        if not isinstance(task, dict):
            raise ValueError("queue-task needs a task object")
        for key in ("__cls", "id", "aid", "status"):
            if not isinstance(task.get(key), str) or not task[key]:
                raise ValueError(f'task "{key}" must be a non-empty string')
        if task["aid"] != account_id:
            raise ValueError(f'task "aid" is {task["aid"]!r}, not this account ({account_id})')
        if task["status"] != "local":
            raise ValueError('a new task must have "status": "local"')


# Packets the control socket (send_task.py, any same-user process) may forward. Sending,
# destroying, expunging, cancel-task and test-crash / test-segfault are typed into the
# run_engine.py terminal by the operator or not at all.
CONTROL_PACKET_TYPES = ("wake-workers", "need-bodies", "queue-task")
CONTROL_TASK_CLASSES = ("ChangeStarredTask", "ChangeUnreadTask", "ChangeFolderTask", "ChangeLabelsTask")


def _validate_message_scope(task: dict) -> None:
    """Thread-scoped: non-empty threadIds (messageIds is ignored). Message-scoped: messageIds
    and NO threadIds key at all: the engine takes the thread path whenever the key exists
    (TaskProcessor::inflateMessages data.count("threadIds")), so an empty threadIds plus
    messageIds silently changes nothing."""
    if "threadIds" in task:
        _string_list(task["threadIds"], "threadIds", allow_empty=True)
        if not task["threadIds"]:
            if task.get("messageIds"):
                raise ValueError("message-scoped tasks must omit threadIds entirely (an empty threadIds wins and changes nothing)")
            raise ValueError("threadIds must not be empty")
        if "messageIds" in task:
            _string_list(task["messageIds"], "messageIds", allow_empty=True)
    elif "messageIds" in task:
        _string_list(task["messageIds"], "messageIds")
    else:
        raise ValueError("the task needs threadIds or messageIds")


def _validate_label_list(value, what: str) -> None:
    if not isinstance(value, list):
        raise ValueError(f"{what} must be an array of label objects")
    for item in value:
        if not isinstance(item, dict) or not isinstance(item.get("path"), str) or not item["path"] \
                or not isinstance(item.get("role"), str):
            raise ValueError(f'{what} entries need a string "path" and a string "role" ("" for none)')


def validate_control_packet(packet: dict, account_id: str) -> dict:
    """normalize_packet plus the control-socket allowlist and per-task payload checks."""
    packet = normalize_packet(packet, account_id)
    if packet["type"] not in CONTROL_PACKET_TYPES:
        raise ValueError(f"packet type {packet['type']!r} is not allowed on the control socket "
                         f"(allowed: {', '.join(CONTROL_PACKET_TYPES)}); type it into the run_engine.py terminal instead")
    if packet["type"] == "wake-workers" and set(packet) != {"type"}:
        raise ValueError("wake-workers takes no other fields")
    if packet["type"] != "queue-task":
        return packet
    task = packet["task"]
    cls = task["__cls"]
    if cls not in CONTROL_TASK_CLASSES:
        raise ValueError(f"task {cls!r} is not allowed on the control socket (allowed: {', '.join(CONTROL_TASK_CLASSES)})")
    _validate_message_scope(task)
    if cls == "ChangeStarredTask" and not isinstance(task.get("starred"), bool):
        raise ValueError('ChangeStarredTask needs a boolean "starred"')
    if cls == "ChangeUnreadTask" and not isinstance(task.get("unread"), bool):
        raise ValueError('ChangeUnreadTask needs a boolean "unread"')
    if cls == "ChangeFolderTask":
        folder = task.get("folder")
        if not isinstance(folder, dict) or not isinstance(folder.get("id"), str) or not folder["id"]:
            raise ValueError('ChangeFolderTask needs a "folder" object with a string "id"')
        if "role" in folder and not isinstance(folder["role"], (str, type(None))):
            raise ValueError('ChangeFolderTask folder "role" must be a string')
    if cls == "ChangeLabelsTask":
        _validate_label_list(task.get("labelsToAdd", []), "labelsToAdd")
        _validate_label_list(task.get("labelsToRemove", []), "labelsToRemove")
        if not task.get("labelsToAdd") and not task.get("labelsToRemove"):
            raise ValueError("ChangeLabelsTask needs labelsToAdd or labelsToRemove")
        task.setdefault("labelsToAdd", [])
        task.setdefault("labelsToRemove", [])
    return packet


# ----------------------------------------------------------------------------------------
# Misc
# ----------------------------------------------------------------------------------------


_BIDI = "\u2028\u2029\u202a-\u202e\u2066-\u2069"
_CONTROL_CHARS_RE = re.compile("[\x00-\x08\x0a-\x1f\x7f-\x9f" + _BIDI + "]")      # all but tab
_CONTROL_CHARS_KEEP_NL_RE = re.compile("[\x00-\x08\x0b-\x1f\x7f-\x9f" + _BIDI + "]")  # all but tab, LF


def safe_text(value, keep_newlines: bool = False) -> str:
    """Text from mail, servers or providers made safe for a terminal: C0/C1 control characters
    (ESC, BEL, CR, ...) and bidi overrides become visible \\xNN / \\uNNNN escapes, so a subject
    or an error_description cannot move the cursor, retitle the window or write the clipboard.
    Tabs are kept; newlines are escaped unless keep_newlines."""
    if value is None:
        return ""
    text = value if isinstance(value, str) else str(value)

    def esc(m):
        ch = m.group(0)
        return f"\\x{ord(ch):02x}" if ord(ch) < 0x100 else f"\\u{ord(ch):04x}"

    return (_CONTROL_CHARS_KEEP_NL_RE if keep_newlines else _CONTROL_CHARS_RE).sub(esc, text)


def fmt_bytes(n: float) -> str:
    for unit in ("B", "KB", "MB", "GB"):
        if n < 1024 or unit == "GB":
            return f"{n:.0f} {unit}" if unit == "B" else f"{n:.1f} {unit}"
        n /= 1024
    return f"{n:.1f} GB"
