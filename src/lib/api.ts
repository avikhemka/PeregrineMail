// Typed bridge to the Rust core. Mirrors src-tauri/src/types.rs (keep in sync).
// Outside Tauri (plain browser dev) every call goes to ./mock.ts instead.

import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen } from "@tauri-apps/api/event";
import type { BulkAccount, BulkFilter, TaskPayload } from "./overlay/types";
import type { SettingsSnapshot } from "../features/settings/schema";
import type { ContactSuggestion } from "./contacts";

export type Provider = "google" | "microsoft" | "imap";

/** ACC-9: transport security of one IMAP or SMTP connection. */
export type ServerSecurity = "ssl" | "starttls" | "none";

/** ACC-9: the servers of a password (IMAP/SMTP) account. Not secret. */
export interface ServerConfig {
  imapHost: string;
  imapPort: number;
  imapSecurity: ServerSecurity;
  imapUsername: string;
  smtpHost: string;
  smtpPort: number;
  smtpSecurity: ServerSecurity;
  smtpUsername: string;
}

/** ACC-9 `imap_account_add` input. The password goes to the Keychain only. */
export interface ImapAccountInput {
  email: string;
  displayName: string;
  server: ServerConfig;
  password: string;
}

/** Short provider name for account lists and tooltips. */
export function providerLabel(p: Provider): string {
  return p === "google" ? "Google" : p === "microsoft" ? "Microsoft 365" : "IMAP/SMTP";
}
export type SyncState =
  | "starting"
  | "syncing"
  | "idle"
  | "offline"
  | "needs-auth"
  | "error"
  | "stopped";

export interface AccountSummary {
  id: string;
  provider: Provider;
  email: string;
  displayName: string;
  color: string;
  state: SyncState;
  detail: string | null;
}

export interface SyncProgress {
  folder: string | null;
  fraction: number;
}

/** The offline body download (patch 0016): messages in the "Keep message bodies for" window
 *  whose body is here (`have`) out of all of them (`want`); `fraction` is floored to whole
 *  percent. Separate from header sync: an `idle` account can still be downloading. */
export interface BodyProgress {
  have: number;
  want: number;
  fraction: number;
}

export interface AccountStateEvent {
  accountId: string;
  state: SyncState;
  detail: string | null;
  /** Header sync progress while `state` is syncing. */
  progress: SyncProgress | null;
  /** The offline body download while it runs; null (or absent, older cores) otherwise. */
  bodies?: BodyProgress | null;
}

export interface MailChangedEvent {
  accountId: string;
  classes: string[];
  threadIds: string[];
  messageIds: string[];
}

export type TaskStatus = "local" | "remote" | "complete" | "cancelled";

export interface TaskError {
  what?: string;
  key?: string;
  debuginfo?: string;
  retryable?: boolean;
  offline?: boolean;
}

/** `task:update` payload: one per Task model in every engine Task delta (persist and
 *  unpersist). Superset of overlay `TaskUpdate` (src/lib/overlay/types.ts). */
export interface TaskUpdateEvent {
  id: string;
  aid: string;
  accountId: string;
  __cls: string;
  status: TaskStatus;
  error: TaskError | null;
  undoPlacements?: Record<string, { folderId: string; bits: number }[]>;
  /** True for an unpersist delta (status is "cancelled" if the delta carried none). */
  deleted?: boolean;
}

/** Per-task result of `tasks_queue`, in input order. */
export interface TaskQueueResult {
  id: string | null;
  accountId: string | null;
  accepted: boolean;
  /** code: "invalid-task" | "engine-not-running" | "engines-disabled" */
  error: CmdError | null;
  /** B8: accepted but held until the account's engine is up; no Task delta until then. */
  held?: boolean;
}

export interface OAuthConfig {
  googleClientId: string | null;
  googleSecretSet: boolean;
  microsoftClientId: string | null;
  microsoftTenant: string | null;
}

export interface OAuthConfigInput {
  googleClientId?: string | null;
  googleClientSecret?: string | null;
  microsoftClientId?: string | null;
  microsoftTenant?: string | null;
}

export interface Mailbox {
  id: string;
  accountId: string;
  name: string;
  path: string;
  role: string | null;
  kind: "folder" | "label";
  unread: number;
  total: number;
}

export type Role =
  | "inbox"
  | "starred"
  | "sent"
  | "drafts"
  | "all"
  | "trash"
  | "spam"
  | "snoozed"
  /** Think later's pile (docs/focus-mode.md §5): a view of its own, served by `threads_pages`. */
  | "thinklater";

export type View = { kind: "role"; role: Role } | { kind: "mailbox"; id: string } | SplitView;

/** One inbox split (SPL-1); `id` is a split id or "other" (`threads_pages`). Part of `View` since the M4 UI. */
export type SplitView = { kind: "split"; id: string };

// ---- Split inbox (M4, src-tauri/src/splits). Commands: splits_list, split_create {name, rules},
// split_update {id, name, rules}, split_delete {id}, split_reorder {ids}, split_preview {rules}.

/** Split rule (stored as JSON). Address lists take "a@b.com", "b.com" or "@b.com" (subdomains match). */
export type SplitRule =
  | { all: SplitRule[] }
  | { any: SplitRule[] }
  | { not: SplitRule }
  | { account: string[] }
  | { from: string[] }
  | { to: string[] }
  | { addressedToMe: boolean }
  | { mailbox: string[] }
  | { hasAttachment: boolean }
  | { mailingList: boolean }
  | { internal: "sender" | "any" }
  /** SPL-6: the background classifier put the thread in one of these AI categories (ids from
   *  the `ai.categories` setting). A split using it never takes an unclassified thread. */
  | { aiCategory: string[] };

export interface SplitSummary {
  id: string;
  name: string;
  unread: number;
  total: number;
  /** null for "Other" */
  rules: SplitRule | null;
  /** set when the stored rules do not parse (the split then matches nothing) */
  error: string | null;
}

export interface SplitPreview {
  count: number;
  sample: ThreadRow[];
}

export interface Participant {
  name: string | null;
  email: string;
}

export interface ThreadRow {
  id: string;
  accountId: string;
  subject: string;
  snippet: string;
  participants: Participant[];
  messageCount: number;
  unread: boolean;
  starred: boolean;
  hasAttachments: boolean;
  lastMessageAt: number;
  /** Folder and label ids the thread is in (ThreadCategory), when the backend sent them.
   *  Undo uses them to restore the thread's exact prior labels (ACT-3). */
  categoryIds?: string[];
  /** Search only (SRC-4): found by the server search, not (yet) by the local index. These
   *  rows follow every local result. */
  server?: boolean;
}

/** One account's part of a server search (SRC-4). */
export interface AccountRemote {
  accountId: string;
  state: "searching" | "fetching" | "done" | "failed" | "unsupported" | "not-running";
  detail: string | null;
  /** Threads the server matched (local and not-yet-local alike). */
  matched: number;
}

/** The current server search: `search_remote_*` answers and the `search:remote` event. */
export interface RemoteStatus {
  searchId: string;
  query: string;
  rev: number;
  /** No account is still searching or fetching. */
  done: boolean;
  accounts: AccountRemote[];
}

export interface ThreadPage {
  total: number;
  offset: number;
  rows: ThreadRow[];
  /** Search only (SRC-4): how many of `total` are server results (they come last). */
  serverTotal?: number;
}

/**
 * `threads_pages` reply (B3): pages of one view read from one backend snapshot, in the
 * order of the requested offsets. Contract: docs/m1-design.md "Thread list paging".
 */
export interface ThreadPages {
  /** Identity of the data read (opaque; compare for equality, pass back as `since`). */
  version: string;
  total: number;
  /** False while `total` is an estimate (B1: first pages served before the view's snapshot exists). */
  totalExact: boolean;
  /** One page per requested offset; null = unchanged since `since`. */
  pages: ThreadPage[] | null;
}

export interface FileRef {
  id: string;
  filename: string;
  size: number;
  contentType: string;
  contentId: string | null;
}

export interface MessageView {
  id: string;
  accountId: string;
  from: Participant[];
  to: Participant[];
  cc: Participant[];
  date: number;
  unread: boolean;
  starred: boolean;
  draft: boolean;
  snippet: string;
  bodyHtml: string | null;
  hasRemoteContent: boolean;
  files: FileRef[];
  // Reading (READ-3/6; src-tauri types.rs MessageReading, flattened). Optional: older mocks omit them.
  /** Remote images kept as img[data-pg-remote] for the Rust image proxy. */
  remoteLoaded?: boolean;
  /** Why images load: "message" (load once) | "sender" | "global" | "org" (your organisation) | "frequent" (you often email them) | "self" (your own sent mail). */
  remoteReason?: string | null;
  /** The sender is on the "Never load images from" list. */
  remoteSenderBlocked?: boolean;
  /** Tracking pixels dropped while loading images. */
  trackersBlocked?: number;
  unsubscribe?: Unsubscribe | null;
  /** READ-7: calendar invitation in this message (display only). */
  invite?: InviteView | null;
  /** B5: the body is downloaded but not rendered (collapsed; thread_get expandedOnly). */
  bodyDeferred?: boolean;
}

/** READ-7 (types.rs InviteView). kind: "request" | "updated" | "cancelled" | "reply" | "counter" | "event". */
export interface InviteView {
  method: string;
  kind: string;
  cancelled: boolean;
  sequence: number;
  summary: string | null;
  start: InviteTime | null;
  /** Timed: the end instant. All-day: the last day (inclusive); null for one day. */
  end: InviteTime | null;
  allDay: boolean;
  location: string | null;
  organizer: InvitePerson | null;
  /** First 200 attendees; attendeeTotal counts all. */
  attendees: InvitePerson[];
  attendeeTotal: number;
  recurrence: string | null;
  /** https link to a known video-meeting host. */
  videoUrl: string | null;
}

export interface InviteTime {
  /** Wall date in the source zone, YYYY-MM-DD. */
  date: string;
  /** Wall time HH:MM; null for all-day. */
  time: string | null;
  /** Source zone (IANA / "UTC"); null for all-day and floating times. */
  tzid: string | null;
  /** Unix seconds when known; otherwise resolve date+time in tzid (or local). */
  epoch: number | null;
}

export interface InvitePerson {
  name: string | null;
  email: string | null;
  /** PARTSTAT lower case: "accepted" | "declined" | "tentative" | "needs-action" | … */
  status: string | null;
  role: string | null;
}

/** READ-6. method: "one-click" (RFC 8058 POST from Rust) | "mailto" | "url". */
export interface Unsubscribe {
  method: "one-click" | "mailto" | "url";
  /** URL, or the address for mailto. */
  target: string;
  subject?: string | null;
  body?: string | null;
}

/** thread_get options. loadRemote: message ids to render with images ("Load images", this call only). */
export interface ThreadGetOptions {
  loadRemote?: string[];
  /** B5: render only the bodies opened expanded (unread ones, the last one) and `expand`. */
  expandedOnly?: boolean;
  expand?: string[];
}

export interface ThreadDetail {
  id: string;
  accountId: string;
  subject: string;
  messages: MessageView[];
}

export interface CmdError {
  code: string;
  message: string;
  /** The form field the error is about (ACC-9 IMAP form), when there is one. */
  field?: string;
}

// ---- AI (M5; src-tauri/src/ai). Two providers, one event stream: OpenRouter and the Claude
// API. Error codes: no-key, no-model, ai-disabled, not-found, empty, too-long, no-results (ask:
// nothing matched) (commands); invalid-key, insufficient-credits, rate-limited, provider-error,
// model-unavailable, bad-request, forbidden, timeout, network, bad-response, refused (Claude
// API declined), cancelled (ai:error).

export type AiProvider = "openrouter" | "anthropic";

export interface AiProviderStatus {
  configured: boolean;
  defaultModel: string | null;
  /** Per-job model choices, {job: model id} (`AiJob`); a job left out uses the default model.
   *  Absent from an older backend. */
  jobModels?: Partial<Record<AiJob, string>>;
  /** Jobs whose chosen model the provider no longer offers: they use the default model. */
  staleJobs?: AiJob[];
  /** The recommended model of each job here (docs/ai-speed-and-cost.md §6); empty when the
   *  provider offers none of them. Absent from an older backend. */
  recommended?: Partial<Record<AiJob, string>>;
}

/** `ai.modelPreset`: "recommended" fills every job without its own choice from the table. */
export type AiModelPreset = "recommended" | "custom";

/** What an AI request is for: the per-job model setting's keys and the spend log's kinds. */
export type AiJob = "draft" | "edit" | "summarize" | "ask" | "style" | "auto-summary" | "auto-category" | "translate" | "chips" | "reply-draft" | "verify";

export interface AiStatus {
  /** The active provider has a key (AI-1: everything AI is hidden when false). */
  configured: boolean;
  /** The active provider's default model. */
  defaultModel: string | null;
  perAccountEnabled: Record<string, boolean>;
  /** Absent from an older backend = OpenRouter. */
  provider?: AiProvider;
  providers?: Partial<Record<AiProvider, AiProviderStatus>>;
  /** AI-6: accounts with a saved writing-style profile (absent from an older backend). */
  styleProfiles?: Record<string, boolean>;
  /** Answer chips (docs/answer-chips.md §3.8); absent from a backend before 0.3.0 (= defaults). */
  chips?: AiChipsSettings;
  /** Absent from an older backend = custom. */
  modelPreset?: AiModelPreset;
}

/** USD per token, decimal strings. "" = unknown (Claude API models outside the built-in list). */
export interface AiPricing {
  prompt: string;
  completion: string;
}

export interface AiModel {
  id: string;
  name: string;
  /** Input context (Claude API: max_input_tokens). */
  contextLength: number;
  pricing: AiPricing;
  /** Output cap (Claude API: max_tokens). */
  maxOutputTokens?: number;
  /** Claude API capabilities.effort.supported, when the list says (false: effort is not sent). */
  supportsEffort?: boolean;
}

export interface AiSettingsInput {
  /** "" clears it. For `modelProvider`, else the active provider. */
  defaultModel?: string | null;
  /** Merged into the stored flags. */
  accountEnabled?: Record<string, boolean> | null;
  /** Switch the active provider. */
  provider?: AiProvider | null;
  /** Which provider `defaultModel` and `jobModels` are for (else the active one). */
  modelProvider?: AiProvider | null;
  /** Per-job models to change; "" puts that job back on the default model. */
  jobModels?: Partial<Record<AiJob, string>> | null;
  /** Answer chips switches to change (§3.8). */
  chips?: Partial<AiChipsSettings> | null;
  /** Turn the recommended models on or off (ai-speed §6). */
  modelPreset?: AiModelPreset | null;
}

/** ai_key_set result. A rejected Claude API key fails the command (invalid-key) instead. */
export interface AiKeySaved {
  /** The provider accepted the key (Claude API: GET /v1/models). */
  verified: boolean;
  /** Why it couldn't be checked (offline, …); the key is saved anyway. */
  message: string | null;
}

/** PRD §7.4: the stored summary of a thread (any provider or model; the newest made by hand,
 *  else the automatic one-line summary). Shown when the conversation opens, with no request. */
/** "Action for you" (owner request, 4 Dec 2026): the verdict a summary ends with. */
export type AiActionKind = "yes" | "waiting" | "none";
export interface AiSummaryAction {
  action: AiActionKind;
  /** Who asked and what / what is stalled / why not. Empty for the one-line summaries. */
  detail: string;
}

export interface AiCachedSummary {
  text: string;
  provider: AiProvider;
  model: string;
  messageCount: number;
  createdAt: number;
  /** Written for the thread as it is now. False: `newerMessages` arrived since. */
  current?: boolean;
  newerMessages?: number;
  /** The automatic one-line summary (AI-8). */
  auto?: boolean;
  /** Written in another language than the Summary language setting: not current. */
  otherLanguage?: boolean;
  /** The "Action for you" line; null for a summary stored before it. */
  action?: AiSummaryAction | null;
}

/** `ai_thread_extras`: what a conversation shows from the AI cache when it opens, read with the
 *  thread detail (local only). */
export interface AiThreadExtras {
  summary: AiCachedSummary | null;
  languages: AiThreadLanguages;
  /** Answer chips stored for the thread (absent from a backend before 0.3.0). */
  chips?: AiChipSet | null;
}

// ---- Answer chips (docs/answer-chips.md §12: the shared contract with src-tauri/src/types.rs;
// neither side changes it without the other). Error codes on top of the AI ones: chips-off,
// stale (version mismatch: refresh the extras).

export type AiChipIntent =
  | "approve" | "approveIf" | "decline" | "confirm" | "provide" | "schedule" | "proposeTime"
  | "ack" | "delegate" | "ask" | "defer" | "negotiate" | "verifyFirst" | "answerAll" | "other";
export type AiChipMode = "reply" | "replyAll" | "forward";
export type AiChipRisk = "low" | "med" | "high";
export type AiChipSource = "full" | "lite" | "local";
export type AiNeedKind = "text" | "amount" | "date" | "time" | "person" | "choice";

export interface AiChipPerson { email: string; name: string; external: boolean }

export interface AiChipNeed {
  /** ≤ 60 characters. */
  question: string;
  kind: AiNeedKind;
  /** Placeholder name when left blank, e.g. "cap". */
  slot: string;
  /** ≤ 3; note = its source in 3–6 words. */
  options: { value: string; note: string; preparedFor: boolean }[];
}

export interface AiAskOption { id: string; label: string; stance: "yes" | "no" | "partial" | "defer" | "delegate" | "value" }
export interface AiAsk {
  id: string;
  from: string;
  quote: string;
  kind: "approval" | "question" | "request" | "meeting" | "payment" | "info" | "document";
  messageId: string;
  due: string | null;
  options: AiAskOption[];
  predicted: string;
}

export interface AiFlag {
  id: string;
  kind: "unsupported" | "contradicted" | "commitment" | "missedAsk" | "placeholder" | "recipient" | "language" | "phrase" | "tone";
  severity: "high" | "low" | "info";
  /** Exact substring of the clean body ("" for missedAsk). */
  text: string;
  /** UTF-16 offset of `text` in the clean body (a hint: located by text nearest to it). */
  start: number;
  /** Replacement; "" = delete; null = needs the reader. */
  fix: string | null;
  /** ≤ 120 characters, e.g. "Thread says ₹4,20,000 (Suresh, 3 Dec)". */
  note: string;
  /** AiSourceRef.id */
  source: string | null;
}
export interface AiSourceRef {
  /** "t3" | "m2" | "ans" */
  id: string;
  kind: "thread" | "pastReply" | "fact" | "answer" | "card" | "org";
  /** "Suresh, 3 Dec" / "your mail to Ravi, 12 Nov" */
  label: string;
  /** ≤ 200 characters, what was sent. */
  snippet: string;
  threadId?: string;
  messageId?: string;
}
export interface AiEdit { flagId: string; find: string; replace: string }
export interface AiVerify {
  state: "checked" | "flags" | "unchecked";
  factsChecked: number;
  /** Remaining after applied fixes. */
  flags: AiFlag[];
  /** Fixes already applied (prepared drafts). */
  fixed: number;
  sources: AiSourceRef[];
  /** The whole reply: draft + judge + repair (the chips share excluded). */
  costUsd: number | null;
}

export interface AiPreparedDraft {
  /** Clean plain text, ready to insert. */
  body: string;
  verify: AiVerify;
  /** The answer it assumed, when the chip has a question. */
  answer: string | null;
  model: string;
  provider: AiProvider;
  createdAt: number;
}

export interface AiChip {
  id: string;
  label: string;
  intent: AiChipIntent;
  /** Calibrated pick probability. */
  p: number;
  mode: AiChipMode;
  to: AiChipPerson[];
  cc: AiChipPerson[];
  /** One sentence, UI language. */
  gist: string;
  why: string | null;
  answers: { ask: string; option: string }[];
  needs: AiChipNeed | null;
  /** Opens "answer each". */
  combine: boolean;
  risk: AiChipRisk;
  prepared: AiPreparedDraft | null;
  /** A kept composer draft written from this chip. */
  draftId: string | null;
}

export interface AiChipSet {
  threadId: string;
  accountId: string;
  /** Opaque; echoed back in every call. */
  version: string;
  source: AiChipSource;
  /** False = stale (new message since). */
  current: boolean;
  newerMessages: number;
  quiet: null | { why: string; repliedAt: number | null };
  language: string;
  asks: AiAsk[];
  /** ≤ 4, final order. */
  chips: AiChip[];
  /** Local risk line. */
  riskNote: string | null;
  provider: AiProvider | null;
  model: string | null;
  createdAt: number;
  costUsd: number | null;
}

export interface AiChipsArgs { accountId: string; threadId: string; reason: "summary" | "manual" }

export interface AiReplyDraftArgs {
  accountId: string;
  threadId: string;
  version: string;
  chipId: string;
  /** Composer draft the text is for (echoed, not sent to the model). */
  draftId: string;
  fromName?: string;
  /** value "" = left blank. */
  answer?: { value: string; option: number | null } | null;
  /** Answer-each overrides. */
  answers?: { ask: string; option: string }[];
  skipAsks?: string[];
  /** Recipients as they are in the composer. */
  to: string[];
  cc: string[];
}
export interface AiReplyStarted {
  requestId: string;
  model: string;
  provider: AiProvider;
  /** Joined a running preparation. */
  attached: boolean;
  /** Local guess from the contact card, for the ghost text. */
  greeting: string | null;
}

export type AiReplyEventKind = "shown" | "picked" | "answered" | "other" | "repliedPlain" | "discarded" | "sent";
export interface AiReplyEvent {
  kind: AiReplyEventKind;
  accountId: string;
  threadId: string;
  version: string;
  chipId?: string;
  rank?: number;
  preparedHit?: boolean;
  slot?: string;
  answer?: string;
  option?: number | null;
  draftText?: string;
  sentText?: string;
  msPickToSend?: number;
}

/** `ai:chips` */
export interface AiChipsEvent { requestId: string | null; threadId: string; chips: AiChipSet }
/** `ai:chip`: one more chip painted while the chips reply streams (docs/ai-speed-and-cost.md
 *  §2.3). `chips` is the set so far (heads only, in their final slots); `index` the newest. */
export interface AiChipHeadEvent { requestId: string; threadId: string; index: number; chips: AiChipSet }
/** `ai:verify` */
export interface AiVerifyEvent {
  requestId: string;
  threadId: string;
  chipId: string;
  draftId: string;
  stage: "local" | "final";
  verify: AiVerify;
  edits: AiEdit[];
  rewrite: string | null;
}

export interface AiReplyMemoryStatus {
  state: "building" | "ready" | "off";
  pairs: number;
  contacts: number;
  facts: number;
  events: number;
  builtAt: number | null;
  top1PickRate: number | null;
  sentUnedited: number | null;
  costPerSentUsd: number | null;
  preparedUsed: number;
  preparedUnused: number;
  avoided: { id: number; phrase: string }[];
  proposedNotes: { id: number; note: string }[];
}
export interface AiChipsSettings { enabled: boolean; prepare: boolean; auto: boolean; autoPerDay: number; learn: boolean }

/** A message's main language, detected on this Mac. */
export interface AiMessageLanguage {
  messageId: string;
  /** ISO 639-3 (`eng`, `nep`, `hin`; `nep+hin`: Nepali or Hindi). */
  code: string;
  name: string;
  english: boolean;
}

/** A stored translation of one message. */
export interface AiStoredTranslation {
  messageId: string;
  lang: string;
  text: string;
  provider: string;
  model: string;
  createdAt: number;
}

/** `ai_thread_languages`: local only. */
export interface AiThreadLanguages {
  /** The "Translate to" language. */
  target: string;
  messages: AiMessageLanguage[];
  translations: AiStoredTranslation[];
}

export interface AiTranslateArgs {
  threadId: string;
  messageId: string;
  model?: string | null;
}

/** SPL-6: one user-defined AI category (setting `ai.categories`). */
export interface AiCategory {
  id: string;
  name: string;
  description: string;
}

/** AI-8: the automatic one-line summary of a long thread (`ai_auto_summaries`). Show it only
 *  while the row's messageCount still equals `messageCount`. */
export interface AiAutoSummary {
  text: string;
  messageCount: number;
  createdAt: number;
  /** "Action for you" of the line (no detail); null for lines stored before it. */
  action?: AiSummaryAction | null;
}

export interface AiAutoUsage {
  /** Local day, YYYY-MM-DD. */
  day: string;
  requests: number;
  tokens: number;
}

export type AiAutoState = "off" | "no-key" | "no-model" | "idle" | "working" | "paused-battery" | "backoff" | "cap-reached";

/** `ai_auto_status`: the background queue (AI-5, AI-8, SPL-6). */
export interface AiAutoStatus {
  summaries: boolean;
  categorize: boolean;
  state: AiAutoState;
  detail: string | null;
  usage: AiAutoUsage;
  maxRequests: number;
  maxTokens: number;
  /** Unix seconds, while backing off. */
  resumeAt: number | null;
  provider: AiProvider;
  model: string | null;
}

/** `ai:auto`: new automatic results (summaries for these threads, or new categories). */
export interface AiAutoEvent {
  kind: "summary" | "category";
  threadIds: string[];
}

export type AiEditOp = "shorten" | "lengthen" | "fix-grammar" | "tone";

export interface AiDraftArgs {
  accountId: string;
  instruction: string;
  threadId?: string | null;
  draftId?: string | null;
  /** Name of the chosen From identity; defaults to the account's display name. */
  fromName?: string | null;
  /** AI-6 "Write in my style" (`ai.useWritingStyle`): the account's style profile plus examples of the user's
   *  own sent mail. */
  useVoiceSamples?: boolean;
  /** AI-6: the draft's To/Cc addresses; examples sent to them come first. */
  recipients?: string[];
  model?: string | null;
}

export interface AiEditArgs {
  text: string;
  op: AiEditOp;
  tone?: string | null;
  /** When set, refused if AI is off for this account. */
  accountId?: string | null;
  model?: string | null;
}

/** AI bar v3: what a round rewrites (see AiRewriteArgs). */
export type AiRewriteOrigin = "draft" | "selection" | "email";

/** AI bar v3 (`ai_rewrite`): one edit or refine round over the region's current text. */
export interface AiRewriteArgs {
  accountId: string;
  origin: AiRewriteOrigin;
  /** The region's current plain text, read from the body when the round starts. */
  text: string;
  /** Free-form; required unless `op` is set (then it is sent as an extra instruction). */
  instruction?: string | null;
  op?: AiEditOp | null;
  tone?: string | null;
  /** Earlier instructions of this session, oldest first. */
  history?: string[];
  /** Own text just before / after a selection (context only). */
  contextBefore?: string | null;
  contextAfter?: string | null;
  threadId?: string | null;
  draftId?: string | null;
  fromName?: string | null;
  /** Honoured only for origin "draft". */
  useVoiceSamples?: boolean;
  recipients?: string[];
  model?: string | null;
}

export interface AiSummarizeArgs {
  threadId: string;
  model?: string | null;
}

/** AI-7: ask your inbox. */
export interface AiAskArgs {
  question: string;
  /** Answer from exactly these threads instead of searching. */
  threadIds?: string[] | null;
  model?: string | null;
}

/** AI-6: write a style profile from the account's recent sent mail. */
export interface AiStyleArgs {
  accountId: string;
  model?: string | null;
}

/** One thread an ask request carries; the model cites it as `[n]`. */
export interface AiSource {
  n: number;
  threadId: string;
  accountId: string;
  subject: string;
  /** Sender of the newest message. */
  from: string;
  /** Newest message, unix seconds. */
  date: number;
  /** Messages included (newest win). */
  messages: number;
  /** Cut to fit the budget. */
  truncated: boolean;
}

/** A started AI request. */
export interface AiStarted {
  requestId: string;
  /** The model it went to (the summary cache is keyed by it). */
  model: string;
  provider: AiProvider;
  /** ask only: the threads sent, numbered as the answer cites them. */
  sources?: AiSource[];
}

export interface AiUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cost: number | null;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

/** One window of AI spend (`ai_spend`). */
export interface AiSpendTotal {
  costUsd: number;
  /** The part of costUsd estimated from token usage at list price (Claude API). */
  estimatedUsd: number;
  requests: number;
  tokens: number;
  /** Requests whose price is unknown (counted, not costed). */
  unpriced: number;
}

export interface AiSpendRow {
  /** Feature kind (draft, edit, summarize, ask, style, auto-summary, auto-category) or model id. */
  key: string;
  /** by model only. */
  provider?: AiProvider;
  costUsd: number;
  estimatedUsd: number;
  requests: number;
  tokens: number;
  /** Requests with no known price (counted as $0). Absent from an older backend. */
  unpriced?: number;
}

/** `ai_spend`: from the local log of every AI request. */
export interface AiSpend {
  today: AiSpendTotal;
  month: AiSpendTotal;
  allTime: AiSpendTotal;
  /** Last 30 days, most expensive first. */
  byFeature: AiSpendRow[];
  byModel: AiSpendRow[];
  /** Oldest entry, unix seconds (null = nothing logged). */
  since: number | null;
}

/** `ai_openrouter_usage`: OpenRouter's own total for the saved key. */
export interface AiOpenRouterUsage {
  usageUsd: number;
  fetchedAt: number;
}

export interface AiChunkEvent {
  requestId: string;
  delta: string;
  /** The text so far is void: the request starts over (Shorten / Lengthen's second attempt). */
  reset?: boolean;
}

export interface AiDoneEvent {
  requestId: string;
  text: string;
  usage: AiUsage | null;
  /** A translation that is not the whole message (source cut to fit, or the reply hit its
   *  length limit): shown with a note, not stored. */
  incomplete?: boolean;
}

export interface AiErrorEvent {
  requestId: string;
  code: string;
  message: string;
  /** rate-limited: seconds the provider asked us to wait. */
  retryAfter?: number;
}

// ---- Compose / send (M2; src-tauri/src/compose; docs/m1-design.md "Compose"). Error codes:
// not-found, invalid, conflict, app-db, io, internal.

export interface Identity {
  id: string;
  accountId: string;
  email: string;
  name: string;
  /** Default signature for new emails (from the signature library; "" = none). */
  signatureHtml: string;
  /** Default signature for replies and forwards ("" = none). */
  replySignatureHtml?: string;
  /** Library entry for new emails (null = none). */
  signatureId?: string | null;
  /** Library entry for replies / forwards when not the same as new emails (null = none). */
  replySignatureId?: string | null;
  /** Replies and forwards use the new-email signature (default true). */
  replySameAsNew?: boolean;
  /** Global default (CMP-4 fallback); listed first. */
  isDefault: boolean;
  accountDefault: boolean;
}

export type DraftKind = "new" | "reply" | "replyAll" | "forward";

export interface DraftCreateArgs {
  kind: DraftKind;
  threadId?: string;
  messageId?: string;
  /** New mail only (e.g. mailto:). */
  to?: Participant[];
  subject?: string;
  bodyHtml?: string;
}

export interface DraftAttachment {
  id: string;
  filename: string;
  size: number;
  contentType: string;
  path: string | null;
  /** Inline image: reference as `cid:<contentId>` in the body. */
  contentId: string | null;
  /** "fetching": a forwarded original the engine hasn't downloaded yet (docs/attachments.md
   *  §3.5); `draft_refresh_files` turns it "ready". Absent: ready. */
  state?: "ready" | "fetching";
}

/** A forward whose message has no attachment while earlier messages do (§3.5 step 4). */
export interface EarlierFiles {
  count: number;
  names: string[];
  size: number;
}

/** identity::Reason, e.g. {kind:"addressedTo", ...}, {kind:"domainRule", ...}, {kind:"manual"}. */
export type FromReason = { kind: string; [k: string]: unknown };

export interface FromWarning {
  chosenEmail: string;
  threadEmail: string;
  threadReason: FromReason;
}

export interface DraftState {
  draftId: string;
  accountId: string;
  headerMessageId: string;
  kind: DraftKind;
  from: Identity;
  to: Participant[];
  cc: Participant[];
  bcc: Participant[];
  subject: string;
  bodyHtml: string;
  attachments: DraftAttachment[];
  replyToMessageId: string | null;
  threadId: string | null;
  fromReason: FromReason;
  /** CMP-10: warn before sending when set. */
  fromWarning: FromWarning | null;
  fromPinned: boolean;
  /** Last server save failed ("not synced"). */
  saveError: string | null;
  /** Set while held / scheduled / sending. */
  outboxId: string | null;
  updatedAt: number;
  /** SND-3: only on `send_undo` of a scheduled send (or a late hold): the time (unix s) it was
   *  scheduled for. The reopened composer re-queues it for that time unless cleared. */
  scheduledFor?: number;
  /** A forward: files on earlier messages, offered as one chip (never added silently). */
  earlierFiles?: EarlierFiles | null;
  /** A forward of a message whose body (and so its file list) hasn't downloaded yet. */
  sourcePending?: boolean;
  /** A forward whose original arrived after its preview quote was edited: send asks twice. */
  quotePreview?: boolean;
  /** Bumped each time the backend swapped the forward's preview quote for the full original. */
  quoteRev?: number;
  /** SND-3: the follow-up reminder (days) the cancelled send carried. */
  followUpDays?: number;
  /** R14: the reminder the cancelled send carried. */
  remind?: RemindOptions;
}

/** SNZ-5 "remind me" on a send: exactly one of `at` (unix s) or `afterSendSecs`. */
export interface RemindOptions {
  at?: number;
  afterSendSecs?: number;
  /** "if no reply" (default) vs "regardless". */
  ifNoReply: boolean;
}

export interface DraftPatch {
  to?: Participant[];
  cc?: Participant[];
  bcc?: Participant[];
  subject?: string;
  bodyHtml?: string;
  /** Switch From (pins it; may move the draft to another account). */
  fromIdentityId?: string;
}

export interface SendOptions {
  /** Send later (unix seconds). */
  sendAt?: number;
  /** 0..30; default is the undoSendSeconds setting (10). */
  undoWindowSec?: number;
  /** "Send and mark done" (CMP-8): result carries the thread id to archive. */
  archiveThread?: boolean;
  /** SNZ-5 (before 0.2.11): remind if no reply in N days. Prefer `remind`. */
  followUpDays?: number;
  /** SNZ-5: the reminder, stored with the send; it starts once the message is confirmed in Sent. */
  remind?: RemindOptions;
  /** The composer's final edits, applied atomically before the send is recorded (a failed
   *  last autosave can never send stale content or the wrong From). */
  patch?: DraftPatch;
}

export interface SendResult {
  outboxId: string;
  /** Unix seconds when the send leaves the app. */
  releaseAt: number;
  archiveThreadId: string | null;
}

export type OutboxState =
  | "held"
  | "scheduled"
  | "queued"
  | "sending"
  | "confirm-pending"
  | "sent"
  | "failed"
  | "unknown";

export interface OutboxItem {
  id: string;
  accountId: string;
  headerMessageId: string;
  draftId: string | null;
  subject: string;
  to: Participant[];
  state: OutboxState;
  sendAt: number | null;
  createdAt: number;
  updatedAt: number;
  error: string | null;
  interrupted: boolean;
  attempts: number;
  /** SND-5: held because it was found too late (the Mac was off); `sendAt` is null, `lateSendAt` keeps the time. */
  needsConfirmation?: boolean;
  lateSendAt?: number | null;
  /** R6: queued 30 s+ while its engine is down ("Waiting to send — mail engine is restarting"). */
  waitingEngine?: boolean;
  /** R9: an automatic retry is scheduled (unix s). */
  autoRetryAt?: number | null;
  /** The reminder the send carries. */
  remind?: RemindOptions | null;
}

/** `outbox:notice` (R6–R9, R13). */
export interface OutboxNoticeEvent {
  outboxId: string;
  accountId: string;
  kind: "waiting-engine" | "still-sending" | "stuck-unknown" | "failed" | "remind-skipped" | "remind-failed" | "retrying";
  subject: string;
  detail?: string;
  at?: number;
}

export interface OutboxUpdateEvent {
  outboxId: string;
  accountId: string;
  headerMessageId: string;
  /** An OutboxState, or "cancelled" after undo / discard. */
  state: OutboxState | "cancelled";
  error: string | null;
  /** R9: a `failed` row is retried automatically at this time (unix s): not final yet. */
  autoRetryAt?: number | null;
}

/** ACT-4 `bulk_select`: a Rust-side selection of every row of a view (src-tauri/src/db/bulk.rs). */
export interface BulkSummary {
  handle: string;
  total: number;
  accounts: BulkAccount[];
  /** Newest lastMessageAt in the selection (0 when empty): rows newer than it are not in it. */
  newest: number;
}

/** `bulk_queue` result per template: the engine tasks (`id.0`, `id.1`, …) it became. */
export interface BulkQueued {
  id: string;
  parts: number;
  count: number;
  rejected: { id: string; error: CmdError }[];
  /** B8: some of its tasks are held until the engine is up. */
  held?: boolean;
}

/** `engine:sync-state` (engine-protocol §4.4, core → UI): what one account's engine is doing.
 * Listen, then read `engineSyncStates()` once: events are sent only on change. */
export interface EngineSyncState {
  accountId: string;
  state: "idle" | "syncing" | "offline" | "error";
  detail: string | null;
  /** Unix ms. */
  at: number;
}

type Unlisten = () => void;

export interface Backend {
  invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  listen<T>(event: string, cb: (payload: T) => void): Promise<Unlisten>;
}

export const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/** B4: the Tauri API is imported statically, so the first IPC (`bootstrap`, src/lib/boot.ts)
 *  leaves as soon as the boot chunk runs, not after a dynamic import resolves. */
const tauriBackend: Backend = {
  invoke: <T,>(cmd: string, args?: Record<string, unknown>) => tauriInvoke<T>(cmd, args),
  listen: async <T,>(event: string, cb: (p: T) => void) => tauriListen<T>(event, (e) => cb(e.payload)),
};

let backendPromise: Promise<Backend> | null = null;

function backend(): Promise<Backend> {
  if (!backendPromise) {
    backendPromise = inTauri ? Promise.resolve(tauriBackend) : import("./mock").then((m) => m.mockBackend);
  }
  return backendPromise;
}

/** B4 `bootstrap`: everything the first frame needs, in one call (src-tauri/src/bootstrap.rs). */
export interface BootData {
  accounts: AccountSummary[];
  /** null: not read (fetch them the normal way). */
  mailboxes: Mailbox[] | null;
  settings: SettingsSnapshot | null;
  splits: SplitSummary[] | null;
  /** The first split when splits are on, else the inbox. */
  startView: View;
  /** Page 0 of `startView` (`limit` rows); null without accounts or a ready mail DB. */
  page: ThreadPages | null;
  limit: number;
  /** B10: log keypress → paint and thread-open timings to the core log (debug-app.sh). */
  debugTimings: boolean;
  preparedMs: number;
}

const call = async <T,>(cmd: string, args?: Record<string, unknown>) =>
  (await backend()).invoke<T>(cmd, args);

export const api = {
  bootstrap: () => call<BootData>("bootstrap"),
  accountsList: () => call<AccountSummary[]>("accounts_list"),
  accountRemove: (accountId: string) => call<void>("account_remove", { accountId }),
  oauthConfigGet: () => call<OAuthConfig>("oauth_config_get"),
  oauthConfigSet: (config: OAuthConfigInput) => call<void>("oauth_config_set", { config }),
  // Signs in (adds the account). With `accountId` it re-authenticates that account (ACC-5):
  // the provider is asked for its address, and another mailbox fails with
  // code "oauth-wrong-account" (nothing saved).
  oauthSignIn: (provider: Provider, accountId?: string) =>
    call<AccountSummary>("oauth_sign_in", accountId ? { provider, accountId } : { provider }),
  // Cancels the sign-in in progress (its oauthSignIn rejects with code "oauth-cancelled").
  oauthCancel: () => call<void>("oauth_cancel"),
  // ACC-9: add a generic IMAP/SMTP account. The engine's `--mode test` checks the servers and
  // password first (seconds); nothing is saved unless it passes. Errors: "invalid" and
  // "imap-test-failed", both with `field`.
  imapAccountAdd: (input: ImapAccountInput) => call<AccountSummary>("imap_account_add", { input }),
  // ACC-9 re-auth: check the new password, then replace the stored one and restart sync.
  imapPasswordUpdate: (accountId: string, password: string) =>
    call<AccountSummary>("imap_password_update", { accountId, password }),
  mailboxesList: () => call<Mailbox[]>("mailboxes_list"),
  /** Pages at `offsets` (each `limit` rows, at most 16 offsets) from one snapshot; with
   *  `since` = the version the caller holds, an unchanged view answers `pages: null`. */
  threadsPages: (view: View, offsets: number[], limit: number, since?: string) =>
    call<ThreadPages>("threads_pages", { view, offsets, limit, since: since ?? null }),
  /** ACT-4 select all, kept in Rust: per-account counts and a handle (no ids cross the bridge).
   *  `skip`: ids left out; `skipHandles`: earlier selections whose acted-on threads to leave out. */
  /** `cutoff`: leave out threads newer than this (the top of the list on screen); null: none. */
  bulkSelect: (view: View, skip: string[], skipHandles: string[], cutoff: number | null = null) =>
    call<BulkSummary>("bulk_select", { view, skip, skipHandles, cutoff }),
  /** Forget a selection that was never acted on. */
  bulkDrop: (handle: string) => call<boolean>("bulk_drop", { handle }),
  /** Expand task templates over a selection and queue them on the engines. */
  bulkQueue: (handle: string, skip: string[], templates: { task: TaskPayload; filter: BulkFilter }[]) =>
    call<BulkQueued[]>("bulk_queue", { handle, skip, templates }),
  /** Light rows of a selection (snooze / mute of everything). */
  bulkRows: (handle: string, skip: string[]) => call<ThreadRow[]>("bulk_rows", { handle, skip }),
  threadGet: (threadId: string, options?: ThreadGetOptions) =>
    call<ThreadDetail>("thread_get", options ? { threadId, options } : { threadId }),
  bodiesRequest: (messageIds: string[]) => call<void>("bodies_request", { messageIds }),
  engineWake: () => call<void>("engine_wake"),
  /** The last `engine:sync-state` per account (read once the listener is attached). */
  engineSyncStates: () => call<EngineSyncState[]>("engine_sync_states"),
  // Validates each task (engine-protocol §3.3-3.5 allowlist) and queues it on its account's
  // engine; invalid tasks are rejected, never written.
  tasksQueue: (tasks: TaskPayload[]) => call<TaskQueueResult[]>("tasks_queue", { tasks }),

  // AI (M5). Nothing is sent to the AI provider except by aiDraft/aiEdit/aiRewrite/aiSummarize/aiAsk/aiStyleGenerate,
  // aiModels and (Claude API key check) aiKeySet.
  /** `provider` defaults to the active one; null/"" deletes. A Claude API key is checked first. */
  aiKeySet: (key: string | null, provider?: AiProvider) => call<AiKeySaved>("ai_key_set", { key, provider: provider ?? null }),
  aiStatus: () => call<AiStatus>("ai_status"),
  aiSettingsSet: (settings: AiSettingsInput) => call<void>("ai_settings_set", { settings }),
  /** Cached for a day; `refresh` refetches. `provider` defaults to the active one. */
  aiModels: (refresh = false, provider?: AiProvider) => call<AiModel[]>("ai_models", { refresh, provider: provider ?? null }),
  /** PRD §7.4: the stored summary for the active provider and model, if still current. Local. */
  aiCachedSummary: (threadId: string) => call<AiCachedSummary | null>("ai_cached_summary", { threadId }),
  /** Spend from the local log; dayStart / monthStart = local midnight, unix seconds. */
  aiSpend: (dayStart: number, monthStart: number) => call<AiSpend>("ai_spend", { dayStart, monthStart }),
  aiSpendClear: () => call<number>("ai_spend_clear"),
  /** OpenRouter's total for the saved key (network, cached ten minutes); null without a key. */
  aiOpenrouterUsage: (refresh = false) => call<AiOpenRouterUsage | null>("ai_openrouter_usage", { refresh }),
  aiDraft: (args: AiDraftArgs) => call<AiStarted>("ai_draft", { args }),
  aiEdit: (args: AiEditArgs) => call<AiStarted>("ai_edit", { args }),
  aiRewrite: (args: AiRewriteArgs) => call<AiStarted>("ai_rewrite", { args }),
  aiSummarize: (args: AiSummarizeArgs) => call<AiStarted>("ai_summarize", { args }),
  /** Translate one message (user-triggered); streams like the other AI requests. */
  aiTranslate: (args: AiTranslateArgs) => call<AiStarted>("ai_translate", { args }),
  /** Each message's language and the stored translations. Local only. */
  aiThreadLanguages: (threadId: string) => call<AiThreadLanguages>("ai_thread_languages", { threadId }),
  /** `bodyIds`: the messages whose bodies the UI's detail has; only those not language-cached are
   *  read (the open path never sanitises the collapsed bodies). */
  aiThreadExtras: (threadId: string, bodyIds?: string[]) => call<AiThreadExtras>("ai_thread_extras", bodyIds ? { threadId, bodyIds } : { threadId }),
  /** Automatic AI (AI-5/AI-8/SPL-6): queue state, today's usage and caps. Local. */
  aiAutoStatus: () => call<AiAutoStatus>("ai_auto_status"),
  /** AI-8: cached one-line summaries of these threads (missing = none). Local. */
  aiAutoSummaries: (threadIds: string[]) => call<Record<string, AiAutoSummary>>("ai_auto_summaries", { threadIds }),
  /** AI-7: searches locally, then sends the best matches with the question. */
  aiAsk: (args: AiAskArgs) => call<AiStarted>("ai_ask", { args }),
  /** AI-6: the account's writing-style profile ("" when none). Local. */
  aiStyleGet: (accountId: string) => call<string>("ai_style_get", { accountId }),
  /** AI-6: save it (≤ 2,000 chars; blank deletes). Returns what was stored. Local. */
  aiStyleSet: (accountId: string, text: string) => call<string>("ai_style_set", { accountId, text }),
  /** AI-6: send recent sent mail to the provider and stream back a style profile (not saved). */
  aiStyleGenerate: (accountId: string) => call<AiStarted>("ai_style_generate", { accountId }),
  /** Emits ai:error {code:"cancelled"}; false if the request had already finished. */
  aiCancel: (requestId: string) => call<boolean>("ai_cancel", { requestId }),
  // Answer chips (docs/answer-chips.md §12.2).
  /** Sends the chips call (⇧S / ↻ only); `ai:chips` follows (again when a preparation finishes). */
  aiChipsRequest: (args: AiChipsArgs) => call<AiStarted>("ai_chips_request", { args }),
  /** Streams on ai:chunk / ai:done / ai:error (clean text), then ai:verify once or twice. */
  aiReplyDraft: (args: AiReplyDraftArgs) => call<AiReplyStarted>("ai_reply_draft", { args }),
  /** The question card opened: warm the provider cache. Best effort. */
  aiReplyWarm: (accountId: string, threadId: string, version: string, chipId: string) => call<void>("ai_reply_warm", { accountId, threadId, version, chipId }),
  /** Local only, fire and forget. */
  aiReplyFeedback: (event: AiReplyEvent) => call<void>("ai_reply_feedback", { event }),
  /** Remember / forget the composer draft a chip wrote. */
  aiReplyKeep: (threadId: string, version: string, chipId: string, draftId: string | null) => call<void>("ai_reply_keep", { threadId, version, chipId, draftId }),
  /** §6.7 local chips (offline / no key); never network. */
  aiReplyLocal: (threadId: string) => call<AiChipSet | null>("ai_reply_local", { threadId }),
  aiReplyMemoryStatus: () => call<AiReplyMemoryStatus>("ai_reply_memory_status"),
  aiReplyMemoryRebuild: () => call<void>("ai_reply_memory_rebuild"),
  aiReplyMemoryForget: () => call<void>("ai_reply_memory_forget"),
  aiReplyLessonSet: (id: number, state: "active" | "removed" | "accepted") => call<void>("ai_reply_lesson_set", { id, state }),

  // Compose / send (M2).
  identitiesList: () => call<Identity[]>("identities_list"),
  /** Local only (< 50 ms): headers, quoting, From and signature. */
  draftCreate: (args: DraftCreateArgs) => call<DraftState>("draft_create", { args }),
  draftGet: (draftId: string) => call<DraftState>("draft_get", { draftId }),
  /** Every cached draft, newest first (reopen after a crash). */
  draftsList: () => call<DraftState[]>("drafts_list"),
  /** Persists at once; uploads to Drafts after ~2 s idle. */
  draftUpdate: (draftId: string, patch: DraftPatch) =>
    call<DraftState>("draft_update", { draftId, patch }),
  draftAttach: (draftId: string, paths: string[], inline = false) =>
    call<DraftState>("draft_attach", { draftId, paths, inline }),
  /** CMP-6: attach a pasted file by its bytes (raw IPC body; the browser mock takes the size). */
  draftAttachBytes: async (draftId: string, filename: string, file: Blob): Promise<DraftState> => {
    if (inTauri) {
      const buf = await file.arrayBuffer();
      return tauriInvoke<DraftState>("draft_attach_bytes", new Uint8Array(buf), {
        headers: { "x-draft-id": encodeURIComponent(draftId), "x-filename": encodeURIComponent(filename) },
      });
    }
    return call<DraftState>("draft_attach_bytes", { draftId, filename, size: file.size });
  },
  /** CMP-6 paperclip: the system Open dialog; [] when cancelled (Tauri only). */
  attachPickFiles: () => call<string[]>("attach_pick_files"),
  draftDetach: (draftId: string, fileId: string) =>
    call<DraftState>("draft_detach", { draftId, fileId }),
  /** A forward's originals not downloaded at creation: adopt what is on disk now (`ask`: ask
   *  the engine again, the chip's Retry). Local and cheap. */
  draftRefreshFiles: (draftId: string, ask = false) => call<DraftState>("draft_refresh_files", { draftId, ask }),
  /** "+ N from earlier messages": attach the conversation's other files. */
  draftAddThreadFiles: (draftId: string) => call<DraftState>("draft_add_thread_files", { draftId }),
  draftSend: (draftId: string, options: SendOptions = {}) =>
    call<SendResult>("draft_send", { draftId, options }),
  draftDiscard: (draftId: string) => call<void>("draft_discard", { draftId }),
  /** Held / scheduled / queued (and failed / unknown): cancels and returns the draft. */
  sendUndo: (outboxId: string) => call<DraftState>("send_undo", { outboxId }),
  outboxList: () => call<OutboxItem[]>("outbox_list"),
  /** failed / unknown → queued. `unknown` and partially-failed sends are refused (code
   *  "conflict") unless the user confirmed the duplicate warning (`confirmDuplicate`). */
  outboxRetry: (outboxId: string, confirmDuplicate = false) =>
    call<OutboxItem>("outbox_retry", { outboxId, confirmDuplicate }),
  /** CMP-7: open an engine draft message (Drafts view, a draft in a thread) for editing. */
  draftResume: (messageId: string) => call<DraftState>("draft_resume", { messageId }),
  /** CMP-5: ranked by match, then how you use each address; each with its recency. */
  contactsSearch: (query: string, limit = 8) =>
    call<ContactSuggestion[]>("contacts_search", { query, limit }),

  // Search (M3, SRC-1..5). Rows are shaped like threads_pages rows, newest first. A call whose
  // query text differs from the previous call's supersedes it: the older one rejects with
  // code "superseded".
  searchThreads: (query: string, offset: number, limit: number) =>
    call<ThreadPage>("search_threads", { query, offset, limit }),
  /** Recent searches, newest first (≤ 20). */
  searchRecent: () => call<string[]>("search_recent"),
  searchRecentAdd: (query: string) => call<string[]>("search_recent_add", { query }),
  searchRecentClear: () => call<void>("search_recent_clear"),
  /** SRC-4: ask every account's server for `query` (null for an empty query). Returns at once;
   *  progress arrives as `search:remote`, rows through `searchThreads` (`server: true`). */
  searchRemoteStart: (query: string) => call<RemoteStatus | null>("search_remote_start", { query }),
  /** Cancels the server search for `query` only (a late cancel leaves a newer one running). */
  searchRemoteCancel: (query?: string) => call<void>("search_remote_cancel", { query: query ?? null }),
  searchRemoteStatus: () => call<RemoteStatus | null>("search_remote_status"),
  onSearchRemote: async (cb: (e: RemoteStatus) => void) =>
    (await backend()).listen<RemoteStatus>("search:remote", cb),
  /** B9: a keystroke was answered from the previous search base and the current one is now
   *  built: re-run the query on screen. */
  onSearchBase: async (cb: () => void) => (await backend()).listen<null>("search:base", () => cb()),

  onMailChanged: async (cb: (e: MailChangedEvent) => void) =>
    (await backend()).listen<MailChangedEvent>("mail:changed", cb),
  onAccountState: async (cb: (e: AccountStateEvent) => void) =>
    (await backend()).listen<AccountStateEvent>("account:state", cb),
  onTaskUpdate: async (cb: (e: TaskUpdateEvent) => void) =>
    (await backend()).listen<TaskUpdateEvent>("task:update", cb),
  onOutboxUpdate: async (cb: (e: OutboxUpdateEvent) => void) =>
    (await backend()).listen<OutboxUpdateEvent>("outbox:update", cb),
  onEngineSyncState: async (cb: (e: EngineSyncState) => void) =>
    (await backend()).listen<EngineSyncState>("engine:sync-state", cb),
  onAiChunk: async (cb: (e: AiChunkEvent) => void) =>
    (await backend()).listen<AiChunkEvent>("ai:chunk", cb),
  onAiDone: async (cb: (e: AiDoneEvent) => void) =>
    (await backend()).listen<AiDoneEvent>("ai:done", cb),
  onAiError: async (cb: (e: AiErrorEvent) => void) =>
    (await backend()).listen<AiErrorEvent>("ai:error", cb),
  onAiAuto: async (cb: (e: AiAutoEvent) => void) =>
    (await backend()).listen<AiAutoEvent>("ai:auto", cb),
  onAiChips: async (cb: (e: AiChipsEvent) => void) =>
    (await backend()).listen<AiChipsEvent>("ai:chips", cb),
  onAiChip: async (cb: (e: AiChipHeadEvent) => void) =>
    (await backend()).listen<AiChipHeadEvent>("ai:chip", cb),
  onAiVerify: async (cb: (e: AiVerifyEvent) => void) =>
    (await backend()).listen<AiVerifyEvent>("ai:verify", cb),

  // Native macOS (src-tauri/src/native): menu bar, Dock menu, menu-bar icon, mailto: /
  // peregrine:// links, global hotkey and notification actions all arrive as intents.
  onNativeIntent: async (cb: (e: NativeIntent) => void) => (await backend()).listen<NativeIntent>("native:intent", cb),
  /** Call once listening: the intents that arrived before (the link that launched the app). */
  nativeReady: () => call<NativeIntent[]>("native_ready"),
  /** Which keymap commands are live and their current keys (enables / titles the menu bar). */
  nativeMenuState: (state: NativeMenuState) => call<void>("native_menu_state", { state }),
  nativeMailAppStatus: () => call<MailAppStatus>("native_mail_app_status"),
  /** Only on the user's click ("Make default" in Settings → General). */
  nativeMailAppMakeDefault: () => call<MailAppStatus>("native_mail_app_make_default"),
};

/** `native:intent` (src-tauri/src/native/mod.rs `Intent`). */
export type NativeIntent =
  | { kind: "command"; id: string }
  | { kind: "compose"; to: string[]; cc: string[]; bcc: string[]; subject: string | null; body: string | null }
  | { kind: "openThread"; threadId: string }
  | { kind: "reply"; threadId: string }
  | { kind: "search"; q: string };

export interface NativeMenuState {
  enabled: Record<string, boolean>;
  keys: Record<string, string[]>;
}

export interface MailAppStatus {
  isDefault: boolean;
  /** Bundle id of the current mailto: handler. */
  current: string | null;
  /** False outside the installed app bundle (dev builds). */
  canSet: boolean;
}
