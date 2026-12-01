#!/usr/bin/env python3
"""Sign a Google Workspace or Microsoft 365 mailbox in for the M0 engine test.

    python3 tools/m0/oauth.py google      [--mail-only]
    python3 tools/m0/oauth.py microsoft   [--mail-only] [--no-graph-send] [--tenant <id>]

OAuth 2.0 authorization code + PKCE (S256) in the system browser, with a loopback redirect on
a random port. The refresh token (and, for Google, the Desktop client's secret) go to the macOS
Keychain (service "peregrine-m0", account = email). A non-secret descriptor goes to
~/Library/Application Support/Peregrine-M0/accounts/<email>.json. Tokens are never printed.

Client configuration, read in this order: command-line flag, environment, the values saved by
a previous run, then an interactive prompt.
    Google:     PEREGRINE_GOOGLE_CLIENT_ID, PEREGRINE_GOOGLE_CLIENT_SECRET
    Microsoft:  PEREGRINE_MS_CLIENT_ID, PEREGRINE_MS_TENANT (tenant id or domain)

When the engine binary exists, the new account is checked with `run_engine.py --mode test`,
as Mailspring's onboarding does (finalizeAndValidateAccount).

Microsoft: besides the Graph scopes, the sign-in must grant IMAP.AccessAsUser.All AND
SMTP.Send on outlook.office.com. The engine asks for both on every refresh of its IMAP/SMTP
token, also when mail is sent through Graph, so oauth.py makes that same refresh request
right after sign-in and fails with a clear message when Microsoft refuses it. The account is
created with provider "office365", as Mailspring does for work and school accounts.

The loopback receiver answers only GET / with this sign-in's state; everything else gets
400/404 and is ignored. Connections time out after 10 s, the first valid response wins, and
provider text is stripped of control characters before it is printed.

Secrets go to the login Keychain through /usr/bin/security; any process running as you can
read them back the same way (see m0common's docstring). The app will use an ACL instead.
"""
from __future__ import annotations

import argparse
import errno
import getpass
import html
import http.server
import json
import os
import secrets
import socket
import socketserver
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import m0common as c  # noqa: E402

SCRUB = c.Scrubber()

# ----------------------------------------------------------------------------------------
# Client configuration
# ----------------------------------------------------------------------------------------


def clients_file() -> Path:
    return c.m0_home() / "clients.json"


def load_clients() -> dict:
    try:
        return json.loads(clients_file().read_text())
    except (OSError, ValueError):
        return {}


def save_clients(data: dict) -> None:
    c.ensure_private_dir(c.m0_home())
    clients_file().write_text(json.dumps(data, indent=2) + "\n")
    os.chmod(clients_file(), 0o600)


def _ask(prompt: str, secret: bool = False, default: str = "") -> str:
    if not sys.stdin.isatty():
        raise SystemExit(f"Missing configuration and no terminal to ask on: {prompt}")
    suffix = f" [{default}]" if default else ""
    value = (getpass.getpass(f"{prompt}{suffix}: ") if secret else input(f"{prompt}{suffix}: ")).strip()
    return value or default


def resolve_client(provider: str, args) -> dict:
    saved = load_clients().get(provider, {})
    if provider == "google":
        client_id = args.client_id or os.environ.get("PEREGRINE_GOOGLE_CLIENT_ID") or saved.get("client_id")
        if not client_id:
            client_id = _ask("Google OAuth Desktop client ID (….apps.googleusercontent.com)")
        secret = os.environ.get("PEREGRINE_GOOGLE_CLIENT_SECRET")
        if not secret:
            stored = c.keychain_get(f"client:google:{client_id}") or {}
            secret = stored.get("client_secret")
        if not secret:
            secret = _ask("Google OAuth Desktop client secret (input hidden)", secret=True)
        if not client_id.endswith(".apps.googleusercontent.com"):
            print("warning: Google client IDs normally end in .apps.googleusercontent.com", file=sys.stderr)
        SCRUB.add(secret)
        return {"client_id": client_id, "client_secret": secret}
    client_id = args.client_id or os.environ.get("PEREGRINE_MS_CLIENT_ID") or saved.get("client_id")
    if not client_id:
        client_id = _ask("Microsoft Entra application (client) ID")
    tenant = args.tenant or os.environ.get("PEREGRINE_MS_TENANT") or saved.get("tenant")
    if not tenant:
        tenant = _ask("Microsoft Entra tenant ID or domain (single-tenant apps need this)", default="organizations")
    return {"client_id": client_id, "tenant": tenant}


def remember_client(provider: str, client: dict) -> None:
    data = load_clients()
    entry = {"client_id": client["client_id"]}
    if provider == "microsoft":
        entry["tenant"] = client["tenant"]
    data[provider] = entry
    save_clients(data)
    if provider == "google" and client.get("client_secret"):
        c.keychain_set(f"client:google:{client['client_id']}", {"client_secret": client["client_secret"]})


# ----------------------------------------------------------------------------------------
# Loopback redirect receiver
# ----------------------------------------------------------------------------------------

DONE_PAGE = """<!doctype html><meta charset="utf-8"><title>Peregrine M0</title>
<body style="font:16px -apple-system,sans-serif;margin:4em auto;max-width:32em">
<h2>%s</h2><p>%s</p><p>You can close this tab and return to the terminal.</p></body>"""

# Seconds a connection may sit idle before the receiver drops it. Without this one idle
# socket (a browser's speculative preconnect, or any local process) blocks the handler.
CONNECTION_TIMEOUT = 10
REDIRECT_PATH = "/"  # Entra and Google return to the registered URI, which has no path


class _Receiver:
    """Collects exactly one OAuth redirect: the first request whose state matches. Requests
    with another path, no state or the wrong state are answered 404/400 and ignored, so a web
    page probing loopback ports or another local process cannot end (or forge) the sign-in."""

    def __init__(self, expected_state: str):
        self.expected_state = expected_state
        self.result: dict = {}
        self.done = threading.Event()
        self.servers: list = []
        self.ignored = 0
        self._lock = threading.Lock()

    def offer(self, q: dict) -> tuple:
        """Returns (http status, title, body) for one parsed query."""
        if not q.get("state"):
            with self._lock:
                self.ignored += 1
            return 400, "Not a sign-in response", "This request carried no OAuth state."
        if not secrets.compare_digest(q["state"], self.expected_state):
            with self._lock:
                self.ignored += 1
            return 400, "Sign-in response rejected", "State mismatch: this response was not for this sign-in."
        if "error" in q:
            result = {"error": q.get("error", ""), "error_description": q.get("error_description", "")}
            title, body = "Sign-in failed", c.safe_text(SCRUB.scrub(q.get("error_description") or q["error"]))
        elif q.get("code"):
            result = {"code": q["code"]}
            title, body = "Signed in", "Peregrine received the authorization code."
        else:
            with self._lock:
                self.ignored += 1
            return 400, "Not a sign-in response", "The response had neither a code nor an error."
        with self._lock:
            if self.done.is_set():
                return 409, "Already handled", "This sign-in already received its response."
            self.result = result
            self.done.set()
        return 200, title, body


def _make_handler(receiver: _Receiver):
    class Handler(http.server.BaseHTTPRequestHandler):
        timeout = CONNECTION_TIMEOUT  # applied to the socket in StreamRequestHandler.setup

        def log_message(self, *a):  # keep the code out of the terminal
            pass

        def _reply(self, status: int, title: str = "", body: str = "") -> None:
            page = (DONE_PAGE % (html.escape(title), html.escape(body))).encode("utf-8") if title else b""
            self.send_response(status)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(page)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(page)

        def do_GET(self):
            parsed = urllib.parse.urlparse(self.path)
            if parsed.path != REDIRECT_PATH:  # favicon.ico and anything else
                self._reply(404)
                return
            q = dict(urllib.parse.parse_qsl(parsed.query))
            status, title, body = receiver.offer(q)
            self._reply(status, title, body)

    return Handler


class _V4Server(http.server.ThreadingHTTPServer):
    daemon_threads = True  # an idle connection never keeps the process (or shutdown) waiting

    def server_bind(self):  # skip HTTPServer's getfqdn() lookup, which can stall
        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = "localhost", self.server_address[1]


class _V6Server(_V4Server):
    address_family = socket.AF_INET6


def _bind_pair(handler, also_ipv6: bool, attempts: int = 20) -> list:
    """127.0.0.1:<random port>, and [::1] on the same port when the redirect host is
    "localhost" (a browser may resolve it to either). If [::1]:<port> is taken by another
    process, a browser preferring IPv6 would deliver the code there, so that port is given up
    and a new one tried. Only when IPv6 loopback does not exist at all (nobody can listen
    there either) is IPv4 alone accepted."""
    last = None
    for _ in range(attempts):
        v4 = _V4Server(("127.0.0.1", 0), handler)
        if not also_ipv6 or not socket.has_ipv6:
            return [v4]
        port = v4.server_address[1]
        try:
            return [v4, _V6Server(("::1", port), handler)]
        except OSError as e:
            v4.server_close()
            last = e
            if e.errno in (errno.EADDRNOTAVAIL, errno.EAFNOSUPPORT):
                return [_V4Server(("127.0.0.1", port), handler)]
    raise OSError(f"could not bind 127.0.0.1 and [::1] on a common free port ({last})")


def start_receiver(expected_state: str, also_ipv6: bool) -> tuple:
    receiver = _Receiver(expected_state)
    receiver.servers = _bind_pair(_make_handler(receiver), also_ipv6)
    port = receiver.servers[0].server_address[1]
    for srv in receiver.servers:
        threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.2}, daemon=True).start()
    return receiver, port


def stop_receiver(receiver: _Receiver, timeout: float = 3.0) -> None:
    """Bounded: shutdown() runs on a helper thread that is abandoned after `timeout`."""
    deadline = time.monotonic() + timeout
    stoppers = []
    for srv in receiver.servers:
        t = threading.Thread(target=srv.shutdown, daemon=True)
        t.start()
        stoppers.append(t)
    for t in stoppers:
        t.join(max(0.0, deadline - time.monotonic()))
    for srv in receiver.servers:
        try:
            srv.server_close()
        except OSError:
            pass


# ----------------------------------------------------------------------------------------
# URLs and HTTP
# ----------------------------------------------------------------------------------------


def google_redirect_uri(port: int) -> str:
    return f"http://127.0.0.1:{port}"


def microsoft_redirect_uri(port: int) -> str:
    # Entra "Mobile and desktop applications" redirect http://localhost matches any port.
    # http://127.0.0.1 would avoid name resolution, but Entra only documents the port-agnostic
    # match for "localhost", does not support [::1], and the portal refuses http://127.0.0.1
    # (it has to be added through the manifest). So M0 keeps localhost and binds both
    # loopbacks on the same port (start_receiver / _bind_pair).
    return f"http://localhost:{port}"


def build_google_auth_url(client_id: str, redirect_uri: str, scopes: list, challenge: str, state: str, login_hint: str = "") -> str:
    params = {
        "client_id": client_id,
        "redirect_uri": redirect_uri,
        "response_type": "code",
        "scope": " ".join(scopes),
        "access_type": "offline",
        "code_challenge": challenge,
        "code_challenge_method": "S256",
        "state": state,
        "prompt": "select_account consent",  # consent: always return a refresh token
    }
    if login_hint:
        params["login_hint"] = login_hint
    return c.GOOGLE_AUTH_URL + "?" + urllib.parse.urlencode(params, quote_via=urllib.parse.quote)


def build_microsoft_auth_url(client_id: str, tenant: str, redirect_uri: str, scopes: list, challenge: str, state: str, login_hint: str = "") -> str:
    params = {
        "client_id": client_id,
        "redirect_uri": redirect_uri,
        "response_type": "code",
        "scope": " ".join(scopes),
        "response_mode": "query",
        "code_challenge": challenge,
        "code_challenge_method": "S256",
        "state": state,
        "prompt": "select_account",
    }
    if login_hint:
        params["login_hint"] = login_hint
    return c.microsoft_authority(tenant) + "/authorize?" + urllib.parse.urlencode(params, quote_via=urllib.parse.quote)


class OAuthHTTPError(RuntimeError):
    pass


def _request_json(url: str, data: dict = None, bearer: str = None) -> dict:
    headers = {"Accept": "application/json", "User-Agent": "peregrine-m0"}
    body = None
    if data is not None:
        body = urllib.parse.urlencode(data).encode()
        headers["Content-Type"] = "application/x-www-form-urlencoded"
    if bearer:
        headers["Authorization"] = "Bearer " + bearer
    req = urllib.request.Request(url, data=body, headers=headers, method="POST" if body else "GET")
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return json.loads(resp.read().decode("utf-8") or "{}")
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        try:
            j = json.loads(raw)
            if isinstance(j.get("error"), dict):  # Graph style
                msg = f"{j['error'].get('code')}: {j['error'].get('message')}"
            else:
                msg = f"{j.get('error')}: {j.get('error_description', '')}"
        except ValueError:
            msg = raw[:400]
        raise OAuthHTTPError(f"{url.split('?')[0]} returned HTTP {e.code}: {c.safe_text(SCRUB.scrub(msg))}") from None
    except urllib.error.URLError as e:
        raise OAuthHTTPError(f"could not reach {url.split('?')[0]}: {c.safe_text(e.reason)}") from None


def _jwt_claims(token: str) -> dict:
    """Claims of an id_token received directly from the token endpoint over TLS."""
    import base64

    try:
        part = token.split(".")[1]
        part += "=" * (-len(part) % 4)
        return json.loads(base64.urlsafe_b64decode(part.encode()).decode("utf-8"))
    except Exception:
        return {}


class OutlookConsentError(RuntimeError):
    pass


def verify_outlook_consent(client: dict, refresh_token: str, request=None) -> tuple:
    """Makes the exact refresh request the engine makes for its IMAP/SMTP ("Mail") token
    (NetworkRequestUtils.cpp MakeOAuthRefreshRequest): scope = IMAP.AccessAsUser.All +
    SMTP.Send, no client secret, against the tenant token URL run_engine passes as
    MS_OAUTH_TOKEN_URL. The engine asks for SMTP.Send on every Mail-token refresh, also for
    graph_send accounts, and has no fallback without it; if this request is refused, sync
    would abort with a non-retryable token error. Returns (refresh token to keep, granted)."""
    request = request or _request_json
    try:
        tok = request(
            c.microsoft_authority(client["tenant"]) + "/token",
            {
                "grant_type": "refresh_token",
                "client_id": client["client_id"],
                "refresh_token": refresh_token,
                "scope": " ".join(c.MS_OUTLOOK_SCOPES),
            },
        )
    except OAuthHTTPError as e:
        raise OutlookConsentError(
            "Microsoft refused the IMAP/SMTP token the engine will ask for "
            "(IMAP.AccessAsUser.All + SMTP.Send): " + str(e) + "\n"
            "The engine requests SMTP.Send on every mail-token refresh, even when mail is sent "
            "through Graph, so SMTP.Send must be consented (Office 365 Exchange Online / "
            "Microsoft Graph delegated permission SMTP.Send, with admin consent where the tenant "
            "requires it). Consenting does not turn on SMTP AUTH for the mailbox.") from None
    SCRUB.add(tok.get("access_token"))
    SCRUB.add(tok.get("refresh_token"))
    granted = tok.get("scope", "") or ""
    have = {x.split("/")[-1].lower() for x in granted.split()}
    missing = [x for x in c.MS_OUTLOOK_SCOPES if x.split("/")[-1].lower() not in have]
    if not tok.get("access_token") or missing:
        raise OutlookConsentError(
            "Microsoft issued the IMAP/SMTP token without " + " ".join(missing or ["an access token"]) + ". "
            "The engine requests IMAP.AccessAsUser.All and SMTP.Send on every mail-token refresh "
            "(also with Graph send), so both must be consented. Add them under API permissions, "
            "grant admin consent, and sign in again.")
    return tok.get("refresh_token") or refresh_token, granted


# ----------------------------------------------------------------------------------------
# Main flow
# ----------------------------------------------------------------------------------------


def run(args) -> int:
    provider_cli = args.provider
    provider = c.PROVIDER_FOR_CLI[provider_cli]
    client = resolve_client(provider_cli, args)
    verifier, challenge = c.make_pkce_pair()
    state = c.make_state()
    SCRUB.add(verifier)

    if provider == "gmail":
        scopes = c.google_scopes(mail_only=args.mail_only)
    else:
        scopes = c.microsoft_scopes(mail_only=args.mail_only, graph_send=not args.no_graph_send)

    receiver, port = start_receiver(state, also_ipv6=(provider == "office365"))
    try:
        if provider == "gmail":
            redirect_uri = google_redirect_uri(port)
            url = build_google_auth_url(client["client_id"], redirect_uri, scopes, challenge, state, args.login_hint)
        else:
            redirect_uri = microsoft_redirect_uri(port)
            url = build_microsoft_auth_url(client["client_id"], client["tenant"], redirect_uri, scopes, challenge, state, args.login_hint)

        print(f"Listening for the OAuth redirect on {redirect_uri}")
        print("Sign-in URL (opening in your browser):" if not args.no_browser else "Open this URL to sign in:")
        print(url, flush=True)
        if not args.no_browser:
            webbrowser.open(url)
        if not receiver.done.wait(args.timeout):
            print(f"\nTimed out after {args.timeout}s waiting for the browser redirect.", file=sys.stderr)
            return 3
    finally:
        stop_receiver(receiver)

    if receiver.ignored:
        print(f"(ignored {receiver.ignored} request(s) to the loopback receiver without this sign-in's state)", file=sys.stderr)
    result = receiver.result
    if "code" not in result:
        print(f"\nSign-in failed: {c.safe_text(result.get('error'))}: "
              f"{c.safe_text(SCRUB.scrub(result.get('error_description', '')))}", file=sys.stderr)
        _hint_for_error(provider, result.get("error_description", "") + " " + str(result.get("error", "")))
        return 4
    code = result["code"]
    SCRUB.add(code)
    print("Authorization code received; exchanging it for tokens…")

    try:
        if provider == "gmail":
            tok = _request_json(
                c.GOOGLE_TOKEN_URL,
                {
                    "code": code,
                    "client_id": client["client_id"],
                    "client_secret": client["client_secret"],
                    "redirect_uri": redirect_uri,
                    "code_verifier": verifier,
                    "grant_type": "authorization_code",
                },
            )
        else:
            tok = _request_json(
                c.microsoft_authority(client["tenant"]) + "/token",
                {
                    "code": code,
                    "client_id": client["client_id"],
                    "scope": " ".join(c.microsoft_exchange_scopes(scopes)),
                    "code_verifier": verifier,
                    "grant_type": "authorization_code",
                    "redirect_uri": redirect_uri,
                },
            )
    except OAuthHTTPError as e:
        print(f"\nToken exchange failed: {e}", file=sys.stderr)
        _hint_for_error(provider, str(e))
        return 5

    access_token = tok.get("access_token", "")
    refresh_token = tok.get("refresh_token", "")
    SCRUB.add(access_token)
    SCRUB.add(refresh_token)
    SCRUB.add(tok.get("id_token"))
    granted = tok.get("scope", "")
    if not refresh_token:
        print("\nThe token response had no refresh token, so the engine could not keep the mailbox in sync.", file=sys.stderr)
        if provider == "office365":
            print("Check that offline_access is among the app's delegated permissions.", file=sys.stderr)
        return 5

    outlook_granted = ""
    if provider == "office365":
        try:
            refresh_token, outlook_granted = verify_outlook_consent(client, refresh_token)
        except OutlookConsentError as e:
            print(f"\n{e}", file=sys.stderr)
            _hint_for_error(provider, str(e))
            return 6

    try:
        if provider == "gmail":
            if "https://mail.google.com/" not in granted.split():
                print(
                    "\nGoogle did not grant https://mail.google.com/ (the box for reading/sending mail was "
                    "probably left unticked, or the scope is missing from the consent screen). Run this again "
                    "and allow full Gmail access.",
                    file=sys.stderr,
                )
                return 6
            me = _request_json(c.GOOGLE_USERINFO_URL, bearer=access_token)
            email = (me.get("email") or "").lower()
            name = me.get("name") or ""
            graph_send = False
        else:
            me = _request_json(c.GRAPH_ME_URL, bearer=access_token)
            email = me.get("mail") or me.get("userPrincipalName") or ""
            if not email and tok.get("id_token"):
                claims = _jwt_claims(tok["id_token"])
                email = claims.get("email") or claims.get("preferred_username") or ""
            email = email.lower()
            name = me.get("displayName") or ""
            graph_send = (not args.no_graph_send) and c.grants_graph_send(granted)
    except OAuthHTTPError as e:
        print(f"\nCould not read the signed-in user's profile: {e}", file=sys.stderr)
        return 6

    if "@" not in email:
        print("\nThe provider did not return an email address for this account (no mailbox?).", file=sys.stderr)
        return 6

    desc = c.make_descriptor(
        provider,
        email,
        name,
        client["client_id"],
        scopes,
        granted_scope=(granted + " " + outlook_granted).strip(),
        tenant=client.get("tenant"),
        graph_send=graph_send,
    )
    secret = {"refresh_token": refresh_token}
    if provider == "gmail":
        secret["client_secret"] = client["client_secret"]
    try:
        c.keychain_set(email, secret)
    except c.KeychainError as e:
        print(f"\nCould not store the refresh token in the Keychain: {e}", file=sys.stderr)
        return 7
    path = c.save_descriptor(desc)
    remember_client(provider_cli, client)

    print()
    print(f"Signed in: {c.safe_text(email)} ({'Google Workspace' if provider == 'gmail' else 'Microsoft 365'})")
    print(f"  account id   {desc['id']}")
    print(f"  descriptor   {path}")
    print(f"  keychain     service \"{c.KEYCHAIN_SERVICE}\", account \"{email}\"")
    if provider == "office365":
        if graph_send:
            print("  sending      Microsoft Graph (Mail.Send + Mail.ReadWrite granted)")
        else:
            print("  sending      SMTP (Graph Mail.Send/Mail.ReadWrite not granted or not requested)")
        print("  mail token   IMAP.AccessAsUser.All + SMTP.Send granted (checked with the engine's refresh request)")
    all_granted = (granted + " " + outlook_granted).strip()
    missing = [s for s in scopes if s not in ("openid", "email", "profile", "offline_access") and not _granted(s, all_granted)]
    if missing:
        print(f"  not granted  {' '.join(missing)}")
        print("               (mail still syncs; contact/calendar sync will log errors for the missing scopes)")

    run_engine = Path(__file__).resolve().parent / "run_engine.py"
    if args.skip_test:
        print(f"\nNext: python3 tools/m0/run_engine.py {email} --mode test")
        return 0
    if not c.engine_binary().exists():
        print(f"\nThe engine is not built yet ({c.engine_binary()}), so the connection test is skipped.")
        print(f"After scripts/build-engine.sh: python3 tools/m0/run_engine.py {email} --mode test")
        return 0
    print("\nChecking IMAP/SMTP with the engine (run_engine.py --mode test)…", flush=True)
    return subprocess.call([sys.executable, str(run_engine), email, "--mode", "test"])


def _granted(scope: str, granted: str) -> bool:
    g = {s.lower() for s in granted.split()}
    short = {s.split("/")[-1] for s in g}
    s = scope.lower()
    if s in g:
        return True
    if s.startswith("https://outlook.office.com/"):
        return False  # only the outlook-resource refresh (verify_outlook_consent) reports these
    if s in ("https://www.googleapis.com/auth/userinfo.email",):
        return "email" in g
    return s.split("/")[-1] in short


def _hint_for_error(provider: str, text: str) -> None:
    hints = {
        "AADSTS50194": "The app is single-tenant: pass --tenant <tenant id> (or set PEREGRINE_MS_TENANT).",
        "AADSTS50011": "Redirect URI mismatch: add http://localhost under 'Mobile and desktop applications' in the app registration.",
        "AADSTS65001": "Consent is missing: an admin must grant consent for the app's delegated permissions, including SMTP.Send (see the runbook).",
        "AADSTS90014": "The request was missing a field: check the app is a public client (Allow public client flows = Yes).",
        "AADSTS7000218": "The app expects a client secret: enable 'Allow public client flows' in the app registration.",
        "AADSTS700016": "Unknown client ID for this tenant: check PEREGRINE_MS_CLIENT_ID and PEREGRINE_MS_TENANT.",
        "AADSTS9002327": "The redirect URI is registered as a SPA: it must be under 'Mobile and desktop applications'.",
        "admin_policy_enforced": "Your Workspace admin blocks this app: mark it trusted in Admin console > Security > API controls.",
        "org_internal": "The consent screen is Internal: sign in with an account from that Workspace organisation.",
        "invalid_client": "Wrong client ID or secret (Google: use a Desktop app client and its secret).",
        "redirect_uri_mismatch": "Google: the OAuth client must be of type 'Desktop app' (loopback redirects are only allowed there).",
        "access_denied": "Consent was declined in the browser.",
    }
    for key, hint in hints.items():
        if key in text:
            print("hint: " + hint, file=sys.stderr)


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("provider", choices=["google", "microsoft"])
    p.add_argument("--client-id", help="OAuth client ID (else env / saved / prompt)")
    p.add_argument("--tenant", help="Microsoft: tenant ID or domain (else PEREGRINE_MS_TENANT / saved / prompt)")
    p.add_argument("--mail-only", action="store_true", help="Do not request contacts/calendar scopes")
    p.add_argument("--no-graph-send", action="store_true", help="Microsoft: do not request Graph Mail.Send/Mail.ReadWrite (send over SMTP)")
    p.add_argument("--login-hint", default="", help="Pre-fill the account picker with this address")
    p.add_argument("--no-browser", action="store_true", help="Print the URL instead of opening the browser")
    p.add_argument("--timeout", type=int, default=300, help="Seconds to wait for the browser redirect (default 300)")
    p.add_argument("--skip-test", action="store_true", help="Do not run the engine's connection test afterwards")
    args = p.parse_args(argv)
    try:
        return run(args)
    except KeyboardInterrupt:
        print("\nCancelled.", file=sys.stderr)
        return 130


if __name__ == "__main__":
    sys.exit(main())
