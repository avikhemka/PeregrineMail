// Esc between a composer and a conversation's summary card, which can both be open. The rule
// does not depend on which handler registered last (effects re-register as state changes):
//   - focus inside the composer (or nowhere, after a click in it): Esc is the composer's (it
//     closes, the card stays);
//   - otherwise the card closes first (it sits above the messages), then the composer.

let cards = 0;

/** A summary card is on screen until the returned function runs. */
export function markSummaryCard(): () => void {
  cards++;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    cards--;
  };
}

export function summaryCardShown(): boolean {
  return cards > 0;
}

// The last element pressed with the pointer. A click on something in the composer that does not
// take focus (its title, blank space, and in WKWebView every button and checkbox: Attach, Send
// later, From, "Mark done after sending") leaves focus on <body>, yet the owner is working in
// the composer: Esc must still be the composer's.
let lastPointer: Element | null = null;
if (typeof document !== "undefined") {
  document.addEventListener("pointerdown", (e) => {
    lastPointer = e.target instanceof Element ? e.target : null;
  }, true);
}

/** Inside the composer: focus is in it, or focus is nowhere (<body>) and the last pointer press
 *  was in a composer that is still on screen. */
export function focusInComposer(
  active: Element | null = typeof document === "undefined" ? null : document.activeElement,
  pointer: Element | null = lastPointer,
): boolean {
  if (active?.closest?.(".composer")) return true;
  const nowhere = !active || active.tagName === "BODY" || active.tagName === "HTML";
  return nowhere && !!pointer?.isConnected && !!pointer.closest?.(".composer");
}

/** Who Esc closes: the composer or the summary card (both open). */
export function escOwner(inComposer: boolean): "composer" | "summary" {
  return inComposer ? "composer" : "summary";
}

/** The composer's Esc declines when a card is showing and focus is outside the composer. */
export function composerTakesEsc(inComposer = focusInComposer(), cardShown = summaryCardShown()): boolean {
  return !cardShown || escOwner(inComposer) === "composer";
}

/** The card's Esc declines while focus is inside a composer. */
export function summaryTakesEsc(inComposer = focusInComposer()): boolean {
  return escOwner(inComposer) === "summary";
}
