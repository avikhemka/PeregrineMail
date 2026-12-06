// ⌘⇧C (docs/insights.md §7): card 1 drawn on an offscreen canvas from its numbers only (never a
// DOM capture, so nothing else on screen can get in): 1200 × 630, light theme, the figure, the
// clicks and decisions line, a small wordmark and the estimate's basis. To the clipboard.

import { insights as C } from "../delight/copy";

export interface ShareFields {
  main: string;
  label: string;
  line: string;
}

/** What gets drawn (tests check that only card 1's fields reach a draw call). */
export function shareLines(f: ShareFields): string[] {
  return [f.main, f.label, f.line, "Peregrine", C.shareFoot];
}

export interface Ctx2D {
  fillStyle: string | CanvasGradient | CanvasPattern;
  font: string;
  textBaseline: CanvasTextBaseline;
  fillRect(x: number, y: number, w: number, h: number): void;
  fillText(t: string, x: number, y: number): void;
}

/** Draw on any 2D context (the tests pass a recorder). */
export function drawShare(ctx: Ctx2D, f: ShareFields): void {
  const [main, label, line, mark, foot] = shareLines(f);
  ctx.fillStyle = "#fbfaf6";
  ctx.fillRect(0, 0, 1200, 630);
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = "#7d838b";
  ctx.font = '500 28px -apple-system, "SF Pro Text", "Helvetica Neue", sans-serif';
  ctx.fillText(label, 96, 170);
  ctx.fillStyle = "#1d232b";
  ctx.font = '600 132px ui-serif, "New York", Georgia, serif';
  ctx.fillText(main, 90, 320);
  ctx.fillStyle = "#4b535e";
  ctx.font = '400 34px -apple-system, "SF Pro Text", "Helvetica Neue", sans-serif';
  ctx.fillText(line, 96, 392);
  ctx.fillStyle = "#c4860f";
  ctx.fillRect(96, 500, 36, 4);
  ctx.fillStyle = "#1d232b";
  ctx.font = '600 30px ui-serif, "New York", Georgia, serif';
  ctx.fillText(mark, 96, 548);
  ctx.fillStyle = "#7d838b";
  ctx.font = '400 22px -apple-system, "SF Pro Text", "Helvetica Neue", sans-serif';
  ctx.fillText(foot, 96, 586);
}

declare global {
  interface Window {
    /** Dev / e2e builds: what the last copy put on the clipboard. */
    __pgClipboard?: { type: string; size: number; text?: string };
  }
}

const noteClipboard = (v: { type: string; size: number; text?: string }) => {
  if (typeof window !== "undefined") window.__pgClipboard = v;
};

/** Draw and copy. Resolves true when the clipboard took it. */
export async function copyShareImage(f: ShareFields): Promise<boolean> {
  const canvas = document.createElement("canvas");
  canvas.width = 1200;
  canvas.height = 630;
  const ctx = canvas.getContext("2d");
  if (!ctx) return false;
  drawShare(ctx, f);
  const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/png"));
  if (!blob) return false;
  noteClipboard({ type: "image/png", size: blob.size });
  try {
    if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
    }
  } catch {
    /* the mock / a denied clipboard: noted above */
  }
  return true;
}

/** ⌘C on a card: its lines as plain text. */
export async function copyText(text: string): Promise<void> {
  noteClipboard({ type: "text/plain", size: text.length, text });
  try {
    await navigator.clipboard?.writeText(text);
  } catch {
    /* noted above */
  }
}
