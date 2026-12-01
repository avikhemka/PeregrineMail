"""Unit tests for the M0 tooling. Run: python3 -m unittest discover tools/m0"""
from __future__ import annotations

import base64
import errno
import hashlib
import json
import os
import signal
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.parse
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import m0common as c  # noqa: E402
import oauth  # noqa: E402
import run_engine  # noqa: E402
import send_task  # noqa: E402
import status  # noqa: E402


class PKCETests(unittest.TestCase):
    def test_verifier_length_and_alphabet(self):
        v, ch = c.make_pkce_pair()
        self.assertEqual(len(v), 43)
        self.assertRegex(v, r"^[A-Za-z0-9\-_]{43}$")
        self.assertRegex(ch, r"^[A-Za-z0-9\-_]{43}$")

    def test_challenge_is_s256_of_verifier(self):
        v, ch = c.make_pkce_pair()
        expected = base64.urlsafe_b64encode(hashlib.sha256(v.encode()).digest()).decode().rstrip("=")
        self.assertEqual(ch, expected)

    def test_rfc7636_appendix_b_vector(self):
        self.assertEqual(
            c.pkce_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
        )

    def test_pairs_are_random(self):
        self.assertNotEqual(c.make_pkce_pair()[0], c.make_pkce_pair()[0])
        self.assertNotEqual(c.make_state(), c.make_state())


class AccountJSONTests(unittest.TestCase):
    def test_id_matches_mailspring_algorithm(self):
        # Node: crypto.createHash('sha256').update(email + JSON.stringify({imap_username, imap_host,
        # smtp_username, smtp_host})).digest('hex').substr(0, 8)
        email = "owner@example.com"
        settings = c.build_settings("gmail", email, "cid")
        blob = email + '{"imap_username":"owner@example.com","imap_host":"imap.gmail.com",' \
                       '"smtp_username":"owner@example.com","smtp_host":"smtp.gmail.com"}'
        self.assertEqual(c.id_for_account(email, settings), hashlib.sha256(blob.encode()).hexdigest()[:8])

    def test_id_drops_undefined_keys_like_json_stringify(self):
        a = c.id_for_account("x@y.z", {"imap_host": "h", "smtp_host": "s"})
        blob = 'x@y.z{"imap_host":"h","smtp_host":"s"}'
        self.assertEqual(a, hashlib.sha256(blob.encode()).hexdigest()[:8])

    def test_gmail_account_passes_engine_validation(self):
        d = c.make_descriptor("gmail", "a@corp.example", "A", "123.apps.googleusercontent.com", c.google_scopes())
        acct = c.build_account_json(d, "RT")
        self.assertEqual(engine_valid(acct), "")
        s = acct["settings"]
        self.assertEqual(acct["__cls"], "Account")
        self.assertEqual(acct["provider"], "gmail")
        self.assertEqual((s["imap_host"], s["imap_port"], s["imap_security"]), ("imap.gmail.com", 993, "SSL / TLS"))
        self.assertEqual((s["smtp_host"], s["smtp_port"], s["smtp_security"]), ("smtp.gmail.com", 587, "STARTTLS"))
        self.assertEqual(s["refresh_client_id"], "123.apps.googleusercontent.com")
        self.assertEqual(s["refresh_token"], "RT")
        self.assertNotIn("graph_send", s)
        self.assertNotIn("imap_password", s)
        self.assertEqual(acct["id"], d["id"])
        self.assertEqual(len(acct["id"]), 8)

    def test_office365_account(self):
        d = c.make_descriptor("office365", "b@corp.example", "B", "guid", c.microsoft_scopes(), tenant="t1", graph_send=True)
        acct = c.build_account_json(d, "RT2")
        self.assertEqual(engine_valid(acct), "")
        s = acct["settings"]
        self.assertTrue(s["graph_send"])
        self.assertEqual((s["imap_host"], s["smtp_host"], s["smtp_port"]), ("outlook.office365.com", "smtp.office365.com", 587))
        self.assertEqual(s["imap_username"], "b@corp.example")
        self.assertEqual(s["smtp_username"], "b@corp.example")  # == email, so calendars sync via Graph
        self.assertEqual(d["tenant"], "t1")

    def test_descriptor_has_no_secret(self):
        d = c.make_descriptor("gmail", "a@b.c", "", "cid", [])
        self.assertNotIn("refresh_token", json.dumps(d))
        self.assertNotIn("client_secret", json.dumps(d))

    def test_empty_refresh_token_rejected(self):
        d = c.make_descriptor("gmail", "a@b.c", "", "cid", [])
        with self.assertRaises(ValueError):
            c.build_account_json(d, "")

    def test_engine_env_gmail(self):
        d = c.make_descriptor("gmail", "a@b.c", "", "cid.apps.googleusercontent.com", [])
        env = c.engine_env(d, "SECRET", base={"PATH": "/bin", "MS_OAUTH_TOKEN_URL": "stale"})
        self.assertEqual(env["GMAIL_CLIENT_ID"], "cid.apps.googleusercontent.com")
        self.assertEqual(env["GMAIL_CLIENT_SECRET"], "SECRET")
        self.assertNotIn("MS_OAUTH_TOKEN_URL", env)
        self.assertTrue(env["IDENTITY_SERVER"])
        self.assertTrue(env["CONFIG_DIR_PATH"].endswith("engine"))

    def test_engine_env_identity_server_disabled_and_bodies(self):
        d = c.make_descriptor("gmail", "a@b.c", "", "cid", [])
        env = c.engine_env(d, "S", base={"BODY_SYNC_MAX_AGE_DAYS": "7"})
        self.assertEqual(env["IDENTITY_SERVER"], "disabled")
        self.assertNotIn("BODY_SYNC_MAX_AGE_DAYS", env)
        self.assertEqual(c.engine_env(d, "S", base={}, bodies="all")["BODY_SYNC_MAX_AGE_DAYS"], "all")

    def test_engine_env_microsoft_uses_tenant_token_url(self):
        d = c.make_descriptor("office365", "a@b.c", "", "guid", [], tenant="contoso.onmicrosoft.com")
        env = c.engine_env(d, None, base={"GMAIL_CLIENT_SECRET": "x"})
        self.assertEqual(env["MS_OAUTH_TOKEN_URL"], "https://login.microsoftonline.com/contoso.onmicrosoft.com/oauth2/v2.0/token")
        self.assertNotIn("GMAIL_CLIENT_SECRET", env)


def engine_valid(a: dict) -> str:
    """Python port of Account::valid() (MailSync/Models/Account.cpp)."""
    if "id" not in a or "settings" not in a:
        return "id or settings"
    if "provider" not in a:
        return "provider"
    s = a["settings"]
    if not ("refresh_token" in s or "imap_password" in s):
        return "imap_password or refresh_token"
    if not all(k in s for k in ("imap_port", "imap_host", "imap_username")):
        return "imap configuration"
    if not all(k in s for k in ("smtp_port", "smtp_host")):
        return "smtp configuration"
    for k in ("imap_allow_insecure_ssl", "smtp_allow_insecure_ssl"):
        if not isinstance(s.get(k), bool):
            return k
    return ""


class ScopeTests(unittest.TestCase):
    def test_google_scopes(self):
        self.assertIn("https://mail.google.com/", c.google_scopes())
        self.assertIn("https://www.googleapis.com/auth/contacts", c.google_scopes())
        self.assertNotIn("https://www.googleapis.com/auth/contacts", c.google_scopes(mail_only=True))

    def test_microsoft_scopes_and_exchange(self):
        s = c.microsoft_scopes()
        for needed in ("offline_access", "https://outlook.office.com/IMAP.AccessAsUser.All",
                       "https://outlook.office.com/SMTP.Send", "Mail.Send", "Mail.ReadWrite"):
            self.assertIn(needed, s)
        ex = c.microsoft_exchange_scopes(s)
        self.assertFalse(any(x.startswith("https://outlook.office.com") for x in ex))
        self.assertIn("Mail.Send", ex)
        self.assertNotIn("Mail.Send", c.microsoft_scopes(graph_send=False))
        self.assertNotIn("Calendars.ReadWrite", c.microsoft_scopes(mail_only=True))

    def test_grants_graph_send(self):
        self.assertTrue(c.grants_graph_send("https://graph.microsoft.com/Mail.Send https://graph.microsoft.com/Mail.ReadWrite openid"))
        self.assertTrue(c.grants_graph_send("Mail.Send Mail.ReadWrite"))
        self.assertFalse(c.grants_graph_send("https://graph.microsoft.com/Mail.Send"))
        self.assertFalse(c.grants_graph_send("https://outlook.office.com/Mail.Send https://outlook.office.com/Mail.ReadWrite"))
        self.assertFalse(c.grants_graph_send(None))


class AuthURLTests(unittest.TestCase):
    def test_google_url(self):
        url = oauth.build_google_auth_url("cid.apps.googleusercontent.com", "http://127.0.0.1:5555", c.google_scopes(), "CH", "ST", "me@x.y")
        parsed = urllib.parse.urlparse(url)
        q = dict(urllib.parse.parse_qsl(parsed.query))
        self.assertEqual(f"{parsed.scheme}://{parsed.netloc}{parsed.path}", c.GOOGLE_AUTH_URL)
        self.assertEqual(q["redirect_uri"], "http://127.0.0.1:5555")
        self.assertEqual(q["code_challenge_method"], "S256")
        self.assertEqual(q["access_type"], "offline")
        self.assertIn("consent", q["prompt"])
        self.assertIn("https://mail.google.com/", q["scope"].split(" "))
        self.assertEqual(q["login_hint"], "me@x.y")
        self.assertNotIn("+", parsed.query)  # spaces as %20

    def test_microsoft_url(self):
        url = oauth.build_microsoft_auth_url("guid", "tenant1", "http://localhost:5555", c.microsoft_scopes(), "CH", "ST")
        parsed = urllib.parse.urlparse(url)
        q = dict(urllib.parse.parse_qsl(parsed.query))
        self.assertEqual(parsed.netloc, "login.microsoftonline.com")
        self.assertEqual(parsed.path, "/tenant1/oauth2/v2.0/authorize")
        self.assertEqual(q["redirect_uri"], "http://localhost:5555")
        self.assertEqual(q["response_mode"], "query")
        self.assertIn("https://outlook.office.com/IMAP.AccessAsUser.All", q["scope"].split(" "))

    def test_loopback_receiver_checks_state(self):
        receiver, port = oauth.start_receiver("GOOD", also_ipv6=False)
        try:
            status_, body = _get(port, "/?code=abc&state=BAD")
            self.assertEqual(status_, 400)
            self.assertIn(b"State mismatch", body)
            self.assertFalse(receiver.done.is_set())  # a wrong state is ignored, not final
            self.assertEqual(receiver.result, {})
            status_, _ = _get(port, "/?code=abc&state=GOOD")
            self.assertEqual(status_, 200)
            self.assertTrue(receiver.done.is_set())
            self.assertEqual(receiver.result, {"code": "abc"})
            self.assertEqual(receiver.ignored, 1)
        finally:
            oauth.stop_receiver(receiver)

    def test_receiver_reports_provider_error(self):
        receiver, port = oauth.start_receiver("S", also_ipv6=False)
        try:
            _get(port, "/?error=access_denied&error_description=nope&state=S")
            self.assertTrue(receiver.done.is_set())
            self.assertEqual(receiver.result["error"], "access_denied")
        finally:
            oauth.stop_receiver(receiver)

    def test_error_without_valid_state_is_ignored(self):
        receiver, port = oauth.start_receiver("S", also_ipv6=False)
        try:
            for path in ("/?error=access_denied", "/?error=access_denied&state=WRONG", "/?code=x"):
                status_, _ = _get(port, path)
                self.assertEqual(status_, 400, path)
            self.assertFalse(receiver.done.is_set())
            self.assertEqual(receiver.ignored, 3)
        finally:
            oauth.stop_receiver(receiver)

    def test_unrelated_paths_get_404(self):
        receiver, port = oauth.start_receiver("S", also_ipv6=False)
        try:
            self.assertEqual(_get(port, "/favicon.ico")[0], 404)
            self.assertEqual(_get(port, "/cb?code=x&state=S")[0], 404)
            self.assertFalse(receiver.done.is_set())
        finally:
            oauth.stop_receiver(receiver)

    def test_result_is_latched(self):
        receiver, port = oauth.start_receiver("S", also_ipv6=False)
        try:
            self.assertEqual(_get(port, "/?code=first&state=S")[0], 200)
            self.assertEqual(_get(port, "/?code=second&state=S")[0], 409)
            self.assertEqual(_get(port, "/?error=access_denied&state=S")[0], 409)
            self.assertEqual(receiver.result, {"code": "first"})
        finally:
            oauth.stop_receiver(receiver)

    def test_idle_connection_does_not_block_callback_or_shutdown(self):
        import time as _time
        receiver, port = oauth.start_receiver("S", also_ipv6=False)
        idle = socket.create_connection(("127.0.0.1", port))  # sends nothing
        try:
            self.assertEqual(_get(port, "/?code=abc&state=S")[0], 200)
            self.assertTrue(receiver.done.is_set())
        finally:
            t0 = _time.monotonic()
            oauth.stop_receiver(receiver)
            self.assertLess(_time.monotonic() - t0, 4)
            idle.close()

    def test_connection_timeout_is_set(self):
        handler = oauth._make_handler(oauth._Receiver("S"))
        self.assertTrue(0 < handler.timeout <= 30)
        self.assertTrue(oauth._V4Server.daemon_threads)

    def test_stop_receiver_is_bounded(self):
        import time as _time

        class Stuck:
            def shutdown(self):
                threading.Event().wait(30)

            def server_close(self):
                pass

        r = oauth._Receiver("S")
        r.servers = [Stuck()]
        t0 = _time.monotonic()
        oauth.stop_receiver(r, timeout=0.5)
        self.assertLess(_time.monotonic() - t0, 2)

    def test_error_page_and_text_strip_control_chars(self):
        receiver, port = oauth.start_receiver("S", also_ipv6=False)
        try:
            status_, body = _get(port, "/?error=x&error_description=%1b%5b31mRED%3Cscript%3E&state=S")
            self.assertEqual(status_, 200)
            self.assertNotIn(b"\x1b", body)
            self.assertNotIn(b"<script>", body)
        finally:
            oauth.stop_receiver(receiver)
        self.assertEqual(receiver.result["error_description"], "\x1b[31mRED<script>")  # raw kept, printed via safe_text
        self.assertNotIn("\x1b", c.safe_text(receiver.result["error_description"]))

    def test_ipv6_bind_conflict_moves_to_new_port(self):
        if not socket.has_ipv6:
            self.skipTest("no IPv6")
        handler = oauth._make_handler(oauth._Receiver("S"))
        squatters = []
        real_v4 = oauth._V4Server
        calls = []

        class V4(real_v4):
            def __init__(self, addr, h):
                super().__init__(addr, h)
                calls.append(self.server_address[1])
                if len(calls) == 1:  # occupy [::1] on the first port chosen
                    sq = socket.socket(socket.AF_INET6, socket.SOCK_STREAM)
                    try:
                        sq.bind(("::1", self.server_address[1]))
                    except OSError:
                        sq.close()
                        raise unittest.SkipTest("IPv6 loopback not available")
                    sq.listen(1)
                    squatters.append(sq)

        with mock.patch.object(oauth, "_V4Server", V4):
            servers = oauth._bind_pair(handler, also_ipv6=True)
        try:
            self.assertEqual(len(servers), 2)
            self.assertGreaterEqual(len(calls), 2)
            self.assertNotEqual(servers[0].server_address[1], calls[0])
            self.assertEqual(servers[0].server_address[1], servers[1].server_address[1])
        finally:
            for srv in servers:
                srv.server_close()
            for sq in squatters:
                sq.close()

    def test_ipv6_bind_failure_never_silently_ignored(self):
        handler = oauth._make_handler(oauth._Receiver("S"))

        class Busy(oauth._V6Server):
            def __init__(self, *a, **k):
                raise OSError(errno.EADDRINUSE, "in use")

        with mock.patch.object(oauth, "_V6Server", Busy):
            with self.assertRaises(OSError):
                oauth._bind_pair(handler, also_ipv6=True, attempts=3)


class OutlookConsentTests(unittest.TestCase):
    CLIENT = {"client_id": "guid", "tenant": "t1"}

    def test_request_matches_engine_refresh(self):
        seen = {}

        def req(url, data=None, bearer=None):
            seen["url"], seen["data"] = url, data
            return {"access_token": "AT", "refresh_token": "RT2", "scope":
                    "https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send"}

        rt, granted = oauth.verify_outlook_consent(self.CLIENT, "RT1", request=req)
        self.assertEqual(rt, "RT2")  # a rotated token is the one to keep
        self.assertIn("SMTP.Send", granted)
        self.assertEqual(seen["url"], "https://login.microsoftonline.com/t1/oauth2/v2.0/token")
        self.assertEqual(seen["data"]["grant_type"], "refresh_token")
        self.assertEqual(seen["data"]["scope"].split(), c.MS_OUTLOOK_SCOPES)
        self.assertNotIn("client_secret", seen["data"])

    def test_missing_smtp_send_fails(self):
        def req(url, data=None, bearer=None):
            return {"access_token": "AT", "scope": "https://outlook.office.com/IMAP.AccessAsUser.All"}

        with self.assertRaises(oauth.OutlookConsentError) as cm:
            oauth.verify_outlook_consent(self.CLIENT, "RT1", request=req)
        self.assertIn("SMTP.Send", str(cm.exception))

    def test_refused_refresh_fails_with_consent_message(self):
        def req(url, data=None, bearer=None):
            raise oauth.OAuthHTTPError("token returned HTTP 400: invalid_grant: AADSTS65001: consent")

        with self.assertRaises(oauth.OutlookConsentError) as cm:
            oauth.verify_outlook_consent(self.CLIENT, "RT1", request=req)
        self.assertIn("SMTP.Send must be consented", str(cm.exception))

    def _run_ms(self, outlook_response):
        import argparse
        import contextlib
        import io
        home = tempfile.mkdtemp(prefix="m0o-", dir="/tmp")
        import shutil
        self.addCleanup(shutil.rmtree, home, True)
        store = {}

        def fake_open(url):
            q = dict(urllib.parse.parse_qsl(urllib.parse.urlparse(url).query))
            port = int(q["redirect_uri"].rsplit(":", 1)[1])
            threading.Thread(target=_get, args=(port, f"/?code=C0DE&state={q['state']}")).start()

        def fake_request(url, data=None, bearer=None):
            if bearer:
                return {"mail": "me@corp.example", "displayName": "Me"}
            if data["grant_type"] == "authorization_code":
                return {"access_token": "AT", "refresh_token": "RT1", "scope": "Mail.Send Mail.ReadWrite User.Read"}
            if isinstance(outlook_response, Exception):
                raise outlook_response
            return outlook_response

        args = argparse.Namespace(provider="microsoft", client_id="guid", tenant="t1", mail_only=True,
                                  no_graph_send=False, login_hint="", no_browser=False, timeout=10, skip_test=True)
        out = io.StringIO()
        with mock.patch.dict(os.environ, {"PEREGRINE_M0_HOME": home}), \
                mock.patch.object(oauth.webbrowser, "open", fake_open), \
                mock.patch.object(oauth, "_request_json", fake_request), \
                mock.patch.object(c, "keychain_set", lambda a, p, **k: store.__setitem__(a, p)), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            code = oauth.run(args)
            desc_exists = c.descriptor_path("me@corp.example").exists()
        return code, out.getvalue(), store, desc_exists

    def test_run_requires_smtp_send(self):
        code, out, store, desc = self._run_ms({"access_token": "A2", "scope": "https://outlook.office.com/IMAP.AccessAsUser.All"})
        self.assertEqual(code, 6)
        self.assertIn("SMTP.Send", out)
        self.assertEqual(store, {})
        self.assertFalse(desc)

    def test_run_with_smtp_send_saves_rotated_token(self):
        code, out, store, desc = self._run_ms({
            "access_token": "A2", "refresh_token": "RT2",
            "scope": "https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send"})
        self.assertEqual(code, 0, out)
        self.assertEqual(store["me@corp.example"]["refresh_token"], "RT2")
        self.assertTrue(desc)
        self.assertNotIn("not granted  https://outlook", out)

    def test_outlook_scopes_always_requested(self):
        for gs in (True, False):
            for mo in (True, False):
                s = c.microsoft_scopes(mail_only=mo, graph_send=gs)
                self.assertIn("https://outlook.office.com/SMTP.Send", s)
                self.assertIn("https://outlook.office.com/IMAP.AccessAsUser.All", s)

    def test_outlook_scopes_not_assumed_granted(self):
        self.assertFalse(oauth._granted("https://outlook.office.com/SMTP.Send", "Mail.Send openid"))
        self.assertTrue(oauth._granted("https://outlook.office.com/SMTP.Send",
                                       "https://outlook.office.com/SMTP.Send"))


def _get(port: int, path: str) -> tuple:
    import urllib.error
    import urllib.request

    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}{path}", timeout=5) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


class ScrubTests(unittest.TestCase):
    def test_json_keys(self):
        s = c.Scrubber()
        out = s.scrub('{"settings":{"refresh_token":"abc\\"def","imap_host":"h"},"access_token":"x1"}')
        self.assertNotIn("abc", out)
        self.assertNotIn("x1", out)
        self.assertIn('"imap_host":"h"', out)
        self.assertEqual(json.loads(out)["settings"]["refresh_token"], c.REDACTED)

    def test_known_values_anywhere(self):
        s = c.Scrubber(["supersecretvalue"])
        self.assertEqual(s.scrub("prefix supersecretvalue suffix"), f"prefix {c.REDACTED} suffix")

    def test_short_known_values_ignored(self):
        s = c.Scrubber(["ab"])
        self.assertEqual(s.scrub("abc"), "abc")

    def test_token_shapes(self):
        s = c.Scrubber()
        samples = [
            "Authorization: Bearer eyJ0eXAiOiJKV1QiLCJhbGc.eyJhdWQiOiJodHRwczovL291dGxvb2s.sig_part",
            "ya29.a0AfH6SMBx-very-long-google-access-token",
            "1//0gLongGoogleRefreshTokenValue_abcdefgh",
            "GOCSPX-AbCdEfGhIjKlMnOp",
            "0.AXkA" + "x" * 80,
            "C: 1 AUTHENTICATE XOAUTH2 dXNlcj1zb21lb25lQGV4YW1wbGUuY29tAWF1dGg9QmVhcmVy",
            "grant_type=refresh_token&client_id=c&refresh_token=1-abc.def&scope=x",
        ]
        secrets_ = ["eyJhdWQiOiJodHRwczovL291dGxvb2s", "very-long-google", "LongGoogleRefresh", "AbCdEfGh",
                    "x" * 80, "dXNlcj1zb21lb25l", "1-abc.def"]
        for sample, secret in zip(samples, secrets_):
            self.assertNotIn(secret, s.scrub(sample), sample)

    def test_engine_redaction_untouched(self):
        s = c.Scrubber()
        line = '{"type":"persist","modelClass":"Message","modelJSONs":[{"id":"m1","subject":"Hello","body":"<p>hi</p>"}]}'
        self.assertEqual(s.scrub(line), line)

    def test_scrub_obj(self):
        s = c.Scrubber()
        obj = {"task": {"__cls": "X", "token": "t0ken", "list": [{"refresh_token": "r"}]}}
        out = s.scrub_obj(obj)
        self.assertEqual(out["task"]["token"], c.REDACTED)
        self.assertEqual(out["task"]["list"][0]["refresh_token"], c.REDACTED)
        self.assertEqual(obj["task"]["token"], "t0ken")


class DeltaSummaryTests(unittest.TestCase):
    def test_counts_and_folder_progress(self):
        ds = run_engine.DeltaSummary()
        line = ds.handle({"type": "persist", "modelClass": "Folder", "modelJSONs": [
            {"id": "f1", "path": "INBOX", "role": "inbox", "localStatus": {"uidnext": 101, "syncedMinUID": 51, "busy": True}},
            {"id": "f2", "path": "Sent", "role": "sent", "localStatus": {"uidnext": 10, "syncedMinUID": 1, "busy": False}},
        ]})
        self.assertIn("+Folder ×2", line)
        self.assertIn("folders 1/2 synced", line)
        self.assertIn("INBOX 50%", line)
        line = ds.handle({"type": "persist", "modelClass": "Message", "modelJSONs": [{"id": "a"}, {"id": "b"}]})
        self.assertIn("Message 2", line)
        ds.handle({"type": "persist", "modelClass": "Message", "modelJSONs": [{"id": "b"}, {"id": "c"}]})
        self.assertIn("Message 3", ds.counts_line())  # distinct ids
        line = ds.handle({"type": "unpersist", "modelClass": "Thread", "modelJSONs": [{"id": "t"}]})
        self.assertTrue(line.startswith("-Thread ×1"))

    def test_worker_state_only_on_change(self):
        ds = run_engine.DeltaSummary()
        self.assertEqual(ds.handle({"type": "worker-state", "worker": "background", "state": "running"}), "worker background: running")
        self.assertIsNone(ds.handle({"type": "worker-state", "worker": "background", "state": "running"}))
        self.assertIn("handled", ds.handle({"type": "worker-state", "worker": "main", "handled": "queue-task", "count": 1}))

    def test_process_state(self):
        ds = run_engine.DeltaSummary()
        msg = ds.handle({"type": "persist", "modelClass": "ProcessState", "modelJSONs": [{"id": "a", "connectionError": True}]})
        self.assertTrue(msg.startswith("OFFLINE"))
        self.assertIn("connectionError", msg)
        self.assertIsNone(ds.handle({"type": "persist", "modelClass": "ProcessState", "modelJSONs": [{"id": "a", "connectionError": True}]}))
        msg = ds.handle({"type": "persist", "modelClass": "ProcessState", "modelJSONs": [{"id": "a", "connectionError": False}]})
        self.assertTrue(msg.startswith("online again"))

    def test_folder_progress(self):
        fp = run_engine.folder_progress
        self.assertEqual(fp({"uidnext": 100, "syncedMinUID": 1}), 1.0)
        self.assertEqual(fp({"uidnext": 101, "syncedMinUID": 101}), 0.0)
        self.assertIsNone(fp({}))
        self.assertIsNone(fp(None))

    def test_secret_update_extraction(self):
        obj = {"type": "persist", "modelClass": "ProcessAccountSecretsUpdated",
               "modelJSONs": [{"id": "x", "settings": {"refresh_token": "NEW"}}]}
        self.assertEqual(run_engine.extract_updated_refresh_token(obj), "NEW")
        self.assertIsNone(run_engine.extract_updated_refresh_token({"modelClass": "Message", "modelJSONs": []}))

    def test_last_json_response(self):
        out = '\nWaiting for Account JSON:\n\nWaiting for Identity JSON:\n{"error":null,"log":"x"}'
        self.assertEqual(run_engine.last_json_response(out), {"error": None, "log": "x"})
        self.assertIsNone(run_engine.last_json_response("nothing"))

    def test_explain_exit(self):
        self.assertIn("oauth.py", run_engine.explain_exit(-6, "... invalid_grant ..."))
        self.assertIn("OAuth client", run_engine.explain_exit(-6, '"error": "invalid_client"'))
        self.assertIn("--tenant", run_engine.explain_exit(-6, "AADSTS50194: single tenant"))
        self.assertIn("IMAP", run_engine.explain_exit(-6, "ErrorGmailIMAPNotEnabled"))
        self.assertIn("0003", run_engine.explain_exit(2))
        self.assertNotIn("PEREGRINE_MAILSYNC", run_engine.explain_exit(2))
        self.assertIn("stdin", run_engine.explain_exit(141))
        self.assertIn("signal 15", run_engine.explain_exit(-15))


def _exc(key, debuginfo="", retryable=False, offline=False, what=None):
    return "*** " + json.dumps({"what": what or key, "key": key, "debuginfo": debuginfo,
                                "retryable": retryable, "offline": offline})


MS_TOKEN = "https://login.microsoftonline.com/t1/oauth2/v2.0/token"


class ExitClassificationTests(unittest.TestCase):
    def cat(self, code, stderr="", log="", stopping=False):
        return run_engine.classify_exit(code, stderr, log, stopping=stopping)

    def test_parse_exception_line(self):
        line = _exc("ErrorAuthentication")
        self.assertEqual(run_engine.parse_exception_line(line)["key"], "ErrorAuthentication")
        self.assertIsNone(run_engine.parse_exception_line("*** Mailspring Sync"))
        self.assertIsNone(run_engine.parse_exception_line("*** {not json"))

    def test_sigabrt_is_the_fatal_path(self):
        self.assertEqual(self.cat(-signal.SIGABRT, _exc("ErrorAuthentication"))[0], "auth")
        self.assertEqual(self.cat(134, _exc("ErrorAuthentication"))[0], "auth")

    def test_invalid_grant_means_reauth(self):
        err = _exc("Invalid Response Code: 400", MS_TOKEN + ' RETURNED {"error":"invalid_grant","error_description":"AADSTS70008: expired"}')
        cat, msg = self.cat(-6, err)
        self.assertEqual(cat, "reauth")
        self.assertIn("oauth.py", msg)

    def test_consent_missing(self):
        err = _exc("Invalid Response Code: 400", MS_TOKEN + ' RETURNED {"error":"invalid_grant","error_description":"AADSTS65001: no consent"}')
        cat, msg = self.cat(-6, err)
        self.assertEqual(cat, "consent")
        self.assertIn("SMTP.Send", msg)

    def test_401_client(self):
        err = _exc("Invalid Response Code: 401", "https://oauth2.googleapis.com/token RETURNED {\"error\":\"invalid_client\"}")
        self.assertEqual(self.cat(-6, err)[0], "client")

    def test_last_exception_wins(self):
        stderr = "\n".join([_exc("ErrorConnection", retryable=True, offline=True), "*** 0x1 frame", _exc("ErrorCertificate")])
        self.assertEqual(self.cat(-6, stderr)[0], "certificate")
        self.assertEqual(self.cat(-6, _exc("ErrorTLSNotAvailable"))[0], "tls")

    def test_log_used_when_stderr_empty(self):
        self.assertEqual(self.cat(-6, "", "[critical]\n" + _exc("ErrorAuthentication"))[0], "auth")

    def test_bad_packet(self):
        stderr = _exc("x", what="[json.exception.type_error.302] type must be string, but is null")
        self.assertEqual(self.cat(-6, stderr + "\n*** main.cpp:1114 runListenOnMainThread")[0], "bad-packet")

    def test_other_codes(self):
        self.assertEqual(self.cat(1)[0], "config")
        self.assertEqual(self.cat(2)[0], "unpatched")
        self.assertEqual(self.cat(141)[0], "orphaned")
        self.assertEqual(self.cat(-11)[0], "crash")
        self.assertEqual(self.cat(-15, stopping=True)[0], "stopped")
        self.assertEqual(self.cat(-15)[0], "signal")
        self.assertEqual(self.cat(-6, "")[0], "fatal")

    def test_token_loop_notice(self):
        looping = run_engine.parse_exception_line(_exc(
            "Invalid Response Code: 400", MS_TOKEN + ' RETURNED {"error":"unauthorized_client","error_description":"AADSTS700016"}',
            retryable=True))
        msg = run_engine.token_loop_notice(looping)
        self.assertIn("does not exit", msg)
        self.assertIn("120 s", msg)
        self.assertIn("OAuth client", msg)
        fatal = run_engine.parse_exception_line(_exc(
            "Invalid Response Code: 400", MS_TOKEN + ' RETURNED {"error":"invalid_grant"}', retryable=False))
        self.assertIsNone(run_engine.token_loop_notice(fatal))
        imap = run_engine.parse_exception_line(_exc("ErrorConnection", "imap", retryable=True, offline=True))
        self.assertIsNone(run_engine.token_loop_notice(imap))
        graph = run_engine.parse_exception_line(_exc(
            "Invalid Response Code: 404", "https://graph.microsoft.com/v1.0/me/events RETURNED {}", retryable=True))
        self.assertIsNone(run_engine.token_loop_notice(graph))

    def test_note_exception_rate_limits(self):
        r = run_engine.EngineRun.__new__(run_engine.EngineRun)
        r.token_loops, r.scrub = {}, c.Scrubber()
        exc = run_engine.parse_exception_line(_exc(
            "Invalid Response Code: 400", MS_TOKEN + ' RETURNED {"error":"invalid_scope"}', retryable=True))
        import contextlib
        import io
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            for _ in range(6):
                r._note_exception(exc)
        self.assertEqual(err.getvalue().count("SIGN-IN PROBLEM"), 2)  # 1st and 5th


class PacketTests(unittest.TestCase):
    def test_bare_task_wrapped(self):
        p = c.normalize_packet({"__cls": "ChangeStarredTask", "threadIds": ["t"], "starred": True}, "acct1234")
        self.assertEqual(p["type"], "queue-task")
        t = p["task"]
        self.assertEqual(t["aid"], "acct1234")
        self.assertEqual(t["status"], "local")
        self.assertEqual(t["v"], 0)
        self.assertEqual(t["metadata"], [])
        self.assertTrue(t["id"])

    def test_other_packets_pass_through(self):
        self.assertEqual(c.normalize_packet({"type": "wake-workers"}, "a"), {"type": "wake-workers"})
        with self.assertRaises(ValueError):
            c.normalize_packet({"hello": 1}, "a")
        with self.assertRaises(ValueError):
            c.normalize_packet({"type": "queue-task", "task": {}}, "a")

    def test_task_ids_unique(self):
        ids = {c.complete_task({"__cls": "X"}, "a")["id"] for _ in range(50)}
        self.assertEqual(len(ids), 50)

    def test_flag_tasks(self):
        self.assertEqual(send_task.build_flag_task("star", ["t1"])["starred"], True)
        self.assertEqual(send_task.build_flag_task("read", ["t1"]), {
            "__cls": "ChangeUnreadTask", "threadIds": ["t1"], "messageIds": [], "unread": False, "canBeUndone": True})


class PacketShapeTests(unittest.TestCase):
    A = "acct1234"

    def bad(self, packet, fn=None):
        with self.assertRaises(ValueError):
            (fn or c.normalize_packet)(packet, self.A)

    def test_envelope_rules(self):
        self.bad({"type": 5})
        self.bad({"type": ""})
        self.bad({"type": "cancel-task"})
        self.bad({"type": "cancel-task", "taskId": 7})
        self.bad({"type": "need-bodies", "ids": [1]})
        self.bad({"type": "need-bodies"})
        self.bad({"type": "queue-task", "task": "x"})
        self.bad({"type": "queue-task"})
        self.bad({"type": "queue-task", "task": {"__cls": "ChangeStarredTask", "status": None}})
        self.bad({"type": "queue-task", "task": {"__cls": "ChangeStarredTask", "aid": "other"}})
        self.bad({"type": "queue-task", "task": {"__cls": "ChangeStarredTask", "id": 5}})
        self.assertEqual(c.normalize_packet({"type": "need-bodies", "ids": ["m1"]}, self.A)["ids"], ["m1"])
        self.assertEqual(c.normalize_packet({"type": "cancel-task", "taskId": "t"}, self.A)["taskId"], "t")

    def test_terminal_path_allows_other_types(self):
        # The operator's own terminal is not allowlisted, only shape-checked.
        self.assertEqual(c.normalize_packet({"type": "test-crash"}, self.A)["type"], "test-crash")
        p = c.normalize_packet({"__cls": "SendDraftTask", "headerMessageId": "x"}, self.A)
        self.assertEqual(p["task"]["aid"], self.A)

    def test_control_allowlist(self):
        v = c.validate_control_packet
        self.assertEqual(v({"type": "wake-workers"}, self.A), {"type": "wake-workers"})
        self.assertEqual(v({"type": "need-bodies", "ids": ["m"]}, self.A)["type"], "need-bodies")
        for t in ("test-crash", "test-segfault", "cancel-task", "search-remote", "sync-calendar"):
            self.bad({"type": t, "taskId": "x"}, v)
        for cls in ("SendDraftTask", "DestroyDraftTask", "ExpungeAllInFolderTask", "SyncbackDraftTask",
                    "DestroyCategoryTask", "ChangeRoleMappingTask"):
            self.bad({"__cls": cls, "threadIds": ["t"]}, v)
        self.bad({"type": "wake-workers", "extra": 1}, v)

    def test_flag_tasks(self):
        v = c.validate_control_packet
        ok = v({"__cls": "ChangeStarredTask", "threadIds": ["t"], "messageIds": [], "starred": True}, self.A)
        self.assertEqual(ok["task"]["status"], "local")
        self.assertEqual(v(send_task.build_flag_task("unread", ["t"]), self.A)["task"]["unread"], True)
        self.bad({"__cls": "ChangeStarredTask", "threadIds": ["t"], "starred": "yes"}, v)
        self.bad({"__cls": "ChangeUnreadTask", "threadIds": ["t"]}, v)
        self.bad({"__cls": "ChangeUnreadTask", "threadIds": "t", "unread": True}, v)
        self.bad({"__cls": "ChangeUnreadTask", "threadIds": [1], "unread": True}, v)

    def test_message_scope_must_omit_thread_ids(self):
        v = c.validate_control_packet
        ok = v({"__cls": "ChangeUnreadTask", "messageIds": ["m1"], "unread": False}, self.A)
        self.assertNotIn("threadIds", ok["task"])
        self.bad({"__cls": "ChangeUnreadTask", "threadIds": [], "messageIds": ["m1"], "unread": False}, v)
        self.bad({"__cls": "ChangeUnreadTask", "unread": False}, v)
        self.bad({"__cls": "ChangeUnreadTask", "messageIds": [], "unread": False}, v)

    def test_folder_and_labels(self):
        v = c.validate_control_packet
        v({"__cls": "ChangeFolderTask", "threadIds": ["t"], "folder": {"id": "f1", "path": "Archive", "role": "archive"}}, self.A)
        self.bad({"__cls": "ChangeFolderTask", "threadIds": ["t"], "folder": "f1"}, v)
        self.bad({"__cls": "ChangeFolderTask", "threadIds": ["t"], "folder": {"id": 3}}, v)
        p = v({"__cls": "ChangeLabelsTask", "threadIds": ["t"], "labelsToAdd": [{"path": "Work", "role": ""}]}, self.A)
        self.assertEqual(p["task"]["labelsToRemove"], [])
        self.bad({"__cls": "ChangeLabelsTask", "threadIds": ["t"], "labelsToAdd": [{"path": "Work"}]}, v)
        self.bad({"__cls": "ChangeLabelsTask", "threadIds": ["t"], "labelsToAdd": ["Work"]}, v)
        self.bad({"__cls": "ChangeLabelsTask", "threadIds": ["t"]}, v)


class WaitForTests(unittest.TestCase):
    """send_task.wait_for against a minimal Task/Thread schema."""

    def setUp(self):
        self.home = tempfile.mkdtemp(prefix="m0w-", dir="/tmp")
        import shutil
        self.addCleanup(shutil.rmtree, self.home, True)
        p = mock.patch.dict(os.environ, {"PEREGRINE_M0_HOME": self.home})
        p.start()
        self.addCleanup(p.stop)
        c.ensure_private_dir(c.engine_config_dir())
        conn = sqlite3.connect(c.engine_db_path())
        conn.executescript("CREATE TABLE Task (id, data, status); CREATE TABLE Thread (id, subject, starred, unread);")
        conn.execute("INSERT INTO Thread VALUES ('t1','s',1,0)")
        conn.commit()
        conn.close()

    def task(self, status, data):
        conn = sqlite3.connect(c.engine_db_path())
        conn.execute("INSERT INTO Task VALUES ('k1', ?, ?)", (json.dumps(data), status))
        conn.commit()
        conn.close()

    def run_wait(self, already=False, timeout=0.3):
        import contextlib
        import io
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            code = send_task.wait_for("a", "k1", "t1", "starred", True, timeout, already=already, poll=0.05)
        return code, out.getvalue()

    def test_complete_without_error_passes(self):
        self.task("complete", {"status": "complete"})
        code, out = self.run_wait()
        self.assertEqual(code, 0)
        self.assertIn("without an error", out)

    def test_complete_with_error_fails(self):
        self.task("complete", {"status": "complete", "error": {"key": "ErrorConnection", "debuginfo": "storeFlags\x1b[2J",
                                                               "retryable": True}})
        code, out = self.run_wait()
        self.assertEqual(code, 1)
        self.assertIn("ErrorConnection", out)
        self.assertNotIn("\x1b", out)

    def test_null_error_is_not_an_error(self):
        self.task("complete", {"error": None})
        self.assertEqual(self.run_wait()[0], 0)

    def test_missing_row_never_passes(self):
        # The thread already has starred=1, but the engine has not stored the task.
        code, out = self.run_wait()
        self.assertEqual(code, 1)
        self.assertIn("has not stored", out)

    def test_already_set_warns(self):
        self.task("complete", {})
        code, out = self.run_wait(already=True)
        self.assertEqual(code, 0)
        self.assertIn("already had", out)

    def test_cancelled_fails(self):
        self.task("cancelled", {})
        self.assertEqual(self.run_wait()[0], 1)

    def test_check_task_unit(self):
        ct = send_task.check_task
        self.assertEqual(ct(None, None, True, True, seen=False)[0], None)
        self.assertEqual(ct(None, None, True, True, seen=True)[0], "fail")
        self.assertEqual(ct("local", "{}", True, True, seen=True)[0], None)
        self.assertEqual(ct("complete", "{}", False, True, seen=True)[0], "fail")
        self.assertEqual(ct("complete", '{"error": ""}', True, True, seen=True)[0], "ok")


class KeychainTests(unittest.TestCase):
    """Runs against a fake `security` so the real Keychain is not touched."""

    def setUp(self):
        self.store = {}
        self.commands = []

        def runner(args, input=None, capture_output=True, text=True):
            if args[:2] == ["/usr/bin/security", "-i"]:
                lines = input.strip().split("\n")
                # Delete first, so a pre-created item's ACL is not inherited; then add.
                self.assertTrue(lines[0].startswith("delete-generic-password"))
                self.assertTrue(lines[1].startswith("add-generic-password"))
                self.commands.append(lines)
                # Never on argv: the secret only travels on stdin.
                parts = lines[1].split('"')
                acct, svc, blob = parts[1], parts[3], parts[7]
                self.store[(svc, acct)] = blob
                return subprocess.CompletedProcess(args, 0, "", "")
            if args[1] == "find-generic-password":
                key = (args[args.index("-s") + 1], args[args.index("-a") + 1])
                if key in self.store:
                    return subprocess.CompletedProcess(args, 0, self.store[key] + "\n", "")
                return subprocess.CompletedProcess(args, 44, "", "not found")
            raise AssertionError(args)

        self.runner = runner

    def test_roundtrip(self):
        payload = {"refresh_token": "0.A!*$weird/chars+=", "client_secret": "GOCSPX-x"}
        c.keychain_set("a@b.c", payload, runner=self.runner)
        self.assertEqual(c.keychain_get("a@b.c", runner=self.runner), payload)
        self.assertIsNone(c.keychain_get("other@b.c", runner=self.runner))

    def test_rejects_odd_account_names(self):
        with self.assertRaises(c.KeychainError):
            c.keychain_set('a"b', {"x": 1}, runner=self.runner)


class StatusTests(unittest.TestCase):
    def test_collect_on_minimal_schema(self):
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "edgehill.db"
            conn = sqlite3.connect(path)
            conn.executescript("""
                CREATE TABLE Folder (id, accountId, version, data, path, role, createdAt, updatedAt);
                CREATE TABLE Label (id, accountId, version, data, path, role, createdAt, updatedAt);
                CREATE TABLE Thread (id, accountId, lastMessageReceivedTimestamp, subject, starred, unread);
                CREATE TABLE ThreadCounts (categoryId TEXT PRIMARY KEY, unread INTEGER, total INTEGER);
                CREATE TABLE Message (id, accountId, data, date, draft, unread, starred, threadId);
                CREATE TABLE MessageBody (id, value, fetchedAt);
                CREATE TABLE MessageFolder (rowid INTEGER PRIMARY KEY, accountId, messageId, folderId, remoteUID, unread, starred, draft, remoteXGMLabels, pendingFolderId);
                CREATE TABLE Task (id, version, data, accountId, status);
            """)
            conn.execute("INSERT INTO Folder VALUES ('f1','acct','1',?, 'INBOX','inbox',0,0)",
                         (json.dumps({"localStatus": {"uidnext": 3, "syncedMinUID": 1, "busy": False, "bodiesPresent": 1, "bodiesWanted": 2}}),))
            conn.execute("INSERT INTO Label VALUES ('l1','acct','1','{}','Work','',0,0)")
            conn.execute("INSERT INTO ThreadCounts VALUES ('f1', 1, 2)")
            conn.execute("INSERT INTO Thread VALUES ('t1','acct',100,'s',0,1)")
            conn.execute("INSERT INTO Thread VALUES ('t2','acct',200,'s',0,0)")
            conn.execute("INSERT INTO Message VALUES ('m1','acct','{}',100,0,1,0,'t1')")
            conn.execute("INSERT INTO Message VALUES ('m2','acct','{}',200,0,0,1,'t2')")
            conn.execute("INSERT INTO MessageBody VALUES ('m1','<p>x</p>',NULL)")
            conn.execute("INSERT INTO MessageFolder VALUES (1,'acct','m1','f1',1,1,0,0,'[\"Work\"]',NULL)")
            conn.execute("INSERT INTO MessageFolder VALUES (2,'acct','m2','f1',2,0,1,0,'[]',NULL)")
            conn.commit()
            conn.close()
            info = status.collect(status.connect_ro(path), "acct")
        self.assertEqual(info["messages"], 2)
        self.assertEqual(info["threads"], 2)
        self.assertEqual(info["with_body"], 1)
        self.assertEqual(info["without_body"], 1)
        self.assertEqual(info["oldest"], 100)
        self.assertEqual(info["newest"], 200)
        self.assertEqual(info["folders"][0]["messages"], 2)
        self.assertEqual(info["folders"][0]["threads"], 2)
        self.assertEqual(info["folders"][0]["initial_sync"], 1.0)
        self.assertEqual(info["labels"][0]["messages"], 1)
        self.assertTrue(all(ok for _, ok, _ in status.checklist(info)))


class EngineBinaryTests(unittest.TestCase):
    def _binary(self, d, info):
        engine_dir = Path(d) / "engine"
        engine_dir.mkdir()
        binary = engine_dir / "mailsync"
        binary.write_text("#!/bin/sh\n")
        if info is not None:
            (engine_dir / "BUILD-INFO.txt").write_text(info)
        return binary

    def test_patched_build_accepted(self):
        with tempfile.TemporaryDirectory() as d:
            b = self._binary(d, "sha=x\npatch=0001-optional-identity-server.patch abc\n"
                                "patch=0002-body-sync-window-env.patch def\npatch=0003-remove-executable-path-check.patch 123\n")
            self.assertEqual(run_engine.build_patches(b), {"0001", "0002", "0003"})
            self.assertIsNone(run_engine.check_engine_patches(b))

    def test_build_without_0003_refused(self):
        with tempfile.TemporaryDirectory() as d:
            b = self._binary(d, "patch=0001-optional-identity-server.patch abc\n")
            with self.assertRaises(SystemExit) as cm:
                run_engine.check_engine_patches(b)
            self.assertIn("0003", str(cm.exception))

    def test_unknown_build_warns(self):
        with tempfile.TemporaryDirectory() as d:
            b = self._binary(d, None)
            self.assertIn("BUILD-INFO", run_engine.check_engine_patches(b))

    def test_no_symlink_launcher(self):
        self.assertFalse(hasattr(run_engine, "launchable_path"))
        with tempfile.TemporaryDirectory() as d:
            b = self._binary(d, None)
            os.chmod(b, 0o755)
            with mock.patch.dict(os.environ, {"PEREGRINE_MAILSYNC": str(b)}):
                self.assertEqual(run_engine.find_engine(), b.resolve())
                self.assertTrue(run_engine.find_engine().is_absolute())


class SafeTextTests(unittest.TestCase):
    def test_escapes_controls(self):
        out = c.safe_text("Re: \x1b]52;c;ZXZpbA==\x07 hi\r\nthere\u202e")
        self.assertNotRegex(out, r"[\x00-\x08\x0a-\x1f\x7f-\x9f\u202e]")
        self.assertIn("\\x1b", out)
        self.assertEqual(c.safe_text("a\tb"), "a\tb")
        self.assertEqual(c.safe_text("a\nb", keep_newlines=True), "a\nb")
        self.assertEqual(c.safe_text(None), "")
        self.assertEqual(c.safe_text("Ünïcødé ✓"), "Ünïcødé ✓")


class ContainerFolderTests(unittest.TestCase):
    def test_new_descriptors_use_peregrine(self):
        for provider in ("gmail", "office365"):
            d = c.make_descriptor(provider, "a@b.c", "", "cid", [])
            self.assertEqual(d["settings"]["container_folder"], "Peregrine")
            self.assertEqual(c.build_account_json(d, "RT")["settings"]["container_folder"], "Peregrine")
            self.assertNotIn("create_helper_folders", d["settings"])  # helper folders stay on (snooze)

    def test_old_descriptor_upgraded(self):
        d = c.make_descriptor("gmail", "a@b.c", "", "cid", [])
        d["settings"]["container_folder"] = ""
        self.assertEqual(c.build_account_json(d, "RT")["settings"]["container_folder"], "Peregrine")

    def test_id_unchanged_by_container(self):
        d = c.make_descriptor("gmail", "a@b.c", "", "cid", [])
        s = dict(d["settings"], container_folder="")
        self.assertEqual(c.id_for_account("a@b.c", s), d["id"])


class SocketOwnershipTests(unittest.TestCase):
    def test_private_socket_accepted(self):
        with tempfile.TemporaryDirectory(dir="/tmp") as d:
            os.chmod(d, 0o700)
            path = Path(d) / "x.sock"
            srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            srv.bind(str(path))
            try:
                c.check_private_socket(path)
            finally:
                srv.close()

    def test_group_writable_dir_refused(self):
        with tempfile.TemporaryDirectory(dir="/tmp") as d:
            os.chmod(d, 0o777)
            path = Path(d) / "x.sock"
            srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            srv.bind(str(path))
            try:
                with self.assertRaises(PermissionError):
                    c.check_private_socket(path)
            finally:
                srv.close()

    def test_regular_file_refused_and_missing_is_not_found(self):
        with tempfile.TemporaryDirectory(dir="/tmp") as d:
            os.chmod(d, 0o700)
            path = Path(d) / "x.sock"
            with self.assertRaises(FileNotFoundError):
                c.check_private_socket(path)
            path.write_text("")
            with self.assertRaises(PermissionError):
                c.check_private_socket(path)

    def test_foreign_owner_refused(self):
        with tempfile.TemporaryDirectory(dir="/tmp") as d:
            os.chmod(d, 0o700)
            path = Path(d) / "x.sock"
            srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            srv.bind(str(path))
            try:
                with mock.patch.object(os, "getuid", lambda: os.geteuid() + 1):
                    with self.assertRaises(PermissionError):
                        c.check_private_socket(path)
            finally:
                srv.close()

    def test_send_task_does_not_connect_to_unchecked_socket(self):
        with mock.patch.object(c, "check_private_socket", side_effect=PermissionError("not yours")), \
                mock.patch.object(socket, "socket") as sock:
            with self.assertRaises(ConnectionError):
                send_task.send_via_socket("acct", {"type": "wake-workers"})
            sock.assert_not_called()


class ResetGuardTests(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.mkdtemp(prefix="m0r-", dir="/tmp")
        self.env = mock.patch.dict(os.environ, {"PEREGRINE_M0_HOME": self.home})
        self.env.start()
        import shutil
        self.addCleanup(shutil.rmtree, self.home, True)
        self.addCleanup(self.env.stop)
        self.desc = c.make_descriptor("gmail", "r@b.c", "", "cid", [])
        c.save_descriptor(self.desc)

    def test_nothing_running(self):
        self.assertIsNone(run_engine.sync_running(self.desc["id"]))

    def test_live_socket_blocks_reset(self):
        path = c.control_socket_path(self.desc["id"])
        c.ensure_private_dir(path.parent)
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        srv.bind(str(path))
        srv.listen(8)
        self.addCleanup(srv.close)
        self.assertIn("socket", run_engine.sync_running(self.desc["id"]))
        import contextlib
        import io
        err = io.StringIO()
        with contextlib.redirect_stderr(err), mock.patch.object(run_engine, "EngineRun") as er:
            code = run_engine.main(["r@b.c", "--mode", "reset"])
        self.assertEqual(code, 3)
        er.assert_not_called()  # neither migrate nor reset started
        self.assertIn("Ctrl-C", err.getvalue())

    def test_stale_socket_does_not_block(self):
        path = c.control_socket_path(self.desc["id"])
        c.ensure_private_dir(path.parent)
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        srv.bind(str(path))
        srv.close()  # file left behind, nobody listening
        self.assertIsNone(run_engine.sync_running(self.desc["id"]))

    def test_live_pidfile_blocks(self):
        pf = run_engine.pidfile_path(self.desc["id"])
        c.ensure_private_dir(pf.parent)
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
        self.addCleanup(child.wait)
        self.addCleanup(child.kill)
        pf.write_text(f"{child.pid}\n")
        self.assertIn(str(child.pid), run_engine.sync_running(self.desc["id"]))
        child.kill()
        child.wait()
        self.assertIsNone(run_engine.sync_running(self.desc["id"]))

    def test_sync_mode_not_guarded(self):
        with mock.patch.object(run_engine, "sync_running", return_value="x") as sr, \
                mock.patch.object(run_engine, "EngineRun") as er:
            er.return_value.migrate.return_value = True
            er.return_value.run_sync.return_value = 0
            self.assertEqual(run_engine.main(["r@b.c"]), 0)
        sr.assert_not_called()


if __name__ == "__main__":
    unittest.main()


ENGINE = c.REPO_ROOT / "build" / "engine" / "mailsync"


@unittest.skipUnless(ENGINE.exists() or os.environ.get("PEREGRINE_MAILSYNC"), "engine not built (scripts/build-engine.sh)")
class EnginePlumbingTests(unittest.TestCase):
    """Runs the real engine against a fake Microsoft account: a local token endpoint answers
    the refresh and the IMAP host is a closed local port, so with a good token the engine stays
    up in its connection-error retry loop. Checks migrate, account/identity on stdin, the delta
    log, the control socket (allowlist included) and task queueing, rotated-token write-back,
    offline display, a clean stop, and how token refusals end (or do not end) the process.
    Nothing leaves the machine and the real Keychain is not touched."""

    ROTATED = "0.AROTATED" + "r" * 70

    def _run(self, token_status, token_body, drive):
        import contextlib
        import http.server
        import io
        import shutil

        class Token(http.server.BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_POST(self):
                self.rfile.read(int(self.headers.get("Content-Length", 0)))
                body = json.dumps(token_body).encode()
                self.send_response(token_status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        token_srv = http.server.HTTPServer(("127.0.0.1", 0), Token)
        threading.Thread(target=token_srv.serve_forever, daemon=True).start()
        self.addCleanup(token_srv.server_close)
        self.addCleanup(token_srv.shutdown)
        token_url = f"http://127.0.0.1:{token_srv.server_address[1]}/oauth2/v2.0/token"

        home = tempfile.mkdtemp(prefix="m0t-", dir="/tmp")
        self.addCleanup(shutil.rmtree, home, True)
        store = {}
        email = "plumbing@example.invalid"
        real_env = c.engine_env

        def fake_env(desc, secret, base=None, bodies=None):
            env = real_env(desc, secret, base, bodies)
            env["MS_OAUTH_TOKEN_URL"] = token_url
            return env

        with mock.patch.dict(os.environ, {"PEREGRINE_M0_HOME": home}), \
                mock.patch.object(c, "engine_env", fake_env), \
                mock.patch.object(c, "keychain_get", lambda a, **k: store.get(a)), \
                mock.patch.object(c, "keychain_set", lambda a, p, **k: store.__setitem__(a, p)):
            d = c.make_descriptor("office365", email, "P", "guid", c.microsoft_scopes(), tenant="t")
            d["settings"]["imap_host"] = "127.0.0.1"
            d["settings"]["imap_port"] = 9  # closed: connection refused, retried
            c.save_descriptor(d)
            store[email] = {"refresh_token": "0.AORIGINAL" + "o" * 70}
            runner = run_engine.EngineRun(email, "sync", verbose=False, quiet=True)
            self.assertTrue(Path(runner.argv0).is_absolute())
            self.assertNotIn("mailspring", str(runner.argv0).lower())
            self.assertTrue(runner.migrate())
            results = {}
            out = io.StringIO()
            with open(os.devnull) as devnull, mock.patch.object(sys, "stdin", devnull), \
                    contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
                t = threading.Thread(target=drive, args=(runner, d, results))
                t.start()
                code = runner.run_sync()
                t.join()
            return code, out.getvalue(), results, store, d, Path(home), email

    @staticmethod
    def _wait_socket(d):
        sock = c.control_socket_path(d["id"])
        for _ in range(100):
            if sock.exists():
                return
            threading.Event().wait(0.1)

    def test_sync_plumbing(self):
        rotated = self.ROTATED

        def drive(runner, d, results):
            self._wait_socket(d)
            results["running"] = run_engine.sync_running(d["id"])
            results["wake"] = send_task.send_via_socket(d["id"], {"type": "wake-workers"})
            results["task"] = send_task.send_via_socket(
                d["id"], {"__cls": "ChangeStarredTask", "threadIds": ["no-such-thread"], "messageIds": [], "starred": True})
            results["bad"] = send_task.send_via_socket(d["id"], {"nope": 1})
            results["crash"] = send_task.send_via_socket(d["id"], {"type": "test-crash"})
            results["send"] = send_task.send_via_socket(d["id"], {"__cls": "SendDraftTask", "headerMessageId": "x"})
            results["shape"] = send_task.send_via_socket(d["id"], {"type": "need-bodies", "ids": [1]})
            threading.Event().wait(4)
            runner.stop()

        code, out, results, store, d, home, email = self._run(
            200, {"access_token": "fake-access", "expires_in": 3600, "refresh_token": rotated}, drive)
        self.assertIn("syncing plumbing@example.invalid", out)
        self.assertNotIn("ORIGINAL", out)
        self.assertEqual(code, 0)  # still alive (retrying) until stopped, despite the closed port
        self.assertIn("socket", results["running"])  # what --mode reset checks
        self.assertTrue(results["wake"]["ok"])
        self.assertTrue(results["task"]["ok"])
        for k in ("bad", "crash", "send", "shape"):
            self.assertFalse(results[k]["ok"], k)
        self.assertIn("not allowed", results["crash"]["error"])
        self.assertEqual(store[email]["refresh_token"], rotated)  # ProcessAccountSecretsUpdated
        self.assertIn("OFFLINE", out)  # ProcessState.connectionError from the refused IMAP port
        log = (home / "logs" / email / "deltas.jsonl").read_text()
        self.assertIn('"m0-sent"', log)
        self.assertIn("ChangeStarredTask", log)
        self.assertNotIn("test-crash", log)
        self.assertNotIn("ORIGINAL", log)
        self.assertNotIn("ROTATED", log)
        engine_log = (home / "engine" / f"mailsync-{d['id']}.log").read_text()
        self.assertIn("ChangeStarredTask", engine_log)
        self.assertIsNone(run_engine.sync_running(d["id"]))  # socket and pid file cleaned up

    def test_invalid_grant_aborts_and_is_classified(self):
        def drive(runner, d, results):
            for _ in range(300):  # the engine should abort by itself
                if runner.proc and runner.proc.poll() is not None:
                    return
                threading.Event().wait(0.1)
            runner.stop()

        code, out, *_ = self._run(400, {"error": "invalid_grant", "error_description": "AADSTS70008: expired"}, drive)
        self.assertEqual(code, 1)
        self.assertIn("[reauth]", out)
        self.assertIn("oauth.py", out)

    def test_retryable_token_refusal_is_reported_without_exit(self):
        def drive(runner, d, results):
            for _ in range(150):
                if "SIGN-IN PROBLEM" in "".join(runner.stderr_tail) or runner.token_loops:
                    break
                threading.Event().wait(0.1)
            results["alive"] = runner.proc.poll() is None
            runner.stop()

        code, out, results, *_ = self._run(
            400, {"error": "unauthorized_client", "error_description": "AADSTS700016: app not found"}, drive)
        self.assertTrue(results["alive"])
        self.assertEqual(code, 0)
        self.assertIn("SIGN-IN PROBLEM", out)
        self.assertIn("retries every 120 s", out)
