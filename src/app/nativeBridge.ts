// Native macOS → UI (src-tauri/src/native): the menu bar, Dock menu, menu-bar icon, mailto: and
// peregrine:// links, the global "New Email" hotkey and notification actions arrive as intents.
// A command intent runs the keymap command, the same handler its shortcut runs, so the menus
// and the keys can never disagree. The other way, the UI tells the menu bar which commands are
// live (enabled items) and their current keys (titles, ⌘N), whenever the keymap changes.

import { useEffect } from "react";
import { api, type NativeIntent, type NativeMenuState, type Participant } from "../lib/api";
import { keymap, type Keymap } from "../lib/keys";

/** Events the shell listens for (Shell.tsx). */
export const OPEN_THREAD_EVENT = "pg:open-thread";
export const SEARCH_EVENT = "pg:search";

/** Plain text → the composer's HTML (paragraphs, line breaks kept). */
export function textToHtml(text: string): string {
  const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return text
    .split(/\n{2,}/)
    .map((p) => `<p>${esc(p).replace(/\n/g, "<br>")}</p>`)
    .join("");
}

const people = (list: string[]): Participant[] => list.map((email) => ({ name: null, email }));

/** "edit.find" (Edit → Find…): whatever ⌘F runs in the keymap (find in the conversation), else
 *  search. */
export function runFind(km: Pick<Keymap, "commandsFor" | "run">): boolean {
  for (const id of km.commandsFor("mod+f")) if (km.run(id)) return true;
  return km.run("search.open");
}

export interface IntentDeps {
  keymap: Pick<Keymap, "commandsFor" | "run">;
  /** Create the draft and open the composer on it. */
  compose: (i: Extract<NativeIntent, { kind: "compose" }>) => Promise<void>;
  dispatch: (event: string, detail: unknown) => void;
}

/** Act on one intent. True when something handled it. */
export function handleIntent(i: NativeIntent, d: IntentDeps): boolean {
  switch (i.kind) {
    case "command":
      return i.id === "edit.find" ? runFind(d.keymap) : d.keymap.run(i.id);
    case "compose":
      void d.compose(i).catch((e) => console.warn("native compose:", e));
      return true;
    case "openThread":
      d.dispatch(OPEN_THREAD_EVENT, { threadId: i.threadId });
      return true;
    case "reply":
      d.dispatch("pg:compose", { kind: "reply", threadId: i.threadId });
      return true;
    case "search":
      d.dispatch(SEARCH_EVENT, { q: i.q });
      return true;
  }
}

/** A composer for a mailto: / peregrine://compose link: nothing is sent until the user sends it. */
async function composeFromIntent(i: Extract<NativeIntent, { kind: "compose" }>): Promise<void> {
  let draft = await api.draftCreate({
    kind: "new",
    to: people(i.to),
    subject: i.subject ?? undefined,
    bodyHtml: i.body ? textToHtml(i.body) : undefined,
  });
  if (i.cc.length || i.bcc.length) draft = await api.draftUpdate(draft.draftId, { cc: people(i.cc), bcc: people(i.bcc) });
  window.dispatchEvent(new CustomEvent("pg:open-draft", { detail: draft }));
}

/** What the menu bar needs to know: every command's liveness and current keys. */
export function menuState(km: Pick<Keymap, "commands" | "definitions" | "isLive" | "keysFor">): NativeMenuState {
  const enabled: Record<string, boolean> = {};
  const keys: Record<string, string[]> = {};
  for (const d of km.definitions()) {
    enabled[d.id] = km.isLive(d.id);
    keys[d.id] = km.keysFor(d.id);
  }
  return { enabled, keys };
}

/** Coalesce keymap changes and send the menu state when it differs from the last one sent. */
export function menuReporter(km: Pick<Keymap, "commands" | "definitions" | "isLive" | "keysFor">, send: (s: NativeMenuState) => void, delay = 120) {
  let last = "";
  let timer: ReturnType<typeof setTimeout> | null = null;
  const flush = () => {
    timer = null;
    const s = menuState(km);
    const j = JSON.stringify(s);
    if (j === last) return;
    last = j;
    send(s);
  };
  return {
    schedule() {
      if (timer === null) timer = setTimeout(flush, delay);
    },
    flush,
    cancel() {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}

/** Mount once in the shell. */
export function useNativeBridge(): void {
  useEffect(() => {
    let off: (() => void) | null = null;
    let dead = false;
    const deps: IntentDeps = {
      keymap,
      compose: composeFromIntent,
      dispatch: (event, detail) => window.dispatchEvent(new CustomEvent(event, { detail })),
    };
    void (async () => {
      const un = await api.onNativeIntent((i) => handleIntent(i, deps));
      if (dead) return un();
      off = un;
      try {
        for (const i of await api.nativeReady()) handleIntent(i, deps);
      } catch (e) {
        console.warn("native_ready:", e);
      }
    })();
    const reporter = menuReporter(keymap, (s) => void api.nativeMenuState(s).catch(() => {}));
    const unChange = keymap.onChange(() => reporter.schedule());
    // Availability (AI key, …) can change without a keymap change: re-check when the app comes
    // back to the front.
    const onFocus = () => reporter.schedule();
    window.addEventListener("focus", onFocus);
    reporter.schedule();
    return () => {
      dead = true;
      off?.();
      unChange();
      reporter.cancel();
      window.removeEventListener("focus", onFocus);
    };
  }, []);
}
