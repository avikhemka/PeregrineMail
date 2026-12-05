// Which sidebar folds are open (docs/sidebar-redesign.md §7): a per-machine convenience, so it
// lives in localStorage, not in settings.json. Ids: "more", "labels", "accounts",
// "acc:<accountId>", "label:<lowercased path>". Read synchronously for the first render (no
// flash), written after the change (off the click path). Anything unreadable means all closed.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export const FOLDS_KEY = "pg.sidebar.folds";
export const FOLDS_CAP = 500;

export function readFolds(): Set<string> {
  try {
    const raw = localStorage.getItem(FOLDS_KEY);
    if (!raw) return new Set();
    const v: unknown = JSON.parse(raw);
    if (!Array.isArray(v)) return new Set();
    return new Set(v.filter((x): x is string => typeof x === "string").slice(0, FOLDS_CAP));
  } catch {
    return new Set();
  }
}

export function writeFolds(open: ReadonlySet<string>): void {
  try {
    localStorage.setItem(FOLDS_KEY, JSON.stringify([...open].slice(0, FOLDS_CAP)));
  } catch {
    /* private mode or full: folds are a convenience */
  }
}

/** Drops ids for accounts and labels that no longer exist. `labelKeys` null: the labels are not
 *  all listed yet (an account still loading its folders), so label ids are kept as they are. */
export function pruneFolds(open: ReadonlySet<string>, accountIds: ReadonlySet<string>, labelKeys: ReadonlySet<string> | null): Set<string> {
  const out = new Set<string>();
  for (const id of open) {
    if (id.startsWith("acc:") && !accountIds.has(id.slice(4))) continue;
    if (labelKeys && id.startsWith("label:") && !labelKeys.has(id.slice(6))) continue;
    out.add(id);
  }
  return out;
}

export interface Folds {
  open: ReadonlySet<string>;
  isOpen: (id: string) => boolean;
  toggle: (id: string) => void;
  set: (id: string, open: boolean) => void;
  /** Replace the whole set (pruning). */
  replace: (next: Set<string>) => void;
}

export function useFolds(): Folds {
  const [open, setOpen] = useState<Set<string>>(readFolds);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    writeFolds(open);
  }, [open]);
  const set = useCallback((id: string, want: boolean) => {
    setOpen((cur) => {
      if (cur.has(id) === want) return cur;
      const next = new Set(cur);
      if (want) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  const toggle = useCallback((id: string) => {
    setOpen((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  const replace = useCallback((next: Set<string>) => {
    setOpen((cur) => (next.size === cur.size && [...next].every((x) => cur.has(x)) ? cur : next));
  }, []);
  return useMemo(() => ({ open, isOpen: (id: string) => open.has(id), toggle, set, replace }), [open, toggle, set, replace]);
}
