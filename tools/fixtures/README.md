# Synthetic mailbox fixtures

`gen_mailbox.py` writes an `edgehill.db` that looks like one the Mailspring-Sync engine
produced (schema v17, `PRAGMA user_version = 17`), so the UI and the `db` module can be
developed and benchmarked without real accounts. Python 3 stdlib only; deterministic for a
given `--seed`.

```bash
# 100k threads / ~200k messages (~1 GB, ~40 s) → build/fixtures/edgehill.db
python3 tools/fixtures/gen_mailbox.py

# small fixture for fast tests (140 threads, < 2 MB) → tests/fixtures/db/small.db (committed)
python3 tools/fixtures/gen_mailbox.py --small

# options
python3 tools/fixtures/gen_mailbox.py --threads 20000 --seed 7 --out /tmp/edgehill.db --body-ratio 0.8
```

Run the app against it (no engines spawned):

```bash
mkdir -p "$HOME/peregrine-dev/engine"
cp build/fixtures/edgehill.db "$HOME/peregrine-dev/engine/"
PEREGRINE_HOME="$HOME/peregrine-dev" PEREGRINE_NO_ENGINE=1 pnpm tauri dev
```

With `PEREGRINE_HOME` set, the read-only attachment copies that preview, open and save act on
(docs/attachments.md §3.4) live in `$PEREGRINE_HOME/cache/Attachments`, not the app's cache
folder, and removing an account there deletes its copies from that folder.

## What is in it

- Schema: `tests/fixtures/engine/schema.sql` verbatim (the real engine DDL, incl. FTS5).
- Account `g7f3a9c1` (Gmail style, me = `alex@acme-workspace.test`): **Folders** `[Gmail]/All Mail`
  (all), `[Gmail]/Spam`, `[Gmail]/Trash`; **Labels** `INBOX` (inbox), `[Gmail]/Sent Mail`,
  `[Gmail]/Drafts`, `[Gmail]/Important`, `[Gmail]/Starred` (always empty, as on Gmail),
  `Work`, `Work/Acme`, `Receipts`, `Travel`, `Peregrine`, `Peregrine/Snoozed` (snoozed).
  Messages carry X-GM-LABELS strings (`\\Inbox`, `\\Sent`, `\\Important`, `\\Draft`, `Work`…).
- Account `m2e8b4d6` (Office 365 style, me = `alex.rivera@contoso-corp.test`): Folders
  only — `INBOX`, `Sent Items`, `Drafts`, `Deleted Items` (trash), `Junk Email` (spam),
  `Archive`, `Projects`, `Projects/Phoenix`, `Newsletters`, `Peregrine/Snoozed`.
- `Thread`, `Message`, `Folder`, `Label`, `File`, `Contact` rows hold model JSON in `data`
  shaped like the engine's (`Models/*.cpp`; compare `tests/fixtures/engine/*.jsonl`), and only
  the columns from each model's `columnsForQuery()` are filled (`Thread.snippet` /
  `participants` stay NULL). Thread aggregates (`unread`/`starred` counts, `lmrt`/`lmst`/
  `lmt`/`fmt`, `inAllMail`, `folders`/`labels` with `_refs`/`_u`, `participants`) follow
  `Thread::applyMessageAttributeChanges`; `ThreadCategory` and `ThreadCounts` are derived from
  them the way `Thread::afterSave` does.
- `MessageFolder` placements with UIDs (drafts at UID 0), `MessageBody` for ~90 % of messages,
  ~3 % `value IS NULL` placeholders, the rest missing (→ `need-bodies`). `fetchedAt` is text.
- Bodies: newsletters (table layout, `<style>` with remote `url()`/`@import`/`position:fixed`,
  remote images, `background=`, tracking pixel, a `javascript:` link), Gmail replies
  (`div.gmail_quote`), Outlook replies (`#divRplyFwdMsg` + `<hr>`), `-----Original Message-----`,
  Apple Mail (`blockquote type=cite`), plain text with `>` quotes, URLs and `<`/`&`, and ~1 %
  hostile bodies (scripts, event handlers, iframes, forms, CSS expressions, `cid:` image).
- Attachments (`File` + `Message.data.files`, inline `cid:` parts), contacts with engine-style
  `refs` scoring, `ThreadSearch` / `ContactSearch` rows, unread skewed to recent mail, ~3 %
  starred messages, ~1 % threads with a local draft, ~8 % spam/trash.

Not modelled: deletion stubs (`deleted-…` ids), `MessageOrphan`, `Task`, calendars/events,
`ModelPluginMetadata`, Exchange duplicate Sent copies.

## Fake IMAP + SMTP for password accounts (ACC-9)

`fake_imap_smtp.py <engine-test-dir> <user> <password>` starts the engine harness's fake IMAP
server (Dovecot personality) and fake SMTP server on 127.0.0.1 (cleartext), prints
`{"imap_port": n, "smtp_port": n}` and serves until stdin closes. The ignored Rust test
`accounts::imap_it` drives it:

```bash
cd src-tauri
PEREGRINE_ENGINE=$PWD/../build/engine/mailsync cargo test --lib accounts::imap_it -- --ignored --nocapture
```
