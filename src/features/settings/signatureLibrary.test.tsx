// Signature library: Settings → Identities (saved signatures, per-address pickers), the
// composer's "Change signature…" picker and per-kind defaults, and the browser mock.
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { Identity } from "../../lib/api";
import { IdentitySignaturePickers, SignatureLibrary } from "./SignatureLibrary";
import { signaturePreview, sourceLabel } from "./signatureCache";
import type { Signature } from "./api";
import { pickerKey, SignaturePicker } from "../composer/SignaturePicker";
import { applySignature, signatureFor, signatureIdFor } from "../composer/signature";
import { switchFrom } from "../composer/model";

const GMAIL: Signature = { id: "s-g", name: "Gmail · sam@northwind.dev", html: '<p><b>Sam</b><br>Northwind</p><img src="data:image/png;base64,iVBORw0KGgo=" alt="">', source: "gmail:sam@northwind.dev", updatedAt: 1, usedBy: ["g1", "m1"] };
const SHORT: Signature = { id: "s-short", name: "Short", html: "<p>— Sam</p>", source: "manual", updatedAt: 1, usedBy: [] };
const G: Identity = { id: "g1", accountId: "g", email: "sam@northwind.dev", name: "Sam", signatureHtml: GMAIL.html, replySignatureHtml: GMAIL.html, signatureId: "s-g", replySignatureId: null, replySameAsNew: true, isDefault: true, accountDefault: true };
const M: Identity = { id: "m1", accountId: "m", email: "s@larkhill.co", name: "Sam", signatureHtml: "", replySignatureHtml: GMAIL.html, signatureId: null, replySignatureId: "s-g", replySameAsNew: false, isDefault: false, accountDefault: true };
const noop = async () => {};

describe("Settings → saved signatures", () => {
  it("lists every saved signature with its source, a preview and who uses it", () => {
    const html = renderToStaticMarkup(<SignatureLibrary signatures={[GMAIL, SHORT]} identities={[G, M]} editing={null} setEditing={() => {}} onChanged={noop} />);
    expect(html).toContain("Saved signatures");
    expect(html).toContain("Gmail · sam@northwind.dev");
    expect(html).toContain("From Gmail (sam@northwind.dev)");
    expect(html).toContain("Saved here");
    expect(html).toContain("Default for sam@northwind.dev, s@larkhill.co");
    expect(html).toContain("Not a default for any address");
    for (const act of ["Edit", "Rename", "Duplicate", "Delete", "+ New signature"]) expect(html).toContain(`>${act}<`);
    // Preview renders the HTML (pasted image included), not an editor.
    expect(html).toContain('class="set-sigl-preview"');
    expect(html).toContain("<b>Sam</b>");
    expect(html).toContain('src="data:image/png;base64,iVBORw0KGgo="');
    expect(html).not.toContain("contentEditable");
  });

  it("opens the rich editor for the signature being edited, with the size warning", () => {
    const big: Signature = { ...SHORT, html: `<p>x</p><img src="data:image/png;base64,${"A".repeat(60 * 1024)}">` };
    const html = renderToStaticMarkup(<SignatureLibrary signatures={[big]} identities={[]} editing={big.id} setEditing={() => {}} onChanged={noop} />);
    expect(html).toContain(`contentEditable="true"`);
    expect(html).toContain('aria-label="Signature Short"');
    expect(html).toContain(">Done<");
    expect(html).toContain("is sent with every email");
  });

  it("shows loading and empty states", () => {
    expect(renderToStaticMarkup(<SignatureLibrary signatures={null} identities={[]} editing={null} setEditing={() => {}} onChanged={noop} />)).toContain("Loading signatures");
    expect(renderToStaticMarkup(<SignatureLibrary signatures={[]} identities={[]} editing={null} setEditing={() => {}} onChanged={noop} />)).toContain("No saved signatures yet");
  });

  it("each address picks new-email and reply defaults from the library", () => {
    const g = renderToStaticMarkup(<IdentitySignaturePickers ident={G} signatures={[GMAIL, SHORT]} onChanged={noop} onEdit={() => {}} />);
    expect(g).toContain('aria-label="Signature for new emails from sam@northwind.dev"');
    expect(g).toContain('aria-label="Signature for replies and forwards from sam@northwind.dev"');
    expect(g).toMatch(/<option value="s-g" selected="">Gmail · sam@northwind.dev<\/option>/);
    expect(g).toMatch(/<option value="same" selected="">Same as new emails<\/option>/);
    expect(g).toContain("New signature…");
    // Microsoft 365: no signature for new mail, the Gmail one for replies.
    const m = renderToStaticMarkup(<IdentitySignaturePickers ident={M} signatures={[GMAIL, SHORT]} onChanged={noop} onEdit={() => {}} />);
    expect(m).toMatch(/<option value="" selected="">No signature<\/option>/);
    const reply = m.slice(m.indexOf("replies and forwards"));
    expect(reply).toMatch(/<option value="s-g" selected="">/);
    // Replies: none by choice.
    const none = renderToStaticMarkup(<IdentitySignaturePickers ident={{ ...M, replySignatureId: null }} signatures={[GMAIL]} onChanged={noop} onEdit={() => {}} />);
    expect(none.slice(none.indexOf("replies and forwards"))).toMatch(/<option value="none" selected="">No signature<\/option>/);
  });

  it("previews and labels", () => {
    expect(signaturePreview(GMAIL.html)).toBe("Sam · Northwind · [image]");
    expect(signaturePreview("<p>a &amp; b</p><p></p><p>c</p>")).toBe("a & b · c");
    expect(signaturePreview(`<p>${"x".repeat(200)}</p>`, 10)).toBe(`${"x".repeat(9)}…`);
    expect(sourceLabel("manual")).toBe("Saved here");
  });
});

describe("composer: signature per kind and for this email", () => {
  it("uses the new-email default for new mail and the reply default for replies / forwards", () => {
    expect(signatureFor(M, "new")).toBe("");
    expect(signatureFor(M, "reply")).toBe(GMAIL.html);
    expect(signatureFor(M, "forward")).toBe(GMAIL.html);
    expect(signatureFor({ signatureHtml: "<p>a</p>" }, "replyAll")).toBe("<p>a</p>"); // older payloads
    expect(signatureIdFor(M, "new")).toBeNull();
    expect(signatureIdFor(M, "reply")).toBe("s-g");
    expect(signatureIdFor(G, "replyAll")).toBe("s-g");
  });

  it("switching From in a reply takes the new address's reply default (inline image kept as data: for the core)", () => {
    const body = `<p>Hi</p><div data-peregrine-signature="${G.email}">${G.signatureHtml}</div><div data-peregrine-quote="reply"><blockquote>q</blockquote></div>`;
    const r = switchFrom(body, M, "reply");
    expect(r.bodyHtml).toBe(`<p>Hi</p><div data-peregrine-signature="${M.email}">${GMAIL.html}</div><div data-peregrine-quote="reply"><blockquote>q</blockquote></div>`);
    const n = switchFrom(body, M, "new");
    expect(n.bodyHtml).toBe(`<p>Hi</p><div data-peregrine-quote="reply"><blockquote>q</blockquote></div>`);
    // A saved signature applied to text the user wrote never touches that text.
    expect(applySignature("<p>Mine</p>", { email: "x@y.z", signatureHtml: SHORT.html })).toBe(`<p>Mine</p><div data-peregrine-signature="x@y.z">${SHORT.html}</div>`);
  });

  it("picker: No signature first, the one in the email checked, saved ones with a preview", () => {
    const html = renderToStaticMarkup(<SignaturePicker signatures={[GMAIL, SHORT]} current="s-short" onPick={() => {}} onClose={() => {}} onBlur={() => {}} />);
    const opts = [...html.matchAll(/class="sig-opt-name">([^<]*)</g)].map((m) => m[1]);
    expect(opts).toEqual(["No signature", "Gmail · sam@northwind.dev", "Short"]);
    expect(html).toContain('aria-label="Signature for this email"');
    // The current one is the active (selected) option.
    expect(html).toMatch(/aria-selected="true" class="sig-opt is-active"[^>]*><span class="sig-opt-name">Short/);
    expect(html).toContain("Sam · Northwind · [image]");
    const none = renderToStaticMarkup(<SignaturePicker signatures={[]} current={null} onPick={() => {}} onClose={() => {}} onBlur={() => {}} />);
    expect(none).toContain("No saved signatures yet");
    expect(none).toMatch(/aria-selected="true" class="sig-opt is-active"[^>]*><span class="sig-opt-name">No signature/);
  });

  it("picker keys: ↑/↓ and ⌃P/⌃N move (clamped), ↵ picks, Esc closes, others pass through", () => {
    expect(pickerKey({ key: "ArrowDown" }, 0, 3)).toEqual({ move: 1 });
    expect(pickerKey({ key: "ArrowDown" }, 2, 3)).toEqual({ move: 2 });
    expect(pickerKey({ key: "n", ctrlKey: true }, 1, 3)).toEqual({ move: 2 });
    expect(pickerKey({ key: "ArrowUp" }, 0, 3)).toEqual({ move: 0 });
    expect(pickerKey({ key: "p", ctrlKey: true }, 2, 3)).toEqual({ move: 1 });
    expect(pickerKey({ key: "Enter" }, 1, 3)).toEqual({ pick: 1 });
    expect(pickerKey({ key: "Escape" }, 1, 3)).toEqual({ close: true });
    expect(pickerKey({ key: "a" }, 1, 3)).toBeNull();
    expect(pickerKey({ key: "n" }, 1, 3)).toBeNull();
  });
});

describe("browser mock: signature library", () => {
  it("seeds from identity signatures, CRUD, per-address defaults with reply fallback, delete-in-use falls back to none", async () => {
    const { mockBackend } = await import("../../lib/mock");
    type Ident = Identity;
    const ids = async () => mockBackend.invoke<Ident[]>("identities_list");
    const list = async () => mockBackend.invoke<Signature[]>("signatures_list");
    const seeded = await list();
    expect(seeded.length).toBeGreaterThan(0);
    const first = (await ids())[0];
    expect(first.signatureId).toBeTruthy();
    expect(first.replySameAsNew).toBe(true);
    expect(first.replySignatureHtml).toBe(first.signatureHtml);

    const made = await mockBackend.invoke<Signature>("signature_save", { signature: { name: "  ", html: "<p>Reply sig</p>" } });
    expect(made.name).toBe("Untitled signature");
    const renamed = await mockBackend.invoke<Signature>("signature_save", { signature: { id: made.id, name: "Replies" } });
    expect([renamed.name, renamed.html]).toEqual(["Replies", "<p>Reply sig</p>"]);
    const copy = await mockBackend.invoke<Signature>("signature_duplicate", { id: made.id });
    expect(copy.name).toBe("Replies copy");

    // Replies use "Replies"; new mail keeps its own.
    await mockBackend.invoke("identity_set_signatures", { id: first.id, signatureId: first.signatureId, reply: made.id });
    let me = (await ids()).find((i) => i.id === first.id)!;
    expect(me.signatureHtml).toBe(first.signatureHtml);
    expect(me.replySignatureHtml).toBe("<p>Reply sig</p>");
    expect((await list()).find((s) => s.id === made.id)!.usedBy).toEqual([first.id]);
    await expect(mockBackend.invoke("identity_set_signatures", { id: first.id, signatureId: "nope", reply: "same" })).rejects.toMatchObject({ code: "not-found" });

    // Delete it: replies fall back to none (not to the new-email one).
    expect(await mockBackend.invoke<string[]>("signature_delete", { id: made.id })).toEqual([first.id]);
    me = (await ids()).find((i) => i.id === first.id)!;
    expect(me.replySignatureHtml).toBe("");
    expect(me.replySameAsNew).toBe(false);
    expect(me.signatureHtml).toBe(first.signatureHtml);
    // keepNew: only the reply choice changes; the new-email choice is left as it is.
    await mockBackend.invoke("identity_set_signatures", { id: first.id, signatureId: null, reply: copy.id, keepNew: true });
    me = (await ids()).find((i) => i.id === first.id)!;
    expect([me.signatureId, me.signatureHtml, me.replySignatureHtml]).toEqual([first.signatureId, first.signatureHtml, "<p>Reply sig</p>"]);
    // Same as new again.
    await mockBackend.invoke("identity_set_signatures", { id: first.id, signatureId: first.signatureId, reply: "same" });
    me = (await ids()).find((i) => i.id === first.id)!;
    expect(me.replySignatureHtml).toBe(first.signatureHtml);
  }, 10_000);
});
