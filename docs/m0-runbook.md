# M0 runbook: sync both mailboxes with the bare engine

**Exit test (PRD §M0):** both mailboxes (Google Workspace, Microsoft 365) sync into SQLite
through `build/engine/mailsync` run from the command line, with no Mailspring app and no
Mailspring account.

The tooling is in `tools/m0/` (Python 3 standard library, no installs):

| Script | Does |
|---|---|
| `oauth.py google\|microsoft` | Browser sign-in (auth code + PKCE, loopback redirect). Refresh token goes to the Keychain, descriptor to `~/Library/Application Support/Peregrine-M0/accounts/<email>.json`, then runs the engine's login test |
| `run_engine.py <email>` | Migrates the DB, starts `mailsync --mode sync` for that account, prints one line per delta, saves the scrubbed delta stream, forwards tasks typed on stdin |
| `status.py` | Read-only report on the engine DB, with the M0 checklist |
| `send_task.py <email> star\|unstar\|read\|unread` | Queues a task on the running engine to check the stdin path |

Tokens are kept only in the Keychain (service `peregrine-m0`). They reach the engine on its
stdin, never on argv, and are scrubbed from everything the tools print or save. Text from
mail and servers (subjects, folder names, provider errors) is printed with control
characters escaped.

**The Keychain protects these tokens from other users, not from your own processes.** The
items are written with `/usr/bin/security`, so that tool is the trusted application on
each item, and any process running as you can read the refresh token without a prompt:
`security find-generic-password -s peregrine-m0 -a <email> -w`. Treat that as the same
protection as a 0600 file. The shipping app writes these items from its signed binary
through the Security framework, with an ACL that trusts only Peregrine and the engine.

The engine runs with `--identity null` and `IDENTITY_SERVER=disabled`, so it never contacts
Mailspring. `disabled` only works because of **patch 0001**: upstream's main() treats any
non-empty value as a server URL. `run_engine.py` reads `build/engine/BUILD-INFO.txt` and
refuses a build that does not list patches 0001 and 0003. It launches the binary by its
absolute path, which needs patch 0003: upstream release builds exit 2 unless argv[0]
contains "mailspring".

Accounts are created the way Mailspring's onboarding creates them. Microsoft 365 work and
school accounts use provider `office365`, the provider Mailspring uses for them. Mailspring
uses `outlook` only for personal Microsoft accounts. The engine treats both the same.
`settings.container_folder` is `Peregrine`. On every folder-list pass, the engine makes sure
some folder has the role "snoozed". If none does, it creates **`Peregrine/Snoozed`** on the
server: a nested label in Gmail, a folder in Microsoft 365. It creates it again if you
delete it. M0 keeps helper folders because server-side snooze needs that folder. The parent
is named Peregrine, not Mailspring. A mailbox that already has `Mailspring/Snoozed` or
`[Mailspring]/Snoozed` keeps using that folder, and no Peregrine folder is created. Older
M0 descriptors with an empty container are upgraded when the engine starts.

## 0. Build the engine

```bash
scripts/build-engine.sh                # -> build/engine/mailsync
python3 -m unittest discover tools/m0  # 101 tests; 3 run the real engine against a fake account
```

## 1. Google Workspace: OAuth Desktop client

Use the Workspace organisation's Google Cloud console (console.cloud.google.com), signed in
as a user in that organisation.

1. Create a project, e.g. `peregrine-m0`.
2. **Google Auth Platform → Branding:** set the app name and support email.
   **Audience:** User type **Internal**. Internal apps skip Google verification, including
   for the restricted `https://mail.google.com/` scope, and their refresh tokens do not
   expire weekly.
   **Personal Gmail (no Workspace):** the user type has to be **External**. While an
   External app's publishing status is **Testing**, Google expires its refresh tokens after
   **seven days**, so you must sign in again every week (Settings → Accounts → Sign in
   again), or publish the app (In production), which for `https://mail.google.com/` means
   Google's restricted-scope verification. Add yourself under Test users while testing.
3. **Data access** (optional for Internal apps): add `https://mail.google.com/`, `openid`,
   `email`, `profile`, `…/auth/contacts`, `…/auth/calendar`.
4. **Clients → Create client → Application type: Desktop app.** Copy the client ID and the
   client secret. Download the JSON, because the console may show the secret only once.
   Desktop clients accept `http://127.0.0.1:<any port>` redirects, so you don't register a
   redirect URI.
5. **APIs & Services → Library**: enable the **Gmail API** (Peregrine reads your Gmail
   signatures and verified "Send mail as" addresses with it, `users.settings.sendAs.list`,
   and imports them into Settings → Identities; without it Settings shows "Enable the Gmail
   API…" and mail is not affected). Optional, for contact sync: the **People API**; for
   calendar: the **CalDAV API**. Without those, contact / calendar sync logs errors but mail
   is not affected.
6. Workspace admin checks (admin.google.com):
   - **Apps → Google Workspace → Gmail → End User Access → POP and IMAP access**: IMAP enabled.
   - **Security → Access and data control → API controls**: if third-party access is
     restricted, set this client ID to **Trusted**.
   - In Gmail settings → Labels, keep **All Mail** set to "Show in IMAP". The engine syncs
     All Mail, Spam and Trash. Every other label is synced as a label.

Scopes requested: `openid email profile https://mail.google.com/` plus `contacts` and
`calendar`. These match Mailspring's `GMAIL_SCOPES`: IMAP/SMTP use XOAUTH2 with
mail.google.com, and the engine's Google contacts and CalDAV workers reuse the same refresh
token. With `--mail-only`, only mail is requested.

## 2. Microsoft 365: Entra ID public-client app

At entra.microsoft.com, as an admin or with IT:

1. **App registrations → New registration.** Name: `Peregrine (M0)`. Supported account types:
   **this organisational directory only (single tenant)**. Redirect URI platform:
   **Public client/native (mobile & desktop)**, value `http://localhost`. Entra ignores the
   port on localhost redirects. Do not choose SPA or Web.
   Entra's docs prefer `http://127.0.0.1`, but the portal refuses http loopback IPs (they
   can only be added in the manifest), and Entra documents the any-port match only for
   `localhost`. M0 therefore keeps `localhost`. `oauth.py` listens on 127.0.0.1 and [::1]
   on the same port. If another process holds [::1] on that port, `oauth.py` picks a new
   port, so the browser can never deliver the code to someone else.
2. **Authentication:** set **Allow public client flows = Yes**. No client secret is used.
3. **API permissions → Add → Microsoft Graph → Delegated:**
   - `offline_access`, `openid`, `email`, `profile`, `User.Read`
   - `IMAP.AccessAsUser.All`, `SMTP.Send`. These are outlook.office.com scopes and may also
     appear under *Office 365 Exchange Online*. **Both are required, even with Graph send.**
     Every time the engine refreshes its IMAP/SMTP token (about hourly, and after a rejected
     login), it asks for `IMAP.AccessAsUser.All` and `SMTP.Send` together, whatever
     `graph_send` says. If `SMTP.Send` is not consented, Microsoft refuses that refresh and
     mail sync stops. Consenting to `SMTP.Send` does not turn SMTP AUTH on for the mailbox.
   - `Mail.ReadWrite`, `Mail.Send` (Graph send, see below)
   - For calendar and contact sync: `Calendars.ReadWrite`, `Calendars.ReadWrite.Shared`,
     `Contacts.ReadWrite`, `Contacts.ReadWrite.Shared`

   Then choose **Grant admin consent for \<tenant\>**. If the tenant blocks user consent,
   sign-in fails with AADSTS65001 until an admin grants consent.
4. Copy the **Application (client) ID** and the **Directory (tenant) ID**.
5. Exchange Online (PowerShell, `Connect-ExchangeOnline`):
   ```powershell
   Get-CASMailbox you@corp.com | fl ImapEnabled,SmtpClientAuthenticationDisabled
   Set-CASMailbox you@corp.com -ImapEnabled $true                       # required
   Set-CASMailbox you@corp.com -SmtpClientAuthenticationDisabled $false # only if not sending via Graph
   ```
   Conditional Access policies that block "other clients" or legacy auth must allow this
   app.

Scopes follow Mailspring's `O365_SCOPES` plus `O365_GRAPH_SEND_SCOPES`. The authorize request
asks for everything on one consent screen. The code exchange asks only for the Graph scopes,
because one token request can cover only one resource. The engine then exchanges the refresh
token for an outlook.office.com token (IMAP/SMTP) or a Graph token on its own.
`graph_send: true` is set when Mail.Send and Mail.ReadWrite are granted. Mail then goes out
through Graph, which works even when the tenant disables SMTP AUTH. Use `--no-graph-send` to
send over SMTP instead. `SMTP.Send` is still requested and must still be granted. Right
after sign-in, `oauth.py` sends the same refresh request the engine will send
(`IMAP.AccessAsUser.All SMTP.Send`, no client secret). If Microsoft refuses it, or leaves
either scope out, `oauth.py` stops with an error that names the missing consent. The tenant
ID is saved, and the engine refreshes against `login.microsoftonline.com/<tenant>/…`
(`MS_OAUTH_TOKEN_URL`), which single-tenant apps require (the upstream engine uses
`/common`).

## 3. Sign in

```bash
export PEREGRINE_GOOGLE_CLIENT_ID='…apps.googleusercontent.com'
export PEREGRINE_GOOGLE_CLIENT_SECRET='…'        # or leave unset to be prompted (hidden)
python3 tools/m0/oauth.py google

export PEREGRINE_MS_CLIENT_ID='<application id>'
python3 tools/m0/oauth.py microsoft --tenant '<directory (tenant) id>'
```

Each command opens the browser and waits for the redirect. The Google client secret is stored
in the Keychain, and the client IDs and tenant in `Peregrine-M0/clients.json`. Later runs
therefore need no environment variables. Each sign-in finishes by running
`run_engine.py <email> --mode test` and should print:

```
PASS  you@corp.com: IMAP and SMTP sign-in work (...)
```

## 4. Sync

Run one terminal per account:

```bash
python3 tools/m0/run_engine.py you@workspace.com             # bodies: last 90 days (engine default)
python3 tools/m0/run_engine.py you@m365.com --bodies all     # all bodies (patch 0002); several GB
```

You should see worker states, then lines like:

```
20:41:07 +Message ×50      | Message 1,250  Thread 980  Folder 3  Label 41 | folders 1/3 synced · [Gmail]/All Mail 37% bodies 412/2000
```

The first sync of a large mailbox takes hours. Press Ctrl-C to stop. A later run resumes
where the last one stopped.

The engine stays running while it is offline. `run_engine.py` prints `OFFLINE` when the
engine reports `ProcessState.connectionError`, and `online again` when that clears. Type
`:wake` to retry now instead of waiting up to 120 s.

When the engine stops by itself, `run_engine.py` prints a category and a next step. It
works these out from the signal and the last exception the engine printed. Every fatal
runtime error is `SIGABRT`; there are no meaningful exit codes.

| Category | Meaning |
|---|---|
| `[reauth]` | `invalid_grant`: run `oauth.py` again |
| `[consent]` | A scope is not consented, for example SMTP.Send |
| `[client]` | Wrong client ID or secret, or the app is not a public client |
| `[auth]` | IMAP rejected the login 3 times, about 2.5 min apart |
| `[certificate]` / `[tls]` | Captive portal or intercepting proxy |
| `[bad-packet]` | A malformed stdin packet: a tooling bug |
| `[orphaned]` | 141: the engine lost its stdin |
| `[config]` | 1: bad launch config |
| `[unpatched]` | 2: the build is missing patch 0003 |
Files: `Peregrine-M0/engine/edgehill.db` (the DB), `engine/mailsync-<id>.log` (the engine log),
`logs/<email>/deltas.jsonl` (the scrubbed stdout stream, rotated at 64 MB),
`logs/<email>/engine-stderr.log`.

## 5. Evidence

```bash
python3 tools/m0/status.py                 # tables plus the M0 checklist per account
python3 tools/m0/status.py --json > ~/m0-status.json
```

To check the stdin task path on real mail, run these in a second terminal while the account
is syncing. Each command changes the newest Inbox thread and then reverts it:

```bash
python3 tools/m0/send_task.py you@workspace.com star --wait     # then check the star in Gmail web
python3 tools/m0/send_task.py you@workspace.com unstar --wait
python3 tools/m0/send_task.py you@m365.com unread --wait        # bold in Outlook web
python3 tools/m0/send_task.py you@m365.com read --wait
```

`--wait` passes only when the task row is `complete`, its data has no `error`, and the
thread has the new flag. The engine also marks a task `complete` when the IMAP STORE fails,
and records the failure in the task's `error`, so the tool checks that field too. If the
thread already had the target value, `send_task.py` warns before sending. A pass then only
shows that the task ran without an error. Run the inverse command first.

The control socket that `send_task.py` uses only forwards `wake-workers`, `need-bodies` and
`ChangeStarredTask` / `ChangeUnreadTask` / `ChangeFolderTask` / `ChangeLabelsTask`.
`send_task.py` checks that the socket and its directory belong to you before it connects.

You can also type a JSON line into the `run_engine.py` terminal. The `:wake` shortcut forces
a sync pass. A bare task is wrapped in `queue-task` for you, for example:
`{"__cls":"ChangeStarredTask","threadIds":["<id>"],"messageIds":[],"starred":true}`.
The terminal accepts any packet type. Both paths check the packet's shape before it reaches
the engine, because a wrong-typed field (for example `"type":5`, a missing task `status`, or
non-string `ids`) makes the engine abort. A message-scoped task carries `messageIds` and
**no `threadIds` key at all**: the engine uses `threadIds` whenever the key is present,
even when the list is empty.

### What "pass" looks like

The exit test passes when all of these hold for **both** accounts:

1. `oauth.py` → `PASS … IMAP and SMTP sign-in work`.
2. `status.py` ticks all five checks: folder list synced, inbox present, messages synced,
   initial sync complete in every folder (100 %, not busy), message bodies stored.
3. The `msgs` column is close to the `server` column for each folder. The oldest message
   date matches the oldest mail in webmail.
4. `send_task.py … --wait` prints `OK: … remote phase completed`, and the change shows in
   webmail.
5. The run used no Mailspring app and no Mailspring ID: identity `null`,
   `IDENTITY_SERVER=disabled` (patch 0001).

Record the `status.py` output in `docs/m0-findings.md`. It shows folder names and counts, not
message content.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `AADSTS50194` | Single-tenant app: pass `--tenant <tenant id>` |
| `AADSTS50011` / `AADSTS9002327` | Redirect must be `http://localhost` under *Mobile and desktop applications* |
| `AADSTS65001` | Admin consent missing (step 2.3) |
| `oauth.py`: "Microsoft refused the IMAP/SMTP token…" or "…without SMTP.Send" | Add and consent `SMTP.Send` (and `IMAP.AccessAsUser.All`), then sign in again. This applies with Graph send too |
| `redirect_uri_mismatch` (Google) | The client is not a *Desktop app* |
| `admin_policy_enforced` / `org_internal` | Trust the app in Workspace API controls / sign in with an account in that organisation |
| Test FAIL `ErrorAuthentication (IMAP)` on M365 | `Set-CASMailbox -ImapEnabled $true`; check Conditional Access |
| `… (SMTP)` on M365 | Enable SMTP AUTH for the mailbox, or sign in again with Graph send granted |
| Engine `[reauth]` "refused the stored refresh token" (`invalid_grant`) | Run `oauth.py` again |
| Engine `[consent]` / `AADSTS65001` on a refresh | Consent is missing for a scope the engine asks for, usually `SMTP.Send`. Grant it, then run `oauth.py` again |
| `SIGN-IN PROBLEM: the token endpoint refused the refresh (HTTP 400 …)`, but the engine keeps running | Any token-endpoint 4xx other than 401, 403 or `invalid_grant` is retried every 120 s without end. Examples: `unauthorized_client`, `invalid_scope`, `invalid_request`, a wrong tenant. Nothing syncs, there is no exit and no `OFFLINE`. Fix the client or tenant (sections 1 and 2), Ctrl-C, run `oauth.py` again, then restart |
| `OFFLINE` that never clears | Network, proxy, or an unreachable token URL. Check `MS_OAUTH_TOKEN_URL` and the tenant in `clients.json` |
| Engine `[certificate]` / `[tls]` | A captive portal or intercepting proxy. This is not a sign-in problem: change networks and restart |
| Engine `[unpatched]` / "built without patch 0003" | Rebuild: `scripts/build-engine.sh` |
| `ErrorGmailIMAPNotEnabled` / All Mail not found | Step 1.6 |
| Start over for one account | **Stop that account's sync first** (Ctrl-C in its `run_engine.py` terminal). Reset deletes every row of the account and must not run under a live writer. Then run `run_engine.py <email> --mode reset`. It refuses while that account's control socket or pid file shows a live sync. To sign out: `security delete-generic-password -s peregrine-m0 -a <email>` and delete `accounts/<email>.json` |
