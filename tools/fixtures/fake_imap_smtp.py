#!/usr/bin/env python3
"""ACC-9 test helper: the engine harness's fake IMAP (Dovecot personality) and fake SMTP
servers on 127.0.0.1, cleartext, accepting one user name and password. Local only.

    fake_imap_smtp.py <engine-test-dir> <username> <password>

<engine-test-dir> is the engine's `test/` (third_party/Mailspring-Sync/test). Prints one JSON
line {"imap_port": n, "smtp_port": n} once both listen, then serves until stdin closes.
Used by the ignored Rust test `accounts::imap::it` (docs/m1-design.md "IMAP/SMTP accounts").
"""
import json
import sys


def main() -> int:
    if len(sys.argv) != 4:
        print(__doc__, file=sys.stderr)
        return 2
    test_dir, user, password = sys.argv[1:]
    sys.path.insert(0, test_dir)
    from fakeimap import FakeImapServer  # noqa: E402
    from fakeimap.smtp import FakeSmtpServer  # noqa: E402

    imap = FakeImapServer("dovecot", credentials=(user, password)).start()
    smtp = FakeSmtpServer(credentials=(user, password)).start()
    print(json.dumps({"imap_port": imap.port, "smtp_port": smtp.port}), flush=True)
    try:
        sys.stdin.read()
    finally:
        imap.stop()
        smtp.stop()
    return 0


if __name__ == "__main__":
    sys.exit(main())
