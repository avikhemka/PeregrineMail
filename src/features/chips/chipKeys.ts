// Answer chips' keys on the conversation (docs/answer-chips.md §4): 1–4 pick, 0 writes your own
// with AI, ← / → move the highlight. The commands are defined with the rest of the keymap
// (CHIP_COMMANDS in src/lib/keys.ts, so the palette, the sheet and Settings › Shortcuts list
// them from launch); the handlers live here and attach only while a chip row is on screen.
//
// Enable rules: a conversation with its chip row in a pickable state, no composer open, no
// modal over it, no late-send prompt. The keymap only sees keys whose focus is outside every
// field (dispatchKey), never an input method's keys, and a held digit acts once (these commands
// are not `repeat`). A key always acts on the chip set that was painted at keydown.

import { useRef } from "react";
import type { AiChipSet } from "../../lib/api";
import { useCommand } from "../../app/keyboard";
import { lateShown } from "../scheduled/lateShown";
import { MOVABLE, OTHER_OFF, PICKABLE, composerOpen, queueDigit, setHighlight, type ChipRowState } from "./chipsStore";
import { pickChip, pickOther } from "./pickChip";
import { keymap } from "../../lib/keys";

export interface ChipKeysCtx {
  threadId: string;
  accountId: string;
  state: ChipRowState;
  /** The set on screen (the painted one: a key acts on what was shown). */
  set: AiChipSet | null;
  highlight: number;
  /** No modal over the conversation (the summary card's keysActive). */
  keysActive: boolean;
}

export function useChipKeys(ctx: ChipKeysCtx): void {
  const painted = useRef(ctx);
  painted.current = ctx;
  const free = ctx.keysActive && !composerOpen();
  const pickOn = free && (PICKABLE.has(ctx.state) || ctx.state === "loading");
  const otherOn = free && !OTHER_OFF.has(ctx.state);
  const moveOn = free && MOVABLE.has(ctx.state) && (ctx.set?.chips.length ?? 0) > 1;

  const pick = (n: number) => {
    const c = painted.current;
    if (lateShown.get() || composerOpen()) return false;
    if (c.state === "loading") {
      queueDigit(c.threadId, n);
      return true;
    }
    if (!c.set || !PICKABLE.has(c.state) || !c.set.chips[n - 1]) return false;
    return pickChip(c.set, n - 1, { at: keymap.currentPressAt ?? performance.now() });
  };
  useCommand("chips.pick1", () => pick(1), pickOn);
  useCommand("chips.pick2", () => pick(2), pickOn);
  useCommand("chips.pick3", () => pick(3), pickOn);
  useCommand("chips.pick4", () => pick(4), pickOn);
  useCommand(
    "chips.other",
    () => {
      const c = painted.current;
      if (lateShown.get() || composerOpen()) return false;
      return pickOther(c.set, c.threadId, c.accountId);
    },
    otherOn,
  );
  const move = (d: 1 | -1) => {
    // An attachment chip has focus: the arrows move between attachments (attachment.next/prev).
    if ((document.activeElement as HTMLElement | null)?.closest?.("[data-file-id]")) return false;
    const c = painted.current;
    const n = c.set?.chips.length ?? 0;
    if (n < 2) return false;
    setHighlight(c.threadId, (c.highlight + d + n) % n);
    return true;
  };
  useCommand("chips.next", () => move(1), moveOn);
  useCommand("chips.prev", () => move(-1), moveOn);
}
