// Cursor/selection after an action removes rows (NAV-2, ACT-4).

export interface SelectionState {
  /** Focused row id. */
  cursor: string | null;
  /** Multi-selected row ids (X / Shift+J/K / Cmd+A). */
  selected: ReadonlySet<string>;
}

/**
 * `order` is the visible list before the action; `removed` the ids that left it.
 * The cursor moves to the first surviving row below the lowest removed row the user was acting
 * on (the cursor plus the selection); if there is none, to the nearest surviving row above the
 * highest one. Selected ids that were removed are dropped from the selection.
 */
export function selectionAfterRemoval(
  order: readonly string[],
  removed: ReadonlySet<string>,
  state: SelectionState,
): SelectionState {
  const selected = new Set<string>();
  for (const id of state.selected) if (!removed.has(id)) selected.add(id);
  if (state.cursor !== null && !removed.has(state.cursor) && order.includes(state.cursor)) {
    return { cursor: state.cursor, selected };
  }
  const acted = new Set(state.selected);
  if (state.cursor !== null) acted.add(state.cursor);
  let lo = -1;
  let hi = -1;
  for (let i = 0; i < order.length; i++) {
    if (acted.has(order[i]) && removed.has(order[i])) {
      if (lo < 0) lo = i;
      hi = i;
    }
  }
  if (lo < 0) {
    // Nothing we acted on was in the list; fall back to the first surviving row.
    return { cursor: order.find((id) => !removed.has(id)) ?? null, selected };
  }
  for (let i = hi + 1; i < order.length; i++) if (!removed.has(order[i])) return { cursor: order[i], selected };
  for (let i = lo - 1; i >= 0; i--) if (!removed.has(order[i])) return { cursor: order[i], selected };
  return { cursor: null, selected };
}

/** Ids present in `before` but not in `after` (e.g. two project() results). */
export function removedIds(before: readonly { id: string }[], after: readonly { id: string }[]): Set<string> {
  const keep = new Set(after.map((r) => r.id));
  const out = new Set<string>();
  for (const r of before) if (!keep.has(r.id)) out.add(r.id);
  return out;
}
