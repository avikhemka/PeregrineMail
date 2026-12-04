// The one-time "Updated to <v> · What’s new" note after an update (settings
// `app.lastSeenVersion`, `app.showWhatsNew`). Kept apart from changelog.ts so the Shell can run
// it at launch without loading the changelog.

import { dismissToast, showToast } from "../../app/toasts";
import { getSetting, setSetting, settingsLoadFailed, settingsReady } from "./store";

/** "v0.2.10" and "0.2.10" are the same version. */
export const sameVersion = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.replace(/^v/i, "") === b.replace(/^v/i, "");

/** What a launch does with the last-seen version: a first run (none stored) only records it;
 *  a different version records it and, with the setting on, shows the note. */
export function updateNote(current: string, lastSeen: string | null, show: boolean): { toast: boolean; markSeen: boolean } {
  if (!current) return { toast: false, markSeen: false };
  if (!lastSeen) return { toast: false, markSeen: true };
  if (sameVersion(current, lastSeen)) return { toast: false, markSeen: false };
  return { toast: show, markSeen: true };
}

/** Record the running version as seen (opening What's New does this too). */
export function markVersionSeen(): void {
  if (!sameVersion(getSetting("app.lastSeenVersion"), __APP_VERSION__)) void setSetting("app.lastSeenVersion", __APP_VERSION__);
}

/** At launch, once settings are in: the quiet "Updated to <v>" toast, at most once per version. */
export async function runUpdateNote(openWhatsNew: () => void): Promise<void> {
  await settingsReady();
  // Settings that failed to load read as defaults (no last-seen): don't take that for a first run.
  if (settingsLoadFailed()) return;
  const { toast, markSeen } = updateNote(__APP_VERSION__, getSetting("app.lastSeenVersion"), getSetting("app.showWhatsNew"));
  if (markSeen) void setSetting("app.lastSeenVersion", __APP_VERSION__);
  if (!toast) return;
  const id = showToast({
    key: "whats-new",
    text: `Updated to ${__APP_VERSION__}`,
    // The note has done its job once the page is open: it would sit over Settings otherwise.
    action: {
      label: "What’s new",
      run: () => {
        dismissToast(id);
        openWhatsNew();
      },
    },
    ttl: 10_000,
  });
}
