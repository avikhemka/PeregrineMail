// Settings › AI › Usage: what AI has cost, from the local log of every request (ai_spend, one
// SQL aggregate, a few ms). OpenRouter's own total for the key is fetched in the background only
// while OpenRouter is the active provider with a key; nothing waits on it.

import { useEffect, useState, useSyncExternalStore } from "react";
import { api, type AiOpenRouterUsage, type AiSpend, type AiSpendRow } from "../../../lib/api";
import { registerSettingsGroup } from "../../settings/registry";
import { Confirm, Fold, Row, useSaver } from "../../settings/ui";
import { activeProvider, providerStatus } from "../settingsForm";
import { amountLabel, featureLabel, requestsLabel, spendNote, spendWindows, subLabel, totalTitle, usd } from "../spend";
import { useAiStatus } from "../store";

// Bumped on every key save or removal: OpenRouter's total is refetched for the new key.
let keyGen = 0;
const subs = new Set<() => void>();
export function bumpKeyGen(): void {
  keyGen++;
  for (const f of subs) f();
}
const useKeyGen = () =>
  useSyncExternalStore(
    (f) => (subs.add(f), () => void subs.delete(f)),
    () => keyGen,
    () => keyGen,
  );

registerSettingsGroup({
  id: "ai.usage",
  section: "ai",
  order: 90,
  when: (c) => c.ai.configured,
  fallback: "ai.key",
  rows: [
    { id: "ai.spend", label: "Usage", tip: "Counted on this Mac from what each request used.", keywords: ["spend", "cost", "billing", "money", "tokens"], fold: "ai.spend" },
    { id: "ai.spendOpenRouter", label: "OpenRouter total", tip: "OpenRouter’s own count for this key, other apps included.", keywords: ["credits", "balance"], fold: "ai.spend" },
    { id: "ai.spendClear", label: "Clear history…", keywords: ["reset usage", "delete usage"], fold: "ai.spend" },
  ],
  render: () => <Usage />,
});

function Usage() {
  const status = useAiStatus();
  const gen = useKeyGen();
  const openrouter = activeProvider(status) === "openrouter" && providerStatus(status, "openrouter").configured;
  const [spend, setSpend] = useState<AiSpend | null>(null);
  const [or, setOr] = useState<AiOpenRouterUsage | null>(null);
  const saver = useSaver();
  const load = () => {
    const w = spendWindows();
    return api.aiSpend(w.dayStart, w.monthStart).then(setSpend, (e) => saver.fail(String((e as { message?: string })?.message ?? e)));
  };
  useEffect(() => {
    void load();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    // A new key, a removed key or another provider: the old total never stays on screen.
    setOr(null);
    if (!openrouter) return;
    let live = true;
    api.aiOpenrouterUsage().then(
      (u) => live && setOr(u),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [openrouter, gen]);
  const month = spend ? `${amountLabel(spend.month)} this month` : undefined;
  return (
    <Fold id="ai.spend" rowId="ai.spend" label="Usage" count={month ? <span data-tip={totalTitle(spend!.month)}>{month}</span> : <span className="skel set-skel-inline" />} changed={false}>
      {() => <UsageDetail spend={spend} or={or} saver={saver} reload={load} />}
    </Fold>
  );
}

function UsageDetail({ spend, or, saver, reload }: { spend: AiSpend | null; or: AiOpenRouterUsage | null; saver: ReturnType<typeof useSaver>; reload: () => Promise<void> }) {
  const [confirm, setConfirm] = useState(false);
  if (!spend) return null;
  const empty = spend.allTime.requests === 0;
  const total = (id: string, label: string, t: AiSpend["today"]) => (
    <Row id={id} label={label} tip={null} value={<span data-tip={totalTitle(t)}>{subLabel(t)}</span>}>
      <span className="set-amount">{amountLabel(t)}</span>
    </Row>
  );
  return (
    <>
      {total("ai.spendToday", "Today", spend.today)}
      {total("ai.spendAll", "All time", spend.allTime)}
      {or && (
        <Row id="ai.spendOpenRouter" label="OpenRouter total" tip="OpenRouter’s own count for this key, other apps included.">
          <span className="set-amount">{usd(or.usageUsd)}</span>
        </Row>
      )}
      {!empty && <Breakdown title="By feature · 30 days" rows={spend.byFeature} label={(r) => featureLabel(r.key)} />}
      {!empty && <Breakdown title="By model · 30 days" rows={spend.byModel} label={(r) => r.key} />}
      {!empty &&
        (confirm ? (
          <Confirm
            text="Clear the usage history on this Mac? Nothing changes at the provider."
            action="Clear"
            onCancel={() => setConfirm(false)}
            onConfirm={() => {
              setConfirm(false);
              void saver.run(async () => {
                await api.aiSpendClear();
                await reload();
              });
            }}
          />
        ) : (
          <Row
            id="ai.spendClear"
            tip={spendNote(spend.allTime) || null}
            state={saver.state}
            label={
              <button type="button" className="set-row-btn" onClick={() => setConfirm(true)}>
                Clear history…
              </button>
            }
          />
        ))}
    </>
  );
}

function Breakdown({ title, rows, label }: { title: string; rows: AiSpendRow[]; label: (r: AiSpendRow) => string }) {
  if (!rows.length) return null;
  return (
    <div className="set-breakdown">
      <div className="set-breakdown-h">{title}</div>
      {rows.map((r) => {
        const unpriced = r.unpriced ?? 0;
        const some = unpriced > 0 && unpriced < r.requests;
        return (
          <div
            key={`${r.provider ?? ""}|${r.key}`}
            className="set-breakdown-row"
            data-tip={`${requestsLabel(r.requests)} · ${r.tokens.toLocaleString("en-US")} tokens${r.estimatedUsd > 0 ? " · estimated at list price" : ""}${unpriced > 0 ? ` · ${unpriced.toLocaleString("en-US")} with no known price` : ""}`}
          >
            <span className="set-breakdown-key">{label(r)}</span>
            <span className="set-amount">
              {r.estimatedUsd > 0 && "≈"}
              {amountLabel(r)}
              {some && " + unpriced"}
            </span>
          </div>
        );
      })}
    </div>
  );
}
