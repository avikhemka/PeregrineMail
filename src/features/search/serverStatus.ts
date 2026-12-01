// What the search bar says about the server search (SRC-4). Pure, so it is unit-tested.

import type { RemoteStatus } from "../../lib/api";

export interface ServerLine {
  /** Short text after the local count, e.g. "2 more on the server". */
  text: string;
  /** Longer explanation (per-account problems) for the tooltip. */
  title: string;
  busy: boolean;
  /** Nothing asked yet: the bar offers ⌘↵. */
  offer: boolean;
  /** Finished, but some account failed or wasn't connected: ⌘↵ (or a click) asks it again. */
  retry?: boolean;
}

/**
 * `remote` is the session's status (null before an answer), `asked` whether a server search
 * was requested for the text on screen, `serverTotal` the server rows now in the list.
 */
export function serverLine(remote: RemoteStatus | null, asked: boolean, serverTotal: number, emails: Map<string, string>): ServerLine {
  if (!asked) return { text: "", title: "Search the server too (⌘↵)", busy: false, offer: true };
  if (!remote) return { text: "searching the server…", title: "Asking each account’s server", busy: true, offer: false };
  const problems = remote.accounts
    .filter((a) => a.state === "failed" || a.state === "unsupported" || a.state === "not-running" || a.detail)
    .map((a) => {
      const who = emails.get(a.accountId) ?? a.accountId;
      const why = a.detail ?? (a.state === "not-running" ? "Not connected" : "Not searched");
      return `${who}: ${why}`;
    });
  const asked2 = remote.accounts.filter((a) => a.state !== "unsupported" && a.state !== "not-running");
  const retry = remote.done && remote.accounts.some((a) => a.state === "failed" || a.state === "not-running");
  const title = problems.join("\n") + (retry ? "\nPress ⌘↵ to try again" : "");
  if (!remote.done) {
    const n = serverTotal ? `${serverTotal} more · ` : "";
    return { text: `${n}searching the server…`, title: title || "Asking each account’s server", busy: true, offer: false };
  }
  if (asked2.length === 0) return { text: "server search unavailable", title, busy: false, offer: false, retry };
  if (asked2.every((a) => a.state === "failed")) return { text: "server search failed", title, busy: false, offer: false, retry };
  return {
    text: serverTotal ? `${serverTotal} more on the server` : "nothing more on the server",
    title,
    busy: false,
    offer: false,
    retry,
  };
}
