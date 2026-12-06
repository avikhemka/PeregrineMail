// Browser mock for answer chips (docs/answer-chips.md §12.2, §13 "Mock"), installed by
// src/lib/mock.ts. Five fixture conversations sit on top of the first account's Inbox, each with
// a stored summary and chip set, so the card and its chips are there when one opens:
//   1 PO approval          prepared •, a question ? (top suggestion prepared), a hand-off →, hold
//   2 Invoice, new bank     risk line, "Verify by phone first" first; its draft gets one high
//                           `contradicted` flag with a fix
//   3 Monthly report, Cc    quiet ("No reply needed")
//   4 Group thread, 3 asks  "Answer all 3" ▸ (the answer-each sheet) and single-ask chips
//   5 Scheduling            "Confirm Tue 3 pm", "Propose another time" (a `time` question)
//
// Knobs: ?chips=1 the fixtures (also on in plain `pnpm dev`, without ?threads=)
//        ?chips=slow     chips and drafts start 2 s late
//        ?chips=offline  nothing cached for fixture 1, requests fail with `network`, and
//                        ai_reply_local offers two chips from "your earlier replies"
//        ?chips=stale    a new message lands on fixture 1 one second after it first opens
//        ?chips=error    the chips call fails (provider-error); fixture 1 has nothing cached
//        ?chips=lite     fixture 1 carries lite chips (no •, no why-line)
//        ?chips=loading  fixture 1 has no summary or chips; after ⇧S the chips land in 1.5 s
//        ?chips=stream   fixture 1 has no chips stored; after ⇧S they paint one by one, as the
//                        backend paints them (no hand-off early; an approve waits for a hold)
// Drafts stream one word every 30 ms, deterministically, then `ai:verify` (local, then final).
// Console / e2e: __peregrineMock.chipLog lists every chips command the UI sent
// ({command, threadId?, chipId?, kind?}); `ai_chips_request` / `ai_reply_draft` also go to aiLog.

import type {
  AiAsk,
  AiCachedSummary,
  AiChip,
  AiChipPerson,
  AiChipSet,
  AiChipsSettings,
  AiFlag,
  AiPreparedDraft,
  AiReplyDraftArgs,
  AiReplyMemoryStatus,
  AiReplyStarted,
  AiSourceRef,
  AiStarted,
  AiVerify,
  Participant,
  ThreadDetail,
} from "../../lib/api";

// ── fixture people (fictional) ─────────────────────────────────────────

const P = {
  ravi: { name: "Ravi Sharma", email: "ravi@himalagro.example" },
  kiran: { name: "Kiran Joshi", email: "accounts@himal-agro.example" },
  leo: { name: "Leo Brennan", email: "leo@brightmoor.com" },
} satisfies Record<string, Participant>;
/** Colleagues: on the owner's own domain (filled in by `installChipsMock`). */
const colleague = (first: string, last: string, domain: string): Participant => ({ name: `${first} ${last}`, email: `${first.toLowerCase()}@${domain}` });

export type ChipFixtureKey = "po" | "invoice" | "report" | "group" | "meeting";
export const CHIP_FIXTURE_KEYS: ChipFixtureKey[] = ["po", "invoice", "report", "group", "meeting"];

export interface ChipFixtureMessage {
  from: Participant | "me";
  to: (Participant | "me")[];
  cc: (Participant | "me")[];
  html: string;
}
export interface ChipFixture {
  key: ChipFixtureKey;
  subject: string;
  messages: ChipFixtureMessage[];
}

/** The fixture conversations, newest message last. `domain` is the owner's (colleagues). */
export function chipFixtures(domain: string): ChipFixture[] {
  const sita = colleague("Sita", "Rai", domain);
  const anil = colleague("Anil", "Gurung", domain);
  const maya = colleague("Maya", "Shah", domain);
  const amit = colleague("Amit", "Kumar", domain);
  const priya = colleague("Priya", "Iyer", domain);
  const team = { name: "Sales team", email: `sales@${domain}` };
  const filler = [
    "Thanks, all. The venue confirmed the room for the year-end evening.",
    "Adding the draft agenda here so we can comment in one place.",
    "The budget line for the evening is approved on our side.",
    "I'll book the transport once we know the numbers.",
    "Updated the slides with the Q4 figures; links in the shared folder.",
    "Reminder that the office closes early on the 24th.",
    "Catering asked for dietary needs by next Wednesday.",
    "The auditors want the stock count signed off before the review.",
    "Looping in Amit for the logistics side.",
    "Draft agenda v2 attached; only the order changed.",
    "We can keep the review short if the numbers are in early.",
  ];
  const groupPeople = [maya, amit, priya, sita];
  const group: ChipFixtureMessage[] = filler.map((t, i) => ({ from: i % 4 === 3 ? "me" : groupPeople[i % 4], to: [team], cc: ["me"], html: `<p>${t}</p>` }));
  group.push(
    { from: priya, to: ["me"], cc: [maya, amit], html: "<p>Sam, can you approve invoice INV-221 (₹1.2L) for the venue deposit?</p><p>Priya</p>" },
    { from: maya, to: ["me"], cc: [priya, amit], html: "<p>Also: will you join the Tuesday 3 pm review? We need one of you there.</p><p>Maya</p>" },
    { from: amit, to: ["me"], cc: [priya, maya], html: "<p>And how many from your side for dinner? I'm booking tables tomorrow.</p><p>Amit</p>" },
  );
  return [
    {
      key: "po",
      subject: "PO-4471: Q4 fertiliser order",
      messages: [
        { from: P.ravi, to: ["me"], cc: [sita], html: "<p>Dear Sam,</p><p>Please find the revised quotation for urea, 3 lots, attached. Could you approve PO-4471 for ₹4,82,000 so we can dispatch this week? Please also confirm the delivery date that suits you.</p><p>Regards,<br>Ravi</p>" },
        { from: sita, to: ["me"], cc: [P.ravi], html: "<p>Sam, I have checked the rates against the October quote; they match. In October we capped Himal Agro at ₹4.5L; I would keep it at ₹4.2L this quarter.</p><p>Sita</p>" },
        { from: P.ravi, to: ["me"], cc: [sita], html: "<p>Gentle reminder on PO-4471: we are holding the three lots for you.</p><p>Ravi</p>" },
      ],
    },
    {
      key: "invoice",
      subject: "Invoice INV-221: updated bank details",
      messages: [
        { from: P.kiran, to: ["me"], cc: [], html: "<p>Dear Sam,</p><p>Please find invoice INV-221 for ₹1,48,000 attached. Note that our bank details have changed: please pay to the new account 0012 3456 7890 (IFSC NEWB0001234). Kindly process it today.</p><p>Kiran Joshi<br>Accounts, Himal Agro</p>" },
      ],
    },
    {
      key: "report",
      subject: "November sales report",
      messages: [{ from: anil, to: [team], cc: ["me"], html: "<p>Hi team,</p><p>The November sales report is attached. Totals are up 6% on October. FYI only, nothing needed.</p><p>Anil</p>" }],
    },
    { key: "group", subject: "Year-end plans", messages: group },
    {
      key: "meeting",
      subject: "Contract review",
      messages: [{ from: P.leo, to: ["me"], cc: [], html: "<p>Hi Sam,</p><p>Could we do the contract review on Tuesday at 3 pm? 45 minutes should do.</p><p>Leo</p>" }],
    },
  ];
}

// ── canned summaries ─────────────────────────────────────────────────────

const SUMMARIES: Record<ChipFixtureKey, { text: string; action: AiCachedSummary["action"] }> = {
  po: {
    text: "Ravi (Himal Agro) needs your approval for the Q4 fertiliser PO-4471 (₹4,82,000); Sita has checked the rates.\n- Sita would cap it at ₹4.2L; October's cap was ₹4.5L.\n- Ravi is holding three lots and asks for a delivery date.",
    action: { action: "yes", detail: "Ravi asks you to approve PO-4471" },
  },
  invoice: {
    text: "Kiran sends invoice INV-221 (₹1,48,000) and asks you to pay it today to a new bank account.\n- The sender address is himal-agro.example, not Himal Agro's usual himalagro.example.",
    action: { action: "yes", detail: "Kiran asks you to pay INV-221 to new bank details" },
  },
  report: {
    text: "Anil shares the November sales report with the team; totals are up 6% on October.\n- You are on Cc; nothing is asked of you.",
    action: { action: "none", detail: "FYI; nothing is asked of you" },
  },
  group: {
    text: "The team is planning the year-end evening and review; three questions are waiting for you.\n- Priya: approve invoice INV-221 (₹1.2L) for the venue deposit.\n- Maya: join the Tuesday 3 pm review.\n- Amit: head count for dinner.",
    action: { action: "yes", detail: "Priya, Maya and Amit each ask you something" },
  },
  meeting: {
    text: "Leo proposes the contract review on Tuesday at 3 pm, for 45 minutes.",
    action: { action: "yes", detail: "Leo asks whether Tuesday 3 pm works" },
  },
};

// ── chip sets ──────────────────────────────────────────────────────────

const person = (p: Participant, external: boolean): AiChipPerson => ({ email: p.email, name: p.name ?? p.email, external });

function verify(state: AiVerify["state"], facts: number, sources: AiSourceRef[], flags: AiFlag[] = [], cost = 0.012): AiVerify {
  return { state, factsChecked: facts, flags, fixed: 0, sources, costUsd: cost };
}
const prepared = (body: string, v: AiVerify, answer: string | null = null): AiPreparedDraft => ({ body, verify: v, answer, model: "claude-opus-5-5", provider: "anthropic", createdAt: Math.floor(Date.now() / 1000) - 120 });

function chip(c: Partial<AiChip> & Pick<AiChip, "id" | "label" | "intent" | "p" | "mode" | "to" | "gist">): AiChip {
  return { cc: [], why: null, answers: [], needs: null, combine: false, risk: "low", prepared: null, draftId: null, ...c };
}

interface FixtureIds {
  ownerFirst: string;
  domain: string;
}

/** The fixture's chip set as stored (before `current` / `quiet` are worked out). */
function fixtureSet(key: ChipFixtureKey, threadId: string, accountId: string, count: number, mode: string, ids: FixtureIds): AiChipSet {
  const sita = colleague("Sita", "Rai", ids.domain);
  const me = ids.ownerFirst;
  const base: AiChipSet = {
    threadId,
    accountId,
    version: `c1:${key}:${count}`,
    source: "full",
    current: true,
    newerMessages: 0,
    quiet: null,
    language: "en",
    asks: [],
    chips: [],
    riskNote: null,
    provider: "anthropic",
    model: "claude-sonnet-5-5",
    createdAt: Math.floor(Date.now() / 1000) - 300,
    costUsd: 0.011,
  };
  const t = (n: number, who: string, snippet: string): AiSourceRef => ({ id: `t${n}`, kind: "thread", label: who, snippet });
  if (key === "po") {
    const src = [t(1, "Ravi, 1 Dec", "Could you approve PO-4471 for ₹4,82,000 …"), t(2, "Sita, 3 Dec", "I would keep it at ₹4.2L this quarter.")];
    const set: AiChipSet = {
      ...base,
      chips: [
        chip({
          id: "po-appr", label: "Approve PO-4471", intent: "approve", p: 0.62, mode: "replyAll", to: [person(P.ravi, true)], cc: [person(sita, false)],
          gist: "Approves ₹4,82,000 and asks for the delivery date", why: "you approved 6 of 7 like this from Ravi", risk: "med",
          prepared: prepared(`Ravi ji,\n\nApproved. Please go ahead with PO-4471 for ₹4,82,000 and let me know the delivery date for the three lots.\n\nRegards,\n${me}`, verify("checked", 2, src)),
        }),
        chip({
          id: "po-cap", label: "Approve, cap at…", intent: "approveIf", p: 0.2, mode: "replyAll", to: [person(P.ravi, true)], cc: [person(sita, false)],
          gist: "Approves with a cap you choose", risk: "med",
          needs: { question: "What cap should the PO have?", kind: "amount", slot: "cap", options: [{ value: "₹4.5L", note: "your October cap for Himal Agro", preparedFor: true }, { value: "₹4.2L", note: "Sita's figure, 3 Dec", preparedFor: false }] },
          prepared: prepared(`Ravi ji,\n\nApproved, with PO-4471 capped at ₹4.5L. Please let me know the delivery date for the three lots.\n\nRegards,\n${me}`, verify("checked", 2, src), "₹4.5L"),
        }),
        chip({ id: "po-sita", label: "Ask Sita to release", intent: "delegate", p: 0.1, mode: "forward", to: [person(sita, false)], gist: "Forwards the PO to Sita to release", why: "Sita handled 14 of these" }),
        chip({ id: "po-hold", label: "Hold, need the GRN", intent: "defer", p: 0.08, mode: "reply", to: [person(P.ravi, true)], gist: "Holds the PO until the goods receipt note arrives" }),
      ],
    };
    if (mode === "lite") {
      set.source = "lite";
      set.chips = set.chips.map((c) => ({ ...c, prepared: null, why: null }));
    }
    return set;
  }
  if (key === "invoice") {
    return {
      ...base,
      riskNote: "Bank details differ from Himal Agro's earlier invoices, and the sender is himal-agro.example, not himalagro.example",
      chips: [
        chip({ id: "inv-verify", label: "Verify by phone first", intent: "verifyFirst", p: 0.7, mode: "reply", to: [person(P.kiran, true)], gist: "Says you will confirm the new details by phone before paying", risk: "high" }),
        chip({ id: "inv-hold", label: "Hold payment, query INV-221", intent: "defer", p: 0.2, mode: "reply", to: [person(P.kiran, true)], gist: "Holds the payment and asks why the account changed", risk: "high" }),
        chip({ id: "inv-sita", label: "Ask Sita to check", intent: "delegate", p: 0.1, mode: "forward", to: [person(sita, false)], gist: "Forwards it to Sita to check with Himal Agro", why: "Sita handled 9 of these" }),
      ],
    };
  }
  if (key === "report") return { ...base, quiet: { why: "You're on Cc and nothing is asked of you", repliedAt: null } };
  if (key === "group") {
    const asks: AiAsk[] = [
      { id: "a1", from: "Priya", quote: "can you approve invoice INV-221 (₹1.2L) for the venue deposit?", kind: "approval", messageId: "t12", due: null, predicted: "o1", options: [{ id: "o1", label: "Approve", stance: "yes" }, { id: "o2", label: "Hold", stance: "defer" }, { id: "o3", label: "Query", stance: "partial" }] },
      { id: "a2", from: "Maya", quote: "will you join the Tuesday 3 pm review?", kind: "meeting", messageId: "t13", due: null, predicted: "o1", options: [{ id: "o1", label: "Join", stance: "yes" }, { id: "o2", label: "Send Amit", stance: "delegate" }, { id: "o3", label: "Decline", stance: "no" }] },
      { id: "a3", from: "Amit", quote: "how many from your side for dinner?", kind: "info", messageId: "t14", due: null, predicted: "o1", options: [{ id: "o1", label: "Give a number", stance: "value" }, { id: "o2", label: "Skip", stance: "no" }] },
    ];
    const everyone = [person(colleague("Priya", "Iyer", ids.domain), false), person(colleague("Maya", "Shah", ids.domain), false), person(colleague("Amit", "Kumar", ids.domain), false)];
    return {
      ...base,
      asks,
      chips: [
        chip({
          id: "grp-all", label: "Answer all 3", intent: "answerAll", p: 0.55, mode: "replyAll", to: [everyone[2]], cc: [everyone[0], everyone[1]], combine: true,
          gist: "Approves the invoice, joins the review and gives a head count", answers: asks.map((a) => ({ ask: a.id, option: a.predicted })),
          needs: { question: "How many from your side for dinner?", kind: "text", slot: "head count", options: [{ value: "4", note: "your number last year, Dec 2025", preparedFor: false }] },
        }),
        chip({ id: "grp-inv", label: "Approve invoice only", intent: "approve", p: 0.25, mode: "replyAll", to: [everyone[0]], cc: [everyone[1], everyone[2]], gist: "Approves INV-221 and leaves the rest for later", answers: [{ ask: "a1", option: "o1" }], risk: "med" }),
        chip({ id: "grp-sita", label: "Ask Sita to handle", intent: "delegate", p: 0.1, mode: "forward", to: [person(sita, false)], gist: "Forwards the three questions to Sita" }),
      ],
    };
  }
  return {
    ...base,
    chips: [
      chip({ id: "mt-yes", label: "Confirm Tue 3 pm", intent: "confirm", p: 0.6, mode: "reply", to: [person(P.leo, true)], gist: "Confirms Tuesday at 3 pm", why: "you accepted 4 of 5 of Leo's times", prepared: prepared(`Hi Leo,\n\nTuesday at 3 pm works for me. See you then.\n\n${me}`, verify("checked", 1, [t(1, "Leo, 2 Dec", "Could we do the contract review on Tuesday at 3 pm?")])) }),
      chip({ id: "mt-other", label: "Propose another time", intent: "proposeTime", p: 0.25, mode: "reply", to: [person(P.leo, true)], gist: "Suggests a different time", needs: { question: "What time should I propose?", kind: "time", slot: "time", options: [{ value: "Wed 11 am", note: "a slot you offered Leo, Nov", preparedFor: false }] } }),
      chip({ id: "mt-no", label: "Decline this week", intent: "decline", p: 0.1, mode: "reply", to: [person(P.leo, true)], gist: "Says this week is full and asks for next week" }),
    ],
  };
}

/** A generic set for any other conversation (pnpm dev with chips on), from its sender. */
function genericSet(d: ThreadDetail, count: number, ownerFirst: string, mine: (e: string) => boolean): AiChipSet | null {
  const last = [...d.messages].reverse().find((m) => !m.draft && !m.from.some((p) => mine(p.email)));
  if (!last) return null;
  const who = last.from[0];
  const first = (who.name ?? who.email).split(/\s+/)[0];
  const to = [person(who, true)];
  return {
    threadId: d.id, accountId: d.accountId, version: `c1:gen:${count}`, source: "full", current: true, newerMessages: 0, quiet: null, language: "en", asks: [],
    chips: [
      chip({ id: "gen-yes", label: `Confirm with ${first}`.slice(0, 32), intent: "confirm", p: 0.5, mode: "reply", to, gist: `Confirms the plan and thanks ${first}`, prepared: prepared(`Hi ${first},\n\nThat works for me; let's go ahead as planned.\n\n${ownerFirst}`, verify("checked", 0, [])) }),
      chip({ id: "gen-ask", label: `Ask ${first} for details`.slice(0, 32), intent: "ask", p: 0.3, mode: "reply", to, gist: "Asks for the details before deciding" }),
      chip({ id: "gen-later", label: "Decline for now", intent: "decline", p: 0.2, mode: "reply", to, gist: "Says not now and suggests later" }),
    ],
    riskNote: null, provider: "anthropic", model: "claude-sonnet-5-5", createdAt: Math.floor(Date.now() / 1000), costUsd: 0.01,
  };
}

// ── drafts the mock writes ─────────────────────────────────────────────

/** The body a draft request streams (clean text: no citation markers), and its final flags. */
export function mockDraftText(key: ChipFixtureKey | "gen", chipId: string, a: Pick<AiReplyDraftArgs, "answer" | "answers" | "skipAsks">, set: AiChipSet | null, ownerFirst: string, senderFirst = "there"): { text: string; flags: AiFlag[]; facts: number } {
  const answer = a.answer ? (a.answer.value.trim() || null) : undefined;
  const ph = (slot: string, v: string | null | undefined) => v ?? `[${slot}]`;
  if (key === "po") {
    if (chipId === "po-cap") return { text: `Ravi ji,\n\nApproved, with PO-4471 capped at ${ph("cap", answer)}. Please share the delivery date for the three lots: [delivery date].\n\nRegards,\n${ownerFirst}`, flags: [], facts: 2 };
    if (chipId === "po-sita") return { text: `Sita,\n\nPlease release PO-4471 for Himal Agro; the rates match the October quote.\n\nThanks,\n${ownerFirst}`, flags: [], facts: 1 };
    if (chipId === "po-hold") return { text: `Ravi ji,\n\nPlease hold PO-4471 for now: I need the goods receipt note for the last lot first.\n\nRegards,\n${ownerFirst}`, flags: [], facts: 1 };
    return { text: `Ravi ji,\n\nApproved. Please go ahead with PO-4471 for ₹4,82,000 and let me know the delivery date for the three lots.\n\nRegards,\n${ownerFirst}`, flags: [], facts: 2 };
  }
  if (key === "invoice") {
    if (chipId === "inv-verify") {
      const text = `Dear Kiran,\n\nBefore we pay invoice INV-221 for ₹1,84,000, I will call Himal Agro on the number we have on file to confirm the new bank details.\n\nRegards,\n${ownerFirst}`;
      const at = text.indexOf("₹1,84,000");
      return { text, facts: 2, flags: [{ id: "f1", kind: "contradicted", severity: "high", text: "₹1,84,000", start: at, fix: "₹1,48,000", note: "Thread says ₹1,48,000 (Kiran, 1 Dec)", source: "t1" }] };
    }
    if (chipId === "inv-sita") return { text: `Sita,\n\nPlease check INV-221 with Himal Agro by phone before anything is paid: the bank details changed.\n\nThanks,\n${ownerFirst}`, flags: [], facts: 1 };
    return { text: `Dear Kiran,\n\nWe are holding INV-221 until we can confirm why the bank account changed. Please call me.\n\nRegards,\n${ownerFirst}`, flags: [], facts: 1 };
  }
  if (key === "group" && set) {
    const answers = new Map((a.answers?.length ? a.answers : (set.chips.find((c) => c.id === chipId)?.answers ?? [])).map((x) => [x.ask, x.option]));
    const skip = new Set(a.skipAsks ?? []);
    const lines = set.asks
      .filter((k) => answers.has(k.id) && !skip.has(k.id))
      .map((k) => {
        const o = k.options.find((x) => x.id === answers.get(k.id));
        const said = o?.stance === "value" ? ph("head count", answer) : (o?.label ?? "");
        return `${k.from}: ${k.quote.replace(/\?$/, "")} — ${said}.`;
      });
    if (chipId === "grp-sita") return { text: `Sita,\n\nCould you handle the three questions below for me?\n\nThanks,\n${ownerFirst}`, flags: [], facts: 0 };
    return { text: `Hi all,\n\n${lines.join("\n")}\n\n${ownerFirst}`, flags: [], facts: lines.length };
  }
  if (key === "meeting") {
    if (chipId === "mt-other") return { text: `Hi Leo,\n\nTuesday is full for me. Could we do ${ph("time", answer)} instead?\n\n${ownerFirst}`, flags: [], facts: 1 };
    if (chipId === "mt-no") return { text: `Hi Leo,\n\nThis week is full, sorry. Could we look at next week instead?\n\n${ownerFirst}`, flags: [], facts: 0 };
    return { text: `Hi Leo,\n\nTuesday at 3 pm works for me. See you then.\n\n${ownerFirst}`, flags: [], facts: 1 };
  }
  if (chipId === "gen-ask") return { text: `Hi ${senderFirst},\n\nBefore I decide, could you send me the details?\n\n${ownerFirst}`, flags: [], facts: 0 };
  if (chipId === "gen-later") return { text: `Hi ${senderFirst},\n\nNot this time, I'm afraid. Could we come back to it next month?\n\n${ownerFirst}`, flags: [], facts: 0 };
  return { text: `Hi ${senderFirst},\n\nThat works for me; let's go ahead as planned.\n\n${ownerFirst}`, flags: [], facts: 0 };
}

/** Placeholders ("[delivery date]") in a clean body, as info flags. */
export function placeholderFlags(text: string): AiFlag[] {
  const out: AiFlag[] = [];
  const re = /\[[^[\]\n]{1,40}\]/g;
  for (let m = re.exec(text); m; m = re.exec(text)) out.push({ id: `ph${m.index}`, kind: "placeholder", severity: "info", text: m[0], start: m.index, fix: null, note: "Fill this in", source: null });
  return out;
}

// ── the mock engine ────────────────────────────────────────────────────

interface Deps {
  register: (cmd: string, h: (args: Record<string, unknown>) => unknown) => void;
  emit: <T>(event: string, payload: T) => void;
  threadDetail: (id: string) => ThreadDetail;
  /** A new message lands on the thread (mock.ts `reply`). */
  reply: (id: string) => void;
  /** The owner's addresses. */
  mine: () => string[];
  ownerFirst: () => string;
  /** The fixture key of a thread id, if it is one. */
  fixtureOf: (threadId: string) => ChipFixtureKey | null;
  /** Fixture thread ids on (the five conversations exist). */
  fixturesOn: boolean;
  params: URLSearchParams;
}

export interface ChipsMock {
  /** The set `ai_thread_extras` returns (null: none stored). */
  setFor(threadId: string): AiChipSet | null;
  /** A fixture's canned summary (null: not a fixture, or none in this mode). */
  summaryFor(threadId: string, provider: AiCachedSummary["provider"]): AiCachedSummary | null;
  /** ai_cancel for a chips request id (true: it was one). */
  cancel(requestId: string): boolean;
  settings: AiChipsSettings;
  /** For ai_status's account switches. */
  setAccountGate(fn: (accountId: string) => boolean): void;
  setKeyGate(fn: () => boolean): void;
  log(e: { action: string; threadId?: string }): void;
}

export function installChipsMock(d: Deps, aiLog: { action: string; threadId?: string }[]): ChipsMock {
  const { register, emit, params } = d;
  const mode = params.get("chips") ?? "";
  const on = d.fixturesOn || params.has("chips");
  const settings: AiChipsSettings = { enabled: on, prepare: true, auto: false, autoPerDay: 10, learn: true };
  const stored = new Map<string, AiChipSet & { __count: number }>();
  const chipLog: { command: string; threadId?: string; chipId?: string; kind?: string; draftId?: string | null }[] = [];
  const running = new Map<string, { timers: ReturnType<typeof setTimeout>[]; done: boolean; joined: boolean }>();
  /** The running chips call per thread (joins), and the set painted so far while it streams. */
  const byThread = new Map<string, string>();
  const provisional = new Map<string, AiChipSet>();
  let seq = 0;
  let accountOn: (id: string) => boolean = () => true;
  let keyOn: () => boolean = () => true;
  let staleArmed = mode === "stale";
  const lessons = { avoided: [{ id: 1, phrase: "I hope this email finds you well" }, { id: 2, phrase: "Kindly" }], proposedNotes: [{ id: 3, note: "Drops the opening pleasantry when replying to suppliers" }] };
  const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const slow = mode === "slow" ? 2000 : 0;

  const domain = () => d.mine()[0]?.split("@")[1] ?? "example.com";
  const ids = (): FixtureIds => ({ ownerFirst: d.ownerFirst(), domain: domain() });
  const nonDraft = (id: string) => d.threadDetail(id).messages.filter((m) => !m.draft);
  const mine = (e: string) => d.mine().includes(e);

  const build = (threadId: string, fresh: boolean): (AiChipSet & { __count: number }) | null => {
    const det = d.threadDetail(threadId);
    const count = nonDraft(threadId).length;
    const key = d.fixtureOf(threadId);
    const set = key ? fixtureSet(key, threadId, det.accountId, count, mode, ids()) : fresh ? genericSet(det, count, d.ownerFirst(), mine) : null;
    return set ? { ...set, createdAt: fresh ? Math.floor(Date.now() / 1000) : set.createdAt, __count: count } : null;
  };

  // Fixtures come with their chips stored, except where the mode says nothing is cached.
  const seeded = new Set<string>();
  const seed = (threadId: string) => {
    if (seeded.has(threadId)) return;
    seeded.add(threadId);
    const key = d.fixtureOf(threadId);
    if (!key) return;
    if (key === "po" && (mode === "offline" || mode === "error" || mode === "loading" || mode === "stream")) return;
    const s = build(threadId, false);
    if (s) stored.set(threadId, s);
  };

  /** The stored set as extras return it: `current`, `quiet` (he wrote last) worked out now. */
  const view = (threadId: string): AiChipSet | null => {
    seed(threadId);
    const s = stored.get(threadId);
    if (!s) return null;
    const msgs = nonDraft(threadId);
    const newer = Math.max(0, msgs.length - s.__count);
    const last = msgs[msgs.length - 1];
    const own = !!last && last.from.some((p) => mine(p.email));
    const { __count: _c, ...rest } = s;
    void _c;
    return { ...rest, current: newer === 0, newerMessages: newer, quiet: own ? { why: "You replied", repliedAt: last.date } : rest.quiet };
  };

  const gate = (accountId: string) => {
    if (!keyOn()) throw { code: "no-key", message: "Add a key in AI settings first." };
    if (!accountOn(accountId)) throw { code: "ai-disabled", message: "AI is off for this account." };
  };

  register("ai_chips_request", async ({ args }) => {
    const a = args as { accountId: string; threadId: string; reason: string };
    chipLog.push({ command: "ai_chips_request", threadId: a.threadId });
    gate(a.accountId);
    if (!settings.enabled) throw { code: "chips-off", message: "Answer chips are off in Settings." };
    await wait(10);
    return startChips(a.threadId, a.accountId, false);
  });

  /** Heads that agree, approve or pay wait for one that holds back (the backend's rule). */
  const AGREES = new Set<AiChip["intent"]>(["approve", "confirm", "answerAll"]);
  const DISSENTS = new Set<AiChip["intent"]>(["decline", "defer", "approveIf", "negotiate", "verifyFirst", "proposeTime", "ask"]);

  /** A chips call, from ⇧S (`background` false) or the automatic queue (true: its own heads
   *  are not sent; a ⇧S that joins it gets them). One per conversation: a second request joins. */
  const startChips = (threadId: string, accountId: string, background: boolean): AiStarted => {
    // One request per conversation version (ai-speed §2.2): a second ⇧S joins the running call.
    const joined = byThread.get(threadId);
    const live = joined ? running.get(joined) : undefined;
    if (joined && live && !live.done) {
      live.joined = true;
      const p = provisional.get(threadId);
      if (p) setTimeout(() => emit("ai:chip", { requestId: joined, threadId, index: p.chips.length - 1, chips: p }), 0);
      return { requestId: joined, model: "claude-haiku-5-5", provider: "anthropic" } as AiStarted;
    }
    const requestId = `chips-${++seq}`;
    aiLog.push({ action: "chips", threadId });
    const run = { timers: [] as ReturnType<typeof setTimeout>[], done: false, joined: !background };
    running.set(requestId, run);
    byThread.set(threadId, requestId);
    const after = mode === "loading" ? 1500 : mode === "stream" ? 3000 : slow || 600;
    // `?chips=stream`: heads arrive one by one (600 ms apart) before the whole set, painted as
    // the backend paints them: a hand-off is never painted early (its recipient is in the plan),
    // and an agreeing head waits for one that holds back. The final set keeps the painted slots.
    let painted: AiChip[] = [];
    if (mode === "stream") {
      const full = build(threadId, true);
      let pending: AiChip[] = [];
      let dissent = false;
      full?.chips.forEach((c, i) =>
        run.timers.push(
          setTimeout(() => {
            if (run.done || c.mode === "forward") return;
            const head: AiChip = {
              ...c,
              prepared: null,
              gist: "",
              needs: c.needs ? { question: `What should it say for “${c.label.replace(/[….\s]+$/, "")}”?`, kind: c.needs.kind, slot: c.needs.kind, options: [] } : null,
            };
            pending.push(head);
            dissent ||= DISSENTS.has(c.intent);
            if (!dissent && pending.some((x) => AGREES.has(x.intent))) return;
            painted = [...painted, ...pending];
            pending = [];
            const { __count: _c, ...rest } = full;
            void _c;
            const p: AiChipSet = { ...rest, chips: painted };
            provisional.set(threadId, p);
            if (run.joined) emit("ai:chip", { requestId, threadId, index: painted.length - 1, chips: p });
          }, 600 * (i + 1)),
        ),
      );
    }
    run.timers.push(
      setTimeout(() => {
        run.done = true;
        running.delete(requestId);
        provisional.delete(threadId);
        if (mode === "error") return emit("ai:error", { requestId, code: "provider-error", message: "The model provider returned an error." });
        if (mode === "offline") return emit("ai:error", { requestId, code: "network", message: "Couldn't connect to the provider." });
        const s = build(threadId, true);
        if (!s) return emit("ai:chips", { requestId, threadId, chips: { ...emptySet(threadId, accountId), quiet: { why: "Nothing to answer here", repliedAt: null } } });
        seeded.add(threadId);
        stored.set(threadId, s);
        const v = view(threadId)!;
        // The open view keeps the painted digits; the stored set keeps its ranked order.
        const order = [...painted.map((c) => c.id), ...v.chips.map((c) => c.id).filter((id) => !painted.some((c) => c.id === id))];
        emit("ai:chips", { requestId, threadId, chips: { ...v, chips: order.map((id) => v.chips.find((c) => c.id === id)!).filter(Boolean) } });
      }, after),
    );
    return { requestId, model: "claude-sonnet-5-5", provider: "anthropic" };
  };

  const emptySet = (threadId: string, accountId: string): AiChipSet => ({ threadId, accountId, version: "c1:none", source: "full", current: true, newerMessages: 0, quiet: null, language: "en", asks: [], chips: [], riskNote: null, provider: null, model: null, createdAt: Math.floor(Date.now() / 1000), costUsd: null });

  register("ai_reply_draft", async ({ args }) => {
    const a = args as AiReplyDraftArgs;
    chipLog.push({ command: "ai_reply_draft", threadId: a.threadId, chipId: a.chipId });
    gate(a.accountId);
    const s = view(a.threadId) ?? provisional.get(a.threadId) ?? null;
    if (!s || s.version !== a.version) throw { code: "stale", message: "New mail since these suggestions." };
    if (mode === "offline") throw { code: "network", message: "Couldn't connect to the provider." };
    await wait(10);
    const requestId = `reply-${++seq}`;
    aiLog.push({ action: "reply-draft", threadId: a.threadId });
    const key = d.fixtureOf(a.threadId) ?? "gen";
    const det = d.threadDetail(a.threadId);
    const sender = [...det.messages].reverse().find((m) => !m.draft && !m.from.some((p) => mine(p.email)))?.from[0];
    const senderFirst = (sender?.name ?? sender?.email ?? "there").split(/\s+/)[0];
    const out = mockDraftText(key, a.chipId, a, s, d.ownerFirst(), senderFirst);
    const run = { timers: [] as ReturnType<typeof setTimeout>[], done: false, joined: true };
    running.set(requestId, run);
    const words = out.text.match(/\s*\S+\s*/g) ?? [];
    let t = 120 + slow;
    const at = (ms: number, fn: () => void) => run.timers.push(setTimeout(() => !run.done && fn(), ms));
    // ?chips=slow also streams slowly (a word every 90 ms), so a test can type mid-stream on a
    // slow CI runner.
    for (const w of words) {
      t += slow ? 90 : 30;
      at(t, () => emit("ai:chunk", { requestId, delta: w }));
    }
    const sources: AiSourceRef[] = det.messages.filter((m) => !m.draft).slice(-3).map((m, i, arr) => ({ id: `t${det.messages.length - arr.length + i + 1}`, kind: "thread", label: `${(m.from[0]?.name ?? m.from[0]?.email ?? "").split(/\s+/)[0]}`, snippet: m.snippet.slice(0, 200), threadId: a.threadId, messageId: m.id }));
    if (a.answer?.value) sources.push({ id: "ans", kind: "answer", label: "Your answer", snippet: a.answer.value });
    const ph = placeholderFlags(out.text);
    at(t + 40, () => {
      emit("ai:done", { requestId, text: out.text, usage: { promptTokens: 6200, completionTokens: 90, totalTokens: 6290, cost: null } });
      const local: AiVerify = { state: "flags", factsChecked: out.facts, flags: ph, fixed: 0, sources, costUsd: null };
      emit("ai:verify", { requestId, threadId: a.threadId, chipId: a.chipId, draftId: a.draftId, stage: "local", verify: local, edits: [], rewrite: null });
    });
    at(t + 340, () => {
      run.done = true;
      running.delete(requestId);
      const flags = [...out.flags, ...ph];
      const fin: AiVerify = { state: flags.some((f) => f.severity !== "info") || ph.length ? "flags" : "checked", factsChecked: out.facts, flags, fixed: 0, sources, costUsd: 0.012 };
      emit("ai:verify", { requestId, threadId: a.threadId, chipId: a.chipId, draftId: a.draftId, stage: "final", verify: fin, edits: [], rewrite: null });
    });
    const started: AiReplyStarted = { requestId, model: "claude-opus-5-5", provider: "anthropic", attached: false, greeting: key === "po" ? "Ravi ji," : key === "invoice" ? "Dear Kiran," : key === "group" ? "Hi all," : key === "meeting" ? "Hi Leo," : `Hi ${senderFirst},` };
    return started;
  });

  register("ai_reply_warm", async ({ threadId, chipId }) => {
    chipLog.push({ command: "ai_reply_warm", threadId: String(threadId), chipId: String(chipId) });
  });
  register("ai_reply_feedback", async ({ event }) => {
    const e = event as { kind: string; threadId: string; chipId?: string };
    chipLog.push({ command: "ai_reply_feedback", threadId: e.threadId, chipId: e.chipId, kind: e.kind });
  });
  register("ai_reply_keep", async ({ threadId, chipId, draftId }) => {
    chipLog.push({ command: "ai_reply_keep", threadId: String(threadId), chipId: String(chipId), draftId: (draftId as string | null) ?? null });
    const s = stored.get(String(threadId));
    if (!s) return;
    s.chips = s.chips.map((c) => (c.id === chipId ? { ...c, draftId: (draftId as string | null) ?? null } : c));
  });
  register("ai_reply_local", async ({ threadId }) => {
    const id = String(threadId);
    chipLog.push({ command: "ai_reply_local", threadId: id });
    if (mode !== "offline" || d.fixtureOf(id) !== "po") return null;
    const det = d.threadDetail(id);
    const me = d.ownerFirst();
    const local = (cid: string, label: string, body: string, intent: AiChip["intent"]): AiChip =>
      chip({ id: cid, label, intent, p: 0.5, mode: "replyAll", to: [person(P.ravi, true)], cc: [person(colleague("Sita", "Rai", domain()), false)], gist: `Your earlier reply: “${label}”`, prepared: prepared(body, verify("unchecked", 0, [], [], 0)) });
    const set: AiChipSet = {
      ...emptySet(id, det.accountId),
      version: `local:${nonDraft(id).length}`,
      source: "local",
      chips: [
        local("loc-ok", "Approved, please process", `Ravi ji,\n\nApproved, please process.\n\nRegards,\n${me}`, "approve"),
        local("loc-hold", "Please hold for now", `Ravi ji,\n\nPlease hold this one for now; I'll come back to you.\n\nRegards,\n${me}`, "defer"),
      ],
    };
    return set;
  });
  const memory = (): AiReplyMemoryStatus => ({
    state: settings.learn ? "ready" : "off", pairs: 4210, contacts: 318, facts: 1290, events: 164, builtAt: Math.floor(Date.now() / 1000) - 3600,
    top1PickRate: 0.58, sentUnedited: 0.71, costPerSentUsd: 0.021, preparedUsed: 14, preparedUnused: 5,
    avoided: lessons.avoided, proposedNotes: lessons.proposedNotes,
  });
  register("ai_reply_memory_status", async () => memory());
  register("ai_reply_memory_rebuild", async () => {
    chipLog.push({ command: "ai_reply_memory_rebuild" });
  });
  register("ai_reply_memory_forget", async () => {
    chipLog.push({ command: "ai_reply_memory_forget" });
    lessons.avoided = [];
    lessons.proposedNotes = [];
  });
  register("ai_reply_lesson_set", async ({ id, state }) => {
    chipLog.push({ command: "ai_reply_lesson_set", kind: String(state) });
    lessons.avoided = lessons.avoided.filter((x) => x.id !== id);
    lessons.proposedNotes = lessons.proposedNotes.filter((x) => x.id !== id);
  });

  if (typeof window !== "undefined") {
    const mock = (window as unknown as { __peregrineMock?: Record<string, unknown> }).__peregrineMock;
    if (mock) {
      mock.chipLog = chipLog;
      // e2e: a new message on a thread (the stale path), as the engine's delta would bring it.
      mock.chipsNewMessage = (threadId: string) => d.reply(threadId);
      // e2e: a chips call from the automatic queue (ai.chips.auto) on a thread, as if the
      // background pass had started it; ⇧S then joins it.
      mock.chipsBackground = (threadId: string) => {
        startChips(threadId, d.threadDetail(threadId)?.accountId ?? "", true);
      };
    }
  }

  return {
    setFor(threadId) {
      if (!settings.enabled) return null;
      const v = view(threadId);
      // ?chips=stale: a delta arrives one second after fixture 1 first opens.
      if (staleArmed && d.fixtureOf(threadId) === "po") {
        staleArmed = false;
        setTimeout(() => d.reply(threadId), 1000);
      }
      return v;
    },
    summaryFor(threadId, provider) {
      const key = d.fixtureOf(threadId);
      if (!key || (key === "po" && mode === "loading")) return null;
      const s = SUMMARIES[key];
      const count = fixtureCount(threadId);
      const n = nonDraft(threadId).length;
      return { text: s.text, provider, model: "claude-sonnet-5-5", messageCount: count, createdAt: Math.floor(Date.now() / 1000) - 600, current: count === n, newerMessages: Math.max(0, n - count), auto: false, action: s.action };
    },
    cancel(requestId) {
      const run = running.get(requestId);
      if (!run) return false;
      running.delete(requestId);
      for (const [tid, rid] of byThread) if (rid === requestId) provisional.delete(tid);
      if (!run.done) {
        run.done = true;
        run.timers.forEach(clearTimeout);
        setTimeout(() => emit("ai:error", { requestId, code: "cancelled", message: "Cancelled." }), 5);
      }
      return true;
    },
    settings,
    setAccountGate(fn) {
      accountOn = fn;
    },
    setKeyGate(fn) {
      keyOn = fn;
    },
    log(e) {
      aiLog.push(e);
    },
  };

  function fixtureCount(threadId: string): number {
    const key = d.fixtureOf(threadId);
    return key ? (chipFixtures(domain()).find((f) => f.key === key)?.messages.length ?? 0) : 0;
  }
}
