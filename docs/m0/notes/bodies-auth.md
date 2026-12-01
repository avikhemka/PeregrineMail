# Body window, OAuth/IMAP/SMTP auth, Graph send, Gmail labels (engine and app checkouts)

Paths below are relative to `scratchpad/engine-src/` (engine) or `scratchpad/app-src/` (app). All citations are file:line from the read-only checkouts. Items marked UNVERIFIED could not be confirmed from source.

## (a) Body window: three months, hard-coded in the engine

**Limit.** The window is a compile-time constant with no config key.
- `MailSync/SyncWorker.cpp:1585-1587`: `maxAgeForBodySync()` returns `24 * 60 * 60 * 30 * 3` seconds (about 90 days). The comment reads `// three months TODO pref!`. The "pref" was never built.
- Declared at `MailSync/SyncWorker.hpp:141`.
- Default: 90 days, computed as `time(0) - maxAgeForBodySync(folder)`.

**Where the cutoff applies.**
- Body download, `MailSync/SyncWorker.cpp:1646-1660` (`syncMessageBodies`). The cutoff comes from line 1660. The recent-candidates query is `Message.date > ?` (`SyncWorker.cpp:1622-1623`). Drafts older than the cutoff are handled by a second query (`Message.date <= ?`, same lines).
- Cache purge, `SyncWorker.cpp:1535-1552` (`cleanMessageCache`). Bodies fetched more than 14 days ago, and whose message date is older than the cutoff, are deleted (`SyncWorker.cpp:1546-1548`). Their attachment files are also removed (`SyncWorker.cpp:1568-1575`).
- Body count stats, `SyncWorker.cpp:1627-1635` (`countBodiesNeeded`).
- Spam and Trash never cache bodies (`SyncWorker.cpp:1589-1594`, `shouldCacheBodiesInFolder`).

**Config key or source change to lift the limit to everything.** No config key exists. The engine README (`engine-src/README.md:80-83`) says "configurable in the SyncWorker", which means source. The change is to make `maxAgeForBodySync()` return something at or above `time(0) + 1`. That makes the cutoff negative, so the recent-candidates query matches every message and the cache purge matches nothing. Two side effects follow from the same cutoff:
- The cache purge (`cleanMessageCache`) would stop removing old bodies. Peregrine should decide whether it wants that, given disk use.
- The body sync loop (30 per pass, `SyncWorker.cpp:1650-1700`) would then download every body the first time it runs. The engine's own stats (`LS_BODIES_WANTED`) would count the full mailbox.
This is a one-line source patch, not a config change. Prefer a proper setting if Peregrine is also changing the engine.

**On-demand fetch of old bodies.** Yes, the engine fetches them on request. Older bodies are not left unfetched.
- The client sends `need-bodies` (`MailSync/main.cpp:1066-1072`), which calls `SyncWorker::idleQueueBodiesToSync` (`SyncWorker.cpp:115-120`). The foreground worker then fetches them (`SyncWorker::idleCycleIteration`, `SyncWorker.cpp:~128` onward).
- Search with a `fetchLimit` downloads candidate bodies newest first (`MailSync/SearchWorker.cpp:284-292`, `391-392`, `450-456`). Bodies are stored through `MailProcessor::retrievedMessageBody`.
- `MailSync/Models/Message.cpp:370-371` says bodies outside the window are fetched only when the message is opened.

**Initial sync time and disk.** No documented estimate exists in either checkout. UNVERIFIED. The PRD line 564 says "Expect a long first sync and several GB", which is an estimate, not a measured figure. Header work is not windowed: the initial sync walks UIDs down to 1 for every folder (`SyncWorker.cpp:582-600`, first chunk 750, then `MAX_FULL_HEADERS_REQUEST_SIZE`). So headers and envelopes for all mail are fetched. Only bodies and attachments are windowed.

**App-side override.** The PRD (line 144) says "the app overrides it". No such override was found. A grep for `months`, `bodyWindow`, `syncMonths`, `maxAge`, and similar keys across `app/internal_packages`, `app/src` and `mailsync` found nothing relevant. The app passes no body-window setting in account settings (`onboarding-helpers.ts:480-495` shows the full settings it sends). So the PRD's claim is not supported by this checkout.

## (b) OAuth and IMAP/SMTP auth

**Where the token is used.**
- IMAP: `MailSync/MailUtils.cpp:1020-1027`. `setUsername(parts.username)`, `setOAuth2Token(parts.accessToken)`, `setAuthType(AuthTypeXOAuth2)`. The username is `account->IMAPUsername()` (`XOAuth2TokenManager.cpp`, `parts.username` assignment near line 143).
- SMTP: `MailSync/MailUtils.cpp:1077-1085`. The SMTP username is `smtp_username` if set, otherwise the IMAP-derived username. Then `setOAuth2Token` and `AuthTypeXOAuth2`.
- Calendars and contacts (DAV): `MailSync/DAVWorker.cpp:2354-2358` (Bearer header). Graph calendars and contacts use other audiences.

**Refresh.** The engine refreshes the token itself; it is not handed a fresh one.
- `MailSync/XOAuth2TokenManager.cpp:104-160` (`partsForAccount`). The cache is keyed by account and audience. A cached token is reused while `expiryDate > now + 60s` (line 116). Otherwise it calls `MakeOAuthRefreshRequest` (line 128) using `account->refreshClientId()` and `account->refreshToken()`. If there is no client id, it throws (lines 121-124). This is a lazy refresh on demand, not a timer.
- A rotated refresh token is saved and pushed to the app (`XOAuth2TokenManager.cpp:139-150`).
- `expires_in` defaults to 3600 s when absent (`XOAuth2TokenManager.cpp:~26-30`, constant `XOAUTH2_ASSUMED_EXPIRES_IN`).
- `invalidateTokenForAccount` (`XOAuth2TokenManager.cpp:163-166`) clears the Mail audience. Callers retry an IMAP login after a refusal.

**Refresh request.** `MailSync/NetworkRequestUtils.cpp:197-240` (`MakeOAuthRefreshRequest`).
- Gmail: POST to `https://www.googleapis.com/oauth2/v4/token` (line ~205). The body is `grant_type=refresh_token&client_id=...&refresh_token=...` (line 213). No `scope` parameter is sent, so Google returns the scopes originally granted.
- Gmail client secret: appended only when `client_id` equals the embedded `GMAIL_CLIENT_ID` env value (lines 236-239). This means the engine needs `GMAIL_CLIENT_SECRET` in its environment for the built-in client.
- Microsoft: token URL defaults to `https://login.microsoftonline.com/common/oauth2/v2.0/token`, overridable by `MS_OAUTH_TOKEN_URL` (lines 200-202).
- Microsoft mail audience (the IMAP and SMTP token): `scope=https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send` (lines 227-228). The same token is used for IMAP and SMTP.
- Microsoft Graph audiences: Mail (`graph.microsoft.com/Mail.ReadWrite`, `Mail.Send`, lines 221-222), Calendars (lines 223-224), Contacts (lines 225-226). Graph base URL is `https://graph.microsoft.com/v1.0` (`NetworkRequestUtils.cpp:375-377`).

**Hosts and scopes.**
- App scope list: `app/internal_packages/onboarding/lib/onboarding-constants.ts:31` for Gmail (`https://mail.google.com/`), and `:57-58` for Microsoft (`https://outlook.office.com/IMAP.AccessAsUser.All`, `https://outlook.office.com/SMTP.Send`).
- Microsoft hosts come from provider settings: `app/internal_packages/onboarding/lib/mailspring-provider-settings.json:2519` (`imap_host: outlook.office365.com`). `mailcore-provider-settings.json:1141` and `:1148` give `outlook.office365.com` and `smtp.office365.com`.
- Note the mismatch: the token audience is `outlook.office.com` while the IMAP and SMTP hosts are `outlook.office365.com` and `smtp.office365.com`. The app ships this combination. Microsoft accepts it in practice per the app's use, but that is not verified here. UNVERIFIED that Entra accepts the host-and-scope pairing for every tenant.

**Peregrine implication.** Refresh, scope selection and the Microsoft audience split all live in the engine (`XOAuth2TokenManager.cpp` and `NetworkRequestUtils.cpp`). A Rust core that replaces the engine must implement the same refresh-token grant per audience, the 60-second early refresh, and the rotated-refresh-token write-back.

## (c) SMTP-only, and where Graph sending lives

**Engine.** Graph sending exists in the engine, and it is already implemented.
- Per-account switch: `MailSync/Models/Account.cpp:182-188` (`sendsViaGraph()`) reads `settings.graph_send`.
- Send dispatch: `MailSync/TaskProcessor.cpp:2796-2812`. If `viaGraph`, it calls `_sendViaGraph`. Otherwise it calls `_sendViaSMTP`. There is no fallback from one to the other in this path (the error path of `_sendViaGraph` was not traced: UNVERIFIED).
- Graph send: `TaskProcessor.cpp:2554-2557` (`_sendViaGraph`) and `:2491-2503` (`_sendMIMEViaGraph`). It POSTs base64 MIME to `/me/messages`, then sends that draft. Token comes from `_graphAccessToken` (`TaskProcessor.cpp:~2313-2318`) with the `MicrosoftGraphMail` audience.
- Graph send ignores separate per-recipient bodies (`TaskProcessor.cpp:2797-2799`).

**App.** The app decides when the flag is set.
- `app/internal_packages/onboarding/lib/onboarding-helpers.ts:487-493`: `graph_send: !sharedMailboxAddress && grantsGraphSend(scope)`. Shared mailboxes keep SMTP.
- Scopes: `onboarding-constants.ts:61-65` (`O365_GRAPH_SEND_SCOPES = ['Mail.ReadWrite', 'Mail.Send']`).
- `engine-src/MailSync/Models/Account.cpp:182-184` says the flag is set "by the client's Microsoft onboarding only when the user consented to Graph Mail.Send".

**Answer.** The engine sends through Graph when `graph_send` is true, and through SMTP otherwise. The app only sets the flag. So Peregrine does not have to build Graph sending from scratch if it uses this engine. It would have to implement it if the Rust core replaces the engine.

**2.0 line.** The app CHANGELOG's top entry is `1.26.2 (10/22/2026)` (`app-src/CHANGELOG.md:3`). No 2.0 section or 2.0 notes were found in the CHANGELOG, `app-src/plans`, or `app-src/docs`. The only Graph mention in `plans` is a calendar note. The PRD's statement that "Mailspring 2.0 (release candidate, November 2026) can send through Microsoft Graph" (PRD line 558) is therefore UNVERIFIED from these checkouts. The Graph send path that the PRD expects from 2.0 already appears in this checkout behind `graph_send`. That suggests the checkout may already include it. Whether this checkout is the 2.0 line is UNVERIFIED.

**SMTP disabled.** If a tenant disables SMTP AUTH, the Graph path is the only send route. The engine needs `graph_send=true`, which requires the account to have been authorized with `Mail.Send` (`onboarding-helpers.ts:487-493`). Accounts authorized before that keep SMTP (`Account.cpp:182-184`). Graph sending also needs Mail.ReadWrite for the Sent Items copy (`onboarding-constants.ts:61-63`).

## (d) Gmail labels and All Mail, Trash, Spam

**System mailboxes.** `MailSync/constants.h:466-490`.
- `GMAIL_SYSTEM_MAILBOXES` maps each Gmail system mailbox to a role, a LIST flag, and an X-GM-LABELS name:
  - inbox: `\Inbox` (no LIST attribute, name INBOX)
  - sent: `\Sent`
  - drafts: `\Draft` (LIST says `\Drafts`)
  - important: `\Important`
  - starred: `\Starred` (LIST says `\Flagged`)
  - all: no X-GM label (All Mail)
  - spam: `\Spam`
  - trash: `\Trash`
- Gmail's All Mail is a role `all` and is never a label (`constants.h:466-470`).

**LIST mapping.** `MailSync/MailUtils.cpp:487-500` (`_roleForGmailSystemMailbox`). INBOX by name, then the LIST flag. `rolesForGmailFolders` (`MailUtils.cpp:508-520`) adds `snoozed` for the first Mailspring/Snoozed label. Other labels have no role (`MailUtils.cpp:503-506`).

**X-GM-LABELS on messages.**
- `MailSync/MailStore.cpp:58-78` reads `msg->gmailLabels()` and drops Trash and Spam from the label list. The comment says Gmail exposes them as folders and labels, and Mailspring wants them as folders only.
- `MailUtils.cpp:523-530` (`roleForGmailLabelName`) maps an X-GM-LABELS name to a role.
- `MailSync/Placement.cpp:27-32` parses `remoteXGMLabels` for each physical copy.
- `MailSync/MailStore.cpp:1098-1148` unions labels across a message's copies. The union is stored in `labels`.
- `Message.cpp:419-432` (`_labelRoles`) maps the labels to roles.

**One placement on Gmail.** `MailSync/MailStore.cpp:1237-1244` (`removePlacementsOutsideFolder`). All Mail, Spam and Trash are mutually exclusive on Gmail, so a message keeps one placement with `remoteUID > 0`. Drafts at UID 0 are local.

**All Mail is primary on Gmail.** `MailSync/MailUtils.cpp:376-383` (`isDuplicateAllMail`). On Gmail, All Mail is not treated as a duplicate view, so it is synced with spam and trash. The sync order puts `all` ahead of `archive`, `trash`, `spam` (`SyncWorker.cpp:456-465`).

**Trash and Spam.** They are folders. Their bodies are not cached (`SyncWorker.cpp:1589-1594`).

**Sent and inbox logic.** `Message.cpp:374-388` (`hasIncomingCopy`) says a Gmail message counts as incoming only when All Mail also files it under `\Inbox`, or when it is not outgoing. `Message.cpp:404-416` (`_isIn`) checks a role by folder or, for All Mail, by label.

**Archive.** The client archives into an `archive` label in place of All Mail (`MailUtils.cpp:503-506` comment).

## Summary for Peregrine

- Body window: `SyncWorker.cpp:1585-1587`, 90 days, no config key. Lifting it needs a source patch. Old bodies are fetched on demand (`main.cpp:1066-1072`, `SearchWorker.cpp:284-292`). No documented initial-sync time or disk estimate exists (UNVERIFIED). The PRD's "app overrides it" is not supported by this checkout.
- Auth: the engine refreshes OAuth tokens itself (`XOAuth2TokenManager.cpp:104-160`, `NetworkRequestUtils.cpp:197-240`). Gmail uses `mail.google.com` with no scope parameter. Microsoft uses `outlook.office.com/IMAP.AccessAsUser.All` and `SMTP.Send`, while the hosts are `outlook.office365.com` and `smtp.office365.com`.
- Graph send: lives in the engine (`TaskProcessor.cpp:2796-2812`, `2491-2503`), gated by `graph_send` set by the app (`onboarding-helpers.ts:487-493`). The 2.0 claim is UNVERIFIED from these repos.
- Gmail labels: mapping in `constants.h:466-490`, `MailUtils.cpp:487-530`, `MailStore.cpp:58-78` and `:1098-1148`, `Placement.cpp:27-32`.
