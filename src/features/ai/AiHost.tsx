// App-level AI wiring, mounted once by the Shell: the "AI settings" command and
// panel, and a fallback for ⇧S when no conversation is open.

import { useEffect, useState } from "react";
import { useAppData } from "../../app/data";
import { useCommand } from "../../app/keyboard";
import { showToast } from "../../app/toasts";
import { lazyPreload } from "../../lib/lazy";
import { onOpenAiSettings, useAiStatus, type SettingsFocus } from "./store";

// P8: the AI settings panel is its own chunk, preloaded at idle (src/lib/lazy.tsx).
const AiSettings = lazyPreload(() => import("./AiSettings").then((m) => m.AiSettings));

/** `keysActive` false while a shell modal owns the screen: ⇧S says nothing behind it. */
export function AiHost({ keysActive = true }: { keysActive?: boolean } = {}) {
  const { accounts } = useAppData();
  const status = useAiStatus();
  const [open, setOpen] = useState<{ focus?: SettingsFocus; accountId?: string } | null>(null);

  useEffect(() => onOpenAiSettings((focus, accountId) => setOpen({ focus, accountId })), []);
  useCommand("ai.settings", () => {
    setOpen({});
    return true;
  });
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

  if (!open) return null;
  return <AiSettings accounts={accounts ?? []} focus={open.focus} focusAccount={open.accountId} onClose={() => setOpen(null)} />;
}
