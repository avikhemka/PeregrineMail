// Settings › Compose › Signatures (docs/m1-design.md "Signature library"): one row per saved
// signature (click or ↵ edits it in place; ⋯ renames, duplicates, deletes), "New signature…" with
// Import from Gmail in its ⋯, and "Used for": which signature each address starts new mail and
// replies with. Any address can use any signature, whatever the account.

import { useEffect, useMemo, useRef, useState } from "react";
import type { Identity } from "../../lib/api";
import type { AccountLive } from "../../app/data";
import { isImeKey } from "../../lib/keys";
import { fontStack, type BodyFont } from "../composer/bodyFormat";
import { resolveHosted, toDisplay, toStored } from "../composer/hostedImages";
import { settingsApi, type ReplyChoice, type Signature } from "./api";
import { refreshFromGmail, useSignatureImports } from "./identityData";
import { signaturePreview } from "./signatureCache";
import { importStatusLine, signatureSizeWarning, type SignatureImportStatus } from "./signatureImport";
import { useSettings } from "./store";
import { Confirm, Empty, Row, RowMenu, Select, Skeleton, useSaver, type MenuItem } from "./ui";

/** Rich signature editor: paste rich HTML (Outlook, a website) or images; saves on blur. */
export function SignatureEditor({ html, label, onSave, autoFocus }: { html: string; label: string; onSave: (html: string) => void; autoFocus?: boolean }) {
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
          aria-label="Match message font"
          data-tip="Use your message font instead of the signature’s own."
        >
          Aa
        </button>
        {undo !== null && (
          <span className="set-sig-undo" role="status">
            Font matched ·{" "}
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
          </span>
        )}
      </div>
      <div
        ref={ref}
        className="set-sig-body"
        contentEditable
        suppressContentEditableWarning
        role="textbox"
        aria-multiline="true"
        aria-label={label}
        data-placeholder="Type or paste a signature"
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
      {sizeWarning && (
        <div className="set-row-err is-warn" role="note">
          {sizeWarning}
        </div>
      )}
    </div>
  );
}

/**
 * "Match message font": every font-family in the signature becomes the message font, letter
 * spacing goes, and a font size within a pixel or two of the message size becomes the message
 * size. Sizes clearly different on purpose stay. Returns whether anything changed.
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

/** The Gmail address a signature was imported for ("gmail:a@b.com" → "a@b.com"). */
const gmailAddress = (sig: Signature) => (sig.source.startsWith("gmail:") ? sig.source.slice(6).toLowerCase() : null);

/** The library rows: each signature, then "New signature…" (⋯ Import from Gmail per Google account). */
export function SignatureRows({
  signatures,
  identities,
  accounts,
  editing,
  setEditing,
  onChanged,
}: {
  signatures: Signature[] | null;
  identities: Identity[];
  accounts: AccountLive[];
  /** Id of the signature open in the editor (lifted: "Used for" › New signature… opens one). */
  editing: string | null;
  setEditing: (id: string | null) => void;
  onChanged: () => Promise<void>;
}) {
  const saver = useSaver();
  const imports = useSignatureImports(onChanged);
  const [replace, setReplace] = useState<{ accountId: string; addresses: string[] } | null>(null);
  const google = accounts.filter((a) => a.provider === "google");
  const differs = new Set(Object.values(imports.byAccount).flatMap((s) => s.gmailDiffers.map((x) => x.toLowerCase())));
  const running = Object.values(imports.byAccount).some((s) => s.state === "running");
  const failed = Object.values(imports.byAccount).find((s) => s.state === "error" && s.error);
  const importFrom = (accountId: string) => void refreshFromGmail((o) => imports.refresh(accountId, o), (addresses) => setReplace({ accountId, addresses }));
  const create = () =>
    saver.run(async () => {
      const s = await settingsApi.signatureSave({ name: "New signature", html: "" });
      await onChanged();
      setEditing(s.id);
    });
  if (signatures === null) return <Skeleton label="Loading signatures" />;
  return (
    <>
      {signatures.length === 0 && <Empty>No signatures yet</Empty>}
      {signatures.map((s) => (
        <SignatureRow
          key={s.id}
          sig={s}
          identities={identities}
          editing={editing === s.id}
          setEditing={(on) => setEditing(on ? s.id : null)}
          onChanged={onChanged}
          gmailDiffers={!!gmailAddress(s) && differs.has(gmailAddress(s)!)}
          onUpdateFromGmail={() => {
            const a = gmailAddress(s);
            const acc = Object.values(imports.byAccount).find((x) => x.gmailDiffers.some((d) => d.toLowerCase() === a));
            if (acc) void imports.refresh(acc.accountId, true);
          }}
        />
      ))}
      {replace ? (
        <Confirm
          text={`Replace your edited copy for ${replace.addresses.join(", ")} with Gmail’s?`}
          action="Replace"
          onCancel={() => setReplace(null)}
          onConfirm={() => {
            void imports.refresh(replace.accountId, true);
            setReplace(null);
          }}
        />
      ) : (
        <Row
          id="compose.sigNew"
          label={
            <button type="button" className="set-row-btn" onClick={() => void create()}>
              New signature…
            </button>
          }
          tip={google.length ? google.map((a) => `${google.length > 1 ? `${a.email}: ` : ""}${importStatusLine(imports.byAccount[a.id]).text}`).join("\n") : undefined}
          value={running ? "Importing from Gmail…" : undefined}
          state={failed ? { kind: "error", reason: failed.error!.message, n: failed.updated } : saver.state}
          menu={
            google.length > 0 ? (
              <RowMenu
                label="Import from Gmail"
                items={google.map((a): MenuItem => ({ label: google.length > 1 ? `Import from Gmail: ${a.email}` : "Import from Gmail", disabled: imports.byAccount[a.id]?.state === "running", onSelect: () => importFrom(a.id) }))}
              />
            ) : undefined
          }
        />
      )}
    </>
  );
}

function SignatureRow({
  sig,
  identities,
  editing,
  setEditing,
  onChanged,
  gmailDiffers,
  onUpdateFromGmail,
}: {
  sig: Signature;
  identities: Identity[];
  editing: boolean;
  setEditing: (on: boolean) => void;
  onChanged: () => Promise<void>;
  gmailDiffers: boolean;
  onUpdateFromGmail: () => void;
}) {
  const saver = useSaver();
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
  if (confirmDel)
    return (
      <Confirm
        text={`Delete “${sig.name}”? ${users.length === 1 ? "1 address" : `${users.length} addresses`} will have no signature.`}
        action="Delete"
        onCancel={() => setConfirmDel(false)}
        onConfirm={() => {
          setConfirmDel(false);
          del();
        }}
      />
    );
  const items: MenuItem[] = [
    { label: editing ? "Close editor" : "Edit", onSelect: () => setEditing(!editing) },
    { label: "Rename", onSelect: () => setRenaming(true) },
    { label: "Duplicate", onSelect: () => void run(() => settingsApi.signatureDuplicate(sig.id)) },
    ...(gmailDiffers ? [{ label: "Update from Gmail", onSelect: onUpdateFromGmail }] : []),
    { label: "Delete…", danger: true, onSelect: () => (users.length ? setConfirmDel(true) : del()) },
  ];
  return (
    <div className={`set-sig-row${editing ? " is-open" : ""}`} data-signature-id={sig.id}>
      <Row
        id={`compose.signature:${sig.id}`}
        tip={null}
        state={saver.state}
        label={
          renaming ? (
            <input
              className="set-field set-field--text"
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
            <button type="button" className="set-row-btn" aria-expanded={editing} onClick={() => setEditing(!editing)}>
              {sig.name}
            </button>
          )
        }
        value={
          <>
            {gmailDiffers && (
              <span className="set-pill set-pill--warn" data-tip="Gmail’s copy has changed; update from the ⋯ menu.">
                Gmail differs
              </span>
            )}
            {sig.source.startsWith("gmail:") && !gmailDiffers && <span className="set-pill">Gmail</span>}
            {!editing && <span className="set-sig-peek">{signaturePreview(sig.html, 60) || "Empty"}</span>}
          </>
        }
        menu={<RowMenu label={`More for ${sig.name}`} items={items} />}
      />
      {editing && (
        <div className="set-fold-body">
          <SignatureEditor html={sig.html} label={`Signature ${sig.name}`} autoFocus onSave={(html) => void run(() => settingsApi.signatureSave({ id: sig.id, html }))} />
        </div>
      )}
    </div>
  );
}

const NEW = "__new";

/** "Used for": an address's two defaults, new emails and replies & forwards. "New signature…"
 *  makes an empty signature named after the address, picks it and opens it in the editor. */
export function IdentitySignaturePickers({
  ident,
  provider,
  signatures,
  onChanged,
  onEdit,
}: {
  ident: Identity;
  provider?: string;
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
  const sigOpts = list.map((s) => ({ value: s.id as string, label: s.name }));
  const microsoft = provider === "microsoft";
  return (
    <Row
      id={`compose.sigDefaults:${ident.id}`}
      label={ident.email}
      tip={microsoft ? "Outlook doesn’t share its signature; create one here." : null}
      state={saver.state}
    >
      <Select<string>
        size="sm"
        label={`Signature for new emails from ${ident.email}`}
        value={newId ?? ""}
        options={[{ value: "", label: "No signature" }, ...sigOpts, { value: NEW, label: "New signature…" }]}
        onChange={(v) => void set(v || null, reply)}
      />
      <Select<string>
        size="sm"
        label={`Signature for replies and forwards from ${ident.email}`}
        value={reply}
        options={[{ value: "same", label: "Same as new" }, { value: "none", label: "No signature" }, ...sigOpts, { value: NEW, label: "New signature…" }]}
        onChange={(v) => void set(newId, v, true)}
      />
    </Row>
  );
}

export type { SignatureImportStatus };
