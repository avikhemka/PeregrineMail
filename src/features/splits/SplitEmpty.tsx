// Inbox zero for one split (NAV-6): the split is clear; point at the next
// split that still has something, or celebrate the whole inbox.

import type { SplitSummary } from "./api";
import "./splits.css";

export function nextWithMail(splits: SplitSummary[], current: string): SplitSummary | null {
  const i = splits.findIndex((s) => s.id === current);
  const order = [...splits.slice(i + 1), ...splits.slice(0, Math.max(0, i))];
  return order.find((s) => s.unread > 0) ?? order.find((s) => s.total > 0) ?? null;
}

export function SplitEmpty({ splits, current, syncing, onGo }: { splits: SplitSummary[]; current: string; syncing: boolean; onGo: (id: string) => void }) {
  const me = splits.find((s) => s.id === current);
  const next = nextWithMail(splits, current);
  const all = !next;
  const i = splits.findIndex((s) => s.id === current);
  const adjacent = !!next && splits[(i + 1) % splits.length]?.id === next.id;
  return (
    <div className="empty empty--zero empty--split">
      {me && !all && <p className="empty-kicker">{me.name}</p>}
      <p className="empty-title">{all ? "Inbox zero." : `${me?.name ?? "This split"} is clear.`}</p>
      {syncing ? (
        <p className="empty-body">Still syncing — mail will appear as it arrives.</p>
      ) : all ? (
        <p className="empty-body">Every split is empty. New mail appears here on its own.</p>
      ) : (
        <p className="empty-next">
          Next:{" "}
          <button onClick={() => onGo(next.id)}>
            {next.name}
            {next.unread > 0 ? ` · ${next.unread.toLocaleString()} unread` : ""}
          </button>
          {adjacent && (
            <>
              {" "}
              <kbd>Tab</kbd>
            </>
          )}
        </p>
      )}
    </div>
  );
}
