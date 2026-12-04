// ACT-1 `L`: move or label. Fuzzy list of the target accounts' folders/labels.
// Enter moves (Gmail label: add it and leave the inbox); ⇧Enter on a Gmail
// label only adds the label.

import { useMemo, useState } from "react";
import type { AccountSummary, Mailbox } from "../../lib/api";
import { isImeKey } from "../../lib/keys";
import { accountColor } from "../../lib/format";
import { RoleIcon } from "../../app/icons";
import { useCommand } from "../../app/keyboard";

/** Subsequence match; lower is better, null = no match. Word starts and contiguity score well. */
export function fuzzyScore(query: string, text: string): number | null {
  const q = query.toLowerCase().replace(/\s+/g, "");
  if (!q) return 0;
  const t = text.toLowerCase();
  const direct = t.indexOf(q);
  if (direct >= 0) return direct === 0 || /[\s/._-]/.test(t[direct - 1]) ? direct * 0.1 : 1 + direct * 0.1;
  let score = 2;
  let ti = 0;
  let last = -1;
  for (const ch of q) {
    const i = t.indexOf(ch, ti);
    if (i < 0) return null;
    score += last >= 0 ? Math.min(3, i - last - 1) : i * 0.2;
    last = i;
    ti = i + 1;
  }
  return score;
}

const HIDDEN_ROLES = new Set(["sent", "drafts", "starred", "important"]);

export function MovePicker({
  mailboxes,
  accounts,
  accountIds,
  currentMailboxId,
  count,
  onPick,
  onClose,
}: {
  mailboxes: Mailbox[];
  accounts: Map<string, AccountSummary>;
  /** Accounts the targets belong to. */
  accountIds: string[];
  currentMailboxId: string | null;
  count: number;
  onPick: (dest: Mailbox, labelOnly: boolean) => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  useCommand("nav.back", () => onClose());

  const multi = accountIds.length > 1;
  const candidates = useMemo(
    () =>
      mailboxes.filter(
        (m) => accountIds.includes(m.accountId) && m.id !== currentMailboxId && !HIDDEN_ROLES.has(m.role ?? ""),
      ),
    [mailboxes, accountIds, currentMailboxId],
  );
  const shown = useMemo(() => {
    const scored = candidates
      .map((m) => ({ m, s: fuzzyScore(q, m.path || m.name) }))
      .filter((x): x is { m: Mailbox; s: number } => x.s !== null);
    if (q.trim()) scored.sort((a, b) => a.s - b.s);
    return scored.map((x) => x.m).slice(0, 60);
  }, [candidates, q]);

  const cur = shown[active];
  const gmailLabel = (m: Mailbox | undefined) =>
    !!m && m.kind === "label" && accounts.get(m.accountId)?.provider === "google" && m.role !== "inbox";

  return (
    <div className="modal-scrim palette-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="palette picker" role="dialog" aria-label="Move or label">
        <div className="picker-head">
          <span>{count === 1 ? "Move 1 conversation" : `Move ${count} conversations`}</span>
          {multi && <span className="picker-note">Applies to the conversations in the chosen folder’s account</span>}
        </div>
        <input
          className="palette-input"
          autoFocus
          placeholder="Folder or label…"
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setActive(0);
          }}
          onKeyDown={(e) => {
            // An IME's Enter confirms its candidate in the field; it never moves the conversation.
            if (isImeKey(e.nativeEvent)) return;
            if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")) {
              e.preventDefault();
              setActive((a) => Math.min(shown.length - 1, a + 1));
            } else if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "p")) {
              e.preventDefault();
              setActive((a) => Math.max(0, a - 1));
            } else if (e.key === "Enter" && cur) {
              e.preventDefault();
              // A held ↵ (from the palette row that opened the picker) never picks a folder unread.
              if (e.repeat) return;
              onPick(cur, e.shiftKey && gmailLabel(cur));
            }
          }}
          aria-activedescendant={cur ? `mp-${cur.id}` : undefined}
          aria-controls="picker-list"
        />
        <ul className="palette-list scroll" id="picker-list" role="listbox">
          {candidates.length === 0 && <li className="palette-empty">This account has no folders or labels yet.</li>}
          {candidates.length > 0 && shown.length === 0 && <li className="palette-empty">Nothing matches “{q}”.</li>}
          {shown.map((m, i) => {
            const acc = accounts.get(m.accountId);
            return (
              <li
                key={m.id}
                id={`mp-${m.id}`}
                role="option"
                aria-selected={i === active}
                className={`palette-item picker-item${i === active ? " is-active" : ""}`}
                onMouseMove={() => setActive(i)}
                onClick={(e) => onPick(m, e.shiftKey && gmailLabel(m))}
                data-tip={`${m.path}${acc ? ` · ${acc.email}` : ""}`}
              >
                <span className="picker-icon">
                  <RoleIcon role={m.role ?? m.kind} size={14} />
                </span>
                <span className="palette-title">{m.path || m.name}</span>
                <span className="picker-meta">
                  {multi && acc && (
                    <span className="acc-dot" style={{ ["--acc" as string]: accountColor(acc.color) }} data-tip={acc.email} />
                  )}
                  {m.kind === "label" ? "label" : "folder"}
                </span>
              </li>
            );
          })}
        </ul>
        <div className="palette-foot picker-foot">
          <span><kbd>↵</kbd> Move</span>
          {gmailLabel(cur) && <span><kbd>⇧</kbd><kbd>↵</kbd> Add label, keep in Inbox</span>}
          <span><kbd>Esc</kbd> Cancel</span>
        </div>
      </div>
    </div>
  );
}
