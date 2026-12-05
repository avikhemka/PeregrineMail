// AI status (key configured, default model, per-account flags), shared by every
// AI surface; plus the app-wide event bus and the "open AI settings" signal.
// With no key every AI surface renders nothing (AI-1).

import { useEffect, useState } from "react";
import { api, type AiProvider, type AiStatus, type AiSummaryAction } from "../../lib/api";
import { keymap } from "../../lib/keys";
import { AiBus } from "./stream";

let status: AiStatus | null = null;
let loading: Promise<AiStatus | null> | null = null;
const listeners = new Set<(s: AiStatus | null) => void>();

function set(s: AiStatus | null) {
  status = s;
  for (const l of listeners) l(s);
}

export function peekAiStatus(): AiStatus | null {
  return status;
}

export function refreshAiStatus(): Promise<AiStatus | null> {
  loading = api.aiStatus().then(
    (s) => {
      set(s);
      return s;
    },
    () => {
      set(null);
      return null;
    },
  );
  return loading;
}

export function useAiStatus(): AiStatus | null {
  const [s, setS] = useState(status);
  useEffect(() => {
    listeners.add(setS);
    if (!loading) void refreshAiStatus();
    else setS(status);
    return () => {
      listeners.delete(setS);
    };
  }, []);
  return s;
}

export const aiBus = new AiBus({
  onChunk: api.onAiChunk,
  onDone: api.onAiDone,
  onError: api.onAiError,
  cancel: api.aiCancel,
});

// ── "open AI settings" from anywhere (error cards, composer) ──
export type SettingsFocus = "key" | "model" | "accounts" | "style";
/** `accountId`: with focus "style", the account whose writing-style box gets the cursor. */
const openers = new Set<(focus?: SettingsFocus, accountId?: string) => void>();
export function openAiSettings(focus?: SettingsFocus, accountId?: string): void {
  for (const o of openers) o(focus, accountId);
}
export function onOpenAiSettings(fn: (focus?: SettingsFocus, accountId?: string) => void): () => void {
  openers.add(fn);
  return () => openers.delete(fn);
}

// ⇧T and the palette's "Translate conversation" are live only while a conversation that can be
// translated is open (TranslateBar registers itself).
let open = 0;
/** A TranslateBar that can translate mounted (returns its release). */
export function noteTranslatable(): () => void {
  open++;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    open--;
  };
}
export function translatableOpen(): boolean {
  return open > 0;
}

// AI commands only show in the palette once a key is set (AI-1).
keymap.setAvailability?.("ai.compose", () => !!status?.configured);
keymap.setAvailability?.("ai.summarize", () => !!status?.configured);
keymap.setAvailability?.("ai.ask", () => !!status?.configured);
// Answer chips: listed once a key is set (their handlers decide where they act).
for (const id of ["chips.pick1", "chips.pick2", "chips.pick3", "chips.pick4", "chips.other", "chips.next", "chips.prev", "chips.nextFlag"]) keymap.setAvailability?.(id, () => !!status?.configured);
// Translate: only while a conversation that can be translated is open.
keymap.setAvailability?.("ai.translate", () => !!status?.configured && translatableOpen());

// ── thread summaries (AI-4) ──
// The app DB keeps summaries across restarts (PRD §7.4, ai_cached_summary: the newest made by
// hand by any provider or model, else the automatic one-line summary); this Map is the
// in-memory front cache, by thread id. The model is metadata: a model change never hides one.
export interface CachedSummary {
  text: string;
  /** Non-draft messages in the thread when it was written. */
  messageCount: number;
  model: string;
  provider: AiProvider;
  at: number;
  /** Written for the thread as it was at `messageCount` (false: messages had arrived since). */
  current: boolean;
  /** The automatic one-line summary (AI-8). */
  auto: boolean;
  /** Messages that arrived since it was written, as the backend counted them. */
  newer?: number;
  /** Written in another language than the Summary language setting. */
  otherLanguage?: boolean;
  /** "Action for you" (null: stored before it, or the model left it out). */
  action?: AiSummaryAction | null;
  /** The conversation's non-draft count when the backend said `current` (an automatic one is
   *  current while the count stays; its own `messageCount` is the list row's, drafts included). */
  seenCount?: number;
}
export const summaryCache = new Map<string, CachedSummary>();
