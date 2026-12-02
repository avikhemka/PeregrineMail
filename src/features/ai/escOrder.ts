// Esc between a composer and a conversation's summary card, which can both be open. The rule
// does not depend on which handler registered last (effects re-register as state changes):
//   - focus inside the composer: Esc is the composer's (it closes, the card stays);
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

export function focusInComposer(active: Element | null = typeof document === "undefined" ? null : document.activeElement): boolean {
  return !!active?.closest?.(".composer");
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
