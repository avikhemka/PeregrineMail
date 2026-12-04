// Translate (owner request, 4 Dec 2026): "the system must detect automatically if an email is
// not in English and offer me the translate option", using the AI provider, no translation
// engine. State shared by the conversation's banner (TranslateBar) and each message body
// (TranslatedBody):
//   - each message's language, detected on this Mac (`ai_thread_languages`, cached per message
//     by the backend), with the translations already stored in the app DB: reopening a
//     translated conversation shows them at once, with no request;
//   - per message: the streaming / finished translation (`ai_translate`, one request per
//     non-English message, only on the user's action);
//   - per conversation: whether translations or the originals show (⇧T toggles).

import { useSyncExternalStore } from "react";
import { api, type AiMessageLanguage, type AiThreadLanguages } from "../../lib/api";
import { describeAiError, type AiErrorView } from "./errors";
import { aiBus } from "./store";
import type { AiRun } from "./stream";

export interface MessageTranslation {
  status: "loading" | "done" | "error";
  text: string;
  err?: AiErrorView;
}

export interface ThreadLangs {
  target: string;
  /** Detected languages by message id (messages too short to tell are absent). */
  langs: Map<string, AiMessageLanguage>;
}

/** Is `l` written in `target`? Compared by name ("English"), case-insensitively. */
export function isTarget(l: AiMessageLanguage, target: string): boolean {
  const t = target.trim().toLowerCase();
  if (t === "english") return l.english;
  return l.name.trim().toLowerCase() === t;
}

/** The messages to translate: detected, not in `target`, among `ids` (non-draft, in order). */
export function foreignMessages(t: ThreadLangs | undefined, ids: string[]): AiMessageLanguage[] {
  if (!t) return [];
  return ids.flatMap((id) => {
    const l = t.langs.get(id);
    return l && !isTarget(l, t.target) ? [l] : [];
  });
}

/** "Nepali", "Nepali and Hindi", "Nepali, Hindi and Spanish". */
export function languageList(ls: AiMessageLanguage[]): string {
  const names = [...new Set(ls.map((l) => l.name))];
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

// ── store ──
let version = 0;
const subs = new Set<() => void>();
const bump = () => {
  version++;
  for (const s of subs) s();
};
const subscribe = (f: () => void) => {
  subs.add(f);
  return () => subs.delete(f);
};

const threads = new Map<string, ThreadLangs>();
/** `${target}|${messageId}` → translation. */
const msgs = new Map<string, MessageTranslation>();
/** Conversations showing the originals (the default, once a translation exists, is to show it). */
const original = new Set<string>();
const runs = new Map<string, AiRun>();
const key = (target: string, id: string) => `${target}|${id}`;

/** Load languages and stored translations (local, a few ms). Idempotent per conversation
 *  unless `force`. */
export async function loadLanguages(threadId: string, force = false, load: (id: string) => Promise<AiThreadLanguages> = api.aiThreadLanguages): Promise<ThreadLangs | undefined> {
  if (!force && threads.has(threadId)) return threads.get(threadId);
  try {
    const r = await load(threadId);
    const t: ThreadLangs = { target: r.target || "English", langs: new Map(r.messages.map((m) => [m.messageId, m])) };
    threads.set(threadId, t);
    for (const x of r.translations) {
      const k = key(x.lang, x.messageId);
      if (msgs.get(k)?.status !== "loading") msgs.set(k, { status: "done", text: x.text });
    }
    bump();
    return t;
  } catch {
    return undefined;
  }
}

export function peekLanguages(threadId: string): ThreadLangs | undefined {
  return threads.get(threadId);
}

export function translationOf(threadId: string, messageId: string): MessageTranslation | undefined {
  const t = threads.get(threadId);
  return t ? msgs.get(key(t.target, messageId)) : undefined;
}

export function showingOriginal(threadId: string): boolean {
  return original.has(threadId);
}

/** Start translating every listed message that has no translation yet (one request each). */
export function translate(threadId: string, messageIds: string[]): void {
  const t = threads.get(threadId);
  if (!t) return;
  original.delete(threadId);
  for (const id of messageIds) {
    const k = key(t.target, id);
    const cur = msgs.get(k);
    if (cur && cur.status !== "error") continue;
    msgs.set(k, { status: "loading", text: "" });
    runs.set(
      k,
      aiBus.run(() => api.aiTranslate({ threadId, messageId: id }), {
        onChunk: (text) => {
          msgs.set(k, { status: "loading", text });
          bump();
        },
        onDone: (text) => {
          runs.delete(k);
          msgs.set(k, { status: "done", text });
          bump();
        },
        onError: (e) => {
          runs.delete(k);
          const v = describeAiError(e.code, e.message);
          if (v) msgs.set(k, { status: "error", text: "", err: v });
          else msgs.delete(k);
          bump();
        },
      }),
    );
  }
  bump();
}

/** Show the originals instead of the translations, or back. */
export function toggleOriginal(threadId: string): void {
  if (original.has(threadId)) original.delete(threadId);
  else original.add(threadId);
  bump();
}

/** Forget everything (tests; the "Translate to" setting changed). */
export function resetTranslations(): void {
  for (const r of runs.values()) r.cancel();
  runs.clear();
  threads.clear();
  msgs.clear();
  original.clear();
  bump();
}

/** Re-render on any change of the translate state. */
export function useTranslateVersion(): number {
  return useSyncExternalStore(subscribe, () => version, () => version);
}
