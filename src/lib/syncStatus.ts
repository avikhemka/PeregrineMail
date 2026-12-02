// How an account's sync reads in the sidebar, Settings → Accounts and the sync indicator.
// Two separate things (engine-protocol §4.4):
//   - header sync (`account:state.state` / `progress`): the mailbox listing. "Syncing · 42%"
//     while it runs, "Up to date" once every folder's headers are current;
//   - the offline body download (`account:state.bodies`, patch 0016): with a long "Keep
//     message bodies for" window it can run for hours after the headers are current. It is a
//     quiet secondary line ("Downloading for offline · 55%"), never a spinner or "Syncing".

import type { BodyProgress, SyncProgress, SyncState } from "./api";

/** Whole percent, floored (99.6% is not "100%"). The core sends fractions already floored to
 *  whole percent as f32 (0.57 arrives as 0.5699999928…): the small epsilon keeps those exact. */
export function percent(fraction: number): number {
  return Math.max(0, Math.min(100, Math.floor(fraction * 100 + 1e-3)));
}

/** The header-sync label: the state's text, plus the progress while syncing (not at 100%,
 *  which only says the walk is done while a pass finishes). */
export function headerStatus(state: SyncState, progress: Pick<SyncProgress, "fraction"> | null | undefined, text: Record<string, string>): string {
  const base = text[state] ?? state;
  const f = progress?.fraction;
  return state === "syncing" && f != null && f < 1 ? `${base} · ${percent(f)}%` : base;
}

/** The secondary line for the offline body download, or null when there is none to show:
 *  none running, complete, or the account is not syncing at all (offline, error, signed out,
 *  stopped: its own state says so). */
export function offlineStatus(state: SyncState, bodies: BodyProgress | null | undefined): string | null {
  if (!bodies || bodies.want <= 0 || bodies.have >= bodies.want) return null;
  if (state !== "idle" && state !== "syncing" && state !== "starting") return null;
  return `Downloading for offline · ${percent(bodies.fraction)}%`;
}
