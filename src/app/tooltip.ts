// App-wide hover tooltips, in Peregrine's own style instead of the native `title=` bubble.
//
// Mark a control up with data attributes (no React state, no wrapper component):
//   data-tip="Mark done"            the label (newlines allowed)
//   data-cmd="triage.archive"       optional: the keymap command it runs; the tooltip shows the
//                                   command's CURRENT keys (user remaps included) as keycaps,
//                                   so a tooltip can never drift from the real binding
//   data-keys="mod+b"               optional, for keys outside the keymap (composer formatting,
//                                   a field's own ↵): keymap syntax, sequences separated by " | ";
//                                   shown before the data-cmd keys
//   data-tip-place="above"          optional: prefer above the target (default below)
//
// One delegated pointerover / pointerout listener on the document and one reused element.
// Hovering costs a `closest()`; showing costs one getBoundingClientRect and one measure.
// Timing follows macOS: a first tooltip waits ~450 ms; moving straight to another target
// (or back within 300 ms of one hiding) shows it at once. Any press, key, scroll, wheel or
// window blur hides it, and it stays hidden over that target until the pointer leaves it.
// Message bodies are sandboxed frames in their own document, so nothing inside them gets one;
// entering a frame is a pointerout from the app and hides the current tooltip.

import { displayKeys, keymap } from "../lib/keys";
import "./tooltip.css";

/** First-hover delay (macOS is ~0.5 s). */
export const SHOW_DELAY = 450;
/** Moving to another target this soon after one hid shows the next one at once. */
export const WARM_WINDOW = 300;
/** Gap between the target and the tooltip. */
const GAP = 6;
/** Minimum distance from the viewport edge. */
const MARGIN = 8;

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface Placement {
  x: number;
  y: number;
  side: "below" | "above";
}

/**
 * Where the tooltip goes: centred under the target, flipped above when it does not fit below,
 * and clamped inside the viewport (left/right always; top/bottom when neither side fits).
 */
export function placeTip(
  target: Box,
  tip: { width: number; height: number },
  vp: { width: number; height: number },
  prefer: Placement["side"] = "below",
): Placement {
  const cx = (target.left + target.right) / 2;
  const maxX = Math.max(MARGIN, vp.width - MARGIN - tip.width);
  const x = Math.round(Math.min(Math.max(cx - tip.width / 2, MARGIN), maxX));
  const below = target.bottom + GAP;
  const above = target.top - GAP - tip.height;
  let side: Placement["side"];
  let y: number;
  const fitsBelow = below + tip.height <= vp.height - MARGIN;
  const fitsAbove = above >= MARGIN;
  if (prefer === "above" && fitsAbove) [side, y] = ["above", above];
  else if (fitsBelow) [side, y] = ["below", below];
  else if (fitsAbove) [side, y] = ["above", above];
  else {
    // Fits neither way: take the roomier side and keep it on screen.
    const roomBelow = vp.height - target.bottom;
    side = roomBelow >= target.top ? "below" : "above";
    y = Math.min(Math.max(side === "below" ? below : above, MARGIN), Math.max(MARGIN, vp.height - MARGIN - tip.height));
  }
  return { x, y: Math.round(y), side };
}

/** How long to wait before showing a tooltip: 0 while one is up or one just hid, else SHOW_DELAY. */
export function showDelay(now: number, visible: boolean, lastHiddenAt: number): number {
  if (visible) return 0;
  return now - lastHiddenAt <= WARM_WINDOW ? 0 : SHOW_DELAY;
}

/** The key sequences a target advertises (two at most): its data-keys (keys a field or popover
 *  handles itself), then its command's current keys. */
export function tipKeys(el: Pick<HTMLElement, "getAttribute">, keysFor: (id: string) => string[] = (id) => keymap.keysFor(id)): string[] {
  const out: string[] = [];
  const raw = el.getAttribute("data-keys");
  if (raw) for (const k of raw.split(" | ")) if (k.trim()) out.push(k.trim());
  const cmd = el.getAttribute("data-cmd");
  if (cmd) for (const k of keysFor(cmd)) if (!out.includes(k)) out.push(k);
  return out.slice(0, 2);
}

const SELECTOR = "[data-tip]";
const TIP_ID = "pg-tooltip";

/** Fill the tooltip element with the label and keycaps (no innerHTML: labels are data). */
function render(tip: HTMLElement, label: string, keys: string[]): void {
  tip.textContent = "";
  if (label) {
    const l = document.createElement("span");
    l.className = "tip-label";
    l.textContent = label;
    tip.appendChild(l);
  }
  if (keys.length) {
    const ks = document.createElement("span");
    ks.className = "tip-keys";
    keys.forEach((seq, i) => {
      if (i > 0) {
        const or = document.createElement("span");
        or.className = "tip-or";
        or.textContent = "or";
        ks.appendChild(or);
      }
      const group = document.createElement("span");
      group.className = "tip-seq";
      for (const k of displayKeys(seq)) {
        const kbd = document.createElement("kbd");
        kbd.textContent = k;
        group.appendChild(kbd);
      }
      ks.appendChild(group);
    });
    tip.appendChild(ks);
  }
}

/** Install the delegated listeners once (main.tsx). Returns an uninstall (tests). */
export function installTooltips(doc: Document = document): () => void {
  const win = doc.defaultView ?? window;
  const tip = doc.createElement("div");
  tip.id = TIP_ID;
  tip.className = "tip";
  tip.setAttribute("role", "tooltip");
  tip.hidden = true;
  doc.body.appendChild(tip);

  let current: HTMLElement | null = null; // target under the pointer
  let shownFor: HTMLElement | null = null; // target the tooltip is showing for
  let suppressed: HTMLElement | null = null; // pressed / keyed while hovering: no tip until left
  let timer: number | undefined;
  let watch: number | undefined;
  let lastHiddenAt = -Infinity;
  let prevDescribedBy: string | null = null;

  const clearTimer = () => {
    if (timer !== undefined) win.clearTimeout(timer);
    timer = undefined;
  };

  const hide = () => {
    clearTimer();
    if (!shownFor) return;
    if (prevDescribedBy === null) shownFor.removeAttribute("aria-describedby");
    else shownFor.setAttribute("aria-describedby", prevDescribedBy);
    shownFor = null;
    tip.hidden = true;
    tip.classList.remove("is-on");
    if (watch !== undefined) win.clearInterval(watch);
    watch = undefined;
    lastHiddenAt = performance.now();
  };

  const show = (el: HTMLElement) => {
    timer = undefined;
    if (!el.isConnected || el !== current || el === suppressed) return;
    const label = el.getAttribute("data-tip") ?? "";
    const keys = tipKeys(el);
    if (!label && !keys.length) return;
    if (shownFor && shownFor !== el) {
      if (prevDescribedBy === null) shownFor.removeAttribute("aria-describedby");
      else shownFor.setAttribute("aria-describedby", prevDescribedBy);
    }
    render(tip, label, keys);
    tip.hidden = false;
    const r = el.getBoundingClientRect();
    const p = placeTip(r, { width: tip.offsetWidth, height: tip.offsetHeight }, { width: win.innerWidth, height: win.innerHeight }, el.getAttribute("data-tip-place") === "above" ? "above" : "below");
    tip.style.transform = `translate(${p.x}px, ${p.y}px)`;
    tip.dataset.side = p.side;
    tip.classList.add("is-on");
    if (shownFor !== el) {
      prevDescribedBy = el.getAttribute("aria-describedby");
      const ids = prevDescribedBy ? `${prevDescribedBy} ${TIP_ID}` : TIP_ID;
      el.setAttribute("aria-describedby", ids);
    }
    shownFor = el;
    // A target that unmounts (a row archived under the pointer) takes its tooltip with it.
    if (watch === undefined) watch = win.setInterval(() => {
      if (shownFor && !shownFor.isConnected) {
        current = null;
        hide();
      }
    }, 200);
  };

  const schedule = (el: HTMLElement) => {
    clearTimer();
    const wait = showDelay(performance.now(), !!shownFor, lastHiddenAt);
    if (wait === 0) show(el);
    else timer = win.setTimeout(() => show(el), wait);
  };

  const onOver = (e: PointerEvent) => {
    const t = e.target as Element | null;
    // A message body is a sandboxed frame: never a tooltip over (or for) its content.
    const el = (t && t.tagName !== "IFRAME" && typeof t.closest === "function" ? t.closest(SELECTOR) : null) as HTMLElement | null;
    if (el === current) return;
    current = el;
    if (suppressed && suppressed !== el) suppressed = null;
    if (!el || e.buttons) {
      hide();
      return;
    }
    if (el === suppressed) return;
    schedule(el);
  };

  const onOut = (e: PointerEvent) => {
    const to = e.relatedTarget as Node | null;
    // Still inside the app document: pointerover on the new element decides.
    if (to && doc.contains(to) && (to as Element).tagName !== "IFRAME") return;
    // Left the window, or into a message frame (another document).
    current = null;
    suppressed = null;
    hide();
  };

  const dismiss = () => {
    if (current) suppressed = current;
    hide();
  };
  const onBlur = () => {
    current = null;
    hide();
  };

  const opts = { capture: true, passive: true } as const;
  doc.addEventListener("pointerover", onOver, opts);
  doc.addEventListener("pointerout", onOut, opts);
  doc.addEventListener("pointerdown", dismiss, opts);
  doc.addEventListener("keydown", dismiss, opts);
  doc.addEventListener("wheel", dismiss, opts);
  doc.addEventListener("scroll", dismiss, opts);
  win.addEventListener("blur", onBlur);
  return () => {
    hide();
    doc.removeEventListener("pointerover", onOver, opts);
    doc.removeEventListener("pointerout", onOut, opts);
    doc.removeEventListener("pointerdown", dismiss, opts);
    doc.removeEventListener("keydown", dismiss, opts);
    doc.removeEventListener("wheel", dismiss, opts);
    doc.removeEventListener("scroll", dismiss, opts);
    win.removeEventListener("blur", onBlur);
    tip.remove();
  };
}
