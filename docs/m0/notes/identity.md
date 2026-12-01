# PRD 13 risk 1: does Mailspring-Sync need a Mailspring identity to run?

Paths: engine = `/tmp/claude-0/-workspace/4d342004-ebaf-5aba-bf46-10fe56fbb67d/scratchpad/engine-src/MailSync/`, app = `/tmp/claude-0/-workspace/4d342004-ebaf-5aba-bf46-10fe56fbb67d/scratchpad/app-src/app/src/`. Paths below are relative to those roots. Sources were read only; nothing was modified.

## Verdict

**(1) No identity needed.** The engine starts and runs IMAP/SMTP sync with the identity argument set to the literal `null`. Three things degrade rather than block: CardDAV/CalDAV discovery for generic IMAP accounts, metadata sync, and feature-usage events. A literal `null` plus a non-empty `IDENTITY_SERVER` is the whole minimal config (see section 4).

## 1. How identity enters the engine

- Startup requires env `IDENTITY_SERVER` to be non-empty, or the process prints usage and exits 1: `MailSync/main.cpp:1235-1240`. Any value works, including an unreachable one.
- The identity arrives as `--identity <json>`, or as a line on stdin if the flag is absent: `main.cpp:1295-1300`. The string `"null"` sets the global identity to nullptr: `main.cpp:1304-1308`. An empty stdin line fails `json::parse` and exits 1 with "Invalid Identity JSON": `main.cpp:1304-1313`. So the literal `null` must be passed explicitly.
- If an identity is present, `valid()` requires `emailAddress` and `token`, or the process exits with `ErrorIdentityMissingFields`: `main.cpp:1316-1320`, `Models/Identity.cpp:40-45`.
- Identity `createdAt` selects the message/event ID scheme: `main.cpp:1363-1364` calls `MailUtils::setBaseIDVersion(createdAt)`. With no identity it uses `time(0)`, which means scheme 1: `MailUtils.cpp:717-723`. The ID-scheme comment is at `MailUtils.cpp:756-760`. This matters only for accounts whose existing database was built under a pre-2018-02-15 identity. Scheme 1 applies to messages dated after 2018-02-15 either way.
- Identity-side auth: `CreateIdentityRequest` builds a Basic token from `Identity::token()` when an identity exists, and sends an unauthenticated request when it does not: `MailSync/NetworkRequestUtils.cpp:683-696`. `PerformIdentityRequest` is at `NetworkRequestUtils.cpp:698-701`.
- No license, plan, Stripe, or quota check exists in the engine. A grep for stripe, plan, quota, and featureUsage finds only the feature-usage event post (`TaskProcessor.cpp:3054-3065`). Plan gating is app-side.
- Identity objects are never stored in SQLite: `Models/Identity.cpp:71-89` asserts on table access.

## 2. Every place the engine contacts the identity server

| # | Call site | What it does | Null identity | Identity present but server absent or failing | Controls |
|---|---|---|---|---|---|
| E1 | `MetadataWorker.cpp:43-49` (`run`), `:89-99` (`/metadata/{acct}` pagination, `/deltas/{acct}/head`), `:124` (`/deltas/{acct}/streaming`) | Metadata (plugin metadata) pull and streaming deltas | Logs "Metadata sync disabled, not logged in" and returns. The thread exits cleanly. | Retryable errors (connect, DNS, timeout) back off and retry: `MetadataWorker.cpp:70-80`. **Non-retryable errors call `abort()`**: `:75` and `:83`. A 401/403 is marked non-retryable at `NetworkRequestUtils.cpp:363`, and `ValidateRequestResp` runs at `MetadataWorker.cpp:151`. `abort()` takes down the whole engine process. | Identity arg (`main.cpp:1297-1313`). Thread created at `main.cpp:1400-1404`. |
| E2 | `TaskProcessor.cpp:2101-2121` (`performRemoteSyncbackMetadata`, POST `/metadata/{acct}/{id}/{plugin}`) | Pushes local metadata changes to the server | Guard at `:2102-2104` logs "Skipped metadata sync" and returns. Local metadata is still saved. | Throws through the task path (exception handling not traced; UNVERIFIED how the task retries). | Identity arg |
| E3 | `TaskProcessor.cpp:3054-3066` (`performRemoteSendFeatureUsageEvent`, POST `/api/feature_usage_event`) | Records app feature-usage counts for quotas | Guard at `:3055-3058` logs "Skipped" and returns. | Exception path, same as E2 (UNVERIFIED). | Identity arg |
| E4 | `DAVWorker.cpp:691` (`resolveAddressBook`, POST `/api/resolve-dav-hosts`), `DAVWorker.cpp:853-855` (`resolveCalendarHomeURL`, same endpoint) | Looks up the CardDAV and CalDAV host for an account from its domain and IMAP host. Used for every non-Gmail IMAP account (Gmail uses `calHost` at `DAVWorker.cpp:442`, `:917`, `:1621`). | **Not gated.** The request goes out unauthenticated (`NetworkRequestUtils.cpp:686-688` says this endpoint needs no auth). Whether production accepts that is UNVERIFIED. | Connect or DNS failure is classified offline (`SyncException.cpp:55-72`). CardDAV discovery returns without marking itself complete and retries next cycle (`DAVWorker.cpp:483-491`). CalDAV does the same at `DAVWorker.cpp:1636-1642`. A lazy caller on the write path (`DAVWorker.cpp:929`) gets a retryable exception. | `IDENTITY_SERVER` env. Override it with a local stub (see section 4). |
| E5 | `main.cpp:696-720` (`--mode install-check`, GET `/ping`) | Connectivity diagnostic only | Not an identity dependency (it only uses `IDENTITY_SERVER`). | Recorded as `http_check.error` in the JSON output (`main.cpp:722-724`). | `IDENTITY_SERVER` |

Not identity-related, verified: Gmail and Microsoft token refresh goes directly to `https://www.googleapis.com/oauth2/v4/token` or the Microsoft token URL (`MailSync/NetworkRequestUtils.cpp:197-211`). It uses `refresh_client_id` and `refresh_token` from the account's settings (`MailSync/XOAuth2TokenManager.cpp:121-128`, `MailSync/Models/Account.cpp:85-98`). MicrosoftGraph, GoogleContacts, and the MS calendar/contacts workers do not call the identity server.

## 3. App-side identity contacts (not needed for the engine)

Listed for completeness. These matter only if you run the app.

- `app/src/flux/mailspring-api-request.ts:44-47`: identity root URLs by environment (`id-staging` and `id.getmailspring.com` in production; localhost:5101 in development).
- `app/src/mailsync-process.ts:215-220`: passes `IDENTITY_SERVER` to the engine. It is `'unknown'` in the main process and the real URL in the renderer.
- `app/src/mailsync-process.ts:246`: writes the account JSON and then the identity JSON (`null` when logged out) to engine stdin.
- `app/src/flux/mailsync-bridge.ts:394`: `client.identity = IdentityStore.identity()`. `identity-store.ts:74-77` returns `null` when no identity is loaded. The app already launches the engine with a null identity in the logged-out state. Exact app-side gating is UNVERIFIED.
- `app/src/flux/stores/identity-store.ts:212-251`: fetches the identity from the identity server (app only).
- `app/src/flux/tasks/send-feature-usage-event-task.ts:22` (comment) and the engine task at E3.
- App-only, unrelated to the engine: `app/src/error-logger.js:165` (crash report to `id.getmailspring.com/report-crash`), `app/src/browser/autoupdate-manager.ts:49,62` (update feed keyed by identity id, `updates.getmailspring.com`), `app/internal_packages/onboarding/lib/oauth-signin-page.tsx:142` (OAuth redirect via `id.getmailspring.com`).
- App strings only: `mailsync-process.ts:80-83` (localized `ErrorIdentityMissingFields` message).

## 4. Minimal standalone configuration

Environment:
- `CONFIG_DIR_PATH=<writable dir>` (required, `main.cpp:1235`)
- `IDENTITY_SERVER=<any non-empty value>`, for example `http://127.0.0.1:9/unreachable`. The engine's own harness does this (`test/harness/mailsync.py:231-234`).
- Optional: `WORKER_STATE_EVENTS=1` (`DeltaStream.cpp:249`).

Run:
```
CONFIG_DIR_PATH=/path IDENTITY_SERVER=http://127.0.0.1:9/unreachable \
  ./mailsync --mode migrate  # once per DB; the harness runs this before each start (test/harness/mailsync.py:251-256)
CONFIG_DIR_PATH=/path IDENTITY_SERVER=http://127.0.0.1:9/unreachable \
  ./mailsync --mode sync --identity null --account '<account json>'
```

Account JSON: `Account::valid()` is the only required-fields check (`main.cpp:1282-1284`). For OAuth accounts, include `settings.refresh_client_id` and `settings.refresh_token`. For password accounts, include the IMAP and SMTP settings.

To keep CardDAV and CalDAV for generic IMAP accounts, point `IDENTITY_SERVER` at a local stub that answers `POST /api/resolve-dav-hosts` with `{"carddavHost": ..., "caldavHost": ...}`. The engine's fake Graph server already does this for tests (`test/fakeimap/graph.py:50-52`, `:313`).

## 5. Patch needed to disable the identity or metadata thread

- **Null identity (no patch needed):** the metadata thread already exits at `MetadataWorker.cpp:47-49`, and the identity-gated task paths return early at `TaskProcessor.cpp:2102` and `:3055`.
- **Force-disable even when an identity is present:** wrap the thread spawn at `MailSync/main.cpp:1400-1404` in a flag check. Also add a guard at the top of `MetadataWorker::run` (`MetadataWorker.cpp:47`) so the process cannot reach the `abort()` paths at `:75` and `:83`. The expiration thread (`main.cpp:1405`) does not reference identity (`grep -c identity MailSync/MetadataExpirationWorker.cpp` returns 0).
- **Disable identity-based DAV discovery without a stub:** the call sites are `DAVWorker.cpp:691` and `:853`. Replacing them with a local SRV or `.well-known` lookup is a real change, not a one-line patch.
- **Identity-free mode:** with `--identity null` the process never reads an identity token. A patch is only needed to force-disable identity when one is present.

## 6. Test or mode that runs without identity

- **Engine:** yes. `test/harness/mailsync.py:186-195` defaults `identity=None`. `_identity_arg` sends `null` (`:239-240`). The harness uses `IDENTITY_SERVER=http://127.0.0.1:9/unreachable` (`:231-234`) and runs `--mode sync` and `--mode migrate` with this config (`:243-268`). The engine's `test/` tree also contains a fake identity and DAV host server, `test/fakeimap/graph.py:50-52,313,974-975`, used for Graph scenarios, with `IDENTITY_SERVER` wired in `test/harness/servers/fake.py:132-135`.
- **App:** a null-identity path exists in production code (`mailsync-bridge.ts:394`, `identity-store.ts:74-77`). Whether the app has a spec that exercises it is UNVERIFIED.
- The engine's `CLAUDE.md` and `README.md` document the identity argument as required (`CLAUDE.md:58-59`, `README.md:149-156`). The code does not enforce that; `null` is accepted. The docs are stale on this point.

## Unverified

- Whether the production identity server accepts an unauthenticated `POST /api/resolve-dav-hosts` (E4).
- How a task exception from E2 and E3 is retried or failed in the task queue.
- Exact app gating of the null-identity launch.
- No live network calls were made. The engine was not built or run.
