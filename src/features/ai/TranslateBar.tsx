// Translate in the reading view: a quiet line under the conversation header when a message is
// not in the "Translate to" language ("Written in Nepali · Translate to English ⇧T"), and the
// translated text in place of each translated message's body (TranslatedBody). Languages are
// detected on this Mac; nothing is sent until the user presses Translate (⇧T, the button or
// the palette's "Translate conversation"; with nothing detected as foreign, ⇧T translates
// every message on request). Translations are kept in the app DB and read with the thread
// detail, so a translated conversation opens translated on its first frame, with no request;
// ⇧T then toggles the originals, and "Translate again" redoes them.

import { useEffect, type ReactNode } from "react";
import type { AiMessageLanguage, ThreadDetail } from "../../lib/api";
import { useCommand } from "../../app/keyboard";
import { displayKeys, keymap } from "../../lib/keys";
import { useSettings } from "../settings/store";
import { accountEnabled } from "./settingsForm";
import { noteTranslatable, useAiStatus } from "./store";
import { showToast } from "../../app/toasts";
import {
  bodiesKey,
  foreignMessages,
  languageList,
  loadLanguages,
  peekLanguages,
  resetTranslations,
  showingOriginal,
  toggleOriginal,
  translate,
  translationOf,
  useTranslateVersion,
  type MessageTranslation,
} from "./translate";
import "./ai.css";
import "./translate.css";

const IconGlobe = ({ size = 13, className }: { size?: number; className?: string }) => (
  <svg className={className} width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" aria-hidden="true">
    <circle cx="8" cy="8" r="6" />
    <path d="M2 8h12M8 2c1.8 1.7 2.6 3.7 2.6 6S9.8 12.3 8 14M8 2C6.2 3.7 5.4 5.7 5.4 8s.8 4.3 2.6 6" />
  </svg>
);

let lastTarget: string | null = null;

export interface TranslateLine {
  text: string;
  /** The button: "Translate to English", "Show original", … ("" while translating). */
  action: string;
  state: "offer" | "loading" | "translated" | "error";
  /** Offer "Translate again" (a translation is there: redo it, replacing the stored one). */
  again: boolean;
}

/** What the line says, from the messages in play (`subjects`: detected as not in `target`, or
 *  translated on request; a subject with no `name` has no detected foreign language) and their
 *  translations; null = no line (nothing to translate, or Offer translation off and nothing
 *  translated yet). */
export function translateLine(subjects: AiMessageLanguage[], trs: (MessageTranslation | undefined)[], original: boolean, offer: boolean, target: string): TranslateLine | null {
  if (!subjects.length) return null;
  const loading = trs.some((x) => x?.status === "loading");
  const failed = trs.find((x) => x?.status === "error");
  const missing = subjects.some((_, i) => !trs[i] || trs[i]!.status === "error");
  const any = trs.some((x) => x && x.status !== "error");
  const partial = trs.some((x) => x?.status === "done" && x.incomplete);
  if (!offer && !any && !loading && !failed) return null;
  const langs = languageList(subjects.filter((l) => l.name));
  const from = langs ? ` from ${langs}` : "";
  if (loading) return { text: `Translating${from}…`, action: "", state: "loading", again: false };
  if (failed && !any) return { text: `Couldn’t translate: ${failed.err?.title ?? "the AI provider didn’t answer"}`, action: "Try again", state: "error", again: false };
  if (any && !original && !missing) {
    const done = langs ? `ranslated from ${langs}` : `ranslated into ${target}`;
    return { text: partial ? `Only partly t${done}` : `T${done}`, action: "Show original", state: "translated", again: true };
  }
  if (any && original) return { text: langs ? `Written in ${langs}` : "Showing the original", action: "Show translation", state: "offer", again: true };
  return { text: langs ? `Written in ${langs}` : `Not translated into ${target}`, action: `Translate to ${target}`, state: "offer", again: false };
}

/** The conversation's translate line and ⇧T. The line shows for mail not in the target
 *  language; ⇧T (and the palette) works in any conversation with text: with nothing detected
 *  as foreign (romanised or code-mixed mail, a reply too short to tell) it translates every
 *  message, and the model leaves text already in the target language as it is. */
export function TranslateBar({ threadId, detail, keysActive = true }: { threadId: string; detail: ThreadDetail | undefined; keysActive?: boolean }) {
  const status = useAiStatus();
  const { values } = useSettings();
  useTranslateVersion();
  const usable = !!detail && accountEnabled(status, detail.accountId);
  const target = values["ai.translateTo"] || "English";
  const offer = values["ai.offerTranslation"] !== false;
  // Bodies arrive after headers: detect again once a new one is in.
  const withBody = detail ? bodiesKey(detail.messages) : "";

  useEffect(() => {
    if (!usable) return;
    const changed = lastTarget !== null && lastTarget !== target;
    lastTarget = target;
    if (changed) resetTranslations();
    // Read with the detail already (openExtras.ts): nothing to do.
    const cur = peekLanguages(threadId);
    if (!changed && cur && cur.bodies === withBody && cur.target === target) return;
    void loadLanguages(threadId, true, undefined, withBody);
  }, [usable, threadId, withBody, target]);
  // ⇧T and the palette entry are live while a conversation that can be translated is open.
  useEffect(() => (usable ? noteTranslatable() : undefined), [usable]);

  const t = peekLanguages(threadId);
  const ids = detail ? detail.messages.filter((m) => !m.draft).map((m) => m.id) : [];
  const foreign = new Set(usable ? foreignMessages(t, ids).map((l) => l.messageId) : []);
  const subjects: AiMessageLanguage[] = usable
    ? ids.flatMap((id) => {
        if (foreign.has(id)) return [t!.langs.get(id)!];
        return translationOf(threadId, id) ? [{ messageId: id, code: "", name: "", english: false }] : [];
      })
    : [];
  const trs = subjects.map((l) => translationOf(threadId, l.messageId));
  const loading = trs.some((x) => x?.status === "loading");
  const missing = subjects.filter((_, i) => !trs[i] || trs[i]!.status === "error").map((l) => l.messageId);
  const original = showingOriginal(threadId);

  const run = () => {
    if (!usable || !detail) return false;
    if (!subjects.length) {
      // Nothing detected as foreign: translate every message with text, on request.
      const all = detail.messages.filter((m) => !m.draft && m.bodyHtml !== null).map((m) => m.id);
      if (!all.length) {
        showToast({ key: "translate", text: "Nothing to translate yet", detail: "The message is still downloading." });
        return true;
      }
      translate(threadId, all, false, target);
      return true;
    }
    if (missing.length) translate(threadId, missing, false, target);
    else if (!loading) toggleOriginal(threadId);
    return true;
  };
  const again = () => translate(threadId, subjects.map((l) => l.messageId), true, target);
  useCommand("ai.translate", run, usable && keysActive);

  const line = usable ? translateLine(subjects, trs, original, offer, target) : null;
  if (!line) return null;
  const { text, action, state } = line;
  const keys = displayKeys(keymap.keysFor("ai.translate")[0] ?? "shift+t").join("");
  const kbd = <kbd className="ai-tr-kbd">{keys}</kbd>;
  return (
    <div className={`ai-tr ai-tr--${state}`} role="status" aria-label="Translation" data-state={state}>
      <IconGlobe size={13} className="ai-tr-mark" />
      <span className="ai-tr-text">{text}</span>
      {action && (
        <>
          <span className="ai-tr-dot" aria-hidden="true">·</span>
          <button className="ai-tr-btn" onClick={run} data-tip={action} data-cmd="ai.translate">
            {action}
          </button>
          {kbd}
        </>
      )}
      {line.again && (
        <>
          <span className="ai-tr-dot" aria-hidden="true">·</span>
          <button className="ai-tr-btn ai-tr-again" onClick={again} data-tip="Translate again (asks the model; replaces the stored translation)">
            Translate again
          </button>
        </>
      )}
    </div>
  );
}

/** A message body, or its translation while the conversation shows translations. `onStable`:
 *  told once the translation is what shows (the body's frame, which reports it, is not
 *  mounted then). */
export function TranslatedBody({ threadId, messageId, onStable, children }: { threadId: string; messageId: string; onStable?: (messageId: string | undefined) => void; children: ReactNode }) {
  useTranslateVersion();
  const tr = translationOf(threadId, messageId);
  const showing = !!tr && tr.status !== "error" && !showingOriginal(threadId);
  useEffect(() => {
    if (showing) onStable?.(messageId);
  }, [showing, messageId, onStable]);
  if (!tr || !showing) return <>{children}</>;
  const paras = tr.text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const keys = displayKeys(keymap.keysFor("ai.translate")[0] ?? "shift+t").join("");
  return (
    <div className="ai-tr-body selectable" data-translated="true" data-incomplete={tr.incomplete || undefined} aria-busy={tr.status === "loading"}>
      {!paras.length ? (
        <div className="ai-sum-skel" aria-hidden="true">
          <span className="skel" style={{ width: "92%" }} />
          <span className="skel" style={{ width: "80%" }} />
          <span className="skel" style={{ width: "64%" }} />
        </div>
      ) : (
        paras.map((p, i) => (
          <p key={i}>
            {p}
            {tr.status === "loading" && i === paras.length - 1 && <span className="ai-caret" aria-hidden="true" />}
          </p>
        ))
      )}
      {tr.status === "done" && tr.incomplete && (
        <p className="ai-tr-partial" role="note">
          The translation stops here: the message was too long for the Translation model. {keys} shows the original.
        </p>
      )}
    </div>
  );
}
