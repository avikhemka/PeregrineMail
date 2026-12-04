// "Action for you" (owner request, 4 Dec 2026): every full summary ends with one line saying
// whether the owner has to act — `Action for you: Yes — …`, `Waiting on you — …` or `None — …`.
// The backend parses it out of the model's text and stores it with the summary
// (src-tauri/src/ai/action.rs); this mirror reads it from the text while a summary streams and
// when one finishes, so the card shows it as a footer row instead of a line of text.

import type { AiActionKind, AiSummaryAction } from "../../lib/api";

const LABEL = "action for you";

/** The badge text of each verdict. */
export const ACTION_WORD: Record<AiActionKind, string> = { yes: "Yes", waiting: "Waiting on you", none: "None" };
/** The compact marker after a one-line summary in the list (only yes / waiting have one). */
export const ACTION_MARKER: Partial<Record<AiActionKind, string>> = { yes: "needs your reply", waiting: "waiting on you" };

function unmark(s: string): string {
  return s
    .replace(/\*\*|__|`/g, "")
    .trim()
    .replace(/^[-*•#>_\s]+/, "")
    .trim();
}

function afterLabel(line: string): string | null {
  const s = unmark(line);
  if (s.slice(0, LABEL.length).toLowerCase() !== LABEL) return null;
  let rest = s.slice(LABEL.length).trimStart().replace(/^[*_]+/, "").trimStart();
  if (rest.startsWith(":") || rest.startsWith("：")) rest = rest.slice(1);
  return rest.trim();
}

const KINDS: [string, AiActionKind][] = [
  ["waiting on you", "waiting"],
  ["waiting", "waiting"],
  ["yes", "yes"],
  ["none", "none"],
  ["no action", "none"],
  ["no", "none"],
];

function verdict(rest: string): AiSummaryAction | null {
  const s = rest.trim().replace(/^[*_"“'[(]+/, "").trimStart();
  for (const [word, action] of KINDS) {
    if (s.slice(0, word.length).toLowerCase() !== word) continue;
    const tail = s.slice(word.length);
    if (/^[\p{L}\p{N}]/u.test(tail)) continue; // a whole word: "Yesterday" is not a verdict
    const detail = tail
      .replace(/^[*_"”')\]]+/, "")
      .trimStart()
      .replace(/^[—–\-:,;.|]+/, "")
      .trim()
      .replace(/[*_]+$/, "")
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .join(" ");
    return { action, detail };
  }
  return null;
}

/**
 * Split a summary into its text and its "Action for you" line: the last line starting with the
 * label (markdown and extra whitespace allowed); lines after it run on as the detail. No line:
 * the text whole, `action` null. `streaming`: a last line that is still only the start of the
 * label ("Action fo") is held back too, so the line never flashes in the body while it arrives.
 */
export function splitAction(text: string, streaming = false): { body: string; action: AiSummaryAction | null } {
  const lines = text.split("\n");
  let i = lines.length - 1;
  let rest: string | null = null;
  for (; i >= 0; i--) {
    rest = afterLabel(lines[i]);
    if (rest !== null) break;
  }
  if (rest === null) {
    if (streaming) {
      const last = unmark(lines[lines.length - 1] ?? "").toLowerCase();
      if (last.length >= 3 && LABEL.startsWith(last)) {
        return { body: lines.slice(0, -1).join("\n").trim(), action: null };
      }
    }
    return { body: text.trim(), action: null };
  }
  const more = lines
    .slice(i + 1)
    .map(unmark)
    .filter(Boolean);
  const full = [rest, ...more].join(" ");
  return { body: lines.slice(0, i).join("\n").trim(), action: verdict(full) };
}

/** The line as text (copy): `Action for you: Yes — …`. */
export function actionLine(a: AiSummaryAction): string {
  return `Action for you: ${ACTION_WORD[a.action]}${a.detail ? ` — ${a.detail}` : ""}`;
}
