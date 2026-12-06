// The Insights page (docs/insights.md): a view in the main sheet, like Scheduled. Lazy chunk.
// It paints the last snapshot in its first frame, then refreshes in the background and swaps
// changed numbers in. Its keys are its own (capture listener while it is on top); only G Y is a
// keymap command. Triage, compose and chip keys are inert here.

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { insights as C, duration } from "../delight/copy";
import { ledger } from "../delight/ledger";
import { openPopover } from "../delight/popovers";
import { TIME_MODEL_V, type Baseline } from "../delight/timeModel";
import { localDay } from "../delight/api";
import { focusApi } from "../focus/api";
import { focusStore } from "../focus/focusStore";
import { useAiStatus } from "../ai/store";
import { setSetting, useSettings } from "../settings/store";
import { showToast } from "../../app/toasts";
import { SEARCH_EVENT } from "../../app/nativeBridge";
import { chordFromEvent, isEditableTarget, isImeKey, keymap } from "../../lib/keys";
import { insightsApi, tzArg, type InsightsData, type People } from "./api";
import { Card, DoneBody, HowPopover, InboxBody, RecordsBody, RepliesBody, TimeBody } from "./cards";
import { ProfileBody, listRows, type AiState, type ProfilePage } from "./Profile";
import { YearMap } from "./YearMap";
import { copyShareImage, copyText } from "./shareImage";
import { insightsStore } from "./store";
import {
  RANGES,
  chapterMilestone,
  computeRecords,
  doneCard,
  chapterDay,
  inboxCard,
  inboxProjection,
  lifetimeDecisions,
  mergeRecords,
  nextChapter,
  nextMilestone,
  profile,
  readOut,
  readingLine,
  recap,
  recordRows,
  repliesCard,
  sinceLine,
  timeCard,
  yearMap,
  type Range,
} from "./metrics";
import "./insights.css";

/** Locale first weekday, 0 = Sunday. */
export function firstWeekday(): number {
  try {
    const loc = new Intl.Locale(navigator.language) as Intl.Locale & { weekInfo?: { firstDay: number }; getWeekInfo?: () => { firstDay: number } };
    const wi = loc.getWeekInfo?.() ?? loc.weekInfo;
    if (wi?.firstDay) return wi.firstDay % 7;
  } catch {
    /* fall through */
  }
  return /^en-US|^en$/.test(typeof navigator !== "undefined" ? navigator.language : "") ? 0 : 1;
}

/** Inert here (docs/insights.md §4): every triage, compose and chip key. */
const INERT = /^[e#rchtzslmufx!0-9]$/i;

/** Run a keymap command once the page has closed and the shell's handlers are live again. */
function afterClose(fn: () => void): void {
  insightsStore.hide();
  requestAnimationFrame(() => requestAnimationFrame(fn));
}

type CardId = "time" | "year" | "inbox" | "replies" | "done" | "profile" | "records";

/** `open`: on screen. Once opened the view stays mounted (hidden) so Esc paints the view under
 *  it at once and the next G Y paints the last numbers in the same frame; nothing runs while it
 *  is hidden. `active`: on screen with no dialog over it (its keys are live). */
/** How long a chapter waits for the people pass before it is saved without its senders line. */
const CHAPTER_PEOPLE_WAIT_MS = 4000;

/** Memoised (its props are two booleans): once opened and hidden, a Shell render (every list
 *  key) never re-runs it (docs/insights.md §6: nothing on any key handler outside its view). */
export default memo(function InsightsView({ open = true, active }: { open?: boolean; active: boolean }) {
  const { values } = useSettings();
  const baseline = (values["delight.baseline"] ?? "mouse") as Baseline;
  const level = values["delight.level"] ?? "full";
  const levelOff = level === "off";
  const showPeople = values["insights.people"] !== false;
  const aiStatus = useAiStatus();
  const [range, setRangeState] = useState<Range>((values["insights.range"] as Range) ?? "month");
  const [data, setData] = useState<InsightsData | null>(null);
  const [ready, setReady] = useState(false);
  const [people, setPeople] = useState<People | null>(null);
  // The people pass answered (or failed, or took too long): a chapter may be saved.
  const [peopleSettled, setPeopleSettled] = useState(false);
  const [needs, setNeeds] = useState<number | null>(null);
  const [mapMode, setMapMode] = useState<"handled" | "mail" | null>(null);
  const [focusIdx, setFocusIdx] = useState(0);
  const [mode, setMode] = useState<"cards" | "map" | "list">("cards");
  const [cursor, setCursor] = useState<number | null>(null);
  const [listIdx, setListIdx] = useState(0);
  const [how, setHow] = useState<CardId | null>(null);
  const [page, setPage] = useState<number | null>(null);
  const [recapLine, setRecapLine] = useState<string | null>(null);
  const [ai, setAi] = useState<AiState | null>(null);
  const inputs = useRef<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const cardEls = useRef(new Map<CardId, HTMLElement>());
  const fw = useMemo(() => firstWeekday(), []);
  const today = data?.today ?? localDay();

  // ── data: snapshot first (same frame), then refresh ──
  const apply = useCallback(
    (d: InsightsData, fresh: boolean) => {
      setData(d);
      if (!fresh) return;
      // Records: worked out here, kept by the core (only better ones replace).
      const recs = computeRecords(d, fw);
      void insightsApi.note({ kind: "records", records: recs, today: d.today }).catch(() => {});
      // Recap: once, the first open in a new week.
      if (values["insights.recap"] !== false) {
        const r = recap(d, baseline, fw);
        if (r) {
          setRecapLine(r.text);
          void insightsApi.note({ kind: "recapWeek", week: r.week }).catch(() => {});
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [baseline, fw],
  );
  useEffect(() => {
    if (!open) return;
    // Each open starts on card 1, out of the map and lists, with no popover.
    setFocusIdx(0);
    setMode("cards");
    setCursor(null);
    setHow(null);
    setAi(null);
    setRecapLine(null);
    setReady(false);
    setPeopleSettled(false);
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    void insightsApi
      .snapshot()
      .then((s) => {
        if (!alive || !s) return;
        try {
          const d = JSON.parse(s.json) as InsightsData;
          inputs.current = s.inputs;
          setData((cur) => cur ?? d);
        } catch {
          /* a bad snapshot: the refresh replaces it */
        }
      })
      .catch(() => {});
    const refresh = async () => {
      try {
        await ledger.flush();
        const now = Math.floor(Date.now() / 1000);
        const r = await insightsApi.refresh({
          today: localDay(),
          tz: tzArg(now - 760 * 86_400, now),
          inputs: `${TIME_MODEL_V}|${baseline}`,
          focusActive: focusStore.active,
          knownInputs: inputs.current,
        });
        if (!alive) return;
        inputs.current = r.inputs;
        if (r.data) apply(r.data, true);
        setReady(true);
        const d = r.data;
        // The first read is still going: come back for what it has added.
        if (d && !d.mailDone) timer = setTimeout(() => void refresh(), 1500);
      } catch {
        if (alive) setReady(true);
      }
    };
    void refresh();
    // Waiting on you: Focus's own count (idle read, cached per data version in the core).
    void focusApi
      .counts({ kind: "role", role: "inbox" }, -new Date().getTimezoneOffset())
      .then((c) => alive && setNeeds(c.needs))
      .catch(() => {});
    // With "Who fills your inbox" off, only the counts come back (no name reaches the page).
    const settle = setTimeout(() => alive && setPeopleSettled(true), CHAPTER_PEOPLE_WAIT_MS);
    void insightsApi
      .people(localDay(), values["insights.people"] !== false)
      .then((p) => alive && setPeople(p))
      .catch(() => {})
      .finally(() => alive && setPeopleSettled(true));
    return () => {
      alive = false;
      clearTimeout(settle);
      if (timer) clearTimeout(timer);
      void insightsApi.close().catch(() => {});
    };
    // The range only picks the snapshot key at open; a switch is pure TypeScript.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // ── derived ──
  const dismissed = data?.tipsDismissed ?? [];
  const [tipGone, setTipGone] = useState<string[]>([]);
  const t1 = useMemo(() => (data ? timeCard(data, range, baseline, [...dismissed, ...tipGone]) : null), [data, range, baseline, dismissed, tipGone]);
  const map = useMemo(() => (data ? yearMap(data, levelOff ? "mail" : mapMode, fw) : null), [data, mapMode, fw, levelOff]);
  const inbox = useMemo(() => (data ? inboxCard(data, range, () => inboxProjection(data)) : null), [data, range]);
  const replies = useMemo(() => (data ? repliesCard(data, range) : null), [data, range]);
  const done = useMemo(() => (data ? doneCard(data, range) : null), [data, range]);
  // Card 4's typical reply time is fixed at 12 weeks: the profile never follows the range.
  const typical = useMemo(() => (data ? repliesCard(data, "month").typical : null), [data]);
  const live = useMemo(() => (data ? profile(data, people, typical) : null), [data, people, typical]);
  const records = useMemo(() => (data ? mergeRecords(data.records, computeRecords(data, fw), data.today) : {}), [data, fw]);
  const life = data ? lifetimeDecisions(data) : 0;
  const recRows = useMemo(() => recordRows(records, range, today), [records, range, today]);
  const chapters = data?.chapters ?? [];
  const pages: ProfilePage[] = useMemo(() => [...chapters.map((c, i) => ({ kind: "chapter" as const, chapter: c, index: i })), { kind: "live" as const, index: chapters.length }], [chapters]);
  const pageIdx = page ?? pages.length - 1;

  // A chapter when the lifetime count reaches its milestone (numbers and trait ids only), once
  // the people pass has answered (or waited too long), dated the day the milestone was reached.
  // A milestone crossed while the page stayed closed past the next one is not made up later
  // from today's numbers; chapters are numbered by milestone, so none renumbers.
  useEffect(() => {
    if (!data || !live || !ready || levelOff || !peopleSettled) return;
    const ms = chapterMilestone(life);
    if (ms > 0 && !data.chapters.some((c) => c.decisions === ms)) {
      const day = chapterDay(data, ms) ?? data.today;
      const at = Math.floor(new Date(`${day}T12:00:00`).getTime() / 1000);
      void insightsApi
        .note({ kind: "chapter", decisions: ms, json: live.numbers, at })
        .then((r) => {
          if (r.chapterId !== null) setData((d) => (d ? { ...d, chapters: [...d.chapters, { id: r.chapterId!, at, decisions: ms, json: live.numbers, aiText: null, aiModel: null }] } : d));
        })
        .catch(() => {});
    }
  }, [data, live, life, ready, levelOff, peopleSettled]);

  const cardOrder: CardId[] = useMemo(() => {
    const o: CardId[] = [];
    if (!levelOff) o.push("time");
    o.push("year");
    if (!levelOff) o.push("inbox");
    o.push("replies");
    // Records beside Done for you (two half cards in one row), then the full-width profile.
    if (!levelOff && done && !done.hidden) o.push("done");
    if (!levelOff) o.push("records");
    o.push("profile");
    return o;
  }, [levelOff, done]);
  const focused = cardOrder[Math.min(focusIdx, cardOrder.length - 1)];

  // ── focus ring follows the cursor ──
  useLayoutEffect(() => {
    const el = cardEls.current.get(focused);
    if (!el || !active) return;
    if (document.activeElement !== el && !el.contains(document.activeElement)) el.focus({ preventScroll: true });
    el.scrollIntoView?.({ block: "nearest" });
  }, [focused, active, open, data !== null]); // eslint-disable-line react-hooks/exhaustive-deps

  const rangeRef = useRef(range);
  rangeRef.current = range;
  const setRange = (r: Range) => {
    if (r === rangeRef.current) return;
    setRangeState(r);
    setRecapLine(null);
    void setSetting("insights.range", r).catch(() => {});
    // 120 ms fade, only with motion on (reduced motion and level != full remove it).
    if (document.documentElement.dataset.delightMotion === "on" && grid.current?.animate) grid.current.animate([{ opacity: 0.55 }, { opacity: 1 }], { duration: 120, easing: "ease-out" });
  };

  const leave = () => insightsStore.hide();

  const cardText = (id: CardId): string => {
    if (!data) return "";
    const head = (l: string) => `${l}\n`;
    switch (id) {
      case "time":
        if (!t1) return "";
        return t1.empty ? `${head(C.timeLabel)}${C.emptyTime}` : [C.timeLabel, t1.decisionsMode ? t1.main : `${t1.main} ${C.boughtBack}`, t1.decisionsMode ? null : t1.line2, t1.keyShare !== null ? C.keyShare(t1.keyShare * 100) : null, t1.months, t1.equivalence].filter(Boolean).join("\n");
      case "year":
        return [C.yearLabel, map?.above, map?.below].filter(Boolean).join("\n");
      case "inbox":
        return [inbox?.zeroMode ? C.inboxZeroLabel : C.inboxLabel, inbox && inbox.from !== null && inbox.to !== null ? `${inbox.from.toLocaleString("en-US")} → ${inbox.to.toLocaleString("en-US")}` : null, inbox?.inOut, inbox?.projection].filter(Boolean).join("\n");
      case "replies":
        return [C.repliesLabel, replies?.typicalText ? `${replies.typicalText} ${C.typicalReply}` : C.emptyReplies, replies?.beforeAfter, replies && replies.words ? `${C.wordsWritten(replies.words)} ${C.wordsTail}` : null].filter(Boolean).join("\n");
      case "done":
        return [C.doneLabel, done?.chips, done?.caught, done?.summaries].filter(Boolean).join("\n");
      case "profile":
        // People lists and AI text are never copied.
        return [C.profileLabel, ...(live?.sentences ?? []), ...(levelOff ? [] : (live?.traitLines ?? []))].join("\n");
      case "records":
        return [C.recordsLabel, ...recRows.map((r) => `${r.label}${r.value ? `: ${r.value}` : ""} · ${r.day}`)].join("\n");
    }
  };

  const copyImage = () => {
    if (!t1 || t1.empty) return;
    void copyShareImage({ main: t1.main, label: t1.decisionsMode ? C.timeLabel : `${C.timeLabel}`, line: t1.line2 }).then((ok) => ok && showToast({ key: "insights-copy", text: C.copiedImage, ttl: 2400 }));
  };

  const dismissTip = () => {
    if (!t1?.tip) return;
    const k = t1.tip.kind;
    setTipGone((g) => [...g, k]);
    void insightsApi.note({ kind: "tip", id: k }).catch(() => {});
  };

  const rowsList = listRows(showPeople ? people : null);
  const onRow = (i: number) => {
    const r = rowsList[i];
    if (!r) return;
    afterClose(() => window.dispatchEvent(new CustomEvent(SEARCH_EVENT, { detail: { q: `${r.kind}:${r.email}` } })));
  };
  const makeSplit = (email: string) => afterClose(() => window.dispatchEvent(new CustomEvent("pg:new-split-from", { detail: { from: email } })));
  const startFocus = () => afterClose(() => keymap.run("focus.toggle"));

  const curPage = pages[Math.min(pageIdx, pages.length - 1)];
  const openAi = () => {
    if (!curPage?.chapter) return;
    setAi({ phase: "confirm", preview: null, error: null });
    void insightsApi
      .ai("preview", curPage.chapter.id)
      .then((r) => setAi((a) => (a ? { ...a, preview: r.preview } : a)))
      .catch((e) => setAi((a) => (a ? { ...a, phase: "error", error: String((e as { message?: string })?.message ?? e) } : a)));
  };
  const sendAi = () => {
    const ch = curPage?.chapter;
    if (!ch) return;
    setAi((a) => (a ? { ...a, phase: "sending" } : a));
    void insightsApi
      .ai("send", ch.id)
      .then((r) => {
        setAi(null);
        setData((d) => (d ? { ...d, chapters: d.chapters.map((c) => (c.id === ch.id ? { ...c, aiText: r.text, aiModel: r.model } : c)) } : d));
      })
      // Only a reply with a number not in the payload is "rejected"; a network or key failure
      // says so (the core's message).
      .catch((e: { code?: string; message?: string }) => setAi((a) => (a ? { ...a, phase: "error", error: e?.code === "rejected" ? C.aiRejected : (e?.message ?? C.aiFailed) } : a)));
  };
  const removeAi = () => {
    const ch = curPage?.chapter;
    if (!ch) return;
    void insightsApi.ai("remove", ch.id).catch(() => {});
    setData((d) => (d ? { ...d, chapters: d.chapters.map((c) => (c.id === ch.id ? { ...c, aiText: null, aiModel: null } : c)) } : d));
  };

  // ── keys (docs/insights.md §4): local to the view ──
  // The listener is installed once; it calls this render's handlers (never a stale closure).
  const fn = useRef({ setRange, copyImage, dismissTip, onRow, cardText, startFocus, leave, makeSplit, openAi, sendAi, removeAi });
  fn.current = { setRange, copyImage, dismissTip, onRow, cardText, startFocus, leave, makeSplit, openAi, sendAi, removeAi };
  // Stable callbacks for the memoised card bodies (a range switch or Esc re-renders only what changed).
  const cb = useMemo(
    () => ({
      dismissTip: () => fn.current.dismissTip(),
      copyImage: () => fn.current.copyImage(),
      startFocus: () => fn.current.startFocus(),
      onRow: (i: number) => fn.current.onRow(i),
      makeSplit: (e: string) => fn.current.makeSplit(e),
      openAi: () => fn.current.openAi(),
      sendAi: () => fn.current.sendAi(),
      cancelAi: () => setAi(null),
      removeAi: () => fn.current.removeAi(),
    }),
    [],
  );
  const st = useRef({ focused, mode, cursor, listIdx, how, map, rowsList, ai, cardOrder, focusIdx, range, pageIdx, pages: pages.length });
  st.current = { focused, mode, cursor, listIdx, how, map, rowsList, ai, cardOrder, focusIdx, range, pageIdx, pages: pages.length };
  // A G sequence under way (G then S): the second key is the keymap's, never the page's.
  const pending = useRef<string | null>(null);
  useEffect(() => keymap.onPendingChange((p) => void (pending.current = p)), []);
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isImeKey(e) || pending.current) return;
      if (isEditableTarget(e.target) && e.key !== "Escape") return;
      // Focus inside the sidebar: its own keys (G Y still reaches the keymap).
      if ((e.target as Element | null)?.closest?.(".sb")) return;
      const s = st.current;
      const chord = chordFromEvent(e);
      if (!chord) return;
      // Stops the key before the keymap (its listener is on the window's bubble phase); other
      // capture listeners (the ledger's key-or-click note, timings) still see it.
      const eat = () => {
        e.preventDefault();
        e.stopPropagation();
      };
      const move = (k: number) => setFocusIdx((i) => Math.max(0, Math.min(s.cardOrder.length - 1, i + k)));
      if (chord === "escape") {
        eat();
        if (s.ai) return setAi(null);
        if (s.how) return setHow(null);
        if (s.mode !== "cards") {
          setMode("cards");
          setCursor(null);
          return;
        }
        return fn.current.leave();
      }
      if (chord === "mod+shift+c") {
        eat();
        return fn.current.copyImage();
      }
      if (chord === "mod+c") {
        const sel = window.getSelection?.();
        if (sel && !sel.isCollapsed) return;
        eat();
        void copyText(fn.current.cardText(s.focused)).then(() => showToast({ key: "insights-copy", text: C.copiedText, ttl: 1600 }));
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return; // ⌘K and the rest: the keymap's
      if (s.mode === "map" && s.map) {
        const last = s.map.todayIndex >= 0 ? s.map.todayIndex : s.map.cells.length - 1;
        const d = chord === "up" || chord === "k" ? -1 : chord === "down" || chord === "j" ? 1 : chord === "left" ? -7 : chord === "right" ? 7 : 0;
        if (d) {
          eat();
          setCursor((c) => Math.max(0, Math.min(last, (c ?? last) + d)));
          return;
        }
      }
      if (s.mode === "list") {
        if (chord === "down" || chord === "j" || chord === "up" || chord === "k") {
          eat();
          const d = chord === "down" || chord === "j" ? 1 : -1;
          setListIdx((i) => Math.max(0, Math.min(s.rowsList.length - 1, i + d)));
          return;
        }
        if (chord === "enter") {
          eat();
          return fn.current.onRow(s.listIdx);
        }
      }
      switch (chord) {
        case "j":
        case "down":
        case "tab":
          eat();
          return move(1);
        case "k":
        case "up":
        case "shift+tab":
          eat();
          return move(-1);
        case "]":
        case "[": {
          eat();
          const i = RANGES.indexOf(s.range);
          return fn.current.setRange(RANGES[Math.max(0, Math.min(RANGES.length - 1, i + (chord === "]" ? 1 : -1)))]);
        }
        case "i":
          eat();
          if (s.focused === "time") return openPopover("how");
          return setHow((h) => (h === s.focused ? null : (s.focused as CardId)));
        case "left":
        case "right":
          if (s.focused === "profile" && s.pages > 1) {
            eat();
            setAi(null);
            return setPage(Math.max(0, Math.min(s.pages - 1, s.pageIdx + (chord === "right" ? 1 : -1))));
          }
          return;
        case "enter":
          eat();
          if (s.focused === "time") return fn.current.dismissTip();
          if (s.focused === "year" && s.map) {
            setMode("map");
            setCursor(s.map.todayIndex >= 0 ? s.map.todayIndex : s.map.cells.length - 1);
            return;
          }
          if (s.focused === "inbox") return fn.current.startFocus();
          if (s.focused === "profile" && s.rowsList.length) {
            setMode("list");
            setListIdx(0);
          }
          return;
        case "space":
          eat();
          return;
      }
      // Everything a triage, compose or chip key would do: nothing here.
      if (INERT.test(e.key) && !e.shiftKey) eat();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  // Back on the page from a dialog over it: focus the card again.
  useEffect(() => {
    if (active) cardEls.current.get(st.current.focused)?.focus({ preventScroll: true });
  }, [active]);

  const reg = (id: CardId) => (el: HTMLElement | null) => {
    if (el) cardEls.current.set(id, el);
    else cardEls.current.delete(id);
  };
  const focusCard = (id: CardId) => () => {
    const i = cardOrder.indexOf(id);
    if (i >= 0 && i !== focusIdx) setFocusIdx(i);
  };
  const howFor = (id: CardId, text: string | string[]) => (how === id ? <HowPopover text={text} onClose={() => setHow(null)} /> : null);
  const reading = data ? readingLine(data) : null;
  const readOutFor = useCallback((i: number) => (data && map ? readOut(data, map.cells[i], map.mode) : ""), [data, map]);

  return (
    <div className="ins-page" hidden={!open} ref={root} role="main" aria-label="Insights" data-insights-ready={ready ? "1" : undefined} data-insights-range={range} data-insights-mode={mode}>
      <div className="ins-inner">
        <header className="ins-head">
          <div>
            <h1 className="ins-title">{C.title}</h1>
            <p className="ins-since">
              {data ? sinceLine(data) : C.sinceNoStart}
              {reading ? ` · ${reading}` : ""}
            </p>
          </div>
          <div className="ins-range" role="tablist" aria-label="Range">
            {RANGES.map((r) => (
              <button key={r} type="button" role="tab" aria-selected={r === range} className={`ins-range-btn${r === range ? " is-on" : ""}`} data-tip={r === range ? "Showing this range" : `Show ${C.ranges[r].toLowerCase()}`} onClick={() => setRange(r)}>
                {C.ranges[r]}
              </button>
            ))}
            <span className="ins-keys ins-range-keys" aria-hidden="true">
              <kbd>[</kbd>
              <kbd>]</kbd>
            </span>
          </div>
        </header>
        {recapLine && (
          <p className="ins-recap" data-insights-recap="">
            <strong>Last week</strong> {recapLine}
          </p>
        )}
        {levelOff && <p className="ins-recap">{C.levelOff}</p>}
        {!data ? (
          <p className="ins-counting">{C.counting}</p>
        ) : (
          <div className="ins-grid" ref={grid}>
            {!levelOff && t1 && (
              <Card id="time" label={C.timeLabel} focused={focused === "time"} ref={reg("time")} onFocusCard={focusCard("time")} onHow={() => openPopover("how")} className="ins-span">
                <TimeBody t={t1} onTipDismiss={cb.dismissTip} onCopyImage={cb.copyImage} />
              </Card>
            )}
            {map && (
              <Card id="year" label={C.yearLabel} focused={focused === "year"} ref={reg("year")} onFocusCard={focusCard("year")} onHow={() => setHow(how === "year" ? null : "year")} how={howFor("year", C.howYear)} className={`ins-span${mode === "map" ? " is-map" : ""}`}>
                <div className="ins-year-top">
                  {map.above && <p className="ins-support ins-numline">{map.above}</p>}
                  {!levelOff && (
                    <div className="ins-switch" role="tablist" aria-label="Map">
                      {(["handled", "mail"] as const).map((m) => (
                        <button key={m} type="button" role="tab" aria-selected={map.mode === m} className={`ins-range-btn${map.mode === m ? " is-on" : ""}`} data-tip={m === "handled" ? "Decisions and replies per day" : "Mail received and sent per day"} onClick={() => setMapMode(m)}>
                          {m === "handled" ? C.modeHandled : C.modeMail}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <YearMap map={map} cursor={mode === "map" ? cursor : null} readOut={readOutFor} label={C.yearLabel} />
                <div className="ins-legend ins-muted">
                  <span>{C.less}</span>
                  {[0, 1, 2, 3, 4].map((l) => (
                    <span key={l} className={`ins-sw ins-c--${l}`} />
                  ))}
                  <span>{C.more}</span>
                  {map.mode === "handled" && (
                    <>
                      <span className="ins-sw ins-sw--dot" /> <span>{C.legendZero}</span>
                      <span className="ins-sw ins-c--caught" /> <span>{C.legendCaught}</span>
                      <span className="ins-sw ins-c--before" /> <span>{C.beforePeregrine}</span>
                    </>
                  )}
                  {map.mode === "mail" && map.cells.some((c) => c.level === -3) && (
                    <>
                      <span className="ins-sw ins-c--notread" /> <span>{C.notRead}</span>
                    </>
                  )}
                </div>
                {map.empty ? <p className="ins-support">{C.emptyYear}</p> : map.below && <p className="ins-support ins-numline">{map.below}</p>}
              </Card>
            )}
            {!levelOff && inbox && (
              <Card id="inbox" label={inbox.zeroMode ? C.inboxZeroLabel : C.inboxLabel} focused={focused === "inbox"} ref={reg("inbox")} onFocusCard={focusCard("inbox")} onHow={() => setHow(how === "inbox" ? null : "inbox")} how={howFor("inbox", C.howInbox)}>
                <InboxBody c={inbox} needs={needs} onFocus={cb.startFocus} />
              </Card>
            )}
            {replies && (
              <Card id="replies" label={C.repliesLabel} focused={focused === "replies"} ref={reg("replies")} onFocusCard={focusCard("replies")} onHow={() => setHow(how === "replies" ? null : "replies")} how={howFor("replies", C.howReplies)}>
                <RepliesBody r={replies} showWords={!levelOff} />
              </Card>
            )}
            {!levelOff && done && !done.hidden && (
              <Card id="done" label={C.doneLabel} focused={focused === "done"} ref={reg("done")} onFocusCard={focusCard("done")} onHow={() => setHow(how === "done" ? null : "done")} how={howFor("done", C.howDone)}>
                <DoneBody d={done} />
              </Card>
            )}
            {!levelOff && (
              <Card id="records" label={C.recordsLabel} focused={focused === "records"} ref={reg("records")} onFocusCard={focusCard("records")} onHow={() => setHow(how === "records" ? null : "records")} how={howFor("records", C.howRecords)} className={done && !done.hidden ? undefined : "ins-span"}>
                <RecordsBody rows={recRows} next={C.next(nextMilestone(life), nextMilestone(life) - life)} />
              </Card>
            )}
            {live && (
              <Card id="profile" label={C.profileLabel} focused={focused === "profile"} ref={reg("profile")} onFocusCard={focusCard("profile")} onHow={() => setHow(how === "profile" ? null : "profile")} how={howFor("profile", C.howProfile)} className="ins-span">
                <ProfileBody
                  live={live}
                  page={curPage}
                  pages={pages.length}
                  nextAt={nextChapter(life)}
                  people={people}
                  showPeople={showPeople}
                  listMode={mode === "list"}
                  listIndex={listIdx}
                  levelOff={levelOff}
                  aiOn={!!aiStatus?.configured}
                  ai={ai}
                  onRow={cb.onRow}
                  onMakeSplit={cb.makeSplit}
                  onAi={cb.openAi}
                  onAiSend={cb.sendAi}
                  onAiCancel={cb.cancelAi}
                  onAiRemove={cb.removeAi}
                />
              </Card>
            )}
          </div>
        )}
        <footer className="ins-foot ins-muted">
          <button type="button" className="ins-link" data-tip="How every number here is worked out" onClick={() => openPopover("how")}>
            How we count
          </button>{" "}
          · {C.footer}
        </footer>
      </div>
    </div>
  );
});

export { duration };
