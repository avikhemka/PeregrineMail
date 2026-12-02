// AI-6 "write in my voice": the per-account writing-style profile (Settings → AI →
// "Your writing style") and the composer bar's "Use my writing style" switch.
//
// The profile is plain text the user owns (≤ 2,000 chars, app DB `ai.styleProfiles`). It
// is sent only with a draft while the switch is on. "Generate from my sent mail" is the one
// request here: it sends recent sent mail (quotes, signatures and recipients removed) to the
// active provider and streams a draft profile into the box; nothing is saved until Save.

import { useEffect, useRef, useState } from "react";
import { api, type AiPreview, type AiProvider, type AiStatus } from "../../lib/api";
import { accountColor } from "../../lib/format";
import type { AccountLive } from "../../app/data";
import { describeAiError, type AiErrorView } from "./errors";
import { providerLabel } from "./settingsForm";
import { aiBus, openAiSettings, refreshAiStatus } from "./store";
import type { AiRun } from "./stream";
import { AiErrorCard, ContextSent } from "./ui";

/** Longest profile the core keeps (characters). */
export const STYLE_MAX = 2000;

export function hasStyleProfile(status: AiStatus | null | undefined, accountId: string | undefined): boolean {
  return !!accountId && status?.styleProfiles?.[accountId] === true;
}

/** Characters as the core counts them (code points). */
export const styleLength = (t: string) => [...t.trim()].length;

/** What the composer switch sends, in its tooltip (PRD §7.5). */
export function styleSwitchTitle(hasProfile: boolean): string {
  const samples = "up to 12 of your own sent emails (ones to these recipients first; quoted text and signatures removed)";
  return hasProfile
    ? `Sends your writing-style notes from Settings → AI and ${samples}, so the draft sounds like you.`
    : `Sends ${samples}, so the draft sounds like you. Add writing-style notes in Settings → AI for a closer match.`;
}

/** The composer bar's switch, with a link to set a profile up when there is none. */
export function StyleSwitch({ checked, onChange, hasProfile }: { checked: boolean; onChange: (on: boolean) => void; hasProfile: boolean }) {
  return (
    <span className="ai-style-switch">
      <label className="ai-switch" title={styleSwitchTitle(hasProfile)}>
        <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
        <span className="ai-switch-track" aria-hidden="true" />
        Use my writing style
      </label>
      {!hasProfile && (
        <button type="button" className="ai-link" onClick={() => openAiSettings("style")} title="Describe how you write, or generate it from your sent mail">
          Set up your writing style
        </button>
      )}
    </span>
  );
}

/** Settings → AI: one profile per account. */
export function StyleSettings({
  accounts,
  status,
  provider,
  autoFocus,
  initial,
}: {
  accounts: AccountLive[];
  status: AiStatus | null;
  provider: AiProvider;
  autoFocus?: boolean;
  /** Tests: profiles already loaded (no `ai_style_get`). */
  initial?: Record<string, string>;
}) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!autoFocus) return;
    ref.current?.scrollIntoView({ block: "start" });
    // The first box, once its profile has loaded.
    const t = setTimeout(() => ref.current?.querySelector<HTMLTextAreaElement>("textarea")?.focus(), 60);
    return () => clearTimeout(t);
  }, [autoFocus]);
  return (
    <section className="ai-set-sec" aria-labelledby="ai-style-h" ref={ref}>
      <h3 id="ai-style-h">Your writing style</h3>
      <p className="ai-help">
        Notes on how you write: greetings and sign-offs, length, tone, phrases you use. With “Use my writing style” on, an
        AI draft gets these notes plus up to 12 of your own sent emails (ones to the same people first). “Generate from my
        sent mail” sends about 36 of your recent sent emails from that account, with quoted text, signatures and
        recipients removed, to {providerLabel(provider)} to write the notes for you. Nothing is saved until you press Save.
      </p>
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

type Phase = "loading" | "idle" | "saving" | "generating";

export function StyleAccount({ account, enabled, provider, initial }: { account: AccountLive; enabled: boolean; provider: AiProvider; initial?: string }) {
  const [saved, setSaved] = useState<string>(initial ?? "");
  const [text, setText] = useState<string>(initial ?? "");
  const [phase, setPhase] = useState<Phase>(initial === undefined ? "loading" : "idle");
  const [note, setNote] = useState<string | null>(null);
  const [err, setErr] = useState<AiErrorView | null>(null);
  const [preview, setPreview] = useState<AiPreview | null>(null);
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
    if (over || !dirty) return;
    setPhase("saving");
    setErr(null);
    try {
      const t = await api.aiStyleSet(id, text);
      setSaved(t);
      setText(t);
      setNote(t ? "Saved. Drafts with “Use my writing style” on follow these notes." : "Removed.");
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
    setPreview(null);
    setPhase("generating");
    run.current = aiBus.run(() => api.aiStyleGenerate(id), {
      onPreview: setPreview,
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

  const boxId = `ai-style-${id}`;
  return (
    <li className="ai-style">
      <label className="ai-style-head" htmlFor={boxId}>
        <span className="acc-dot" style={{ ["--acc" as string]: accountColor(account.color) }} />
        <span className="ai-acc-email">{account.email}</span>
        <span className="ai-spacer" />
        <span className={`ai-style-count${over ? " is-bad" : ""}`} title={`At most ${STYLE_MAX} characters`}>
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
        <button className="ai-btn ai-btn--go" onClick={() => void save()} disabled={busy || over || !dirty} title="Save these notes (⌘↵)">
          {phase === "saving" ? "Saving…" : "Save"}
        </button>
        {dirty && !busy && (
          <button className="ai-btn ai-btn--quiet" onClick={() => setText(saved)} title="Go back to the saved notes">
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
            <button className="ai-btn ai-btn--quiet" onClick={stop} title="Stop and keep what was there">
              Stop
            </button>
          </>
        ) : (
          <button
            className="ai-btn"
            onClick={generate}
            disabled={!enabled || busy}
            title={
              enabled
                ? `Sends about 36 of your recent sent emails from ${account.email} (quoted text, signatures and recipients removed) to ${providerLabel(provider)}`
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
      {preview && <ContextSent preview={preview} sent kind="style" />}
    </li>
  );
}
