// Rule builder model over the split rule JSON (SPL-2; docs/m1-design.md "Splits").
//
// The builder edits a flat list of conditions joined by "all" or "any", each
// optionally negated. That covers what people write by hand; a stored rule
// with deeper nesting is not representable (fromRule → null) and the editor
// shows it read-only as JSON instead of silently rewriting it.

import type { SplitRule } from "./api";

export type CondKind = "addressedToMe" | "from" | "to" | "internal" | "mailingList" | "hasAttachment" | "mailbox" | "account" | "aiCategory";

export interface Cond {
  key: string;
  kind: CondKind;
  negate: boolean;
  /** Addresses/domains (from, to), mailbox ids, account ids, AI category ids. */
  values: string[];
  /** internal only. */
  scope: "sender" | "any";
}

export interface Builder {
  match: "all" | "any";
  conds: Cond[];
}

export const COND_KINDS: { kind: CondKind; label: string; neg: string; hint: string; list: boolean }[] = [
  { kind: "addressedToMe", label: "Sent to me directly", neg: "Not sent to me directly", hint: "Someone else put one of your addresses in To (not only Cc or Bcc)", list: false },
  { kind: "from", label: "From", neg: "Not from", hint: "A sender other than you matches an address (ana@acme.com) or domain (acme.com, subdomains too)", list: true },
  { kind: "to", label: "Sent to", neg: "Not sent to", hint: "A To/Cc recipient other than you matches an address or domain", list: true },
  { kind: "internal", label: "From my organisation", neg: "Not from my organisation", hint: "Sender (or, with “anyone”, sender or recipient) is at one of your internal domains", list: false },
  { kind: "mailingList", label: "Mailing list or newsletter", neg: "Not a mailing list", hint: "List-Unsubscribe header, or a bulk sender such as noreply@ or news.example.com", list: false },
  { kind: "hasAttachment", label: "Has attachments", neg: "No attachments", hint: "Some message in the conversation has a file attached", list: false },
  { kind: "mailbox", label: "In label or folder", neg: "Not in label or folder", hint: "The conversation carries one of these labels or sits in one of these folders", list: true },
  { kind: "account", label: "In account", neg: "Not in account", hint: "The conversation belongs to one of these accounts", list: true },
  {
    kind: "aiCategory",
    label: "AI category is",
    neg: "AI category is not",
    hint: "The background AI classifier put the conversation in one of these categories (Settings → AI). Until a conversation is classified, this split skips it and it goes to the next split.",
    list: true,
  },
];

export const kindInfo = (k: CondKind) => COND_KINDS.find((c) => c.kind === k)!;

let keySeq = 0;
export const newCond = (kind: CondKind = "from"): Cond => ({ key: `c${++keySeq}`, kind, negate: false, values: [], scope: "sender" });

function leafToCond(r: SplitRule, negate: boolean): Cond | null {
  const c = newCond();
  c.negate = negate;
  if ("addressedToMe" in r) return { ...c, kind: "addressedToMe", negate: negate !== !r.addressedToMe };
  if ("mailingList" in r) return { ...c, kind: "mailingList", negate: negate !== !r.mailingList };
  if ("hasAttachment" in r) return { ...c, kind: "hasAttachment", negate: negate !== !r.hasAttachment };
  if ("from" in r) return { ...c, kind: "from", values: [...r.from] };
  if ("to" in r) return { ...c, kind: "to", values: [...r.to] };
  if ("mailbox" in r) return { ...c, kind: "mailbox", values: [...r.mailbox] };
  if ("account" in r) return { ...c, kind: "account", values: [...r.account] };
  if ("internal" in r) return { ...c, kind: "internal", scope: r.internal };
  if ("aiCategory" in r) return { ...c, kind: "aiCategory", values: [...r.aiCategory] };
  return null;
}

function toCond(r: SplitRule): Cond | null {
  if ("not" in r) return "all" in r.not || "any" in r.not || "not" in r.not ? null : leafToCond(r.not, true);
  if ("all" in r || "any" in r) return null;
  return leafToCond(r, false);
}

/** Stored rule → builder, or null when it nests deeper than the builder shows. */
export function fromRule(rule: SplitRule | null | undefined): Builder | null {
  if (!rule) return { match: "all", conds: [] };
  if ("all" in rule || "any" in rule) {
    const list = "all" in rule ? rule.all : rule.any;
    const conds = list.map(toCond);
    if (conds.some((c) => !c)) return null;
    return { match: "all" in rule ? "all" : "any", conds: conds as Cond[] };
  }
  const c = toCond(rule);
  return c ? { match: "all", conds: [c] } : null;
}

function condToRule(c: Cond): SplitRule {
  const vals = c.values.map((v) => v.trim()).filter(Boolean);
  let r: SplitRule;
  switch (c.kind) {
    case "addressedToMe":
      return { addressedToMe: !c.negate };
    case "mailingList":
      return { mailingList: !c.negate };
    case "hasAttachment":
      return { hasAttachment: !c.negate };
    case "from":
      r = { from: vals };
      break;
    case "to":
      r = { to: vals };
      break;
    case "mailbox":
      r = { mailbox: vals };
      break;
    case "account":
      r = { account: vals };
      break;
    case "internal":
      r = { internal: c.scope };
      break;
    case "aiCategory":
      r = { aiCategory: vals };
      break;
  }
  return c.negate ? { not: r } : r;
}

/** Builder → rule JSON. Always a top-level all/any so the round trip is stable. */
export function toRule(b: Builder): SplitRule {
  const list = b.conds.map(condToRule);
  return b.match === "all" ? { all: list } : { any: list };
}

/** Problems that would make a split silently match nothing (or everything). */
export function problems(b: Builder): string[] {
  const out: string[] = [];
  if (!b.conds.length) out.push(b.match === "all" ? "With no conditions this split takes every conversation." : "With no conditions this split matches nothing.");
  for (const c of b.conds) {
    const info = kindInfo(c.kind);
    if (info.list && !c.values.some((v) => v.trim())) out.push(`“${c.negate ? info.neg : info.label}” needs at least one value.`);
  }
  return out;
}

/** Whether a rule uses an AI category anywhere (such a split waits for classification, SPL-6). */
export function usesAi(rule: SplitRule | null | undefined): boolean {
  if (!rule) return false;
  if ("all" in rule) return rule.all.some(usesAi);
  if ("any" in rule) return rule.any.some(usesAi);
  if ("not" in rule) return usesAi(rule.not);
  return "aiCategory" in rule;
}

/** AI category ids the rule names that are not defined (any more). */
export function unknownAiCategories(b: Builder, known: string[]): string[] {
  return [...new Set(b.conds.filter((c) => c.kind === "aiCategory").flatMap((c) => c.values.filter((v) => !known.includes(v))))];
}

/** Split "a@b.com, c.com; d.org" typed into an address field into clean entries. */
export function parseAddressList(s: string): string[] {
  return [...new Set(s.split(/[\s,;]+/).map((x) => x.trim().toLowerCase()).filter(Boolean))];
}

export function validAddressOrDomain(s: string): boolean {
  const v = s.replace(/^@/, "");
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v) || /^([a-z0-9-]+\.)+[a-z]{2,}$/i.test(v);
}

/** One-line plain description of a rule (tab tooltip). */
export function describeRule(
  rule: SplitRule | null,
  names: { mailbox?: (id: string) => string; account?: (id: string) => string; aiCategory?: (id: string) => string } = {},
): string {
  if (!rule) return "Everything the other splits don’t take";
  const b = fromRule(rule);
  if (!b) return "Custom rule";
  if (!b.conds.length) return b.match === "all" ? "Every conversation" : "Nothing";
  const parts = b.conds.map((c) => {
    const info = kindInfo(c.kind);
    const label = c.negate ? info.neg : info.label;
    if (c.kind === "internal") return `${label}${c.scope === "any" ? " (anyone on it)" : ""}`;
    if (!info.list) return label;
    const map = c.kind === "mailbox" ? names.mailbox : c.kind === "account" ? names.account : c.kind === "aiCategory" ? names.aiCategory : undefined;
    const vals = c.values.map((v) => (map ? map(v) : v));
    return `${label} ${vals.length > 3 ? `${vals.slice(0, 3).join(", ")} +${vals.length - 3}` : vals.join(", ")}`;
  });
  return parts.join(b.match === "all" ? " · and " : " · or ");
}
