// READ-1/2/3/5: conversation view.

import { useEffect, useMemo, useRef, useState } from "react";
import { api, type MessageView, type ThreadDetail } from "../../lib/api";
import { accountColor, displayName } from "../../lib/format";
import { formatBytes, formatFull, formatRelative } from "../../lib/time";
import type { AccountLive } from "../../app/data";
import { IconBack, IconFile, IconShield, IconStar } from "../../app/icons";
import { MailFrame } from "./MailFrame";
import { loadThread, onThreadChanges, peekThread, prefetchThread } from "./threadCache";
import "./thread.css";
import { AiSummary } from "../ai/AiSummary";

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
                  />
                ),
              )}
            </ol>
          </>
        )}
      </div>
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
}: {
  m: MessageView;
  open: boolean;
  onToggle: () => void;
  mine: Set<string>;
  now: Date;
}) {
  const from = m.from[0];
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
          </div>
          <div className="msg-to-line">
            {m.to.length > 0 && <span>to {people(m.to, mine)}</span>}
            {m.cc.length > 0 && <span> · cc {people(m.cc, mine)}</span>}
          </div>
        </div>
        <time className="msg-date" title={formatFull(m.date)}>{formatFull(m.date)}</time>
      </div>

      {m.hasRemoteContent && (
        <div className="remote-banner" role="note">
          <IconShield size={14} />
          <span>Remote images are blocked to keep senders from tracking you.</span>
          <span className="remote-banner-later" title="Load once / always for this sender arrive in a later milestone">
            Options soon
          </span>
        </div>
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
          <MailFrame html={m.bodyHtml} title={`Message from ${fromName}`} />
        )}
      </div>

      {m.files.length > 0 && (
        <ul className="files" aria-label="Attachments">
          {m.files.map((f) => (
            <li key={f.id} className="file" title={`${f.filename} · ${f.contentType}`}>
              <IconFile size={15} />
              <span className="file-name">{f.filename}</span>
              <span className="file-size">{formatBytes(f.size)}</span>
            </li>
          ))}
        </ul>
      )}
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
