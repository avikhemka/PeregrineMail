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

/** The longest detail kept (characters), as the backend's `DETAIL_MAX_CHARS`. */
export const DETAIL_MAX_CHARS = 300;

function seps(t: string): string {
  return t
    .replace(/^[*_"”')\]]+/, "")
    .trimStart()
    .replace(/^[—–\-:,;.|]+/, "")
    .trim()
    .replace(/[*_]+$/, "")
    .trim();
}

/** The verdict at the start of `rest`, the detail after it, and whether anything follows the
 *  verdict word yet (`sep`: while streaming, a bare "No" may still become "No action"). */
function verdictOf(rest: string): { action: AiSummaryAction; sep: boolean } | null {
  const s = rest.trim().replace(/^[*_"“'[(]+/, "").trimStart();
  for (const [word, action] of KINDS) {
    if (s.slice(0, word.length).toLowerCase() !== word) continue;
    const tail = s.slice(word.length);
    if (/^[\p{L}\p{N}]/u.test(tail)) continue; // a whole word: "Yesterday" is not a verdict
    let detail = seps(tail);
    // "Waiting: on you — …": the rest of the keyword is not the detail.
    if (action === "waiting" && detail.slice(0, 6).toLowerCase() === "on you") detail = seps(detail.slice(6));
    detail = detail.split(/\s+/).filter(Boolean).join(" ");
    if ([...detail].length > DETAIL_MAX_CHARS) detail = `${[...detail].slice(0, DETAIL_MAX_CHARS - 1).join("").trimEnd()}…`;
    return { action: { action, detail }, sep: tail.trim() !== "" };
  }
  return null;
}

function verdict(rest: string): AiSummaryAction | null {
  return verdictOf(rest)?.action ?? null;
}

/** The full keyword forms: a streamed verdict that is still a strict prefix of one may grow. */
const FULL = ["waiting on you", "no action", "none", "yes"];

/** A list item ("- ", "* ", "• ", "1. "): not a detail running on. */
function isItem(line: string): boolean {
  return /^\s*(?:[-*•]\s|\d+\.\s)/.test(line);
}

/** The label in the middle of the last non-empty line, when what follows it is a verdict. */
function splitInline(lines: string[]): { body: string; action: AiSummaryAction } | null {
  let k = lines.length - 1;
  while (k >= 0 && !lines[k].trim()) k--;
  if (k < 0) return null;
  const line = lines[k];
  const pos = line.toLowerCase().lastIndexOf(LABEL);
  if (pos <= 0) return null;
  const rest = afterLabel(line.slice(pos));
  const action = rest === null ? null : verdict(rest);
  if (!action) return null;
  const before = line.slice(0, pos).trimEnd().replace(/[*_`—–\-|([ ]+$/, "").trimEnd();
  return { body: [...lines.slice(0, k), before].join("\n").trim(), action };
}

/**
 * Split a summary into its text and its "Action for you" line, as the backend does
 * (`ai::action::split`): the last line starting with the label (markdown and extra whitespace
 * allowed); lines right after it, up to a blank line or a list item, run on as the detail, and
 * anything after that stays in the text. A labelled first line has no run-on (the text follows
 * it). With no labelled line, a label at the end of the last line is split off when its verdict
 * reads. No line: the text whole, `action` null.
 *
 * `streaming`: a last line that is still only the start of the label ("Action fo") is held back,
 * so the line never flashes in the body while it arrives; and a verdict still arriving ("Waiting
 * on yo", "No", "Yes" with nothing after it yet) is held back too, so no wrong or partial badge
 * shows for a few chunks.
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
      // An inline label is only read once the stream is done.
      return { body: text.trim(), action: null };
    }
    return splitInline(lines) ?? { body: text.trim(), action: null };
  }
  const first = lines.findIndex((l) => l.trim() !== "");
  let j = i + 1;
  let full = rest;
  if (first !== i) {
    for (; j < lines.length; j++) {
      const more = lines[j];
      if (!more.trim() || isItem(more) || afterLabel(more) !== null) break;
      full += ` ${unmark(more)}`;
    }
  }
  const head = lines.slice(0, i).join("\n").trim();
  const tail = lines.slice(j).join("\n").trim();
  const body = head && tail ? `${head}\n${tail}` : head || tail;
  const v = verdictOf(full);
  if (streaming && j >= lines.length) {
    // The line is still arriving: hold the verdict until it is whole and something follows it.
    const lead = unmark(full).replace(/^[*_"“'[(]+/, "").trimStart().toLowerCase();
    if (!v || !v.sep || FULL.some((f) => f.length > lead.length && f.startsWith(lead))) return { body, action: null };
  }
  return { body, action: v?.action ?? null };
}

/** The line as text (copy): `Action for you: Yes — …`. */
export function actionLine(a: AiSummaryAction): string {
  return `Action for you: ${ACTION_WORD[a.action]}${a.detail ? ` — ${a.detail}` : ""}`;
}
