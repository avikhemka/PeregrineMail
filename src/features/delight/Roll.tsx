// Rolling digits (docs/delight-and-focus.md §8.1): a number in tabular figures whose changed
// characters roll in (translateY -30% -> 0 with opacity, var(--dl-dur), CSS only). Only the
// characters that changed since the last render move; the first render does not.

import { useEffect, useRef } from "react";

export function Roll({ value, className }: { value: number | string; className?: string }) {
  const text = typeof value === "number" ? value.toLocaleString("en-US") : value;
  const prev = useRef<string | null>(null);
  const before = prev.current;
  useEffect(() => {
    prev.current = text;
  });
  const chars = [...text];
  const old = before === null ? null : [...before];
  return (
    <span className={`dl-roll${className ? ` ${className}` : ""}`}>
      {chars.map((c, i) => {
        const fromRight = chars.length - i;
        const was = old ? old[old.length - fromRight] : c;
        const changed = old !== null && was !== c && /\d/.test(c);
        // Keyed by position from the right and the character: a changed digit remounts.
        return (
          <span key={`${fromRight}:${c}`} className={changed ? "dl-d dl-d--in" : "dl-d"}>
            {c}
          </span>
        );
      })}
    </span>
  );
}
