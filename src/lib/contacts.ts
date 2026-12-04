// Recipient autocomplete rows (CMP-5): an address plus how you use it, from the core's
// background recency index (src-tauri/src/compose/recency.rs). Unix seconds.

import type { Participant } from "./api";

export interface RecentThread {
  threadId: string;
  subject: string;
  date: number;
}

export interface ContactRecency {
  /** You last sent to this address. */
  lastSent?: number;
  /** It last wrote to you. */
  lastReceived?: number;
  /** Sends to it in the last 90 days (capped at 24). */
  sent90: number;
  /** Messages from it in the last 90 days (capped at 24). */
  received90: number;
  /** The most recent conversations with it, newest first (at most 2). */
  threads: RecentThread[];
}

/** One suggestion. `recency` is absent until the index is built (no note is shown then). */
export interface ContactSuggestion extends Participant {
  recency?: ContactRecency;
}
