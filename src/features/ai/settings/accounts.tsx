// Settings › AI › Accounts: "Write in my style" first, then AI on or off per account (off: nothing
// from it is ever sent) with, under each enabled account, its style notes (folded; only while
// Write in my style is on).

import { useState } from "react";
import { api, type AiProvider, type AiStatus } from "../../../lib/api";
import { accountColor } from "../../../lib/format";
import type { AccountLive } from "../../../app/data";
import { registerSettingsGroup } from "../../settings/registry";
import { Empty, Fold, Row, Switch, useSaver } from "../../settings/ui";
import { useSettings } from "../../settings/store";
import { refreshAiStatus, useAiStatus } from "../store";
import { StyleAccount, WriteInMyStyle } from "../style";
import { useAiSettingsCtx } from "./state";

registerSettingsGroup({
  id: "ai.accounts",
  section: "ai",
  order: 30,
  title: "Accounts",
  when: (c) => c.ai.configured,
  fallback: "ai.key",
  rows: [
    { id: "ai.accounts", label: "AI per account", tip: "When off, this account’s mail is never sent to a model.", keywords: ["account", "privacy", "turn off ai"], keys: ["ai.accountEnabled"] },
    { id: "ai.style", label: "Write in my style", tip: "Drafts follow each account’s style notes.", keywords: ["writing style", "voice"], keys: ["ai.useWritingStyle"] },
    { id: "ai.styleNotes", label: "Style notes", tip: "How you write from this account; drafts follow it.", keywords: ["writing style", "voice", "tone", "generate"], keys: ["ai.styleProfiles"], parent: "ai.style" },
  ],
  render: (c) => <AiAccounts accounts={c.accounts} />,
});

function AiAccounts({ accounts }: { accounts: AccountLive[] }) {
  const status = useAiStatus();
  const { provider } = useAiSettingsCtx();
  const style = useSettings().values["ai.useWritingStyle"];
  return (
    <div data-setting-id="ai.accounts">
      <WriteInMyStyle />
      {accounts.length === 0 && <Empty>No accounts yet</Empty>}
      {accounts.map((a) => (
        <AiAccount key={a.id} account={a} status={status} provider={provider} style={style} />
      ))}
    </div>
  );
}

function AiAccount({ account: a, status, provider, style }: { account: AccountLive; status: AiStatus | null; provider: AiProvider; style: boolean }) {
  const saver = useSaver();
  const [pending, setPending] = useState<boolean | null>(null);
  const on = pending ?? status?.perAccountEnabled[a.id] !== false;
  const has = status?.styleProfiles?.[a.id] === true;
  const set = (v: boolean) => {
    setPending(v);
    void saver.run(() => api.aiSettingsSet({ accountEnabled: { [a.id]: v } }).then(refreshAiStatus).then(() => undefined)).finally(() => setPending(null));
  };
  return (
    <>
      <Row
        id={`ai.account:${a.id}`}
        tip={null}
        state={saver.state}
        label={
          <>
            <span className="acc-dot" style={{ ["--acc" as string]: accountColor(a.color) }} />
            {a.email}
          </>
        }
      >
        <Switch label={`AI for ${a.email}`} checked={on} onChange={set} />
      </Row>
      {on && style && (
        <Fold id={`ai.styleNotes:${a.id}`} rowId={`ai.styleNotes:${a.id}`} nested label="Style notes" tip="How you write from this account; drafts follow it." count={has ? "Set" : undefined} changed={false}>
          {() => <StyleAccount account={a} enabled={on} provider={provider} />}
        </Fold>
      )}
    </>
  );
}
