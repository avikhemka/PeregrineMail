// docs/attachments.md §5 "Vitest": the attachment cursor's rules, file kinds and names, and the
// composer's chip merge and send holds.

import { describe, expect, it } from "vitest";
import type { FileRef, MessageView, ThreadDetail } from "../../lib/api";
import { attachmentHome, conversationFiles, listedFiles, spaceAction, spaceTarget, stepFile } from "./attachmentCursor";
import { fileKind, kindLabel, mb, middleTruncate } from "../../lib/fileKind";
import { attachHold, attachTotal, holdText, mergeChips, twoStepHold, type LocalAtt } from "../composer/attachments";
import { isInlinePart } from "../composer/recovery";
import type { DraftAttachment } from "../../lib/api";

const file = (id: string, extra: Partial<FileRef> = {}): FileRef => ({ id, filename: `${id}.pdf`, size: 1000, contentType: "application/pdf", contentId: null, ...extra });
const msg = (id: string, files: FileRef[], extra: Partial<MessageView> = {}): MessageView =>
  ({ id, accountId: "a", from: [], to: [], cc: [], date: 0, unread: false, starred: false, draft: false, snippet: "", bodyHtml: "<p>x</p>", hasRemoteContent: false, files, ...extra }) as MessageView;
const thread = (messages: MessageView[]): ThreadDetail => ({ id: "t", accountId: "a", subject: "s", messages });

describe("attachment cursor", () => {
  const d = thread([msg("m0", [file("a"), file("b")]), msg("m1", []), msg("m2", [file("c")]), msg("m3", [])]);
  const all = new Set(["m0", "m1", "m2", "m3"]);

  it("lists every attachment in message order, then file order", () => {
    expect(conversationFiles(d).map((c) => `${c.messageId}/${c.file.id}`)).toEqual(["m0/a", "m0/b", "m2/c"]);
  });

  it("Space target: the current message's first file, else the newest open message's", () => {
    expect(spaceTarget(d, all, "m0")?.id).toBe("a");
    expect(spaceTarget(d, all, "m1")?.id).toBe("c");
    expect(spaceTarget(d, all, null)?.id).toBe("c");
    expect(spaceTarget(d, new Set(["m0", "m3"]), null)?.id).toBe("a");
    expect(spaceTarget(d, new Set(["m3"]), null)).toBeNull();
  });

  it("Space: focused chip previews; the target previews only on screen; else page down", () => {
    expect(spaceAction("b", "a", false)).toEqual({ kind: "preview", fileId: "b", focus: false });
    expect(spaceAction(null, "a", true)).toEqual({ kind: "preview", fileId: "a", focus: true });
    expect(spaceAction(null, "a", false)).toEqual({ kind: "page" });
    expect(spaceAction(null, null, false)).toEqual({ kind: "page" });
  });

  it("← / → and A step through every attachment, across messages, wrapping", () => {
    const fs = conversationFiles(d);
    expect(stepFile(fs, "a", 1)?.file.id).toBe("b");
    expect(stepFile(fs, "b", 1)?.file.id).toBe("c");
    expect(stepFile(fs, "c", 1)?.file.id).toBe("a");
    expect(stepFile(fs, "a", -1)?.file.id).toBe("c");
    expect(stepFile([], "a", 1)).toBeNull();
  });

  it("A with no chip focused: the current message's first file, else the nearest message's (newer on a tie)", () => {
    expect(attachmentHome(d, "m0")?.file.id).toBe("a");
    expect(attachmentHome(d, "m3")?.file.id).toBe("c");
    expect(attachmentHome(d, "m1")?.file.id).toBe("c");
    expect(attachmentHome(d, null)?.file.id).toBe("c");
    expect(attachmentHome(thread([msg("x", [])]), null)).toBeNull();
  });

  it("listed files leave out body images, an invitation's .ics, and cid images before the body loads", () => {
    const logo = file("logo", { filename: "logo.png", contentType: "image/png", contentId: "logo@x" });
    const shot = file("shot", { filename: "shot.png", contentType: "image/png", contentId: "shot@x" });
    const ics = file("ics", { filename: "invite.ics", contentType: "text/calendar" });
    const m = msg("m", [file("a"), logo, shot, ics], { bodyHtml: '<img data-pg-cid="logo@x">', invite: {} as MessageView["invite"] });
    expect(listedFiles(m).map((f) => f.id)).toEqual(["a", "shot"]);
    expect(listedFiles({ ...m, invite: null }).map((f) => f.id)).toEqual(["a", "shot", "ics"]);
    expect(listedFiles({ ...m, bodyHtml: null }).map((f) => f.id)).toEqual(["a"]);
  });

  it("drafts' files are not in the conversation set", () => {
    const t = thread([msg("m0", [file("a")]), msg("d", [file("z")], { draft: true })]);
    expect(conversationFiles(t).map((c) => c.file.id)).toEqual(["a"]);
  });
});

describe("file kinds and names", () => {
  it("kind by extension first, then content type", () => {
    expect(fileKind("Q3.XLSX")).toBe("sheet");
    expect(fileKind("scan", "application/pdf")).toBe("pdf");
    expect(fileKind("photo.heic")).toBe("image");
    expect(fileKind("deck.key")).toBe("slides");
    expect(fileKind("notes.docx", "application/octet-stream")).toBe("doc");
    expect(fileKind("bundle.zip")).toBe("archive");
    expect(fileKind("thing.bin", "application/octet-stream")).toBe("other");
  });
  it("labels never show a MIME type", () => {
    expect(kindLabel("a.pdf", "application/pdf")).toBe("PDF");
    expect(kindLabel("b.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")).toBe("Spreadsheet (XLSX)");
    expect(kindLabel("c.pkpass", "application/vnd.apple.pkpass")).toBe("PKPASS");
  });
  it("middle truncation keeps the end and the extension, so _A and _B differ", () => {
    const a = middleTruncate("Invoice_2026_11_HimalAgro_Trading_A.pdf");
    const b = middleTruncate("Invoice_2026_11_HimalAgro_Trading_B.pdf");
    expect(a).not.toBe(b);
    expect(a.endsWith("ading_A.pdf")).toBe(true);
    expect(a.length).toBeLessThanOrEqual(30);
    expect(a).toContain("…");
    expect(middleTruncate("short.pdf")).toBe("short.pdf");
    expect(middleTruncate("a_very_long_name_without_any_extension_at_all")).toMatch(/…n_at_all$/);
  });
  it("sizes in decimal MB, as the limit is stated", () => {
    expect(mb(18_240_000)).toBe("18 MB");
    expect(mb(4_250_000)).toBe("4.3 MB");
  });
});

describe("composer attachments", () => {
  const att = (id: string, extra: Partial<DraftAttachment> = {}): DraftAttachment => ({ id, filename: `${id}.pdf`, size: 1000, contentType: "application/pdf", path: `/f/${id}`, contentId: null, ...extra });
  const chip = (id: string, state: LocalAtt["state"], extra: Partial<LocalAtt> = {}): LocalAtt => ({ ...att(id), state, ...extra });

  it("a forward's attachments become chips on create, merged with files attached meanwhile; inline parts are not chips", () => {
    const server = [att("fwd1"), att("fwd2", { state: "fetching", path: null }), att("img", { contentId: "abc@peregrine.inline" })];
    const local = [chip("tmp-up", "uploading"), chip("tmp-bad", "error", { error: "Over the 25 MB limit" })];
    const out = mergeChips(server, local, isInlinePart);
    expect(out.map((c) => `${c.id}:${c.state}`)).toEqual(["fwd1:ready", "fwd2:fetching", "tmp-up:uploading", "tmp-bad:error"]);
    // The upload finished: its temp chip goes.
    expect(mergeChips([...server, att("up")], local, isInlinePart, ["tmp-up"]).map((c) => c.id)).toEqual(["fwd1", "fwd2", "up", "tmp-bad"]);
    // A forwarded original that gave up stays an error chip while the server still fetches it.
    const failed = [chip("fwd2", "error", { error: "Couldn’t download — Retry" })];
    expect(mergeChips(server, failed, isInlinePart).find((c) => c.id === "fwd2")?.state).toBe("error");
  });

  it("send holds, in order: uploading, fetching, original pending, over the limit, failed, preview quote", () => {
    const P = { sourcePending: true };
    expect(attachHold([chip("a", "uploading"), chip("b", "fetching")], P)).toEqual({ kind: "uploading" });
    expect(attachHold([chip("b", "fetching")], P)).toEqual({ kind: "fetching", name: "b.pdf" });
    expect(attachHold([], P)).toEqual({ kind: "pending", gaveUp: false });
    expect(attachHold([], { ...P, gaveUp: true })).toEqual({ kind: "pending", gaveUp: true });
    expect(attachHold([chip("a", "ready", { size: 18_000_000 }), chip("b", "ready", { size: 13_000_000 })])).toEqual({ kind: "over", total: 31_000_000 });
    // The body's inline images count toward the limit too.
    expect(attachHold([chip("a", "ready", { size: 22_000_000 })], { inlineBytes: 4_000_000 })).toEqual({ kind: "over", total: 26_000_000 });
    expect(attachTotal([chip("a", "ready", { size: 1_000 }), chip("q", "error", { size: 5 })], 500)).toBe(1_500);
    expect(attachHold([chip("a", "ready"), chip("q", "error")], { quotePreview: true })).toEqual({ kind: "failed", names: ["q.pdf"] });
    expect(attachHold([chip("a", "ready", { size: 24_999_999 })])).toBeNull();
    expect(attachHold([chip("a", "ready")], { quotePreview: true })).toEqual({ kind: "preview" });
    expect(twoStepHold({ kind: "preview" }) && twoStepHold({ kind: "pending", gaveUp: false }) && !twoStepHold({ kind: "uploading" })).toBe(true);
    expect(holdText({ kind: "preview" }, "⌘↵")).toContain("only a preview");
    expect(holdText({ kind: "over", total: 31_000_000 }, "⌘↵")).toBe("These attachments total 31 MB. The limit is 25 MB, so remove some to send.");
    expect(holdText({ kind: "failed", names: ["Quote.xlsx"] }, "⌘↵")).toBe("“Quote.xlsx” couldn’t be attached. Press ⌘↵ again to send without it, or remove it.");
  });
});
