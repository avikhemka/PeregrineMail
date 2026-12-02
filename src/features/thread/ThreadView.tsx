// READ-1..7 (+ ACT-6 mute): conversation view.

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { api, inTauri, type MessageView, type ThreadDetail, type Unsubscribe } from "../../lib/api";
import { accountColor, displayName } from "../../lib/format";
import { formatFull, formatRelative } from "../../lib/time";
import type { AccountLive } from "../../app/data";
import { IconBack, IconStar } from "../../app/icons";
import { useCommand } from "../../app/keyboard";
import { showToast } from "../../app/toasts";
import { keymap } from "../../lib/keys";
import { MailFrame } from "./MailFrame";
import { invalidateAllThreads, loadImagesOnce, loadThread, onThreadChanges, peekThread, prefetchThread } from "./threadCache";
import "./thread.css";
import "./readingCommands";
import { AiSummary } from "../ai/AiSummary";
import { describeUnsubscribe, readingApi } from "./readingApi";
import { Attachments, ConfirmDialog, IconMute, listedFiles, RemoteImages, UnsubscribeButton } from "./ReadingParts";
import { InviteCard } from "./InviteCard";
import { muteStore } from "./mute";
import { scheduleUnsubscribe } from "./unsubscribeUndo";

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
  neighbours: (string | undefined)[];
  accounts: Map<string, AccountLive>;
  mine: Set<string>;
  now: Date;
  onBack: () => void;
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

export function ThreadView({ threadId, backLabel, neighbours, accounts, mine, now, onBack }: Props) {
  const [detail, setDetail] = useState<ThreadDetail | undefined>(() => peekThread(threadId));
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(() => {
    const d = peekThread(threadId);
    return d ? initialExpanded(d) : new Set();
  });
  const [showAll, setShowAll] = useState(false);
  const requested = useRef(new Set<string>());
  const [unsub, setUnsub] = useState<{ m: MessageView; u: Unsubscribe; name: string } | null>(null);

  // Load (instant when pre-loaded) and follow live changes.
  useEffect(() => {
    let live = true;
    const apply = (d: ThreadDetail) => {
      if (!live) return;
      setDetail(d);
      setError(null);
      setExpanded((prev) => {
        if (prev.size === 0) return initialExpanded(d);
        // Newly arrived unread messages open themselves.
        const next = new Set(prev);
        for (const m of d.messages) if (m.unread && !prev.has(m.id)) next.add(m.id);
        if (d.messages.length) next.add(d.messages[d.messages.length - 1].id);
        return next;
      });
    };
    loadThread(threadId).then(apply, (e) => live && setError(errText(e)));
    const un = onThreadChanges((tids) => {
      // The cache was invalidated before listeners run: a miss means one of
      // our messages changed even if the event didn't name the thread.
      if (tids.includes(threadId) || !peekThread(threadId)) {
        loadThread(threadId).then(apply, () => {});
      }
    });
    return () => {
      live = false;
      un();
    };
  }, [threadId]);

  // READ-5: warm the neighbours.
  useEffect(() => {
    const t = setTimeout(() => neighbours.forEach(prefetchThread), 30);
    return () => clearTimeout(t);
  }, [neighbours]);

  // Bodies the engine hasn't fetched yet: ask once; mail:changed brings them.
  useEffect(() => {
    if (!detail) return;
    const missing = detail.messages
      .filter((m) => m.bodyHtml === null && expanded.has(m.id) && !requested.current.has(m.id))
      .map((m) => m.id);
    if (missing.length) {
      missing.forEach((id) => requested.current.add(id));
      void api.bodiesRequest(missing).catch(() => missing.forEach((id) => requested.current.delete(id)));
    }
  }, [detail, expanded]);

  const acc = detail ? accounts.get(detail.accountId) : undefined;

  // ── READ-3 ──
  const reload = useCallback((d: ThreadDetail) => setDetail(d), []);
  const loadOnce = useCallback(
    async (ids: string[]) => {
      let d: ThreadDetail | undefined;
      for (const id of ids) d = await loadImagesOnce(threadId, id);
      if (d) reload(d);
    },
    [threadId, reload],
  );
  const allowSender = useCallback(
    async (email: string, allow: boolean) => {
      await readingApi.imageAllowSender(email, allow);
      invalidateAllThreads();
      reload(await loadThread(threadId));
      toast(allow ? `Images from ${email} will always load` : `Images from ${email} are blocked again`);
    },
    [threadId, reload],
  );
  useCommand("thread.loadImages", () => {
    const ids = detail?.messages.filter((m) => m.hasRemoteContent && !m.remoteLoaded && expanded.has(m.id)).map((m) => m.id) ?? [];
    if (!ids.length) return false;
    loadOnce(ids).catch((e) => toast("Couldn’t load images", errText(e), true));
    return true;
  }, !!detail && !unsub);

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
  }, !!detail && !unsub);

  // ── ACT-6: the shell runs thread.mute / thread.unmute over the open conversation ──
  const muted = useSyncExternalStore(muteStore.subscribe, () => (detail ? muteStore.isMuted(detail.accountId, threadId) : false));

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
    if (!fileId) return false; // Space scrolls as usual
    readingApi.fileQuicklook(fileId).catch((e) => toast("Couldn’t preview the attachment", errText(e), true));
    return true;
  }, !!detail && !unsub);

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

  const toggle = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <article className="tv scroll" aria-label={detail?.subject ?? "Conversation"}>
      <div className="tv-col">
        <div className="tv-top">
          <button className="tv-back" onClick={onBack} title="Back to the list (Esc)">
            <IconBack size={14} />
            <span>{backLabel}</span>
            <kbd>Esc</kbd>
          </button>
          <span className="tv-nav-hint" title="Next / previous conversation">
            <kbd>J</kbd>
            <kbd>K</kbd>
          </span>
        </div>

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

            <AiSummary threadId={threadId} detail={detail} />

            <ol className="tv-msgs">
              {items.map((it) =>
                it.kind === "more" ? (
                  <li key="more" className="tv-more">
                    <button onClick={() => setShowAll(true)} title="Show all messages">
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
                  />
                ),
              )}
            </ol>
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
}: {
  m: MessageView;
  open: boolean;
  onToggle: () => void;
  mine: Set<string>;
  now: Date;
  onLoadOnce: () => Promise<unknown>;
  onAllowSender: (email: string, allow: boolean) => Promise<unknown>;
}) {
  const from = m.from[0];
  const cidFiles = useMemo(() => {
    const out: Record<string, string> = {};
    for (const f of m.files) if (f.contentId) out[f.contentId] = f.id;
    return out;
  }, [m.files]);
  const files = useMemo(() => listedFiles(m), [m]);
  const fromName = from ? (mine.has(from.email.toLowerCase()) ? "me" : displayName(from)) : "(unknown sender)";
  if (!open) {
    return (
      <li className={`msg msg--collapsed${m.unread ? " msg--unread" : ""}`}>
        <button className="msg-collapsed" onClick={onToggle} title="Expand message">
          <span className="msg-from">{fromName}</span>
          <span className="msg-snippet">{m.draft ? "Draft · " : ""}{m.snippet}</span>
          <time className="msg-date" title={formatFull(m.date)}>{formatRelative(m.date, now)}</time>
        </button>
      </li>
    );
  }
  return (
    <li className={`msg msg--open${m.unread ? " msg--unread" : ""}`}>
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
        <time className="msg-date" title={formatFull(m.date)}>{formatFull(m.date)}</time>
      </div>

      <RemoteImages
        m={m}
        sender={from && !mine.has(from.email.toLowerCase()) ? from.email.toLowerCase() : null}
        onLoadOnce={onLoadOnce}
        onAllowSender={(allow) => onAllowSender(from!.email, allow)}
      />

      {m.invite && (
        <InviteCard
          inv={m.invite}
          onOpenLink={(url) => void openExternal(url).catch((e) => toast("Couldn’t open the link", errText(e), true))}
        />
      )}

      <div className="msg-body">
        {m.bodyHtml === null ? (
          <div className="body-skeleton" aria-label="Downloading message" aria-busy="true">
            <span className="skel" style={{ width: "92%" }} />
            <span className="skel" style={{ width: "84%" }} />
            <span className="skel" style={{ width: "88%" }} />
            <span className="skel" style={{ width: "40%" }} />
            <span className="body-skeleton-note">Downloading message…</span>
          </div>
        ) : (
          <MailFrame html={m.bodyHtml} title={`Message from ${fromName}`} cidFiles={cidFiles} />
        )}
      </div>

      {files.length > 0 && <Attachments files={files} onToast={toast} />}
    </li>
  );
}

function ThreadSkeleton() {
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
