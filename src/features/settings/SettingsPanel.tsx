// Settings (docs/settings-redesign.md): one sheet over the app. The shell only: the section nav
// (⌘1–⌘9, J/K), Settings search, deep-link jumps, the ignored-settings line, and the registered
// groups of the active section. Each section's rows live in sections/*.tsx (AI: ai/settings).

import { useEffect, useMemo, useRef, useState } from "react";
import { useAppData } from "../../app/data";
import { useCommand } from "../../app/keyboard";
import { showTipFor } from "../../app/tooltip";
import { isImeKey, keymap } from "../../lib/keys";
import type { SettingsFocus } from "../ai/store";
import { useAiSettingsCtx } from "../ai/settings/state";
import { setFoldOpen } from "./folds";
import { fallbackRow, groupsFor, settingsSearchExtras, rememberSection, rowDef, searchSettings, sectionTitle, SECTIONS, type SearchExtra, type SearchHit, type SectionId, type SettingsCtx } from "./registry";
import { dismissWarnings, useSettings } from "./store";
import { shellCallbacks } from "./shell";
import { Box } from "./ui";
import "./sections";
import "./settings.css";

export type { SectionId } from "./registry";

/** Where Settings → AI puts the cursor when an AI card or link opened it (`n` changes per request). */
export interface AiFocus {
  focus?: SettingsFocus;
  accountId?: string;
  n: number;
}

/** A row to land on (palette "Settings: Undo send", an AI card); `n` changes per request. */
export interface SettingsJump {
  row: string;
  n: number;
}

/** AI card focus → the row it lands on. */
export function aiFocusRow(f: AiFocus): string {
  if (f.focus === "model") return "ai.model";
  if (f.focus === "style") return f.accountId ? `ai.styleNotes:${f.accountId}` : "ai.style";
  if (f.focus === "accounts") return "ai.accounts";
  return "ai.key";
}

const FIELD = (el: Element | null): boolean => {
  if (!el) return false;
  const h = el as HTMLElement;
  if (h.isContentEditable || el.tagName === "TEXTAREA" || el.tagName === "SELECT") return true;
  return el.tagName === "INPUT" && !["checkbox", "radio", "button", "submit"].includes((el as HTMLInputElement).type);
};

const FOCUSABLE = "button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex='0']";

/** The control ↓/↑ land on in a row: the row itself when it is a button (a fold), else its first control. */
function anchorOf(row: Element): HTMLElement | null {
  if (row.tagName === "BUTTON") return row as HTMLElement;
  if (row.classList.contains("wn-rel")) return row.querySelector<HTMLElement>(".wn-head");
  // A label that is itself an action (an account, a signature, "Add account…") comes first.
  return row.querySelector<HTMLElement>(".set-row-label .set-row-btn:not(:disabled)") ?? row.querySelector<HTMLElement>(`.set-row-ctl :is(${FOCUSABLE})`) ?? row.querySelector<HTMLElement>(FOCUSABLE);
}

const ROWS = ".set-row:not(.set-row--empty):not(.set-row--skel), .set-key-row, .wn-rel";

const navKey = (i: number) => String(i + 1);

export function SettingsPanel({
  section,
  jump,
  aiFocus,
  onClose,
  onAddAccount,
}: {
  section?: SectionId;
  jump?: SettingsJump | null;
  aiFocus?: AiFocus | null;
  onClose: () => void;
  onAddAccount: () => void;
}) {
  const [cur, setCurRaw] = useState<SectionId>(section ?? "accounts");
  const [q, setQ] = useState("");
  const [hit, setHit] = useState(0);
  const [land, setLand] = useState<{ row: string; n: number } | null>(null);
  const landSeq = useRef(0);
  const { accounts } = useAppData();
  const { values, warnings, loaded } = useSettings();
  const ai = useAiSettingsCtx();
  const ctx: SettingsCtx = useMemo(() => ({ accounts: accounts ?? [], values, ai }), [accounts, values, ai]);
  const sheet = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const navRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const [details, setDetails] = useState(false);
  const focusNavRef = useRef<() => void>(() => {});
  shellCallbacks.addAccount = onAddAccount;
  shellCallbacks.close = onClose;

  const setCur = (id: SectionId) => {
    rememberSection(id);
    setCurRaw(id);
  };
  const setCurRef = useRef(setCur);
  setCurRef.current = setCur;

  /** Switch section, open the row's fold, then (effect below) scroll to it, focus it, flash it.
   *  A section result ("section:time") switches and puts the cursor on its nav item. */
  const goTo = (row: string) => {
    if (row.startsWith("section:")) {
      const i = SECTIONS.findIndex((s) => s.id === row.slice(8));
      if (i < 0) return;
      setQ("");
      setCur(SECTIONS[i].id);
      requestAnimationFrame(() => navRefs.current[i]?.focus({ preventScroll: true }));
      return;
    }
    const def = row.startsWith("shortcuts.cmd:") ? { section: "shortcuts" as SectionId, fold: undefined } : rowDef(row);
    if (!def) return;
    if (def.fold) setFoldOpen(def.fold, true);
    // A per-entity row folds under its own id ("ai.styleNotes:acc1").
    if (row.includes(":") && !row.startsWith("shortcuts.cmd:")) setFoldOpen(row, true);
    setQ("");
    setCur(def.section);
    setLand({ row, n: ++landSeq.current });
  };
  const goToRef = useRef(goTo);
  goToRef.current = goTo;

  // Opened (or re-asked) for a section, a row or an AI card's field.
  useEffect(() => {
    if (section) setCur(section);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [section]);
  useEffect(() => {
    if (jump) goToRef.current(jump.row);
  }, [jump?.n]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (aiFocus) goToRef.current(aiFocusRow(aiFocus));
  }, [aiFocus?.n]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    body.current?.scrollTo({ top: 0 });
  }, [cur]);
  useEffect(() => {
    // A jump puts the cursor on its row; otherwise the section list has it.
    if (jump || aiFocus) return;
    navRefs.current[SECTIONS.findIndex((s) => s.id === cur)]?.focus({ preventScroll: true });
    // Only on open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Land: wait for the row (a section mounts, a fold opens, AI status arrives), then show it. A
  // row that is only shown under another ("Weekdays only" under Remind automatically, every AI
  // row under a saved key) lands on that one when it is still missing after a moment.
  useEffect(() => {
    if (!land) return;
    let tries = 0;
    let raf = 0;
    let flash: ReturnType<typeof setTimeout> | undefined;
    const locate = (row: string) => {
      const el = body.current?.querySelector<HTMLElement>(`[data-setting-id="${CSS.escape(row)}"]`);
      if (!el) return null;
      const target = body.current?.querySelector<HTMLElement>(`[data-jump="${CSS.escape(row)}"]`) ?? anchorOf(el);
      if (target) return { el, target };
      // A row with nothing to press (a number, a list's heading, a switch that is off for now):
      // the row itself takes the cursor, as after Esc leaves a field.
      el.tabIndex = -1;
      return { el, target: el };
    };
    const find = () => {
      let hit = locate(land.row);
      if (!hit && tries >= 20) {
        for (let fb = fallbackRow(land.row), n = 0; fb && !hit && n < 4; fb = fallbackRow(fb), n++) hit = locate(fb);
      }
      if (!hit) {
        if (++tries < 90) raf = requestAnimationFrame(find);
        else focusNavRef.current();
        return;
      }
      const { el, target } = hit;
      el.scrollIntoView({ block: "center" });
      target.focus({ preventScroll: true });
      el.classList.add("is-flash");
      flash = setTimeout(() => el.classList.remove("is-flash"), 600);
    };
    raf = requestAnimationFrame(find);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(flash);
    };
  }, [land]);

  // Esc: leave a field, then clear the search, then close. (Menus, lists and confirms take their
  // own Esc first; a field with an uncommitted edit puts its value back first.) Leaving a field
  // keeps the cursor on its row, so ↓/↑ go on from there.
  useCommand("nav.back", () => {
    const a = document.activeElement as HTMLElement | null;
    if (a && sheet.current?.contains(a) && FIELD(a)) {
      const row = a !== search.current ? a.closest<HTMLElement>(ROWS) : null;
      a.blur();
      if (row) {
        row.tabIndex = -1;
        row.focus({ preventScroll: true });
      } else if (a !== search.current) focusNavRef.current();
      return true;
    }
    if (q) {
      setQ("");
      return true;
    }
    onClose();
    return true;
  });
  useCommand("settings.open", () => {
    onClose();
    return true;
  });

  // ⌘1…⌘9 jump to a section (⌘0 does nothing here); ⌘F or / (outside a field) focus search.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // The Shortcuts recorder owns every key while it records (⌘1 must be bindable).
      if (sheet.current?.querySelector(".set-key-row.is-recording")) return;
      const plainMod = e.metaKey && !e.shiftKey && !e.altKey && !e.ctrlKey;
      if (plainMod && /^Digit[0-9]$/.test(e.code)) {
        e.preventDefault();
        e.stopPropagation();
        const d = Number(e.code.slice(5));
        const s = SECTIONS[d - 1];
        if (!s) return;
        setQ("");
        setCurRef.current(s.id);
        navRefs.current[d - 1]?.focus({ preventScroll: true });
      } else if ((plainMod && e.code === "KeyF") || (e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey && !FIELD(e.target as Element))) {
        e.preventDefault();
        e.stopPropagation();
        search.current?.focus();
        search.current?.select();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  // Keyboard users get the tips too: a row control with :focus-visible for 600 ms shows its label's tip.
  useEffect(() => {
    const el = body.current;
    if (!el) return;
    let t: ReturnType<typeof setTimeout> | undefined;
    const onFocus = (e: FocusEvent) => {
      clearTimeout(t);
      const target = e.target as HTMLElement;
      if (!target.matches?.(":focus-visible")) return;
      const label = target.closest(".set-row")?.querySelector<HTMLElement>(".set-row-label[data-tip]");
      if (!label) return;
      t = setTimeout(() => document.activeElement === target && showTipFor(label), 600);
    };
    const onBlur = () => clearTimeout(t);
    el.addEventListener("focusin", onFocus);
    el.addEventListener("focusout", onBlur);
    return () => {
      clearTimeout(t);
      el.removeEventListener("focusin", onFocus);
      el.removeEventListener("focusout", onBlur);
    };
  }, []);

  const focusNav = () => navRefs.current[SECTIONS.findIndex((s) => s.id === cur)]?.focus();
  focusNavRef.current = focusNav;
  const focusFirst = () => {
    const first = [...(body.current?.querySelectorAll(ROWS) ?? [])].map(anchorOf).find((a): a is HTMLElement => !!a);
    first?.focus();
  };

  // In the content: ↓/↑ go from row to row (from a one-line field too: leaving it commits it, as
  // Tab does), ← back to the section list (not from a field, where it moves the caret).
  const contentKeys = (e: React.KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.defaultPrevented || isImeKey(e.nativeEvent)) return;
    const t = e.target as HTMLElement;
    if (t.isContentEditable || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.closest(".set-pop, [role=listbox], [role=menu], .ai-job-pop, .set-sig, .set-snip-form")) return;
    if (e.key === "ArrowLeft") {
      if (FIELD(t) || t.closest("[role=radiogroup]")) return;
      e.preventDefault();
      focusNav();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      const rows = [...(body.current?.querySelectorAll(ROWS) ?? [])].filter((r) => r.getClientRects().length);
      const here = t.closest(ROWS);
      const i = here ? rows.indexOf(here) : -1;
      const step = e.key === "ArrowDown" ? 1 : -1;
      for (let j = i + step; j >= 0 && j < rows.length; j += step) {
        const a = anchorOf(rows[j]);
        if (a && a !== t) {
          e.preventDefault();
          a.focus();
          a.closest(ROWS)?.scrollIntoView({ block: "nearest" });
          return;
        }
      }
    }
  };

  const extra = useMemo<SearchExtra[]>(() => settingsSearchExtras(keymap.definitions()), []);
  const hits: SearchHit[] = useMemo(() => searchSettings(q, undefined, extra), [q, extra]);
  const groups = loaded ? groupsFor(cur, ctx) : [];
  const actions = groups.filter((g) => g.action);
  const alerts = (id: SectionId) => id === "accounts" && ctx.accounts.some((a) => a.state === "needs-auth");

  return (
    <div className="set-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="set-sheet" role="dialog" aria-label="Settings" ref={sheet}>
        <nav className="set-nav" aria-label="Settings sections">
          <input
            ref={search}
            className="set-field set-search"
            type="text"
            role="searchbox"
            placeholder="Search settings"
            aria-label="Search settings"
            spellCheck={false}
            autoComplete="off"
            value={q}
            data-keys="mod+f"
            onChange={(e) => {
              setQ(e.target.value);
              setHit(0);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                setHit((h) => Math.max(0, Math.min(hits.length - 1, h + (e.key === "ArrowDown" ? 1 : -1))));
              } else if (e.key === "Enter" && hits[hit]) {
                e.preventDefault();
                if (!e.repeat) goTo(hits[hit].id);
              } else if (e.key === "Escape" && q) {
                e.preventDefault();
                e.stopPropagation();
                setQ("");
              }
            }}
          />
          <ul
            className="set-nav-list"
            onKeyDown={(e) => {
              // ⌘K / ⌘J are not K / J: chords go on to the keymap.
              if (e.metaKey || e.ctrlKey || e.altKey) return;
              if (e.key === "ArrowRight" || e.key === "Enter") {
                e.preventDefault();
                e.stopPropagation();
                if (e.key === "Enter" && e.repeat) return;
                setQ("");
                requestAnimationFrame(focusFirst);
                return;
              }
              const i = SECTIONS.findIndex((s) => s.id === cur);
              const step = e.key === "ArrowDown" || e.key === "j" ? 1 : e.key === "ArrowUp" || e.key === "k" ? -1 : 0;
              if (!step) return;
              e.preventDefault();
              e.stopPropagation();
              const n = (i + step + SECTIONS.length) % SECTIONS.length;
              setQ("");
              setCur(SECTIONS[n].id);
              navRefs.current[n]?.focus();
            }}
          >
            {SECTIONS.map((s, i) => (
              <li key={s.id} className={i > 0 && SECTIONS[i - 1].cluster !== s.cluster ? "is-gap" : undefined}>
                <button
                  ref={(el) => {
                    navRefs.current[i] = el;
                  }}
                  className={`set-nav-item${cur === s.id && !q.trim() ? " is-active" : ""}`}
                  aria-current={cur === s.id && !q.trim() ? "page" : undefined}
                  onClick={() => {
                    setQ("");
                    setCur(s.id);
                  }}
                >
                  <span>{s.title}</span>
                  {alerts(s.id) && <i className="set-nav-alert" aria-label="Needs attention" />}
                  <kbd className="set-nav-kbd">⌘{navKey(i)}</kbd>
                </button>
              </li>
            ))}
          </ul>
          <footer className="set-nav-foot">
            <button
              type="button"
              className="set-version"
              onClick={() => {
                setQ("");
                setCur("whatsnew");
              }}
              data-tip={__APP_COMMIT__ ? `Commit ${__APP_COMMIT__}` : "What’s New"}
            >
              {__APP_VERSION__}
            </button>
            <button type="button" className="set-close" onClick={onClose} data-tip="Close settings" data-keys="escape" aria-label="Close settings">
              Esc
            </button>
          </footer>
        </nav>
        <div className="set-main">
          <div className="set-body scroll" ref={body} onKeyDown={contentKeys}>
            <div className="set-col">
              {warnings.length > 0 && (
                <div className="set-banner" role="status">
                  <div className="set-banner-line">
                    <span>
                      {warnings.length} {warnings.length === 1 ? "setting" : "settings"} in settings.json {warnings.length === 1 ? "was" : "were"} ignored
                    </span>
                    <button type="button" className="set-link" aria-expanded={details} onClick={() => setDetails((d) => !d)}>
                      Details
                    </button>
                    <button type="button" className="set-link" onClick={dismissWarnings}>
                      Dismiss
                    </button>
                  </div>
                  {details && (
                    <ul className="set-banner-list">
                      {warnings.map((w, i) => (
                        <li key={i}>{w}</li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
              {q.trim() ? (
                <SearchResults q={q} hits={hits} active={hit} onPick={goTo} onHover={setHit} onClear={() => setQ("")} />
              ) : (
                <>
                  <header className="set-head">
                    <h2 className="set-title">{sectionTitle(cur)}</h2>
                    {actions.map((g) => (
                      <span key={g.id} className="set-head-act">
                        {g.action!(ctx)}
                      </span>
                    ))}
                  </header>
                  {!loaded ? (
                    <div className="set-skel" aria-busy="true" aria-label="Loading settings">
                      <span className="skel" />
                      <span className="skel" />
                    </div>
                  ) : (
                    groups.map((g) => (
                      <section key={g.id} className="set-group" data-group={g.id} aria-label={g.title}>
                        {g.title && groups.length > 1 && <h3 className="set-group-h">{g.title}</h3>}
                        {g.bare ? g.render(ctx) : <Box>{g.render(ctx)}</Box>}
                      </section>
                    ))
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function SearchResults({ q, hits, active, onPick, onHover, onClear }: { q: string; hits: SearchHit[]; active: number; onPick: (id: string) => void; onHover: (i: number) => void; onClear: () => void }) {
  if (!hits.length)
    return (
      <div className="set-noresult">
        <span>No match for “{q.trim()}”</span>
        <button type="button" className="set-link" onClick={onClear}>
          Clear
        </button>
      </div>
    );
  return (
    <ul className="set-results" role="listbox" aria-label="Settings found">
      {hits.map((h, i) => (
        <li key={h.id} role="option" aria-selected={i === active} className={`set-result${i === active ? " is-active" : ""}`} onMouseMove={() => onHover(i)} onMouseDown={(e) => e.preventDefault()} onClick={() => onPick(h.id)}>
          {h.id.startsWith("section:") ? (
            <span className="set-result-label">{h.label}</span>
          ) : (
            <>
              <span className="set-result-sec">{sectionTitle(h.section)}</span>
              <span className="set-result-sep" aria-hidden="true">
                ›
              </span>
              <span className="set-result-label">{h.label}</span>
            </>
          )}
        </li>
      ))}
    </ul>
  );
}
