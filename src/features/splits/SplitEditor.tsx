// Split editor (SPL-4): a settings-like panel. Left: the splits in order (drag,
// or ⌥↑/⌥↓, to reorder; Other is fixed last). Right: name + rule builder with a
// live split_preview count. ⌘↵ saves, Esc closes (twice when there are unsaved
// changes). Opened from "Edit splits" on the tab strip and from the palette.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AccountSummary, Mailbox } from "../../lib/api";
import { accountColor, plural } from "../../lib/format";
import { useCommand } from "../../app/keyboard";
import { showToast } from "../../app/toasts";
import { IconGrip } from "../snooze/icons";
import { useSettings } from "../settings/store";
import type { AiCategoryDef } from "../settings/schema";
import { OTHER_ID, splitsApi, type SplitPreview, type SplitRule, type SplitSummary } from "./api";
import {
  COND_KINDS,
  fromRule,
  kindInfo,
  newCond,
  parseAddressList,
  problems,
  toRule,
  unknownAiCategories,
  validAddressOrDomain,
  type Builder,
  type Cond,
  type CondKind,
} from "./rules";
import "./splits.css";
import { isImeKey } from "../../lib/keys";

interface Props {
  accounts: AccountSummary[];
  mailboxes: Mailbox[];
  /** Split to open on; "new" starts a new one. */
  initial?: string | null;
  onClose: () => void;
  /** After any saved change (the tabs refetch). */
  onChanged: () => void;
}

interface Draft {
  id: string | null; // null = new
  name: string;
  builder: Builder | null; // null = not representable; `raw` holds it
  raw: SplitRule | null;
  /** Typed address text per condition key (kept so "a@b.com, " doesn't reformat while typing). */
  text: Record<string, string>;
}

const errText = (e: unknown) => (e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e));

function draftOf(s: SplitSummary | null, from?: string): Draft {
  if (!s) {
    // Insights' "Make a split" on a sender: a From rule with that address already in it.
    const c = from ? { ...newCond("from"), values: [from] } : newCond("from");
    return { id: null, name: "", builder: { match: "all", conds: [c] }, raw: null, text: from ? { [c.key]: from } : {} };
  }
  const b = fromRule(s.rules);
  return {
    id: s.id,
    name: s.name,
    builder: b,
    raw: s.rules,
    text: Object.fromEntries((b?.conds ?? []).filter((c) => c.kind === "from" || c.kind === "to").map((c) => [c.key, c.values.join(", ")])),
  };
}

const sameDraft = (a: Draft, b: Draft) =>
  a.name === b.name && JSON.stringify(a.builder ? toRule(a.builder) : a.raw) === JSON.stringify(b.builder ? toRule(b.builder) : b.raw);

/** `initial` for a new split prefilled with a From rule: `new-from:<address>`. */
export const NEW_FROM = "new-from:";

export function SplitEditor({ accounts, mailboxes, initial, onClose, onChanged }: Props) {
  const [list, setList] = useState<SplitSummary[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sel, setSel] = useState<string | null>(initial ?? null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [base, setBase] = useState<Draft | null>(null);
  const [preview, setPreview] = useState<{ data: SplitPreview | null; error: string | null; busy: boolean }>({ data: null, error: null, busy: false });
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dragId, setDragId] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const settings = useSettings().values;
  const aiCategories = settings["ai.categories"];
  const aiOn = settings["ai.auto.categorize"];

  const load = useCallback(async () => {
    try {
      const l = await splitsApi.list();
      setList(l);
      setLoadError(null);
      return l;
    } catch (e) {
      setLoadError(errText(e));
      return null;
    }
  }, []);

  // Open on the requested split (or the first one).
  useEffect(() => {
    void load().then((l) => {
      if (!l) return;
      if (initial === "new") return startNew();
      if (initial?.startsWith(NEW_FROM)) return startNew(initial.slice(NEW_FROM.length));
      const s = l.find((x) => x.id === initial && x.id !== OTHER_ID) ?? l.find((x) => x.id !== OTHER_ID) ?? null;
      if (s) choose(s);
      else startNew();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const choose = (s: SplitSummary) => {
    const d = draftOf(s);
    setSel(s.id);
    setDraft(d);
    setBase(d);
    setConfirmDelete(false);
  };
  const startNew = (from?: string) => {
    const d = draftOf(null, from);
    setSel("new");
    setDraft(d);
    setBase(d);
    setConfirmDelete(false);
    setFocusName((n) => n + 1);
  };
  // Focus the name of a new split once its form is on screen. (A timer raced React's commit:
  // in WebKit it could fire before the first draft rendered the field.)
  const [focusName, setFocusName] = useState(0);
  useEffect(() => {
    if (focusName) nameRef.current?.focus();
  }, [focusName]);

  const dirty = !!draft && !!base && !sameDraft(draft, base);
  const rule: SplitRule | null = draft ? (draft.builder ? toRule(draft.builder) : draft.raw) : null;
  const ruleKey = JSON.stringify(rule);
  const issues = draft?.builder ? problems(draft.builder) : [];
  const usesAiCond = !!draft?.builder?.conds.some((c) => c.kind === "aiCategory");
  const missingCats = draft?.builder ? unknownAiCategories(draft.builder, aiCategories.map((c) => c.id)) : [];
  const badValues = useMemo(
    () =>
      (draft?.builder?.conds ?? []).flatMap((c) => (c.kind === "from" || c.kind === "to" ? c.values.filter((v) => !validAddressOrDomain(v)) : [])),
    [draft],
  );

  // Live preview (debounced; latest wins).
  useEffect(() => {
    if (!rule) return;
    let live = true;
    setPreview((p) => ({ ...p, busy: true }));
    const t = setTimeout(() => {
      splitsApi
        .preview(rule)
        .then((data) => live && setPreview({ data, error: null, busy: false }))
        .catch((e) => live && setPreview({ data: null, error: errText(e), busy: false }));
    }, 140);
    return () => {
      live = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ruleKey]);

  const save = async () => {
    if (!draft || !rule || saving) return true;
    const name = draft.name.trim();
    if (!name) {
      nameRef.current?.focus();
      showToast({ tone: "danger", text: "Give the split a name" });
      return true;
    }
    if (issues.some((i) => i.includes("needs at least one value"))) {
      showToast({ tone: "danger", text: "Some conditions are empty", detail: issues.join(" ") });
      return true;
    }
    setSaving(true);
    try {
      const saved = draft.id ? await splitsApi.update(draft.id, name, rule) : await splitsApi.create(name, rule);
      onChanged();
      const l = await load();
      const s = l?.find((x) => x.id === saved.id) ?? saved;
      choose(s);
      showToast({ text: draft.id ? `Saved “${name}”` : `Added “${name}”`, ttl: 2000 });
    } catch (e) {
      showToast({ tone: "danger", text: "Couldn’t save the split", detail: errText(e) });
    } finally {
      setSaving(false);
    }
    return true;
  };

  const remove = async () => {
    if (!draft?.id) return;
    try {
      await splitsApi.remove(draft.id);
      onChanged();
      const l = await load();
      const next = l?.find((x) => x.id !== OTHER_ID);
      if (next) choose(next);
      else startNew();
      showToast({ text: `Deleted “${draft.name}”`, detail: "Its conversations now go to the next split they match, or Other.", ttl: 3500 });
    } catch (e) {
      showToast({ tone: "danger", text: "Couldn’t delete the split", detail: errText(e) });
    }
  };

  const reorder = async (ids: string[]) => {
    if (!list) return;
    const byId = new Map(list.map((s) => [s.id, s]));
    const other = list.filter((s) => s.id === OTHER_ID);
    setList([...ids.map((id) => byId.get(id)!).filter(Boolean), ...other]);
    try {
      await splitsApi.reorder(ids);
      onChanged();
    } catch (e) {
      showToast({ tone: "danger", text: "Couldn’t reorder", detail: errText(e) });
      void load();
    }
  };
  const ordered = (list ?? []).filter((s) => s.id !== OTHER_ID);
  const move = (id: string, dir: -1 | 1) => {
    const ids = ordered.map((s) => s.id);
    const i = ids.indexOf(id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    void reorder(ids);
    // Keep the keyboard on the moved split so ⌥↑ / ⌥↓ can repeat.
    setTimeout(() => document.querySelector<HTMLElement>(`.spl-item-btn[data-split="${CSS.escape(id)}"]`)?.focus(), 0);
  };

  const close = () => {
    if (dirty && !confirmClose) {
      setConfirmClose(true);
      return true;
    }
    onClose();
    return true;
  };
  useCommand("nav.back", close);

  const setBuilder = (f: (b: Builder) => Builder) => setDraft((d) => (d && d.builder ? { ...d, builder: f(d.builder) } : d));
  const setCond = (key: string, patch: Partial<Cond>) =>
    setBuilder((b) => ({ ...b, conds: b.conds.map((c) => (c.key === key ? { ...c, ...patch } : c)) }));

  const mailboxName = useMemo(() => {
    const m = new Map(mailboxes.map((x) => [x.id, x]));
    return (id: string) => {
      const mb = m.get(id);
      return mb ? mb.path || mb.name : "(missing)";
    };
  }, [mailboxes]);

  const position = draft?.id ? ordered.findIndex((s) => s.id === draft.id) : ordered.length;

  return (
    <div className="modal-scrim" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div
        className="modal spl-editor"
        role="dialog"
        aria-label="Edit splits"
        onKeyDown={(e) => {
          // An IME's Enter / Esc confirm or cancel its candidate in a field: never save or close.
          if (isImeKey(e.nativeEvent)) return e.stopPropagation();
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            e.stopPropagation();
            void save();
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            close();
          } else if (e.key !== "Tab") e.stopPropagation();
        }}
      >
        <div className="modal-head">
          <h2>Splits</h2>
          <button className="modal-close" onClick={close} data-tip="Close" data-keys="escape" aria-label="Close">
            <kbd>Esc</kbd>
          </button>
        </div>
        <p className="spl-intro">
          Your Inbox is divided into these tabs, in this order. A conversation goes to the <strong>first</strong> split whose rule it matches; Other takes the rest.
        </p>
        {confirmClose && (
          <div className="spl-banner" role="alert">
            Unsaved changes to “{draft?.name || "the new split"}”. <kbd>⌘</kbd><kbd>↵</kbd> to save, or <kbd>Esc</kbd> again to discard.
          </div>
        )}

        <div className="spl-body">
          <aside className="spl-side">
            {loadError && !list && (
              <div className="spl-side-empty">
                Couldn’t load splits: {loadError}
                <button className="btn" onClick={() => void load()}>Try again</button>
              </div>
            )}
            {!list && !loadError && <div className="spl-side-empty">Loading…</div>}
            <ol className="spl-order" aria-label="Split order">
              {ordered.map((s, i) => (
                <li
                  key={s.id}
                  className={`spl-item${sel === s.id ? " is-active" : ""}${dragId === s.id ? " is-drag" : ""}`}
                  draggable
                  onDragStart={(e) => {
                    setDragId(s.id);
                    e.dataTransfer.effectAllowed = "move";
                  }}
                  onDragEnd={() => setDragId(null)}
                  onDragOver={(e) => {
                    if (!dragId || dragId === s.id) return;
                    e.preventDefault();
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    if (!dragId || dragId === s.id) return;
                    const ids = ordered.map((x) => x.id).filter((id) => id !== dragId);
                    ids.splice(ids.indexOf(s.id) + (ordered.findIndex((x) => x.id === dragId) < i ? 1 : 0), 0, dragId);
                    setDragId(null);
                    void reorder(ids);
                  }}
                >
                  <button
                    className="spl-item-btn"
                    data-split={s.id}
                    onClick={() => (dirty && sel !== s.id ? setConfirmClose(true) : choose(s))}
                    onKeyDown={(e) => {
                      if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
                        e.preventDefault();
                        move(s.id, e.key === "ArrowUp" ? -1 : 1);
                      }
                    }}
                    data-tip={`${s.name} — drag or ⌥↑ ⌥↓ to reorder`}
                  >
                    <IconGrip className="spl-grip" />
                    <span className="spl-pos">{i + 1}</span>
                    <span className="spl-item-name">{s.name}</span>
                    {s.error && <span className="spl-item-err" data-tip={s.error}>!</span>}
                    <span className="spl-item-count" data-tip={`${s.total.toLocaleString()} conversations`}>{s.total.toLocaleString()}</span>
                  </button>
                </li>
              ))}
              {sel === "new" && (
                <li className="spl-item is-active">
                  <span className="spl-item-btn">
                    <IconGrip className="spl-grip" />
                    <span className="spl-pos">{ordered.length + 1}</span>
                    <span className="spl-item-name">{draft?.name || "New split"}</span>
                  </span>
                </li>
              )}
              {list && (
                <li className="spl-item is-fixed" data-tip="Other is always last and takes whatever no split matches">
                  <span className="spl-item-btn">
                    <span className="spl-grip" />
                    <span className="spl-pos">·</span>
                    <span className="spl-item-name">Other</span>
                    <span className="spl-item-count">{(list.find((s) => s.id === OTHER_ID)?.total ?? 0).toLocaleString()}</span>
                  </span>
                </li>
              )}
            </ol>
            <button className="btn spl-new" onClick={() => (dirty ? setConfirmClose(true) : startNew())} disabled={sel === "new"}>
              + New split
            </button>
          </aside>

          <section className="spl-form" aria-label="Split rule">
            {!draft ? null : (
              <>
                <label className="spl-field">
                  <span className="spl-label">Name</span>
                  <input
                    ref={nameRef}
                    className="spl-input spl-name-input"
                    value={draft.name}
                    placeholder="e.g. Clients"
                    maxLength={40}
                    onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                  />
                </label>

                {draft.builder ? (
                  <RuleBuilder
                    builder={draft.builder}
                    text={draft.text}
                    accounts={accounts}
                    mailboxes={mailboxes}
                    mailboxName={mailboxName}
                    aiCategories={aiCategories}
                    setBuilder={setBuilder}
                    setCond={setCond}
                    setText={(key, s) => {
                      setDraft((d) => (d ? { ...d, text: { ...d.text, [key]: s } } : d));
                      setCond(key, { values: parseAddressList(s) });
                    }}
                  />
                ) : (
                  <div className="spl-raw">
                    <p>This split’s rule is more complex than the builder shows. It is kept as is:</p>
                    <pre>{JSON.stringify(draft.raw, null, 2)}</pre>
                    <button className="btn" onClick={() => setDraft({ ...draft, builder: { match: "all", conds: [newCond("from")] } })}>
                      Replace with a simple rule
                    </button>
                  </div>
                )}

                <div className={`spl-preview${preview.busy ? " is-busy" : ""}`} aria-live="polite">
                  {preview.error ? (
                    <span className="spl-preview-err">Couldn’t preview: {preview.error}</span>
                  ) : preview.data ? (
                    <>
                      <span className="spl-preview-count">{plural(preview.data.count, "conversation")}</span>
                      <span className="spl-preview-note">
                        in your Inbox match this rule{position > 0 ? " on its own — splits above it take theirs first" : ""}.
                      </span>
                      {preview.data.sample.length > 0 && (
                        <ul className="spl-sample">
                          {preview.data.sample.slice(0, 4).map((r) => (
                            <li key={r.id} data-tip={r.participants.map((p) => p.email).join(", ")}>
                              <span className="spl-sample-from">{r.participants[0]?.name || r.participants[0]?.email || ""}</span>
                              <span className="spl-sample-subj">{r.subject || "(no subject)"}</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </>
                  ) : (
                    <span className="spl-preview-note">Counting…</span>
                  )}
                </div>

                {usesAiCond && (
                  <p className="spl-ai-note" role="note">
                    {aiOn
                      ? "Conversations wait here until the AI has sorted them; until then they go to the next split. Only the newest inbox conversations are sorted, within your daily AI limit."
                      : "Automatic AI categories are off, so this condition matches nothing yet. Turn them on in Settings → AI (mail is then sent to your AI provider)."}
                  </p>
                )}
                {(issues.length > 0 || badValues.length > 0 || missingCats.length > 0) && (
                  <ul className="spl-issues">
                    {missingCats.length > 0 && <li>No AI category with the id {missingCats.join(", ")} (deleted?): that part matches nothing.</li>}
                    {issues.map((i) => (
                      <li key={i}>{i}</li>
                    ))}
                    {badValues.length > 0 && <li>Not an address or domain: {badValues.join(", ")}</li>}
                  </ul>
                )}

                <div className="spl-actions">
                  <button className="btn btn-ink" onClick={() => void save()} disabled={saving || (!dirty && !!draft.id)}>
                    {draft.id ? "Save" : "Add split"} <kbd>⌘</kbd><kbd>↵</kbd>
                  </button>
                  {dirty && draft.id && (
                    <button className="btn" onClick={() => base && setDraft(base)}>
                      Revert
                    </button>
                  )}
                  <span className="spl-spacer" />
                  {draft.id &&
                    (confirmDelete ? (
                      <span className="spl-confirm" role="alert">
                        Delete “{draft.name}”? Its conversations move to the next split they match.
                        <button className="btn btn-danger" onClick={() => void remove()}>Delete</button>
                        <button className="btn" onClick={() => setConfirmDelete(false)}>Keep</button>
                      </span>
                    ) : (
                      <button className="btn btn-quiet" onClick={() => setConfirmDelete(true)} data-tip="Delete this split">
                        Delete split
                      </button>
                    ))}
                </div>
              </>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

export function RuleBuilder({
  builder,
  text,
  accounts,
  mailboxes,
  mailboxName,
  aiCategories,
  setBuilder,
  setCond,
  setText,
}: {
  builder: Builder;
  text: Record<string, string>;
  accounts: AccountSummary[];
  mailboxes: Mailbox[];
  mailboxName: (id: string) => string;
  aiCategories: AiCategoryDef[];
  setBuilder: (f: (b: Builder) => Builder) => void;
  setCond: (key: string, patch: Partial<Cond>) => void;
  setText: (key: string, s: string) => void;
}) {
  const pickable = mailboxes.filter((m) => !["sent", "drafts", "trash", "spam", "all", "archive"].includes(m.role ?? ""));
  return (
    <div className="spl-rule">
      <div className="spl-match">
        <span className="spl-label">Rule</span>
        <span>Conversations that match</span>
        <select
          className="spl-select"
          value={builder.match}
          onChange={(e) => setBuilder((b) => ({ ...b, match: e.target.value as Builder["match"] }))}
          aria-label="Match all or any"
        >
          <option value="all">all of these</option>
          <option value="any">any of these</option>
        </select>
      </div>
      <ol className="spl-conds">
        {builder.conds.map((c, i) => {
          const info = kindInfo(c.kind);
          return (
            <li key={c.key} className="spl-cond">
              <span className="spl-join">{i === 0 ? "" : builder.match === "all" ? "and" : "or"}</span>
              <select
                className="spl-select spl-kind"
                value={`${c.kind}:${c.negate ? 1 : 0}`}
                data-tip={info.hint}
                aria-label="Condition"
                onChange={(e) => {
                  const [k, n] = e.target.value.split(":");
                  const kind = k as CondKind;
                  setCond(c.key, { kind, negate: n === "1", values: kind === c.kind ? c.values : [] });
                }}
              >
                {COND_KINDS.map((k) => (
                  <optgroup key={k.kind} label={k.label}>
                    <option value={`${k.kind}:0`}>{k.label}</option>
                    <option value={`${k.kind}:1`}>{k.neg}</option>
                  </optgroup>
                ))}
              </select>
              <span className="spl-value">
                {(c.kind === "from" || c.kind === "to") && (
                  <input
                    className="spl-input"
                    value={text[c.key] ?? c.values.join(", ")}
                    placeholder="ana@acme.com, acme.com"
                    onChange={(e) => setText(c.key, e.target.value)}
                    aria-label={`${info.label} addresses or domains`}
                    spellCheck={false}
                  />
                )}
                {c.kind === "internal" && (
                  <select className="spl-select" value={c.scope} onChange={(e) => setCond(c.key, { scope: e.target.value as Cond["scope"] })} aria-label="Who counts">
                    <option value="sender">the sender</option>
                    <option value="any">anyone on it</option>
                  </select>
                )}
                {c.kind === "account" &&
                  accounts.map((a) => (
                    <label key={a.id} className="spl-check" data-tip={a.email}>
                      <input
                        type="checkbox"
                        checked={c.values.includes(a.id)}
                        onChange={(e) => setCond(c.key, { values: e.target.checked ? [...c.values, a.id] : c.values.filter((v) => v !== a.id) })}
                      />
                      <span className="acc-dot" style={{ ["--acc" as string]: accountColor(a.color) }} />
                      {a.email}
                    </label>
                  ))}
                {c.kind === "mailbox" && (
                  <>
                    {c.values.map((id) => (
                      <span key={id} className="spl-chip" data-tip={mailboxName(id)}>
                        {mailboxName(id)}
                        <button onClick={() => setCond(c.key, { values: c.values.filter((v) => v !== id) })} aria-label={`Remove ${mailboxName(id)}`} data-tip="Remove">
                          ×
                        </button>
                      </span>
                    ))}
                    <select
                      className="spl-select"
                      value=""
                      onChange={(e) => e.target.value && setCond(c.key, { values: [...c.values, e.target.value] })}
                      aria-label="Add a label or folder"
                    >
                      <option value="">{c.values.length ? "Add another…" : "Choose…"}</option>
                      {accounts.map((a) => (
                        <optgroup key={a.id} label={a.email}>
                          {pickable
                            .filter((m) => m.accountId === a.id && !c.values.includes(m.id))
                            .map((m) => (
                              <option key={m.id} value={m.id}>
                                {m.path || m.name}
                              </option>
                            ))}
                        </optgroup>
                      ))}
                    </select>
                  </>
                )}
                {c.kind === "account" && c.values.length === 0 && <span className="spl-hint">pick one or more</span>}
                {c.kind === "aiCategory" &&
                  (aiCategories.length === 0 ? (
                    <span className="spl-hint">No AI categories yet — add them in Settings → AI</span>
                  ) : (
                    aiCategories.map((cat) => (
                      <label key={cat.id} className="spl-check" data-tip={cat.description || cat.name}>
                        <input
                          type="checkbox"
                          checked={c.values.includes(cat.id)}
                          aria-label={`AI category ${cat.name}`}
                          onChange={(e) => setCond(c.key, { values: e.target.checked ? [...c.values, cat.id] : c.values.filter((v) => v !== cat.id) })}
                        />
                        {cat.name}
                      </label>
                    ))
                  ))}
              </span>
              <button
                className="spl-remove"
                onClick={() => setBuilder((b) => ({ ...b, conds: b.conds.filter((x) => x.key !== c.key) }))}
                data-tip="Remove this condition"
                aria-label="Remove condition"
              >
                ×
              </button>
            </li>
          );
        })}
      </ol>
      <button className="btn btn-quiet spl-add" onClick={() => setBuilder((b) => ({ ...b, conds: [...b.conds, newCond("from")] }))}>
        + Add condition
      </button>
    </div>
  );
}
