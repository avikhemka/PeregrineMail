// App-level AI wiring, mounted once by the Shell: the "AI settings" command and
// panel, and a fallback for ⇧S when no conversation is open.

import { useEffect, useState } from "react";
import { useAppData } from "../../app/data";
import { useCommand } from "../../app/keyboard";
import { showToast } from "../../app/toasts";
import { AiSettings } from "./AiSettings";
import { onOpenAiSettings, useAiStatus, type SettingsFocus } from "./store";

export function AiHost() {
  const { accounts } = useAppData();
  const status = useAiStatus();
  const [open, setOpen] = useState<{ focus?: SettingsFocus; accountId?: string } | null>(null);

  useEffect(() => onOpenAiSettings((focus, accountId) => setOpen({ focus, accountId })), []);
  useCommand("ai.settings", () => {
    setOpen({});
    return true;
  });
  // Registered first, so the thread view's handler wins when a thread is open.
  useCommand(
    "ai.summarize",
    () => {
      showToast({ key: "ai-sum", text: "Open a conversation to summarise it", ttl: 2000 });
      return true;
    },
    !!status?.configured,
  );

  if (!open) return null;
  return <AiSettings accounts={accounts ?? []} focus={open.focus} focusAccount={open.accountId} onClose={() => setOpen(null)} />;
}
