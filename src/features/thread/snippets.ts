// CMP-11: snippets (app DB `compose.snippets`) in the composer body.
//  - `;trigger` then Space or Tab expands the snippet in place.
//  - The palette lists "Insert snippet: <name>" while a composer is open.
// Self-contained: works on the composer's contenteditable (`.composer [contenteditable]`)
// through execCommand, so the editor's own input handling saves the draft as usual.

import { isImeKey, keymap } from "../../lib/keys";
import { readingApi, type Snippet } from "./readingApi";

let snippets: Snippet[] = [];
let defined = new Set<string>();
let lastRange: Range | null = null;
let loading: Promise<void> | null = null;

const EDITOR = ".composer [contenteditable]";

function editorEl(): HTMLElement | null {
  return document.querySelector<HTMLElement>(EDITOR);
}

function esc(t: string): string {
  return t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Snippet body (plain text) → HTML for insertHTML: newlines become <br>. */
export function snippetHtml(body: string): string {
  return esc(body).replace(/\r?\n/g, "<br>");
}

/** The `;trigger` that ends `text`, if any snippet uses it. */
export function matchTrigger(text: string, list: Snippet[]): { snippet: Snippet; length: number } | null {
  const m = /(?:^|[\s(>])(;([\p{L}\p{N}_-]+))$/u.exec(text);
  if (!m) return null;
  const s = list.find((x) => x.trigger && x.trigger.toLowerCase() === m[2].toLowerCase());
  return s ? { snippet: s, length: m[1].length } : null;
}

export function refreshSnippets(): Promise<void> {
  loading ??= readingApi
    .snippetsList()
    .then((list) => {
      snippets = list;
      syncCommands();
    })
    .catch(() => {})
    .finally(() => {
      loading = null;
    });
  return loading;
}

function insert(s: Snippet) {
  const el = editorEl();
  if (!el) return false;
  el.focus();
  const sel = window.getSelection();
  if (sel && lastRange && el.contains(lastRange.startContainer)) {
    sel.removeAllRanges();
    sel.addRange(lastRange);
  }
  document.execCommand("insertHTML", false, snippetHtml(s.body));
  return true;
}

function syncCommands() {
  const want = new Set(snippets.map((s) => `snippet.${s.id}`));
  for (const s of snippets) {
    const id = `snippet.${s.id}`;
    keymap.define({ id, title: `Insert snippet: ${s.name || s.trigger}${s.trigger ? ` (;${s.trigger})` : ""}`, group: "Snippets" });
    keymap.setAvailability(id, () => !!editorEl() && want.has(id));
    if (!defined.has(id)) keymap.on(id, () => insert(snippets.find((x) => `snippet.${x.id}` === id)!));
  }
  // Deleted snippets stay defined but hidden.
  for (const id of defined) if (!want.has(id)) keymap.setAvailability(id, () => false);
  defined = new Set([...defined, ...want]);
}

function onKeyDown(e: KeyboardEvent) {
  if ((e.key !== " " && e.key !== "Tab") || e.metaKey || e.ctrlKey || e.altKey || isImeKey(e)) return;
  const el = e.target as HTMLElement | null;
  if (!el?.closest?.(EDITOR) || !snippets.length) return;
  const sel = window.getSelection();
  if (!sel || !sel.isCollapsed || !sel.rangeCount) return;
  const node = sel.anchorNode;
  if (!node || node.nodeType !== Node.TEXT_NODE) return;
  const before = (node.textContent ?? "").slice(0, sel.anchorOffset);
  const hit = matchTrigger(before, snippets);
  if (!hit) return;
  e.preventDefault();
  e.stopPropagation();
  const r = document.createRange();
  r.setStart(node, sel.anchorOffset - hit.length);
  r.setEnd(node, sel.anchorOffset);
  sel.removeAllRanges();
  sel.addRange(r);
  document.execCommand("insertHTML", false, snippetHtml(hit.snippet.body));
}

let installed = false;
export function installSnippets(): void {
  if (installed || typeof document === "undefined") return;
  installed = true;
  document.addEventListener("keydown", onKeyDown, true);
  // Remember the caret so a palette insert lands where the user was typing.
  document.addEventListener("selectionchange", () => {
    const sel = window.getSelection();
    const el = editorEl();
    if (sel?.rangeCount && el?.contains(sel.anchorNode)) lastRange = sel.getRangeAt(0).cloneRange();
  });
  // Pick up edits made in Settings whenever a composer gets focus.
  document.addEventListener("focusin", (e) => {
    if ((e.target as HTMLElement | null)?.closest?.(EDITOR)) void refreshSnippets();
  });
  void refreshSnippets();
}
