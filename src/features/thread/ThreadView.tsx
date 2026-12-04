// READ-1..7 (+ ACT-6 mute): conversation view.

import { remindStore } from "../snooze/remindStore";
import { IconBell } from "../snooze/icons";
import { modeText, shortWhen } from "../snooze/remind";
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
import { Attachments, ConfirmDialog, IconMute, listedFiles, RemoteImages, TrustedImagesMark, UnsubscribeButton } from "./ReadingParts";
import { InviteCard } from "./InviteCard";
import { muteStore } from "./mute";
import { scheduleUnsubscribe } from "./unsubscribeUndo";
import { MessageReplyButtons, ReplyBar, ThreadActionBar } from "./ThreadActions";
import { useThreadFind } from "./FindBar";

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
  /** False while a shell modal (Settings, palette, a picker…) owns the screen: the reading keys
   *  (⇧U, ⇧I, Space, ⇧S…) must not act on the conversation hidden under it. Default true. */
  keysActive?: boolean;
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
}
const shownFor = (id: string, d?: ThreadDetail): Shown => ({ id, detail: d, expanded: d ? initialExpanded(d) : new Set(), showAll: false, error: null });

export function ThreadView({ threadId, backLabel, neighbours, accounts, mine, now, onBack, rowStarred, rowUnread, onShown, keysActive = true }: Props) {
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
  const { id: tid, detail: fetched, expanded, showAll, error } = cur;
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
    if (scroller.current) scroller.current.scrollTop = 0;
  }, [tid]);

  // Load (instant when pre-loaded) and follow live changes.
  useEffect(() => {
    let live = true;
    const apply = (d: ThreadDetail) => {
      if (!live) return;
      setShown((prev) => {
        if (prev.id !== threadId) return shownFor(threadId, d);
        // Newly arrived unread messages open themselves.
        const next = prev.expanded.size === 0 ? initialExpanded(d) : new Set(prev.expanded);
        for (const m of d.messages) if (m.unread && !prev.expanded.has(m.id)) next.add(m.id);
        if (d.messages.length) next.add(d.messages[d.messages.length - 1].id);
        return { ...prev, detail: d, error: null, expanded: next };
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

  // ── READ-4: Space = Quick Look (focused attachment, else the newest one) ──
  useCommand("attachment.quicklook", () => {
    const focused = (document.activeElement as HTMLElement | null)?.closest?.("[data-file-id]")?.getAttribute("data-file-id");
    let fileId = focused ?? undefined;
    if (!fileId && detail) {
      for (const m of [...detail.messages].reverse()) {
        const f = expanded.has(m.id) ? listedFiles(m)[0] : undefined;
        if (f) {
          fileId = f.id;
          break;
        }
      }
    }
    // No attachment: Space falls through to thread.pageDown.
    if (!fileId) return false;
    readingApi.fileQuicklook(fileId).catch((e) => toast("Couldn’t preview the attachment", errText(e), true));
    return true;
  }, !!detail && !unsub && keysActive);
  // Space with no attachment pages down, and keeps paging while held (thread.pageDown repeats).
  // Scroll the conversation itself: after a keyboard open focus is on <body>, which the
  // browser's own Space scroll can't move.
  useCommand("thread.pageDown", () => {
    const el = scroller.current;
    if (!el || el.scrollHeight <= el.clientHeight) return false;
    el.scrollBy({ top: Math.max(40, el.clientHeight - 40) });
    return true;
  }, !!detail && !unsub && keysActive);

  // Collapse long runs of read messages into one "N earlier" divider.
  const items = useMemo(() => {
    if (!detail) return [];
    type Item = { kind: "msg"; m: MessageView; i: number } | { kind: "more"; count: number };
    const out: Item[] = [];
    const ms = detail.messages;
    let run: { m: MessageView; i: number }[] = [];
    const flush = () => {
      if (!showAll && run.length >= 3) {
        out.push({ kind: "msg", ...run[0] });
        out.push({ kind: "more", count: run.length - 1 });
      } else run.forEach((r) => out.push({ kind: "msg", ...r }));
      run = [];
    };
    ms.forEach((m, i) => {
      if (expanded.has(m.id)) {
        flush();
        out.push({ kind: "msg", m, i });
      } else run.push({ m, i });
    });
    flush();
    return out;
  }, [detail, expanded, showAll]);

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

  return (
    <article className="tv scroll" aria-label={detail?.subject ?? "Conversation"} data-thread-id={tid} ref={scroller}>
      <div className="tv-col">
        <div className="tv-top">
          <button className="tv-back" onClick={onBack} title="Back to the list (Esc)">
            <IconBack size={14} />
            <span>{backLabel}</span>
            <kbd>Esc</kbd>
          </button>
          <span className="tv-top-end">
            {detail && <ThreadActionBar starred={detail.messages.some((m) => m.starred)} />}
            <span className="tv-nav-hint" title="Next / previous conversation">
              <kbd>J</kbd>
              <kbd>K</kbd>
            </span>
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
                  <span className="acc-chip" title={`In ${acc.email}`}>
                    <span className="acc-dot" style={{ ["--acc" as string]: accountColor(acc.color) }} />
                    {acc.email}
                  </span>
                )}
                <span>{detail.messages.length === 1 ? "1 message" : `${detail.messages.length} messages`}</span>
                <ThreadReminder threadId={detail.id} />
                {detail.messages.some((m) => m.starred) && (
                  <span className="tv-starred" title="Starred">
                    <IconStar size={13} filled />
                  </span>
                )}
                {latestUnsub && <UnsubscribeButton u={latestUnsub.unsubscribe!} onClick={() => askUnsub(latestUnsub)} />}
                {muted ? (
                  <button
                    className="tv-meta-btn tv-meta-btn--on"
                    onClick={() => keymap.run("thread.unmute")}
                    title="Muted: later replies skip the inbox and never notify. Click (or M) to unmute."
                    aria-pressed="true"
                  >
                    <IconMute size={13} />
                    <span>Muted</span>
                  </button>
                ) : (
                  <button className="tv-meta-btn" onClick={() => keymap.run("thread.mute")} title="Mute: later replies skip the inbox and never notify (M)">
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
                    {/* No title: the label says it, and a tooltip floated over the message below. */}
                    <button onClick={() => setShowAll(true)} aria-label={`Show ${it.count} earlier messages`}>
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
                    onToggle={() => toggle(it.m.id)}
                    mine={mine}
                    now={now}
                    onLoadOnce={() => loadOnce([it.m.id])}
                    onAllowSender={allowSender}
                    onBlockSender={blockSender}
                    onStable={onStable}
                    threadId={tid}
                    latest={it.m.id === latestId}
                  />
                ),
              )}
            </ol>
            {latestMsg && <ReplyBar m={latestMsg} threadId={tid} mine={mine} />}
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
  mine,
  now,
  onLoadOnce,
  onAllowSender,
  onBlockSender,
  onStable,
  threadId,
  latest,
}: {
  m: MessageView;
  open: boolean;
  onToggle: () => void;
  mine: Set<string>;
  now: Date;
  onLoadOnce: () => Promise<unknown>;
  onAllowSender: (email: string, allow: boolean) => Promise<unknown>;
  onBlockSender: (email: string, block: boolean) => Promise<unknown>;
  onStable?: (messageId: string | undefined) => void;
  threadId: string;
  latest: boolean;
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
      <li className={`msg msg--collapsed${m.unread ? " msg--unread" : ""}`} data-mid={m.id}>
        <button className="msg-collapsed" onClick={onToggle} title="Expand message">
          <span className="msg-from">{fromName}</span>
          <span className="msg-snippet">{m.draft ? "Draft · " : ""}{m.snippet}</span>
          <time className="msg-date" title={formatFull(m.date)}>{formatRelative(m.date, now)}</time>
        </button>
      </li>
    );
  }
  return (
    <li className={`msg msg--open${m.unread ? " msg--unread" : ""}`} data-mid={m.id}>
      <div className="msg-head" onClick={onToggle} title="Collapse message">
        <div className="msg-head-main">
          <div className="msg-from-line">
            <span className="msg-from">{fromName}</span>
            {from && !mine.has(from.email.toLowerCase()) && <span className="msg-addr selectable">{from.email}</span>}
            {m.draft && <span className="msg-badge">Draft</span>}
            {m.draft && (
              // CMP-7: resume this draft in the composer (the shell handles pg:resume-draft).
              <button
                className="btn msg-edit-draft"
                title="Continue this draft in the composer"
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
        <time className="msg-date" title={formatFull(m.date)}>{formatFull(m.date)}</time>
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

      {files.length > 0 && <Attachments files={files} onToast={toast} />}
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
    <span className="tv-remind" title="H changes or removes it">
      <IconBell /> Reminder {shortWhen(f.due)} · {modeText(f.cancelOnReply)}
    </span>
  );
}
