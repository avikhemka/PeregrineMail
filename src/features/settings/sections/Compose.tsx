// Settings › Compose: signatures and which address uses which, the message font, undo send, send
// and mark done, snippets (CMP-11) and late scheduled sends.

import { useState, useSyncExternalStore } from "react";
import { useAppData } from "../../../app/data";
import { BODY_FONTS, BODY_SIZES } from "../../composer/bodyFormat";
import { useIdentityData } from "../identityData";
import { registerSettingsGroup } from "../registry";
import type { Snippet } from "../schema";
import { IdentitySignaturePickers, SignatureRows } from "../SignatureLibrary";
import { Confirm, Empty, Fold, NumberField, Row, RowMenu, Select, Skeleton, Switch, useSetting } from "../ui";

// The signature open in the editor, shared by "Signatures" and "Used for" (New signature… opens it).
let editing: string | null = null;
const subs = new Set<() => void>();
const setEditing = (id: string | null) => {
  editing = id;
  for (const f of subs) f();
  if (id) requestAnimationFrame(() => document.querySelector(`[data-signature-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "nearest" }));
};
const useEditing = () =>
  useSyncExternalStore(
    (f) => (subs.add(f), () => void subs.delete(f)),
    () => editing,
    () => editing,
  );

registerSettingsGroup({
  id: "compose.signatures",
  section: "compose",
  order: 10,
  title: "Signatures",
  rows: [
    { id: "compose.signatures", label: "Signatures", keywords: ["signature", "sign-off", "footer", "gmail import"] },
    { id: "compose.sigNew", label: "New signature…", tip: "Import from Gmail is in the ⋯ menu; edits here don’t sync back.", keywords: ["gmail", "import", "signature"] },
  ],
  render: () => <Signatures />,
});

registerSettingsGroup({
  id: "compose.sigDefaults",
  section: "compose",
  order: 20,
  title: "Used for",
  rows: [{ id: "compose.sigDefaults", label: "Signature per address", tip: "The signature each address starts new mail and replies with.", keywords: ["default signature", "replies", "forwards"] }],
  render: () => <UsedFor />,
});

registerSettingsGroup({
  id: "compose.writing",
  section: "compose",
  order: 30,
  title: "Writing",
  rows: [
    { id: "compose.font", label: "Font", tip: "What recipients see, and what the composer shows.", keywords: ["typeface", "message font"], keys: ["compose.font"] },
    { id: "compose.fontSize", label: "Size", keywords: ["font size", "text size"], keys: ["compose.fontSize"] },
    { id: "compose.undoSend", label: "Undo send", tip: "Holds each send this long so you can take it back.", keywords: ["unsend", "delay", "cancel send"], keys: ["undoSendSeconds"], palette: true },
    { id: "compose.sendAndMarkDone", label: "Send and mark done", tip: "⌘↵ on a reply sends and marks it done, ⌘⇧↵ just sends; switched off, the two keys swap.", keywords: ["archive", "done"], keys: ["compose.sendAndMarkDone"] },
    { id: "compose.snippets", label: "Snippets", tip: "Type ; and the trigger in a message, then Space, to insert the text.", keywords: ["templates", "canned", "text expansion"], keys: ["compose.snippets"], palette: true },
    { id: "compose.snippetNew", label: "New snippet…", keywords: ["add snippet", "template"], fold: "compose.snippets" },
    { id: "compose.lateSends", label: "Ask before late sends", tip: "If the Mac slept through a scheduled send, ask before sending it this late.", keywords: ["scheduled", "send later", "asleep"], keys: ["sendLateThresholdMinutes"] },
  ],
  render: () => <Writing />,
});

function Signatures() {
  const { accounts } = useAppData();
  const { identities, signatures, reload } = useIdentityData();
  const cur = useEditing();
  return (
    <div data-setting-id="compose.signatures">
      <SignatureRows signatures={signatures} identities={identities ?? []} accounts={accounts ?? []} editing={cur} setEditing={setEditing} onChanged={reload} />
    </div>
  );
}

function UsedFor() {
  const { accounts } = useAppData();
  const { identities, signatures, reload } = useIdentityData();
  if (!identities) return <Skeleton label="Loading addresses" />;
  if (!identities.length) return <Empty>No addresses yet</Empty>;
  const provider = (accountId: string) => accounts?.find((a) => a.id === accountId)?.provider;
  return (
    <div data-setting-id="compose.sigDefaults">
      <div className="set-row set-row--cols" aria-hidden="true">
        <div className="set-row-line">
          <span />
          <span className="set-row-ctl">
            <span className="set-col-h">New</span>
            <span className="set-col-h">Replies</span>
          </span>
        </div>
      </div>
      {identities.map((i) => (
        <IdentitySignaturePickers key={i.id} ident={i} provider={provider(i.accountId)} signatures={signatures} onChanged={reload} onEdit={setEditing} />
      ))}
    </div>
  );
}

const LATE_PRESETS: [number, string][] = [
  [15, "15 min"],
  [60, "1 hour"],
  [180, "3 hours"],
  [1440, "1 day"],
];
const CUSTOM = -1;

function Writing() {
  const font = useSetting("compose.font");
  const size = useSetting("compose.fontSize");
  const undo = useSetting("undoSendSeconds");
  const done = useSetting("compose.sendAndMarkDone");
  const snippets = useSetting("compose.snippets").value;
  return (
    <>
      <Row id="compose.font" state={font.state}>
        <Select label="Font" value={font.value} options={BODY_FONTS.map((f) => ({ value: f.id, label: f.label, style: { fontFamily: f.stack } }))} onChange={(v) => void font.set(v)} />
      </Row>
      <Row id="compose.fontSize" state={size.state}>
        <Select<number> label="Size" value={size.value} options={BODY_SIZES.map((n) => ({ value: n, label: `${n} px` }))} onChange={(v) => void size.set(v)} />
      </Row>
      <Row id="compose.undoSend" state={undo.state}>
        <NumberField label="Undo send seconds" value={undo.value} min={0} max={30} unit={undo.value === 0 ? "Off" : "s"} onCommit={(n) => void undo.set(n)} />
      </Row>
      <Row id="compose.sendAndMarkDone" state={done.state}>
        <Switch label="Send and mark done" checked={done.value} onChange={(v) => void done.set(v)} />
      </Row>
      <Fold id="compose.snippets" rowId="compose.snippets" label="Snippets" count={snippets.length || undefined}>
        {() => <Snippets />}
      </Fold>
      <LateSends />
    </>
  );
}

function LateSends() {
  const late = useSetting("sendLateThresholdMinutes");
  const preset = LATE_PRESETS.some(([m]) => m === late.value);
  const [custom, setCustom] = useState(!preset);
  return (
    <Row id="compose.lateSends" state={late.state}>
      {(custom || !preset) && <NumberField label="Minutes late" value={late.value} unit="min" min={1} max={10080} onCommit={(n) => void late.set(n)} />}
      <Select<number>
        size="sm"
        label="Ask before late sends"
        value={custom || !preset ? CUSTOM : late.value}
        options={[...LATE_PRESETS.map(([value, label]) => ({ value, label })), { value: CUSTOM, label: "Custom…" }]}
        onChange={(v) => {
          if (v === CUSTOM) setCustom(true);
          else {
            setCustom(false);
            void late.set(v);
          }
        }}
      />
    </Row>
  );
}

/** Snippet check: a name, a one-word trigger not used by another, and some text. */
export function snippetProblem(draft: Snippet, list: Snippet[]): string | null {
  const trigger = draft.trigger.trim().replace(/^;+/, "").toLowerCase();
  if (!draft.name.trim() || !trigger || !draft.body.trim()) return "Give it a name, a trigger and some text.";
  if (!/^[a-z0-9_-]{1,32}$/.test(trigger)) return "Triggers are one word: letters, digits, - or _.";
  if (list.some((x) => x.id !== draft.id && x.trigger.toLowerCase() === trigger)) return `;${trigger} is already used.`;
  return null;
}

/** CMP-11: `;trigger` in the composer inserts the text (read by src/features/thread/snippets.ts). */
function Snippets() {
  const s = useSetting("compose.snippets");
  const list = s.value;
  const [draft, setDraft] = useState<Snippet | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [del, setDel] = useState<string | null>(null);
  const commit = () => {
    if (!draft) return;
    const why = snippetProblem(draft, list);
    if (why) return setErr(why);
    const item = { ...draft, name: draft.name.trim(), trigger: draft.trigger.trim().replace(/^;+/, "").toLowerCase() };
    void s.set(list.some((x) => x.id === item.id) ? list.map((x) => (x.id === item.id ? item : x)) : [...list, item]);
    setDraft(null);
    setErr(null);
  };
  const form = draft && (
    <form
      className="set-row set-snip-form"
      onSubmit={(e) => {
        e.preventDefault();
        commit();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          setDraft(null);
          setErr(null);
        }
      }}
    >
      <div className="set-snip-fields">
        <input className="set-field" autoFocus placeholder="Name" aria-label="Snippet name" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
        <input className="set-field" placeholder="trigger" aria-label="Trigger word" value={draft.trigger} spellCheck={false} autoCapitalize="off" onChange={(e) => setDraft({ ...draft, trigger: e.target.value })} />
      </div>
      <textarea className="set-field set-textarea" placeholder="Text to insert" aria-label="Snippet text" rows={4} value={draft.body} onChange={(e) => setDraft({ ...draft, body: e.target.value })} />
      {err && (
        <div className="set-row-err" role="alert">
          {err}
        </div>
      )}
      <div className="set-form-acts">
        <button className="set-btn set-btn--quiet" type="button" onClick={() => (setDraft(null), setErr(null))}>
          Cancel
        </button>
        <button className="set-btn set-btn--go" type="submit">
          Save
        </button>
      </div>
    </form>
  );
  return (
    <>
      {list.length === 0 && !draft && <Empty>No snippets yet</Empty>}
      {list.map((x) =>
        draft?.id === x.id ? (
          <div key={x.id}>{form}</div>
        ) : del === x.id ? (
          <Confirm key={x.id} text={`Delete ;${x.trigger}?`} action="Delete" onCancel={() => setDel(null)} onConfirm={() => (setDel(null), void s.set(list.filter((y) => y.id !== x.id)))} />
        ) : (
          <Row
            key={x.id}
            id={`compose.snippet:${x.id}`}
            tip={null}
            state={s.state}
            label={
              <button type="button" className="set-row-btn" onClick={() => setDraft({ ...x })}>
                <span className="set-snip-trigger">;{x.trigger}</span> {x.name}
              </button>
            }
            value={<span className="set-sig-peek">{x.body}</span>}
            menu={
              <RowMenu
                label={`More for ;${x.trigger}`}
                items={[
                  { label: "Edit", onSelect: () => setDraft({ ...x }) },
                  { label: "Delete…", danger: true, onSelect: () => setDel(x.id) },
                ]}
              />
            }
          />
        ),
      )}
      {draft && !list.some((x) => x.id === draft.id) ? (
        form
      ) : (
        <Row
          id="compose.snippetNew"
          tip={null}
          label={
            <button type="button" className="set-row-btn" onClick={() => setDraft({ id: `snip-${Date.now().toString(36)}`, name: "", trigger: "", body: "" })}>
              New snippet…
            </button>
          }
        />
      )}
    </>
  );
}
