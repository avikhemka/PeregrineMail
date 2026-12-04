// Moving recipients between To, Cc and Bcc (and reordering within one): by dragging a chip, by
// ⌥⌘T / ⌥⌘C / ⌥⌘B on a selected chip, or from its menu. The composer owns the three lists; this
// is the shared state the three RecipientFields use: the move itself (never a duplicate: an
// address already in the target just leaves the source), a one-step-at-a-time undo (⌘Z on a
// chip, or in an empty recipient field, while nothing else changed the lists since), the drag in
// flight, and which chip takes focus after a move. With Cc / Bcc hidden, a drag offers them as
// drop targets at the end of the To row (no rows appear under the pointer mid-drag: the composer
// is anchored to the bottom and would grow upwards); a chip dropped there shows them.

import { createContext, useCallback, useContext, useMemo, useRef, useState } from "react";
import type { Participant } from "../../lib/api";

export type Field = "to" | "cc" | "bcc";
export const FIELDS: readonly Field[] = ["to", "cc", "bcc"];
export const FIELD_LABEL: Record<Field, string> = { to: "To", cc: "Cc", bcc: "Bcc" };
/** Move the selected chip (keymap syntax; chip-local keys, RecipientField). */
export const MOVE_KEYS: Record<Field, string> = { to: "mod+alt+t", cc: "mod+alt+c", bcc: "mod+alt+b" };

export type Lists = Record<Field, Participant[]>;

const same = (a: Participant, email: string) => a.email.toLowerCase() === email.toLowerCase();
const sig = (l: Lists) => FIELDS.map((f) => l[f].map((p) => p.email.toLowerCase()).join(",")).join("|");

export interface MoveStep {
  email: string;
  /** The chip as it was (name included). */
  participant: Participant;
  from: Field;
  fromIndex: number;
  to: Field;
  /** The target already had the address: the move only removed it from `from`. */
  merged: boolean;
}

/**
 * Pure move: `email` from `from` to `to` at `index` (default: the end). Same field: a reorder
 * (`index` counts positions before the move). Returns null when nothing changes.
 */
export function moveRecipient(lists: Lists, email: string, from: Field, to: Field, index?: number): { lists: Lists; step: MoveStep } | null {
  const src = lists[from];
  const fromIndex = src.findIndex((p) => same(p, email));
  if (fromIndex < 0) return null;
  const p = src[fromIndex];
  const rest = src.filter((_, i) => i !== fromIndex);
  if (from === to) {
    let at = index ?? src.length;
    if (at > fromIndex) at--;
    at = Math.max(0, Math.min(rest.length, at));
    if (at === fromIndex) return null;
    const next = [...rest.slice(0, at), p, ...rest.slice(at)];
    return { lists: { ...lists, [from]: next }, step: { email: p.email, participant: p, from, fromIndex, to, merged: false } };
  }
  const dst = lists[to];
  const merged = dst.some((x) => same(x, email));
  const at = Math.max(0, Math.min(dst.length, index ?? dst.length));
  const nextDst = merged ? dst : [...dst.slice(0, at), p, ...dst.slice(at)];
  return { lists: { ...lists, [from]: rest, [to]: nextDst }, step: { email: p.email, participant: p, from, fromIndex, to, merged } };
}

/** Pure undo of `step` (null when the lists no longer hold what the move left). */
export function undoMove(lists: Lists, step: MoveStep): Lists | null {
  const { email, from, fromIndex, to, merged } = step;
  const inTo = lists[to].findIndex((p) => same(p, email));
  if (inTo < 0) return null;
  const p = merged ? step.participant : lists[to][inTo];
  if (from === to) {
    const rest = lists[to].filter((_, i) => i !== inTo);
    return { ...lists, [to]: [...rest.slice(0, fromIndex), p, ...rest.slice(fromIndex)] };
  }
  if (lists[from].some((x) => same(x, email))) return null;
  const back = [...lists[from].slice(0, fromIndex), p, ...lists[from].slice(fromIndex)];
  return { ...lists, [from]: back, [to]: merged ? lists[to] : lists[to].filter((_, i) => i !== inTo) };
}

/** Where a dragged chip would land. */
export interface DropAt {
  field: Field;
  index: number;
}

export interface DragState {
  email: string;
  from: Field;
  label: string;
  x: number;
  y: number;
  over: DropAt | null;
}

export interface Moves {
  lists: Lists;
  move(email: string, from: Field, to: Field, index?: number): boolean;
  /** ⌘Z: undo the last move if nothing else changed the lists since. */
  undo(): boolean;
  canUndo(): boolean;
  /** Something else happened (typing in a recipient field, focus left them): ⌘Z is no longer a move's. */
  forget(): void;
  drag: DragState | null;
  setDrag(d: DragState | null | ((d: DragState | null) => DragState | null)): void;
  /** Cc and Bcc are shown (hidden, a drag offers them as drop targets in the To row). */
  copies: boolean;
  /** A chip that should take focus (after a move), consumed by its field. */
  focusReq: { field: Field; email: string; n: number } | null;
  requestFocus(field: Field, email: string): void;
}

export const MovesContext = createContext<Moves | null>(null);
export const useMoves = () => useContext(MovesContext);

/**
 * The composer's side: `lists` are its three states, `set` its per-field onChange (which also
 * marks the draft edited), `copies` whether Cc / Bcc are shown and `setCopies` to show them.
 */
export function useRecipientMoves(lists: Lists, set: Record<Field, (v: Participant[]) => void>, copies: boolean, setCopies: (on: boolean) => void): Moves {
  const [drag, setDrag] = useState<DragState | null>(null);
  const [focusReq, setFocusReq] = useState<Moves["focusReq"]>(null);
  const undoStack = useRef<{ step: MoveStep; after: string }[]>([]);
  const listsRef = useRef(lists);
  listsRef.current = lists;

  const apply = useCallback(
    (next: Lists) => {
      const cur = listsRef.current;
      for (const f of FIELDS) if (next[f] !== cur[f]) set[f](next[f]);
      listsRef.current = next;
    },
    [set],
  );

  const requestFocus = useCallback((field: Field, email: string) => setFocusReq((r) => ({ field, email, n: (r?.n ?? 0) + 1 })), []);

  const move = useCallback(
    (email: string, from: Field, to: Field, index?: number) => {
      const r = moveRecipient(listsRef.current, email, from, to, index);
      if (!r) return false;
      if (!copies && to !== "to") setCopies(true);
      apply(r.lists);
      undoStack.current = [...undoStack.current.slice(-19), { step: r.step, after: sig(r.lists) }];
      requestFocus(to, email);
      return true;
    },
    [apply, copies, setCopies, requestFocus],
  );

  const canUndo = useCallback(() => {
    const top = undoStack.current[undoStack.current.length - 1];
    if (top && top.after !== sig(listsRef.current)) undoStack.current = []; // something else changed them
    return undoStack.current.length > 0;
  }, []);

  const undo = useCallback(() => {
    if (!canUndo()) return false;
    const { step } = undoStack.current.pop()!;
    const back = undoMove(listsRef.current, step);
    if (!back) {
      undoStack.current = [];
      return false;
    }
    apply(back);
    const top = undoStack.current[undoStack.current.length - 1];
    if (top) top.after = sig(back);
    requestFocus(step.from, step.email);
    return true;
  }, [apply, canUndo, requestFocus]);

  const forget = useCallback(() => {
    undoStack.current = [];
  }, []);

  return useMemo(() => ({ lists, move, undo, canUndo, forget, drag, setDrag, copies, focusReq, requestFocus }), [lists, move, undo, canUndo, forget, drag, copies, focusReq, requestFocus]);
}
