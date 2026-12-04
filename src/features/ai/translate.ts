// Translate (owner request, 4 Dec 2026): "the system must detect automatically if an email is
// not in English and offer me the translate option", using the AI provider, no translation
// engine. State shared by the conversation's banner (TranslateBar) and each message body
// (TranslatedBody):
//   - each message's language, detected on this Mac (`ai_thread_languages`, cached per message
//     by the backend), with the translations already stored in the app DB: reopening a
//     translated conversation shows them at once, with no request;
//   - per message: the streaming / finished translation (`ai_translate`, one request per
//     non-English message, only on the user's action; with nothing detected as foreign, ⇧T
//     translates every message: romanised or code-mixed mail the detector calls English);
//   - per conversation: whether translations or the originals show (⇧T toggles).
// The languages and stored translations are read with the thread detail (openExtras.ts →
// `seedLanguages`), so a translated conversation opens translated on its first frame.

import { useSyncExternalStore } from "react";
import { api, type AiMessageLanguage, type AiThreadLanguages } from "../../lib/api";
import { describeAiError, type AiErrorView } from "./errors";
import { aiBus } from "./store";
import type { AiRun } from "./stream";

export interface MessageTranslation {
  status: "loading" | "done" | "error";
  text: string;
  err?: AiErrorView;
  /** Not the whole message (cut to fit the model, or the reply hit its length limit): shown
   *  with a note, not stored, translated again on request. */
  incomplete?: boolean;
}

export interface ThreadLangs {
  target: string;
  /** Detected languages by message id (messages too short to tell are absent). */
  langs: Map<string, AiMessageLanguage>;
  /** The non-draft messages with a body when this was read (`bodiesKey`): read again when
   *  another body arrives. */
  bodies?: string;
}

/** Non-draft messages with a body, as a key (see `ThreadLangs.bodies`). */
export function bodiesKey(messages: { id: string; draft: boolean; bodyHtml: string | null }[]): string {
  return messages.filter((m) => !m.draft && m.bodyHtml !== null).map((m) => m.id).join(",");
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

/** Take a conversation's languages and stored translations (from `ai_thread_extras` with the
 *  detail, or `ai_thread_languages`). `bodies`: the detail's `bodiesKey` they were read for. */
export function seedLanguages(threadId: string, r: AiThreadLanguages, bodies?: string): ThreadLangs {
  const t: ThreadLangs = { target: r.target || "English", langs: new Map(r.messages.map((m) => [m.messageId, m])), bodies };
  threads.set(threadId, t);
  while (threads.size > 256) threads.delete(threads.keys().next().value as string);
  for (const x of r.translations) {
    const k = key(x.lang, x.messageId);
    const cur = msgs.get(k);
    // A running or just-redone translation is newer than the stored one.
    if (cur?.status !== "loading" && !runs.has(k)) msgs.set(k, { status: "done", text: x.text });
  }
  bump();
  return t;
}

/** Load languages and stored translations (local, a few ms). Idempotent per conversation
 *  unless `force`. */
export async function loadLanguages(threadId: string, force = false, load: (id: string) => Promise<AiThreadLanguages> = api.aiThreadLanguages, bodies?: string): Promise<ThreadLangs | undefined> {
  if (!force && threads.has(threadId)) return threads.get(threadId);
  try {
    return seedLanguages(threadId, await load(threadId), bodies);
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

/** Start translating every listed message that has no translation yet (one request each).
 *  `again`: also the ones already translated (Translate again: the new one replaces the
 *  stored one). */
export function translate(threadId: string, messageIds: string[], again = false, target?: string): void {
  let t = threads.get(threadId);
  if (!t && target) {
    // Languages not read yet (⇧T right after opening): nothing is known to be foreign.
    t = { target, langs: new Map() };
    threads.set(threadId, t);
  }
  if (!t) return;
  original.delete(threadId);
  for (const id of messageIds) {
    const k = key(t.target, id);
    const cur = msgs.get(k);
    if (cur?.status === "loading") continue;
    if (cur && cur.status !== "error" && !again) continue;
    msgs.set(k, { status: "loading", text: "" });
    runs.set(
      k,
      aiBus.run(() => api.aiTranslate({ threadId, messageId: id }), {
        onChunk: (text) => {
          msgs.set(k, { status: "loading", text });
          bump();
        },
        onDone: (text, _usage, info) => {
          runs.delete(k);
          msgs.set(k, { status: "done", text, ...(info?.incomplete ? { incomplete: true } : {}) });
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
