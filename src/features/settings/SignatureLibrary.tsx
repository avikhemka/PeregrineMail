// Settings → Identities → Saved signatures (docs/m1-design.md "Signature library"): the
// signatures every identity can use, whatever the account (one pulled from Gmail can sign
// Microsoft 365 mail too). New / Edit / Rename / Duplicate / Delete here; each identity picks
// its defaults (new emails, replies & forwards) in its card (IdentitySignaturePickers).

import { useEffect, useMemo, useRef, useState } from "react";
import type { Identity } from "../../lib/api";
import { resolveHosted, toDisplay, toStored } from "../composer/hostedImages";
import { settingsApi, type ReplyChoice, type Signature } from "./api";
import { signatureSizeWarning } from "./signatureImport";
import { sourceLabel } from "./signatureCache";
import { Group, SaveNote, useSaver } from "./ui";
import { isImeKey } from "../../lib/keys";
import { useSettings } from "./store";
import { fontStack, type BodyFont } from "../composer/bodyFormat";

/** Rich signature editor: paste rich HTML (Outlook, a website) or images; saves on blur. */
export function SignatureEditor({
  html,
  label,
  onSave,
  autoFocus,
}: {
  html: string;
  label: string;
  onSave: (html: string) => void;
  autoFocus?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const last = useRef(html);
  const [live, setLive] = useState(html);
  /** The signature before "Match message font", while its Undo is offered. */
  const [undo, setUndo] = useState<string | null>(null);
  // Hosted images (e.g. a Gmail logo) are shown through the image proxy; the stored HTML keeps
  // their URL (hostedImages.ts).
  const display = useMemo(() => toDisplay(html), [html]);
  useEffect(() => {
    last.current = html;
    setLive(html);
  }, [html]);
  useEffect(() => resolveHosted(ref.current), [display]);
  useEffect(() => {
    if (autoFocus) ref.current?.focus();
  }, [autoFocus]);
  const { values } = useSettings();
  const sizeWarning = signatureSizeWarning(live);
  const fmt = (cmd: string, arg?: string) => {
    ref.current?.focus();
    document.execCommand(cmd, false, arg);
  };
  const save = () => {
    const out = toStored(ref.current?.innerHTML ?? "");
    const clean = out === "<br>" ? "" : out;
    if (clean !== last.current) {
      last.current = clean;
      onSave(clean);
    }
  };
  return (
    <>
      <div className="set-sig">
        <div className="set-sig-tools" role="toolbar" aria-label="Signature formatting">
          <button onMouseDown={(e) => e.preventDefault()} onClick={() => fmt("bold")} data-tip="Bold" data-keys="mod+b" aria-label="Bold">
            <b>B</b>
          </button>
          <button onMouseDown={(e) => e.preventDefault()} onClick={() => fmt("italic")} data-tip="Italic" data-keys="mod+i" aria-label="Italic">
            <i>I</i>
          </button>
          <button onMouseDown={(e) => e.preventDefault()} onClick={() => fmt("underline")} data-tip="Underline" data-keys="mod+u" aria-label="Underline">
            <u>U</u>
          </button>
          <button
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              const url = window.prompt("Link to", "https://");
              if (url && /^(https?:|mailto:)/i.test(url.trim())) fmt("createLink", url.trim());
            }}
            data-tip="Link"
            aria-label="Link"
          >
            ↗
          </button>
          <button onMouseDown={(e) => e.preventDefault()} onClick={() => fmt("removeFormat")} data-tip="Clear formatting" aria-label="Clear formatting">
            T<sub>×</sub>
          </button>
          <button
            className="set-sig-match"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              const el = ref.current;
              if (!el) return;
              const before = el.innerHTML;
              if (matchMessageFont(el, { family: values["compose.font"], size: values["compose.fontSize"] })) {
                save();
                setUndo(before);
              }
            }}
            data-tip="Rewrite the signature's fonts to the message font (Settings → Sending), so a closing line like “Best regards,” matches the email above it. Sizes far from the message size (a name, a small print line) stay. Undo puts it back."
          >
            Match message font
          </button>
        </div>
        <div
          ref={ref}
          className="set-sig-body"
          contentEditable
          suppressContentEditableWarning
          role="textbox"
          aria-multiline="true"
          aria-label={label}
          data-placeholder="Type or paste your signature — formatting and images are kept"
          dangerouslySetInnerHTML={{ __html: display }}
          onBlur={save}
          onInput={(e) => {
            setUndo(null);
            setLive(toStored((e.target as HTMLDivElement).innerHTML));
          }}
          onKeyDown={(e) => {
            if (e.metaKey && ["b", "i", "u"].includes(e.key.toLowerCase())) {
              e.preventDefault();
              fmt({ b: "bold", i: "italic", u: "underline" }[e.key.toLowerCase()]!);
            }
          }}
        />
      </div>
      {undo !== null && (
        <p className="set-help" role="status">
          The signature now uses the message font.{" "}
          <button
            className="set-link"
            onClick={() => {
              const el = ref.current;
              if (el) {
                el.innerHTML = undo;
                resolveHosted(el);
                save();
              }
              setUndo(null);
            }}
          >
            Undo
          </button>
        </p>
      )}
      {sizeWarning && (
        <p className="set-help is-warn" role="note">
          {sizeWarning}
        </p>
      )}
    </>
  );
}

/**
 * "Use message font": every font-family in the signature becomes the message font, letter
 * spacing goes, and a font size within a pixel or two of the message size becomes the message
 * size (the owner's "Best Regards," at 15px Geist next to a 14px Arial body). Sizes clearly
 * different on purpose stay. Returns whether anything changed.
 */
export function matchMessageFont(root: HTMLElement, font: BodyFont): boolean {
  let changed = false;
  const stack = fontStack(font.family);
  for (const el of root.querySelectorAll<HTMLElement>("[style], font[face], font[size]")) {
    const st = el.style;
    if (st.fontFamily && st.fontFamily !== stack) {
      st.fontFamily = stack;
      changed = true;
    }
    if (st.letterSpacing) {
      st.removeProperty("letter-spacing");
      changed = true;
    }
    const px = /^([\d.]+)px$/.exec(st.fontSize)?.[1];
    if (px && Number(px) !== font.size && Math.abs(Number(px) - font.size) <= 2) {
      st.fontSize = `${font.size}px`;
      changed = true;
    }
    if (el.tagName === "FONT" && el.hasAttribute("face")) {
      el.setAttribute("face", stack);
      changed = true;
    }
  }
  return changed;
}

/** Read-only rendering of a saved signature (hosted images through the proxy). */
function SignaturePreview({ html }: { html: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const display = useMemo(() => toDisplay(html), [html]);
  useEffect(() => resolveHosted(ref.current), [display]);
  if (!html.trim()) return <div className="set-sigl-preview is-empty">Empty — Edit to add text or paste one.</div>;
  return <div ref={ref} className="set-sigl-preview" aria-label="Preview" dangerouslySetInnerHTML={{ __html: display }} />;
}

export function SignatureLibrary({
  signatures,
  identities,
  editing,
  setEditing,
  onChanged,
}: {
  signatures: Signature[] | null;
  identities: Identity[];
  /** Id of the signature open in the editor (lifted: an identity's "New signature…" opens one). */
  editing: string | null;
  setEditing: (id: string | null) => void;
  onChanged: () => Promise<void>;
}) {
  const saver = useSaver();
  const create = () =>
    saver.run(async () => {
      const s = await settingsApi.signatureSave({ name: "New signature", html: "" });
      await onChanged();
      setEditing(s.id);
    });
  return (
    <Group title="Saved signatures" id="set-sigs" aside={<SaveNote state={saver.state} />}>
      <p className="set-help set-help--lead">
        Any address can use any of these — a signature pulled from Gmail can sign your Microsoft 365 mail too. Pick the defaults per address below; ⌥⌘S in the composer changes it for one email.
      </p>
      {signatures === null ? (
        <div className="set-skel" aria-busy="true" aria-label="Loading signatures">
          <span />
        </div>
      ) : (
        <ul className="set-sigl" aria-label="Saved signatures">
          {signatures.length === 0 && <li className="set-rules-empty">No saved signatures yet. Add one, or Refresh from Gmail.</li>}
          {signatures.map((s) => (
            <SignatureRow key={s.id} sig={s} identities={identities} editing={editing === s.id} setEditing={(on) => setEditing(on ? s.id : null)} onChanged={onChanged} saver={saver} />
          ))}
        </ul>
      )}
      <button className="set-btn set-btn--quiet set-add" onClick={() => void create()} data-tip="A new saved signature (paste one from Outlook, or type it)">
        + New signature
      </button>
    </Group>
  );
}

function SignatureRow({
  sig,
  identities,
  editing,
  setEditing,
  onChanged,
  saver,
}: {
  sig: Signature;
  identities: Identity[];
  editing: boolean;
  setEditing: (on: boolean) => void;
  onChanged: () => Promise<void>;
  saver: ReturnType<typeof useSaver>;
}) {
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(sig.name);
  const [confirmDel, setConfirmDel] = useState(false);
  useEffect(() => setName(sig.name), [sig.name]);
  const users = sig.usedBy.map((id) => identities.find((i) => i.id === id)?.email).filter((e): e is string => !!e);
  const run = (fn: () => Promise<unknown>) =>
    saver.run(async () => {
      await fn();
      await onChanged();
    });
  const rename = () => {
    setRenaming(false);
    const n = name.trim();
    if (n && n !== sig.name) void run(() => settingsApi.signatureSave({ id: sig.id, name: n }));
    else setName(sig.name);
  };
  const del = () => void run(() => settingsApi.signatureDelete(sig.id));
  return (
    <li className={`set-id set-sigl-row${editing ? " is-editing" : ""}`} data-signature-id={sig.id}>
      <div className="set-id-head">
        {renaming ? (
          <input
            className="set-field set-sigl-name-input"
            autoFocus
            aria-label="Signature name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            onBlur={rename}
            onKeyDown={(e) => {
              if (isImeKey(e.nativeEvent)) return;
              if (e.key === "Enter") (e.target as HTMLInputElement).blur();
              if (e.key === "Escape") {
                e.stopPropagation();
                setName(sig.name);
                setRenaming(false);
              }
            }}
          />
        ) : (
          <span className="set-id-email set-sigl-name" data-tip={sig.name}>
            {sig.name}
          </span>
        )}
        <span className="set-pill" data-tip={sig.source.startsWith("gmail:") ? "Imported from Gmail. Refresh from Gmail updates it unless you edit it here." : "Made here"}>
          {sourceLabel(sig.source)}
        </span>
        <button className="set-hover-act" onClick={() => setEditing(!editing)} data-tip={editing ? "Close the editor (changes are saved)" : "Edit this signature"}>
          {editing ? "Done" : "Edit"}
        </button>
        <button className="set-hover-act" onClick={() => setRenaming(true)} data-tip="Rename">
          Rename
        </button>
        <button className="set-hover-act" onClick={() => void run(() => settingsApi.signatureDuplicate(sig.id))} data-tip="Make a copy to change without touching this one">
          Duplicate
        </button>
        {confirmDel ? (
          <span className="set-confirm-inline">
            Used by {users.join(", ")} — they’ll have no signature. Delete?
            <button className="set-btn set-btn--danger set-btn--tiny" onClick={del}>
              Delete
            </button>
            <button className="set-btn set-btn--quiet set-btn--tiny" onClick={() => setConfirmDel(false)}>
              Keep
            </button>
          </span>
        ) : (
          <button
            className="set-hover-act set-hover-act--danger"
            onClick={() => (users.length ? setConfirmDel(true) : del())}
            data-tip={sig.source.startsWith("gmail:") ? "Delete (a later Gmail import won’t bring it back)" : "Delete"}
          >
            Delete
          </button>
        )}
      </div>
      {editing ? (
        <SignatureEditor html={sig.html} label={`Signature ${sig.name}`} autoFocus onSave={(html) => void run(() => settingsApi.signatureSave({ id: sig.id, html }))} />
      ) : (
        <SignaturePreview html={sig.html} />
      )}
      <p className="set-help set-sigl-used">{users.length ? `Default for ${users.join(", ")}` : "Not a default for any address"}</p>
    </li>
  );
}

const NEW = "__new";

/** An identity's two defaults: new emails, and replies & forwards. "New signature…" makes
 *  an empty saved signature named after the address, picks it and opens it in the editor. */
export function IdentitySignaturePickers({
  ident,
  signatures,
  onChanged,
  onEdit,
}: {
  ident: Identity;
  signatures: Signature[] | null;
  onChanged: () => Promise<void>;
  onEdit: (signatureId: string) => void;
}) {
  const saver = useSaver();
  const list = signatures ?? [];
  const newId = ident.signatureId ?? null;
  const reply: ReplyChoice = ident.replySameAsNew === false ? (ident.replySignatureId ?? "none") : "same";
  // `replyOnly`: the reply picker leaves the new-email choice alone (a never-chosen one stays
  // never chosen, so a Gmail import can still assign it).
  const set = (n: string | null, r: ReplyChoice, replyOnly = false) =>
    saver.run(async () => {
      let nn = n;
      let rr = r;
      let created: string | null = null;
      if (nn === NEW || rr === NEW) {
        const s = await settingsApi.signatureSave({ name: ident.email, html: "" });
        created = s.id;
        if (nn === NEW) nn = s.id;
        if (rr === NEW) rr = s.id;
      }
      await settingsApi.identitySetSignatures(ident.id, nn, rr, replyOnly);
      await onChanged();
      if (created) onEdit(created);
    });
  const options = list.map((s) => (
    <option key={s.id} value={s.id}>
      {s.name}
    </option>
  ));
  return (
    <>
      <label className="set-id-field">
        <span>New emails</span>
        <span className="set-sigpick">
          <select className="set-field set-select" aria-label={`Signature for new emails from ${ident.email}`} value={newId ?? ""} onChange={(e) => void set(e.target.value || null, reply)}>
            <option value="">No signature</option>
            {options}
            <option value={NEW}>New signature…</option>
          </select>
          <SaveNote state={saver.state} />
        </span>
      </label>
      <label className="set-id-field">
        <span>Replies & forwards</span>
        <select className="set-field set-select" aria-label={`Signature for replies and forwards from ${ident.email}`} value={reply} onChange={(e) => void set(newId, e.target.value, true)}>
          <option value="same">Same as new emails</option>
          <option value="none">No signature</option>
          {options}
          <option value={NEW}>New signature…</option>
        </select>
      </label>
    </>
  );
}

