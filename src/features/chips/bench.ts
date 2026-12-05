// Dev builds only (bench/ui, scripts/bench.sh --ui): answer-chip latencies in ms, docs/answer-chips.md §14.
//   __pgChipPickPrepared   digit keydown → composer painted with the prepared body
//   __pgChipPickStream     digit keydown → composer painted with the greeting / ghost, request sent
//   __pgChipQuestionOpen   digit keydown → the question committed, field focused
//   __pgChipCombineOpen    digit keydown → the answer-each sheet committed
//   __pgChipNextFlag       ⌘' keydown → the next blank selected

type Hook = "__pgChipPickPrepared" | "__pgChipPickStream" | "__pgChipQuestionOpen" | "__pgChipCombineOpen" | "__pgChipNextFlag";

declare global {
  interface Window {
    __pgChipPickPrepared?: number[];
    __pgChipPickStream?: number[];
    __pgChipQuestionOpen?: number[];
    __pgChipCombineOpen?: number[];
    __pgChipNextFlag?: number[];
  }
}

/** When the key that opened the question / sheet was pressed (set by the pick). */
export const chipOpenT0 = { at: null as number | null };

export function benchPush(name: Hook, t0: number | null | undefined): void {
  if (!import.meta.env.DEV || typeof window === "undefined" || t0 == null) return;
  const arr = (window[name] ??= []);
  arr.push(performance.now() - t0);
  if (arr.length > 500) arr.shift();
}

/** After the next paint (rAF, then a message posted from it). */
export function benchAfterPaint(name: Hook, t0: number | null | undefined): void {
  if (!import.meta.env.DEV || typeof window === "undefined" || t0 == null) return;
  requestAnimationFrame(() => {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => benchPush(name, t0);
    ch.port2.postMessage(0);
  });
}
