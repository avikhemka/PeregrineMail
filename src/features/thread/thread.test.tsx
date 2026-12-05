// Thread view states for READ-3/4/6 and CMP-11 helpers (server-rendered, no DOM needed).
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { FileRef, InviteView, MessageView } from "../../lib/api";
import { Attachments, listedFiles, RemoteImages, TrustedImagesMark, trustTooltip, UnsubscribeButton } from "./ReadingParts";
import { domainIn, isPublicProvider, orgDomains } from "./imageTrust";
import { InviteCard } from "./InviteCard";
import { badgeOf, formatWhen, guestSummary, instantOf } from "./invite";
import { describeUnsubscribe } from "./readingApi";
import { matchTrigger, snippetHtml } from "./snippets";

const msg = (over: Partial<MessageView> = {}): MessageView => ({
  id: "m1",
  accountId: "a",
  from: [{ name: "Lumen", email: "digest@lumen.example" }],
  to: [],
  cc: [],
  date: 0,
  unread: false,
  starred: false,
  draft: false,
  snippet: "",
  bodyHtml: "<p>hi</p>",
  hasRemoteContent: false,
  files: [],
  ...over,
});
const noop = async () => {};
const remote = (m: MessageView, sender: string | null = "digest@lumen.example") =>
  renderToStaticMarkup(<RemoteImages m={m} sender={sender} onLoadOnce={noop} onAllowSender={noop} onBlockSender={noop} />);

describe("READ-3 remote images", () => {
  it("renders nothing without remote content", () => {
    expect(remote(msg())).toBe("");
  });
  it("blocked: banner with load-once and always-from-sender", () => {
    const html = remote(msg({ hasRemoteContent: true }));
    expect(html).toContain("Remote images are blocked");
    expect(html).toContain("Load images");
    expect(html).toContain("Always for digest@lumen.example");
    expect(html).toContain("⇧I");
    // "Never for" sits in the banner's overflow, not as a third button.
    expect(html).toMatch(/<details class="banner-more">.*Never for digest@lumen\.example/);
  });
  it("blocked, own message: no allow / never actions", () => {
    const html = remote(msg({ hasRemoteContent: true }), null);
    expect(html).not.toContain("Always for");
    expect(html).not.toContain("Never for");
  });
  it("sender on the never list: a quiet line with load once and undo, no banner", () => {
    const html = remote(msg({ hasRemoteContent: true, remoteSenderBlocked: true }));
    expect(html).not.toContain("Remote images are blocked");
    expect(html).toContain("You never load images from digest@lumen.example");
    expect(html).toContain("Load once");
    expect(html).toContain(">Undo<");
  });
  it("loaded because you know the sender: no note, no banner (clutter rule)", () => {
    for (const r of ["org", "frequent"]) {
      expect(remote(msg({ hasRemoteContent: true, remoteLoaded: true, remoteReason: r, trackersBlocked: 1 }))).toBe("");
    }
  });
  it("trusted header mark: tooltip says why, menu offers Never", () => {
    const org = msg({ hasRemoteContent: true, remoteLoaded: true, remoteReason: "org" });
    const html = renderToStaticMarkup(<TrustedImagesMark m={org} sender="ram@msinp.com" onBlockSender={noop} />);
    expect(html).toContain("img-trust-mark");
    expect(html).toContain("ram@msinp.com is in your organisation");
    expect(html).toContain("Never load images from ram@msinp.com");
    expect(trustTooltip({ ...org, remoteReason: "frequent", trackersBlocked: 2 }, "pal@x.test")).toBe("Images loaded because you often email pal@x.test. 2 trackers blocked.");
    // Nothing for other reasons or blocked images.
    expect(renderToStaticMarkup(<TrustedImagesMark m={{ ...org, remoteReason: "sender" }} sender="a@b.test" />)).toBe("");
    expect(renderToStaticMarkup(<TrustedImagesMark m={msg({ hasRemoteContent: true })} sender="a@b.test" />)).toBe("");
  });
  it("loaded once: note and tracker count, no banner", () => {
    const html = remote(msg({ hasRemoteContent: true, remoteLoaded: true, remoteReason: "message", trackersBlocked: 2 }));
    expect(html).not.toContain("Remote images are blocked");
    expect(html).toContain("Images loaded for this message");
    expect(html).toContain("2 trackers blocked");
  });
  it("loaded by sender rule: offers Stop", () => {
    const html = remote(msg({ hasRemoteContent: true, remoteLoaded: true, remoteReason: "sender" }));
    expect(html).toContain("always load from this sender");
    expect(html).toContain(">Stop<");
  });
});

describe("READ-3 people you know (browser mirror of trust.rs)", () => {
  it("excludes public providers, matches subdomains and alias domains", () => {
    expect(["gmail.com", "hotmail.co.uk", "yahoo.co.in", "gmx.de", "live.com", "icloud.com"].every(isPublicProvider)).toBe(true);
    expect(isPublicProvider("msinp.com") || isPublicProvider("live-events.com")).toBe(false);
    const org = new Set(orgDomains(["sam@msinp.com", "sam@gmail.com", "alias@msi.com.np"], ["sub.msinp.com", "@Example.org"]));
    expect([...org]).toEqual(["example.org", "msi.com.np", "msinp.com"]);
    expect(domainIn("mail.msinp.com", org)).toBe(true);
    expect(domainIn("msinp.com.evil.test", org)).toBe(false);
    expect(domainIn("com.np", org)).toBe(false);
  });
});

describe("READ-4 attachments", () => {
  const f = (id: string, contentId: string | null = null): FileRef => ({ id, filename: `${id}.pdf`, size: 2048, contentType: "application/pdf", contentId });
  const noop = () => {};
  const handlers = { onPreview: noop, onOpen: noop, onSave: noop, onSaveAs: noop, onSaveAll: noop };
  it("lists files with Quick Look and Save, a footer for two or more, and the Space keycap on the target only", () => {
    const html = renderToStaticMarkup(<Attachments files={[f("a"), f("b")]} target="b" {...handlers} />);
    expect(html.match(/class="file( |")/g)?.length).toBe(2);
    expect(html).toContain('data-file-id="a"');
    expect(html).toContain('data-tip="Quick Look" data-cmd="attachment.quicklook"');
    expect(html).toContain('data-cmd="attachment.save"');
    expect(html).toContain("2 KB");
    expect(html.match(/class="file-key"/g)?.length).toBe(1);
    expect(html).toMatch(/data-file-id="b"[^>]*data-cmd="attachment.quicklook"/);
    expect(html).not.toMatch(/data-file-id="a"[^>]*data-cmd=/);
    expect(html).toContain("2 attachments · 4 KB");
    expect(html).toContain("Save all");
    // No raw MIME type in the tooltip.
    expect(html).toContain('data-tip="a.pdf · PDF · 2 KB"');
    expect(renderToStaticMarkup(<Attachments files={[f("a")]} {...handlers} />)).not.toContain("Save all");
  });
  it("hides inline images shown in the body", () => {
    const m = msg({ files: [f("a", "logo@x"), f("b", "unused@x"), f("c")], bodyHtml: '<img data-pg-cid="logo@x">' });
    expect(listedFiles(m).map((x) => x.id)).toEqual(["b", "c"]);
  });
});

describe("READ-6 unsubscribe", () => {
  it("describes each method", () => {
    expect(describeUnsubscribe({ method: "one-click", target: "https://l.example/u" }).detail).toContain("l.example");
    expect(describeUnsubscribe({ method: "mailto", target: "leave@l.example", subject: "unsubscribe" }).confirm).toBe("Write email");
    expect(describeUnsubscribe({ method: "url", target: "https://l.example/prefs" }).confirm).toBe("Open page");
  });
  it("button carries the shortcut in its tooltip", () => {
    const html = renderToStaticMarkup(<UnsubscribeButton u={{ method: "one-click", target: "https://l.example/u" }} onClick={() => {}} />);
    expect(html).toContain("Unsubscribe");
    expect(html).toContain('data-cmd="thread.unsubscribe"');
  });
});

describe("CMP-11 snippets", () => {
  const list = [{ id: "1", name: "Thanks", trigger: "ty", body: "Thanks!\nSam" }];
  it("matches a trigger at a word start", () => {
    expect(matchTrigger("hello ;ty", list)?.length).toBe(3);
    expect(matchTrigger(";TY", list)?.snippet.id).toBe("1");
    expect(matchTrigger("a;ty", list)).toBeNull();
    expect(matchTrigger("hello ;tyx", list)).toBeNull();
    expect(matchTrigger("hello ;", list)).toBeNull();
  });
  it("escapes the body and keeps line breaks", () => {
    expect(snippetHtml("<b>x</b>\nnext")).toBe("&lt;b&gt;x&lt;/b&gt;<br>next");
  });
});

// ── READ-7 invitations ──────────────────────────────────────────────────

const inv = (over: Partial<InviteView> = {}): InviteView => ({
  method: "REQUEST",
  kind: "request",
  cancelled: false,
  sequence: 0,
  summary: "Design sync",
  // 09:30 New York (EDT) = 13:30 UTC = 14:30 London (BST).
  start: { date: "2026-07-14", time: "09:30", tzid: "America/New_York", epoch: 1_784_035_800 },
  end: { date: "2026-07-14", time: "10:30", tzid: "America/New_York", epoch: 1_784_039_400 },
  allDay: false,
  location: "Room 3, Floor 2",
  organizer: { name: "Priya Shah", email: "priya@acme.test", status: null, role: null },
  attendees: [
    { name: "Priya Shah", email: "priya@acme.test", status: "accepted", role: "chair" },
    { name: null, email: "alex@acme.test", status: "needs-action", role: "req-participant" },
    { name: "Mia", email: "mia@acme.test", status: "declined", role: "opt-participant" },
  ],
  attendeeTotal: 5,
  recurrence: "Weekly on Tue, Thu",
  videoUrl: "https://meet.google.com/abc-defg-hij",
  ...over,
});
const LONDON = { locale: "en-GB", zone: "Europe/London" };
const card = (v: InviteView) => renderToStaticMarkup(<InviteCard inv={v} onOpenLink={() => {}} fmt={LONDON} />);

describe("READ-7 invitation card", () => {
  it("shows title, local time with the source zone, place, link, organizer and guests", () => {
    const html = card(inv());
    expect(html).toContain("Design sync");
    expect(html).toContain("Invitation");
    expect(html).toContain("Tue, 14 Jul 2026");
    expect(html).toContain("14:30 – 15:30");
    expect(html).toContain("9:30 – 10:30 New York");
    expect(html).toContain("Room 3, Floor 2");
    expect(html).toContain("Weekly on Tue, Thu");
    expect(html).toContain("Join on meet.google.com");
    expect(html).toContain("Organized by Priya Shah");
    expect(html).toContain("5 guests · 1 accepted, 1 declined");
    expect(html).toContain("and 2 more");
    expect(html).toContain("<details");
  });
  it("is read-only: the join link is the only button, no RSVP", () => {
    const html = card(inv());
    expect(html.match(/<button/g)?.length).toBe(1);
    for (const w of ["Accept", "Decline", "RSVP", "Maybe"]) expect(html).not.toMatch(new RegExp(`<button[^>]*>[^<]*${w}`, "i"));
    expect(card(inv({ videoUrl: null }))).not.toContain("<button");
  });
  it("cancelled: badge and struck-through card", () => {
    const html = card(inv({ kind: "cancelled", cancelled: true, method: "CANCEL" }));
    expect(html).toContain("invite--cancelled");
    expect(html).toContain("Cancelled");
    expect(badgeOf(inv({ kind: "cancelled", cancelled: true })).tone).toBe("danger");
  });
  it("updated and reply badges", () => {
    expect(badgeOf(inv({ kind: "updated", sequence: 2 })).text).toBe("Updated");
    expect(badgeOf(inv({ kind: "reply", attendees: [{ name: "Ann", email: "a@x", status: "declined", role: null }] })).text).toBe("Ann declined");
  });
  it("all-day ranges use the written dates", () => {
    const w = formatWhen(
      inv({ allDay: true, start: { date: "2026-12-24", time: null, tzid: null, epoch: null }, end: { date: "2026-12-26", time: null, tzid: null, epoch: null } }),
      LONDON,
    )!;
    expect(w.day).toBe("Thu, 24 Dec 2026 – Sat, 26 Dec 2026");
    expect(w.time).toBeNull();
    expect(w.tile).toEqual({ month: "Dec", day: "24" });
  });
  it("no source line when the zones agree; unknown zones show the written time", () => {
    const utc = inv({ start: { date: "2026-12-05", time: "17:00", tzid: "UTC", epoch: 1_796_490_000 }, end: null });
    const w = formatWhen(utc, LONDON)!;
    expect(w.time).toBe("17:00");
    expect(w.source).toBeNull();
    const odd = formatWhen(
      inv({ start: { date: "2026-01-15", time: "14:00", tzid: "Nowhere/Zone", epoch: null }, end: { date: "2026-01-15", time: "15:00", tzid: "Nowhere/Zone", epoch: null } }),
      LONDON,
    )!;
    expect(odd.time).toBe("14:00 – 15:00");
    expect(odd.source).toBe("Zone");
  });
  it("resolves an IANA zone without an epoch (DST-aware)", () => {
    // 10:00 in Paris on 15 Jan (CET, +1) = 09:00 UTC; on 15 Jul (CEST, +2) = 08:00 UTC.
    expect(instantOf({ date: "2026-01-15", time: "10:00", tzid: "Europe/Paris", epoch: null })).toBe(Date.UTC(2026, 0, 15, 9));
    expect(instantOf({ date: "2026-07-15", time: "10:00", tzid: "Europe/Paris", epoch: null })).toBe(Date.UTC(2026, 6, 15, 8));
    // Floating: the viewer's wall clock.
    expect(instantOf({ date: "2026-07-15", time: "10:00", tzid: null, epoch: null }, { zone: "Europe/London" })).toBe(Date.UTC(2026, 6, 15, 9));
  });
  it("guest summary", () => {
    expect(guestSummary(inv({ attendees: [], attendeeTotal: 0 }))).toBe("No guests listed");
    expect(guestSummary(inv({ attendees: [{ name: null, email: "a@x", status: null, role: null }], attendeeTotal: 1 }))).toBe("1 guest");
  });
});
