import { memo } from "react";
// Card 6 (docs/insights.md §3): your mail and how you handle it, chapters, the two people lists
// (in memory only) and the optional AI write-up.

import { insights as C, replyTime, shortDay } from "../delight/copy";
import type { Chapter, People, WriteupPreview } from "./api";
import { chapterNumber, type Profile as P } from "./metrics";
import { localDay } from "../delight/api";
import { traitLine } from "./traits";

export interface ProfilePage {
  kind: "live" | "chapter";
  chapter?: Chapter;
  index: number;
}

export interface AiState {
  phase: "confirm" | "sending" | "error";
  preview: WriteupPreview | null;
  error: string | null;
}

interface Props {
  live: P;
  page: ProfilePage;
  pages: number;
  nextAt: number;
  people: People | null;
  showPeople: boolean;
  listMode: boolean;
  listIndex: number;
  levelOff: boolean;
  aiOn: boolean;
  ai: AiState | null;
  onRow: (i: number) => void;
  onMakeSplit: (email: string) => void;
  onAi: () => void;
  onAiSend: () => void;
  onAiCancel: () => void;
  onAiRemove: () => void;
}

/** Rows in list order: senders, then people you replied to. */
export function listRows(p: People | null): { kind: "from" | "to"; email: string }[] {
  if (!p) return [];
  return [...p.senders.map((s) => ({ kind: "from" as const, email: s.email })), ...p.replied.map((r) => ({ kind: "to" as const, email: r.email }))];
}

function chapterLines(ch: Chapter): { sentences: string[]; traits: string[] } {
  const j = ch.json as Record<string, unknown>;
  const num = (k: string) => (typeof j[k] === "number" ? (j[k] as number) : null);
  const sentences: string[] = [];
  if (num("recvPerDay") !== null && num("sentPerDay") !== null) sentences.push(C.recvSend(num("recvPerDay")!, num("sentPerDay")!));
  if (num("halfSenders") !== null && num("halfSharePct") !== null) sentences.push(C.senders(num("halfSenders")!, num("halfSharePct")!));
  if (num("attachPct") !== null) sentences.push(C.attachments(num("attachPct")!));
  if (num("writeHour") !== null) sentences.push(C.writeHour(num("writeHour")!));
  const ids = Array.isArray(j.traits) ? (j.traits as string[]) : [];
  const traits = ids.map((id) => traitLine({ id: id as never, value: num(`trait_${id}`) ?? 0, strength: 0 }, replyTime));
  return { sentences, traits };
}

export const ProfileBody = memo(function ProfileBody(p: Props) {
  const isLive = p.page.kind === "live";
  const ch = p.page.chapter;
  const lines = isLive ? { sentences: p.live.sentences, traits: p.live.traitLines } : chapterLines(ch!);
  const rows = listRows(p.people);
  let r = -1;
  return (
    <>
      <div className="ins-profile">
        <p className="ins-chapter ins-muted" data-insights-chapter={isLive ? "live" : String(ch!.id)}>
          {isLive ? C.soFar : C.chapter(chapterNumber(ch!.decisions), localDay(new Date(ch!.at * 1000)))}
          {p.pages > 1 && (
            <span className="ins-pager">
              {" "}
              · {p.page.index + 1} of {p.pages} <kbd>←</kbd>
              <kbd>→</kbd>
            </span>
          )}
          {isLive && <span> · {C.nextChapter(p.nextAt)}</span>}
        </p>
        {!isLive && ch?.aiText && (
          <div className="ins-ai-text">
            <p>{ch.aiText}</p>
            <p className="ins-muted ins-small">
              {C.aiBy(ch.aiModel ?? "AI", localDay(new Date(ch.at * 1000)))}{" "}
              <button type="button" className="ins-link" data-tip="Remove this write-up" onClick={p.onAiRemove}>
                {C.aiRemove}
              </button>
            </p>
          </div>
        )}
        {lines.sentences.length ? (
          <div className="ins-sentences">
            {lines.sentences.map((s) => (
              <p key={s}>{s}</p>
            ))}
          </div>
        ) : (
          isLive && <p className="ins-support">{C.emptyProfile}</p>
        )}
        {!p.levelOff && (
          <>
            <h3 className="ins-sub">{C.howYouHandle}</h3>
            {lines.traits.length ? (
              <ul className="ins-traits">
                {lines.traits.map((t) => (
                  <li key={t}>{t}</li>
                ))}
              </ul>
            ) : (
              isLive && <p className="ins-support">{C.emptyTraits(p.live.decisions)}</p>
            )}
          </>
        )}
        {p.aiOn && !isLive && !ch?.aiText && !p.ai && (
          <button type="button" className="ins-btn" data-tip="Shows exactly what would be sent first" onClick={p.onAi}>
            {C.aiButton}
          </button>
        )}
        {p.ai && ch && (
          <div className="ins-ai-sheet" role="dialog" aria-label="Write it up with AI">
            <p className="ins-sub">{C.aiWhat}</p>
            <pre className="ins-payload">{p.ai.preview ? JSON.stringify(p.ai.preview.payload, null, 2) : "…"}</pre>
            {p.ai.preview && <p className="ins-support">{C.aiCost(p.ai.preview.provider === "anthropic" ? "the Claude API" : "OpenRouter", p.ai.preview.estCostUsd === null ? "unknown" : `$${p.ai.preview.estCostUsd.toFixed(4)}`)} {p.ai.preview.model}</p>}
            {p.ai.error && <p className="ins-support">{p.ai.error}</p>}
            <div className="ins-ai-actions">
              <button type="button" className="ins-btn ins-btn--primary" data-tip="Send these numbers" disabled={p.ai.phase === "sending" || !p.ai.preview} onClick={p.onAiSend}>
                {C.aiSend}
              </button>
              <button type="button" className="ins-btn" data-tip="Send nothing" onClick={p.onAiCancel}>
                {C.aiCancel}
              </button>
            </div>
          </div>
        )}
      </div>
      {p.showPeople && p.people && (p.people.senders.length > 0 || p.people.replied.length > 0) && (
        <div className={`ins-people${p.listMode ? " is-list" : ""}`}>
          {p.people.senders.length > 0 && (
            <div className="ins-plist">
              <h3 className="ins-sub">{C.whoFills}</h3>
              {p.people.capped && <p className="ins-muted ins-small">{C.capped}</p>}
              <ul role="listbox" aria-label={C.whoFills}>
                {p.people.senders.map((s) => {
                  r++;
                  const i = r;
                  return (
                    <li key={s.email} role="option" aria-selected={p.listMode && p.listIndex === i} className={`ins-prow${p.listMode && p.listIndex === i ? " is-cursor" : ""}`} data-insights-row={i} onClick={() => p.onRow(i)}>
                      <span className="ins-pname">{s.name}</span>
                      <span className="ins-pnum">{s.count.toLocaleString("en-US")}</span>
                      <span className="ins-pnum ins-muted">{Math.round(s.share * 100)}%</span>
                      <span className="ins-muted ins-small">{s.person ? C.person : C.automated}</span>
                      <button
                        type="button"
                        className="ins-link ins-small"
                        data-tip="A split for mail from this sender"
                        onClick={(e) => {
                          e.stopPropagation();
                          p.onMakeSplit(s.email);
                        }}
                      >
                        {C.makeSplit}
                      </button>
                    </li>
                  );
                })}
              </ul>
              {p.people.splits.length > 0 && <p className="ins-support ins-numline">{p.people.splits.map((x) => `${x.name} ${Math.round(x.share * 100)}%`).join(" · ")}</p>}
            </div>
          )}
          {p.people.replied.length > 0 && (
            <div className="ins-plist">
              <h3 className="ins-sub">{C.whoYouWrite}</h3>
              <ul role="listbox" aria-label={C.whoYouWrite}>
                {p.people.replied.map((x) => {
                  r++;
                  const i = r;
                  return (
                    <li key={x.email} role="option" aria-selected={p.listMode && p.listIndex === i} className={`ins-prow${p.listMode && p.listIndex === i ? " is-cursor" : ""}`} data-insights-row={i} onClick={() => p.onRow(i)}>
                      <span className="ins-pname">{x.name}</span>
                      <span className="ins-muted">{C.replied(x.replies, x.medianSecs !== null ? replyTime(x.medianSecs) : null)}</span>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          {rows.length === 0 && null}
        </div>
      )}
    </>
  );
});

export { shortDay };
