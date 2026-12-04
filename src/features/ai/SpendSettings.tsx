// Settings → AI → Spend: what AI has cost, from the local log of every request
// (ai_spend, one SQL aggregate; local, a few ms). OpenRouter's own total for the
// key is fetched in the background, only while OpenRouter is the chosen provider, and
// appears when it arrives; nothing waits on it.

import { useEffect, useMemo, useRef, useState } from "react";
import { api, type AiOpenRouterUsage, type AiSpend, type AiSpendRow } from "../../lib/api";
import { amountLabel, confirmGuard, featureLabel, requestsLabel, spendNote, spendWindows, subLabel, totalTitle, usd } from "./spend";

export function SpendSettings({ openrouter, keyGen = 0 }: { /** OpenRouter is the chosen provider and has a key. */ openrouter: boolean; /** Changes whenever a key is saved or removed. */ keyGen?: number }) {
  const [spend, setSpend] = useState<AiSpend | null>(null);
  const [orUsage, setOrUsage] = useState<AiOpenRouterUsage | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const clearBtn = useRef<HTMLButtonElement>(null);
  const guard = useMemo(() => confirmGuard(setConfirm), []);

  const load = () => {
    const w = spendWindows();
    return api.aiSpend(w.dayStart, w.monthStart).then(setSpend, (e) => setErr(String((e as { message?: string })?.message ?? e)));
  };
  useEffect(() => {
    void load();
    return () => guard.disarm();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    // A new key, a removed key or another provider: the old total never stays on screen.
    setOrUsage(null);
    if (!openrouter) return;
    let live = true;
    api.aiOpenrouterUsage().then(
      (u) => live && setOrUsage(u),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [openrouter, keyGen]);

  // While armed: Escape or a press anywhere else disarms (the guard also times out).
  useEffect(() => {
    if (!confirm) return;
    const down = (e: PointerEvent) => {
      if (!clearBtn.current?.contains(e.target as Node)) guard.disarm();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") guard.disarm();
    };
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("keydown", key, true);
    };
  }, [confirm, guard]);

  const clear = async () => {
    if (!guard.press()) return;
    try {
      await api.aiSpendClear();
      await load();
    } catch (e) {
      setErr(String((e as { message?: string })?.message ?? e));
    }
  };

  const empty = !!spend && spend.allTime.requests === 0;
  const note = spend ? spendNote(spend.allTime) : "";

  return (
    <section className="ai-set-sec" aria-labelledby="ai-spend-h">
      <h3 id="ai-spend-h">
        Spend
        {orUsage && (
          <span className="ai-h-aside" data-tip="OpenRouter’s own count for this key, all apps that use it included">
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
          <div key={label} className="ai-spend-total" data-tip={t ? totalTitle(t) : undefined}>
            <span className="ai-spend-label">{label}</span>
            <span className="ai-spend-usd">{t ? amountLabel(t) : "—"}</span>
            <span className="ai-spend-sub">{t ? subLabel(t) : " "}</span>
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
        <p className="ai-help">{empty ? "Nothing spent yet. Every AI request is counted here, on this Mac." : note || "Counted on this Mac from what each request used."}</p>
        {!empty && spend && (
          <button
            ref={clearBtn}
            className={`ai-btn ${confirm ? "ai-btn--danger" : "ai-btn--quiet"}`}
            onClick={() => void clear()}
            data-tip="Forget the spend history on this Mac (nothing at the provider changes)"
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
        {rows.map((r) => {
          const unpriced = r.unpriced ?? 0;
          const some = unpriced > 0 && unpriced < r.requests;
          return (
            <li
              key={`${r.provider ?? ""}|${r.key}`}
              data-tip={`${requestsLabel(r.requests)} · ${r.tokens.toLocaleString("en-US")} tokens${r.estimatedUsd > 0 ? " · estimated at list price" : ""}${unpriced > 0 ? ` · ${unpriced.toLocaleString("en-US")} with no known price` : ""}`}
            >
              <span className="ai-spend-key">{label(r)}</span>
              <span className="ai-spend-val">
                {r.estimatedUsd > 0 && <span className="ai-spend-est">≈</span>}
                {amountLabel(r)}
                {some && <span className="ai-spend-est"> + unpriced</span>}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
