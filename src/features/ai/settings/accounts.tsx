// Settings › AI › Accounts: AI on or off per account (off: nothing from it is ever sent), each
// enabled account's style notes (folded), and "Write in my style".

import { useState } from "react";
import { api, type AiProvider, type AiStatus } from "../../../lib/api";
import { accountColor } from "../../../lib/format";
import type { AccountLive } from "../../../app/data";
import { registerSettingsGroup } from "../../settings/registry";
import { Empty, Fold, Row, Switch, useSaver } from "../../settings/ui";
import { refreshAiStatus, useAiStatus } from "../store";
import { StyleAccount, WriteInMyStyle } from "../style";
import { useAiSettingsCtx } from "./state";

registerSettingsGroup({
  id: "ai.accounts",
  section: "ai",
  order: 30,
  title: "Accounts",
  when: (c) => c.ai.configured,
  rows: [
    { id: "ai.accounts", label: "AI per account", tip: "When off, this account’s mail is never sent to a model.", keywords: ["account", "privacy", "turn off ai"], keys: ["ai.accountEnabled"] },
    { id: "ai.styleNotes", label: "Style notes", tip: "How you write from this account; drafts follow it.", keywords: ["writing style", "voice", "tone", "generate"], keys: ["ai.styleProfiles"] },
    { id: "ai.style", label: "Write in my style", tip: "Drafts follow each account’s style notes.", keywords: ["writing style", "voice"], keys: ["ai.useWritingStyle"] },
  ],
  render: (c) => <AiAccounts accounts={c.accounts} />,
});

function AiAccounts({ accounts }: { accounts: AccountLive[] }) {
  const status = useAiStatus();
  const { provider } = useAiSettingsCtx();
  return (
    <div data-setting-id="ai.accounts">
      {accounts.length === 0 && <Empty>No accounts yet</Empty>}
      {accounts.map((a) => (
        <AiAccount key={a.id} account={a} status={status} provider={provider} />
      ))}
      <WriteInMyStyle />
    </div>
  );
}

function AiAccount({ account: a, status, provider }: { account: AccountLive; status: AiStatus | null; provider: AiProvider }) {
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
      {on && (
        <Fold id={`ai.styleNotes:${a.id}`} rowId={`ai.styleNotes:${a.id}`} label="Style notes" tip="How you write from this account; drafts follow it." count={has ? "Set" : undefined} changed={false}>
          {() => <StyleAccount account={a} enabled={on} provider={provider} />}
        </Fold>
      )}
    </>
  );
}
