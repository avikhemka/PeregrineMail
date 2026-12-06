// In-browser mock backend, used when not running inside Tauri
// (`pnpm dev` → http://localhost:1420). Deterministic generated mail for two
// accounts, with the same shapes the Rust commands return.
//
// URL knobs (query string):
//   ?threads=100000   number of threads (default 12000)
//   ?accounts=0       start with no accounts (shows onboarding)
//   ?latency=40       extra per-call latency in ms (default: 2–8 ms list, 8–25 ms thread)
//   ?newmail=10       seconds between simulated new-mail arrivals (default 30–60 s; 0 = off)
//   ?offline=0        no simulated offline body download on the first account (default on;
//                     off with newmail=0, which the UI bench uses to keep events out)
//   ?needsauth=1      put the second account into needs-auth
//   ?reauthwrong=1    re-auth of an account "picks another mailbox" (oauth-wrong-account)
//   ?imap=1           add a third, IMAP/SMTP password account (ACC-9)
//   ?bigcc=130        reply-all drafts get this many extra Cc recipients (long-list composer)
//   ?contactsdelay=300 contacts_search answers that much later (palette / recipient races)
//   ?langs=1          a Nepali and a Hindi conversation on top of the Inbox (Translate; on by
//                     default without ?threads=, so plain `pnpm dev` shows them)
//   ?sharedlabel=1    the Microsoft account also has a "Receipts" folder (one label in two accounts)
//   ?firstsync=1      add an account in its first sync: no mail yet, headers held at 60%
//   ?labels=300       300 more labels per account, partly shared (big Labels tree; UI bench)
//   ?findthread=1     a long, read conversation on top of the Inbox for ⌘F (features/thread/mockFind.ts)
//   ?attach=multi     conversations with attachments and 2+ messages also carry two files on their
//                     first message (attachment cursor across messages; docs/attachments.md §5)
//   ?attach=earlier   ...carry their files on the first message instead of the last (F offers them)
//   ?attach=program   the first message's second file is "update.command" (Open asks first)
//   ?attach=bodyimg   the latest message also shows a picture in its body (a Content-ID image)
//   ?chipfiles=1      the answer-chips PO conversation carries attachments
//   ?fwd=pending      a forward's attachments start "Downloading…" and arrive after two refreshes
//   ?fwd=fail         ...never arrive (the composer offers Retry; window.__pgFetchGiveUpMs shortens it)
//   ?fwd=big          a forward's attachments are 13 MB each (over the 25 MB limit together)
//   ?fwd=source       the forwarded message's body isn't downloaded: a preview quote, no files,
//                     then after three refreshes the full original (sourcefail: never)
//   ?imap=needsauth   ...in needs-auth (its re-auth asks for the password; "wrong" is refused)
//   imap_account_add: password "wrong" → ErrorAuthentication; host starting "bad." →
//                     ErrorConnection; port 143 with SSL/TLS → ErrorTLSNotAvailable
//
// Dev console: window.__peregrineMock.newMail(), .reply(), .setState(id, state)
//
// Extension points for other workstreams (W2 onboarding):
//   registerMockCommand(cmd, handler)   add/override a command
//   emitMock(event, payload)            emit a backend event
//   mockAccounts()                      the mutable account list
//   addMockAccount(partial)             add an account (and its mailboxes)

import type {
  AccountStateEvent,
  AccountSummary,
  Backend,
  BootData,
  ImapAccountInput,
  ServerConfig,
  FileRef,
  Mailbox,
  MailChangedEvent,
  MessageView,
  Participant,
  Provider,
  SyncState,
  ThreadDetail,
  ThreadPage,
  ThreadPages,
  ThreadRow,
  View,
} from "./api";
import { installAiMock } from "../features/ai/mockAi";
import { LANG_FIXTURES } from "./mockLangs";
import { FIND_FIXTURE } from "../features/thread/mockFind";
import { CHIP_FIXTURE_KEYS, chipFixtures, installChipsMock, type ChipFixtureKey } from "../features/chips/mockChips";
import { installAutoMock } from "../features/ai/mockAuto";
import { installSearchMock } from "../features/search/mockSearch";
import { installWorkflowMock } from "../features/snooze/mockWorkflow";
import { installReadingMock } from "../features/thread/mockReading";
import { installSyncMock } from "../features/sync/mock";
import { installFocusMock, shapeForFocus } from "../features/focus/mockFocus";
import { installDelightMock } from "../features/delight/mockDelight";
import { installInsightsMock } from "../features/insights/mockInsights";
import type { ThinkLaterEntry } from "../features/focus/api";
import { installSettingsMock, settingsMock } from "../features/settings/mockSettings";
import { MIRA, mockRecency, rankMock } from "../features/composer/mockContacts";
import type { ContactSuggestion } from "./contacts";

// ── knobs ──────────────────────────────────────────────────────────────

const params =
  typeof location !== "undefined" ? new URLSearchParams(location.search) : new URLSearchParams();
const numParam = (k: string, d: number) => {
  const v = params.get(k);
  const n = v === null ? NaN : Number(v);
  return Number.isFinite(n) ? n : d;
};
const THREAD_COUNT = Math.max(0, Math.floor(numParam("threads", 12000)));
const ATTACH_MODE = params.get("attach");
const FWD_MODE = params.get("fwd");
/** ?fwd=… modes whose files start "Downloading…". */
const FWD_FETCHING = FWD_MODE === "pending" || FWD_MODE === "fail";
const CHIP_FILES = params.get("chipfiles") === "1";
/** ?fwd=source: the text the full original adds to the forward's preview quote. */
const FULL_ORIGINAL = "Full text of the original message, downloaded.";
const START_EMPTY = params.get("accounts") === "0";
const EXTRA_LATENCY = numParam("latency", 0);
const NEWMAIL_SEC = numParam("newmail", -1);
const BIG_CC = Math.max(0, Math.floor(numParam("bigcc", 0)));
/** ?labels=N: N more labels per account (see manyLabels). */
const MANY_LABELS = Math.max(0, Math.floor(numParam("labels", 0)));
const LANG_FIXTURE_THREADS = params.has("langs") ? params.get("langs") === "1" : !params.has("threads");
const FIND_FIXTURE_THREAD = params.get("findthread") === "1";
/** Answer chips fixtures (features/chips/mockChips.ts): ?chips=… (any value but 0), and plain `pnpm dev`. */
const CHIP_FIXTURE_THREADS = params.has("chips") ? params.get("chips") !== "0" : !params.has("threads");
const SIM_OFFLINE_DOWNLOAD = numParam("offline", NEWMAIL_SEC === 0 ? 0 : 1) !== 0;

// ── deterministic randomness ───────────────────────────────────────────

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
type Rng = () => number;
const pick = <T,>(r: Rng, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
const int = (r: Rng, lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const latency = (lo: number, hi: number) => sleep(EXTRA_LATENCY + lo + Math.random() * (hi - lo));

// ── content banks ──────────────────────────────────────────────────────

const FIRST = [
  "Ana", "Ben", "Chiara", "Dev", "Elif", "Farah", "Gus", "Hana", "Ivo", "Jun", "Kofi", "Lena",
  "Mateo", "Nadia", "Omar", "Priya", "Quinn", "Rafa", "Sana", "Tomás", "Uma", "Viktor", "Wen",
  "Yara", "Zeke", "Ines", "Leo", "Maya", "Noor", "Oskar", "Pia", "Ravi", "Sofia", "Theo",
];
const LAST = [
  "Ruiz", "Okafor", "Lindqvist", "Patel", "Moreau", "Tanaka", "Haddad", "Novak", "Brennan",
  "Castillo", "Fischer", "Iyer", "Kowalski", "Mensah", "Nakamura", "Osei", "Petrov", "Quist",
  "Rossi", "Silva", "Varga", "Weiss", "Yilmaz", "Zhou", "Dubois", "Kaur", "Larsen", "Shah",
];
const ORGS = [
  ["Halyard", "halyard.io"], ["Brightmoor", "brightmoor.com"], ["Quillon Labs", "quillon.dev"],
  ["Ferrous & Co", "ferrous.co"], ["Oakridge Capital", "oakridgecap.com"], ["Tessellate", "tessellate.app"],
  ["Marlow Studio", "marlow.studio"], ["Kiln", "kiln.build"], ["Northfold", "northfold.org"],
] as const;
const SENDERS_BULK = [
  { name: "Lumen Weekly", email: "digest@lumenweekly.example", kind: "newsletter", subjects: ["Issue {num}: {topic}, revisited", "This week: {topic}"] },
  { name: "Tidewater Air", email: "itinerary@tidewater-air.example", kind: "receipt", subjects: ["Your trip to {city} is confirmed", "Boarding pass: {city}"] },
  { name: "Harbor Bank", email: "alerts@harborbank.example", kind: "notification", subjects: ["Statement available", "New sign-in from Safari on macOS"] },
  { name: "Paperline", email: "receipts@paperline.example", kind: "receipt", subjects: ["Receipt #{num}", "Your order has shipped", "Invoice {num} is ready"] },
  { name: "Gridline CI", email: "builds@gridline.example", kind: "notification", subjects: ["Build #{num} passed on main", "Build #{num} failed on {project}"] },
  { name: "The Long Read", email: "letters@thelongread.example", kind: "newsletter", subjects: ["The weekend edition", "Seven ideas worth stealing"] },
  { name: "Cartwheel Calendar", email: "noreply@cartwheel.example", kind: "notification", subjects: ["Reminder: {project} sync at 10:00", "Updated invitation: {project} review"] },
  { name: "Fieldnotes", email: "hello@fieldnotes.example", kind: "newsletter", subjects: ["Fieldnotes #{num}: {topic}", "A slower way to think about {topic}"] },
] as const;
const PROJECTS = ["Atlas", "Kestrel", "Meridian", "Saltmarsh", "Lantern", "Orchard", "Basalt", "Tern"];
const CITIES = ["Lisbon", "Kyoto", "Oaxaca", "Tallinn", "Cape Town", "Montréal", "Hobart", "Porto"];
const TOPICS = [
  "the onboarding flow", "pricing tiers", "the Q3 roadmap", "the hiring plan", "vendor contracts",
  "the offsite agenda", "API rate limits", "the brand refresh", "data retention", "the board deck",
];
const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"];

const PERSONAL_SUBJECTS = [
  "{project} kickoff notes", "Quick question about {topic}", "{project}: timeline check-in",
  "Design review — {project}", "Lunch on {day}?", "Draft proposal for {topic}", "Notes from today",
  "Can you look at this before {day}?", "{project} retro", "Intro: {name} ↔ Sam",
  "Thoughts on {topic}", "Contract redlines", "Offer details", "Following up on {topic}",
  "Weekend plans", "Slides for {day}", "Budget for {project}", "Re-scoping {project}",
];

const SENTENCES = [
  "I went through the latest draft and left a few comments inline.",
  "Can we move the review to later in the week? Thursday afternoon works best for me.",
  "The numbers look better than we expected, mostly thanks to the new onboarding.",
  "I'd like to keep the scope tight for the first release and revisit the rest in a month.",
  "Attaching the revised version; the main change is in section three.",
  "Let me know if anything here is unclear — happy to jump on a quick call.",
  "We talked to legal and they're fine with the wording as long as we keep the footnote.",
  "One open question: who owns the migration once we hand it over?",
  "I think we should ship the smaller version first and learn from it.",
  "The vendor came back with a counter-offer that's about ten percent lower.",
  "Thanks for pulling this together so quickly, it reads really well.",
  "Flagging that the deadline moved up by a week, so we'll need to prioritise.",
  "The prototype is up on staging if you want to click through it.",
  "No rush on this, but it would be good to have an answer before the offsite.",
  "I've booked the room and sent the invite to everyone on the list.",
  "Short version: yes, but only if we can keep the existing integrations working.",
];
const SIGNOFFS = ["Best,", "Thanks,", "Cheers,", "Talk soon,", "—"];

// ── model ──────────────────────────────────────────────────────────────

type RoleName = "inbox" | "archive" | "sent" | "drafts" | "trash" | "spam";
type Kind = "personal" | "newsletter" | "receipt" | "notification";

interface MockThread {
  row: ThreadRow;
  role: RoleName;
  kind: Kind;
  seed: number;
  /** Extra mailbox ids (labels / custom folders). */
  labels: string[];
  /** Chronological senders, one per message. */
  senders: Participant[];
  inSent: boolean;
  /** Translate fixtures (mockLangs.ts): the bodies, one per message. */
  fixture?: string[];
  /** Answer-chips fixtures: each message's To / Cc (else worked out from the participants). */
  fixtureRcpt?: { to: Participant[]; cc: Participant[] }[];
}

interface MockAccount extends AccountSummary {
  progress: number;
}

const accounts: MockAccount[] = [];
let mailboxes: Mailbox[] = [];
let threads: MockThread[] = [];
const byId = new Map<string, MockThread>();
const details = new Map<string, ThreadDetail>();
const arrivedBodies = new Set<string>();
const viewIndex = new Map<string, MockThread[]>();
let nextThreadNo = 0;

const nowSec = () => Math.floor(Date.now() / 1000);

function contactFor(r: Rng): Participant {
  const f = pick(r, FIRST);
  const l = pick(r, LAST);
  const [, domain] = pick(r, ORGS);
  return { name: `${f} ${l}`, email: `${f.toLowerCase()}.${l.toLowerCase()}@${domain}`.normalize("NFD").replace(/[̀-ͯ]/g, "") };
}

function me(acc: MockAccount): Participant {
  return { name: acc.displayName, email: acc.email };
}

function fill(t: string, r: Rng, extra: Record<string, string> = {}): string {
  return t.replace(/\{(\w+)\}/g, (_, k: string) => {
    if (extra[k]) return extra[k];
    switch (k) {
      case "project": return pick(r, PROJECTS);
      case "topic": return pick(r, TOPICS);
      case "day": return pick(r, DAYS);
      case "city": return pick(r, CITIES);
      case "num": return String(int(r, 100, 9999));
      case "name": return `${pick(r, FIRST)} ${pick(r, LAST)}`;
      default: return k;
    }
  });
}

function makeAccount(i: number, provider: Provider, email: string, displayName: string): MockAccount {
  return {
    id: `acc${i}-${hash(email).toString(36)}`,
    provider,
    email,
    displayName,
    color: `account-${((i - 1) % 6) + 1}`,
    state: "starting",
    detail: null,
    progress: 0,
  };
}

function mailboxesFor(acc: MockAccount): Mailbox[] {
  const g = acc.provider === "google";
  // ACC-9: a generic IMAP server: folders only, Dovecot-style names.
  if (acc.provider === "imap") {
    const f = (key: string, name: string, role: string | null): Mailbox => ({
      id: `${acc.id}:${key}`,
      accountId: acc.id,
      name,
      path: role === "inbox" ? "INBOX" : name,
      role,
      kind: "folder",
      unread: 0,
      total: 0,
    });
    return [
      f("inbox", "Inbox", "inbox"),
      f("sent", "Sent", "sent"),
      f("drafts", "Drafts", "drafts"),
      f("archive", "Archive", "archive"),
      f("trash", "Trash", "trash"),
      f("spam", "Junk", "spam"),
      f("f-family", "Family", null),
      ...manyLabels(acc, f),
    ];
  }
  const mk = (key: string, name: string, role: string | null, kind: "folder" | "label" = g ? "label" : "folder"): Mailbox => ({
    id: `${acc.id}:${key}`,
    accountId: acc.id,
    name,
    path: g && role ? `[Gmail]/${name}` : name,
    role,
    kind,
    unread: 0,
    total: 0,
  });
  const base = [
    mk("inbox", "Inbox", "inbox"),
    mk("sent", g ? "Sent Mail" : "Sent Items", "sent"),
    mk("drafts", "Drafts", "drafts"),
    // Gmail: All Mail / Trash / Spam are folders to the engine (labels can't hold them).
    mk("archive", g ? "All Mail" : "Archive", g ? "all" : "archive", "folder"),
    mk("trash", g ? "Trash" : "Deleted Items", "trash", "folder"),
    mk("spam", g ? "Spam" : "Junk Email", "spam", "folder"),
  ];
  const custom = g
    ? [mk("l-receipts", "Receipts", null), mk("l-travel", "Travel", null), mk("l-atlas", "Projects/Atlas", null), mk("l-kestrel", "Projects/Kestrel", null)]
    : [mk("f-clients", "Clients", null), mk("f-finance", "Finance", null), mk("f-newsletters", "Newsletters", null), ...(params.get("sharedlabel") === "1" ? [mk("f-receipts", "Receipts", null)] : [])];
  return [...base, ...custom, ...manyLabels(acc, mk)];
}

/** ?labels=N: N more labels per account (bench and screenshots of a big Labels tree). Account k
 *  gets labels k·N/3 … k·N/3+N−1, one in ten under a parent, so the accounts share some (merged
 *  rows) and not others: 3 accounts × 300 give about 500 labels, ~450 rows at the top level. */
function manyLabels(acc: MockAccount, mk: (key: string, name: string, role: string | null) => Mailbox): Mailbox[] {
  if (!MANY_LABELS) return [];
  const k = Number(/^acc(\d+)-/.exec(acc.id)?.[1] ?? 1) - 1;
  const from = Math.floor((k * MANY_LABELS) / 3);
  return Array.from({ length: MANY_LABELS }, (_, i) => {
    const j = from + i;
    return mk(`x-${j}`, j % 10 === 9 ? `Area ${Math.floor(j / 10)}/Label ${j}` : `Label ${j}`, null);
  });
}

function roleFor(r: Rng, age: number): RoleName {
  // Recent mail is mostly in the inbox; older mail mostly archived.
  const x = r();
  const inboxShare = age < 0.02 ? 0.75 : age < 0.1 ? 0.35 : 0.06;
  if (x < inboxShare) return "inbox";
  const y = r();
  if (y < 0.13) return "sent";
  if (y < 0.15) return "drafts";
  if (y < 0.2) return "trash";
  if (y < 0.23) return "spam";
  return "archive";
}

function notificationSnippet(subject: string, r: Rng): string {
  if (subject.includes("passed")) return `All ${int(r, 40, 400)} checks passed in ${int(r, 1, 9)}m ${int(r, 10, 59)}s.`;
  if (subject.includes("failed")) return `2 of ${int(r, 40, 400)} checks failed: integration / sync-engine. View the log for details.`;
  if (subject.includes("sign-in")) return "We noticed a new sign-in to your account. If this was you, there's nothing to do.";
  if (subject.includes("Statement")) return "Your monthly statement is ready to view in online banking.";
  if (subject.includes("invitation")) return "The organiser changed the time. Accept, decline or propose a new time in your calendar.";
  return "Starts in 15 minutes · Room 3 · video link in the invite.";
}

function genThread(acc: MockAccount, no: number, ts: number, role: RoleName, r: Rng, age = 0): MockThread {
  const kind: Kind = role === "sent" || role === "drafts" ? "personal" : (pick(r, ["personal", "personal", "personal", "newsletter", "receipt", "notification"] as const));
  const id = `t${no.toString(36)}-${acc.id.slice(0, 4)}`;
  let senders: Participant[];
  let subject: string;
  let messageCount = 1;
  if (kind === "personal") {
    const a = contactFor(r);
    const b = r() < 0.3 ? contactFor(r) : null;
    messageCount = role === "drafts" ? 1 : pick(r, [1, 1, 1, 2, 2, 3, 4, 5, 7]);
    subject = fill(pick(r, PERSONAL_SUBJECTS), r);
    senders = [];
    const startsWithMe = role === "sent" || role === "drafts" || r() < 0.2;
    for (let k = 0; k < messageCount; k++) {
      const mine = (k % 2 === 0) === startsWithMe;
      senders.push(mine ? me(acc) : b && k % 3 === 2 ? b : a);
    }
    if (messageCount > 1) subject = `Re: ${subject}`;
  } else {
    const s = pick(r, SENDERS_BULK.filter((x) => x.kind === kind));
    senders = [{ name: s.name, email: s.email }];
    subject = fill(pick(r, s.subjects), r);
  }
  const unread =
    role === "inbox" ? r() < (age < 0.003 ? 0.45 : 0.08) : role === "spam" ? r() < 0.6 : role === "archive" ? r() < 0.02 : false;
  const starred = role !== "spam" && role !== "trash" && r() < 0.04;
  const hasAttachments = kind === "receipt" ? r() < 0.6 : r() < 0.13;
  const seed = hash(id);
  const snippetRng = mulberry32(seed ^ 0x5eed);
  const snippet =
    kind === "personal"
      ? `${pick(snippetRng, SENTENCES)} ${pick(snippetRng, SENTENCES)}`
      : kind === "newsletter"
        ? `In this issue: ${pick(snippetRng, TOPICS)}, a reading list, and ${pick(snippetRng, TOPICS)}. Plus one chart that changed our mind.`
        : kind === "receipt"
          ? `Thanks for your order. Total ${(snippetRng() * 400 + 9).toFixed(2)} EUR. View the details and download your invoice below.`
          : notificationSnippet(subject, snippetRng);
  const uniq: Participant[] = [];
  for (const s of senders) if (!uniq.some((u) => u.email === s.email)) uniq.push(s);
  const labels: string[] = [];
  if (acc.provider === "google") {
    if (kind === "receipt") labels.push(`${acc.id}:l-receipts`);
    if (subject.includes("trip")) labels.push(`${acc.id}:l-travel`);
    if (subject.includes("Atlas")) labels.push(`${acc.id}:l-atlas`);
    if (subject.includes("Kestrel")) labels.push(`${acc.id}:l-kestrel`);
  } else if (role === "archive") {
    if (kind === "newsletter") labels.push(`${acc.id}:f-newsletters`);
    else if (kind === "receipt") labels.push(`${acc.id}:f-finance`);
    else if (r() < 0.25) labels.push(`${acc.id}:f-clients`);
  }
  return {
    row: {
      id,
      accountId: acc.id,
      subject,
      snippet,
      participants: uniq.slice(0, 4),
      messageCount,
      unread,
      starred,
      hasAttachments,
      lastMessageAt: ts,
    },
    role,
    kind,
    seed,
    labels,
    senders,
    inSent: role === "sent" || senders.some((s) => s.email === acc.email),
  };
}

function generate() {
  if (START_EMPTY) return;
  accounts.push(
    makeAccount(1, "google", "sam@northwind.dev", "Sam Rivera"),
    makeAccount(2, "microsoft", "s.rivera@larkhill.co", "Sam Rivera"),
  );
  if (params.get("needsauth") === "1") {
    accounts[1].state = "needs-auth";
    accounts[1].detail = "Microsoft asked to sign in again.";
  }
  if (params.get("imap")) {
    accounts.push(makeAccount(3, "imap", "sam@fastmail.example", "Sam Rivera"));
    if (params.get("imap") === "needsauth") {
      accounts[2].state = "needs-auth";
      accounts[2].detail = "mail server refused the sign-in";
    }
  }
  mailboxes = accounts.flatMap(mailboxesFor);
  if (params.get("firstsync") === "1") {
    // Added after the mail is generated, so it has none yet (the sidebar's first sync).
    queueMicrotask(() => {
      const a = makeAccount(accounts.length + 1, "google", "sam@kestrel.app", "Sam Rivera");
      a.state = "syncing";
      FIRST_SYNC.add(a.id);
      accounts.push(a);
      mailboxes.push(...mailboxesFor(a));
    });
  }
  const r = mulberry32(42);
  const now = nowSec();
  // ~3 years of mail, denser recently.
  const span = 3 * 365 * 86400;
  let ts = now - 60 * 7;
  for (let i = 0; i < THREAD_COUNT; i++) {
    const age = i / Math.max(1, THREAD_COUNT);
    const x = r();
    const acc = accounts.length > 2 && x > 0.9 ? accounts[2] : x < 0.6 ? accounts[0] : accounts[1];
    const t = genThread(acc, nextThreadNo++, ts, roleFor(r, age), r, age);
    threads.push(t);
    byId.set(t.row.id, t);
    const meanGap = (span / Math.max(1, THREAD_COUNT)) * (0.3 + 1.4 * age);
    ts -= Math.max(20, Math.floor(meanGap * (0.2 + r() * 1.6)));
  }
  // Focus's routing has every section to show (?focusmix=0: the inbox as generated).
  if (params.get("focusmix") !== "0") {
    shapeForFocus(threads, new Set(accounts.map((x) => x.email.toLowerCase())), now);
    threads.sort((x, y) => y.row.lastMessageAt - x.row.lastMessageAt);
  }
  if (LANG_FIXTURE_THREADS) {
    // Newest in the first account's Inbox, Nepali on top.
    const acc = accounts[0];
    LANG_FIXTURES.forEach((f, i) => {
      const id = `lang-${f.key}-${acc.id.slice(0, 4)}`;
      const senders = f.messages.map((m) => (m.from === "me" ? me(acc) : f.sender));
      const t: MockThread = {
        row: {
          id,
          accountId: acc.id,
          subject: f.messages.length > 1 ? `Re: ${f.subject}` : f.subject,
          snippet: f.messages[f.messages.length - 1].html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 160),
          participants: [f.sender, me(acc)],
          messageCount: f.messages.length,
          unread: true,
          starred: false,
          hasAttachments: false,
          lastMessageAt: now - 60 - i * 30,
        },
        role: "inbox",
        kind: "personal",
        seed: hash(id),
        labels: [],
        senders,
        inSent: senders.some((x) => x.email === acc.email),
        fixture: f.messages.map((m) => m.html),
      };
      threads.splice(i, 0, t);
      byId.set(id, t);
    });
  }
  if (FIND_FIXTURE_THREAD) {
    // ⌘F fixture: a long read conversation, newest in the first account's Inbox.
    const acc = accounts[0];
    const f = FIND_FIXTURE;
    const id = `find-long-${acc.id.slice(0, 4)}`;
    const senders = f.messages.map((m) => (m.from === "me" ? me(acc) : f.sender));
    const t: MockThread = {
      row: {
        id,
        accountId: acc.id,
        subject: `Re: ${f.subject}`,
        snippet: f.messages[f.messages.length - 1].html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 160),
        participants: [f.sender, me(acc)],
        messageCount: f.messages.length,
        unread: false,
        starred: false,
        hasAttachments: false,
        lastMessageAt: now - 30,
      },
      role: "inbox",
      kind: "personal",
      seed: hash(id),
      labels: [],
      senders,
      inSent: true,
      fixture: f.messages.map((m) => m.html),
    };
    threads.unshift(t);
    byId.set(id, t);
  }
  if (CHIP_FIXTURE_THREADS && accounts.length) {
    // Answer chips: five conversations on top of the first account's Inbox, PO approval first.
    const acc = accounts[0];
    const who = (x: Participant | "me") => (x === "me" ? me(acc) : x);
    chipFixtures(acc.email.split("@")[1]).forEach((f, i) => {
      const id = `chips-${f.key}-${acc.id.slice(0, 4)}`;
      const senders = f.messages.map((m) => who(m.from));
      const people: Participant[] = [];
      for (const p of [...senders, ...f.messages.flatMap((m) => [...m.to, ...m.cc].map(who))]) if (!people.some((x) => x.email === p.email)) people.push(p);
      const last = f.messages[f.messages.length - 1];
      const t: MockThread = {
        row: {
          id,
          accountId: acc.id,
          subject: f.messages.length > 1 ? `Re: ${f.subject}` : f.subject,
          snippet: last.html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 160),
          participants: [...people.filter((p) => p.email !== acc.email).slice(0, 3), me(acc)],
          messageCount: f.messages.length,
          unread: true,
          starred: false,
          hasAttachments: CHIP_FILES && i === 0,
          lastMessageAt: now - 20 - i * 10,
        },
        role: "inbox",
        kind: "personal",
        seed: hash(id),
        labels: [],
        senders,
        inSent: senders.some((x) => x.email === acc.email),
        fixture: f.messages.map((m) => m.html),
        fixtureRcpt: f.messages.map((m) => ({ to: m.to.map(who), cc: m.cc.map(who) })),
      };
      threads.splice(i, 0, t);
      byId.set(id, t);
    });
  }
  recount();
}

/** The answer-chips fixture a thread id is (`chips-<key>-<account>`), if any. */
function chipFixtureOf(id: string): ChipFixtureKey | null {
  const m = /^chips-(\w+)-/.exec(id);
  return m && (CHIP_FIXTURE_KEYS as string[]).includes(m[1]) ? (m[1] as ChipFixtureKey) : null;
}

function recount() {
  const counts = new Map<string, { unread: number; total: number }>();
  const bump = (id: string, unread: boolean) => {
    const c = counts.get(id) ?? { unread: 0, total: 0 };
    c.total++;
    if (unread) c.unread++;
    counts.set(id, c);
  };
  for (const t of threads) {
    const a = t.row.accountId;
    bump(`${a}:${t.role}`, t.row.unread);
    const acc = accounts.find((x) => x.id === a);
    if (acc?.provider === "google" && t.role !== "trash" && t.role !== "spam" && t.role !== "archive") bump(`${a}:archive`, t.row.unread);
    if (t.role !== "sent" && t.inSent) bump(`${a}:sent`, false);
    for (const l of t.labels) bump(l, t.row.unread);
  }
  for (const m of mailboxes) {
    const c = counts.get(m.id) ?? { unread: 0, total: 0 };
    m.unread = c.unread;
    m.total = c.total;
  }
}

/** The wire row: ThreadRow plus its ThreadCategory ids (Gmail: inbox label + All Mail folder). */
function rowOf(t: MockThread): ThreadRow {
  const a = accounts.find((x) => x.id === t.row.accountId);
  const acc = t.row.accountId;
  const cats = new Set<string>(t.labels);
  if (a?.provider === "google") {
    if (t.role === "trash" || t.role === "spam") cats.add(`${acc}:${t.role}`);
    else {
      cats.add(`${acc}:archive`);
      if (t.role === "inbox") cats.add(`${acc}:inbox`);
      if (t.role === "drafts") cats.add(`${acc}:drafts`);
    }
  } else if (!t.labels.some((l) => l.includes(":f-"))) cats.add(`${acc}:${t.role}`);
  if (t.inSent) cats.add(`${acc}:sent`);
  return { ...t.row, participants: [...t.row.participants], categoryIds: [...cats] };
}

function viewKey(v: View): string {
  return v.kind === "role" ? `role:${v.role}` : `${v.kind}:${v.id}`;
}

/** M4 hooks (set by the workflow mock at the end of this file): split membership, snoozed set. */
let mockSplitOf: (t: MockThread) => string = () => "other";
let mockSnoozed: (t: MockThread) => boolean = () => false;
/** Think later hooks (set by the focus mock): parked threads leave the inbox views; the pile view. */
let mockParked: (t: MockThread) => boolean = () => false;
let mockInPile: (t: MockThread) => boolean = () => false;

function matches(t: MockThread, v: View): boolean {
  if (v.kind === "split") return t.role === "inbox" && !mockSnoozed(t) && !mockParked(t) && mockSplitOf(t) === v.id;
  if (v.kind === "mailbox") {
    const [acc, key] = v.id.split(":");
    if (t.row.accountId !== acc) return false;
    if (t.labels.includes(v.id)) return true;
    if (key === "archive") {
      const a = accounts.find((x) => x.id === acc);
      return a?.provider === "google" ? t.role !== "trash" && t.role !== "spam" : t.role === "archive" && t.labels.length === 0;
    }
    if (key === "sent") return t.inSent;
    if (key === "inbox") return t.role === "inbox" && !mockParked(t);
    return t.role === key;
  }
  switch (v.role) {
    case "inbox": return t.role === "inbox" && !mockParked(t);
    case "thinklater": return mockInPile(t);
    case "starred": return t.row.starred && t.role !== "trash" && t.role !== "spam";
    case "sent": return t.inSent && t.role !== "trash";
    case "drafts": return t.role === "drafts";
    case "all": return t.role !== "trash" && t.role !== "spam";
    case "trash": return t.role === "trash";
    case "spam": return t.role === "spam";
    case "snoozed": return mockSnoozed(t);
  }
}

function threadsFor(v: View): MockThread[] {
  const key = viewKey(v);
  let list = viewIndex.get(key);
  if (!list) {
    list = threads.filter((t) => matches(t, v));
    viewIndex.set(key, list);
  }
  return list;
}

function invalidate() {
  viewIndex.clear();
  recount();
}

// ── thread detail + bodies ─────────────────────────────────────────────

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

function personalBody(r: Rng, from: Participant, to: Participant, quoted: { who: Participant; date: number; text: string } | null): { html: string; text: string } {
  const paras: string[] = [];
  const n = int(r, 1, 3);
  for (let i = 0; i < n; i++) {
    const s = int(r, 1, 3);
    const p: string[] = [];
    for (let k = 0; k < s; k++) p.push(pick(r, SENTENCES));
    paras.push(p.join(" "));
  }
  const first = (to.name ?? to.email).split(" ")[0];
  const sig = `${pick(r, SIGNOFFS)}<br>${esc((from.name ?? from.email).split(" ")[0])}`;
  let html = `<div dir="ltr"><p>Hi ${esc(first)},</p>${paras.map((p) => `<p>${esc(p)}</p>`).join("")}<p>${sig}</p></div>`;
  if (r() < 0.15) {
    html += `<div dir="ltr"><ul><li>${esc(pick(r, SENTENCES))}</li><li>${esc(pick(r, SENTENCES))}</li></ul></div>`;
  }
  if (quoted) {
    const when = new Date(quoted.date * 1000).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
    html += `<div class="pg-quoted"><div>On ${esc(when)}, ${esc(quoted.who.name ?? quoted.who.email)} &lt;${esc(quoted.who.email)}&gt; wrote:</div><blockquote>${quoted.text}</blockquote></div>`;
  }
  return { html, text: paras.join(" ") };
}

/** A reply sent from Peregrine before the body format fix (what the owner's Sent mail holds):
 *  bare <p> lines, a blank <p><br></p>, the HTML signature table and the reply quote. The quote
 *  wrapper carries `pg-quoted` as `db::sanitize` marks it (the whole wrapper, attribution too),
 *  the lines `pg-line`. */
function peregrineSentBody(r: Rng, from: Participant, to: Participant, quoted: { who: Participant; date: number; text: string } | null): { html: string; text: string } {
  const paras = [0, 1].slice(0, int(r, 1, 2)).map(() => `${pick(r, SENTENCES)} ${pick(r, SENTENCES)}`);
  const first = (to.name ?? to.email).split(" ")[0];
  const sig =
    `<div data-peregrine-signature="${esc(from.email)}"><div dir="ltr"><table style="border-collapse:collapse;font-family:Geist,Arial,Helvetica,sans-serif"><tbody>` +
    `<tr><td style="font-size:15px;padding-bottom:15px;letter-spacing:0.5px">Best Regards,<br><br></td></tr>` +
    `<tr><td style="font-size:14px;font-weight:600;color:#1a1a1a">${esc(from.name ?? from.email)}</td></tr>` +
    `<tr><td style="font-size:13px;color:#666">Operations · Example Group</td></tr></tbody></table></div></div>`;
  // `pg-line` as db::sanitize::mark_lines marks blank-line paragraph mail.
  let html = `<p class="pg-line">Hi ${esc(first)},</p><p class="pg-line"><br></p>${paras.map((p) => `<p class="pg-line">${esc(p)}</p>`).join("")}${sig}`;
  if (quoted) {
    const when = new Date(quoted.date * 1000).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
    html +=
      `<div data-peregrine-quote="reply" class="pg-quoted"><div class="gmail_quote_attribution">On ${esc(when)}, ${esc(quoted.who.name ?? quoted.who.email)} &lt;${esc(quoted.who.email)}&gt; wrote:</div>` +
      `<blockquote class="gmail_quote" style="margin:0 0 0 .8ex;border-left:1px #ccc solid;padding-left:1ex;">${quoted.text}</blockquote></div>`;
  }
  return { html, text: paras.join(" ") };
}

function bulkBody(t: MockThread, r: Rng): string {
  const s = t.senders[0];
  const host = s.email.split("@")[1];
  if (t.kind === "newsletter") {
    const items = [0, 1, 2].map(
      () => `<tr><td style="padding:14px 0;border-top:1px solid #e6e1d6"><h3 style="margin:0 0 6px;font:600 17px Georgia,serif;color:#222">${esc(fill("On {topic}", r))}</h3><p style="margin:0;color:#444;font:15px/1.5 Georgia,serif">${esc(pick(r, SENTENCES))} ${esc(pick(r, SENTENCES))}</p><p style="margin:8px 0 0"><a href="https://${host}/read/${int(r, 1000, 9999)}" style="color:#9a4b21">Read more →</a></p></td></tr>`,
    );
    return `<table width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;margin:0 auto;font-family:Georgia,serif"><tr><td style="padding:8px 0 16px"><img src="https://cdn.${host}/masthead.png" width="600" height="120" alt="${esc(s.name ?? "")}" style="display:block;width:100%;height:auto;background:#eee"></td></tr><tr><td style="font:13px/1.4 -apple-system,sans-serif;color:#888;padding-bottom:8px">${esc(t.row.subject)}</td></tr>${items.join("")}<tr><td style="padding:20px 0;font:12px -apple-system,sans-serif;color:#999">You're receiving this because you subscribed. <a href="https://${host}/unsubscribe" style="color:#999">Unsubscribe</a></td></tr></table><img src="https://track.${host}/open.gif?u=${t.seed}" width="1" height="1" alt="">`;
  }
  if (t.kind === "receipt") {
    const lines = [0, 1, 2].slice(0, int(r, 1, 3)).map(() => `<tr><td style="padding:6px 0">${esc(fill("{project} plan — annual", r))}</td><td align="right" style="padding:6px 0">€${(r() * 120 + 5).toFixed(2)}</td></tr>`);
    return `<div style="font:14px/1.5 -apple-system,Helvetica,sans-serif;color:#222;max-width:520px"><h2 style="font-size:20px;margin:0 0 12px">${esc(t.row.subject)}</h2><p>${esc(t.row.snippet)}</p><table width="100%" style="border-collapse:collapse;border-top:1px solid #ddd;border-bottom:1px solid #ddd">${lines.join("")}</table><p style="color:#777;font-size:12px">Questions? Reply to this email.</p></div>`;
  }
  return `<div style="font:14px/1.5 -apple-system,Helvetica,sans-serif;color:#222"><p><strong>${esc(t.row.subject)}</strong></p><p>${esc(t.row.snippet)}</p><p style="color:#888;font-size:12px">${esc(s.name ?? "")} · automated message</p></div>`;
}

function filesFor(r: Rng, msgId: string, kind: Kind): FileRef[] {
  const names =
    kind === "receipt"
      ? ["invoice.pdf", "receipt.pdf", "boarding-pass.pkpass"]
      : ["proposal-v3.pdf", "roadmap.key", "notes.md", "screenshot 2026-11-18.png", "budget.xlsx", "contract-redlines.docx", "photo.jpeg"];
  const types: Record<string, string> = {
    pdf: "application/pdf", key: "application/x-iwork-keynote-sffkey", md: "text/markdown", png: "image/png",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    jpeg: "image/jpeg", pkpass: "application/vnd.apple.pkpass",
  };
  const n = int(r, 1, kind === "receipt" ? 1 : 3);
  return Array.from({ length: n }, (_, i) => {
    const filename = pick(r, names);
    return {
      id: `${msgId}:f${i}`,
      filename,
      size: int(r, 8_000, 6_500_000),
      contentType: types[filename.split(".").pop()!] ?? "application/octet-stream",
      contentId: null,
    };
  });
}

/** Messages whose body hasn't been fetched by the engine yet (until requested). */
function bodyMissing(msgId: string): boolean {
  if (msgId.startsWith("lang-") || msgId.startsWith("find-")) return false;
  return hash(msgId) % 11 === 0 && !arrivedBodies.has(msgId);
}

function buildDetail(t: MockThread): ThreadDetail {
  const r = mulberry32(t.seed);
  const acc = accounts.find((a) => a.id === t.row.accountId)!;
  const n = t.row.messageCount;
  const messages: MessageView[] = [];
  let date = t.row.lastMessageAt;
  const dates: number[] = [];
  for (let k = n - 1; k >= 0; k--) {
    dates[k] = date;
    date -= int(r, 600, 86400 * 2);
  }
  let prev: { who: Participant; date: number; text: string } | null = null;
  const unreadFrom = t.row.unread ? Math.max(0, n - int(r, 1, Math.min(2, n))) : n;
  for (let k = 0; k < n; k++) {
    const id = `${t.row.id}:m${k}`;
    const from = t.senders[k] ?? t.senders[0];
    const others = t.row.participants.filter((p) => p.email !== from.email);
    const fx = t.fixtureRcpt?.[k];
    const to = fx ? fx.to : from.email === acc.email ? (others.length ? others : [contactFor(r)]) : [me(acc)];
    const cc = fx ? fx.cc : t.kind === "personal" && r() < 0.2 ? [contactFor(r)] : [];
    let html: string;
    let text: string;
    let remote = false;
    if (t.fixture) {
      html = t.fixture[k] ?? "<p>Following up on this: any news?</p>";
      text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    } else if (t.kind === "personal") {
      // Messages from me look like Peregrine's own sent mail; their own generator so the
      // thread's other random draws (files, cc, …) stay what fixtures and tests expect.
      const own: { html: string; text: string } = personalBody(r, from, to[0], prev);
      const b: { html: string; text: string } = from.email === acc.email ? peregrineSentBody(mulberry32(hash(id) ^ 0x9e3779b9), from, to[0], prev) : own;
      html = b.html;
      text = b.text;
      prev = { who: from, date: dates[k], text: prev ? `<p>${esc(b.text)}</p><div class="pg-quoted">${prev.text}</div>` : `<p>${esc(b.text)}</p>` };
      // A few personal mails embed a remote signature logo.
      if (hash(id) % 9 === 0) {
        html += `<p><img src="https://static.${from.email.split("@")[1]}/sig-logo.png" width="120" height="28" alt="logo"></p>`;
        remote = true;
      }
    } else {
      html = bulkBody(t, r);
      text = t.row.snippet;
      remote = t.kind === "newsletter";
    }
    const files = t.row.hasAttachments && k === n - 1 ? filesFor(r, id, t.kind) : [];
    messages.push({
      id,
      accountId: acc.id,
      from: [from],
      to,
      cc,
      date: dates[k],
      unread: k >= unreadFrom,
      starred: t.row.starred && k === n - 1,
      draft: t.role === "drafts",
      snippet: text.slice(0, 160),
      bodyHtml: html,
      hasRemoteContent: remote,
      files,
    });
  }
  return { id: t.row.id, accountId: acc.id, subject: t.row.subject, messages };
}

/** ?attach=multi / earlier / program: files on the first message too (or only), drawn from
 *  their own generator so the thread's other random draws stay the same. */
function attachModeFiles(d: ThreadDetail): ThreadDetail {
  if (!ATTACH_MODE) return d;
  const last = d.messages[d.messages.length - 1];
  if (!last.files.length) return d;
  if (ATTACH_MODE === "bodyimg") {
    // A picture the body shows: a Content-ID part, never an attachment chip.
    const img: FileRef = { id: `${last.id}:img`, filename: "image001.png", size: 68, contentType: "image/png", contentId: "img1@mail" };
    const shown = `<p><img data-pg-cid="img1@mail" src="data:image/png;base64,${PNG_1PX}" alt="image001.png"></p>`;
    return { ...d, messages: d.messages.map((m) => (m === last ? { ...m, files: [...m.files, img], bodyHtml: m.bodyHtml === null ? null : m.bodyHtml + shown } : m)) };
  }
  if (d.messages.length < 2) return d;
  const first = d.messages[0];
  const r = mulberry32(hash(d.id) ^ 0x51f15e);
  const extra: FileRef[] = [
    { id: `${first.id}:f0`, filename: "PO-4471_HimalAgro_signed_copy_A.pdf", size: int(r, 40_000, 900_000), contentType: "application/pdf", contentId: null },
    ATTACH_MODE === "program"
      ? { id: `${first.id}:f1`, filename: "update.command", size: 2_048, contentType: "application/octet-stream", contentId: null }
      : { id: `${first.id}:f1`, filename: "PO-4471_HimalAgro_signed_copy_B.xlsx", size: int(r, 20_000, 400_000), contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", contentId: null },
  ];
  return {
    ...d,
    messages: d.messages.map((m, i) =>
      i === 0 ? { ...m, files: [...extra, ...(ATTACH_MODE === "earlier" ? last.files.map((f, k) => ({ ...f, id: `${first.id}:f${k + 2}` })) : [])] } : i === d.messages.length - 1 && ATTACH_MODE === "earlier" ? { ...m, files: [] } : m,
    ),
  };
}

function threadDetail(id: string): ThreadDetail {
  const t = byId.get(id);
  if (!t) throw { code: "not-found", message: `thread ${id} not found` };
  let d = details.get(id);
  if (!d) {
    d = buildDetail(t);
    details.set(id, d);
  }
  // Apply "engine hasn't downloaded the body yet" on the way out.
  return {
    ...d,
    messages: attachModeFiles(d).messages.map((m) => (bodyMissing(m.id) ? { ...m, bodyHtml: null } : m)),
  };
}

// ── events ─────────────────────────────────────────────────────────────

type Listener = (payload: unknown) => void;
const listeners = new Map<string, Set<Listener>>();

export function emitMock<T>(event: string, payload: T): void {
  for (const cb of listeners.get(event) ?? []) cb(payload);
}

function emitChanged(e: MailChangedEvent) {
  emitMock("mail:changed", e);
}

function setAccountState(
  id: string,
  state: SyncState,
  detail: string | null = null,
  progress: number | null = null,
  bodies: { have: number; want: number } | null = null,
) {
  const a = accounts.find((x) => x.id === id);
  if (!a) return;
  a.state = state;
  a.detail = detail;
  const ev: AccountStateEvent = {
    accountId: id,
    state,
    detail,
    progress: progress === null ? null : { folder: "INBOX", fraction: progress },
    bodies: bodies && { ...bodies, fraction: Math.floor((bodies.have / bodies.want) * 100) / 100 },
  };
  emitMock("account:state", ev);
}

/** ?firstsync=1: accounts held in their first sync (no mail, headers at 60%). */
const FIRST_SYNC = new Set<string>();

let simStarted = false;
function startSimulation() {
  if (simStarted) return;
  simStarted = true;
  // Startup: each account goes starting → syncing (with progress) → idle.
  accounts.forEach((a, i) => {
    if (a.state === "needs-auth") {
      setTimeout(() => setAccountState(a.id, "needs-auth", a.detail), 300);
      return;
    }
    if (FIRST_SYNC.has(a.id)) {
      setTimeout(() => setAccountState(a.id, "syncing", null, 0.6), 300);
      return;
    }
    const steps = [0.1, 0.35, 0.6, 0.85, 1];
    setTimeout(() => setAccountState(a.id, "syncing", null, 0), 250 + i * 200);
    steps.forEach((f, k) =>
      setTimeout(() => setAccountState(a.id, "syncing", null, f), 600 + i * 900 + k * 500),
    );
    setTimeout(() => setAccountState(a.id, "idle"), 900 + i * 900 + steps.length * 500);
    // The first account then downloads bodies for offline (patch 0016): idle, with a quiet line.
    if (i === 0 && SIM_OFFLINE_DOWNLOAD) {
      const want = 30_824;
      for (let k = 0; k <= 10; k++) {
        const have = k === 10 ? want : Math.round(want * (0.42 + k * 0.05));
        setTimeout(() => setAccountState(a.id, "idle", null, null, k === 10 ? null : { have, want }), 1200 + steps.length * 500 + k * 3000);
      }
    }
  });
  if (NEWMAIL_SEC !== 0) scheduleNewMail();
}

function scheduleNewMail() {
  const ms = NEWMAIL_SEC > 0 ? NEWMAIL_SEC * 1000 : 30_000 + Math.random() * 30_000;
  setTimeout(() => {
    if (Math.random() < 0.7) newMail();
    else reply();
    scheduleNewMail();
  }, ms);
}

/** Simulate a new thread arriving in some account's inbox. */
export function newMail(): string | null {
  const live = accounts.filter((a) => a.state !== "needs-auth");
  if (!live.length) return null;
  const acc = live[Math.floor(Math.random() * live.length)];
  const r = mulberry32(Date.now() ^ nextThreadNo);
  const t = genThread(acc, nextThreadNo++, nowSec(), "inbox", r);
  t.row.unread = true;
  threads.unshift(t);
  byId.set(t.row.id, t);
  invalidate();
  emitChanged({ accountId: acc.id, classes: ["Thread", "Message"], threadIds: [t.row.id], messageIds: [`${t.row.id}:m${t.row.messageCount - 1}`] });
  return t.row.id;
}

/** Simulate a reply landing on an existing personal thread: it jumps to the top. */
export function reply(id?: string): string | null {
  const t = id ? byId.get(id) : threads.slice(0, 400).find((x) => x.kind === "personal" && x.role !== "trash" && x.role !== "spam" && Math.random() < 0.08);
  if (!t) return null;
  const acc = accounts.find((a) => a.id === t.row.accountId)!;
  const other = t.row.participants.find((p) => p.email !== acc.email) ?? contactFor(mulberry32(t.seed));
  t.senders.push(other);
  t.row.messageCount++;
  t.row.lastMessageAt = nowSec();
  t.row.unread = true;
  t.role = "inbox";
  if (!t.row.subject.startsWith("Re: ")) t.row.subject = `Re: ${t.row.subject}`;
  t.row.snippet = pick(mulberry32(Date.now()), SENTENCES);
  details.delete(t.row.id);
  threads = [t, ...threads.filter((x) => x !== t)];
  invalidate();
  emitChanged({ accountId: acc.id, classes: ["Thread", "Message"], threadIds: [t.row.id], messageIds: [`${t.row.id}:m${t.row.messageCount - 1}`] });
  return t.row.id;
}

// ── commands ───────────────────────────────────────────────────────────

type CommandHandler = (args: Record<string, unknown>) => unknown | Promise<unknown>;

const commands = new Map<string, CommandHandler>();

/** Add or override a mock command (for other workstreams' mocks). */
/** Set once the workflow mock is installed (the outbox mock starts reminders through it). */
const mockFollowUps: { start?: (f: { accountId: string; threadId: string; due: number; subject: string; cancelOnReply: boolean; sentAt: number; recipients: Participant[] }) => void } = {};

export function registerMockCommand(cmd: string, handler: CommandHandler): void {
  commands.set(cmd, handler);
}

export function mockAccounts(): AccountSummary[] {
  return accounts;
}

/** Add an account with mailboxes and a little mail; emits its state events. */
export function addMockAccount(p: { provider: Provider; email: string; displayName?: string }): AccountSummary {
  const acc = makeAccount(accounts.length + 1, p.provider, p.email, p.displayName ?? p.email.split("@")[0]);
  accounts.push(acc);
  mailboxes.push(...mailboxesFor(acc));
  const r = mulberry32(hash(acc.email));
  let ts = nowSec() - 120;
  const fresh: MockThread[] = [];
  for (let i = 0; i < 300; i++) {
    const t = genThread(acc, nextThreadNo++, ts, roleFor(r, i / 3000), r);
    fresh.push(t);
    byId.set(t.row.id, t);
    ts -= int(r, 600, 40000);
  }
  threads = [...threads, ...fresh].sort((a, b) => b.row.lastMessageAt - a.row.lastMessageAt);
  invalidate();
  setTimeout(() => setAccountState(acc.id, "syncing", null, 0.2), 200);
  setTimeout(() => setAccountState(acc.id, "idle"), 1800);
  setTimeout(() => emitChanged({ accountId: acc.id, classes: ["Thread"], threadIds: [], messageIds: [] }), 400);
  return acc;
}

const strip = ({ progress: _p, ...a }: MockAccount): AccountSummary => a;

registerMockCommand("accounts_list", async () => {
  await latency(1, 4);
  return accounts.map(strip);
});
registerMockCommand("account_remove", async ({ accountId }) => {
  const i = accounts.findIndex((a) => a.id === accountId);
  if (i >= 0) accounts.splice(i, 1);
  mailboxes = mailboxes.filter((m) => m.accountId !== accountId);
  threads = threads.filter((t) => t.row.accountId !== accountId);
  invalidate();
  emitChanged({ accountId: String(accountId), classes: ["Thread"], threadIds: [], messageIds: [] });
});
registerMockCommand("mailboxes_list", async () => {
  await latency(1, 4);
  return mailboxes.map((m) => ({ ...m }));
});
// B3: pages of one view in one call. The mock has no snapshot versions: every reply is
// fresh (never "unchanged") with an exact total.
registerMockCommand("threads_pages", async (args) => {
  const view = args.view as View;
  const offsets = (args.offsets as number[] | undefined) ?? [0];
  const limit = Number(args.limit ?? 100);
  await latency(2, 8);
  const list = threadsFor(view);
  const pages: ThreadPage[] = offsets.map((offset) => ({
    total: list.length,
    offset,
    rows: list.slice(offset, offset + limit).map(rowOf),
  }));
  return { version: "mock", total: list.length, totalExact: true, pages } satisfies ThreadPages;
});
// B4: the launch call, composed from the mock's own commands (src-tauri/src/bootstrap.rs).
registerMockCommand("bootstrap", async () => {
  const inv = <T,>(cmd: string, args?: Record<string, unknown>) => mockBackend.invoke<T>(cmd, args);
  const [accs, mbs, settings, splits] = await Promise.all([
    inv<AccountSummary[]>("accounts_list"),
    inv<Mailbox[]>("mailboxes_list"),
    inv<BootData["settings"]>("settings_get_all").catch(() => null),
    inv<BootData["splits"]>("splits_list").catch(() => null),
  ]);
  const startView: View = splits?.some((s) => s.id !== "other") ? { kind: "split", id: splits[0].id } : { kind: "role", role: "inbox" };
  const page = accs.length ? await inv<ThreadPages>("threads_pages", { view: startView, offsets: [0], limit: 100 }) : null;
  return { accounts: accs, mailboxes: mbs, settings, splits, startView, page, limit: 100, debugTimings: false, preparedMs: 0 } satisfies BootData;
});
// CMP-6 paperclip: there is no native Open dialog in a browser (the composer uses its file input).
registerMockCommand("attach_pick_files", async () => []);
registerMockCommand("thread_get", async ({ threadId }) => {
  await latency(8, 25);
  return threadDetail(String(threadId));
});
registerMockCommand("bodies_request", async ({ messageIds }) => {
  const ids = (messageIds as string[]).filter((id) => bodyMissing(id));
  const byThread = new Map<string, string[]>();
  for (const id of ids) {
    const tid = id.split(":")[0];
    byThread.set(tid, [...(byThread.get(tid) ?? []), id]);
  }
  for (const [tid, mids] of byThread) {
    setTimeout(() => {
      for (const m of mids) arrivedBodies.add(m);
      const t = byId.get(tid);
      emitChanged({ accountId: t?.row.accountId ?? "", classes: ["Message"], threadIds: [tid], messageIds: mids });
    }, 350 + Math.random() * 700);
  }
});
registerMockCommand("engine_wake", async () => {});
// engine:sync-state snapshot (engine-protocol §4.4); a sync-indicator mock may override it.
registerMockCommand("engine_sync_states", async () => []);
// Minimal onboarding defaults; W2 may override with registerMockCommand.
registerMockCommand("oauth_config_get", async () => ({
  googleClientId: null,
  googleSecretSet: false,
  microsoftClientId: null,
  microsoftTenant: null,
}));
registerMockCommand("oauth_config_set", async () => {});
registerMockCommand("oauth_sign_in", async ({ provider }) => {
  await sleep(900);
  const p = provider as Provider;
  return strip(
    addMockAccount({
      provider: p,
      email: p === "google" ? `demo${accounts.length + 1}@gmail.example` : `demo${accounts.length + 1}@outlook.example`,
      displayName: "Sam Rivera",
    }) as MockAccount,
  );
});

/** Bench: calls per command since load (ui.sync_storm_reads). */
const callCounts = new Map<string, number>();
/** e2e: the arguments of each command's latest call (e.g. which message a reply targets). */
const lastArgs = new Map<string, unknown>();
/** e2e: the body of the last draft handed to draft_send, final patch applied (what the backend's
 *  body_format would get). */
let lastSentBody: string | null = null;
/** The attachment names the last send carried (inline parts included). */
let lastSentFiles: string[] = [];
const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

export const mockBackend: Backend = {
  async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
    callCounts.set(cmd, (callCounts.get(cmd) ?? 0) + 1);
    lastArgs.set(cmd, args ?? {});
    const h = commands.get(cmd);
    if (!h) throw { code: "not-implemented", message: `mock: ${cmd}` };
    return (await h(args ?? {})) as T;
  },
  async listen<T>(event: string, cb: (payload: T) => void) {
    const set = listeners.get(event) ?? new Set<Listener>();
    set.add(cb as Listener);
    listeners.set(event, set);
    startSimulation();
    return () => {
      set.delete(cb as Listener);
    };
  },
};

generate();

if (typeof window !== "undefined") {
  (window as unknown as Record<string, unknown>).__peregrineMock = {
    newMail,
    reply,
    setState: (id: string, s: SyncState, detail?: string) => setAccountState(id, s, detail ?? null),
    accounts: () => accounts,
    threadCount: () => threads.length,
    // e2e: a thread's account, provider and where it is (role: inbox / archive / …).
    threadInfo: (id: string) => {
      const t = byId.get(id);
      if (!t) return null;
      const a = accounts.find((x) => x.id === t.row.accountId);
      // fromMe: the user wrote in it (a reminder there is "No reply · sent …", otherwise "Reminder").
      const me = new Set(accounts.map((x) => x.email.toLowerCase()));
      return { accountId: t.row.accountId, provider: a?.provider ?? null, role: t.role, categoryIds: rowOf(t).categoryIds, fromMe: t.senders.some((p) => me.has(p.email.toLowerCase())), unread: rowOf(t).unread };
    },
    syncStorm,
    calls: () => Object.fromEntries(callCounts),
    // docs/attachments.md §5: what Quick Look was asked for, and what its stub shows now.
    previews: () => window.__pgMockPreviews ?? [],
    preview: () => window.__pgMockPreview ?? { open: false, keys: [], index: -1, name: null },
    opened: () => window.__pgMockOpened ?? [],
    saved: () => window.__pgMockSaved ?? [],
    lastArgs: (cmd: string) => lastArgs.get(cmd) ?? null,
    lastSentBody: () => lastSentBody,
    lastSentFiles: () => lastSentFiles,
    // Native macOS intents as the menu bar / Dock / a mailto: link would send them.
    nativeIntent: (i: unknown) => emitMock("native:intent", i),
    menuState: () => lastMenuState,
  };
}

// Native macOS (src-tauri/src/native): nothing queued before the UI listens in the browser.
// ?mailapp=default: Peregrine is already the default mail app.
let lastMenuState: unknown = null;
let mockDefaultMailApp = typeof location !== "undefined" && new URLSearchParams(location.search).get("mailapp") === "default";
const mailAppStatus = () => ({ isDefault: mockDefaultMailApp, current: mockDefaultMailApp ? "com.peregrine.app" : "com.apple.mail", canSet: true });
registerMockCommand("native_ready", async () => []);
registerMockCommand("native_menu_state", async ({ state }) => {
  lastMenuState = state;
});
registerMockCommand("native_mail_app_status", async () => mailAppStatus());
registerMockCommand("native_mail_app_make_default", async () => {
  mockDefaultMailApp = true;
  return mailAppStatus();
});

// Bench (ui.key_j_during_sync): a sync storm. `hz` mail:changed events a second, rotating
// through what a real initial sync sends: thread commits naming threads near the top of the
// inbox, bodies (Message only) and folder status (Folder only); accounts show "syncing" while
// it runs. syncStorm(0) stops it and puts the accounts back to idle.
let stormTimer: ReturnType<typeof setInterval> | null = null;
function syncStorm(hz: number) {
  if (stormTimer) clearInterval(stormTimer);
  stormTimer = null;
  if (!hz) {
    for (const a of accounts) setAccountState(a.id, "idle");
    return;
  }
  for (const a of accounts) setAccountState(a.id, "syncing", null, 0.5);
  let n = 0;
  stormTimer = setInterval(() => {
    const t = threads[(n * 7) % Math.min(threads.length, 300)];
    const aid = t?.row.accountId ?? accounts[0]?.id ?? "";
    const kind = n++ % 3;
    if (kind === 0) emitChanged({ accountId: aid, classes: ["Message", "Thread"], threadIds: t ? [t.row.id] : [], messageIds: [] });
    else if (kind === 1) emitChanged({ accountId: aid, classes: ["Message"], threadIds: t ? [t.row.id] : [], messageIds: [] });
    else emitChanged({ accountId: aid, classes: ["Folder"], threadIds: [], messageIds: [] });
  }, 1000 / hz);
}

// ── W2: OAuth onboarding mock (overrides the minimal defaults above) ─────
// Knobs: ?oauth=configured   start with both OAuth clients set up
//        ?oautherror=google  make that provider's sign-in fail (google|microsoft)
// A sign-in "waits for the browser" for ~2.5 s; oauth_cancel (or a new sign-in) cancels it.
{
  const mockOAuthConfig = {
    googleClientId: null as string | null,
    googleSecretSet: false,
    microsoftClientId: null as string | null,
    microsoftTenant: null as string | null,
  };
  if (params.get("oauth") === "configured") {
    mockOAuthConfig.googleClientId = "1234-mock.apps.googleusercontent.com";
    mockOAuthConfig.googleSecretSet = true;
    mockOAuthConfig.microsoftClientId = "00000000-1111-2222-3333-444444444444";
    mockOAuthConfig.microsoftTenant = "contoso.onmicrosoft.com";
  }
  let cancelPending: (() => void) | null = null;
  const nn = (v: unknown) => (typeof v === "string" ? v.trim() || null : undefined);

  registerMockCommand("oauth_config_get", async () => ({ ...mockOAuthConfig }));
  registerMockCommand("oauth_config_set", async ({ config }) => {
    await latency(5, 15);
    const c = (config ?? {}) as Record<string, unknown>;
    const tenant = nn(c.microsoftTenant);
    if (tenant && !/^[A-Za-z0-9-][A-Za-z0-9.-]*$/.test(tenant))
      throw { code: "invalid-config", message: "Microsoft tenant must be a Directory (tenant) ID or a domain." };
    for (const k of ["googleClientId", "microsoftClientId", "microsoftTenant"] as const) {
      const v = nn(c[k]);
      if (v !== undefined) mockOAuthConfig[k] = v;
    }
    if (nn(c.googleClientSecret)) mockOAuthConfig.googleSecretSet = true;
  });
  registerMockCommand("oauth_cancel", async () => {
    cancelPending?.();
  });
  registerMockCommand("oauth_sign_in", async ({ provider, accountId }) => {
    const p = provider as Provider;
    const existing = accountId ? accounts.find((a) => a.id === accountId) : undefined;
    if (accountId && !existing) throw { code: "not-found", message: `No account ${String(accountId)}` };
    if (p === "google" ? !(mockOAuthConfig.googleClientId && mockOAuthConfig.googleSecretSet) : !mockOAuthConfig.microsoftClientId)
      throw { code: "oauth-config-missing", message: `Set the ${p === "google" ? "Google" : "Microsoft"} OAuth client first.` };
    cancelPending?.();
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => {
        cancelPending = null;
        resolve();
      }, 2500);
      cancelPending = () => {
        clearTimeout(t);
        cancelPending = null;
        reject({ code: "oauth-cancelled", message: "Sign-in cancelled." });
      };
    });
    // ACC-5 re-auth: ?reauthwrong=1 pretends another mailbox was picked in the browser.
    if (existing) {
      if (params.get("reauthwrong") === "1")
        throw {
          code: "oauth-wrong-account",
          message: `Signed in as someone.else@example.com, but this account is ${existing.email}. Sign in with ${existing.email} instead.`,
        };
      setAccountState(existing.id, "idle");
      return strip(existing);
    }
    if (params.get("oautherror") === p)
      throw p === "microsoft"
        ? {
            code: "oauth-scope-missing",
            message:
              "Microsoft issued the IMAP/SMTP token without https://outlook.office.com/SMTP.Send. The mail engine needs both IMAP.AccessAsUser.All and SMTP.Send. Add them under API permissions in the Entra app, grant admin consent, and sign in again.",
          }
        : { code: "oauth-denied", message: "Sign-in failed: access_denied: The user denied access.\nConsent was declined in the browser." };
    return strip(
      addMockAccount({
        provider: p,
        email: p === "google" ? `demo${accounts.length + 1}@gmail.example` : `demo${accounts.length + 1}@outlook.example`,
        displayName: "Sam Rivera",
      }) as MockAccount,
    );
  });
}

// ── ACC-9: IMAP/SMTP password accounts (imap_account_add / imap_password_update) ──
// The "server check" takes ~1.2 s. Failures: see the knobs at the top of this file.
{
  const testFail = (server: ServerConfig, password: string): { code: string; message: string; field: string } | null => {
    if (server.imapHost.startsWith("bad."))
      return { code: "imap-test-failed", field: "imapHost", message: `Could not connect to the IMAP server ${server.imapHost} on port ${server.imapPort}. Check the host name and port.` };
    if (server.imapPort === 143 && server.imapSecurity === "ssl")
      return {
        code: "imap-test-failed",
        field: "imapHost",
        message: `The IMAP server ${server.imapHost}:143 did not accept SSL/TLS. Port 993 (IMAP) and 465 (SMTP) normally use SSL/TLS; 143 and 587 use STARTTLS.`,
      };
    if (password === "wrong")
      return { code: "imap-test-failed", field: "password", message: `The IMAP server ${server.imapHost} refused user name “${server.imapUsername}” with this password.` };
    return null;
  };
  registerMockCommand("imap_account_add", async ({ input }) => {
    const i = input as ImapAccountInput;
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(i.email ?? "")) throw { code: "invalid", field: "email", message: "That doesn't look like an email address." };
    if (!i.password) throw { code: "invalid", field: "password", message: "Enter the password." };
    // One account per mailbox, as the backend (AccountStore::prepare_password_record).
    const signedIn = accounts.find((a) => a.provider !== "imap" && a.email.toLowerCase() === i.email.toLowerCase());
    if (signedIn) throw { code: "invalid", field: "email", message: `${signedIn.email} is already added with a sign-in` };
    await sleep(1200);
    const fail = testFail(i.server, i.password);
    if (fail) throw fail;
    const existing = accounts.find((a) => a.provider === "imap" && a.email === i.email);
    if (existing) {
      setAccountState(existing.id, "idle");
      return strip(existing);
    }
    return strip(addMockAccount({ provider: "imap", email: i.email, displayName: i.displayName || i.email.split("@")[0] }) as MockAccount);
  });
  registerMockCommand("imap_password_update", async ({ accountId, password }) => {
    const a = accounts.find((x) => x.id === accountId);
    if (!a) throw { code: "not-found", message: `No account ${String(accountId)}` };
    if (a.provider !== "imap") throw { code: "invalid", message: `${a.email} signs in through its provider, not with a password` };
    if (!password) throw { code: "invalid", field: "password", message: "Enter the password." };
    await sleep(900);
    if (password === "wrong")
      throw { code: "imap-test-failed", field: "password", message: `The IMAP server refused user name “${a.email}” with this password.` };
    setAccountState(a.id, "syncing", null, 0.5);
    setTimeout(() => setAccountState(a.id, "idle"), 1200);
    return strip(a);
  });
}

// ── M2: triage tasks (tasks_queue / task:update) ─────────────────────────
// Each accepted task goes local → remote (the change applies and mail:changed
// fires) → complete. ~5% of tasks (?reject=0.05; 0 = never) complete with a
// server error instead, and the mock puts the thread back, like the engine
// does for folder moves. Console: __peregrineMock.rejectNext(n) forces the
// next n tasks to be rejected.
{
  const REJECT_RATE = Math.min(1, Math.max(0, numParam("reject", 0.05)));
  let forceReject = 0;
  const REASONS = [
    "The server says this conversation no longer exists in that mailbox",
    "Gmail refused the label change (label was deleted on another device)",
    "The mailbox is read-only right now",
  ];
  type T = {
    id: string;
    aid: string;
    __cls: string;
    threadIds?: string[];
    messageIds?: string[];
    unread?: boolean;
    starred?: boolean;
    folder?: { id: string };
    restorePlacements?: Record<string, { folderId: string }[]>;
    labelsToAdd?: { id: string }[];
    labelsToRemove?: { id: string }[];
  };
  const tidOf = (msgId: string) => msgId.slice(0, msgId.lastIndexOf(":"));
  const threadsOf = (t: T) => [...new Set(t.threadIds ?? (t.messageIds ?? []).map(tidOf))];
  const keyOf = (mbId: string) => mbId.slice(mbId.indexOf(":") + 1);
  const ROLE_KEYS = new Set(["inbox", "archive", "sent", "drafts", "trash", "spam"]);
  const folderOf = (th: MockThread) => {
    const custom = th.labels.find((l) => keyOf(l).startsWith("f-"));
    return custom ?? `${th.row.accountId}:${th.role}`;
  };
  const moveTo = (th: MockThread, folderId: string) => {
    const key = keyOf(folderId);
    th.labels = th.labels.filter((l) => !keyOf(l).startsWith("f-"));
    if (ROLE_KEYS.has(key)) th.role = key as RoleName;
    else {
      th.role = "archive";
      th.labels.push(folderId);
    }
  };
  const apply = (t: T, th: MockThread) => {
    switch (t.__cls) {
      case "ChangeUnreadTask":
        th.row.unread = !!t.unread;
        break;
      case "ChangeStarredTask":
        th.row.starred = !!t.starred;
        break;
      case "ChangeFolderTask": {
        const restore = t.restorePlacements && Object.values(t.restorePlacements)[0]?.[0]?.folderId;
        moveTo(th, restore ?? t.folder!.id);
        break;
      }
      case "ChangeLabelsTask":
        for (const l of t.labelsToRemove ?? []) {
          if (keyOf(l.id) === "inbox") th.role = th.role === "inbox" ? "archive" : th.role;
          else th.labels = th.labels.filter((x) => x !== l.id);
        }
        for (const l of t.labelsToAdd ?? []) {
          if (keyOf(l.id) === "inbox") th.role = "inbox";
          else if (!th.labels.includes(l.id)) th.labels.push(l.id);
        }
        break;
    }
  };
  // The engine runs an account's tasks one after another, in the order queued: the local phase
  // of each task lands after the previous one's (a later task never overtakes an earlier one).
  const tail = new Map<string, number>();
  const run = (t: T) => {
    const now = Date.now();
    const at = Math.max(now, tail.get(t.aid) ?? 0) + 15 + Math.random() * 45;
    tail.set(t.aid, at);
    const reject = forceReject > 0 ? (forceReject--, true) : Math.random() < REJECT_RATE;
    const ths = threadsOf(t).map((id) => byId.get(id)).filter((x): x is MockThread => !!x);
    const before = ths.map((th) => ({ th, role: th.role, labels: [...th.labels], unread: th.row.unread, starred: th.row.starred }));
    const undoPlacements: Record<string, { folderId: string; bits: number }[]> = {};
    if (t.__cls === "ChangeFolderTask") {
      for (const th of ths) {
        for (let k = 0; k < th.row.messageCount; k++) {
          undoPlacements[`${th.row.id}:m${k}`] = [{ folderId: folderOf(th), bits: (th.row.unread ? 1 : 0) | (th.row.starred ? 2 : 0) }];
        }
      }
    }
    const base = { id: t.id, aid: t.aid, accountId: t.aid, __cls: t.__cls };
    const changed = () => {
      invalidate();
      for (const th of ths) details.delete(th.row.id);
      emitChanged({ accountId: t.aid, classes: ["Thread"], threadIds: ths.map((x) => x.row.id), messageIds: [] });
    };
    setTimeout(() => {
      for (const th of ths) apply(t, th);
      emitMock("task:update", { ...base, status: "remote", error: null, ...(t.__cls === "ChangeFolderTask" ? { undoPlacements } : {}) });
      changed();
      setTimeout(() => {
        if (reject) {
          for (const b of before) {
            b.th.role = b.role;
            b.th.labels = b.labels;
            if (t.__cls === "ChangeUnreadTask" || t.__cls === "ChangeStarredTask") continue; // the engine leaves flags; the UI compensates
            b.th.row.unread = b.unread;
            b.th.row.starred = b.starred;
          }
          emitMock("task:update", { ...base, status: "complete", error: { what: pick(Math.random, REASONS), key: "ErrorServerRejected", retryable: false } });
          changed();
        } else {
          emitMock("task:update", { ...base, status: "complete", error: null });
        }
      }, 300 + Math.random() * 700);
    }, at - now);
  };
  registerMockCommand("tasks_queue", async ({ tasks }) => {
    await latency(1, 3);
    return (tasks as T[]).map((t) => {
      const acc = accounts.find((a) => a.id === t.aid);
      if (!acc || !t.id) {
        return { id: t.id ?? null, accountId: t.aid ?? null, accepted: false, error: { code: "invalid-task", message: "unknown account" } };
      }
      if (acc.state === "needs-auth") {
        return { id: t.id, accountId: t.aid, accepted: false, error: { code: "engine-not-running", message: `${acc.email} needs to sign in again` } };
      }
      run(t);
      return { id: t.id, accountId: t.aid, accepted: true, error: null };
    });
  });
  const mock = typeof window === "undefined" ? undefined : (window as unknown as { __peregrineMock?: Record<string, unknown> }).__peregrineMock;
  if (mock) mock.rejectNext = (n = 1) => (forceReject = n);
}

/** Set by the compose mock: a draft attachment's name (the Quick Look stub shows it). */
let draftFileLookup: ((draftId: string, attachmentId: string) => string | undefined) | null = null;

// ── M2: compose (identities, drafts, outbox, contacts) ───────────────────
// Mirrors docs/m1-design.md "Compose" / src/lib/api.ts. The undo window comes
// from options.undoWindowSec (default 10 s). ?sendfail=1 makes every send fail
// after release; __peregrineMock.failNextSend() fails just the next one.
{
  type Ident = { id: string; accountId: string; email: string; name: string; signatureHtml: string; replySignatureHtml?: string; signatureId?: string | null; replySignatureId?: string | null; replySameAsNew?: boolean; isDefault: boolean; accountDefault: boolean };
  type Att = { id: string; filename: string; size: number; contentType: string; path: string | null; contentId: string | null; state?: "ready" | "fetching" };
  type Reason = { kind: string; [k: string]: unknown };
  type Draft = {
    draftId: string;
    accountId: string;
    headerMessageId: string;
    kind: "new" | "reply" | "replyAll" | "forward";
    from: Ident;
    to: Participant[];
    cc: Participant[];
    bcc: Participant[];
    subject: string;
    bodyHtml: string;
    attachments: Att[];
    replyToMessageId: string | null;
    threadId: string | null;
    fromReason: Reason;
    fromWarning: { chosenEmail: string; threadEmail: string; threadReason: Reason } | null;
    fromPinned: boolean;
    saveError: string | null;
    outboxId: string | null;
    updatedAt: number;
    threadEmail: string | null;
    threadReason: Reason | null;
    earlierFiles?: { count: number; names: string[]; size: number } | null;
    /** ?fwd=pending: refreshes left before the forwarded files arrive. */
    fetchLeft?: number;
    /** ?fwd=source / sourcefail: the original's body isn't downloaded (docs/attachments.md
     *  §3.5): its files, the preview quote's words and the full quote, for when it arrives. */
    sourcePending?: boolean;
    pendingFiles?: FileRef[];
    pendingQuoteText?: string;
    fullQuote?: string;
    quotePreview?: boolean;
    quoteRev?: number;
  };
  type Out = { id: string; draftId: string; accountId: string; headerMessageId: string; subject: string; to: Participant[]; state: string; sendAt: number | null; createdAt: number; updatedAt: number; error: string | null; interrupted: boolean; attempts: number; threadId: string | null; timer?: ReturnType<typeof setTimeout>; followUpDays?: number | null; remind?: { at?: number; afterSendSecs?: number; ifNoReply: boolean } | null; lateSendAt?: number | null; scheduledFor?: number | null };
  const SEND_FAIL = params.get("sendfail") === "1";
  let failNext = false;
  // Review fixes: __peregrineMock.unknownNextSend() ends the next send "unknown" (never seen
  // in Sent); .partialNextSend() fails it with send-partially-failed; .failNextUpdate() makes
  // the next draft_update fail (the final patch then travels with draft_send).
  let unknownNext = false;
  // e2e: the next draft_send answers this many ms late (the window before the outbox id is known).
  let sendDelayNext = 0;
  // e2e: the next send_undo answers "too late" (the send went out as Z was pressed).
  let undoTooLateNext = false;
  let partialNext = false;
  let failUpdate = false;
  const drafts = new Map<string, Draft>();
  const outbox = new Map<string, Out>();
  let seq = 0;

  const identities = (): Ident[] => {
    const out: Ident[] = [];
    accounts.forEach((a, i) => {
      out.push({
        id: `id-${a.id}`,
        accountId: a.id,
        email: a.email,
        name: a.displayName,
        isDefault: i === 0,
        accountDefault: true,
        signatureHtml:
          a.provider === "google"
            ? `<p>${esc(a.displayName)}<br><span style="color:#7d838b">Northwind · Product</span></p>`
            : `<p>${esc(a.displayName)}<br><span style="color:#7d838b">Larkhill &amp; Co · Partnerships · +44 20 7946 0321</span></p>`,
      });
      if (i === 0) out.push({ id: `id-${a.id}-alias`, accountId: a.id, email: "sam@rivera.studio", name: "Sam Rivera", isDefault: false, accountDefault: false, signatureHtml: '<p>— Sam<br><span style="color:#7d838b">rivera.studio</span></p>' });
    });
    // M6: settings edits (names, signatures, aliases, default) apply on top.
    return settingsMock.identities(out);
  };
  const defaultIdent = () => identities()[0];
  const identFor = (email: string) => identities().find((i) => i.email.toLowerCase() === email.toLowerCase());
  /** The identity's default signature block for a draft of `kind` (new emails vs replies / forwards). */
  const sig = (i: Ident, kind: Draft["kind"] = "new") => {
    const html = kind === "new" ? i.signatureHtml : (i.replySignatureHtml ?? i.signatureHtml);
    return html ? `<div data-peregrine-signature="${esc(i.email)}">${html}</div>` : "";
  };
  const pub = (d: Draft) => {
    const { threadEmail: _t, threadReason: _r, fetchLeft: _f, pendingFiles: _pf, pendingQuoteText: _pq, fullQuote: _fq, ...rest } = d;
    return structuredClone(rest);
  };
  draftFileLookup = (draftId, attId) => drafts.get(draftId)?.attachments.find((a) => a.id === attId)?.filename;
  /** A forward carries its message's files (docs/attachments.md §3.5): each as the draft's own copy. */
  /** The words of a quote block (as the backend's `quote::visible_text`). */
  const quoteWords = (html: string) => (new DOMParser().parseFromString(html, "text/html").body.textContent ?? "").replace(/\s+/g, " ").trim();
  const fwdFile = (f: FileRef): Att => ({ id: `f-${++seq}`, filename: f.filename, size: FWD_MODE === "big" ? 13_000_000 : f.size, contentType: f.contentType, path: FWD_FETCHING ? null : `/mock/files/fwd/${f.filename}`, contentId: null, state: FWD_FETCHING ? "fetching" : "ready" });
  const earlierOf = (det: ThreadDetail, except: string) => {
    const seen = new Set<string>();
    const out: FileRef[] = [];
    for (const m of [...det.messages].reverse()) {
      if (m.id === except || m.draft) continue;
      // Same file re-sent (same name and size) once; two different files of one name both.
      for (const f of m.files) if (!f.contentId && !seen.has(`${f.filename.toLowerCase()}\u0000${f.size}`)) (seen.add(`${f.filename.toLowerCase()}\u0000${f.size}`), out.push(f));
    }
    return out.reverse();
  };
  const warn = (d: Draft) => {
    d.fromWarning =
      d.threadEmail && d.from.email.toLowerCase() !== d.threadEmail.toLowerCase()
        ? { chosenEmail: d.from.email, threadEmail: d.threadEmail, threadReason: d.threadReason ?? { kind: "threadAccount" } }
        : null;
  };
  // CMP-4: recipient domain → identity, only when every recipient maps to the same one.
  const RULES: Record<string, string> = { "larkhill.co": "s.rivera@larkhill.co" };
  settingsMock.seedRules(RULES);
  settingsMock.setIdentitySource(() => identities());
  const swapSig = (d: Draft, next: Ident) => {
    const old = sig(d.from, d.kind);
    if (old && d.bodyHtml.includes(old)) d.bodyHtml = d.bodyHtml.replace(old, sig(next, d.kind));
  };
  const autoFrom = (d: Draft) => {
    if (d.fromPinned || d.kind !== "new") return;
    const rcpts = [...d.to, ...d.cc, ...d.bcc].map((p) => p.email.toLowerCase()).filter((e) => e.includes("@"));
    const mapped = rcpts.map((e) => settingsMock.ruleEmail(e.split("@")[1]));
    let next = defaultIdent();
    if (!rcpts.length) d.fromReason = { kind: "noRecipients" };
    else if (mapped.every((m) => m && m === mapped[0])) {
      next = identFor(mapped[0]!) ?? next;
      d.fromReason = { kind: "domainRule", ruleIndex: 0, domains: [rcpts[0].split("@")[1]] };
    } else if (mapped.some((m) => !m)) d.fromReason = { kind: "externalRecipients", external: rcpts.filter((_, i) => !mapped[i]) };
    else d.fromReason = { kind: "conflictingRules", recipients: rcpts };
    if (next.email !== d.from.email) {
      swapSig(d, next);
      d.from = next;
      d.accountId = next.accountId;
    }
  };
  const fmtDate = (s: number) => new Date(s * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  const notFound = () => ({ code: "not-found", message: "This draft no longer exists" });

  registerMockCommand("identities_list", async () => {
    await latency(1, 4);
    return identities();
  });

  registerMockCommand("draft_create", async ({ args }) => {
    await latency(8, 30);
    const inp = args as { kind: Draft["kind"]; threadId?: string; messageId?: string; to?: Participant[]; subject?: string; bodyHtml?: string };
    const draftId = crypto.randomUUID();
    const base = { draftId, headerMessageId: `<${draftId}@mock>`, attachments: [], bcc: [], fromPinned: false, saveError: null, outboxId: null, updatedAt: nowSec() };
    let d: Draft;
    if (inp.kind === "new" || !inp.threadId) {
      const f = defaultIdent();
      d = { ...base, kind: "new", accountId: f.accountId, from: f, to: inp.to ?? [], cc: [], subject: inp.subject ?? "", bodyHtml: `${inp.bodyHtml ?? "<div><br></div>"}${sig(f)}`, replyToMessageId: null, threadId: null, fromReason: { kind: "noRecipients" }, fromWarning: null, threadEmail: null, threadReason: null };
      autoFrom(d);
    } else {
      const det = threadDetail(inp.threadId);
      const acc = accounts.find((a) => a.id === det.accountId)!;
      const f = identFor(acc.email) ?? defaultIdent();
      const msgs = det.messages.filter((m) => !m.draft);
      const isMe = (p: Participant) => p.email === acc.email;
      // A message header's Reply / Forward names its message; else the newest from someone else.
      const last = msgs.find((m) => m.id === inp.messageId) ?? [...msgs].reverse().find((m) => !m.from.some(isMe)) ?? msgs[msgs.length - 1];
      const fromMe = last.from.some(isMe);
      let to: Participant[] = [];
      let cc: Participant[] = [];
      if (inp.kind !== "forward") {
        to = fromMe ? last.to : last.from;
        if (inp.kind === "replyAll") cc = [...(fromMe ? [] : last.to), ...last.cc].filter((p) => !isMe(p) && !to.some((x) => x.email === p.email));
        if (inp.kind === "replyAll" && BIG_CC)
          cc = [...cc, ...Array.from({ length: BIG_CC }, (_, i) => ({ name: `Colleague ${i + 1}`, email: `colleague${i + 1}@partners.test` }))];
      }
      const who = last.from[0];
      const quoted =
        inp.kind === "forward"
          ? `<div class="gmail_quote" data-peregrine-quote="forward">---------- Forwarded message ---------<br>From: ${esc(who?.name ?? "")} &lt;${esc(who?.email ?? "")}&gt;<br>Date: ${fmtDate(last.date)}<br>Subject: ${esc(det.subject)}<br><br>${esc(last.snippet)}</div>`
          : `<div class="gmail_quote gmail_quote_container" data-peregrine-quote="reply"><div dir="ltr" class="gmail_attr">On ${fmtDate(last.date)}, ${esc(who?.name ?? "")} &lt;${esc(who?.email ?? "")}&gt; wrote:<br></div><blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex"><p>${esc(last.snippet)}</p></blockquote></div>`;
      const pre = inp.kind === "forward" ? "Fwd" : "Re";
      const subject = `${pre}: ${det.subject.replace(/^(re|fwd?|fw):\s*/i, "")}`;
      const reason: Reason = inp.kind === "forward" ? { kind: "threadAccount", accountId: acc.id } : { kind: "addressedTo", messageId: last.id, field: "to", matched: f.email, viaPlusTag: false };
      d = {
        ...base, kind: inp.kind, accountId: f.accountId, from: f, to, cc, subject,
        bodyHtml: `<div><br></div>${sig(f, inp.kind)}${quoted}`, replyToMessageId: last.id, threadId: det.id,
        fromReason: reason, fromWarning: null, threadEmail: f.email, threadReason: reason,
      };
      // A body picture stays in the forwarded text as an inline part (no chip).
      const bodyImg = inp.kind === "forward" ? last.files.find((x) => x.contentId) : undefined;
      if (bodyImg) {
        const at = d.bodyHtml.lastIndexOf("</div>");
        d.bodyHtml = `${d.bodyHtml.slice(0, at)}<br><img src="data:image/png;base64,${PNG_1PX}" alt="${esc(bodyImg.filename)}">${d.bodyHtml.slice(at)}`;
        d.attachments.push({ id: `f-${++seq}`, filename: bodyImg.filename, size: bodyImg.size, contentType: bodyImg.contentType, path: `/mock/files/fwd/${bodyImg.filename}`, contentId: `${"0".repeat(32)}@peregrine.inline` });
      }
      if (inp.kind === "forward" && FWD_MODE?.startsWith("source")) {
        // The original isn't downloaded: a preview quote, no files yet.
        d.sourcePending = true;
        d.fetchLeft = FWD_MODE === "sourcefail" ? Infinity : 3;
        d.pendingFiles = last.files.filter((x) => !x.contentId);
        d.pendingQuoteText = quoteWords(quoted);
        d.fullQuote = quoted.replace(esc(last.snippet), `<p>${esc(last.snippet)}</p><p>${FULL_ORIGINAL}</p>`);
      } else if (inp.kind === "forward") {
        d.attachments.push(...last.files.filter((x) => !x.contentId).map(fwdFile));
        d.fetchLeft = FWD_MODE === "pending" ? 2 : FWD_MODE === "fail" ? Infinity : 0;
        const earlier = d.attachments.some((a) => !a.contentId) ? [] : earlierOf(det, last.id);
        d.earlierFiles = earlier.length ? { count: earlier.length, names: earlier.map((x) => x.filename), size: earlier.reduce((n, x) => n + x.size, 0) } : null;
      }
    }
    drafts.set(draftId, d);
    return pub(d);
  });

  registerMockCommand("draft_get", async ({ draftId }) => {
    const d = drafts.get(String(draftId));
    if (!d) throw notFound();
    return pub(d);
  });
  registerMockCommand("drafts_list", async () => [...drafts.values()].map(pub));

  registerMockCommand("draft_update", async ({ draftId, patch }) => {
    await latency(4, 15);
    const d = drafts.get(String(draftId));
    if (!d) throw notFound();
    if (d.outboxId) throw { code: "conflict", message: "This draft is being sent" };
    if (failUpdate) {
      failUpdate = false;
      throw { code: "app-db", message: "disk I/O error (mock)" };
    }
    applyPatch(d, patch);
    return pub(d);
  });
  const applyPatch = (d: Draft, patch: unknown) => {
    const p = patch as { to?: Participant[]; cc?: Participant[]; bcc?: Participant[]; subject?: string; bodyHtml?: string; fromIdentityId?: string };
    if (p.to) d.to = p.to;
    if (p.cc) d.cc = p.cc;
    if (p.bcc) d.bcc = p.bcc;
    if (p.subject !== undefined) d.subject = p.subject;
    if (p.bodyHtml !== undefined) d.bodyHtml = p.bodyHtml;
    if (p.fromIdentityId) {
      const i = identities().find((x) => x.id === p.fromIdentityId);
      if (!i) throw { code: "invalid", message: "That address isn’t one of your identities" };
      swapSig(d, i);
      d.from = i;
      d.accountId = i.accountId;
      d.fromPinned = true;
      d.fromReason = { kind: "manual" };
    } else autoFrom(d);
    warn(d);
    d.updatedAt = nowSec();
  };

  // CMP-7: resume a draft message (Drafts view / ThreadView) — the cached draft, or adopt it.
  registerMockCommand("draft_resume", async ({ messageId }) => {
    await latency(4, 12);
    const mid = String(messageId);
    const cached = [...drafts.values()].find((d) => (d as Draft & { resumeOf?: string }).resumeOf === mid);
    if (cached) return pub(cached);
    const t = threads.find((x) => x.role === "drafts" && threadDetail(x.row.id).messages.some((m) => m.id === mid));
    const m = t && threadDetail(t.row.id).messages.find((x) => x.id === mid);
    if (!t || !m) throw { code: "not-found", message: `message ${mid} not found` };
    if (!m.draft) throw { code: "invalid", message: "that message is not a draft" };
    const acc = accounts.find((a) => a.id === m.accountId) ?? accounts[0];
    const f = identFor(acc.email) ?? defaultIdent();
    const draftId = crypto.randomUUID();
    const d: Draft & { resumeOf?: string } = {
      draftId, accountId: f.accountId, headerMessageId: `<${mid}@mock>`, kind: "new", from: f,
      to: m.to, cc: m.cc, bcc: [], subject: t.row.subject, bodyHtml: m.bodyHtml ?? `<p>${esc(m.snippet)}</p>`,
      attachments: [], replyToMessageId: null, threadId: null, fromReason: { kind: "manual" }, fromWarning: null,
      fromPinned: true, saveError: null, outboxId: null, updatedAt: nowSec(), threadEmail: null, threadReason: null, resumeOf: mid,
    };
    drafts.set(draftId, d);
    return pub(d);
  });

  const TYPES: Record<string, string> = { pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", txt: "text/plain", md: "text/markdown", zip: "application/zip" };
  registerMockCommand("draft_attach", async ({ draftId, paths, inline }) => {
    await latency(60, 200);
    const d = drafts.get(String(draftId));
    if (!d) throw notFound();
    for (const path of paths as string[]) {
      const filename = path.split("/").pop() ?? path;
      const size = 20_000 + Math.floor(Math.random() * 900_000);
      if (d.attachments.reduce((s, a) => s + a.size, 0) + size > 25_000_000) throw { code: "invalid", message: `${filename}: attachments are limited to 25 MB per message` };
      const id = `f-${++seq}`;
      d.attachments.push({ id, filename, size, contentType: TYPES[filename.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream", path, contentId: inline ? id : null });
    }
    return pub(d);
  });

  // CMP-6: a pasted file (the mock gets its name and size, not the bytes).
  registerMockCommand("draft_attach_bytes", async ({ draftId, filename, size }) => {
    await latency(20, 80);
    const d = drafts.get(String(draftId));
    if (!d) throw notFound();
    const name = String(filename ?? "").trim();
    if (!name || name === "." || name === ".." || name.length > 255 || /[/\\\x00-\x1f\x7f]/.test(name)) throw { code: "invalid", message: `not a file name: ${JSON.stringify(filename)}` };
    const n = Number(size ?? 0);
    if (d.attachments.reduce((s, a) => s + a.size, 0) + n > 25_000_000) throw { code: "invalid", message: `${name}: attachments are limited to 25 MB per message` };
    const id = `f-${++seq}`;
    d.attachments.push({ id, filename: name, size: n, contentType: TYPES[name.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream", path: `/mock/files/${id}/${name}`, contentId: null });
    return pub(d);
  });

  registerMockCommand("draft_refresh_files", async ({ draftId }) => {
    await latency(2, 6);
    const d = drafts.get(String(draftId));
    if (!d) throw notFound();
    if (d.sourcePending && d.fetchLeft !== undefined && --d.fetchLeft <= 0) {
      // The original arrived: the preview quote, if untouched, becomes the full one.
      const doc = new DOMParser().parseFromString(d.bodyHtml, "text/html");
      const q = doc.querySelector('[data-peregrine-quote="forward"]');
      if (q && quoteWords(q.outerHTML) === d.pendingQuoteText) {
        q.outerHTML = d.fullQuote!;
        d.bodyHtml = doc.body.innerHTML;
        d.quoteRev = (d.quoteRev ?? 0) + 1;
      } else d.quotePreview = true;
      d.attachments = (d.pendingFiles ?? []).map((f) => ({ ...fwdFile(f), state: "ready", path: `/mock/files/fwd/${f.filename}` }));
      d.sourcePending = false;
    }
    if (d.attachments.some((a) => a.state === "fetching") && d.fetchLeft !== undefined) {
      d.fetchLeft -= 1;
      if (d.fetchLeft <= 0) d.attachments = d.attachments.map((a) => (a.state === "fetching" ? { ...a, state: "ready", path: `/mock/files/fwd/${a.filename}` } : a));
    }
    return pub(d);
  });
  registerMockCommand("draft_add_thread_files", async ({ draftId }) => {
    await latency(4, 12);
    const d = drafts.get(String(draftId));
    if (!d) throw notFound();
    if (d.threadId && d.replyToMessageId) {
      const have = new Set(d.attachments.map((a) => a.filename.toLowerCase()));
      for (const f of earlierOf(threadDetail(d.threadId), d.replyToMessageId)) if (!have.has(f.filename.toLowerCase())) d.attachments.push({ ...fwdFile(f), state: "ready", path: `/mock/files/fwd/${f.filename}` });
    }
    d.earlierFiles = null;
    return pub(d);
  });

  registerMockCommand("draft_detach", async ({ draftId, fileId }) => {
    await latency(2, 8);
    const d = drafts.get(String(draftId));
    if (!d) throw notFound();
    d.attachments = d.attachments.filter((a) => a.id !== fileId);
    return pub(d);
  });

  registerMockCommand("draft_discard", async ({ draftId }) => {
    await latency(2, 8);
    const d = drafts.get(String(draftId));
    if (d?.outboxId && outbox.get(d.outboxId)?.state === "sending") throw { code: "conflict", message: "Already sending" };
    drafts.delete(String(draftId));
  });

  const setOut = (o: Out, state: string, error: string | null = null) => {
    o.state = state;
    o.error = error;
    o.updatedAt = nowSec();
    emitMock("outbox:update", { outboxId: o.id, accountId: o.accountId, headerMessageId: o.headerMessageId, state, error });
  };

  registerMockCommand("draft_send", async ({ draftId, options }) => {
    await latency(3, 10);
    if (sendDelayNext) {
      const ms = sendDelayNext;
      sendDelayNext = 0;
      await new Promise((r) => setTimeout(r, ms));
    }
    const d = drafts.get(String(draftId));
    if (!d) throw notFound();
    const opts = (options ?? {}) as { undoWindowSec?: number; archiveThread?: boolean; sendAt?: number; followUpDays?: number; remind?: { at?: number; afterSendSecs?: number; ifNoReply: boolean }; patch?: unknown };
    // The composer's final edits travel with the send (applied before anything is recorded).
    if (opts.patch) applyPatch(d, opts.patch);
    lastSentBody = d.bodyHtml;
    lastSentFiles = d.attachments.map((a) => a.filename);
    if (!d.to.length && !d.cc.length && !d.bcc.length) throw { code: "invalid", message: "Add at least one recipient" };
    const late = d.attachments.find((a) => a.state === "fetching");
    if (late) throw { code: "invalid", message: `“${late.filename}” from the original message hasn’t downloaded yet. Check your connection and try again, or remove it.` };
    const total = d.attachments.reduce((n, a) => n + a.size, 0);
    if (total > 25_000_000) throw { code: "invalid", message: `These attachments total ${Math.ceil(total / 1_000_000)} MB. The limit is 25 MB, so remove some to send.` };
    const bad = [...d.to, ...d.cc, ...d.bcc].find((p) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(p.email));
    if (bad) throw { code: "invalid", message: `“${bad.email}” isn’t a valid address` };
    const win = Math.min(30, Math.max(0, Number(opts.undoWindowSec ?? settingsMock.value("undoSendSeconds"))));
    const id = `out-${++seq}`;
    // M4 (SND-2): sendAt → "scheduled" until then.
    const later = opts.sendAt != null && opts.sendAt > nowSec();
    const o: Out = { id, draftId: d.draftId, accountId: d.accountId, headerMessageId: d.headerMessageId, subject: d.subject, to: d.to, state: later ? "scheduled" : "held", sendAt: later ? Number(opts.sendAt) : null, scheduledFor: later ? Number(opts.sendAt) : null, createdAt: nowSec(), updatedAt: nowSec(), error: null, interrupted: false, attempts: 0, threadId: d.threadId, followUpDays: opts.followUpDays ?? null, remind: opts.remind ?? (opts.followUpDays ? { afterSendSecs: opts.followUpDays * 86400, ifNoReply: true } : null) };
    // Same rule as the backend (send.rs remind_from_options): an absolute reminder must be after the send time.
    if (o.remind?.at != null && o.remind.at <= (later ? Number(opts.sendAt) : nowSec())) throw { code: "invalid", message: "the reminder must be after the send time" };
    const releaseAt = later ? Number(opts.sendAt) : nowSec() + win;
    d.outboxId = id;
    outbox.set(id, o);
    setTimeout(() => setOut(o, o.state), 0);
    arm(o, d, (releaseAt - nowSec()) * 1000);
    return { outboxId: id, releaseAt, archiveThreadId: opts.archiveThread && d.threadId ? d.threadId : null };
  });

  /** Release `o` after `ms`: queued → sending → sent (or failed). */
  const arm = (o: Out, d: Draft, ms: number) => {
    clearTimeout(o.timer);
    o.timer = setTimeout(() => {
      setOut(o, "queued");
      setTimeout(() => setOut(o, "sending"), 120);
      setTimeout(() => {
        if (SEND_FAIL || failNext) {
          failNext = false;
          d.outboxId = null;
          setOut(o, "failed", "SendDraftTask: The server rejected the message (550 5.7.1 sender not allowed)");
          return;
        }
        if (partialNext) {
          partialNext = false;
          setOut(o, "failed", "send-partially-failed: 1 of 2 recipients rejected (550 mailbox unavailable)");
          return;
        }
        if (unknownNext) {
          unknownNext = false;
          setOut(o, "confirm-pending");
          setTimeout(() => setOut(o, "unknown"), 1500);
          return;
        }
        drafts.delete(d.draftId);
        const th = d.threadId ? byId.get(d.threadId) : undefined;
        if (th) {
          th.senders.push(me(accounts.find((a) => a.id === th.row.accountId)!));
          th.row.messageCount++;
          th.row.lastMessageAt = nowSec();
          th.row.snippet = d.bodyHtml.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 140);
          th.inSent = true;
          details.delete(th.row.id);
          threads = [th, ...threads.filter((x) => x !== th)];
        }
        invalidate();
        setOut(o, "confirm-pending");
        setTimeout(() => {
          setOut(o, "sent");
          emitChanged({ accountId: d.accountId, classes: ["Thread", "Message"], threadIds: th ? [th.row.id] : [], messageIds: [] });
          // SNZ-5: the reminder starts at the confirmed send (R13), on the sent copy's thread.
          const r = o.remind;
          if (r && th) {
            const due = r.afterSendSecs != null ? nowSec() + r.afterSendSecs : (r.at ?? 0);
            if (due > nowSec()) mockFollowUps.start?.({ accountId: d.accountId, threadId: th.row.id, due, subject: th.row.subject, cancelOnReply: r.ifNoReply, sentAt: nowSec(), recipients: d.to });
            else emitMock("outbox:notice", { outboxId: o.id, accountId: d.accountId, kind: "remind-skipped", subject: d.subject, at: due });
          }
        }, 300);
      }, 600 + Math.random() * 500);
    }, Math.max(0, ms));
  };

  // M4 (SND-3/5): send now / reschedule, and a simulated late send (?latesend=1 or
  // __peregrineMock.lateSend()): a scheduled send "found" 3 h overdue, held, outbox:late.
  registerMockCommand("outbox_send_now", async ({ outboxId }) => {
    await latency(2, 6);
    const o = outbox.get(String(outboxId));
    const d = o && drafts.get(o.draftId);
    if (!o || !d) throw { code: "not-found", message: "That send no longer exists" };
    if (o.state !== "scheduled" && o.state !== "held") throw { code: "conflict", message: "Already on its way" };
    (o as Out & { needsConfirmation?: boolean }).needsConfirmation = false;
    o.sendAt = null;
    o.scheduledFor = null; // like outbox_clear_scheduled_for: answered, it goes now
    arm(o, d, 0);
    return { ...o, timer: undefined };
  });
  registerMockCommand("outbox_reschedule", async ({ outboxId, sendAt }) => {
    await latency(2, 6);
    const o = outbox.get(String(outboxId));
    const d = o && drafts.get(o.draftId);
    if (!o || !d) throw { code: "not-found", message: "That send no longer exists" };
    if (o.state !== "scheduled" && o.state !== "held") throw { code: "conflict", message: "Already on its way" };
    const at = Number(sendAt);
    if (!(at > nowSec())) throw { code: "invalid", message: "Pick a time in the future" };
    (o as Out & { needsConfirmation?: boolean; lateSendAt?: number | null }).needsConfirmation = false;
    (o as Out & { lateSendAt?: number | null }).lateSendAt = null;
    o.sendAt = at;
    o.scheduledFor = at;
    setOut(o, "scheduled");
    arm(o, d, (at - nowSec()) * 1000);
    return { ...o, timer: undefined };
  });
  const lateSend = (emit = true) => {
    const acc = accounts[0];
    if (!acc) return null;
    const ident = defaultIdent();
    const draftId = `draft-late-${++seq}`;
    const d: Draft = {
      draftId, accountId: acc.id, headerMessageId: `<${draftId}@mock>`, kind: "new", from: ident,
      to: [{ name: "Priya Natarajan", email: "priya.n@larkhill.co" }], cc: [], bcc: [],
      subject: "Board pack — final numbers", bodyHtml: "<p>Hi Priya, attached are the final numbers for Thursday.</p>",
      attachments: [], replyToMessageId: null, threadId: null, fromReason: { kind: "defaultIdentity" }, fromWarning: null,
      fromPinned: false, saveError: null, outboxId: null, updatedAt: nowSec(), threadEmail: null, threadReason: null,
    };
    drafts.set(draftId, d);
    const due = nowSec() - 3 * 3600;
    const o = { id: `out-${++seq}`, draftId, accountId: acc.id, headerMessageId: d.headerMessageId, subject: d.subject, to: d.to, state: "scheduled", sendAt: null, scheduledFor: due, createdAt: due - 86400, updatedAt: nowSec(), error: null, interrupted: false, attempts: 0, threadId: null, needsConfirmation: true, lateSendAt: due } as Out;
    d.outboxId = o.id;
    outbox.set(o.id, o);
    if (emit) emitMock("outbox:late", { outboxId: o.id, accountId: acc.id, sendAt: due, lateBySec: 3 * 3600 });
    return o.id;
  };
  if (params.get("latesend") === "1") setTimeout(lateSend, 1500);
  // Cold launch: the backend holds the late send (and emits outbox:late) before the UI listens.
  if (params.get("latesend") === "cold") lateSend(false);

  registerMockCommand("send_undo", async ({ outboxId }) => {
    await latency(2, 8);
    const o = outbox.get(String(outboxId));
    if (!o) throw { code: "not-found", message: "Nothing to undo" };
    if (o.state === "sending" || o.state === "confirm-pending" || o.state === "sent") throw { code: "conflict", message: "Already on its way — too late to undo" };
    if (undoTooLateNext) {
      undoTooLateNext = false;
      throw { code: "conflict", message: "Already on its way — too late to undo" };
    }
    clearTimeout(o.timer);
    const attempted = o.state === "failed" || o.state === "unknown";
    // SND-3: a scheduled send (or a late hold) gives back its time and follow-up.
    const scheduledFor = o.state === "scheduled" ? (o.sendAt ?? o.lateSendAt ?? null) : null;
    const followUpDays = o.followUpDays ?? null;
    const remind = o.remind ?? null;
    setOut(o, "cancelled");
    outbox.delete(o.id);
    const d = drafts.get(o.draftId);
    if (!d) throw notFound();
    d.outboxId = null;
    // A re-edited failed / unknown send gets a fresh Message-ID (the old copy may still land in Sent).
    if (attempted) d.headerMessageId = `<${crypto.randomUUID()}@mock>`;
    return { ...pub(d), ...(scheduledFor != null ? { scheduledFor } : {}), ...(followUpDays != null ? { followUpDays } : {}), ...(remind ? { remind } : {}) };
  });

  registerMockCommand("outbox_retry", async ({ outboxId, confirmDuplicate }) => {
    await latency(2, 6);
    const o = outbox.get(String(outboxId));
    const d = o && drafts.get(o.draftId);
    if (!o || !d) throw { code: "not-found", message: "That send no longer exists" };
    if (o.state !== "failed" && o.state !== "unknown") throw { code: "conflict", message: `can't retry a ${o.state} send` };
    const dup = o.state === "unknown" || (o.error ?? "").startsWith("send-partially-failed");
    if (dup && !confirmDuplicate) throw { code: "conflict", message: "this message may already have been delivered: confirm sending it again" };
    o.attempts++;
    d.outboxId = o.id;
    o.scheduledFor = null;
    setOut(o, "queued");
    arm(o, d, 0);
    return { ...o, timer: undefined };
  });

  registerMockCommand("outbox_list", async () => {
    await latency(1, 4);
    return [...outbox.values()].map(({ timer: _t, threadId: _th, ...o }) => ({ ...o, scheduledFor: o.scheduledFor ?? null }));
  });

  // Contacts: everyone in the generated mail, plus a few colleagues at larkhill.co.
  let contacts: { p: Participant; key: string; n: number }[] | null = null;
  const contactIndex = () => {
    if (contacts) return contacts;
    const m = new Map<string, { p: Participant; key: string; n: number }>();
    const mine = new Set(accounts.map((a) => a.email));
    const add = (p: Participant) => {
      if (mine.has(p.email) || /noreply|no-reply|alerts@|digest@|receipts@|builds@|itinerary@|letters@|hello@/.test(p.email)) return;
      const c = m.get(p.email);
      if (c) c.n++;
      else m.set(p.email, { p, key: `${(p.name ?? "").toLowerCase()} ${p.email.toLowerCase()}`, n: 1 });
    };
    for (const t of threads) for (const p of t.row.participants) add(p);
    for (const [n, e] of [["Priya Natarajan", "priya.n@larkhill.co"], ["Oskar Lindqvist", "oskar@larkhill.co"], ["Hana Mensah", "hana.mensah@larkhill.co"]]) add({ name: n, email: e });
    for (const m of MIRA) add(m.p); // one person, three addresses with distinct recency
    contacts = [...m.values()].sort((a, b) => b.n - a.n);
    return contacts;
  };
  registerMockCommand("contacts_search", async ({ query, limit }) => {
    await latency(1, 4);
    const slow = numParam("contactsdelay", 0);
    if (slow > 0) await new Promise((r) => setTimeout(r, slow));
    const q = String(query ?? "").trim().toLowerCase();
    if (!q) return [];
    const words = q.split(/\s+/);
    const out: ContactSuggestion[] = [];
    const max = Math.min(50, Number(limit ?? 8));
    const now = Math.floor(Date.now() / 1000);
    for (const c of contactIndex()) {
      const ok = words.every((w) => {
        const i = c.key.indexOf(w);
        return i === 0 || (i > 0 && /[\s.@]/.test(c.key[i - 1]));
      });
      if (ok) out.push({ ...c.p, recency: mockRecency(c.p.email, c.n, now) });
      if (out.length >= max * 6) break; // a pool, re-ranked like the core
    }
    return rankMock(out, q, now).slice(0, max);
  });

  const mock = typeof window === "undefined" ? undefined : (window as unknown as { __peregrineMock?: Record<string, unknown> }).__peregrineMock;
  if (mock) {
    mock.failNextSend = () => (failNext = true);
    // e2e: fail one send for good now (e.g. after its undo window), as the engine would report it.
    mock.failSend = (outboxId: string) => {
      const o = outbox.get(String(outboxId));
      if (!o || o.state === "sent" || o.state === "cancelled") return false;
      clearTimeout(o.timer);
      const d = drafts.get(o.draftId);
      if (d) d.outboxId = null;
      setOut(o, "failed", "SendDraftTask: The server rejected the message (550 5.7.1 sender not allowed)");
      return true;
    };
    // e2e: the outbox as outbox_list reports it.
    mock.outbox = () => [...outbox.values()].map((o) => ({ id: o.id, state: o.state, threadId: o.threadId, scheduledFor: o.scheduledFor ?? null }));
    mock.unknownNextSend = () => (unknownNext = true);
    mock.delayNextSend = (ms: number) => (sendDelayNext = Number(ms) || 0);
    mock.tooLateNextUndo = () => (undoTooLateNext = true);
    mock.partialNextSend = () => (partialNext = true);
    mock.failNextUpdate = () => (failUpdate = true);
    mock.lateSend = lateSend;
  }
}

// ── M5: AI mock (src/features/ai/mockAi.ts; knobs ?ai=configured|key, ?aierror=<code>, ?aifail=0) ──
installAiMock({
  register: registerMockCommand,
  emit: emitMock,
  threadDetail: (id) => threadDetail(id),
  accounts: () => accounts,
  rows: () => threads.map((t) => t.row),
  params,
  chips: (aiLog) =>
    installChipsMock(
      {
        register: registerMockCommand,
        emit: emitMock,
        threadDetail: (id) => threadDetail(id),
        reply: (id) => void reply(id),
        mine: () => accounts.map((a) => a.email),
        ownerFirst: () => (accounts[0]?.displayName ?? "Me").split(/\s+/)[0],
        fixtureOf: chipFixtureOf,
        fixturesOn: CHIP_FIXTURE_THREADS,
        params,
      },
      aiLog,
    ),
});
// Automatic AI (AI-8, SPL-6; src/features/ai/mockAuto.ts): off until switched on in Settings → AI.
installAutoMock({ register: registerMockCommand, rows: () => threads.map((t) => t.row), byId: (id) => byId.get(id)?.row });

// ── M6: settings (src/features/settings/mockSettings.ts; ?settingswarn=1, ?gmailsig=disabled|offline|refused) ──
installSettingsMock({
  register: registerMockCommand,
  latency,
  accountEmails: () => accounts.map((a) => a.email),
  accounts: () => accounts,
  emit: emitMock,
  params,
});
// ACC-7: a new offline window restarts every engine (starting → syncing → up to date).
{
  const inner = commands.get("settings_set");
  if (inner)
    registerMockCommand("settings_set", async (args) => {
      const before = args.key === "sync.bodyWindowDays" ? settingsMock.value("sync.bodyWindowDays") : undefined;
      const out = await inner(args);
      if (args.key === "sync.bodyWindowDays" && out !== before) {
        for (const a of accounts.filter((x) => x.state !== "needs-auth")) {
          setAccountState(a.id, "starting");
          setTimeout(() => setAccountState(a.id, "syncing", null, 0.5), 400);
          setTimeout(() => setAccountState(a.id, "idle"), 1600);
        }
      }
      return out;
    });
}

// ── M3: search (src/features/search/mockSearch.ts): search_threads honours the SRC-2 operators ──
installSearchMock({ register: registerMockCommand, threads: () => threads, mailboxes: () => mailboxes, accounts: () => accounts, matches, latency, rowOf, emit: emitMock, params });

// ── M4: snooze, follow-up, split inbox (src/features/snooze/mockWorkflow.ts; ?snoozefast=1, ?splits=0) ──
{
  const wf = installWorkflowMock({
    register: registerMockCommand,
    emit: emitMock,
    emitChanged,
    threads: () => threads,
    byId: (id) => byId.get(id),
    moveToTop: (t) => {
      threads = [t as MockThread, ...threads.filter((x) => x !== t)];
    },
    invalidate,
    accounts: () => accounts,
    mailboxes: () => mailboxes,
    setSplitOf: (f) => {
      mockSplitOf = f;
    },
    setSnoozed: (f) => {
      mockSnoozed = f;
    },
    latency,
    params,
  });
  const mock = typeof window === "undefined" ? undefined : (window as unknown as { __peregrineMock?: Record<string, unknown> }).__peregrineMock;
  if (mock) {
    mock.wakeSnoozes = wf.wakeSnoozes;
    mock.fireFollowUps = wf.fireFollowUps;
    mock.followUps = wf.followUps;
  }
  mockFollowUps.start = wf.startFollowUp;
  // Automatic AI settings change what the mock "classifier" and "summariser" return.
  const inner = commands.get("settings_set");
  if (inner)
    registerMockCommand("settings_set", async (args) => {
      const out = await inner(args);
      const key = String(args.key ?? "");
      if (key === "ai.categories" || key === "ai.auto.categorize") {
        wf.refreshSplits();
        setTimeout(() => emitMock("ai:auto", { kind: "category", threadIds: [] }), 300);
      }
      if (key === "ai.auto.summaries")
        setTimeout(() => emitMock("ai:auto", { kind: "summary", threadIds: threads.slice(0, 200).map((t) => t.row.id) }), 300);
      return out;
    });
}

// ── M4 backend extras (src-tauri/src/snooze): read-side commands the workflow mock doesn't cover ──
// snooze_returned_list (badges after a reload), follow_ups_list / follow_up_cancel. Kept minimal:
// the mock keeps no follow-up rows and no persisted returned list.
registerMockCommand("snooze_returned_list", async () => []);
registerMockCommand("app_quit", async () => null);

// ── Reading (src/features/thread/mockReading.ts): READ-3/4/6, ACT-6, CMP-11 ──
installReadingMock({ register: registerMockCommand, emit: emitMock, threadDetail, latency, accountEmails: () => accounts.map((a) => a.email), draftFile: (d, a) => draftFileLookup?.(d, a) });

// ── Activity counts (src/features/delight/mockDelight.ts; ?activity=week seeds a week) ──
const delightMock = installDelightMock({
  register: registerMockCommand,
  inbox: () => {
    const inbox = threadsFor({ kind: "role", role: "inbox" });
    const cut = nowSec() - 7 * 86400;
    return { inbox: inbox.length, backlog: inbox.filter((t) => t.row.lastMessageAt < cut).length };
  },
  params,
});

// ── Insights (src/features/insights/mockInsights.ts; ?insights=rich | empty) ──
installInsightsMock({
  register: registerMockCommand,
  ledger: delightMock,
  params,
  inbox: () => ({ inbox: threadsFor({ kind: "role", role: "inbox" }).length, backlog: 0 }),
});

// ── Focus mode and Think later (src/features/focus/mockFocus.ts; ?pile=N parks N at start) ──
const focusMock = installFocusMock({
  register: registerMockCommand,
  emit: emitMock,
  threads: () => threads,
  threadsFor: (v) => threadsFor(v),
  byId: (id) => byId.get(id),
  rowOf: (t) => rowOf(t as MockThread),
  invalidate,
  accounts: () => accounts,
  setParked: (f) => {
    mockParked = f;
  },
  setInPile: (f) => {
    mockInPile = f;
  },
  latency,
  params,
});
{
  const inner = commands.get("snooze_set");
  if (inner)
    registerMockCommand("snooze_set", async (args) => {
      const out = await inner(args);
      focusMock.drop(((args.items as { threadId: string }[] | undefined) ?? []).map((i) => i.threadId));
      return out;
    });
  // Remind me takes a conversation off the Think later pile too; Z puts it back (remind.rs).
  const set = commands.get("remind_set");
  if (set)
    registerMockCommand("remind_set", async (args) => {
      const out = (await set(args)) as Record<string, unknown>;
      const unpiled = focusMock.drop(((args.items as { threadId: string }[] | undefined) ?? []).map((i) => i.threadId));
      return { ...out, unpiled };
    });
  const restore = commands.get("remind_restore");
  if (restore)
    registerMockCommand("remind_restore", async (args) => {
      const out = await restore(args);
      focusMock.repark((args.unpiled as ThinkLaterEntry[] | undefined) ?? []);
      return out;
    });
}

// ── Bulk selection (ACT-4 select all) + engine:sync-state (src/features/sync/mock.ts) ──
installSyncMock({
  register: registerMockCommand,
  emit: emitMock,
  invoke: (cmd, args) => mockBackend.invoke(cmd, args),
  // Listen without starting the simulation (that starts with the app's first subscription).
  listen: async (event, cb) => {
    const set = listeners.get(event) ?? new Set<Listener>();
    set.add(cb);
    listeners.set(event, set);
    return () => void set.delete(cb);
  },
  threadsFor,
  rowOf,
  latency,
});
