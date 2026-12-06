// Browser mock for the reading commands (READ-3/4/6, ACT-6, CMP-11). Installed by src/lib/mock.ts.
// thread_get gains `options.loadRemote`, the sender allowlist and List-Unsubscribe data;
// attachments "download" with a short delay (file:progress), and remote images come back as
// generated SVG data URLs (no network).

import type { InviteView, MessageView, ThreadDetail, Unsubscribe } from "../../lib/api";
import type { MutedThread, Snippet } from "./readingApi";
import { settingsMock } from "../settings/mockSettings";
import type { ImagePolicy } from "../settings/schema";
import { domainIn, domainOf, orgDomains } from "./imageTrust";

type Handler = (args: Record<string, unknown>) => Promise<unknown>;

interface Deps {
  register: (cmd: string, h: Handler) => void;
  emit: <T>(event: string, payload: T) => void;
  threadDetail: (id: string) => ThreadDetail;
  latency: (lo: number, hi: number) => Promise<void>;
  /** The mock accounts' addresses (organisation domains). */
  accountEmails?: () => string[];
  /** A draft attachment's name (Quick Look of a composer chip). */
  draftFile?: (draftId: string, attachmentId: string) => string | undefined;
}

/** What the mock's Quick Look stub shows (e2e reads it; docs/attachments.md §5). */
export interface MockPreviewState {
  open: boolean;
  keys: string[];
  index: number;
  name: string | null;
}

declare global {
  interface Window {
    /** Every file_preview call: the keys of its items and the index it opened at. */
    __pgMockPreviews?: { keys: string[]; index: number }[];
    __pgMockPreview?: MockPreviewState;
    /** file_open calls that opened something (ids), and file_save_to calls (ids). */
    __pgMockOpened?: string[];
    __pgMockSaved?: string[][];
    __pgMockSlowDownloadMs?: number;
  }
}

/** Types Open asks about first (a short mirror of reading/export.rs). */
/** Audio and video open in their app, never in the panel (quicklook.rs `plays_media`). */
const MEDIA = /\.(mp4|m4v|mov|qt|avi|mkv|webm|mpe?g|3gp|wmv|mp3|m4a|aac|wav|aiff?|caf|flac|ogg|opus)$/i;
const PROGRAM = /\.(app|command|terminal|tool|sh|scpt|applescript|workflow|pkg|mpkg|dmg|jar|exe|bat|html?|svg|webloc|inetloc)$/i;

/** Automated senders never count as "frequent" in the mock (nobody writes to digest@). */
const AUTOMATED = /^(digest|letters|hello|news|noreply|no-reply|alerts|receipts|builds|itinerary|updates)@/;

/** The mock's "people you emailed": a stable third of the person-like addresses. */
function mockSentCount(email: string): number {
  if (AUTOMATED.test(email)) return 0;
  const h = hash(email);
  return h % 3 === 0 ? 2 + (h % 5) : h % 3 === 1 ? 1 : 0;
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
  // ?images=block|allow|trusted overrides the setting (bench / demos).
  let policyOverride: ImagePolicy | null = null;
  const policy = (): ImagePolicy => policyOverride ?? settingsMock.value("reading.remoteImages");
  const org = () =>
    new Set(settingsMock.value("reading.trustOrganization") ? orgDomains(d.accountEmails?.() ?? [], settingsMock.value("internalDomains")) : []);
  /** Same order as RemotePolicy::reason (src-tauri/src/db/sanitize.rs). */
  const reasonFor = (id: string, from: string, once: Set<string>, ctx: { org: Set<string>; allow: Set<string>; block: Set<string> }) => {
    if (once.has(id)) return "message";
    if (ctx.block.has(from)) return null;
    if (ctx.allow.has(from)) return "sender";
    const p = policy();
    if (p === "allow") return "global";
    if (p !== "trusted") return null;
    const dom = domainOf(from);
    if (dom && domainIn(dom, ctx.org)) return "org";
    if (settingsMock.value("reading.trustFrequent") && mockSentCount(from) >= settingsMock.value("reading.trustFrequentMin")) return "frequent";
    return null;
  };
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
    const ctx = {
      org: org(),
      allow: new Set(settingsMock.value("reading.imageAllowSenders")),
      block: new Set(settingsMock.value("reading.imageBlockSenders")),
    };
    return {
      ...base,
      messages: base.messages.map((m, i) => {
        // B5: collapsed messages come back without their body (thread_get expandedOnly).
        if (opts.expandedOnly && m.bodyHtml !== null && !(m.unread || i === last || expand.has(m.id))) {
          return { ...m, bodyHtml: null, bodyDeferred: true, hasRemoteContent: false, unsubscribe: unsubscribeFor(m), invite: null };
        }
        const from = m.from[0]?.email.toLowerCase() ?? "";
        const reason = reasonFor(m.id, from, once, ctx);
        const extra = {
          unsubscribe: unsubscribeFor(m),
          invite: mockInvite(base, m),
          remoteLoaded: false,
          remoteReason: null as string | null,
          remoteSenderBlocked: !reason && ctx.block.has(from),
          trackersBlocked: 0,
        };
        if (reason && m.bodyHtml && m.hasRemoteContent) {
          const r = loadRemote(m.bodyHtml);
          return { ...m, ...extra, bodyHtml: r.html, remoteLoaded: true, remoteReason: reason, trackersBlocked: r.trackers };
        }
        return { ...m, ...extra };
      }),
    };
  });
  /** Add to / remove from one list; adding also removes from the other (as reading/mod.rs). */
  const setList = (key: "reading.imageAllowSenders" | "reading.imageBlockSenders", other: typeof key, email: unknown, on: boolean) => {
    const e = String(email).trim().toLowerCase();
    if (!e.includes("@")) throw { code: "internal", message: `not an address: ${e}` };
    const list = settingsMock.value(key).filter((x) => x !== e);
    if (on) {
      list.push(e);
      settingsMock.set(other, settingsMock.value(other).filter((x) => x !== e));
    }
    list.sort();
    settingsMock.set(key, list);
    return list;
  };
  d.register("image_allow_sender", async ({ email, allow }) => setList("reading.imageAllowSenders", "reading.imageBlockSenders", email, !!allow));
  d.register("image_block_sender", async ({ email, block }) => setList("reading.imageBlockSenders", "reading.imageAllowSenders", email, !!block));
  d.register("image_trust_info", async () => {
    await d.latency(2, 10);
    const domains = orgDomains(d.accountEmails?.() ?? [], settingsMock.value("internalDomains"));
    // A plausible count for the demo, moving with the threshold.
    const min = settingsMock.value("reading.trustFrequentMin");
    return { domains, frequentCount: Math.max(0, Math.round(140 / min) - 6), ready: true };
  });
  d.register("remote_image", async ({ url }) => {
    await sleep(120 + Math.random() * 380);
    const u = new URL(String(url));
    return svgImage(u.hostname.replace(/^cdn\.|^static\./, ""), u.pathname.includes("sig") ? 120 : 600, u.pathname.includes("sig") ? 28 : 120);
  });

  const ensure = async (fileId: string) => {
    // e2e: window.__pgMockSlowDownloadMs makes every file not yet downloaded take that long.
    const slowMs = typeof window !== "undefined" ? window.__pgMockSlowDownloadMs : undefined;
    if (!downloaded.has(fileId) && (slowMs || hash(fileId) % 3 === 0)) {
      d.emit("file:progress", { fileId, phase: "downloading", path: null, error: null });
      await sleep(slowMs ?? 900 + Math.random() * 900);
      if (!slowMs && hash(fileId) % 9 === 0) {
        d.emit("file:progress", { fileId, phase: "error", path: null, error: "The account is offline" });
        throw { code: "file", message: "The account is offline, so the attachment can’t be downloaded now" };
      }
      d.emit("file:progress", { fileId, phase: "ready", path: `/mock/files/${fileId}`, error: null });
    }
    downloaded.add(fileId);
    return `/mock/files/${fileId}`;
  };
  d.register("file_ensure", async ({ fileId }) => ensure(String(fileId)));

  /** A stored file's name, from its id (`<thread>:m<k>:f<i>`). */
  const fileName = (key: string): string => {
    if (key.includes("/")) {
      const [draftId, attId] = key.split("/");
      return d.draftFile?.(draftId, attId) ?? attId;
    }
    const tid = key.replace(/:m\d+:f\d+$/, "");
    try {
      for (const m of d.threadDetail(tid).messages) {
        const f = m.files.find((x) => x.id === key);
        if (f) return f.filename;
      }
    } catch {
      /* not a mock thread */
    }
    return key;
  };
  type Item = { kind: "file"; id: string } | { kind: "draft"; draftId: string; attachmentId: string };
  const keyOf = (it: Item) => (it.kind === "file" ? it.id : `${it.draftId}/${it.attachmentId}`);

  // The Quick Look stub: a plain box (not a dialog) that, while open, takes every key as the
  // real panel does when it is key: ← / → step (preview:current), Space / Esc close
  // (preview:closed).
  let panel: { keys: string[]; index: number } | null = null;
  let previewToken: string | null = null;
  const state = (): MockPreviewState => ({ open: !!panel, keys: panel?.keys ?? [], index: panel?.index ?? -1, name: panel ? fileName(panel.keys[panel.index]) : null });
  const draw = () => {
    if (typeof window === "undefined") return;
    window.__pgMockPreview = state();
    let el = document.querySelector<HTMLElement>("[data-mock-preview]");
    if (!panel) {
      el?.remove();
      return;
    }
    if (!el) {
      el = document.createElement("div");
      el.setAttribute("data-mock-preview", "");
      el.style.cssText = "position:fixed;right:24px;bottom:24px;z-index:9999;padding:12px 16px;border-radius:10px;background:rgba(30,30,30,.92);color:#fff;font:13px -apple-system,sans-serif;box-shadow:0 8px 30px rgba(0,0,0,.3);pointer-events:none";
      document.body.appendChild(el);
    }
    el.textContent = `Quick Look (mock) · ${fileName(panel.keys[panel.index])} · ${panel.index + 1} of ${panel.keys.length}`;
    el.setAttribute("data-key", panel.keys[panel.index]);
  };
  const close = () => {
    if (!panel) return;
    const key = panel.keys[panel.index];
    panel = null;
    draw();
    d.emit("preview:closed", { key });
  };
  if (typeof window !== "undefined") window.addEventListener(
    "keydown",
    (e) => {
      if (!panel) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.repeat && (e.key === " " || e.key === "Escape")) return;
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        const n = panel.keys.length;
        panel.index = (panel.index + (e.key === "ArrowRight" ? 1 : -1) + n) % n;
        draw();
        d.emit("preview:current", { key: panel.keys[panel.index] });
      } else if (e.key === " " || e.key === "Escape") close();
    },
    true,
  );
  d.register("file_preview", async ({ items, index, token }) => {
    const list = (items as Item[]) ?? [];
    const i = Number(index);
    const keys = list.map(keyOf);
    if (typeof window !== "undefined") (window.__pgMockPreviews ??= []).push({ keys, index: i });
    if (panel && panel.keys[panel.index] === keys[i]) {
      close();
      return false;
    }
    previewToken = String(token);
    const cur = list[i];
    if (cur?.kind === "file") await ensure(cur.id);
    if (previewToken !== String(token)) return false;
    // Like the app: the panel off (attachments.quickLook), or audio / video, opens in its app.
    if (!settingsMock.value("attachments.quickLook") || MEDIA.test(fileName(keys[i]))) {
      if (panel) close();
      if (typeof window !== "undefined" && cur?.kind === "file") (window.__pgMockOpened ??= []).push(cur.id);
      return false;
    }
    // Audio and video stay out of the set (stepping skips them).
    const shown = keys.filter((k, j) => j === i || !MEDIA.test(fileName(k)));
    panel = { keys: shown, index: shown.indexOf(keys[i]) };
    draw();
    return true;
  });
  d.register("file_preview_close", async () => {
    previewToken = null;
    if (panel) {
      panel = null;
      draw();
    }
  });
  d.register("file_open", async ({ fileId, confirmed }) => {
    const id = String(fileId);
    const filename = fileName(id);
    if (PROGRAM.test(filename) && !confirmed) return { needsConfirm: true, filename };
    await ensure(id);
    if (typeof window !== "undefined") (window.__pgMockOpened ??= []).push(id);
    return { needsConfirm: false, filename };
  });
  d.register("file_save", async ({ fileId, path }) => {
    await ensure(String(fileId));
    return path ? String(path) : `~/Downloads/${String(fileId).split(":").pop()}`;
  });
  const savedNames = new Map<string, number>();
  d.register("file_save_to", async ({ fileIds }) => {
    const ids = (fileIds as string[]) ?? [];
    if (typeof window !== "undefined") (window.__pgMockSaved ??= []).push(ids);
    const folder = settingsMock.value("attachments.saveFolder") ?? "~/Downloads";
    const folderName = folder === "~/Downloads" ? "Downloads" : folder.split("/").filter(Boolean).pop() ?? folder;
    const paths: string[] = [];
    const failed: { fileId: string; error: string }[] = [];
    for (const id of ids) {
      try {
        await ensure(id);
        const name = fileName(id);
        const n = savedNames.get(name) ?? 0;
        savedNames.set(name, n + 1);
        const dot = name.lastIndexOf(".");
        paths.push(`${folder}/${n ? (dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`) : name}`);
      } catch (e) {
        failed.push({ fileId: id, error: (e as { message?: string }).message ?? String(e) });
      }
    }
    return { folder, folderName, paths, failed };
  });
  d.register("file_reveal", async () => {});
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
    if (w.__peregrineMock) w.__peregrineMock.setRemoteImages = (p: ImagePolicy | null) => (policyOverride = p);
    const q = new URLSearchParams(window.location?.search ?? "").get("images");
    if (q === "block" || q === "allow" || q === "trusted") policyOverride = q;
  }
}
