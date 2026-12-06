// "Use recommended models" (docs/ai-speed-and-cost.md §6): one press sets the fast model for
// summaries, chips and checks and the strong model for writing, by turning the preset on and
// clearing the active provider's per-job choices. The toast offers Undo and Z, which put back
// the choices and the preset it replaced. Z is taken only right after (nothing pressed or
// clicked since), while this toast is the newest one with Z, and never from a field.
//
// Run from the button in Settings › AI › Per job and from the palette ("Use recommended AI
// models", no key). Nothing here sends mail anywhere: it is a settings change.

import { api, type AiJob, type AiProvider, type AiStatus } from "../../lib/api";
import { isEditableTarget } from "../../lib/keys";
import { liveToast, showToast, updateToast } from "../../app/toasts";
import { canRecommend, recommendedInput, restoreInput } from "./settingsForm";
import { peekAiStatus, refreshAiStatus } from "./store";

/** How long the Undo toast (and its Z) lives. */
export const RECOMMENDED_UNDO_MS = 8000;

let disarm: (() => void) | null = null;

function activeProvider(s: AiStatus | null): AiProvider {
  return s?.provider ?? "openrouter";
}

/** Whether the button / command can act: a key, the table resolves for every job here, and the
 *  preset is not already on with nothing overridden. */
export function recommendedState(s: AiStatus | null): "unavailable" | "on" | "off" {
  const p = activeProvider(s);
  if (!s?.configured || !canRecommend(s, p)) return "unavailable";
  const overridden = Object.values(s.providers?.[p]?.jobModels ?? {}).some((m) => !!m?.trim());
  return s.modelPreset === "recommended" && !overridden ? "on" : "off";
}

/** Turn the recommended models on. Resolves false when there was nothing to do. */
export async function applyRecommendedModels(status: AiStatus | null = peekAiStatus()): Promise<boolean> {
  const st = recommendedState(status);
  if (st === "unavailable") {
    showToast({ key: "ai-recommended", text: status?.configured ? "No recommended models for this provider" : "Add an AI key in Settings first", ttl: 2500 });
    return false;
  }
  if (st === "on") {
    showToast({ key: "ai-recommended", text: "Recommended models are already on", ttl: 2000 });
    return false;
  }
  const p = activeProvider(status);
  const prevPreset = status?.modelPreset ?? "custom";
  const prevJobs: Partial<Record<AiJob, string>> = { ...(status?.providers?.[p]?.jobModels ?? {}) };
  try {
    await api.aiSettingsSet(recommendedInput(p));
  } catch (e) {
    showToast({ key: "ai-recommended", tone: "danger", text: "Couldn’t turn on the recommended models", detail: String((e as { message?: string })?.message ?? e) });
    return false;
  }
  void refreshAiStatus();
  let done = false;
  const undo = () => {
    if (done) return;
    done = true;
    disarm?.();
    void api
      .aiSettingsSet(restoreInput(p, prevPreset, prevJobs))
      .then(() => {
        void refreshAiStatus();
        showToast({ key: "ai-recommended", text: "Your model choices are back", ttl: 2000 });
      })
      .catch((e) => showToast({ key: "ai-recommended", tone: "danger", text: "Couldn’t put your model choices back", detail: String((e as { message?: string })?.message ?? e) }));
  };
  const id = showToast({
    key: "ai-recommended",
    text: "Recommended models are on",
    keys: ["Z"],
    keysLabel: "to undo",
    action: { label: "Undo", run: undo },
    ttl: RECOMMENDED_UNDO_MS,
  });
  armZ(id, undo);
  return true;
}

/** "Use my default model": the preset off, so every job without its own choice uses the
 *  provider's Model (the per-job choices are left as they are). */
export async function useMyDefaultModel(): Promise<boolean> {
  try {
    await api.aiSettingsSet({ modelPreset: "custom" });
  } catch (e) {
    showToast({ key: "ai-recommended", tone: "danger", text: "Couldn’t turn off the recommended models", detail: String((e as { message?: string })?.message ?? e) });
    return false;
  }
  void refreshAiStatus();
  showToast({ key: "ai-recommended", text: "Every job without its own choice uses your default model", ttl: 2500 });
  return true;
}

const MODIFIERS = new Set(["Shift", "Meta", "Control", "Alt", "CapsLock", "Fn"]);

/** Z (no modifier, not in a field) undoes while toast `id` still shows its Z chip and nothing
 *  else was done since: any other key, or a click outside the toast, may be an undoable action
 *  of its own (archiving a row shows no toast), so Z hands back to the app's own undo then and
 *  the toast drops its Z chip (its Undo button still works). */
function armZ(id: number, undo: () => void): void {
  disarm?.();
  if (typeof window === "undefined") return;
  const onKey = (e: KeyboardEvent) => {
    const t = liveToast(id);
    if (!t || !t.keys?.includes("Z")) return off();
    if (e.isComposing || MODIFIERS.has(e.key)) return;
    if (e.key.toLowerCase() !== "z" || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.repeat) return giveUp();
    if (isEditableTarget(e.target)) return giveUp();
    e.preventDefault();
    e.stopImmediatePropagation();
    undo();
  };
  const onPointer = (e: Event) => {
    const el = e.target as { closest?: (s: string) => unknown } | null;
    if (el?.closest?.(".toast")) return;
    giveUp();
  };
  const timer = setTimeout(() => off(), RECOMMENDED_UNDO_MS + 100);
  const giveUp = () => {
    off();
    const t = liveToast(id);
    if (t?.keys?.includes("Z")) updateToast(id, { keys: undefined, keysLabel: undefined });
  };
  const off = () => {
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("pointerdown", onPointer, true);
    clearTimeout(timer);
    if (disarm === off) disarm = null;
  };
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("pointerdown", onPointer, true);
  disarm = off;
}
