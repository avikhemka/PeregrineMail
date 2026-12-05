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
//   data-tip-slow                   optional: informational text on rows (a date, a sender list,
//                                   a palette row): always the long delay, never the instant
//                                   hand-off, so moving down a list doesn't flash one per row
//
// One delegated pointerover / pointerout listener on the document and one reused element.
// Hovering costs a `closest()`; showing costs one getBoundingClientRect and one measure.
// Timing follows macOS: a first tooltip waits ~450 ms; moving straight to another target
// (or back within 300 ms of one hiding) shows it at once. Any press, key, scroll, wheel or
// window blur hides it, and it stays hidden over that target until the pointer leaves it.
// Only a real pointer move shows one: content that moves under a parked pointer (J, E, a scroll)
// makes the engine send pointerover with the same coordinates, and that never shows a tooltip.
// A tooltip on a wide target (a row) sits under the pointer, not the row's centre.
// Message bodies are sandboxed frames in their own document, so nothing inside them gets one;
// entering a frame is a pointerout from the app and hides the current tooltip.

import { displayKeys, keymap } from "../lib/keys";
import "./tooltip.css";

/** First-hover delay (macOS is ~0.5 s). */
export const SHOW_DELAY = 450;
/** Moving to another target this soon after one hid shows the next one at once. */
export const WARM_WINDOW = 300;
/** data-tip-slow targets. */
export const SLOW_DELAY = 800;
/** Targets wider than this get their tooltip at the pointer's x, not their centre. */
const WIDE = 240;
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
  /** Centre on this x instead of the target's centre (the pointer, over a wide target). */
  anchorX?: number,
  /** Start-align instead: the tip's left edge on `x`, kept inside [min, max] (a column). */
  align?: { x: number; min: number; max: number },
): Placement {
  const cx = anchorX ?? (target.left + target.right) / 2;
  const maxX = Math.max(MARGIN, vp.width - MARGIN - tip.width);
  const x = align
    ? Math.round(Math.min(Math.max(Math.min(align.x, align.max - tip.width), align.min, MARGIN), maxX))
    : Math.round(Math.min(Math.max(cx - tip.width / 2, MARGIN), maxX));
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

/** How long to wait before showing a tooltip: 0 while one is up or one just hid, else SHOW_DELAY
 *  (`slow` targets: always SLOW_DELAY). */
export function showDelay(now: number, visible: boolean, lastHiddenAt: number, slow = false): number {
  if (slow) return SLOW_DELAY;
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

let showForImpl: ((el: HTMLElement) => void) | null = null;

/** Show `el`'s tip now, without a pointer (Settings: a row control resting under keyboard focus).
 *  Any key, press or blur hides it again. */
export function showTipFor(el: HTMLElement): void {
  showForImpl?.(el);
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
  // The pointer's last known position, and when it last really moved. Content moving under a
  // parked pointer makes the engine send pointerover (and pointermove) at the same position.
  let px = NaN;
  let py = NaN;
  let movedAt = -Infinity;
  /** `current` came from a pointerover that was not a real move: show it on the first real one. */
  let awaitingMove = false;
  /** What the tooltip shows now (re-checked while up: a label changed or removed in place). */
  let shownLabel = "";
  let shownKeys = "";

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

  const place = (el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    // A Settings row label: above its row (so the next setting stays visible), start-aligned
    // with the label and kept inside the content column.
    const rowLabel = el.classList.contains("set-row-label");
    const col = rowLabel ? el.closest(".set-col")?.getBoundingClientRect() : undefined;
    const box = rowLabel ? (el.closest(".set-row")?.getBoundingClientRect() ?? r) : r;
    const anchorX = !rowLabel && r.width > WIDE && px === px ? Math.min(Math.max(px, r.left), r.right) : undefined;
    const align = rowLabel ? { x: r.left, min: col?.left ?? r.left, max: col?.right ?? win.innerWidth } : undefined;
    const prefer = rowLabel || el.getAttribute("data-tip-place") === "above" ? "above" : "below";
    const p = placeTip(box, { width: tip.offsetWidth, height: tip.offsetHeight }, { width: win.innerWidth, height: win.innerHeight }, prefer, anchorX, align);
    tip.style.transform = `translate(${p.x}px, ${p.y}px)`;
    tip.dataset.side = p.side;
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
    shownLabel = label;
    shownKeys = keys.join("\n");
    tip.hidden = false;
    place(el);
    tip.classList.add("is-on");
    if (shownFor !== el) {
      prevDescribedBy = el.getAttribute("aria-describedby");
      const ids = prevDescribedBy ? `${prevDescribedBy} ${TIP_ID}` : TIP_ID;
      el.setAttribute("aria-describedby", ids);
    }
    shownFor = el;
    // A target that unmounts (a row archived under the pointer) takes its tooltip with it; one
    // whose label or keys change in place (a popover opening, "Copied") follows them.
    if (watch === undefined) watch = win.setInterval(() => {
      const t = shownFor;
      if (!t) return;
      if (!t.isConnected) {
        current = null;
        hide();
        return;
      }
      const label = t.getAttribute("data-tip") ?? "";
      const keys = tipKeys(t);
      if (!label && !keys.length) {
        hide();
        return;
      }
      if (label !== shownLabel || keys.join("\n") !== shownKeys) {
        render(tip, label, keys);
        shownLabel = label;
        shownKeys = keys.join("\n");
        place(t);
      }
    }, 200);
  };

  const schedule = (el: HTMLElement) => {
    clearTimer();
    const slow = el.hasAttribute("data-tip-slow");
    // A slow target never takes over a tooltip that is up: it waits like a first hover.
    if (slow && shownFor) hide();
    const wait = showDelay(performance.now(), !!shownFor, lastHiddenAt, slow);
    if (wait === 0) show(el);
    else timer = win.setTimeout(() => show(el), wait);
  };

  const onOver = (e: PointerEvent) => {
    const t = e.target as Element | null;
    // A message body is a sandboxed frame: never a tooltip over (or for) its content.
    const el = (t && t.tagName !== "IFRAME" && typeof t.closest === "function" ? t.closest(SELECTOR) : null) as HTMLElement | null;
    const now = performance.now();
    const moved = e.clientX !== px || e.clientY !== py || now - movedAt < 50;
    if (moved && (e.clientX !== px || e.clientY !== py)) movedAt = now;
    px = e.clientX;
    py = e.clientY;
    if (el === current) return;
    current = el;
    awaitingMove = false;
    if (suppressed && suppressed !== el) suppressed = null;
    if (!el || e.buttons) {
      hide();
      return;
    }
    if (!moved) {
      // Content moved under a still pointer (a key, a scroll, a live update): not hover intent.
      hide();
      awaitingMove = true;
      return;
    }
    if (el === suppressed) return;
    schedule(el);
  };

  const onMove = (e: PointerEvent) => {
    if (e.clientX === px && e.clientY === py) return;
    px = e.clientX;
    py = e.clientY;
    movedAt = performance.now();
    if (!awaitingMove) return;
    awaitingMove = false;
    if (current && current !== suppressed && !e.buttons && !timer && shownFor !== current) schedule(current);
  };

  const onOut = (e: PointerEvent) => {
    const to = e.relatedTarget as Node | null;
    // Still inside the app document: pointerover on the new element decides.
    if (to && doc.contains(to) && (to as Element).tagName !== "IFRAME") return;
    // Left the window, or into a message frame (another document).
    current = null;
    suppressed = null;
    awaitingMove = false;
    hide();
  };

  // A key, press, wheel or scroll: hidden, and cold (the warm hand-off is for pointer moves
  // between targets, not for whatever lands under a parked pointer next).
  const dismiss = () => {
    if (current) suppressed = current;
    awaitingMove = false;
    hide();
    lastHiddenAt = -Infinity;
  };
  const onBlur = () => {
    current = null;
    hide();
  };

  showForImpl = (el) => {
    clearTimer();
    current = el;
    suppressed = null;
    awaitingMove = false;
    show(el);
  };

  const opts = { capture: true, passive: true } as const;
  doc.addEventListener("pointerover", onOver, opts);
  doc.addEventListener("pointerout", onOut, opts);
  doc.addEventListener("pointermove", onMove, opts);
  doc.addEventListener("pointerdown", dismiss, opts);
  doc.addEventListener("keydown", dismiss, opts);
  doc.addEventListener("wheel", dismiss, opts);
  doc.addEventListener("scroll", dismiss, opts);
  win.addEventListener("blur", onBlur);
  return () => {
    hide();
    showForImpl = null;
    doc.removeEventListener("pointerover", onOver, opts);
    doc.removeEventListener("pointerout", onOut, opts);
    doc.removeEventListener("pointermove", onMove, opts);
    doc.removeEventListener("pointerdown", dismiss, opts);
    doc.removeEventListener("keydown", dismiss, opts);
    doc.removeEventListener("wheel", dismiss, opts);
    doc.removeEventListener("scroll", dismiss, opts);
    win.removeEventListener("blur", onBlur);
    tip.remove();
  };
}
