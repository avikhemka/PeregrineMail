// The one-time "Updated to <v> · What’s new" note after an update (settings
// `app.lastSeenVersion`, `app.showWhatsNew`). Kept apart from changelog.ts so the Shell can run
// it at launch without loading the changelog.

import { dismissToast, showToast } from "../../app/toasts";
import { getSetting, setSetting, settingsLoadFailed, settingsReady } from "./store";

/** "v0.2.10" and "0.2.10" are the same version. */
export const sameVersion = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.replace(/^v/i, "") === b.replace(/^v/i, "");

/** Numeric version order: <0 when a is older than b, 0 when equal, >0 when newer
 *  ("0.2.10" > "0.2.9"; a pre-release like "1.0.0-beta" sorts before "1.0.0"). */
export function compareVersions(a: string, b: string): number {
  const split = (v: string) => {
    const [core, pre] = v.trim().replace(/^v/i, "").split("-", 2);
    return { nums: core.split(".").map((n) => parseInt(n, 10) || 0), pre: pre ?? null };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
    if (d) return d;
  }
  if (x.pre === y.pre) return 0;
  if (x.pre === null) return 1;
  if (y.pre === null) return -1;
  return x.pre < y.pre ? -1 : 1;
}

/** What a launch does with the last-seen version: a first run (none stored, no accounts yet)
 *  only records it; none stored but accounts already set up means Peregrine was in use before
 *  this note existed (the update to 0.2.11), so that counts as an update;
 *  a newer version records it and, with the setting on, shows the note. An older build (a
 *  rollback, or a dev run of an older checkout) does neither, so the newer version is not
 *  announced a second time when it comes back. */
export function updateNote(current: string, lastSeen: string | null, show: boolean, hasAccounts = false): { toast: boolean; markSeen: boolean } {
  if (!current) return { toast: false, markSeen: false };
  if (!lastSeen) return { toast: show && hasAccounts, markSeen: true };
  if (compareVersions(current, lastSeen) <= 0) return { toast: false, markSeen: false };
  return { toast: show, markSeen: true };
}

/** Record the running version as seen (opening What's New does this too). */
export function markVersionSeen(): void {
  const last = getSetting("app.lastSeenVersion");
  if (!last || compareVersions(__APP_VERSION__, last) > 0) void setSetting("app.lastSeenVersion", __APP_VERSION__);
}

/** Resolves once the window is on screen and in front: an install that relaunches Peregrine
 *  while you are in another app (or a hidden launch at login) waits for you to come back. */
export function whenInFront(): Promise<void> {
  const inFront = () => document.visibilityState === "visible" && document.hasFocus();
  if (inFront()) return Promise.resolve();
  return new Promise((resolve) => {
    const check = () => {
      if (!inFront()) return;
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
      resolve();
    };
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
  });
}

/** At launch, once settings are in: the quiet "Updated to <v>" toast, at most once per version. */
export async function runUpdateNote(openWhatsNew: () => void, hasAccounts: boolean): Promise<void> {
  await settingsReady();
  // Settings that failed to load read as defaults (no last-seen): don't take that for a first run.
  if (settingsLoadFailed()) return;
  const { toast, markSeen } = updateNote(__APP_VERSION__, getSetting("app.lastSeenVersion"), getSetting("app.showWhatsNew"), hasAccounts);
  if (!toast) {
    if (markSeen) void setSetting("app.lastSeenVersion", __APP_VERSION__);
    return;
  }
  // Only a note you can see counts as seen, and its timer starts when you can see it.
  await whenInFront();
  // What's New may have been opened meanwhile (it marks the version seen): nothing left to say.
  if (sameVersion(getSetting("app.lastSeenVersion"), __APP_VERSION__)) return;
  void setSetting("app.lastSeenVersion", __APP_VERSION__);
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
