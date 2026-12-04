// AI-6 "write in my voice": the per-account writing-style profile (Settings → AI →
// "Your writing style"), the "Write in my style" setting (`ai.useWritingStyle`) and the
// composer bar's "Using your writing style" line.
//
// The profile is plain text the user owns (≤ 2,000 chars, app DB `ai.styleProfiles`). It
// is sent only with a draft while "Write in my style" is on. "Generate from my sent mail" is the one
// request here: it sends recent sent mail (quotes and signatures removed; names in the text
// stay) to the active provider and streams a draft profile into the box; nothing is saved
// until Save.

import { useEffect, useRef, useState } from "react";
import { api, type AiProvider, type AiStatus } from "../../lib/api";
import { accountColor } from "../../lib/format";
import type { AccountLive } from "../../app/data";
import { describeAiError, type AiErrorView } from "./errors";
import { providerLabel } from "./settingsForm";
import { aiBus, openAiSettings, refreshAiStatus } from "./store";
import type { AiRun } from "./stream";
import { AiErrorCard } from "./ui";
import { setSetting, useSettings } from "../settings/store";

/** The writing-style box of an account (Settings focuses it from the composer link). */
export const styleBoxId = (accountId: string) => `ai-style-${accountId}`;

/** Longest profile the core keeps (characters). */
export const STYLE_MAX = 2000;

export function hasStyleProfile(status: AiStatus | null | undefined, accountId: string | undefined): boolean {
  return !!accountId && status?.styleProfiles?.[accountId] === true;
}

/** Characters as the core counts them (code points). */
export const styleLength = (t: string) => [...t.trim()].length;

/** What "Write in my style" sends, for the bar's line and the setting's tooltip (PRD §7.5). */
export function styleSwitchTitle(hasProfile: boolean): string {
  const samples = "up to 12 of your own sent emails (ones to these recipients first; quoted text and signatures removed)";
  return hasProfile
    ? `Sends your writing-style notes from Settings → AI and ${samples}, so the draft sounds like you.`
    : `Sends ${samples}, so the draft sounds like you. Add writing-style notes in Settings → AI for a closer match.`;
}

/** The old per-bar switch's choice (localStorage), migrated once into `ai.useWritingStyle`. */
export const LEGACY_VOICE_KEY = "pg.ai.useVoice";

/** Move a stored "off" from the old composer switch into the setting, once; the key is removed
 *  either way. Returns the value written, or null when there was nothing to migrate. */
export function migrateVoicePref(write: (on: boolean) => unknown): boolean | null {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(LEGACY_VOICE_KEY);
    if (raw !== null) localStorage.removeItem(LEGACY_VOICE_KEY);
  } catch {
    return null;
  }
  if (raw === null) return null;
  // "1" was the default: nothing to carry over.
  if (raw === "0") {
    write(false);
    return false;
  }
  return null;
}

/** The composer bar's quiet bottom line: whether the draft follows your style (the choice
 *  lives in Settings → AI, "Write in my style"), with a link to set a profile up. */
export function StyleLine({ on, hasProfile, accountId }: { on: boolean; hasProfile: boolean; accountId?: string }) {
  if (!on)
    return (
      <p className="ai-style-line" id="ai-style-line">
        <span>Writing style off —</span>
        <button type="button" className="ai-link" onClick={() => openAiSettings("style", accountId)} data-tip="Turn “Write in my style” back on in Settings → AI">
          Settings → AI
        </button>
      </p>
    );
  return (
    <p className="ai-style-line" id="ai-style-line">
      <span data-tip={styleSwitchTitle(hasProfile)}>Using your writing style</span>
      {!hasProfile && (
        <>
          <span aria-hidden="true">·</span>
          <button type="button" className="ai-link" onClick={() => openAiSettings("style", accountId)} data-tip="Describe how you write, or generate it from your sent mail">
            Set up your writing style
          </button>
        </>
      )}
    </p>
  );
}

/** Settings → AI: one profile per account. */
export function StyleSettings({
  accounts,
  status,
  provider,
  autoFocus,
  focusAccount,
  initial,
}: {
  accounts: AccountLive[];
  status: AiStatus | null;
  provider: AiProvider;
  autoFocus?: boolean;
  /** With autoFocus: the account whose box gets the cursor (else the first). */
  focusAccount?: string;
  /** Tests: profiles already loaded (no `ai_style_get`). */
  initial?: Record<string, string>;
}) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!autoFocus) return;
    const box = () =>
      (focusAccount ? ref.current?.querySelector<HTMLTextAreaElement>(`#${CSS.escape(styleBoxId(focusAccount))}`) : null) ??
      ref.current?.querySelector<HTMLTextAreaElement>("textarea");
    (box()?.closest("li") ?? ref.current)?.scrollIntoView({ block: "start" });
    // That account's box (else the first), once its profile has loaded.
    const t = setTimeout(() => box()?.focus(), 60);
    return () => clearTimeout(t);
  }, [autoFocus, focusAccount]);
  return (
    <section className="ai-set-sec" aria-labelledby="ai-style-h" ref={ref}>
      <h3 id="ai-style-h">Your writing style</h3>
      <p className="ai-help">
        Notes on how you write: greetings and sign-offs, length, tone, phrases you use. With “Write in my style” on, an
        AI draft gets these notes plus up to 12 of your own sent emails (ones to the same people first). “Generate from my
        sent mail” sends the text of about 36 of your recent sent emails from that account to {providerLabel(provider)} to
        write the notes for you: quoted text and signatures are removed, but names inside the emails (greetings, people
        you mention) are included. Nothing is saved until you press Save.
      </p>
      <WriteInMyStyle />
      {accounts.length === 0 ? (
        <p className="ai-help ai-help--empty">No accounts yet.</p>
      ) : (
        <ul className="ai-styles">
          {accounts.map((a) => (
            <StyleAccount
              key={a.id}
              account={a}
              enabled={status?.perAccountEnabled[a.id] !== false}
              provider={provider}
              initial={initial ? (initial[a.id] ?? "") : undefined}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

/** "Write in my style" (`ai.useWritingStyle`, on by default): the composer bar follows it. */
export function WriteInMyStyle() {
  const on = useSettings().values["ai.useWritingStyle"];
  return (
    <label className="ai-acc ai-auto-row" data-tip={styleSwitchTitle(true)}>
      <span className="ai-auto-label">
        Write in my style
        <span className="ai-auto-sub">AI drafts use your notes below and a few of your own sent emails. The composer shows “Using your writing style”.</span>
      </span>
      <span className="ai-spacer" />
      <span className="ai-switch ai-switch--only">
        <input type="checkbox" aria-label="Write in my style" checked={on} onChange={(e) => void setSetting("ai.useWritingStyle", e.target.checked)} />
        <span className="ai-switch-track" aria-hidden="true" />
      </span>
    </label>
  );
}

type Phase = "loading" | "idle" | "saving" | "generating";

/** Save (button and ⌘↵): only when idle, changed and within the limit. Not while a generate
 *  streams into the box (that would store a half-written profile and drop its Stop) or while
 *  a save or the first load is in flight. */
export function canSaveStyle(phase: Phase, over: boolean, dirty: boolean): boolean {
  return phase === "idle" && !over && dirty;
}

export function StyleAccount({ account, enabled, provider, initial }: { account: AccountLive; enabled: boolean; provider: AiProvider; initial?: string }) {
  const [saved, setSaved] = useState<string>(initial ?? "");
  const [text, setText] = useState<string>(initial ?? "");
  const [phase, setPhase] = useState<Phase>(initial === undefined ? "loading" : "idle");
  const [note, setNote] = useState<string | null>(null);
  const [err, setErr] = useState<AiErrorView | null>(null);
  const run = useRef<AiRun | null>(null);
  const before = useRef("");
  const id = account.id;

  useEffect(() => {
    let live = true;
    if (initial === undefined)
      api.aiStyleGet(id).then(
        (t) => {
          if (!live) return;
          setSaved(t ?? "");
          setText(t ?? "");
          setPhase("idle");
        },
        () => live && setPhase("idle"),
      );
    return () => {
      live = false;
      run.current?.cancel();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const len = styleLength(text);
  const over = len > STYLE_MAX;
  const dirty = text.trim() !== saved.trim();
  const busy = phase !== "idle";

  const save = async () => {
    // Also reached by ⌘↵ in the box, which keeps focus while read-only: never mid-generate or
    // mid-save (the Save button is disabled then).
    if (!canSaveStyle(phase, over, dirty)) return;
    setPhase("saving");
    setErr(null);
    try {
      const t = await api.aiStyleSet(id, text);
      setSaved(t);
      setText(t);
      setNote(t ? "Saved. Drafts written in your style follow these notes." : "Removed.");
      void refreshAiStatus();
    } catch (e) {
      const x = e as { code?: string; message?: string };
      setErr({ title: "Couldn’t save your writing style", detail: String(x?.message ?? e), next: null });
    } finally {
      setPhase("idle");
    }
  };

  const generate = () => {
    if (!enabled || busy) return;
    before.current = text;
    setErr(null);
    setNote(null);
    setPhase("generating");
    run.current = aiBus.run(() => api.aiStyleGenerate(id), {
      onChunk: (t) => setText(t),
      onDone: (t) => {
        run.current = null;
        setText(t.trim());
        setPhase("idle");
        setNote(
          styleLength(t) > STYLE_MAX
            ? `Written from your sent mail, but longer than ${STYLE_MAX} characters: shorten it, then Save.`
            : "Written from your sent mail. Read it through, change anything that isn’t you, then Save.",
        );
      },
      onError: (e) => {
        run.current = null;
        setText(before.current);
        setPhase("idle");
        setErr(describeAiError(e.code, e.message, provider));
      },
    });
  };

  const stop = () => {
    const r = run.current;
    run.current = null;
    r?.cancel();
    setText(before.current);
    setPhase("idle");
  };

  const boxId = styleBoxId(id);
  return (
    <li className="ai-style">
      <label className="ai-style-head" htmlFor={boxId}>
        <span className="acc-dot" style={{ ["--acc" as string]: accountColor(account.color) }} />
        <span className="ai-acc-email">{account.email}</span>
        <span className="ai-spacer" />
        <span className={`ai-style-count${over ? " is-bad" : ""}`} data-tip={`At most ${STYLE_MAX} characters`}>
          {len.toLocaleString("en-US")} / {STYLE_MAX.toLocaleString("en-US")}
        </span>
      </label>
      <textarea
        id={boxId}
        className={`ai-field ai-style-text${over ? " is-bad" : ""}`}
        rows={6}
        value={text}
        readOnly={phase === "generating" || phase === "loading"}
        aria-busy={phase === "generating" || phase === "loading"}
        aria-invalid={over}
        placeholder={
          phase === "loading"
            ? "Loading…"
            : "- You open with “Hi <first name>,” and sign off with “Thanks,” and your first name.\n- Short: two or three sentences, one idea each.\n- Warm but direct; no exclamation marks or emoji."
        }
        spellCheck
        onChange={(e) => {
          setText(e.target.value);
          setNote(null);
        }}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
            e.preventDefault();
            void save();
          }
        }}
      />
      <div className="ai-style-actions">
        <button className="ai-btn ai-btn--go" onClick={() => void save()} disabled={!canSaveStyle(phase, over, dirty)} data-tip="Save these notes" data-keys="mod+enter">
          {phase === "saving" ? "Saving…" : "Save"}
        </button>
        {dirty && !busy && (
          <button className="ai-btn ai-btn--quiet" onClick={() => setText(saved)} data-tip="Go back to the saved notes">
            Revert
          </button>
        )}
        <span className="ai-spacer" />
        {phase === "generating" ? (
          <>
            <span className="ai-status" role="status">
              <span className="ai-pulse" aria-hidden="true" />
              {text ? "Writing your style notes…" : "Reading your sent mail…"}
            </span>
            <button className="ai-btn ai-btn--quiet" onClick={stop} data-tip="Stop and keep what was there">
              Stop
            </button>
          </>
        ) : (
          <button
            className="ai-btn"
            onClick={generate}
            disabled={!enabled || busy}
            data-tip={
              enabled
                ? `Sends about 36 of your recent sent emails from ${account.email} (quoted text and signatures removed; names in the text included) to ${providerLabel(provider)}`
                : `AI is off for ${account.email}: turn it on under Accounts to generate`
            }
          >
            Generate from my sent mail
          </button>
        )}
      </div>
      {!enabled && <p className="ai-help">AI is off for this account, so its notes are never sent. Turn it on under Accounts to use them.</p>}
      {over && <p className="ai-help is-bad" role="alert">Too long by {(len - STYLE_MAX).toLocaleString("en-US")} characters.</p>}
      {err && <AiErrorCard err={err} onRetry={generate} compact />}
      {note && !err && <p className="ai-note" role="status">{note}</p>}
    </li>
  );
}
