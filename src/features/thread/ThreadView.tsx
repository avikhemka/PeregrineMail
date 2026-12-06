// READ-1..7 (+ ACT-6 mute): conversation view.

import { remindStore } from "../snooze/remindStore";
import { IconBell } from "../snooze/icons";
import { modeText, remindWhen } from "../snooze/remind";
import "../snooze/snooze.css";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { api, inTauri, type MessageView, type ThreadDetail, type Unsubscribe } from "../../lib/api";
import { accountColor, displayName } from "../../lib/format";
import { formatFull, formatRelative } from "../../lib/time";
import type { AccountLive } from "../../app/data";
import { IconBack, IconStar } from "../../app/icons";
import { useCommand } from "../../app/keyboard";
import { showToast } from "../../app/toasts";
import { keymap } from "../../lib/keys";
import { cachedFrameHeight, MailFrame } from "./MailFrame";
import { isFresh, loadImagesOnce, loadThread, missingBodies, onThreadChanges, peekThread, refreshImagePolicy, requestBodies, wantBodies } from "./threadCache";
import { loadSettings } from "../settings/store";
import { withThreadFlags } from "./threadFlags";
import { noteThreadSkeleton, StableTracker } from "./openTimings";
import "./thread.css";
import "./readingCommands";
import { AiSummary } from "../ai/AiSummary";
import { TranslateBar, TranslatedBody } from "../ai/TranslateBar";
import { describeUnsubscribe, readingApi } from "./readingApi";
import { Attachments, ConfirmDialog, IconMute, RemoteImages, TrustedImagesMark, UnsubscribeButton } from "./ReadingParts";
import { attachmentHome, conversationFiles, listedFiles, spaceAction, spaceTarget, stepFile } from "./attachmentCursor";
import { closePreview, openFile, preview, saveFileAs, saveFiles } from "./fileStore";
import { IconPaperclip } from "./FileIcon";
import type { FileRef } from "../../lib/api";
import { InviteCard } from "./InviteCard";
import { muteStore } from "./mute";
import { scheduleUnsubscribe } from "./unsubscribeUndo";
import { MessageReplyButtons, ReplyBar, ThreadActionBar } from "./ThreadActions";
import { useThreadFind } from "./FindBar";
import { expandedAfterUpdate, moveTarget, resolveCurrent, revealPlan, threadItems, toggleAllPlan, type MessageMove, type MsgRect } from "./messageNav";

const toast = (text: string, detail?: string, danger?: boolean) =>
  showToast({ text, detail, tone: danger ? "danger" : "neutral" });

async function openExternal(url: string) {
  if (!/^https?:/i.test(url)) throw new Error("not a web address");
  if (inTauri) {
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    await openUrl(url);
  } else window.open(url, "_blank", "noopener,noreferrer");
}

/** READ-6: do the unsubscribe (one-click: held for the undo window, P5; the others after
 *  their confirm dialog). */
export async function runUnsubscribe(m: MessageView, u: Unsubscribe, senderName: string): Promise<void> {
  if (u.method === "one-click") {
    scheduleUnsubscribe(m.id, senderName, (id) => readingApi.unsubscribeOneClick(id));
  } else if (u.method === "mailto") {
    const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const draft = await api.draftCreate({
      kind: "new",
      to: [{ name: null, email: u.target }],
      subject: u.subject || "unsubscribe",
      bodyHtml: u.body ? `<p>${esc(u.body)}</p>` : "<p>unsubscribe</p>",
    });
    // The shell opens the composer on this draft; nothing is sent until the user sends it.
    window.dispatchEvent(new CustomEvent("pg:open-draft", { detail: draft }));
  } else {
    await openExternal(u.target);
    toast("Opened the unsubscribe page", "Finish unsubscribing in your browser.");
  }
}

interface Props {
  threadId: string;
  backLabel: string;
  /** Threads after this one in the direction of travel (the first is pre-rendered hidden). */
  neighbours: (string | undefined)[];
  accounts: Map<string, AccountLive>;
  mine: Set<string>;
  now: Date;
  onBack: () => void;
  /** Thread-level flags of `threadId`'s projected row (overlay included): the header star and
   *  unread marks follow S / U / mark-read-on-open / Z / rollback at once. Unset: as fetched. */
  rowStarred?: boolean;
  rowUnread?: boolean;
  /** P1: `threadId` is on screen with its messages (after paint). Threads skipped past with
   *  J before they were shown never get it. */
  onShown?: (threadId: string) => void;
  /** Which of the conversation's keys are live (docs/reading-pane.md §5.4):
   *  - "full": every reading key (Single layout, or the reading pane's own region);
   *  - "preview": the reading pane beside a list that has the keyboard: every key except Space
   *    (page down / Quick Look) and O (expand / collapse), which belong to the list there; and
   *    none while the pane still holds the previous conversation (a key never acts on a stale one);
   *  - "none": a shell modal (Settings, palette, a picker…) owns the screen.
   *  Default "full". */
  keyScope?: "full" | "preview" | "none";
  /** Alias kept for older callers: false = "none". */
  keysActive?: boolean;
  /** The message R / Enter / F act on when it is not the latest: the one the message keys made
   *  current (its accent bar). Null: the latest. Reported while the conversation is shown. */
  onReplyTarget?: (threadId: string, messageId: string | null) => void;
}

function errText(e: unknown): string {
  if (e && typeof e === "object" && "message" in e) return String((e as { message: unknown }).message);
  return String(e);
}

/** Which messages start expanded: every unread one, and the last one. */
function initialExpanded(d: ThreadDetail): Set<string> {
  const s = new Set<string>();
  d.messages.forEach((m, i) => {
    if (m.unread || i === d.messages.length - 1) s.add(m.id);
  });
  return s;
}

/** The conversation on screen. B6: it changes only once the next one is ready, so J never
 *  flashes a skeleton or an empty column: a cached thread switches in the keypress render,
 *  an uncached one keeps the previous on screen until it lands. */
interface Shown {
  id: string;
  detail?: ThreadDetail;
  expanded: Set<string>;
  showAll: boolean;
  error: string | null;
  /** The message ⌥↑/⌥↓, O and ⇧O act on (messageNav.ts); null: resolved from the scroll position. */
  current: string | null;
  /** Message keys were used in this conversation: the current message shows its accent bar. */
  kbNav: boolean;
}
const shownFor = (id: string, d?: ThreadDetail): Shown => ({ id, detail: d, expanded: d ? initialExpanded(d) : new Set(), showAll: false, error: null, current: null, kbNav: false });

export function ThreadView({ threadId, backLabel, neighbours, accounts, mine, now, onBack, rowStarred, rowUnread, onShown, keyScope, keysActive: keysProp, onReplyTarget }: Props) {
  const scope = keyScope ?? (keysProp === false ? "none" : "full");
  const [shown, setShown] = useState<Shown>(() => shownFor(threadId, peekThread(threadId)));
  // A cached next thread replaces the old one in this very render (no effect round trip).
  let cur = shown;
  if (shown.id !== threadId) {
    const d = peekThread(threadId);
    if (d) {
      cur = shownFor(threadId, d);
      setShown(cur);
    }
  }
  const { id: tid, detail: fetched, expanded, showAll, error, current, kbNav } = cur;
  // Preview: inert while the previous conversation is still on screen (B6 hold).
  const keysActive = scope === "full" || (scope === "preview" && tid === threadId);
  /** Space and O: the list's keys while the pane only previews. */
  const fullKeys = keysActive && scope === "full";
  // What is drawn: the fetched detail with the row's thread-level flags (only once it is the
  // thread the row belongs to; the held previous one stays as fetched).
  const detail = useMemo(
    () => (fetched && tid === threadId ? withThreadFlags(fetched, { starred: rowStarred, unread: rowUnread }) : fetched),
    [fetched, tid, threadId, rowStarred, rowUnread],
  );
  const onShownRef = useRef(onShown);
  onShownRef.current = onShown;
  const hasDetail = !!fetched;
  useEffect(() => {
    if (hasDetail && tid === threadId) onShownRef.current?.(tid);
  }, [tid, threadId, hasDetail]);
  const setExpanded = useCallback((f: (prev: Set<string>) => Set<string>) => setShown((p) => ({ ...p, expanded: f(p.expanded) })), []);
  const setShowAll = (v: boolean) => setShown((p) => ({ ...p, showAll: v }));
  const [unsub, setUnsub] = useState<{ m: MessageView; u: Unsubscribe; name: string } | null>(null);
  const scroller = useRef<HTMLElement>(null);

  // A new conversation starts at the top.
  useLayoutEffect(() => {
    anchor.current = null;
    if (scroller.current) scroller.current.scrollTop = 0;
  }, [tid]);

  // ── Message keys (messageNav.ts): where a message moved to by key should sit ──
  const ANCHOR_MS = 3000;
  // `anchor` keeps that message's header at `offset` px from the top of the pane while the
  // layout settles (a divider opening, bodies loading at their final heights), until the owner
  // scrolls, clicks or presses another key, or 3 s pass. Writes scrollTop directly: instant,
  // never a smooth scroll (and so nothing to reduce for prefers-reduced-motion).
  const anchor = useRef<{ id: string; offset: number; until: number } | null>(null);
  const msgEl = (id: string) => scroller.current?.querySelector<HTMLElement>(`.tv-msgs:not(.tv-prerender) > li[data-mid="${CSS.escape(id)}"]`) ?? null;
  const holdAnchor = () => {
    const a = anchor.current;
    const el = scroller.current;
    if (!a || !el) return;
    if (performance.now() > a.until) {
      anchor.current = null;
      return;
    }
    const li = msgEl(a.id);
    if (!li) return;
    const d = li.getBoundingClientRect().top - el.getBoundingClientRect().top - a.offset;
    if (Math.abs(d) >= 1) el.scrollTop += d;
  };
  useLayoutEffect(() => {
    if (anchor.current) holdAnchor();
  });
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const drop = () => (anchor.current = null);
    // A key press drops it in the capture phase, before any command runs: a message key sets
    // a new one right after; Space, ⌘G, J… leave the scroll to themselves. Keys that never move
    // the view (Esc, modifiers alone, O / ⇧O, letters that act elsewhere) keep the place held,
    // or bodies still sizing above would push the current message out from under the reader.
    const dropOnKey = (e: KeyboardEvent) => {
      if (HOLDS_PLACE.has(e.key)) return;
      if (!e.metaKey && !e.ctrlKey && !e.altKey && e.key.length === 1 && !SCROLL_LETTERS.has(e.key)) return;
      drop();
    };
    window.addEventListener("keydown", dropOnKey, true);
    el.addEventListener("wheel", drop, { passive: true });
    el.addEventListener("touchstart", drop, { passive: true });
    el.addEventListener("pointerdown", drop);
    // Bodies above the anchored message that load or grow later (frames sizing to their mail)
    // would push it down: hold it in place on every size change of the column while anchored.
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => anchor.current && holdAnchor());
    const col = el.firstElementChild;
    if (ro && col) ro.observe(col);
    // A click into a message's body: MailFrame hands focus back to the frame's wrapper and says
    // so (no event from inside the sandboxed frame reaches us). Only that, not any focusin: a
    // focus restored by the find bar, the composer or the window must not move the current one.
    const picked = (e: Event) => pickRef.current(e.target);
    el.addEventListener("pg:frame-picked", picked);
    return () => {
      el.removeEventListener("pg:frame-picked", picked);
      ro?.disconnect();
      window.removeEventListener("keydown", dropOnKey, true);
      el.removeEventListener("wheel", drop);
      el.removeEventListener("touchstart", drop);
      el.removeEventListener("pointerdown", drop);
    };
  }, []);

  // Load (instant when pre-loaded) and follow live changes.
  useEffect(() => {
    let live = true;
    const apply = (d: ThreadDetail) => {
      if (!live) return;
      setShown((prev) => {
        if (prev.id !== threadId) return shownFor(threadId, d);
        // First load: the opening layout. Later (a sync delta, the mark-read after opening):
        // only messages new since the last detail open themselves (unread ones, and a new
        // latest), so O / ⇧O / a click that collapsed one is not undone by the next delta.
        if (!prev.detail) return { ...prev, detail: d, error: null, expanded: initialExpanded(d) };
        return { ...prev, detail: d, error: null, expanded: expandedAfterUpdate(prev.detail.messages, prev.expanded, d.messages) };
      });
    };
    const fail = (e: unknown) => {
      if (!live) return;
      setShown((prev) => (prev.id === threadId && prev.detail ? prev : { ...shownFor(threadId), error: errText(e) }));
    };
    loadThread(threadId).then(apply, fail);
    const un = onThreadChanges((tids) => {
      // mail:changed marked the cache stale before listeners run: revalidate when it named
      // this thread or one of its messages (the old detail stays on screen meanwhile).
      if (tids.includes(threadId) || !isFresh(threadId)) {
        loadThread(threadId).then(apply, () => {});
      }
    });
    return () => {
      live = false;
      un();
    };
  }, [threadId]);

  // B5: the cache fetches the expanded bodies with the thread; a message expanded after a lean
  // load is fetched now, and bodies the engine hasn't downloaded are asked for once
  // (mail:changed brings them).
  // A thread being shown asks again for bodies still missing (an earlier ask may have been
  // lost: offline, engine restart); later re-renders are deduplicated in the cache.
  const askedFor = useRef<string | null>(null);
  useEffect(() => {
    const detail = fetched;
    if (!detail) return;
    wantBodies(tid, expanded);
    if (missingBodies(detail, expanded).length) {
      loadThread(tid, { force: true }).then(
        (d) => setShown((p) => (p.id === tid ? { ...p, detail: d } : p)),
        () => {},
      );
    }
    const force = askedFor.current !== tid;
    askedFor.current = tid;
    requestBodies(
      detail.messages.filter((m) => m.bodyHtml === null && !m.bodyDeferred && expanded.has(m.id)).map((m) => m.id),
      { force },
    );
  }, [tid, fetched, expanded]);

  // Bench (dev builds): keydown -> every open body loaded at its final height.
  const tracker = useRef(new StableTracker());
  tracker.current.expect(tid, detail ? detail.messages.filter((m) => expanded.has(m.id) && m.bodyHtml !== null).map((m) => m.id) : []);
  // ⌘F: find in this conversation (FindBar.tsx). A body that loads joins an open search.
  const find = useThreadFind({ tid, detail, expanded, setExpanded, scroller, keysActive, blocked: !!unsub });
  const findLoaded = useRef(find.onBodyLoaded);
  findLoaded.current = find.onBodyLoaded;
  const onStable = useCallback((mid: string | undefined) => {
    tracker.current.loaded(mid);
    findLoaded.current();
  }, []);

  const acc = detail ? accounts.get(detail.accountId) : undefined;

  // ── READ-3 ──
  const reload = useCallback((d: ThreadDetail) => setShown((p) => (p.id === d.id ? { ...p, detail: d } : p)), []);
  const loadOnce = useCallback(
    async (ids: string[]) => {
      let d: ThreadDetail | undefined;
      for (const id of ids) d = await loadImagesOnce(tid, id);
      if (d) reload(d);
    },
    [tid, reload],
  );
  // "Always / Never for <sender>": every cached render may follow the old lists. A change
  // that can stop images loading drops cached renders that loaded them (`narrowed`); one that
  // only adds keeps them painting while refetched. Then re-render this thread and refresh
  // Settings' copy of the lists.
  const afterImageList = useCallback(async (narrowed: boolean) => {
    refreshImagePolicy({ narrowed });
    reload(await loadThread(tid));
    void loadSettings();
  }, [tid, reload]);
  const allowSender = useCallback(
    async (email: string, allow: boolean) => {
      await readingApi.imageAllowSender(email, allow);
      await afterImageList(!allow);
      toast(allow ? `Images from ${email} will always load` : `Images from ${email} are blocked again`);
    },
    [afterImageList],
  );
  const blockSender = useCallback(
    async (email: string, block: boolean) => {
      await readingApi.imageBlockSender(email, block);
      await afterImageList(block);
      toast(block ? `Images from ${email} will never load` : `Images from ${email} follow your settings again`);
    },
    [afterImageList],
  );
  // Palette: the newest message from someone else in this conversation.
  const otherSender = (() => {
    const ms = detail?.messages ?? [];
    for (let i = ms.length - 1; i >= 0; i--) {
      const e = ms[i].from[0]?.email;
      if (e && !mine.has(e.toLowerCase())) return e.toLowerCase();
    }
    return null;
  })();
  useCommand("thread.alwaysImages", () => {
    if (!otherSender) return false;
    allowSender(otherSender, true).catch((e) => toast("Couldn’t save", errText(e), true));
    return true;
  }, !!otherSender && !unsub && keysActive);
  useCommand("thread.neverImages", () => {
    if (!otherSender) return false;
    blockSender(otherSender, true).catch((e) => toast("Couldn’t save", errText(e), true));
    return true;
  }, !!otherSender && !unsub && keysActive);
  useCommand("thread.loadImages", () => {
    const ids = detail?.messages.filter((m) => m.hasRemoteContent && !m.remoteLoaded && expanded.has(m.id)).map((m) => m.id) ?? [];
    if (!ids.length) return false;
    loadOnce(ids).catch((e) => toast("Couldn’t load images", errText(e), true));
    return true;
  }, !!detail && !unsub && keysActive);

  // ── READ-6 ──
  const latestUnsub = detail ? [...detail.messages].reverse().find((m) => m.unsubscribe) : undefined;
  const askUnsub = (m: MessageView) => {
    const from = m.from[0];
    const name = from ? displayName(from) : "this sender";
    // P5: one-click needs no dialog: it is held for the undo window (Z / Undo drops it).
    // Email and web unsubscribes keep theirs (they open a composer or the browser).
    if (m.unsubscribe!.method === "one-click") void runUnsubscribe(m, m.unsubscribe!, name);
    else setUnsub({ m, u: m.unsubscribe!, name });
  };
  useCommand("thread.unsubscribe", () => {
    if (!latestUnsub) {
      toast("This conversation has no unsubscribe link", "The sender didn’t include a List-Unsubscribe header.");
      return true;
    }
    askUnsub(latestUnsub);
    return true;
  }, !!detail && !unsub && keysActive);

  // ── ACT-6: the shell runs thread.mute / thread.unmute over the open conversation ──
  const muted = useSyncExternalStore(muteStore.subscribe, () => (detail ? muteStore.isMuted(detail.accountId, tid) : false));

  // ── READ-4: the attachment cursor (docs/attachments.md §3.2) ──
  // One attachment is "the cursor": real keyboard focus on its chip. A goes there (again: the
  // next one), ← / → move while a chip has focus, Space previews the focused chip, else the
  // target chip (Space keycap) when it is on screen, else pages down.
  const convFiles = useMemo(() => conversationFiles(detail), [detail]);
  const fileById = useMemo(() => new Map(convFiles.map((c) => [c.file.id, c])), [convFiles]);
  const target = spaceTarget(detail, expanded, kbNav ? current : null);
  /** The chip with keyboard focus (DOM focus is the truth; this mirrors it for the keycap). */
  const [focusedFile, setFocusedFile] = useState<string | null>(null);
  const focusedChip = (): string | null => {
    const el = document.activeElement as HTMLElement | null;
    const id = el?.closest?.("[data-file-id]")?.getAttribute("data-file-id") ?? null;
    return id && scroller.current?.contains(el) && fileById.has(id) ? id : null;
  };
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const sync = () => setFocusedFile(focusedChip());
    const later = () => setTimeout(sync, 0);
    el.addEventListener("focusin", sync);
    el.addEventListener("focusout", later);
    return () => {
      el.removeEventListener("focusin", sync);
      el.removeEventListener("focusout", later);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileById]);
  const chipEl = (id: string) => scroller.current?.querySelector<HTMLElement>(`.tv-msgs:not(.tv-prerender) [data-file-id="${CSS.escape(id)}"]`) ?? null;
  const onScreen = (id: string): boolean => {
    const el = chipEl(id);
    const pane = scroller.current;
    if (!el || !pane) return false;
    const r = el.getBoundingClientRect();
    const b = pane.getBoundingClientRect();
    return r.height > 0 && r.top >= b.top - 1 && r.bottom <= b.bottom + 1;
  };
  /** Focus a chip: expands its message (and the divider) when needed, then scrolls it into view. */
  const pendingFocus = useRef<string | null>(null);
  const focusChip = (id: string) => {
    const cf = fileById.get(id);
    if (!cf) return;
    anchor.current = null;
    const el = chipEl(id);
    if (el) {
      el.focus({ preventScroll: true });
      el.scrollIntoView({ block: "nearest" });
      setFocusedFile(id);
      return;
    }
    pendingFocus.current = id;
    setShown((p) => (p.id !== tid ? p : { ...p, showAll: true, expanded: p.expanded.has(cf.messageId) ? p.expanded : new Set(p.expanded).add(cf.messageId) }));
  };
  useLayoutEffect(() => {
    const id = pendingFocus.current;
    if (!id) return;
    const el = chipEl(id);
    if (!el) return;
    pendingFocus.current = null;
    el.focus({ preventScroll: true });
    el.scrollIntoView({ block: "nearest" });
    setFocusedFile(id);
  });
  const nameOf = (key: string) => fileById.get(key)?.file.filename;
  const previewFile = (id: string) => {
    const i = convFiles.findIndex((c) => c.file.id === id);
    if (i < 0) return;
    void preview(convFiles.map((c) => ({ kind: "file" as const, id: c.file.id })), i, nameOf);
  };
  // The preview stepped (its own ← / →) or closed: the cursor follows it behind the panel.
  const focusRef = useRef(focusChip);
  focusRef.current = focusChip;
  useEffect(() => {
    let live = true;
    const offs: Promise<() => void>[] = [
      readingApi.onPreviewCurrent((e) => live && focusRef.current(e.key)),
      readingApi.onPreviewClosed((e) => live && focusRef.current(e.key)),
    ];
    return () => {
      live = false;
      offs.forEach((p) => void p.then((off) => off(), () => {}));
    };
  }, []);
  // Leaving the conversation closes its preview, and drops one still waiting on a download
  // (nothing pops up later). Keys from another conversation's panel are ignored (focusChip).
  useEffect(() => () => closePreview(), [tid]);
  // A program asks before it opens (§3.4): Cancel is the default.
  const [askOpen, setAskOpen] = useState<{ name: string; fileId: string; answer: (yes: boolean) => void } | null>(null);
  const open = (f: FileRef) => void openFile(f, (name) => new Promise<boolean>((answer) => setAskOpen({ name, fileId: f.id, answer })));
  /** The attachments ⌘S saves with no chip focused: the current message's, else the target's message's. */
  const messageFiles = (): FileRef[] => {
    const id = resolve();
    const m = detail?.messages.find((x) => x.id === id);
    const own = m && !m.draft ? listedFiles(m) : [];
    if (own.length) return own;
    const t = target ? fileById.get(target.id) : undefined;
    const tm = t ? detail?.messages.find((x) => x.id === t.messageId) : undefined;
    return tm ? listedFiles(tm) : [];
  };
  const attOn = !!detail && !unsub && !askOpen && keysActive;
  useCommand("attachment.focus", () => {
    const from = focusedChip();
    const next = from ? stepFile(convFiles, from, 1) : attachmentHome(detail, resolve());
    if (!next) return false;
    focusChip(next.file.id);
    return true;
  }, attOn && convFiles.length > 0);
  useCommand("attachment.next", () => {
    const from = focusedChip();
    const next = from ? stepFile(convFiles, from, 1) : null;
    if (!next) return false;
    focusChip(next.file.id);
    return true;
  }, attOn);
  useCommand("attachment.prev", () => {
    const from = focusedChip();
    const next = from ? stepFile(convFiles, from, -1) : null;
    if (!next) return false;
    focusChip(next.file.id);
    return true;
  }, attOn);
  useCommand("attachment.quicklook", () => {
    const act = spaceAction(focusedChip(), target?.id ?? null, !!target && onScreen(target.id));
    // Off screen (or none): Space falls through to thread.pageDown.
    if (act.kind === "page") return false;
    if (act.focus) focusChip(act.fileId);
    previewFile(act.fileId);
    return true;
  }, attOn && fullKeys);
  useCommand("attachment.save", () => {
    const f = focusedChip();
    const list = f ? [fileById.get(f)!.file] : messageFiles();
    if (!list.length) {
      toast("This message has no attachments");
      return true;
    }
    void saveFiles(list);
    return true;
  }, attOn);
  useCommand("attachment.saveAll", () => {
    if (!convFiles.length) {
      toast("This conversation has no attachments");
      return true;
    }
    void saveFiles(convFiles.map((c) => c.file));
    return true;
  }, attOn);
  useCommand("attachment.saveAs", () => {
    const id = focusedChip() ?? target?.id;
    const cf = id ? fileById.get(id) : undefined;
    if (!cf) return false;
    void saveFileAs(cf.file);
    return true;
  }, attOn && convFiles.length > 0);
  useCommand("attachment.open", () => {
    const id = focusedChip() ?? target?.id;
    const cf = id ? fileById.get(id) : undefined;
    if (!cf) return false;
    open(cf.file);
    return true;
  }, attOn && convFiles.length > 0);
  // Space with no attachment to preview pages down, and keeps paging while held (thread.pageDown
  // repeats). Scroll the conversation itself: after a keyboard open focus is on <body>, which
  // the browser's own Space scroll can't move. ⇧Space pages up.
  useCommand("thread.pageDown", () => {
    const el = scroller.current;
    if (!el || el.scrollHeight <= el.clientHeight) return false;
    el.scrollBy({ top: Math.max(40, el.clientHeight - 40) });
    return true;
  }, !!detail && !unsub && fullKeys);
  useCommand("thread.pageUp", () => {
    const el = scroller.current;
    if (!el || el.scrollHeight <= el.clientHeight) return false;
    el.scrollBy({ top: -Math.max(40, el.clientHeight - 40) });
    return true;
  }, !!detail && !unsub && fullKeys);
  const keycapFile = focusedFile && fileById.has(focusedFile) ? focusedFile : target?.id ?? null;
  const attachmentHandlers = {
    target: keycapFile,
    onPreview: (f: FileRef) => {
      focusChip(f.id);
      previewFile(f.id);
    },
    onOpen: open,
    // Focus goes back to the chip (as for Quick Look), so a following Space previews it
    // instead of pressing the Save button again.
    onSave: (f: FileRef) => {
      focusChip(f.id);
      void saveFiles([f]);
    },
    onSaveAs: (f: FileRef) => {
      focusChip(f.id);
      void saveFileAs(f);
    },
    onSaveAll: (fs: FileRef[]) => void saveFiles(fs),
  };

  // Collapse long runs of read messages into one "N earlier" divider.
  // The latest and the current message are never folded away (O collapsing either leaves it in place).
  const items = useMemo(() => {
    if (!detail) return [];
    const keep = new Set<string>();
    if (detail.messages.length) keep.add(detail.messages[detail.messages.length - 1].id);
    if (current) keep.add(current);
    return threadItems(detail.messages, expanded, showAll, keep);
  }, [detail, expanded, showAll, current]);

  // The newest real message: its buttons are exactly R / Enter / F (drafts get none).
  const latestMsg = detail ? [...detail.messages].reverse().find((m) => !m.draft) : undefined;
  const latestId = latestMsg?.id;

  const toggle = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  // ── Message keys: ⌥↓ / ⌥↑, ⌘↑ / ⌘↓, O, ⇧O (and ⌥-click on a header) ──
  // The current message lives in a ref too: a held ⌥↓ can repeat before React renders.
  const curRef = useRef<{ tid: string; id: string | null }>({ tid, id: null });
  if (curRef.current.tid !== tid) curRef.current = { tid, id: null };
  const setCurrent = (id: string | null, kb: boolean) => {
    const same = curRef.current.id === id;
    curRef.current = { tid, id };
    if (same && (!kb || kbNav)) return;
    setShown((p) => (p.id === tid ? { ...p, current: id, kbNav: p.kbNav || kb } : p));
  };
  /** Drawn messages' boxes relative to the pane (one layout read, no writes). */
  const measure = (): { rects: MsgRect[]; pane: { top: number; bottom: number }; atTop: boolean } | null => {
    const el = scroller.current;
    if (!el) return null;
    const box = el.getBoundingClientRect();
    const rects: MsgRect[] = [];
    for (const li of el.querySelectorAll<HTMLElement>(".tv-msgs:not(.tv-prerender) > li[data-mid]")) {
      const r = li.getBoundingClientRect();
      rects.push({ id: li.dataset.mid!, top: r.top - box.top, bottom: r.bottom - box.top });
    }
    return { rects, pane: { top: 0, bottom: box.height }, atTop: el.scrollTop <= 1 };
  };
  const lastId = detail?.messages[detail.messages.length - 1]?.id ?? null;
  const resolve = (g = measure()) => (g ? resolveCurrent({ current: curRef.current.id, ...g, latestId: lastId, expanded }) : curRef.current.id ?? lastId);
  /** Where `id`'s header is now, clamped into the pane (so it stays put through a re-layout). */
  const offsetOf = (id: string, g = measure()) => {
    const r = g?.rects.find((x) => x.id === id);
    return r ? Math.min(Math.max(0, r.top), g!.pane.bottom - 40) : 0;
  };
  const moveMessage = (move: MessageMove): boolean => {
    if (!detail) return false;
    // Moving to another message drops the attachment cursor.
    const chip = (document.activeElement as HTMLElement | null)?.closest?.("[data-file-id]") as HTMLElement | null;
    if (chip && scroller.current?.contains(chip)) chip.blur();
    const ids = detail.messages.map((m) => m.id);
    const from = move === "first" || move === "last" ? null : resolve();
    const target = moveTarget(ids, from, move);
    find.cancelSettle();
    if (!target) {
      // An end: nothing to move to (no wrap, no toast), but the bar shows where the keys are,
      // so the first ⌥↓ on a conversation that opens at its latest is not a silent no-op.
      if (from) setCurrent(from, true);
      return true;
    }
    const plan = revealPlan(target, expanded, items, move === "next" || move === "prev");
    curRef.current = { tid, id: target };
    if (target === ids[0] && scroller.current) {
      // The first message: the top of the conversation, subject and all (⌘↑ is the Mac's top
      // of a document). Nothing above it can grow, so no anchor is needed.
      anchor.current = null;
      scroller.current.scrollTop = 0;
    } else anchor.current = { id: target, offset: 0, until: performance.now() + ANCHOR_MS };
    setShown((p) => {
      if (p.id !== tid) return p;
      const next = plan.expand && !p.expanded.has(target) ? new Set(p.expanded).add(target) : p.expanded;
      return { ...p, current: target, kbNav: true, showAll: p.showAll || plan.showAll, expanded: next };
    });
    return true;
  };
  const toggleCurrent = (): boolean => {
    const g = measure();
    const id = resolve(g);
    if (!id) return false;
    find.cancelSettle();
    curRef.current = { tid, id };
    anchor.current = { id, offset: offsetOf(id, g), until: performance.now() + ANCHOR_MS };
    setShown((p) => {
      if (p.id !== tid) return p;
      const next = new Set(p.expanded);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return { ...p, current: id, kbNav: true, expanded: next };
    });
    return true;
  };
  /** ⇧O, or ⌥-click on `clicked`'s header: everything open, or back to the opening layout. The
   *  message in hand keeps its place on screen. */
  const toggleAll = (clicked?: string): boolean => {
    if (!detail) return false;
    const g = measure();
    const id = clicked ?? resolve(g);
    const plan = toggleAllPlan(detail.messages.map((m) => m.id), expanded, initialExpanded(detail));
    find.cancelSettle();
    if (id) {
      curRef.current = { tid, id };
      anchor.current = { id, offset: offsetOf(id, g), until: performance.now() + ANCHOR_MS };
    }
    setShown((p) => (p.id === tid ? { ...p, ...plan, current: id ?? p.current, kbNav: p.kbNav || !clicked } : p));
    return true;
  };
  const navOn = !!detail && !unsub && keysActive;
  useCommand("thread.nextMessage", () => moveMessage("next"), navOn);
  useCommand("thread.prevMessage", () => moveMessage("prev"), navOn);
  useCommand("thread.firstMessage", () => moveMessage("first"), navOn);
  useCommand("thread.lastMessage", () => moveMessage("last"), navOn);
  useCommand("thread.toggleMessage", toggleCurrent, navOn && fullKeys);
  useCommand("thread.toggleAll", () => toggleAll(), navOn);
  /** A click, or focus handed back from a click into a message's frame (MailFrame
   *  installFrameFocus: no event from inside the frame reaches us), makes that message current. */
  const pickFrom = (t: EventTarget | null) => {
    const li = (t as Element | null)?.closest?.("li[data-mid]") as HTMLElement | null;
    if (li && !li.closest(".tv-prerender") && li.dataset.mid) setCurrent(li.dataset.mid, false);
  };
  const pickRef = useRef(pickFrom);
  pickRef.current = pickFrom;

  // R / Enter / F (and the keycaps on the reply buttons) follow the current message once the
  // message keys have marked one; drafts are never replied to. Else the latest.
  const kbMsg = kbNav && current ? detail?.messages.find((m) => m.id === current && !m.draft) : undefined;
  const replyId = kbMsg?.id ?? latestId;
  const replyOverride = kbMsg && kbMsg.id !== latestId ? kbMsg.id : null;
  const onReplyTargetRef = useRef(onReplyTarget);
  onReplyTargetRef.current = onReplyTarget;
  useLayoutEffect(() => {
    onReplyTargetRef.current?.(tid, replyOverride);
  }, [tid, replyOverride]);
  const allOpen = !!detail && detail.messages.every((m) => expanded.has(m.id));

  return (
    <article
      className="tv scroll"
      aria-label={detail?.subject ?? "Conversation"}
      data-thread-id={tid}
      data-key-scope={scope}
      ref={scroller}
      // On click, not press: a current message can change which rows are drawn, and moving the
      // row under the pointer between press and release would lose the click.
      onClickCapture={(e) => pickFrom(e.target)}
    >
      <div className="tv-col">
        <div className="tv-top">
          <button className="tv-back" onClick={onBack} data-tip="Back to the list" data-cmd="nav.back">
            <IconBack size={14} />
            <span>{backLabel}</span>
            <kbd>Esc</kbd>
          </button>
          <span className="tv-top-end">
            {detail && <ThreadActionBar starred={detail.messages.some((m) => m.starred)} />}
            {/* Beside the list (preview) J / K move the list cursor: the list says that itself. */}
            {scope !== "preview" && (
              <span className="tv-nav-hint" data-tip="Next / previous conversation">
                <kbd>J</kbd>
                <kbd>K</kbd>
              </span>
            )}
          </span>
        </div>

        {find.bar}

        {error && !detail ? (
          <div className="tv-state">
            <p className="tv-state-title">Couldn’t open this conversation.</p>
            <p className="tv-state-body">{error}</p>
          </div>
        ) : !detail ? (
          <ThreadSkeleton />
        ) : (
          <>
            <header className="tv-head">
              <h1 className="tv-subject selectable">{detail.subject || "(no subject)"}</h1>
              <div className="tv-meta">
                {acc && (
                  <span className="acc-chip" data-tip={`In ${acc.email}`}>
                    <span className="acc-dot" style={{ ["--acc" as string]: accountColor(acc.color) }} />
                    {acc.email}
                  </span>
                )}
                <span>{detail.messages.length === 1 ? "1 message" : `${detail.messages.length} messages`}</span>
                <ThreadReminder threadId={detail.id} />
                {detail.messages.some((m) => m.starred) && (
                  <span className="tv-starred" data-tip="Starred">
                    <IconStar size={13} filled />
                  </span>
                )}
                {latestUnsub && <UnsubscribeButton u={latestUnsub.unsubscribe!} onClick={() => askUnsub(latestUnsub)} />}
                {muted ? (
                  <button
                    className="tv-meta-btn tv-meta-btn--on"
                    onClick={() => keymap.run("thread.unmute")}
                    data-tip="Muted: later replies skip the inbox and never notify. Click or press to unmute"
                    data-cmd="thread.mute"
                    aria-pressed="true"
                  >
                    <IconMute size={13} />
                    <span>Muted</span>
                  </button>
                ) : (
                  <button className="tv-meta-btn" onClick={() => keymap.run("thread.mute")} data-tip="Mute: later replies skip the inbox and never notify" data-cmd="thread.mute">
                    <IconMute size={13} />
                    <span>Mute</span>
                  </button>
                )}
              </div>
            </header>

            <AiSummary key={tid} threadId={tid} detail={detail} keysActive={keysActive} />
            <TranslateBar key={`tr-${tid}`} threadId={tid} detail={detail} keysActive={keysActive} />

            <ol className="tv-msgs">
              {items.map((it) =>
                it.kind === "more" ? (
                  <li key="more" className="tv-more">
                    {/* A click draws the hidden messages' headers, still collapsed (⇧O expands
                        every body: a different action, so no keycap here). The tooltip sits above
                        the divider so it never covers the header the pointer is heading for. */}
                    <button onClick={() => setShowAll(true)} aria-label={`Show ${it.count} earlier messages`} data-tip="Show the hidden messages" data-tip-place="above">
                      <span className="tv-more-line" />
                      <span className="tv-more-label">{it.count} earlier messages</span>
                      <span className="tv-more-line" />
                    </button>
                  </li>
                ) : (
                  <Message
                    key={it.m.id}
                    m={it.m}
                    open={expanded.has(it.m.id)}
                    onToggle={(all) => (all ? toggleAll(it.m.id) : toggle(it.m.id))}
                    current={kbNav && current === it.m.id}
                    allOpen={allOpen}
                    mine={mine}
                    now={now}
                    onLoadOnce={() => loadOnce([it.m.id])}
                    onAllowSender={allowSender}
                    onBlockSender={blockSender}
                    onStable={onStable}
                    threadId={tid}
                    latest={it.m.id === replyId}
                    attachments={attachmentHandlers}
                  />
                ),
              )}
            </ol>
            {latestMsg && <ReplyBar m={latestMsg} threadId={tid} mine={mine} target={replyId === latestId} preview={scope === "preview"} />}
            {/* B6: lay out the next conversation's open bodies hidden, so J lands at final heights. */}
            <Prerender id={neighbours[0]} after={tid} />
          </>
        )}
      </div>
      {unsub && (
        <ConfirmDialog
          {...(() => {
            const d = describeUnsubscribe(unsub.u);
            return { title: `${d.title} from ${unsub.name}?`, detail: d.detail, confirm: d.confirm };
          })()}
          busyLabel={unsub.u.method === "one-click" ? "Unsubscribing…" : "Opening…"}
          onConfirm={() => runUnsubscribe(unsub.m, unsub.u, unsub.name)}
          onClose={() => setUnsub(null)}
        />
      )}
      {askOpen && (
        <ConfirmDialog
          title={`Open “${askOpen.name}”?`}
          detail="This file is a program and can make changes on your Mac. Only open it if you trust the sender."
          confirm="Open anyway"
          busyLabel="Opening…"
          safeDefault
          onConfirm={async () => askOpen.answer(true)}
          onClose={() => {
            askOpen.answer(false);
            setAskOpen(null);
            // Back to the chip the question was about (the dialog had focus).
            const id = askOpen.fileId;
            requestAnimationFrame(() => focusRef.current(id));
          }}
        />
      )}
    </article>
  );
}

function people(ps: { name: string | null; email: string }[], mine: Set<string>): string {
  return ps.map((p) => (mine.has(p.email.toLowerCase()) ? "me" : displayName(p))).join(", ");
}

function Message({
  m,
  open,
  onToggle,
  current,
  mine,
  now,
  onLoadOnce,
  onAllowSender,
  onBlockSender,
  onStable,
  threadId,
  latest,
  allOpen,
  attachments,
}: {
  m: MessageView;
  open: boolean;
  /** `all`: ⌥-click, every message (like a Finder disclosure triangle). */
  onToggle: (all: boolean) => void;
  /** The message keys act on (shown once they have been used in this conversation). */
  current?: boolean;
  mine: Set<string>;
  now: Date;
  onLoadOnce: () => Promise<unknown>;
  onAllowSender: (email: string, allow: boolean) => Promise<unknown>;
  onBlockSender: (email: string, block: boolean) => Promise<unknown>;
  onStable?: (messageId: string | undefined) => void;
  threadId: string;
  /** R / Enter / F act on this message: its reply buttons show those keys. */
  latest: boolean;
  /** Every message in the conversation is expanded (what ⌥-click does next). */
  allOpen?: boolean;
  attachments: Omit<React.ComponentProps<typeof Attachments>, "files">;
}) {
  const from = m.from[0];
  const sender = from && !mine.has(from.email.toLowerCase()) ? from.email.toLowerCase() : null;
  const cidFiles = useMemo(() => {
    const out: Record<string, string> = {};
    for (const f of m.files) if (f.contentId) out[f.contentId] = f.id;
    return out;
  }, [m.files]);
  const files = useMemo(() => listedFiles(m), [m]);
  const fromName = from ? (mine.has(from.email.toLowerCase()) ? "me" : displayName(from)) : "(unknown sender)";
  if (!open) {
    return (
      <li className={`msg msg--collapsed${m.unread ? " msg--unread" : ""}${current ? " msg--current" : ""}`} data-mid={m.id}>
        {/* O acts on the current message only: the keycap shows on that one alone. */}
        <button className="msg-collapsed" onClick={(e) => onToggle(e.altKey)} data-tip={"Expand message\n⌥-click expands all"} data-cmd={current ? "thread.toggleMessage" : undefined} data-tip-slow="">
          <span className="msg-from">{fromName}</span>
          <span className="msg-snippet">{m.draft ? "Draft · " : ""}{m.snippet}</span>
          {files.length > 0 && (
            <span className="msg-clip" data-tip={files.map((f) => f.filename).join("\n")} aria-label={files.length === 1 ? "1 attachment" : `${files.length} attachments`}>
              <IconPaperclip size={12} />
              {files.length > 1 && <span>{files.length}</span>}
            </span>
          )}
          <time className="msg-date" data-tip={formatFull(m.date)} data-tip-slow="">{formatRelative(m.date, now)}</time>
        </button>
      </li>
    );
  }
  return (
    <li className={`msg msg--open${m.unread ? " msg--unread" : ""}${current ? " msg--current" : ""}`} data-mid={m.id}>
      <div
        className="msg-head"
        onClick={(e) => onToggle(e.altKey)}
        data-tip={allOpen ? "Collapse message\n⌥-click collapses all" : "Collapse message\n⌥-click expands all"}
        data-cmd={current ? "thread.toggleMessage" : undefined}
        data-tip-slow=""
      >
        <div className="msg-head-main">
          <div className="msg-from-line">
            <span className="msg-from">{fromName}</span>
            {from && !mine.has(from.email.toLowerCase()) && <span className="msg-addr selectable">{from.email}</span>}
            {m.draft && <span className="msg-badge">Draft</span>}
            {m.draft && (
              // CMP-7: resume this draft in the composer (the shell handles pg:resume-draft).
              <button
                className="btn msg-edit-draft"
                data-tip="Continue this draft in the composer"
                onClick={(e) => {
                  e.stopPropagation();
                  window.dispatchEvent(new CustomEvent("pg:resume-draft", { detail: m.id }));
                }}
              >
                Edit draft
              </button>
            )}
          </div>
          <div className="msg-to-line">
            {m.to.length > 0 && <span>to {people(m.to, mine)}</span>}
            {m.cc.length > 0 && <span> · cc {people(m.cc, mine)}</span>}
          </div>
        </div>
        <TrustedImagesMark m={m} sender={sender} onBlockSender={(block) => onBlockSender(from!.email, block)} />
        <time className="msg-date" data-tip={formatFull(m.date)} data-tip-slow="">{formatFull(m.date)}</time>
        {!m.draft && <MessageReplyButtons m={m} threadId={threadId} latest={latest} mine={mine} />}
      </div>

      <RemoteImages
        m={m}
        sender={sender}
        onLoadOnce={onLoadOnce}
        onAllowSender={(allow) => onAllowSender(from!.email, allow)}
        onBlockSender={(block) => onBlockSender(from!.email, block)}
      />

      {m.invite && (
        <InviteCard
          inv={m.invite}
          onOpenLink={(url) => void openExternal(url).catch((e) => toast("Couldn’t open the link", errText(e), true))}
        />
      )}

      <div className="msg-body">
        {m.bodyHtml === null && m.bodyDeferred ? (
          // Downloaded; fetched with this expand in a few ms: hold its last height, no skeleton.
          <div className="body-pending" style={{ height: cachedFrameHeight(m.id) ?? 80 }} aria-busy="true" />
        ) : m.bodyHtml === null ? (
          <div className="body-skeleton" aria-label="Downloading message" aria-busy="true">
            <span className="skel" style={{ width: "92%" }} />
            <span className="skel" style={{ width: "84%" }} />
            <span className="skel" style={{ width: "88%" }} />
            <span className="skel" style={{ width: "40%" }} />
            <span className="body-skeleton-note">Downloading message…</span>
          </div>
        ) : (
          <TranslatedBody threadId={threadId} messageId={m.id} onStable={onStable}>
            <MailFrame html={m.bodyHtml} title={`Message from ${fromName}`} cidFiles={cidFiles} messageId={m.id} onStable={onStable} />
          </TranslatedBody>
        )}
      </div>

      {files.length > 0 && !m.draft && <Attachments files={files} {...attachments} />}
    </li>
  );
}

/** B6: the next conversation's expanded bodies in hidden, measure-only frames (no images,
 *  no listeners) to fill the height cache. Small threads only: a hidden parse of a long
 *  body would cost the main thread more than the jump it saves. */
const PRERENDER_MAX_BYTES = 200_000;
/** Without requestIdleCallback (WebKit, i.e. the app) there is no idle signal: wait for a
 *  quiet spell with no key pressed, and only for small bodies, so the hidden parse can't land
 *  on the next J. Not yet measured in WKWebView. */
const PRERENDER_QUIET_MS = 400;
const PRERENDER_MAX_BYTES_NO_IDLE = 50_000;
function Prerender({ id, after }: { id: string | undefined; after: string }) {
  const [d, setD] = useState<ThreadDetail | undefined>(() => (id ? peekThread(id) : undefined));
  const [ready, setReady] = useState(false);
  useEffect(() => {
    setReady(false);
    if (!id) {
      setD(undefined);
      return;
    }
    let live = true;
    setD(peekThread(id));
    loadThread(id).then((x) => live && setD(x), () => {});
    // After the current conversation has painted and the main thread is idle (WebKit has no
    // requestIdleCallback: a short delay instead; J before it fires cancels it).
    const w = window as Window & { requestIdleCallback?: (f: () => void) => number; cancelIdleCallback?: (h: number) => void };
    const go = () => live && setReady(true);
    const idle = w.requestIdleCallback ? w.requestIdleCallback(go) : undefined;
    let late: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      if (late !== undefined) clearTimeout(late);
      late = setTimeout(go, PRERENDER_QUIET_MS);
    };
    if (idle === undefined) {
      arm();
      window.addEventListener("keydown", arm, true);
    }
    return () => {
      live = false;
      if (idle !== undefined) w.cancelIdleCallback?.(idle);
      if (late !== undefined) clearTimeout(late);
      window.removeEventListener("keydown", arm, true);
    };
  }, [id, after]);
  if (!ready || !d || d.id === after) return null;
  const open = initialExpanded(d);
  const frames = d.messages.filter((m) => open.has(m.id) && m.bodyHtml !== null && cachedFrameHeight(m.id) === undefined);
  const cap = "requestIdleCallback" in window ? PRERENDER_MAX_BYTES : PRERENDER_MAX_BYTES_NO_IDLE;
  if (!frames.length || frames.reduce((n, m) => n + (m.bodyHtml?.length ?? 0), 0) > cap) return null;
  return (
    <ol className="tv-msgs tv-prerender" aria-hidden="true">
      {frames.map((m) => (
        <li key={m.id} className="msg msg--open">
          <div className="msg-body">
            <MailFrame html={m.bodyHtml!} title="" messageId={m.id} measureOnly />
          </div>
        </li>
      ))}
    </ol>
  );
}

function ThreadSkeleton() {
  useEffect(noteThreadSkeleton, []);
  return (
    <div className="tv-skeleton" aria-busy="true" aria-label="Loading conversation">
      <span className="skel skel--title" />
      <span className="skel" style={{ width: 180 }} />
      <div style={{ height: 32 }} />
      <span className="skel" style={{ width: "70%" }} />
      <span className="skel" style={{ width: "90%" }} />
      <span className="skel" style={{ width: "80%" }} />
    </div>
  );
}

/** E2: "Reminder Mon 7 Dec, 09:00 · if no reply" on a conversation with an active reminder (H edits it). */
function ThreadReminder({ threadId }: { threadId: string }) {
  const f = useSyncExternalStore(remindStore.subscribe, () => remindStore.get(threadId));
  if (!f) return null;
  return (
    <span className="tv-remind" data-tip="Change or remove the reminder" data-cmd="snooze.open">
      <IconBell /> Reminder {remindWhen(f.due)} · {modeText(f.ifNoReply)}
    </span>
  );
}

/** Keys that never scroll a conversation: pressing them keeps the held place (see dropOnKey). */
const HOLDS_PLACE = new Set(["Escape", "Shift", "Meta", "Control", "Alt", "CapsLock", "Fn", "Tab"]);
/** Single letters that do move the view (Space pages; J/K/N/P change conversation or message). */
const SCROLL_LETTERS = new Set([" ", "j", "k", "J", "K", "n", "p", "N", "P"]);
