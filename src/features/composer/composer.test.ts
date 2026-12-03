import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ThreadDetail } from "../../lib/api";
import { reasonText, warningText, type DraftState, type Identity } from "./api-compose";
import { createAutosave } from "./autosave";
import { hasOwnText, mergeServerDraft, provisionalFields, switchFrom, switcherOrder } from "./model";
import { addRecipients, chipsThatFit, formatRecipient, looksLikeList, moreLabel, parseRecipient, parseRecipients, splitRecipientList } from "./recipients";
import { applySignature, stripSignatures } from "./signature";

// ── recipients (CMP-5 paste/typing) ──────────────────────────────────────

describe("recipient parsing", () => {
  it("splits on , ; and newlines but not inside quotes or angle brackets", () => {
    expect(splitRecipientList(`"Okafor, Ben" <ben@x.io>, ana@y.com; c@z.org\nd@w.net`)).toEqual([
      `"Okafor, Ben" <ben@x.io>`,
      "ana@y.com",
      "c@z.org",
      "d@w.net",
    ]);
  });

  it("parses the common forms", () => {
    expect(parseRecipient("Ana Ruiz <ana@x.io>")).toEqual({ name: "Ana Ruiz", email: "ana@x.io", valid: true });
    expect(parseRecipient(`"Okafor, Ben" <ben@x.io>`)).toEqual({ name: "Okafor, Ben", email: "ben@x.io", valid: true });
    expect(parseRecipient("<solo@x.io>")).toEqual({ name: null, email: "solo@x.io", valid: true });
    expect(parseRecipient("mailto:m@x.io")).toEqual({ name: null, email: "m@x.io", valid: true });
    expect(parseRecipient("ana@x.io (Ana)")).toEqual({ name: "Ana", email: "ana@x.io", valid: true });
    expect(parseRecipient("not an address")?.valid).toBe(false);
    expect(parseRecipient("  ")).toBeNull();
  });

  it("dedupes case-insensitively and keeps the first spelling", () => {
    const r = parseRecipients("Ana <ANA@x.io>, ana@x.io, b@x.io,");
    expect(r.map((p) => p.email)).toEqual(["ANA@x.io", "b@x.io"]);
  });

  it("knows when typed text holds a list", () => {
    expect(looksLikeList("ana@x.io")).toBe(false);
    expect(looksLikeList("ana@x.io,")).toBe(true);
    expect(looksLikeList("a@x.io; b@x.io")).toBe(true);
    expect(looksLikeList(`"Okafor, Ben" <ben`)).toBe(false);
  });

  it("formats names that need quoting and merges lists without duplicates", () => {
    expect(formatRecipient({ name: "Okafor, Ben", email: "b@x.io" })).toBe(`"Okafor, Ben" <b@x.io>`);
    expect(formatRecipient({ name: null, email: "b@x.io" })).toBe("b@x.io");
    const merged = addRecipients([{ name: null, email: "a@x.io" }], [{ name: "A", email: "A@x.io" }, { name: null, email: "c@x.io" }]);
    expect(merged.map((p) => p.email)).toEqual(["a@x.io", "c@x.io"]);
  });
});

// ── signatures + From switching (CMP-2/9) ────────────────────────────────

const G: Identity = { id: "g1", accountId: "g", email: "sam@northwind.dev", name: "Sam", signatureHtml: "<p>Sam · Northwind</p>", isDefault: true, accountDefault: true };
const M: Identity = { id: "m1", accountId: "m", email: "s@larkhill.co", name: "Sam", signatureHtml: "<p>Sam · Larkhill</p>", isDefault: false, accountDefault: true };
const ALIAS: Identity = { id: "g2", accountId: "g", email: "sam@rivera.studio", name: "Sam", signatureHtml: "", isDefault: false, accountDefault: false };
const sig = (i: Identity) => `<div data-peregrine-signature="${i.email}">${i.signatureHtml}</div>`;

describe("signature swap", () => {
  it("replaces the block in place and leaves text outside it alone", () => {
    const body = `<p>Hello</p>${sig(G)}<blockquote data-peregrine-quote>old</blockquote>`;
    expect(applySignature(body, M)).toBe(`<p>Hello</p>${sig(M)}<blockquote data-peregrine-quote>old</blockquote>`);
  });

  it("handles nested divs inside the signature", () => {
    const body = `<p>Hi</p><div data-peregrine-signature="x"><div><div>deep</div></div></div><p>after</p>`;
    expect(applySignature(body, M)).toBe(`<p>Hi</p>${sig(M)}<p>after</p>`);
  });

  it("inserts before the quote when there is no signature, else at the end", () => {
    expect(applySignature(`<p>Hi</p><div class="gmail_quote">q</div>`, G)).toBe(`<p>Hi</p>${sig(G)}<div class="gmail_quote">q</div>`);
    expect(applySignature(`<p>Hi</p>`, G)).toBe(`<p>Hi</p>${sig(G)}`);
  });

  it("an identity without a signature just removes the old one", () => {
    expect(applySignature(`<p>Hi</p>${sig(G)}`, ALIAS)).toBe(`<p>Hi</p>`);
  });

  it("leaves an unbalanced wrapper alone rather than eat the quote", () => {
    const body = `<p>Hi</p><div data-peregrine-signature="x"><p>sig<blockquote>q</blockquote>`;
    expect(stripSignatures(body).html).toBe(body);
  });

  it("switchFrom swaps the signature and marks From as the user's choice", () => {
    const r = switchFrom(`<p>Hi</p>${sig(G)}`, M);
    expect(r.bodyHtml).toBe(`<p>Hi</p>${sig(M)}`);
    expect(r.patch).toEqual({ fromIdentityId: "m1", bodyHtml: r.bodyHtml });
  });

  it("switcher order: default first, duplicates dropped", () => {
    const order = switcherOrder([ALIAS, M, G, { ...G }]);
    expect(order.map((i) => i.email)).toEqual(["sam@northwind.dev", "sam@rivera.studio", "s@larkhill.co"]);
  });
});

// ── provisional fields + merging the backend's draft (CMP-1/3) ───────────

const mine = new Set(["sam@northwind.dev"]);
const me = { name: "Sam", email: "sam@northwind.dev" };
const ana = { name: "Ana", email: "ana@x.io" };
const ben = { name: "Ben", email: "ben@x.io" };
const cy = { name: "Cy", email: "cy@x.io" };
const msg = (id: string, from: typeof me, to: (typeof me)[], cc: (typeof me)[] = []) => ({
  id, accountId: "g", from: [from], to, cc, date: 0, unread: false, starred: false, draft: false, snippet: "", bodyHtml: "", hasRemoteContent: false, files: [],
});
const thread: ThreadDetail = {
  id: "t1",
  accountId: "g",
  subject: "Plans",
  messages: [msg("m0", me, [ana]), msg("m1", ana, [me, ben], [cy])],
};

describe("provisional fields", () => {
  it("reply → the last sender; reply all → everyone else; forward → nobody", () => {
    expect(provisionalFields("reply", thread, mine)).toEqual({ to: [ana], cc: [], bcc: [], subject: "Re: Plans" });
    expect(provisionalFields("replyAll", thread, mine)).toEqual({ to: [ana], cc: [ben, cy], bcc: [], subject: "Re: Plans" });
    expect(provisionalFields("forward", thread, mine)).toEqual({ to: [], cc: [], bcc: [], subject: "Fwd: Plans" });
  });

  it("does not stack Re: prefixes, and a thread of my own sends replies to its recipients", () => {
    const own: ThreadDetail = { ...thread, subject: "Re: Plans", messages: [msg("m0", me, [ana, ben])] };
    expect(provisionalFields("reply", own, mine)).toMatchObject({ to: [ana, ben], subject: "Re: Plans" });
  });

  it("keeps what the user touched and takes the rest from the backend", () => {
    const server = {
      draftId: "d", accountId: "g", from: G, to: [ana], cc: [ben], bcc: [], subject: "Re: Plans",
      bodyHtml: `<p><br></p>${sig(G)}<blockquote data-peregrine-quote>q</blockquote>`, attachments: [], fromReason: { kind: "manual" },
    } as unknown as DraftState;
    const local = { to: [cy], cc: [], bcc: [], subject: "Mine", bodyHtml: "<p>typed</p>" };
    const m = mergeServerDraft(local, server, new Set(["to", "body"]));
    expect(m.to).toEqual([cy]);
    expect(m.cc).toEqual([ben]);
    expect(m.subject).toBe("Re: Plans");
    expect(m.bodyAppended).toBe(true);
    expect(m.bodyHtml.startsWith("<p>typed</p>")).toBe(true);
    expect(mergeServerDraft(local, server, new Set()).bodyHtml).toBe(server.bodyHtml);
  });

  it("hasOwnText ignores the signature and the quote", () => {
    expect(hasOwnText(`<p><br></p>${sig(G)}<blockquote data-peregrine-quote>q</blockquote>`)).toBe(false);
    expect(hasOwnText(`<p>hello</p>${sig(G)}`)).toBe(true);
  });
});

// ── autosave debounce (CMP-7) ────────────────────────────────────────────

describe("autosave", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("debounces 500 ms and merges patches into one save", async () => {
    const save = vi.fn(() => Promise.resolve());
    const a = createAutosave<{ to?: string; subject?: string }>(save);
    a.schedule({ to: "a" });
    vi.advanceTimersByTime(300);
    a.schedule({ subject: "s" });
    vi.advanceTimersByTime(499);
    expect(save).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith({ to: "a", subject: "s" });
  });

  it("never overlaps saves: edits during a save go out right after it", async () => {
    let release!: () => void;
    const save = vi.fn(() => new Promise<void>((r) => (release = r)));
    const a = createAutosave<{ n?: number }>(save);
    a.schedule({ n: 1 });
    vi.advanceTimersByTime(500);
    expect(save).toHaveBeenCalledTimes(1);
    a.schedule({ n: 2 });
    const flushed = a.flush();
    expect(save).toHaveBeenCalledTimes(1); // still waiting on the first
    release();
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    expect(save).toHaveBeenLastCalledWith({ n: 2 });
    release();
    await flushed;
    expect(a.pending).toBe(false);
  });

  it("flush saves immediately; cancel drops pending work", async () => {
    const save = vi.fn(() => Promise.resolve());
    const a = createAutosave<{ x?: number }>(save);
    a.schedule({ x: 1 });
    await a.flush();
    expect(save).toHaveBeenCalledWith({ x: 1 });
    a.schedule({ x: 2 });
    a.cancel();
    vi.advanceTimersByTime(1000);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("a failed save keeps its fields for the next attempt", async () => {
    const save = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
    const onError = vi.fn();
    const a = createAutosave<{ to?: string; subject?: string }>(save, { onError });
    a.schedule({ to: "a" });
    await a.flush();
    expect(onError).toHaveBeenCalled();
    a.schedule({ subject: "s" });
    await a.flush();
    expect(save).toHaveBeenLastCalledWith({ to: "a", subject: "s" });
  });
});

describe("From wording", () => {
  it("explains identity::Reason kinds and CMP-10 warnings", () => {
    expect(reasonText({ kind: "addressedTo", matched: "sam@northwind.dev" })).toContain("sam@northwind.dev");
    expect(reasonText({ kind: "domainRule", domains: ["msinp.com"] })).toBe("Every recipient is at msinp.com");
    expect(reasonText({ kind: "externalRecipients", external: ["a@x.io", "b@y.io", "c@z.io"] })).toContain("a@x.io, b@y.io +1");
    expect(reasonText({ kind: "manual" })).toBe("Chosen by you");
    expect(reasonText({ kind: "somethingNew" })).toBe("");
    expect(warningText({ chosenEmail: "b@x", threadEmail: "a@x", threadReason: { kind: "addressedTo" } })).toContain("using a@x");
    expect(warningText(null)).toBeNull();
  });
});

// ── long recipient lists: one line + "+N more" when unfocused ─────────────
describe("chipsThatFit / moreLabel", () => {
  it("everything fits: all chips, no +N", () => {
    expect(chipsThatFit([80, 80, 80], 3, 4, 400, 70, 24)).toBe(3);
  });
  it("keeps room for +N and the input when some must hide", () => {
    // 5 chips of 100 + gap 4 in 500px: 3 chips (312) + more (74) + input (24) = 410 ≤ 500; 4 → 514 > 500.
    expect(chipsThatFit([100, 100, 100, 100, 100], 130, 4, 500, 70, 24)).toBe(3);
  });
  it("only the first chips measured (a 130-long list): never claims all fit", () => {
    expect(chipsThatFit([50, 50, 50], 130, 4, 10_000, 70, 24)).toBe(3);
  });
  it("at least one chip even when the first is too wide", () => {
    expect(chipsThatFit([600], 2, 4, 300, 70, 24)).toBe(1);
    expect(chipsThatFit([], 0, 4, 300, 70, 24)).toBe(0);
  });
  it("+N is exact and announces the hidden addresses", () => {
    const hidden = Array.from({ length: 125 }, (_, i) => ({ name: i % 2 ? `P${i}` : "", email: `p${i}@x.test` }));
    const m = moreLabel(hidden);
    expect(m.text).toBe("+125 more");
    expect(m.aria).toBe("125 more recipients hidden. Show all");
    expect(m.title.startsWith("p0@x.test, P1, ")).toBe(true);
    expect(m.title.endsWith(", and 100 more")).toBe(true);
    expect(moreLabel(hidden.slice(0, 1)).aria).toBe("1 more recipient hidden. Show all");
  });
});
