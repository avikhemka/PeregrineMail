// Translate in the reading view: a quiet line under the conversation header when a message is
// not in the "Translate to" language ("Written in Nepali · Translate to English ⇧T"), and the
// translated text in place of each translated message's body (TranslatedBody). Languages are
// detected on this Mac; nothing is sent until the user presses Translate (⇧T, the button or
// the palette's "Translate conversation"). Translations are kept in the app DB, so a
// translated conversation opens translated, with no request; ⇧T then toggles the originals.

import { useEffect, type ReactNode } from "react";
import type { AiMessageLanguage, ThreadDetail } from "../../lib/api";
import { useCommand } from "../../app/keyboard";
import { displayKeys, keymap } from "../../lib/keys";
import { useSettings } from "../settings/store";
import { accountEnabled } from "./settingsForm";
import { useAiStatus } from "./store";
import {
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
}

/** What the line says, from the foreign messages' languages and translations; null = no line
 *  (nothing to translate, or Offer translation off and nothing translated yet). */
export function translateLine(foreign: AiMessageLanguage[], trs: (MessageTranslation | undefined)[], original: boolean, offer: boolean, target: string): TranslateLine | null {
  if (!foreign.length) return null;
  const loading = trs.some((x) => x?.status === "loading");
  const failed = trs.find((x) => x?.status === "error");
  const missing = foreign.some((_, i) => !trs[i] || trs[i]!.status === "error");
  const any = trs.some((x) => x && x.status !== "error");
  if (!offer && !any && !loading && !failed) return null;
  const langs = languageList(foreign);
  if (loading) return { text: `Translating from ${langs}…`, action: "", state: "loading" };
  if (failed && !any) return { text: `Couldn’t translate: ${failed.err?.title ?? "the AI provider didn’t answer"}`, action: "Try again", state: "error" };
  if (any && !original && !missing) return { text: `Translated from ${langs}`, action: "Show original", state: "translated" };
  if (any && original) return { text: `Written in ${langs}`, action: "Show translation", state: "offer" };
  return { text: `Written in ${langs}`, action: `Translate to ${target}`, state: "offer" };
}

/** The conversation's translate line and ⇧T. Renders nothing for mail in the target language. */
export function TranslateBar({ threadId, detail, keysActive = true }: { threadId: string; detail: ThreadDetail | undefined; keysActive?: boolean }) {
  const status = useAiStatus();
  const { values } = useSettings();
  useTranslateVersion();
  const usable = !!detail && accountEnabled(status, detail.accountId);
  const target = values["ai.translateTo"] || "English";
  const offer = values["ai.offerTranslation"] !== false;
  // Bodies arrive after headers: detect again once a new one is in.
  const withBody = detail ? detail.messages.filter((m) => !m.draft && m.bodyHtml !== null).map((m) => m.id).join(",") : "";

  useEffect(() => {
    if (!usable) return;
    const changed = lastTarget !== null && lastTarget !== target;
    lastTarget = target;
    if (changed) resetTranslations();
    void loadLanguages(threadId, true);
  }, [usable, threadId, withBody, target]);

  const t = peekLanguages(threadId);
  const ids = detail ? detail.messages.filter((m) => !m.draft).map((m) => m.id) : [];
  const foreign = usable ? foreignMessages(t, ids) : [];
  const trs = foreign.map((l) => translationOf(threadId, l.messageId));
  const loading = trs.some((x) => x?.status === "loading");
  const missing = foreign.filter((_, i) => !trs[i] || trs[i]!.status === "error").map((l) => l.messageId);
  const original = showingOriginal(threadId);

  const run = () => {
    if (!foreign.length) return false;
    if (missing.length) translate(threadId, missing);
    else if (!loading) toggleOriginal(threadId);
    return true;
  };
  useCommand("ai.translate", run, usable && keysActive && foreign.length > 0);

  const line = usable ? translateLine(foreign, trs, original, offer, target) : null;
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
          <button className="ai-tr-btn" onClick={run} title={`${action} (${keys})`}>
            {action}
          </button>
          {kbd}
        </>
      )}
    </div>
  );
}

/** A message body, or its translation while the conversation shows translations. */
export function TranslatedBody({ threadId, messageId, children }: { threadId: string; messageId: string; children: ReactNode }) {
  useTranslateVersion();
  const tr = translationOf(threadId, messageId);
  if (!tr || tr.status === "error" || showingOriginal(threadId)) return <>{children}</>;
  const paras = tr.text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  return (
    <div className="ai-tr-body selectable" data-translated="true" aria-busy={tr.status === "loading"}>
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
    </div>
  );
}
