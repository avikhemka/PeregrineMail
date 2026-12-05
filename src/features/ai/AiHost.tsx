// App-level AI wiring, mounted once by the Shell: a fallback for ⇧S when no conversation is
// open. AI settings live in Settings → AI; the Shell opens them for openAiSettings (store.ts).

import { useCommand } from "../../app/keyboard";
import { showToast } from "../../app/toasts";
import { useAiStatus } from "./store";
import { applyRecommendedModels } from "./recommended";

/** `keysActive` false while a shell modal owns the screen: ⇧S says nothing behind it. */
export function AiHost({ keysActive = true }: { keysActive?: boolean } = {}) {
  const status = useAiStatus();
  // A fallback: the open conversation's handler (AiSummary) always wins, whatever order the
  // two registered in (this one re-registers when the AI status loads).
  useCommand(
    "ai.summarize",
    () => {
      showToast({ key: "ai-sum", text: "Open a conversation to summarise it", ttl: 2000 });
      return true;
    },
    !!status?.configured && keysActive,
    { fallback: true },
  );
  // Palette only (no key): the same as Settings › AI › Per job › Use recommended models.
  useCommand(
    "ai.useRecommended",
    () => {
      void applyRecommendedModels(status);
      return true;
    },
    keysActive,
  );
  return null;
}
