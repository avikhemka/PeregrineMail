// One recipient suggestion (CMP-5): name, address, a quiet note on how you use the address, a
// "Recent" badge on the address of a person you used last (several of theirs listed), and, on
// the highlighted row, the last conversations with it (recency.ts has the words).

import type { ContactSuggestion } from "../../lib/contacts";
import { detailParts, recencyNote } from "./recency";

interface Props {
  id: string;
  s: ContactSuggestion;
  active: boolean;
  recent: boolean;
  /** Unix seconds. */
  now: number;
  onHover?: () => void;
  onPick?: () => void;
}

export function SuggestionRow({ id, s, active, recent, now, onHover, onPick }: Props) {
  const note = recencyNote(s.recency, now);
  const detail = active ? detailParts(s.recency, now) : null;
  return (
    <li
      id={id}
      role="option"
      aria-selected={active}
      className={`sug${active ? " is-active" : ""}${detail?.threads.length ? " has-detail" : ""}`}
      data-email={s.email}
      data-tip={detail?.counts ?? undefined}
      onMouseMove={onHover}
      onMouseDown={(e) => {
        e.preventDefault();
        onPick?.();
      }}
    >
      <span className="sug-line">
        {s.name ? (
          <>
            <span className="sug-name">{s.name}</span>
            <span className="sug-email">{s.email}</span>
          </>
        ) : (
          // The address alone, as the name would be (one .sug-email per row: what tests read).
          <span className="sug-email sug-email--only">{s.email}</span>
        )}
        {recent && (
          <span className="sug-badge" data-tip="The address of theirs you emailed last (or, if none lately, the one they last wrote from)">
            Recent
          </span>
        )}
        {note && <span className={`sug-note sug-note--${note.tone}`}>{note.text}</span>}
      </span>
      {detail && detail.threads.length > 0 && (
        <span className="sug-detail">
          {detail.threads.map((t, k) => (
            <span key={k} className="sug-thread">
              <span className="sug-thread-subject">{t.subject}</span>
              <span className="sug-thread-date">{t.date}</span>
            </span>
          ))}
        </span>
      )}
    </li>
  );
}
