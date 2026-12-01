// The list's empty slot while searching: zero results (distinct from an empty mailbox) and
// the moment before the first query.

import { activeFilters } from "./operators";
import type { SearchSession } from "./session";

export function SearchEmpty({ session }: { session: SearchSession | null }) {
  const text = session?.text.trim() ?? "";
  if (!text) {
    return (
      <div className="empty sb-empty">
        <p className="empty-title">Search every account.</p>
        <p className="empty-body">
          Words match subject, people and body. Narrow with <code>from:</code> <code>in:</code> <code>is:unread</code> <code>after:7d</code>; <code>-word</code> excludes.
        </p>
      </div>
    );
  }
  if (session?.status === "error") {
    return (
      <div className="empty sb-empty">
        <p className="empty-title">Search didn’t work.</p>
        <p className="empty-body">{session.error}</p>
      </div>
    );
  }
  // SRC-4: nothing local, the server is being asked (its matches appear here when found).
  if (session?.serverBusy) {
    return (
      <div className="empty sb-empty">
        <p className="empty-title">Nothing on this Mac yet.</p>
        <p className="empty-body">Searching the server for mail that hasn’t downloaded…</p>
      </div>
    );
  }
  const filters = activeFilters(text);
  const hidden = /(^|\s)-?(in|label):["“]?(trash|spam|junk|all|anywhere)/i.test(text);
  return (
    <div className="empty sb-empty">
      <p className="empty-title">No conversations match.</p>
      <p className="empty-body">
        {filters.length > 1 ? "Try removing a filter" : "Try fewer or shorter words"}
        {hidden ? "." : <>, or add <code>in:all</code> to include Trash and Spam.</>}
      </p>
    </div>
  );
}
