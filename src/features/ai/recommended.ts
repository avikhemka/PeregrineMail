// "Use recommended models" (docs/ai-speed-and-cost.md §6): one press sets the fast model for
// summaries, chips and checks and the strong model for writing, by turning the preset on and
// clearing the active provider's per-job choices. The toast offers Undo and Z, which put back
// the choices and the preset it replaced. Z is taken only while this toast is the newest one
// with Z (a newer undoable action owns Z from then on), and never from a field.
//
// Run from the button in Settings › AI › Per job and from the palette ("Use recommended AI
// models", no key). Nothing here sends mail anywhere: it is a settings change.

import { api, type AiJob, type AiProvider, type AiStatus } from "../../lib/api";
import { isEditableTarget } from "../../lib/keys";
import { liveToast, showToast } from "../../app/toasts";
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

/** Z (no modifier, not in a field) undoes while toast `id` still shows its Z chip. */
function armZ(id: number, undo: () => void): void {
  disarm?.();
  if (typeof window === "undefined") return;
  const onKey = (e: KeyboardEvent) => {
    const t = liveToast(id);
    if (!t || !t.keys?.includes("Z")) return off();
    if (e.key.toLowerCase() !== "z" || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.repeat || e.isComposing) return;
    if (isEditableTarget(e.target)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    undo();
  };
  const timer = setTimeout(() => off(), RECOMMENDED_UNDO_MS + 100);
  const off = () => {
    window.removeEventListener("keydown", onKey, true);
    clearTimeout(timer);
    if (disarm === off) disarm = null;
  };
  window.addEventListener("keydown", onKey, true);
  disarm = off;
}
