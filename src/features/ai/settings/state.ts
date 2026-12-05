// Settings → AI: which provider the panel shows. The provider switch is optimistic: the picked
// provider shows at once (its groups gate on whether it has a key), the backend follows.

import { useMemo, useSyncExternalStore } from "react";
import type { AiProvider } from "../../../lib/api";
import { activeProvider, providerStatus } from "../settingsForm";
import { useAiStatus } from "../store";

let picked: AiProvider | null = null;
const subs = new Set<() => void>();

export function setPickedProvider(p: AiProvider | null): void {
  picked = p;
  for (const f of subs) f();
}

const subscribe = (f: () => void) => {
  subs.add(f);
  return () => void subs.delete(f);
};

/** The provider Settings shows (picked, else active), whether it has a key, and whether the
 *  backend knows answer chips. */
export function useAiSettingsCtx(): { provider: AiProvider; configured: boolean; chips: boolean } {
  const status = useAiStatus();
  const p = useSyncExternalStore(subscribe, () => picked, () => picked);
  const provider = p ?? activeProvider(status);
  const configured = providerStatus(status, provider).configured;
  const chips = !!status?.chips;
  return useMemo(() => ({ provider, configured, chips }), [provider, configured, chips]);
}
