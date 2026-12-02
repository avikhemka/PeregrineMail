// AI-2 / AI-3 in the composer, on ⌘J.
//
//   no selection → Draft: an inline prompt bar ("Write a reply that…"); the
//                  reply streams into the body at the caret (or replaces an
//                  empty body), never touching the signature or quoted text.
//   selection    → Edit: shorten / lengthen / fix grammar / change tone; the
//                  replacement streams into a preview; ↵ replaces, Esc keeps.
//
// Before anything is sent the bar shows what will be sent (PRD §7.5). Esc
// cancels a running request (ai_cancel). Z in the bar, or ⌘Z in the body,
// undoes an insertion as one step.

import { useEffect, useLayoutEffect, useRef, useState, type MutableRefObject, type RefObject } from "react";
import { api, type AiEditOp, type AiPreview, type AiUsage, type ThreadDetail } from "../../lib/api";
import { useCommand } from "../../app/keyboard";
import { showToast } from "../../app/toasts";
import type { EditorHandle } from "../composer/Editor";
import { describeAiError, type AiErrorView } from "./errors";
import { cleanBody, composeBody, markerHtml, planDraft, planEdit, wordCount, type Split } from "./insert";
import { accountEnabled, activeProvider, providerLabel } from "./settingsForm";
import { aiBus, useAiStatus } from "./store";
import type { AiRun } from "./stream";
import { AiErrorCard, ContextSent, IconQuill, usageLabel } from "./ui";
import { hasStyleProfile, StyleSwitch } from "./style";
import "./ai.css";

interface Props {
  editor: RefObject<EditorHandle | null>;
  accountId: string | undefined;
  fromName: string | undefined;
  threadId: string | undefined;
  draftId: () => string | undefined;
  /** AI-6: the draft's To/Cc addresses (examples sent to them are preferred). */
  recipients?: () => string[];
  detail: ThreadDetail | undefined;
  isReply: boolean;
  /** The body changed (autosave). */
  onBodyChange: (html: string) => void;
  /** Filled in for the composer: is a draft streaming into the body, and stop it (the body
   *  goes back to what it was). Send is refused and close stops it first, so a half-written
   *  draft and its live markup never reach the draft or the wire. */
  guard?: MutableRefObject<AiComposerGuard | null>;
}

export interface AiComposerGuard {
  streaming(): boolean;
  /** Cancel a running draft and put the body back as it was before it started. */
  stop(): void;
}

type Mode = "draft" | "edit";
type Phase = "closed" | "prompt" | "streaming" | "review" | "inserted" | "error";

const OPS: { op: AiEditOp; label: string; key: string; hint: string }[] = [
  { op: "shorten", label: "Shorten", key: "1", hint: "Say the same in fewer words" },
  { op: "lengthen", label: "Lengthen", key: "2", hint: "Add a little detail and context" },
  { op: "fix-grammar", label: "Fix grammar", key: "3", hint: "Spelling and grammar only; wording stays yours" },
  { op: "tone", label: "Change tone…", key: "4", hint: "Pick a tone, or describe one" },
];
const TONES = ["Friendly", "Formal", "Direct", "Warm", "Confident", "Apologetic"];

const VOICE_KEY = "pg.ai.useVoice";
const readVoice = () => {
  try {
    return localStorage.getItem(VOICE_KEY) !== "0";
  } catch {
    return true;
  }
};

function placeCaretAtMarker(root: HTMLElement): void {
  const m = root.querySelector('[data-pg-ai-mark="end"]');
  if (!m) return;
  const r = document.createRange();
  r.setStartBefore(m);
  r.collapse(true);
  m.remove();
  const s = window.getSelection();
  s?.removeAllRanges();
  s?.addRange(r);
}

/** Read the body with markers at the current selection (then take them out again). */
function snapshotWithMarkers(root: HTMLElement): { html: string; selected: string; collapsed: boolean } {
  const s = window.getSelection();
  const range = s && s.rangeCount ? s.getRangeAt(0) : null;
  if (!range || !root.contains(range.commonAncestorContainer)) return { html: root.innerHTML, selected: "", collapsed: true };
  const mk = (n: "a" | "b") => {
    const el = document.createElement("span");
    el.setAttribute("data-pg-ai-mark", n);
    return el;
  };
  const collapsed = range.collapsed || !range.toString().trim();
  const selected = collapsed ? "" : range.toString();
  const saved = range.cloneRange();
  const a = mk("a");
  const b = mk("b");
  if (!collapsed) {
    const end = range.cloneRange();
    end.collapse(false);
    end.insertNode(b);
  }
  const start = range.cloneRange();
  start.collapse(true);
  start.insertNode(a);
  const html = root.innerHTML;
  a.remove();
  b.remove();
  try {
    s?.removeAllRanges();
    s?.addRange(saved);
  } catch {
    /* range invalidated: leave it */
  }
  return { html, selected, collapsed };
}

export function AiComposer({ editor, accountId, fromName, threadId, draftId, recipients, detail, isReply, onBodyChange, guard }: Props) {
  const status = useAiStatus();
  const hasProfile = hasStyleProfile(status, accountId);
  const usable = accountEnabled(status, accountId);
  const [phase, setPhase] = useState<Phase>("closed");
  const [mode, setMode] = useState<Mode>("draft");
  const [instruction, setInstruction] = useState("");
  const [voice, setVoice] = useState(readVoice);
  const [preview, setPreview] = useState<AiPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [err, setErr] = useState<AiErrorView | null>(null);
  const [text, setText] = useState("");
  const [usage, setUsage] = useState<AiUsage | null>(null);
  const [opIdx, setOpIdx] = useState(0);
  const [tonePick, setTonePick] = useState(false);
  const [tone, setTone] = useState("");
  const [selText, setSelText] = useState("");
  const [lastOp, setLastOp] = useState<{ op: AiEditOp; tone?: string } | null>(null);

  const split = useRef<Split | null>(null);
  const snapshot = useRef<string>("");
  const run = useRef<AiRun | null>(null);
  const undoRef = useRef<{ before: string; after: string } | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const raf = useRef(0);
  const retryRef = useRef<() => void>(() => {});

  const ed = () => editor.current;
  const threadMessages = detail ? detail.messages.filter((m) => !m.draft).length : null;

  // The composer asks before sending / closing (see Props.guard).
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const stopRef = useRef<() => void>(() => {});
  useEffect(() => {
    if (!guard) return;
    guard.current = { streaming: () => phaseRef.current === "streaming" && modeRef.current === "draft", stop: () => stopRef.current() };
    return () => {
      guard.current = null;
    };
  }, [guard]);
  // A draft streams into the body: typing there would be overwritten by the next chunk.
  useEffect(() => {
    const el = ed()?.el();
    if (!el || phase !== "streaming" || mode !== "draft") return;
    const prev = el.getAttribute("contenteditable");
    el.setAttribute("contenteditable", "false");
    el.setAttribute("aria-busy", "true");
    return () => {
      if (prev === null) el.removeAttribute("contenteditable");
      else el.setAttribute("contenteditable", prev);
      el.removeAttribute("aria-busy");
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, mode]);

  // Cancel on unmount (composer closed / sent).
  useEffect(
    () => () => {
      run.current?.cancel();
      cancelAnimationFrame(raf.current);
    },
    [],
  );

  // ⌘Z in the body undoes the last insertion as one step, while the body is
  // still exactly what the insertion left.
  useEffect(() => {
    const el = ed()?.el();
    if (!el) return;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.key.toLowerCase() !== "z") return;
      if (undoInsertion()) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    el.addEventListener("keydown", onKey, true);
    return () => el.removeEventListener("keydown", onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor.current]);

  const undoInsertion = (): boolean => {
    const u = undoRef.current;
    const e = ed();
    if (!u || !e) return false;
    if (cleanBody(e.getHtml()) !== cleanBody(u.after)) {
      undoRef.current = null;
      return false;
    }
    e.setHtml(u.before);
    undoRef.current = null;
    onBodyChange(u.before);
    showToast({ key: "ai-undo", text: mode === "edit" ? "Original text restored" : "AI text removed", ttl: 2000 });
    close(true);
    return true;
  };

  const close = (focusEditor = true) => {
    run.current?.cancel();
    run.current = null;
    setPhase("closed");
    setErr(null);
    setTonePick(false);
    const e = ed();
    const el = e?.el();
    if (el?.querySelector('[data-pg-ai-mark="end"]')) {
      if (focusEditor) e?.focus();
      placeCaretAtMarker(el);
      onBodyChange(cleanBody(e!.getHtml()));
    } else if (focusEditor) e?.focus();
  };

  // ── open on ⌘J ──
  const open = (): boolean => {
    if (!usable) return false;
    if (phase === "streaming") return true;
    if (phase !== "closed") {
      close();
      return true;
    }
    const root = ed()?.el();
    if (!root) return false;
    const snap = snapshotWithMarkers(root);
    snapshot.current = cleanBody(root.innerHTML);
    setErr(null);
    setText("");
    setUsage(null);
    setPreview(null);
    setPreviewLoading(false);
    if (!snap.collapsed) {
      const sp = planEdit(snap.html);
      if (sp) {
        split.current = sp;
        setSelText(snap.selected);
        setMode("edit");
        setOpIdx(0);
        setTonePick(false);
        setPhase("prompt");
        return true;
      }
    }
    split.current = planDraft(snap.html.includes(markerHtml("a")) ? snap.html : root.innerHTML);
    setMode("draft");
    setPhase("prompt");
    return true;
  };
  useCommand("ai.compose", open, usable);

  // Focus the bar's input / the bar itself as the phase changes.
  useLayoutEffect(() => {
    if (phase === "closed") return;
    if (phase === "prompt" && mode === "draft") inputRef.current?.focus();
    else if (phase === "prompt" && tonePick) inputRef.current?.focus();
    else barRef.current?.focus();
  }, [phase, mode, tonePick]);

  // §7.5: show the context before sending (draft; refetched as the instruction changes).
  useEffect(() => {
    if (phase !== "prompt" || mode !== "draft" || !accountId) return;
    let live = true;
    setPreviewLoading(true);
    const t = setTimeout(() => {
      api
        .aiPreview({ action: "draft", accountId, instruction: instruction.trim() || "(your instruction)", threadId: threadId ?? null, draftId: draftId() ?? null, fromName: fromName ?? null, useVoiceSamples: voice, recipients: recipients?.() ?? [] })
        .then(
          (p) => {
            if (!live) return;
            setPreview(p);
            setPreviewLoading(false);
          },
          (e) => {
            if (!live) return;
            setPreviewLoading(false);
            const v = describeAiError(String(e?.code ?? ""), String(e?.message ?? ""));
            // Setup problems belong in the bar right away; others surface on send.
            if (v && (e?.code === "no-model" || e?.code === "no-key" || e?.code === "ai-disabled")) {
              setErr(v);
              setPhase("error");
            }
          },
        );
    }, preview ? 220 : 0);
    return () => {
      live = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, mode, instruction, voice, accountId, threadId, hasProfile]);

  const paint = (html: string) => {
    cancelAnimationFrame(raf.current);
    raf.current = requestAnimationFrame(() => ed()?.setHtml(html));
  };

  const fail = (e: { code: string; message: string }, restore: boolean) => {
    cancelAnimationFrame(raf.current);
    run.current = null;
    if (restore && mode === "draft") ed()?.setHtml(snapshot.current);
    const v = describeAiError(e.code, e.message);
    if (!v) {
      // cancelled
      setPhase("prompt");
      return;
    }
    setErr(v);
    setPhase("error");
  };

  // ── Draft (AI-2) ──
  const startDraft = () => {
    const ins = instruction.trim();
    if (!ins || !accountId) {
      inputRef.current?.focus();
      return;
    }
    const e = ed();
    if (!e) return;
    // The body changed since ⌘J (it shouldn't, focus was here): insert before the signature.
    if (cleanBody(e.getHtml()) !== snapshot.current) {
      snapshot.current = cleanBody(e.getHtml());
      split.current = planDraft(snapshot.current);
    }
    const sp = split.current ?? planDraft(snapshot.current);
    retryRef.current = startDraft;
    setErr(null);
    setText("");
    setUsage(null);
    phaseRef.current = "streaming";
    setPhase("streaming");
    try {
      localStorage.setItem(VOICE_KEY, voice ? "1" : "0");
    } catch {
      /* ignore */
    }
    run.current = aiBus.run(
      () => api.aiDraft({ accountId, instruction: ins, threadId: threadId ?? null, draftId: draftId() ?? null, fromName: fromName ?? null, useVoiceSamples: voice, recipients: recipients?.() ?? [] }),
      {
        onPreview: setPreview,
        onChunk: (t) => {
          setText(t);
          paint(composeBody(sp, t, { live: true }));
        },
        onDone: (t, u) => {
          cancelAnimationFrame(raf.current);
          run.current = null;
          const html = composeBody(sp, t.replace(/\s+$/, ""), { endMarker: true });
          e.setHtml(html);
          undoRef.current = { before: snapshot.current, after: cleanBody(html) };
          onBodyChange(cleanBody(html));
          setText(t);
          setUsage(u);
          setPhase("inserted");
        },
        onError: (er) => fail(er, true),
      },
    );
  };

  // ── Edit (AI-3) ──
  const startEdit = (op: AiEditOp, toneArg?: string) => {
    const sp = split.current;
    if (!sp) return;
    setLastOp({ op, tone: toneArg });
    retryRef.current = () => startEdit(op, toneArg);
    setTonePick(false);
    setErr(null);
    setText("");
    setUsage(null);
    setPhase("streaming");
    run.current = aiBus.run(() => api.aiEdit({ text: selText, op, tone: toneArg ?? null, accountId: accountId ?? null }), {
      onPreview: setPreview,
      onChunk: (t) => setText(t),
      onDone: (t, u) => {
        run.current = null;
        setText(t.trim());
        setUsage(u);
        setPhase("review");
      },
      onError: (er) => fail(er, false),
    });
  };

  const acceptEdit = () => {
    const e = ed();
    const sp = split.current;
    if (!e || !sp) return;
    if (cleanBody(e.getHtml()) !== snapshot.current) {
      setErr({ title: "The text changed", detail: "Select it again and press ⌘J.", next: null });
      setPhase("error");
      return;
    }
    const html = composeBody(sp, text, { endMarker: true });
    e.setHtml(html);
    undoRef.current = { before: snapshot.current, after: cleanBody(html) };
    e.focus();
    placeCaretAtMarker(e.el()!);
    onBodyChange(cleanBody(e.getHtml()));
    setPhase("closed");
    showToast({ key: "ai-undo", text: "Replaced with AI text", keys: ["⌘", "Z"], keysLabel: "to undo", ttl: 4000, action: { label: "Undo", run: () => void undoInsertion() } });
  };

  const cancelRun = () => {
    const r = run.current;
    run.current = null;
    r?.cancel();
    cancelAnimationFrame(raf.current);
    if (mode === "draft") ed()?.setHtml(snapshot.current);
    phaseRef.current = "prompt";
    setText("");
    setPhase("prompt");
  };
  stopRef.current = () => {
    if (phaseRef.current === "streaming") cancelRun();
  };

  // ── keys inside the bar ──
  const onKeyDown = (e: React.KeyboardEvent) => {
    const k = e.key;
    const stop = () => {
      e.preventDefault();
      e.stopPropagation();
    };
    if (k === "Escape") {
      stop();
      if (phase === "streaming") cancelRun();
      else if (tonePick) setTonePick(false);
      else close();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && k.toLowerCase() === "j") {
      stop();
      if (phase === "streaming") return;
      close();
      return;
    }
    if (phase === "streaming") {
      // Nothing else while streaming (⌘↵ would send a half-written body).
      if (e.metaKey || e.ctrlKey) stop();
      return;
    }
    if (phase === "inserted") {
      if (k === "z" || k === "Z" || ((e.metaKey || e.ctrlKey) && k.toLowerCase() === "z")) {
        stop();
        undoInsertion();
      } else if (k === "Enter") {
        stop();
        close();
      }
      return;
    }
    if (phase === "review") {
      if (k === "Enter") {
        stop();
        acceptEdit();
      } else if (k === "r" || k === "R") {
        stop();
        retryRef.current();
      }
      return;
    }
    if (phase === "error") {
      if (k === "Enter") {
        stop();
        const btn = barRef.current?.querySelector<HTMLButtonElement>("[data-ai-next]");
        if (btn) btn.click();
      }
      return;
    }
    if (phase === "prompt" && mode === "draft") {
      if (k === "Enter" && !e.shiftKey && !e.metaKey) {
        stop();
        startDraft();
      } else if (k === "Tab" && !e.shiftKey && (e.target as HTMLElement).tagName === "INPUT") {
        // Tab → the style toggle (stays inside the bar).
      }
      return;
    }
    if (phase === "prompt" && mode === "edit") {
      if (tonePick) {
        const typing = (e.target as HTMLElement).tagName === "INPUT";
        const n = Number(k);
        if (!typing || !tone) {
          if (n >= 1 && n <= TONES.length && !e.metaKey) {
            stop();
            startEdit("tone", TONES[n - 1].toLowerCase());
            return;
          }
        }
        if (k === "Enter" && tone.trim()) {
          stop();
          startEdit("tone", tone.trim());
        }
        return;
      }
      const n = Number(k);
      if (n >= 1 && n <= OPS.length) {
        stop();
        pickOp(n - 1);
      } else if (k === "ArrowRight" || k === "ArrowDown" || (k === "Tab" && !e.shiftKey)) {
        stop();
        setOpIdx((i) => (i + 1) % OPS.length);
      } else if (k === "ArrowLeft" || k === "ArrowUp" || (k === "Tab" && e.shiftKey)) {
        stop();
        setOpIdx((i) => (i + OPS.length - 1) % OPS.length);
      } else if (k === "Enter") {
        stop();
        pickOp(opIdx);
      }
    }
  };

  const pickOp = (i: number) => {
    setOpIdx(i);
    const o = OPS[i];
    if (o.op === "tone") {
      setTone("");
      setTonePick(true);
    } else startEdit(o.op);
  };

  // Clicking back into the body after an insertion keeps it.
  const onBlur = (e: React.FocusEvent) => {
    if (phase !== "inserted") return;
    if (barRef.current?.contains(e.relatedTarget as Node)) return;
    const el = ed()?.el();
    if (el?.querySelector('[data-pg-ai-mark="end"]')) {
      el.querySelector('[data-pg-ai-mark="end"]')?.remove();
      onBodyChange(cleanBody(el.innerHTML));
    }
    setPhase("closed");
  };

  if (!usable || phase === "closed") return null;

  const selWords = wordCount(selText);
  const kindLabel = mode === "draft" ? (isReply ? "Draft a reply" : "Draft") : tonePick ? "Change tone" : "Edit selection";

  return (
    <div
      ref={barRef}
      className={`ai-bar ai-bar--${phase} ai-bar--${mode}`}
      role="region"
      aria-label="AI"
      tabIndex={-1}
      onKeyDown={onKeyDown}
      onBlur={onBlur}
    >
      <div className="ai-bar-row">
        <span className="ai-badge" title={`AI · ${status?.defaultModel ?? "no model chosen"}`}>
          <IconQuill size={14} />
        </span>

        {phase === "prompt" && mode === "draft" && (
          <>
            <input
              ref={inputRef}
              className="ai-input"
              value={instruction}
              placeholder={isReply ? "Write a reply that…" : "Write an email that…"}
              aria-label="What should the AI write?"
              onChange={(e) => setInstruction(e.target.value)}
              spellCheck
            />
            <StyleSwitch checked={voice} onChange={setVoice} hasProfile={hasProfile} accountId={accountId} />
            <button className="ai-btn ai-btn--go" onClick={startDraft} disabled={!instruction.trim()} title="Write it (↵)">
              Write <kbd>↵</kbd>
            </button>
          </>
        )}

        {phase === "prompt" && mode === "edit" && !tonePick && (
          <div className="ai-ops" role="listbox" aria-label="Edit the selection">
            {OPS.map((o, i) => (
              <button
                key={o.op}
                role="option"
                aria-selected={i === opIdx}
                className={`ai-op${i === opIdx ? " is-active" : ""}`}
                onClick={() => pickOp(i)}
                onMouseMove={() => setOpIdx(i)}
                title={`${o.hint} (${o.key})`}
                tabIndex={-1}
              >
                <kbd>{o.key}</kbd>
                {o.label}
              </button>
            ))}
          </div>
        )}

        {phase === "prompt" && mode === "edit" && tonePick && (
          <div className="ai-tones">
            {TONES.map((t, i) => (
              <button key={t} className="ai-op" onClick={() => startEdit("tone", t.toLowerCase())} title={`${t} (${i + 1})`} tabIndex={-1}>
                <kbd>{i + 1}</kbd>
                {t}
              </button>
            ))}
            <input
              ref={inputRef}
              className="ai-input ai-input--tone"
              value={tone}
              placeholder="or describe one…"
              aria-label="Describe a tone"
              onChange={(e) => setTone(e.target.value)}
            />
          </div>
        )}

        {phase === "streaming" && (
          <span className="ai-status" role="status">
            <span className="ai-pulse" aria-hidden="true" />
            {mode === "draft" ? (text ? `Writing… ${wordCount(text)} words` : "Reading the conversation…") : text ? "Rewriting…" : "Thinking…"}
          </span>
        )}

        {phase === "inserted" && (
          <span className="ai-status" role="status">
            Inserted {wordCount(text)} words — read it through before sending.
            {usage && <span className="ai-usage" title={`Tokens reported by ${providerLabel(activeProvider(status))}`}>{usageLabel(usage)}</span>}
          </span>
        )}

        {phase === "review" && (
          <span className="ai-status" role="status">
            {lastOp?.op === "tone" ? `New ${lastOp.tone} version` : OPS.find((o) => o.op === lastOp?.op)?.label ?? "Edited"} · {wordCount(selText)} → {wordCount(text)} words
            {usage && <span className="ai-usage" title={`Tokens reported by ${providerLabel(activeProvider(status))}`}>{usageLabel(usage)}</span>}
          </span>
        )}

        {phase === "error" && err && <span className="ai-status ai-status--muted">{kindLabel}</span>}

        <span className="ai-spacer" />

        <span className="ai-keys">
          {phase === "streaming" && <><kbd>Esc</kbd> stop</>}
          {phase === "inserted" && <><kbd>Z</kbd> undo · <kbd>↵</kbd> keep</>}
          {phase === "review" && <><kbd>↵</kbd> replace · <kbd>R</kbd> retry · <kbd>Esc</kbd> keep original</>}
          {phase === "prompt" && mode === "edit" && <><kbd>1</kbd>–<kbd>{tonePick ? TONES.length : OPS.length}</kbd> · <kbd>Esc</kbd> {tonePick ? "back" : "close"}</>}
          {phase === "prompt" && mode === "draft" && <><kbd>Esc</kbd> close</>}
          {phase === "error" && <><kbd>Esc</kbd> close</>}
        </span>
      </div>

      {mode === "edit" && (phase === "streaming" || phase === "review") && (
        <div className="ai-diff">
          <div className="ai-diff-old" title={selText}>{selText}</div>
          <div className="ai-diff-new selectable">
            {text}
            {phase === "streaming" && <span className="ai-caret" aria-hidden="true" />}
          </div>
        </div>
      )}

      {phase === "error" && err && <AiErrorCard err={err} onRetry={() => retryRef.current()} compact />}

      {(phase === "prompt" || phase === "streaming" || phase === "inserted" || phase === "review") && (
        <ContextSent
          preview={preview}
          loading={mode === "draft" && previewLoading}
          messages={mode === "draft" ? (threadId ? threadMessages : null) : undefined}
          thread={mode === "draft" && !!threadId}
          selectionWords={mode === "edit" ? selWords : undefined}
          sent={phase !== "prompt"}
        />
      )}
    </div>
  );
}
