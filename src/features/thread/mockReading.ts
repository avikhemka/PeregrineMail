// Browser mock for the reading commands (READ-3/4/6, ACT-6, CMP-11). Installed by src/lib/mock.ts.
// thread_get gains `options.loadRemote`, the sender allowlist and List-Unsubscribe data;
// attachments "download" with a short delay (file:progress), and remote images come back as
// generated SVG data URLs (no network).

import type { InviteView, MessageView, ThreadDetail, Unsubscribe } from "../../lib/api";
import type { MutedThread, Snippet } from "./readingApi";

type Handler = (args: Record<string, unknown>) => Promise<unknown>;

interface Deps {
  register: (cmd: string, h: Handler) => void;
  emit: <T>(event: string, payload: T) => void;
  threadDetail: (id: string) => ThreadDetail;
  latency: (lo: number, hi: number) => Promise<void>;
}

const GIF = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const hash = (s: string) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);

function unsubscribeFor(m: MessageView): Unsubscribe | null {
  const email = m.from[0]?.email ?? "";
  const host = email.split("@")[1] ?? "";
  if (/^(digest|letters|hello|news)@/.test(email)) {
    // Newsletters: one-click for most, mailto for one sender.
    return email.startsWith("hello@")
      ? { method: "mailto", target: `leave@${host}`, subject: "unsubscribe", body: null }
      : { method: "one-click", target: `https://${host}/u/one-click?id=${hash(m.id)}`, subject: null, body: null };
  }
  if (/^(noreply|builds)@/.test(email)) return { method: "url", target: `https://${host}/settings/notifications`, subject: null, body: null };
  return null;
}

/** Same shape as the Rust sanitiser's load-remote mode (img[data-pg-remote], pixels dropped). */
function loadRemote(html: string): { html: string; trackers: number } {
  let trackers = 0;
  const out = html.replace(/<img\b([^>]*?)\bsrc="(https?:[^"]+)"([^>]*)>/gi, (_all, a: string, url: string, b: string) => {
    const attrs = `${a} ${b}`;
    if (/\bwidth="?[12]\b/.test(attrs) || /\bheight="?[12]\b/.test(attrs)) {
      trackers++;
      return `<img src="${GIF}"${a}${b}>`;
    }
    return `<img src="${GIF}" data-pg-remote="${url}"${a}${b}>`;
  });
  return { html: out, trackers };
}

function svgImage(label: string, w = 600, h = 120): string {
  const hue = hash(label) % 360;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><defs><linearGradient id="g" x1="0" x2="1"><stop offset="0" stop-color="hsl(${hue},45%,82%)"/><stop offset="1" stop-color="hsl(${(hue + 40) % 360},50%,70%)"/></linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/><text x="50%" y="54%" text-anchor="middle" font-family="Georgia,serif" font-size="22" fill="#2b2b2b">${label.replace(/[<&>]/g, "")}</text></svg>`;
  return `data:image/svg+xml;base64,${btoa(svg)}`;
}

/** READ-7: calendar senders' threads carry an invitation on their newest message. */
export function mockInvite(d: ThreadDetail, m: MessageView): InviteView | null {
  if (!/invitation|Reminder:/i.test(d.subject) || m.id !== d.messages[d.messages.length - 1]?.id || m.bodyHtml === null) return null;
  const h = hash(d.id);
  const updated = /Updated invitation/i.test(d.subject);
  const cancelled = !updated && h % 4 === 0;
  const startDay = new Date(m.date * 1000 + 86_400_000 * (1 + (h % 5)));
  startDay.setHours(10 + (h % 6), h % 2 ? 30 : 0, 0, 0);
  const start = Math.floor(startDay.getTime() / 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  // Written in New York time so the card shows the source-zone line.
  const ny = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const at = (sec: number) => {
    const p = Object.fromEntries(ny.formatToParts(new Date(sec * 1000)).map((x) => [x.type, x.value]));
    return { date: `${p.year}-${p.month}-${p.day}`, time: `${pad(Number(p.hour) % 24)}:${p.minute}`, tzid: "America/New_York", epoch: sec };
  };
  const project = d.subject.replace(/^.*?:\s*/, "").replace(/ (sync|review).*$/i, "");
  const people = [
    { name: "Priya Shah", email: "priya@cartwheel.example", status: "accepted", role: "chair" },
    { name: null, email: m.to[0]?.email ?? "me@example.com", status: "needs-action", role: "req-participant" },
    { name: "Jonas Weber", email: "jonas@kiln.build", status: "tentative", role: "req-participant" },
    { name: "Mia Chen", email: "mia@northfold.org", status: "declined", role: "opt-participant" },
  ];
  return {
    method: cancelled ? "CANCEL" : "REQUEST",
    kind: cancelled ? "cancelled" : updated ? "updated" : "request",
    cancelled,
    sequence: updated ? 2 : 0,
    summary: d.subject.replace(/^(Updated invitation|Reminder):\s*/i, "").replace(/ at \d\d:\d\d$/, "") || `${project} sync`,
    start: at(start),
    end: at(start + (h % 2 ? 1800 : 3600)),
    allDay: false,
    location: h % 3 === 0 ? "Room 3, Floor 2" : null,
    organizer: { name: "Priya Shah", email: "priya@cartwheel.example", status: null, role: null },
    attendees: people,
    attendeeTotal: people.length,
    recurrence: updated ? null : "Weekly on Tue, Thu",
    videoUrl: updated ? "https://teams.microsoft.com/l/meetup-join/mock" : "https://meet.google.com/abc-defg-hij",
  };
}

export function installReadingMock(d: Deps): void {
  const allowSenders = new Set<string>();
  let policy: "block" | "allow" = "block";
  let muted: MutedThread[] = [];
  let snippets: Snippet[] = [
    { id: "s1", name: "Thanks, will review", trigger: "ty", body: "Thanks — I’ll take a look and get back to you by end of day." },
    { id: "s2", name: "Calendar link", trigger: "cal", body: "Here’s my calendar, pick any open slot: https://cal.example/sam" },
  ];
  const downloaded = new Set<string>();

  d.register("thread_get", async (args) => {
    await d.latency(8, 25);
    const base = d.threadDetail(String(args.threadId));
    const opts = (args.options as { loadRemote?: string[]; expandedOnly?: boolean; expand?: string[] } | undefined) ?? {};
    const once = new Set(opts.loadRemote ?? []);
    const expand = new Set(opts.expand ?? []);
    const last = base.messages.length - 1;
    return {
      ...base,
      messages: base.messages.map((m, i) => {
        // B5: collapsed messages come back without their body (thread_get expandedOnly).
        if (opts.expandedOnly && m.bodyHtml !== null && !(m.unread || i === last || expand.has(m.id))) {
          return { ...m, bodyHtml: null, bodyDeferred: true, hasRemoteContent: false, unsubscribe: unsubscribeFor(m), invite: null };
        }
        const from = m.from[0]?.email.toLowerCase() ?? "";
        const reason = once.has(m.id) ? "message" : allowSenders.has(from) ? "sender" : policy === "allow" ? "global" : null;
        const extra = { unsubscribe: unsubscribeFor(m), invite: mockInvite(base, m), remoteLoaded: false, remoteReason: null as string | null, trackersBlocked: 0 };
        if (reason && m.bodyHtml && m.hasRemoteContent) {
          const r = loadRemote(m.bodyHtml);
          return { ...m, ...extra, bodyHtml: r.html, remoteLoaded: true, remoteReason: reason, trackersBlocked: r.trackers };
        }
        return { ...m, ...extra };
      }),
    };
  });
  d.register("image_allow_sender", async ({ email, allow }) => {
    const e = String(email).toLowerCase();
    if (allow) allowSenders.add(e);
    else allowSenders.delete(e);
    return [...allowSenders].sort();
  });
  d.register("remote_image", async ({ url }) => {
    await sleep(120 + Math.random() * 380);
    const u = new URL(String(url));
    return svgImage(u.hostname.replace(/^cdn\.|^static\./, ""), u.pathname.includes("sig") ? 120 : 600, u.pathname.includes("sig") ? 28 : 120);
  });

  const ensure = async (fileId: string) => {
    if (!downloaded.has(fileId) && hash(fileId) % 3 === 0) {
      d.emit("file:progress", { fileId, phase: "downloading", path: null, error: null });
      await sleep(900 + Math.random() * 900);
      if (hash(fileId) % 9 === 0) {
        d.emit("file:progress", { fileId, phase: "error", path: null, error: "The account is offline" });
        throw { code: "file", message: "The account is offline, so the attachment can’t be downloaded now" };
      }
      d.emit("file:progress", { fileId, phase: "ready", path: `/mock/files/${fileId}`, error: null });
    }
    downloaded.add(fileId);
    return `/mock/files/${fileId}`;
  };
  d.register("file_ensure", async ({ fileId }) => ensure(String(fileId)));
  d.register("file_open", async ({ fileId }) => {
    await ensure(String(fileId));
  });
  d.register("file_quicklook", async ({ fileId }) => {
    await ensure(String(fileId));
    return true;
  });
  d.register("file_save", async ({ fileId, path }) => {
    await ensure(String(fileId));
    return path ? String(path) : `~/Downloads/${String(fileId).split(":").pop()}`;
  });
  d.register("file_data_url", async ({ fileId }) => {
    await ensure(String(fileId));
    return svgImage("inline image", 240, 80);
  });
  d.register("unsubscribe_info", async () => null);
  d.register("unsubscribe_one_click", async () => {
    await sleep(600);
    return 200;
  });
  d.register("thread_mute", async ({ accountId, threadIds, muted: on }) => {
    const ids = new Set(threadIds as string[]);
    muted = muted.filter((m) => !(m.accountId === accountId && ids.has(m.threadId)));
    if (on) for (const t of ids) muted.push({ accountId: String(accountId), threadId: t, mutedAt: Math.floor(Date.now() / 1000) });
    return muted;
  });
  d.register("muted_list", async () => muted);
  d.register("snippets_list", async () => snippets);
  d.register("snippets_save", async ({ snippets: list }) => {
    snippets = (list as Snippet[]).map((s, i) => ({ ...s, id: s.id || `s${Date.now()}${i}`, trigger: s.trigger.replace(/^;/, "").toLowerCase() }));
    return snippets;
  });

  if (typeof window !== "undefined") {
    const w = window as unknown as { __peregrineMock?: Record<string, unknown> };
    if (w.__peregrineMock) w.__peregrineMock.setRemoteImages = (p: "block" | "allow") => (policy = p);
  }
}
