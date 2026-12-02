// Settings → AI → Spend: what AI has cost, from the local log of every request
// (ai_spend, one SQL aggregate; local, a few ms). OpenRouter's own total for the
// key is fetched in the background and appears when it arrives; nothing waits on it.

import { useEffect, useState } from "react";
import { api, type AiOpenRouterUsage, type AiSpend, type AiSpendRow } from "../../lib/api";
import { featureLabel, requestsLabel, spendWindows, totalTitle, usd } from "./spend";

export function SpendSettings({ openrouterKey }: { openrouterKey: boolean }) {
  const [spend, setSpend] = useState<AiSpend | null>(null);
  const [orUsage, setOrUsage] = useState<AiOpenRouterUsage | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const load = () => {
    const w = spendWindows();
    return api.aiSpend(w.dayStart, w.monthStart).then(setSpend, (e) => setErr(String((e as { message?: string })?.message ?? e)));
  };
  useEffect(() => {
    void load();
  }, []);
  useEffect(() => {
    if (!openrouterKey) {
      setOrUsage(null);
      return;
    }
    let live = true;
    api.aiOpenrouterUsage().then(
      (u) => live && setOrUsage(u),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [openrouterKey]);

  const clear = async () => {
    if (!confirm) {
      setConfirm(true);
      return;
    }
    setConfirm(false);
    try {
      await api.aiSpendClear();
      await load();
    } catch (e) {
      setErr(String((e as { message?: string })?.message ?? e));
    }
  };

  const empty = !!spend && spend.allTime.requests === 0;
  const estimated = !!spend && spend.allTime.estimatedUsd > 0;

  return (
    <section className="ai-set-sec" aria-labelledby="ai-spend-h">
      <h3 id="ai-spend-h">
        Spend
        {orUsage && (
          <span className="ai-h-aside" title="OpenRouter’s own count for this key, all apps that use it included">
            OpenRouter says: {usd(orUsage.usageUsd)} total for this key
          </span>
        )}
      </h3>
      <div className="ai-spend-totals" aria-busy={!spend}>
        {(
          [
            ["Today", spend?.today],
            ["This month", spend?.month],
            ["All time", spend?.allTime],
          ] as const
        ).map(([label, t]) => (
          <div key={label} className="ai-spend-total" title={t ? totalTitle(t) : undefined}>
            <span className="ai-spend-label">{label}</span>
            <span className="ai-spend-usd">{t ? usd(t.costUsd) : "—"}</span>
            <span className="ai-spend-sub">{t ? requestsLabel(t.requests) : " "}</span>
          </div>
        ))}
      </div>
      {spend && !empty && (spend.byFeature.length > 0 || spend.byModel.length > 0) && (
        <div className="ai-spend-cols">
          <Breakdown title="By feature · 30 days" rows={spend.byFeature} label={(r) => featureLabel(r.key)} />
          <Breakdown title="By model · 30 days" rows={spend.byModel} label={(r) => r.key} />
        </div>
      )}
      <div className="ai-spend-foot">
        <p className="ai-help">
          {empty
            ? "Nothing spent yet. Every AI request is counted here, on this Mac."
            : estimated
              ? "Claude numbers are estimated from token usage at list price. OpenRouter numbers are what OpenRouter reported."
              : "Counted on this Mac from what each request used."}
        </p>
        {!empty && spend && (
          <button
            className={`ai-btn ${confirm ? "ai-btn--danger" : "ai-btn--quiet"}`}
            onClick={() => void clear()}
            onBlur={() => setConfirm(false)}
            title="Forget the spend history on this Mac (nothing at the provider changes)"
          >
            {confirm ? "Clear — sure?" : "Clear history"}
          </button>
        )}
      </div>
      {err && <p className="ai-help is-bad">{err}</p>}
    </section>
  );
}

function Breakdown({ title, rows, label }: { title: string; rows: AiSpendRow[]; label: (r: AiSpendRow) => string }) {
  if (!rows.length) return null;
  return (
    <div className="ai-spend-col">
      <div className="ai-spend-col-h">{title}</div>
      <ul className="ai-spend-rows">
        {rows.map((r) => (
          <li key={`${r.provider ?? ""}|${r.key}`} title={`${requestsLabel(r.requests)} · ${r.tokens.toLocaleString("en-US")} tokens${r.estimatedUsd > 0 ? " · estimated at list price" : ""}`}>
            <span className="ai-spend-key">{label(r)}</span>
            <span className="ai-spend-val">
              {r.estimatedUsd > 0 && <span className="ai-spend-est">≈</span>}
              {usd(r.costUsd)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
