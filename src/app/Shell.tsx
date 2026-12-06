import { OPEN_THREAD_EVENT, SEARCH_EVENT, useNativeBridge } from "./nativeBridge";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { api, inTauri, type Mailbox, type Participant, type Role, type ThreadRow, type View } from "../lib/api";
import { OverlayError, selectionAfterRemoval, viewKey as overlayViewKey, type Action, type BulkSelection, type Notice } from "../lib/overlay";
import { bulkCount } from "../lib/overlay/actions";
import { whenIdle } from "../lib/idle";
import { plural, viewAccount, viewKey, viewTitle } from "../lib/format";
import { chordFromEvent, isEditableTarget, keymap } from "../lib/keys";
import { chordOptions, moreCmds } from "./chordHint";
import { msUntilMidnight } from "../lib/time";
import { lazyPreload } from "../lib/lazy";
import { ROW_H, ROW_H_PANE, ThreadList } from "../features/threads/ThreadList";
import { useThreadPages } from "../features/threads/useThreadPages";
import { noteViewChange, prefetchTargets } from "../features/threads/viewPages";
import { adjustMailboxes, adjustSplits, PatchCarry, setCountsClock } from "../features/threads/optimisticCounts";
import { ThreadView } from "../features/thread/ThreadView";
import { DwellTimer, PaneFollower, followMode } from "../features/thread/paneFollow";
import { PaneDivider, PaneEmpty, PaneSelection, PaneServerRow, syncDividerAria } from "../features/thread/PaneParts";
import { PANE_LIST_DEFAULT, clampListWidth, paneFits } from "../features/settings/layout";
import { installImageTrustRefresh, onThreadChanges, peekThread, prefetchThread, warmAround } from "../features/thread/threadCache";
import { readingApi } from "../features/thread/readingApi";
import { allMuted, forgetMute, lastMute, muteAloneIsNewest, muteStore, muteUndoPlan, rememberMute, setMuted, takeMuteOf, undoLastMute } from "../features/thread/mute";
import { TriageController, shortLabel } from "../features/triage/controller";
import { ProjectedRows } from "../features/triage/projected";
import { MovePicker } from "../features/triage/MovePicker";
import { allTargets, bulkSelection, startBulkSelectAll, startSelectAll, type AllSelection } from "../features/triage/selectAll";
import { SyncIndicator } from "../features/sync/SyncIndicator";
import { syncStore } from "../features/sync/store";
import type { RowAction } from "../features/threads/ThreadRow";
import { Composer, type ComposeInit, type DiscardUndo, type SendRequest } from "../features/composer/Composer";
import type { ChipComposeInit } from "../features/chips/chipDraft";
import { loadIdentities, useIdentitiesFollowAccounts } from "../features/composer/FromSwitcher";
import { offerRecoveredDrafts, resumeDraftInThread, resumeDraftMessage } from "../features/composer/resume";
import { useOutboxAttention } from "../features/scheduled/attention";
import { latestHeldSend, sendDraft, undoSend, undoSendAndDone, unlinkDone, type SendHooks } from "../features/composer/sendController";
import type { ComposeKind, DraftState } from "../features/composer/api-compose";
import { dismissToastKey, showToast, ToastHost } from "./toasts";
import { quietAction, quietUndo } from "./toastPolicy";
import { cancelUnsubscribe, latestPendingUnsubscribe } from "../features/thread/unsubscribeUndo";
import { installHoverIntent } from "../lib/hoverIntent";
import { Palette } from "../features/palette/Palette";
import { ShortcutSheet, ShortcutsHint } from "../features/shortcuts/ShortcutSheet";
import { SearchBar } from "../features/search/SearchBar";
import { SearchEmpty } from "../features/search/SearchEmpty";
import { SEARCH_VIEW, useSearchMode } from "../features/search/useSearchMode";
import { addRecentSearch } from "../features/search/recent";
import { useAppData, type AccountLive } from "./data";
import { useCommand } from "./keyboard";
import { accountColor, accountShortName } from "../lib/format";
import { Sidebar, useRail, type SidebarExtra } from "./Sidebar";
// M4 workflow: Remind me (docs/remind-me.md), scheduled sends, split inbox.
import { WhenPicker } from "../features/snooze/WhenPicker";
import { SnoozedView } from "../features/snooze/SnoozedView";
import { clearReturnedBadge, editReminder, lastRemindAt, remindThreads, removeReminders, startSnoozeEvents, undoLastRemind } from "../features/snooze/controller";
import { remindStore, useReminders } from "../features/snooze/remindStore";
import { REMIND_TITLE_TIP, remindValidator } from "../features/snooze/remind";
import { noteRemindApplied } from "../features/snooze/timings";
import { startSendNotices } from "../features/scheduled/notices";
import { snoozeStore } from "../features/snooze/store";
import { ScheduledView } from "../features/scheduled/ScheduledView";
import { LatePrompt } from "../features/scheduled/LatePrompt";
import { lateShown, useLateShown } from "../features/scheduled/lateShown";
import { SplitTabs } from "../features/splits/SplitTabs";
import { SplitEmpty } from "../features/splits/SplitEmpty";
import { effectiveView, splitsAsOf, splitsEnabled, stepSplit, useSplits } from "../features/splits/useSplits";
import { AiHost } from "../features/ai/AiHost";
import { nextSnoozed, remindTitle } from "../features/snooze/model";
import { onOpenAiSettings, openAiSettings, refreshAiStatus, useAiStatus } from "../features/ai/store";
import type { AiFocus, SettingsJump } from "../features/settings/SettingsPanel";
import { lastSection, sectionId, type SectionId } from "../features/settings/registry";
import { getSetting, readingPaneNow, toggleReadingPane, useSettings } from "../features/settings/store";
import { runUpdateNote } from "../features/settings/updateNote";
import { autoSummaryStore } from "../features/ai/autoSummary";
import { activeProvider, jobModel } from "../features/ai/settingsForm";
import { cancelReauth, reauthDeps, reauthState, startReauth, summaryAction, useReauth, useReauthAny } from "../features/accounts/reauth";
import { PasswordPrompt } from "../features/accounts/PasswordPrompt";
// Focus mode and Think later (docs/focus-mode.md).
import { focusStore, focusable, useFocus } from "../features/focus/focusStore";
import { FocusBar, FocusCheckpoint, FocusEnd, FocusKeys, FocusLoading } from "../features/focus/FocusChrome";
// Progress and celebration (docs/delight-and-focus.md).
import { currentVia, ledger, type Kind as CreditKind } from "../features/delight/ledger";
import { installFocusDelight, isWholeInbox, sessionRows } from "../features/delight/focusDelight";
import { applyMotion, level as delightLevel, milestones } from "../features/delight/momentum";
import { copy as dcopy, reward as dreward } from "../features/delight/copy";
import { saved as dsaved } from "../features/delight/timeModel";
import { openPopover, usePopover } from "../features/delight/popovers";
import { WeekPopover } from "../features/delight/WeekPopover";
import { insightsStore, useInsightsOpen } from "../features/insights/store";
import { NEW_FROM } from "../features/splits/SplitEditor";
import { HowWeCount } from "../features/delight/HowWeCount";
import { InboxChip } from "../features/delight/InboxChip";
import { ZeroState } from "../features/delight/ZeroState";
import { refreshSummary, summaryNow } from "../features/delight/summary";
import { localDay } from "../features/delight/api";
import { shortDay } from "../features/delight/copy";
import { isInboxView, isThinkLaterView, thinkLaterStore } from "../features/focus/thinkLaterStore";
import { lastThinkLaterAt, parkThreads, undoThinkLater, unparkThreads } from "../features/focus/thinkLater";
import type { FocusOrder } from "../features/focus/api";

// P8: off the launch path; loaded at idle after launch (src/lib/lazy.tsx).
const AddAccount = lazyPreload(() => import("../features/onboarding").then((m) => m.AddAccount));
const SplitEditor = lazyPreload(() => import("../features/splits/SplitEditor").then((m) => m.SplitEditor));
const AiAsk = lazyPreload(() => import("../features/ai/AiAsk").then((m) => m.AiAsk));
const SettingsPanel = lazyPreload(() => import("../features/settings/SettingsPanel").then((m) => m.SettingsPanel));
// Insights (docs/insights.md §6): its own chunk, never in the boot bundle.
const InsightsView = lazyPreload(() => import("../features/insights/InsightsView").then((m) => m.default));

/** doAct options: `text` replaces the undo toast's label; `quiet` drops "Can’t do that here";
 *  `origin` is the view the action was taken in (default: the one on screen); `silent`: no
 *  undo toast even where the row stays listed (another toast speaks for it: Send and mark
 *  done); `focusDecision`: the focus decision it records (default "done"). */
type ActOpts = { text?: string; quiet?: boolean; origin?: View; silent?: boolean; focusDecision?: "done" | "replied"; credit?: CreditKind };

/** The activity kind an action counts as (null: not a decision: star, unread, labels). */
const CREDIT: Partial<Record<Action["kind"], CreditKind>> = { archive: "done", trash: "trash", spam: "spam", move: "moved" };

/** Builds an action from the rows it applies to, or (select all) a Rust-side selection. */
type Make = (sel: readonly ThreadRow[] | BulkSelection, origin: View) => Action;

interface Selection {
  index: number;
  id: string | null;
}

/** A Date that changes at local midnight (and whenever `bump` changes). */
function useToday(bump: number): Date {
  const [day, setDay] = useState(0);
  useEffect(() => {
    const t = setTimeout(() => setDay((d) => d + 1), msUntilMidnight() + 1000);
    return () => clearTimeout(t);
  }, [day]);
  // Q3: the same Date within a minute (the row times' granularity), so a refresh that changed
  // nothing doesn't hand every memoised row a new `now`.
  const last = useRef<Date | null>(null);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => {
    const d = new Date();
    if (last.current && Math.floor(last.current.getTime() / 60_000) === Math.floor(d.getTime() / 60_000)) return last.current;
    return (last.current = d);
  }, [day, bump]);
}

function errMsg(e: unknown): string {
  if (e instanceof OverlayError) return e.message;
  if (e && typeof e === "object" && "message" in e) return String((e as { message: unknown }).message);
  return String(e);
}

/** A row for a thread we only have the detail of (thread view of a row that left the list). */
function rowFromDetail(id: string): ThreadRow | null {
  const d = peekThread(id);
  if (!d) return null;
  const last = d.messages[d.messages.length - 1];
  return {
    id: d.id,
    accountId: d.accountId,
    subject: d.subject,
    snippet: last?.snippet ?? "",
    participants: last?.from ?? [],
    messageCount: d.messages.length,
    unread: d.messages.some((m) => m.unread),
    starred: d.messages.some((m) => m.starred),
    hasAttachments: d.messages.some((m) => m.files.length > 0),
    lastMessageAt: last?.date ?? 0,
  };
}

const INBOX_VIEW: View = { kind: "role", role: "inbox" };
/** Actions that are a focus decision on the conversation they act on. */
const FOCUS_DECIDES = new Set<Action["kind"]>(["archive", "trash", "spam", "move"]);
/** Search results quiet for this long before the top hit is prefetched (no prefetch per keystroke). */
const SEARCH_WARM_QUIET_MS = 100;
/** A discarded draft (⌘⇧⌫) can be brought back this long (Undo / Z); then it is deleted. */
const DISCARD_UNDO_MS = 8000;
/** While newer actions sit on top of a discard (Z would undo those first), its delete waits, up to this long. */
const DISCARD_HOLD_MAX_MS = 60_000;
/** The discard's own toast: routine triage clears the "undo" toast, never this one. */
const DISCARD_TOAST = "discard-undo";

/** The action the live "· Z to undo" toast is about (so a failure can retract it). */
let undoToastAction: Action | null = null;
/** Actions that went by without a toast (P4): their undo is quiet too when the row is back on screen. */
const quietActions = new WeakSet<Action>();

function noticeToast(n: Notice) {
  const what = shortLabel(n.action.label);
  // Slow and failed changes are listed by the sync indicator (bottom right). Slow ones get no
  // toast: nothing was reverted and the task is still queued in the engine (Z still undoes it).
  syncStore.notice(n);
  if (n.kind === "slow") return;
  // It was put back: the activity credit goes too, and in Focus the walk's decision (the
  // conversation waits with the skipped ones; the walk stays where it is).
  ledger.reverse(n.threadIds);
  focusStore.undecide(n.threadIds, { stay: true });
  if (undoToastAction === n.action) {
    dismissToastKey("undo");
    undoToastAction = null;
  }
  showToast({
    key: `fail-${n.taskId}`,
    tone: "danger",
    text: `${what} didn’t go through — put back`,
    detail:
      n.error?.offline
          ? "You’re offline."
          : (n.error?.what || n.error?.key || "The server rejected it."),
  });
}

/** The caret is in a field of the list column (the search field): a preview there is not a read. */
const typingInList = () => {
  const a = document.activeElement;
  return !!a && isEditableTarget(a) && !!a.closest(".main-listcol");
};

export function Shell() {
  const { accounts: accountList, mailboxes, mailboxesAsOf, myEmails, reloadAccounts } = useAppData();
  const accountsArr = accountList ?? [];
  const accounts = useMemo(() => new Map(accountsArr.map((a) => [a.id, a])), [accountsArr]);
  // P3: a keydown owns the row highlight until the mouse really moves.
  useEffect(() => installHoverIntent(), []);

  // ── triage engine (ACT-1..5) ──
  const [triage] = useState(
    () =>
      new TriageController({
        send: (tasks) => api.tasksQueue(tasks),
        bulkQueue: (handle, skip, templates) => api.bulkQueue(handle, skip, templates),
        batchMs: 150,
        onTaskUpdate: (cb) => api.onTaskUpdate(cb),
        onMailChanged: (cb) => api.onMailChanged(cb),
        onNotice: noticeToast,
      }),
  );
  useMemo(() => triage.setContext(accountsArr, mailboxes), [triage, accountsArr, mailboxes]);
  useEffect(() => triage.start(), [triage]);
  // Batched tasks must not wait out the window when the app goes away.
  useEffect(() => {
    const out = () => triage.flush();
    window.addEventListener("pagehide", out);
    return () => window.removeEventListener("pagehide", out);
  }, [triage]);
  useEffect(() => syncStore.attachOverlay(triage.overlay), [triage]);
  // Sync indicator: Retry re-runs a failed change (or send) and wakes the engines; Undo is Z.
  useEffect(() => {
    syncStore.handlers = {
      retry: (f) => {
        if (f.outboxId) void api.outboxRetry(f.outboxId).catch((e) => showToast({ tone: "danger", text: "Couldn’t retry the send", detail: errMsg(e) }));
        if (f.action) {
          try {
            triage.run(f.action);
          } catch (e) {
            showToast({ tone: "danger", text: "Can’t retry that", detail: errMsg(e) });
          }
        }
        void api.engineWake().catch(() => {});
      },
      undo: () => void keymap.run("triage.undo"),
    };
    return () => {
      syncStore.handlers = null;
    };
  }, [triage]);
  const [ov, setOv] = useState(0);
  useEffect(() => triage.overlay.subscribe(() => setOv((v) => v + 1)), [triage]);
  const asOf = useCallback(() => triage.overlay.version, [triage]);
  // P2: count reads are stamped with the overlay version (see optimisticCounts.ts).
  useState(() => setCountsClock(() => triage.overlay.version, (v) => triage.overlay.countPatches(v)));

  const [chosenView, setViewState] = useState<View>({ kind: "role", role: "inbox" });
  // M4 (SPL-1): with splits, the inbox is shown one split at a time.
  const syncing = accountsArr.some((a) => a.state === "syncing" || a.state === "starting");
  const { splits, reload: reloadSplits } = useSplits({ syncing });
  const baseView = useMemo(() => effectiveView(chosenView, splits), [chosenView, splits]);
  const [panel, setPanel] = useState<"scheduled" | null>(null);
  // Think later until… (⌥T): the When picker for these conversations.
  const [thinkPick, setThinkPick] = useState<ThreadRow[] | null>(null);
  // Remind me (H, docs/remind-me.md §3): one picker for the targets in every context.
  const [remindPick, setRemindPick] = useState<{ rows: ThreadRow[]; ifNoReply: boolean } | null>(null);
  /** The one conversation the picker edits (it has a reminder), if any. */
  const remindEditing = () => (remindPick && remindPick.rows.length === 1 && !pickAll.current ? remindStore.get(remindPick.rows[0].id) : undefined);
  /** Tab / ⌘⇧H / the options row → mode, used by the pick (↵ alone keeps an existing
   *  reminder's time with the new mode; Esc leaves it as it was). */
  const setRemindMode = (ifNoReply: boolean) => {
    const p = remindPick;
    if (!p || p.ifNoReply === ifNoReply) return;
    setRemindPick({ ...p, ifNoReply });
  };
  /** ACT-4: the Remind / move picker is for everything selected (the rows in the pickers are
   *  the loaded ones; the rest comes from Rust when the choice is made). */
  const pickAll = useRef<AllSelection | null>(null);
  const [splitEditor, setSplitEditor] = useState<string | null | false>(false);
  // M6 settings (⌘, and palette); false = closed.
  const [settings, setSettings] = useState<SectionId | false>(false);
  const [settingsJump, setSettingsJump] = useState<SettingsJump | null>(null);
  const jumpSeq = useRef(0);
  const [, setSnoozeV] = useState(0);
  useEffect(() => snoozeStore.subscribe(() => setSnoozeV((n) => n + 1)), []);
  useEffect(() => startSnoozeEvents(), []);
  useEffect(() => remindStore.start(), []);
  useReminders(); // the Reminders header counts both kinds
  useEffect(() => startSendNotices(), []);
  // ACT-6: muted markers in the list and the conversation header.
  useEffect(() => void muteStore.load(), []);
  // Think later's pile (counts, row markers, the inbox views' optimistic hiding).
  const [tlV, setTlV] = useState(0);
  useEffect(() => {
    thinkLaterStore.start();
    return thinkLaterStore.subscribe(() => setTlV((n) => n + 1));
  }, []);
  // Focus mode (docs/focus-mode.md §4): the walk, when one is running.
  const focus = useFocus();
  const focusOn = !!focus;
  const vkey = viewKey(baseView);
  // Progress and celebration (docs/delight-and-focus.md): the observers, the motion gate, and
  // today's counts read once on idle (never on a key path).
  useEffect(() => {
    installFocusDelight();
    ledger.install();
    applyMotion();
    return whenIdle(() => void refreshSummary(), { quietMs: 300 });
  }, []);
  const delightPop = usePopover();
  /** When (and in which view) a user action last took conversations out of a view: a view
   *  reaching zero right after it gets its zero state, and the inbox its milestones. */
  const userRemoval = useRef({ at: 0, view: "" });
  const noteUserRemoval = () => {
    userRemoval.current = { at: Date.now(), view: vkey };
  };
  const [openId, setOpenId] = useState<string | null>(null);
  // B2: warm the views Tab and g are likely to open next. Q3: a list behind a panel (or the
  // Snoozed view) refreshes when shown. An open thread does not count as hidden: the list is the
  // reading view's navigation source (E / J advance through it), so it must stay current.
  const splitIds = useMemo(() => (splitsEnabled(splits) ? splits.map((s) => s.id) : null), [splits]);
  const warm = useMemo(() => prefetchTargets(baseView, splitIds), [baseView, splitIds]);
  const listVisible = panel === null && !(baseView.kind === "role" && baseView.role === "snoozed");
  const { cache, version, restoreBase, resetBase } = useThreadPages(baseView, vkey, asOf, syncing, { visible: listVisible, prefetch: warm });
  // M3 search (SRC-1..3): results replace the list through the same cache; triage, J/K and
  // Enter act on them as in any view. `view` is what actions and projections see.
  const search = useSearchMode({
    cache,
    view: baseView,
    asOf,
    restoreBase,
    resetBase,
    onResults: () => {
      setSel({ index: 0, id: null });
      setChecked(new Map());
    },
  });
  const view = search.active ? SEARCH_VIEW : baseView;
  const savedSel = useRef<Selection | null>(null);
  const closeSearchRef = useRef(search.close);
  closeSearchRef.current = search.close;
  // What the list shows: pages with pending actions folded in.
  const rows = useMemo(() => new ProjectedRows(cache, triage.overlay, view), [cache, version, ov, vkey, snoozeStore.version, search.active, tlV]); // eslint-disable-line react-hooks/exhaustive-deps
  const [sel, setSel] = useState<Selection>({ index: 0, id: null });
  const [checked, setChecked] = useState<Map<string, ThreadRow>>(() => new Map());
  // ACT-4: ⌘A in a view larger than the loaded rows selects every row (refs load aside).
  const [allSel, setAllSel] = useState<AllSelection | null>(null);
  const allRef = useRef(allSel);
  allRef.current = allSel;
  const [palette, setPalette] = useState(false);
  // "?" shortcut sheet: the command ids that were live when it opened (null = closed).
  const [sheet, setSheet] = useState<ReadonlySet<string> | null>(null);
  // AI-7 ask your inbox (⇧A).
  const [asking, setAsking] = useState(false);
  const aiStatus = useAiStatus();
  // AI-8: list summaries are cached per provider and model (the Automatic summaries one); a
  // switch drops the old one's lines.
  const aiScope = aiStatus ? `${activeProvider(aiStatus)}|${jobModel(aiStatus, activeProvider(aiStatus), "auto-summary") ?? ""}` : "";
  useEffect(() => {
    if (aiScope) autoSummaryStore.setScope(aiScope);
  }, [aiScope]);
  // AI-5: the per-account AI switches follow the account list. An account added while
  // automatic AI is on starts with AI off; a removed one loses its switch.
  const accountIdsKey = accountsArr.map((a) => a.id).join(",");
  const aiAccountsSeen = useRef(accountIdsKey);
  useEffect(() => {
    if (aiAccountsSeen.current === accountIdsKey) return;
    aiAccountsSeen.current = accountIdsKey;
    void refreshAiStatus();
  }, [accountIdsKey]);
  const [adding, setAdding] = useState(false);
  const [picker, setPicker] = useState<ThreadRow[] | null>(null);
  const [composer, setComposer] = useState<(ComposeInit & { key: number }) | null>(null);
  const lastTriageAt = useRef(0);
  const now = useToday(version);

  // ── Reading pane (docs/reading-pane.md) ──
  // `openId` keeps its meaning: the conversation owns the keyboard (thread context). In the pane
  // layout it is set only while the pane region is active; `paneId` is what the pane shows (the
  // list cursor's conversation, followed by paneFollow.ts, or `openId`).
  const settingsState = useSettings();
  const paneSetting = readingPaneNow(settingsState);
  const paneListWant = settingsState.values["layout.paneListWidth"] ?? PANE_LIST_DEFAULT;
  const mainRef = useRef<HTMLElement>(null);
  // Measured before the first paint (a layout effect below); false until then, so a window that is
  // too narrow never shows the pane for a frame.
  const [paneFit, setPaneFit] = useState(false);
  const pane = paneSetting && paneFit && !focusOn && panel === null;
  const [followId, setFollowId] = useState<string | null>(null);
  const [follower] = useState(() => new PaneFollower(setFollowId, SEARCH_WARM_QUIET_MS));
  /** The last cursor move came from a held key's auto-repeat (the pane waits for it to stop). */
  const moveRepeat = useRef(false);
  /** Snoozed's cursor (SnoozedView reports it): the pane follows it there. */
  const [snzCursor, setSnzCursor] = useState<string | null>(null);
  const paneId = pane ? (openId ?? followId) : null;
  const paneMarkAfter = settingsState.values["reading.paneMarkReadAfter"];

  // Latest values for callbacks that outlive a render (send-and-mark-done).
  const live = useRef({ rows, view, openId, pane, paneId, paneMarkAfter });
  live.current = { rows, view, openId, pane, paneId, paneMarkAfter };
  /** Something covers the pane (a dialog, or the Insights page): its dwell never marks read
   *  (reading pane §6). Set below, where `modal` is worked out. */
  const paneCovered = useRef(false);

  // Bench hook (dev and bench builds only): check the first `n` rows of the list, loading
  // pages as needed (bench/ui/run.mjs, ui.bulk_done_*). Returns how many were checked.
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const w = window as unknown as { __pgSelectFirst?: (n: number) => Promise<number> };
    w.__pgSelectFirst = async (n: number) => {
      const got = new Map<string, ThreadRow>();
      for (let i = 0; i < n && got.size < n; i += 100) {
        const end = Math.min(n, i + 100);
        void live.current.rows.ensure(i, end);
        for (let t = 0; t < 50 && !(live.current.rows.isLoaded(i) && live.current.rows.isLoaded(end - 1)); t++) {
          await new Promise((r) => setTimeout(r, 20));
          void live.current.rows.ensure(i, end);
        }
        for (let k = i; k < end; k++) {
          const r = live.current.rows.get(k);
          if (r) got.set(r.id, r);
        }
      }
      setChecked(got);
      return got.size;
    };
    return () => {
      delete w.__pgSelectFirst;
    };
  }, []);

  // Thread-detail cache invalidation runs app-wide.
  useEffect(() => onThreadChanges(() => {}), []);
  // READ-3: re-render cached conversations when "people you know" changes. Installed at app
  // start (the launch build's event usually comes before any conversation is open).
  useEffect(() => installImageTrustRefresh(readingApi.onImageTrust, () => readingApi.imageTrustInfo().then((i) => i.ready)), []);
  // Warm the From list so the composer's From is right on first paint.
  useEffect(() => void loadIdentities().catch(() => {}), []);
  useIdentitiesFollowAccounts(accountsArr.map((a) => a.id));

  const setView = useCallback((v: View) => {
    // Another view (G I, the sidebar, a split tab, a notification, the native menu): Insights
    // leaves for it, and the walk ends.
    insightsStore.hide();
    if (focusStore.active) focusStore.exit();
    closeSearchRef.current();
    setPanel(null);
    setViewState((prev) => (viewKey(prev) === viewKey(v) ? prev : v));
    setSel({ index: 0, id: null });
    setOpenId(null);
    setChecked(new Map());
  }, []);

  // NAV-2: keep the selection on the same thread across live updates. If the
  // id isn't in the loaded pages, keep the cursor index *and* the id: a refresh
  // can briefly miss a thread that moved across a page boundary, and the
  // selection must come back to it rather than jump to a neighbour.
  useLayoutEffect(() => {
    const total = rows.total;
    if (total === null) return;
    setSel((prev) => {
      if (total === 0) return prev.index === 0 && prev.id === null ? prev : { index: 0, id: null };
      if (prev.id) {
        if (rows.get(prev.index)?.id === prev.id) return prev;
        const found = rows.findIndex((r) => r.id === prev.id);
        if (found >= 0) return { index: found, id: prev.id };
        const index = Math.min(prev.index, total - 1);
        return index === prev.index ? prev : { index, id: prev.id };
      }
      const index = Math.min(prev.index, total - 1);
      const row = rows.get(index);
      if (!row) return prev;
      return row.id === prev.id && index === prev.index ? prev : { index, id: row.id };
    });
  }, [rows]);

  // ACT-4: "all" belongs to the view (and query) it was made in and lives as long as a
  // selection does; rows scrolled into view while everything is selected show checked.
  const selKey = `${vkey}|${search.active ? `search:${search.session?.text ?? ""}` : ""}`;
  useEffect(() => {
    if (allSel && (!checked.size || allSel.key !== selKey)) setAllSel(null);
  }, [checked, allSel, selKey]);
  // A Rust selection that ends unused (Esc, another view, a new ⌘A) is dropped there.
  const prevAll = useRef<AllSelection | null>(null);
  useEffect(() => {
    const prev = prevAll.current;
    prevAll.current = allSel;
    if (!prev?.summary || prev.used || prev.summary === allSel?.summary) return;
    prev.summary.then((s) => api.bulkDrop(s.handle), () => {}).catch(() => {});
  }, [allSel]);
  useEffect(() => {
    if (!allSel || openId) return;
    const missing = rows.loadedRows().filter((r) => !checked.has(r.id) && !allSel.excluded.has(r.id));
    if (missing.length) setChecked((prev) => new Map([...prev, ...missing.map((r) => [r.id, r] as const)]));
  }, [rows, allSel, checked, openId]);

  // Q4: the direction the cursor last moved (prefetch runs ahead of it).
  const travel = useRef(1);
  // P1: mark read on open (a setting, default on): optimistic through the overlay, quiet (no
  // toast, no sync-indicator entry if refused), kept out of Z's history (Z after E in a thread
  // undoes the E); U marks it unread again. It runs when the conversation is actually on
  // screen (ThreadView onShown), whatever opened it (Enter, J/K, after an action, Snoozed, an
  // AI answer's source, Drafts); threads skipped past with J and prefetches are never marked.
  const markReadOnOpen = settingsState.values["reading.markReadOnOpen"] !== false;
  const markReadOnOpenRef = useRef(markReadOnOpen);
  markReadOnOpenRef.current = markReadOnOpen;
  const markRead = (id: string) => {
    const r = live.current.rows;
    const at = r.get(sel.index)?.id === id ? sel.index : r.indexOf(id);
    const row = at >= 0 ? r.get(at) : (focusRow(id) ?? rowFromDetail(id));
    if (!row?.unread) return;
    try {
      triage.run(triage.actions.setUnread([row], live.current.view, false), { undoable: false, quiet: true });
    } catch {
      /* not possible here: leave it unread */
    }
  };
  const markReadRef = useRef(markRead);
  markReadRef.current = markRead;
  // Reading pane §6: a conversation previewed beside the list counts as read after it has been
  // on screen `reading.paneMarkReadAfter` seconds (the window visible); moving on, U, a modal or
  // a layout switch cancels it.
  // While the caret is in the search field the top hit only previews: typing a query and
  // pausing is not reading it. The dwell waits until the field is left (submit, J, a click).
  const [dwell] = useState(
    () =>
      new DwellTimer((id) => {
        const l = live.current;
        if (!(l.pane && !l.openId && l.paneId === id) || paneCovered.current) return;
        if (typingInList()) return dwell.start(id, Math.max(0.5, l.paneMarkAfter ?? 0));
        markReadRef.current(id);
      }),
  );
  /** The conversation marked read on open for the current showing (one mark per open, however
   *  it was opened: onShown, ↵ on a conversation already beside the list, a click into the pane). */
  const markedOpen = useRef<string | null>(null);
  const markOpenRead = (id: string) => {
    if (markedOpen.current === id) return;
    markedOpen.current = id;
    markRead(id);
  };
  const onThreadShown = (id: string) => {
    if (!markReadOnOpen) return;
    const l = live.current;
    if (id === l.openId) return markOpenRead(id);
    if (l.pane && !l.openId && id === l.paneId && !paneCovered.current) dwell.start(id, paneMarkAfter);
  };

  /** A focus queue row with every pending change on it (the list may not hold that row). */
  const focusRow = (id: string): ThreadRow | null => {
    const r = focusStore.session?.row(id);
    if (!r) return null;
    return ProjectedRows.current([r], triage.overlay, live.current.view).get(id) ?? r;
  };

  const move = (delta: number) => {
    // Focus: J skips (it stays where it is), K goes back to the previous undecided one.
    if (focusStore.active) {
      if (delta > 0) focusStore.skip();
      else focusStore.back();
      return true;
    }
    const total = rows.total;
    if (!total) return true;
    const index = Math.max(0, Math.min(total - 1, sel.index + delta));
    if (index === sel.index) return true;
    const row = rows.get(index);
    if (!row) {
      void rows.ensure(index, index + 1);
      return true;
    }
    travel.current = delta < 0 ? -1 : 1;
    moveRepeat.current = keymap.currentRepeat;
    setSel({ index, id: row.id });
    if (openId) setOpenId(row.id);
    return true;
  };

  /** Reading pane: a click on a row shows it beside the list, now; the keyboard stays in the list. */
  const previewAt = useCallback((index: number) => {
    const row = live.current.rows.get(index);
    if (!row) return;
    moveRepeat.current = false;
    setSel({ index, id: row.id });
  }, []);
  const openAt = useCallback(
    (index: number) => {
      const row = live.current.rows.get(index);
      if (!row) return;
      // CMP-7: in Drafts, opening a draft resumes it in the composer (no draft: the thread).
      if (live.current.view.kind === "role" && live.current.view.role === "drafts") {
        setSel({ index, id: row.id });
        void resumeDraftInThread(row.id).then((d) => {
          if (d === undefined) setOpenId(row.id);
          else resumeRef.current(d);
        });
        return;
      }
      setSel({ index, id: row.id });
      setOpenId(row.id);
      // The list (and its checkboxes) is hidden now: keys act on the open thread only.
      setChecked((prev) => (prev.size ? new Map() : prev));
      clearReturnedBadge([row.id]);
      // Reading pane: ↵ / O / Space moves into a conversation already on screen (no new onShown);
      // the region effect below marks it read at once (P1). A server-only row downloads now.
      if (live.current.pane) follower.set(row.id);
    },
    [], // stable (reads the latest rows), so memoised rows skip re-rendering (Q3)
  );

  /** Rows an action applies to: the open thread, else the selection, else the cursor row.
   *  A selection only counts while the list it was made in is on screen. */
  const targetRows = (): ThreadRow[] => {
    if (checked.size && !openId) {
      const loaded = new Map(rows.loadedRows().map((r) => [r.id, r] as const));
      // Rows checked on pages since evicted: their snapshot with the pending patches on it, or a
      // second S would see them unstarred and star again instead of toggling back.
      const gone = [...checked.values()].filter((r) => !loaded.has(r.id));
      const now = gone.length ? ProjectedRows.current(gone, triage.overlay, view) : null;
      return [...checked.values()].map((r) => loaded.get(r.id) ?? now?.get(r.id) ?? r);
    }
    const id = openId ?? rows.get(sel.index)?.id;
    if (!id) return [];
    const at = rows.get(sel.index);
    if (at?.id === id) return [at];
    const i = rows.findIndex((r) => r.id === id);
    const r = i >= 0 ? rows.get(i)! : (focusRow(id) ?? rowFromDetail(id));
    return r ? [r] : [];
  };

  /** ACT-4: everything is selected in the list on screen (the selection), else null. */
  const allActive = (): AllSelection | null => {
    const all = allRef.current;
    return all && !openId && checked.size && all.key === selKey ? all : null;
  };
  /** The selection is used up (the action, picker or snooze holds what it needs). */
  const endAll = () => {
    if (allRef.current) allRef.current.used = true;
    allRef.current = null;
    setAllSel(null);
    setChecked(new Map());
  };
  /** E pressed right after ⌘A, while Rust is still reading the selection (see actOnAll). */
  const pendingAll = useRef<{ cancelled: boolean; release: (() => void) | null } | null>(null);

  /**
   * ACT-4: `make` on every row of the selection. At once on the rows the list holds; the rest
   * by predicate (rows loaded later) and in Rust (bulk_queue). `accountId`: one account only.
   */
  const actOnAll = (all: AllSelection, make: Make, opts: ActOpts = {}, accountId?: string): boolean => {
    const loaded = targetRows();
    const origin = opts.origin ?? view;
    if (all.resolved) {
      endAll();
      actRef.current(make, loaded, { ...opts, origin }, bulkSelection(all, all.resolved, loaded, accountId));
      return true;
    }
    // Rust has not answered yet (tens of ms): show the action on the loaded rows now, run it
    // on everything when the selection is in. Z meanwhile cancels it.
    let release: (() => void) | null = null;
    try {
      const mine = accountId ? loaded.filter((r) => r.accountId === accountId) : loaded;
      release = triage.hold(make(mine, origin), accountId ? {} : { view: origin });
    } catch {
      /* reported when it runs */
    }
    const job = { cancelled: false, release };
    pendingAll.current = job;
    endAll();
    all.summary!.then(
      (s) => {
        release?.();
        if (job.cancelled) return;
        if (pendingAll.current === job) pendingAll.current = null;
        actRef.current(make, loaded, { ...opts, origin }, bulkSelection(all, s, loaded, accountId));
      },
      (e) => {
        release?.();
        if (pendingAll.current === job) pendingAll.current = null;
        if (!job.cancelled) showToast({ tone: "danger", text: "Couldn’t select every conversation", detail: errMsg(e) });
      },
    );
    return true;
  };

  /**
   * Every row of the selection as rows, for what is not an engine task (snooze, mute) and for a
   * search (no Rust selection): the rows a pending action or a snooze already took out of the
   * view are left out, as the list does (ProjectedRows).
   */
  const allRows = (all: AllSelection): Promise<ThreadRow[]> => {
    const loaded = new Map(live.current.rows.loadedRows().map((r) => [r.id, r]));
    const hideSnoozed = snoozeStore.hiddenCount() > 0 && !(view.kind === "role" && view.role === "snoozed");
    const v = view;
    const visible = (rs: readonly ThreadRow[]) => {
      const shown = triage.overlay.project(rs, v, all.asOf, { offset: 0, atEnd: true });
      return hideSnoozed ? shown.filter((r) => !snoozeStore.isHidden(r.id)) : shown;
    };
    const refs = all.summary ? all.summary.then((s) => api.bulkRows(s.handle, [...all.excluded])) : all.refs;
    return refs.then((rs) => allTargets(all, rs, (id) => loaded.get(id), visible));
  };

  /**
   * Run `use` on the rows an action applies to. With everything selected (ACT-4) that is every
   * row of the view, once they are in; otherwise targetRows().
   */
  const withTargets = (use: (targets: ThreadRow[]) => void): boolean => {
    const all = allActive();
    if (!all) {
      use(targetRows());
      return true;
    }
    endAll();
    allRows(all).then(use, (e) => showToast({ tone: "danger", text: "Couldn’t load the whole selection", detail: errMsg(e) }));
    return true;
  };
  /** Snoozed's order (soonest first), reported by SnoozedView while it is the view. */
  const snoozedOrder = useRef<string[]>([]);
  const actRef = useRef<(make: Make, targets: ThreadRow[], opts?: ActOpts, bulk?: BulkSelection) => Action | null>(() => null);
  /** act() on the current targets (every row of the view when all are selected). */
  const actOn = (make: Make) => {
    const all = allActive();
    if (all?.summary) return actOnAll(all, make);
    return withTargets((t) => void actRef.current(make, t));
  };

  /** Apply an action on screen now, queue it, and move the cursor past removed rows (NAV-2). */
  const act = (make: Make, targets = targetRows()) => {
    doAct(make, targets);
    return true;
  };
  /** act(), answering the action that ran (null: no targets, or it does not apply here;
   *  `quiet`: without the "Can’t do that here" toast). `text` replaces the undo toast's label. */
  const doAct = (make: Make, targets: ThreadRow[], opts: ActOpts = {}, bulk?: BulkSelection): Action | null => {
    if (!targets.length && !bulk) return null;
    const before = rows.loadedRows().map((r) => r.id);
    let action: Action;
    try {
      action = make(bulk ?? targets, opts.origin ?? view);
      triage.run(action);
    } catch (e) {
      if (!opts.quiet) showToast({ tone: "danger", text: "Can’t do that here", detail: errMsg(e) });
      return null;
    }
    lastTriageAt.current = Date.now();
    pendingDiscard.current?.newer.add(action);
    // Activity (docs/delight-and-focus.md §6): the triage commit point.
    const credit = opts.credit ?? CREDIT[action.kind];
    if (credit) {
      const ids = bulk ? bulk.loaded.map((r) => r.id) : targets.map((t) => t.id);
      ledger.record(credit, focusStore.active ? "focus" : openId ? "thread" : "list", bulk || ids.length > 1 ? "bulk" : currentVia(), ids, bulk ? bulkCount(bulk.bulk) : ids.length);
      noteUserRemoval();
    }
    clearReturnedBadge(targets.map((t) => t.id));
    const after = new ProjectedRows(cache, triage.overlay, view);
    // One pass over the loaded rows (a select-all target list can be the whole view).
    const stillShown = new Set(after.loadedRows().map((r) => r.id));
    // A target on a page that isn't loaded (a selection made while scrolling, pages since
    // evicted) is not "removed" for being absent: S on 1,000 checked rows must keep all 1,000
    // checked. Those rows are judged by the overlay instead.
    const loadedBefore = new Set(before);
    const unloaded = targets.filter((t) => !stillShown.has(t.id) && !loadedBefore.has(t.id));
    const kept = unloaded.length ? ProjectedRows.current(unloaded, triage.overlay, view) : null;
    const removed = new Set(targets.map((t) => t.id).filter((id) => !stillShown.has(id) && !kept?.has(id)));
    if (bulk) for (const id of before) if (!stillShown.has(id)) removed.add(id);
    if (removed.size) {
      const cursor = openId ?? rows.get(sel.index)?.id ?? null;
      const next = selectionAfterRemoval(before, removed, { cursor, selected: new Set(checked.keys()) });
      const idx = next.cursor ? after.indexOf(next.cursor) : -1;
      setSel(idx >= 0 ? { index: idx, id: next.cursor } : { index: Math.max(0, Math.min(sel.index, (after.total ?? 1) - 1)), id: null });
      setChecked((prev) => {
        if (!prev.size) return prev;
        const m = new Map(prev);
        for (const id of removed) m.delete(id);
        return m;
      });
      if (openId && removed.has(openId)) {
        // Focus: a decision; the walk opens the next conversation (its order, not the list's).
        if (focusStore.active) {
          // Not part of the walk (opened from an answer's source): back to the walk's own.
          if (!focusStore.decide(openId, opts.focusDecision ?? "done")) setOpenId(focusStore.session?.currentId ?? null);
        }
        // Opened from Snoozed: the next conversation is the next snoozed one (the order J / K
        // step through), not the next row of the role view behind it. None left: back to Snoozed.
        else if (view.kind === "role" && view.role === "snoozed") setOpenId(nextSnoozed(snoozedOrder.current, openId, removed));
        else setOpenId(idx >= 0 ? next.cursor : null);
      }
    }
    // Focus: done / trash / spam / move are decisions even where the row stays listed (a label
    // view keeps an archived conversation).
    if (focusStore.active && openId && !removed.has(openId) && targets.some((t) => t.id === openId) && FOCUS_DECIDES.has(action.kind)) {
      focusStore.decide(openId, opts.focusDecision ?? "done");
    }
    // E is quiet only when the row left the list (search, All mail, Starred keep it: say so).
    if (opts.silent || quietAction(action, { text: opts.text, removed: removed.size })) {
      quietActions.add(action);
      // P4: routine E/S/U say nothing; an older action's undo toast would now be wrong (Z
      // undoes this one), so it goes.
      undoToastAction = null;
      dismissToastKey("undo");
      return action;
    }
    undoToastAction = action;
    showToast({
      key: "undo",
      text: opts.text ?? shortLabel(action.label),
      keys: ["Z"],
      keysLabel: "to undo",
      action: { label: "Undo", run: () => void undo() },
    });
    return action;
  };

  actRef.current = doAct;

  const discardIsNewestRef = useRef<() => boolean>(() => false);
  const restoreDiscardRef = useRef<() => boolean>(() => false);
  const discardUncoveredRef = useRef<() => void>(() => {});
  const undo = () => {
    const covered = !discardIsNewestRef.current();
    const r = undoStep();
    // Z took off the last action newer than a pending discard: the next Z brings the draft back.
    if (covered) discardUncoveredRef.current();
    return r;
  };
  const undoStep = () => {
    // ⌘⇧⌫ discarded a draft and nothing newer is left to undo: bring it back.
    if (discardIsNewestRef.current()) return restoreDiscardRef.current();
    // E right after ⌘A, not sent yet: cancel it.
    const pending = pendingAll.current;
    if (pending) {
      pending.cancelled = true;
      pending.release?.();
      pendingAll.current = null;
      showToast({ key: "undo", text: "Undone", ttl: 1500 });
      return true;
    }
    const snoozedAt = lastRemindAt();
    // Think later (T / ⌥T) newer than anything else Z could undo: the pile goes back as it was;
    // in focus, the walk goes back to that conversation.
    const tl = lastThinkLaterAt();
    if (
      tl &&
      tl > lastTriageAt.current &&
      tl > snoozedAt &&
      tl > (latestHeldSend()?.at ?? 0) &&
      tl > (lastMute()?.at ?? 0) &&
      tl > (latestPendingUnsubscribe()?.at ?? 0)
    ) {
      const ids = undoThinkLater();
      if (ids) {
        ledger.reverse(ids, ["thinking"]);
        focusStore.undecide(ids);
      }
      return true;
    }
    // P5: a one-click unsubscribe still held for its undo window, newer than anything else Z
    // could undo, is dropped before it leaves the machine.
    const unsub = latestPendingUnsubscribe();
    if (unsub && unsub.at > lastTriageAt.current && unsub.at > snoozedAt && unsub.at > (latestHeldSend()?.at ?? 0) && unsub.at > (lastMute()?.at ?? 0)) {
      return cancelUnsubscribe(unsub.messageId);
    }
    // ACT-6: a mute that archived nothing (so lastTriageAt did not move) and is newer than the
    // last snooze and held send goes first; otherwise Z would undo one of those older actions.
    if (muteAloneIsNewest(lastMute(), lastTriageAt.current, snoozedAt, latestHeldSend()?.at ?? 0)) {
      const n = lastMute()!.rows.length;
      ledger.reverse(lastMute()!.rows.map((r) => r.id), ["muted"]);
      void undoLastMute().catch((e) => showToast({ tone: "danger", text: "Couldn’t unmute", detail: errMsg(e) }));
      showToast({ key: "undo", text: n === 1 ? "Unmuted" : `Unmuted ${n}`, ttl: 2500 });
      return true;
    }
    if (snoozedAt && snoozedAt > lastTriageAt.current && snoozedAt > (latestHeldSend()?.at ?? 0)) {
      // Focus: back to the conversation given a reminder.
      const snoozedIds = snoozeStore.last?.threadIds ?? [];
      ledger.reverse(snoozedIds, ["snoozed"]);
      focusStore.undecide(snoozedIds);
      // The rows come back at once; the requery follows (the cancel moves them back on the server).
      void undoLastRemind().then(() => {
        noteViewChange(null);
        return cache.refresh();
      });
      return true;
    }
    const held = latestHeldSend();
    // CMP-8: a send and the mark done its key applied are one step: Z inside the window takes
    // back both (the conversation comes back and opens again, the draft reopens).
    if (held?.doneAction && triage.overlay.newestAction === held.doneAction) {
      void undoSendAndDone(held.id);
      return true;
    }
    // Newer than whatever Z would undo next (not lastTriageAt: that is not wound back when Z
    // undoes an action, so an older archive would win over a newer send).
    if (held && held.at > triage.overlay.newestAt) {
      void undoSend(held.id);
      return true;
    }
    // ACT-6: Z after a mute unmutes. A mute that archived nothing is undone on its own; one
    // that archived is undone together with its archive, whenever Z reaches that archive.
    const unmuteFailed = (e: unknown) => showToast({ tone: "danger", text: "Couldn’t unmute", detail: errMsg(e) });
    const mute = lastMute();
    const plan = muteUndoPlan(mute, lastTriageAt.current);
    const unmuteOnly = () => {
      if (mute) ledger.reverse(mute.rows.map((r) => r.id), ["muted"]);
      void undoLastMute().catch(unmuteFailed);
      showToast({ key: "undo", text: mute!.rows.length === 1 ? "Unmuted" : `Unmuted ${mute!.rows.length}`, ttl: 2500 });
      return true;
    };
    if (mute && plan === "mute") return unmuteOnly();
    const r = triage.undo();
    if (!r) {
      // The archive of the newest mute is no longer in the history (it failed): still unmute.
      if (mute && plan === "mute+archive") return unmuteOnly();
      if (held) void undoSend(held.id);
      else if (!restoreDiscardRef.current()) showToast({ key: "undo", text: "Nothing to undo", ttl: 1500 });
      return true;
    }
    // A send's mark done undone on its own: its send no longer takes it back or restores it.
    unlinkDone(r.undone);
    const unmuted = takeMuteOf(r.undone);
    if (unmuted) void setMuted(unmuted, false).catch(unmuteFailed);
    // Focus: the walk goes back to the conversation whose decision this undid; Z takes the
    // activity credit back.
    const undoneIds = r.undone.targets.map((t) => t.threadId);
    const undoneKind = CREDIT[r.undone.kind];
    ledger.reverse(undoneIds, unmuted ? ["muted"] : undoneKind ? [undoneKind] : []);
    focusStore.undecide(undoneIds);
    // Put the cursor back on the first conversation that came back.
    const after = new ProjectedRows(cache, triage.overlay, view);
    const first = r.undone.targets[0]?.threadId;
    const idx = first ? after.indexOf(first) : -1;
    // P4: undoing a routine E/S/U is as quiet as doing it, when the row is back on screen.
    const restoredShown = idx >= 0 || (openId != null && r.undone.targets.some((t) => t.threadId === openId));
    if (!unmuted && quietUndo({ wasQuiet: quietActions.has(r.undone), restoredShown })) dismissToastKey("undo");
    else showToast({ key: "undo", text: unmuted ? "Undone: unmuted and put back" : `Undone: ${shortLabel(r.undone.label)}`, ttl: 2500 });
    if (idx >= 0 && !openId) setSel({ index: idx, id: first! });
    return true;
  };

  const a = () => triage.actions;
  const onRowAction = useRef<(index: number, k: RowAction) => void>(() => {});
  onRowAction.current = (index, k) => {
    const row = rows.get(index);
    if (!row) return;
    const make: Make = (t, o) =>
      k === "archive" ? a().archive(t, o) : k === "trash" ? a().trash(t, o) : k === "star" ? a().toggleStar(t, o) : a().toggleUnread(t, o);
    if (checked.has(row.id)) {
      actOn(make);
      return;
    }
    setSel({ index, id: row.id });
    act(make, [row]);
  };
  const rowAction = useCallback((i: number, k: RowAction) => onRowAction.current(i, k), []);

  const toggleCheck = (index: number) => {
    const row = rows.get(index);
    if (!row) return;
    const all = allRef.current;
    if (all) {
      // Everything is selected: X leaves this row out (or puts it back).
      const excluded = new Set(all.excluded);
      if (checked.has(row.id)) excluded.add(row.id);
      else excluded.delete(row.id);
      setAllSel({ ...all, excluded });
    }
    setChecked((prev) => {
      const m = new Map(prev);
      if (m.has(row.id)) m.delete(row.id);
      else m.set(row.id, row);
      return m;
    });
  };
  const toggleCheckRef = useRef(toggleCheck);
  toggleCheckRef.current = toggleCheck;
  const onToggleCheck = useCallback((i: number) => toggleCheckRef.current(i), []);

  const extend = (delta: number) => {
    const cur = rows.get(sel.index);
    const index = Math.max(0, Math.min((rows.total ?? 1) - 1, sel.index + delta));
    const next = rows.get(index);
    setChecked((prev) => {
      const m = new Map(prev);
      if (cur) m.set(cur.id, cur);
      if (next) m.set(next.id, next);
      return m;
    });
    if (next) setSel({ index, id: next.id });
    return true;
  };

  /** ACT-4 ⌘A: every conversation in the view. The loaded rows show checked at once; when the
   *  view has more, their light refs load aside (never into the list's cache, §7.3.3). */
  const selectAll = () => {
    const total = rows.total ?? 0;
    const loaded = rows.loadedRows();
    setChecked(new Map(loaded.map((r) => [r.id, r])));
    if (total <= loaded.length) {
      setAllSel(null);
      return true;
    }
    const v = view;
    if (search.active) {
      // A search has no order snapshot in Rust: page its results.
      setAllSel(startSelectAll(selKey, total, () => cache.fetchRows(0, Infinity), triage.overlay.version));
      return true;
    }
    // Rust keeps the selection; leave out what a pending change or a snooze already took out.
    const hidden = triage.overlay.hiddenIn(v);
    const skip = [...hidden.ids, ...snoozeStore.hiddenIds()];
    // Mail newer than the top of the list on screen is not selected (Rust leaves it out). The
    // cache may hold only later pages: then the top is unknown and Rust takes the whole view.
    const top = rows.get(0) ? loaded.reduce((m, r) => Math.max(m, r.lastMessageAt), 0) : null;
    const cutoff = top ?? Infinity;
    const all = startBulkSelectAll(selKey, overlayViewKey(v), total, cutoff, () => api.bulkSelect(v, skip, hidden.handles, top), triage.overlay.version);
    // The count in the bar becomes Rust's once it is in.
    all.summary!.then(() => setAllSel((cur) => (cur && cur.summary === all.summary ? { ...cur, total: all.total, resolved: all.resolved } : cur)), () => {});
    setAllSel(all);
    return true;
  };

  // ── compose (CMP-1) ──
  const keySeq = useRef(0);
  // The late-send prompt is up: no composer opens under it (⌘↵ there would send the wrong
  // message). The prompt is answered first; a mailto: draft waits in Drafts.
  const lateUp = useLateShown();
  const lateBlocks = () => {
    if (!lateShown.get()) return false;
    showToast({ key: "late-first", text: "Answer the held send first", detail: "Send it now, keep it scheduled or edit it.", ttl: 3000 });
    return true;
  };
  const openComposer = (kind: ComposeKind, threadId?: string, messageId?: string, chip?: ChipComposeInit) => {
    if (lateBlocks()) return true;
    if (composer && !composer.reopen) {
      // One composer at a time: bring the open one back into focus.
      document.querySelector<HTMLElement>(".composer [contenteditable], .composer input")?.focus();
      return true;
    }
    if (threadId) prefetchThread(threadId);
    // Reading pane: replying to (or forwarding) the conversation previewed beside the list reads it.
    if (threadId && live.current.pane && !live.current.openId && markReadOnOpen) {
      dwell.cancel();
      markRead(threadId);
    }
    const acc = threadId ? (peekThread(threadId)?.accountId ?? rows.get(sel.index)?.accountId) : undefined;
    setComposer({ key: ++keySeq.current, kind, threadId, messageId, accountId: acc, openedAt: performance.now(), ...(chip ? { chip } : {}) });
    return true;
  };
  // A message header's Reply / Reply all / Forward (ThreadView): that message of the open
  // conversation. The newest message's buttons run the keymap commands instead.
  const openComposerRef = useRef(openComposer);
  openComposerRef.current = openComposer;
  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent<{ kind: ComposeKind; threadId: string; messageId?: string; chip?: ChipComposeInit; reopen?: DraftState }>).detail;
      // Answer chips (src/features/chips/pickChip.ts): a chip's reply, or its kept draft again.
      if (d?.reopen) resumeRef.current(d.reopen, d.chip);
      else if (d?.threadId) openComposerRef.current(d.kind, d.threadId, d.messageId, d.chip);
    };
    window.addEventListener("pg:compose", on);
    return () => window.removeEventListener("pg:compose", on);
  }, []);
  const replyTarget = () => openId ?? rows.get(sel.index)?.id;
  /** The open conversation's message R / Enter / F act on when not its latest (ThreadView:
   *  the message ⌥↑ / ⌥↓ made current). */
  const replyMsg = useRef<{ tid: string; id: string } | null>(null);
  const onReplyTarget = useCallback((tid: string, id: string | null) => {
    replyMsg.current = id ? { tid, id } : replyMsg.current?.tid === tid ? null : replyMsg.current;
  }, []);
  const replyMsgFor = (threadId: string) => (threadId === (openId ?? paneId) && replyMsg.current?.tid === threadId ? replyMsg.current.id : undefined);

  const reopenDraft = (d: DraftState, chip?: ChipComposeInit) =>
    setComposer({ key: ++keySeq.current, kind: d.kind, threadId: d.threadId ?? undefined, accountId: d.accountId, reopen: d, openedAt: performance.now(), ...(chip ? { chip } : {}) });

  // CMP-7: resume a saved draft (a draft in a thread, a row in Drafts, a crash-recovered
  // one). An open composer is never replaced: its unsaved edits would be lost.
  const composerOpen = useRef(false);
  composerOpen.current = !!composer;
  const resumeDraft = (d: DraftState | null | undefined, chip?: ChipComposeInit) => {
    if (!d) return;
    if (composerOpen.current) {
      showToast({ text: "Finish or close the open draft first", detail: "Esc keeps it in Drafts.", ttl: 3000 });
      document.querySelector<HTMLElement>(".composer [contenteditable], .composer input")?.focus();
      return;
    }
    reopenDraft(d, chip);
  };
  const resumeRef = useRef(resumeDraft);
  resumeRef.current = resumeDraft;
  // SND-3/5: Edit took a send out of the outbox and hands back its draft. An open composer is
  // never replaced (its edits would be lost, and the send would vanish unseen): say where it is.
  const reopenScheduled = (d: DraftState) => {
    if (!composerOpen.current) {
      reopenDraft(d);
      return;
    }
    showToast({
      tone: "danger",
      text: `“${d.subject || "(no subject)"}” is no longer scheduled`,
      detail: "It’s in Drafts. Finish the open draft, then open it to send or schedule it again.",
      action: { label: "Open", run: () => resumeRef.current(d) },
      ttl: 8000,
    });
  };
  useEffect(() => {
    void offerRecoveredDrafts((d) => resumeRef.current(d));
    const on = (e: Event) => {
      const id = (e as CustomEvent<string>).detail;
      if (id) void resumeDraftMessage(id).then((d) => resumeRef.current(d));
    };
    window.addEventListener("pg:resume-draft", on);
    return () => window.removeEventListener("pg:resume-draft", on);
  }, []);

  /** CMP-8: put a conversation marked done by Send back. While its mark done is still the
   *  newest action it is simply undone; otherwise a compensating move back to the inbox runs
   *  (Gmail: add the inbox label; M365: out of Archive into Inbox). Never navigates unless
   *  `reopen` (the user undid the send): then the conversation opens again, or the list
   *  cursor goes back to its row. */
  const restoreDone = (done: Action, row: ThreadRow, wasOpen: boolean, reopen: boolean) => {
    // Focus: a failure (not `reopen`) takes the decision back without moving the walk.
    const focusOpts = { stay: !reopen };
    // The conversation is back: its "done" (and a reply credited at the send) is taken back.
    ledger.reverse([row.id], ["done", "replied"]);
    if (triage.overlay.newestAction === done) {
      const r = triage.undo();
      if (r) focusStore.undecide(r.undone.targets.map((t) => t.threadId), focusOpts);
    } else {
      // Put right by a compensating move below: Z must never reach (and "undo") it again.
      triage.overlay.dropUndo(done);
      focusStore.undecide([row.id], focusOpts);
      const inbox = mailboxes.find((m) => m.accountId === row.accountId && m.role === "inbox");
      const archive = mailboxes.find((m) => m.accountId === row.accountId && m.role === "archive" && m.kind === "folder");
      try {
        if (!inbox) throw new Error("no inbox");
        const back =
          inbox.kind === "label"
            ? triage.actions.changeLabels([row], { kind: "role", role: "all" }, [inbox], [])
            : triage.actions.moveTo([row], archive ? { kind: "mailbox", id: archive.id } : { kind: "role", role: "all" }, inbox);
        triage.run(back, { undoable: false });
      } catch (e) {
        showToast({ tone: "danger", text: "Couldn’t put the conversation back in your inbox", detail: errMsg(e) });
      }
    }
    if (!reopen) return;
    dismissToastKey("undo");
    if (wasOpen) setOpenId(row.id);
    else {
      const idx = new ProjectedRows(cache, triage.overlay, live.current.view).indexOf(row.id);
      if (idx >= 0) setSel({ index: idx, id: row.id });
    }
  };

  /** CMP-8: the conversation a send marks done is in the inbox now (or snoozed / on the Think
   *  later pile: `pile`, the view it was opened from). `listed`: a row of the inbox view on
   *  screen. Otherwise the row's own categories say (a row without them, e.g. built from an
   *  open conversation, is not marked done). */
  const doneEligible = (row: ThreadRow, listed: boolean, pile: boolean) => {
    if (pile || (listed && inboxLike)) return true;
    const cats = row.categoryIds;
    return !!cats && mailboxes.some((m) => m.accountId === row.accountId && m.role === "inbox" && cats.includes(m.id));
  };
  const onSend = (req: SendRequest) => {
    setComposer(null);
    const sentFrom = focusStore.active ? "focus" : "thread";
    const sentVia = currentVia();
    const focusCurrent = !!req.threadId && focusStore.session?.currentId === req.threadId;
    // CMP-8: mark done is applied now, on the keypress, through the same path as E: the view
    // moves on (next row, next snoozed, the focus walk) or stays where the row stays listed.
    // A send's release never navigates.
    let doneAction: Action | null = null;
    let restore: SendHooks["restoreDone"];
    if (req.markDone && req.threadId) {
      const id = req.threadId;
      const listed = rows.loadedRows().find((x) => x.id === id);
      const row = listed ?? focusRow(id) ?? rowFromDetail(id);
      const wasOpen = openId === id;
      // Snoozed and Think later: the row leaves that view and the view moves on, as E does there.
      const pile = view.kind === "role" && (view.role === "snoozed" || view.role === "thinklater");
      // Only a conversation in the inbox (or on a pile) is marked done: a reply to one already
      // archived (search, All mail, a label) just sends, and nothing ever moves it into the inbox.
      if (row && doneEligible(row, !!listed, pile)) {
        const origin: View = pile ? view : INBOX_VIEW;
        doneAction = actRef.current((t, o) => a().archive(t, o), [row], { quiet: true, silent: true, origin, focusDecision: "replied" });
        const done = doneAction;
        if (done) restore = ({ reopen }) => restoreDone(done, row, wasOpen, reopen);
      }
    }
    // Focus: a reply (or forward) sent from the conversation on screen is its decision; the
    // walk moves on once (doAct already did when it marked it done). Z on that send brings the
    // walk back to it.
    let focusUndone: (() => void) | undefined;
    if (focusCurrent && focusStore.session?.currentId === req.threadId) {
      const tid = req.threadId!;
      focusStore.decide(tid, "replied");
      focusUndone = () => focusStore.undecide([tid]);
    }
    void sendDraft(req, {
      // An undone (or failed) send reopens with its chip context, and the chip row is live again.
      reopen: (d) => reopenDraft(d, req.chip),
      doneAction,
      restoreDone: restore,
      onUndone: () => {
        focusUndone?.();
        req.onUndone?.();
      },
      // Answer chips' "sent" learning event, once the undo window is over. Never navigates.
      // Activity: a reply counts at the actual send (one undone in the window never does).
      onReleased: () => {
        if (req.threadId) ledger.record("replied", sentFrom, sentVia, [req.threadId]);
        // Insights: the words of his own part of what was sent (docs/insights.md §5.1).
        if (req.ownWords) ledger.recordAuto("words_sent", "compose", req.ownWords);
        if (req.ownWords && req.threadId) ledger.recordAuto("words_replied", "compose", req.ownWords);
        req.onReleased?.();
      },
    });
  };
  // ⌘⇧⌫ discards undoably: the draft is deleted only when DISCARD_UNDO_MS have passed (or the
  // next discard comes). Undo / Z (when it is the newest thing to undo) brings it back.
  // `newer`: triage actions taken after the discard. While one of them is what Z undoes next, Z
  // undoes that; once they are undone (or there is nothing else), Z brings the draft back.
  const pendingDiscard = useRef<{ at: number; timer: ReturnType<typeof setTimeout>; undo: DiscardUndo; newer: Set<Action> } | null>(null);
  const [discardPending, setDiscardPending] = useState(false);
  const commitDiscard = () => {
    const p = pendingDiscard.current;
    if (!p) return;
    clearTimeout(p.timer);
    pendingDiscard.current = null;
    setDiscardPending(false);
    p.undo.discard();
  };
  /** The undo window closed: delete, unless newer actions still sit on top (then wait, up to a cap). */
  const expireDiscard = () => {
    const p = pendingDiscard.current;
    if (!p) return;
    if (!discardIsNewest() && Date.now() - p.at < DISCARD_HOLD_MAX_MS) {
      p.timer = setTimeout(expireDiscard, DISCARD_UNDO_MS);
      return;
    }
    commitDiscard();
  };
  const showDiscardToast = () =>
    showToast({ key: DISCARD_TOAST, text: "Draft discarded", keys: ["Z"], keysLabel: "to undo", action: { label: "Undo", run: () => void restoreDiscard() }, ttl: DISCARD_UNDO_MS });
  discardUncoveredRef.current = () => {
    const p = pendingDiscard.current;
    if (!p || !discardIsNewest()) return;
    // A fresh window from here, and the toast again.
    clearTimeout(p.timer);
    p.timer = setTimeout(expireDiscard, DISCARD_UNDO_MS);
    showDiscardToast();
  };
  const restoreDiscard = () => {
    const p = pendingDiscard.current;
    if (!p) return false;
    clearTimeout(p.timer);
    pendingDiscard.current = null;
    setDiscardPending(false);
    dismissToastKey(DISCARD_TOAST);
    void p.undo.draft.then(
      (d) => {
        if (!composerOpen.current) reopenDraft(d);
        else showToast({ text: "Draft kept in Drafts", detail: "Finish the open draft, then open it from Drafts.", action: { label: "Open", run: () => resumeRef.current(d) }, ttl: 6000 });
      },
      (e) => showToast({ tone: "danger", text: "Couldn’t bring the draft back", detail: errMsg(e) }),
    );
    return true;
  };
  useEffect(() => () => commitDiscard(), []); // eslint-disable-line react-hooks/exhaustive-deps
  // The discarded draft opened again another way (Drafts, a recovered-draft offer) during the
  // undo window: it is wanted, so it must not be deleted under the open composer.
  const reopenedId = composer?.reopen?.draftId;
  useEffect(() => {
    const p = pendingDiscard.current;
    if (!reopenedId || !p) return;
    void p.undo.draft.then((d) => {
      if (pendingDiscard.current !== p || d.draftId !== reopenedId) return;
      clearTimeout(p.timer);
      pendingDiscard.current = null;
      setDiscardPending(false);
      dismissToastKey(DISCARD_TOAST);
    });
  }, [reopenedId]);
  discardIsNewestRef.current = () => discardIsNewest();
  restoreDiscardRef.current = restoreDiscard;
  /** Z restores the discarded draft only while that discard is the newest thing to undo. */
  const discardIsNewest = () => {
    const p = pendingDiscard.current;
    if (!p || pendingAll.current) return false;
    // A triage action taken after the discard and not yet undone is newer.
    const top = triage.overlay.newestAction;
    if (top && p.newer.has(top)) return false;
    return p.at >= Math.max(lastRemindAt(), latestHeldSend()?.at ?? 0, lastMute()?.at ?? 0, latestPendingUnsubscribe()?.at ?? 0);
  };

  const onComposerClose = (how: "kept" | "unscheduled" | "discarded" | "empty", undo?: DiscardUndo) => {
    setComposer(null);
    if (how === "discarded" && undo) {
      commitDiscard();
      pendingDiscard.current = { at: Date.now(), timer: setTimeout(expireDiscard, DISCARD_UNDO_MS), undo, newer: new Set() };
      setDiscardPending(true);
      showDiscardToast();
      return;
    }
    // SND-3: Edit took the message out of Scheduled; closing without sending leaves it unsent.
    if (how === "unscheduled") showToast({ tone: "danger", text: "No longer scheduled — it won’t be sent", detail: "It’s in Drafts. Open it there to send or schedule it again.", ttl: 8000 });
    // P4: no "Draft saved" (Esc keeping the draft is the expected, routine outcome).
    if (how === "discarded") showToast({ text: "Draft discarded", ttl: 2000 });
  };

  // List/thread keys are inert while a modal owns the screen.
  const snoozedView = view.kind === "role" && view.role === "snoozed";
  // ACC-9's password prompt is a modal too: while the server checks the password, keys must not
  // reach the list behind its scrim.
  const passwordPrompt = useReauthAny()?.phase === "password";
  // A dialog over everything. Insights (docs/insights.md §1) is a view in the main sheet that
  // owns its keys: list keys are inert under it (modal), but G keys, ? and ⌘K still work.
  const overlay = adding || palette || !!sheet || asking || !!picker || !!remindPick || !!thinkPick || splitEditor !== false || settings !== false || passwordPrompt || delightPop !== null;
  const insightsOpen = useInsightsOpen();
  // Mounted on the first open, then kept (hidden): Esc paints the view under it at once.
  const [insightsMounted, setInsightsMounted] = useState(false);
  if (insightsOpen && !insightsMounted) setInsightsMounted(true);
  const modal = overlay || insightsOpen;
  paneCovered.current = modal;
  // Snoozed and Scheduled run their own list keys (J/K/Enter/H/⌫).
  const ownList = (panel === "scheduled" || snoozedView) && !openId;
  // Search submitted (↵ left the field) but its results are not on screen yet: the list still
  // shows the previous rows (the Inbox, the last query's results), so a key pressed in that gap
  // would open or trash a conversation that is not a result. List keys wait for the answer
  // (onResults puts the cursor on the first result).
  const searchGap = search.active && !openId && !!search.session?.pending;
  const keysOk = !modal && !ownList && !searchGap;
  // Focus with no conversation on screen (lining up, or the end card): the list behind is
  // hidden, so no key may act on its cursor row.
  const focusIdle = focusOn && !openId;
  const listKeys = keysOk && !focusIdle;
  useCommand("triage.undo", () => (discardIsNewest() ? restoreDiscard() : false), discardPending && !modal);
  // A conversation opened from Snoozed: SnoozedView steps J/K through its own list.
  const snoozedFollow = !modal && snoozedView && !!openId;
  useCommand("nav.down", () => move(1), keysOk && !snoozedFollow);
  useCommand("nav.up", () => move(-1), keysOk && !snoozedFollow);
  useCommand("thread.open", () => {
    if (openId) return false;
    openAt(sel.index);
    return true;
  }, listKeys);
  useCommand("nav.back", () => {
    if (checked.size) return setChecked(new Map());
    if (openId) return setOpenId(null);
    if (search.active) return closeSearch();
    return false;
  });
  // The Add-account modal's own Esc: registered when it opens, so it is the newest handler and
  // closes the modal before anything under it (a reply composer, a summary card) sees Esc.
  useCommand("nav.back", () => {
    setAdding(false);
    return true;
  }, adding);
  const go = (role: Role) => () => {
    insightsStore.hide();
    setView({ kind: "role", role });
  };
  // G-sequences switch the view: never underneath a modal (Settings keeps focus on a button, so
  // the keys reach the keymap). The palette's "Go to …" runs after the palette has closed.
  // Over Insights any G key leaves it for that view.
  useCommand("go.inbox", go("inbox"), !overlay);
  useCommand("go.starred", go("starred"), !overlay);
  useCommand("go.sent", go("sent"), !overlay);
  useCommand("go.drafts", go("drafts"), !overlay);
  useCommand("go.all", go("all"), !overlay);
  useCommand("go.trash", go("trash"), !overlay);
  useCommand("go.spam", go("spam"), !overlay);
  // ACC-5: re-auth started away from the account's own row (title bar, palette). The sidebar
  // and Settings show a failure inline; here it is also a toast, since neither may be on screen.
  const reauthAccount = (a: AccountLive) => {
    const deps = reauthDeps(reloadAccounts, (x) => showToast({ text: `Signed in to ${x.email}`, ttl: 2400 }));
    void startReauth(a, deps).then((ok) => {
      const s = reauthState();
      if (!ok && s?.phase === "error" && s.accountId === a.id)
        showToast({ key: `reauth:${a.id}`, tone: "danger", text: `Could not sign in to ${a.email}`, detail: s.message });
    });
  };
  // ⌘K takes over from Settings (the palette holds the Settings commands). The shortcut sheet owns
  // the keyboard, so ⌘K never reaches here while it is open; closing it covers other routes.
  useCommand("palette.open", () => {
    setSheet(null);
    setSettings(false);
    setAdding(false); // never a palette under (or over) Add account: one dialog at a time
    setPalette(true);
  });
  // "?": snapshot which commands do something here before the sheet (a modal) turns list keys off.
  useCommand("help.shortcuts", () => {
    setSheet(new Set(keymap.definitions().map((d) => d.id).filter((id) => keymap.isLive(id))));
    return true;
  }, !overlay);
  // ── M6: settings. The panel's own handlers (registered later) close it again. ──
  /** Open Settings on a section (`null`: the last one visited this session), or on a row. */
  const openSettings = (s: SectionId | null, row?: string) => () => {
    setPalette(false);
    setSheet(null);
    setAdding(false);
    setAiFocus(null);
    setSettingsJump(row ? { row, n: ++jumpSeq.current } : null);
    setSettings(s ?? lastSection());
    return true;
  };
  // AI cards ("AI settings", "Choose a model"), the ⇧A toast and the composer's writing-style
  // link: Settings → AI with the cursor on that part. Settings is a shell modal, so list keys
  // and Esc behave as they do over ⌘, (no second, standalone AI panel).
  const aiFocusSeq = useRef(0);
  const [aiFocus, setAiFocus] = useState<AiFocus | null>(null);
  useEffect(
    () =>
      onOpenAiSettings((focus, accountId) => {
        setPalette(false);
        setSheet(null);
        setAdding(false);
        setSettingsJump(null);
        setAiFocus({ focus, accountId, n: ++aiFocusSeq.current });
        setSettings("ai");
      }),
    [],
  );
  useCommand("settings.open", openSettings(null));
  useCommand("settings.accounts", openSettings("accounts"));
  useCommand("settings.compose", openSettings("compose"));
  useCommand("settings.identities", openSettings("compose", "compose.signatures"));
  useCommand("settings.reading", openSettings("reading"));
  useCommand("settings.notifications", openSettings("notifications"));
  useCommand("settings.time", openSettings("time"));
  useCommand("settings.shortcuts", openSettings("shortcuts"));
  useCommand("ai.settings", openSettings("ai"));
  useCommand("settings.general", openSettings("general"));
  useCommand("settings.appearance", openSettings("general", "general.theme"));
  useCommand("settings.whatsNew", openSettings("whatsnew"));
  // The first launch of a new version: a quiet "Updated to <v> · What’s new" toast, once.
  const openWhatsNew = useRef(openSettings("whatsnew"));
  // Once the account list is in: with accounts already set up, a missing last-seen version is
  // an update from before What's New existed, not a first run. (The browser mock always has
  // fixture accounts, so there a missing version stays a first run.)
  const updateNoteRan = useRef(false);
  useEffect(() => {
    if (accountList == null || updateNoteRan.current) return;
    updateNoteRan.current = true;
    void runUpdateNote(() => openWhatsNew.current(), inTauri && accountList.length > 0);
  }, [accountList]);

  // ── M3: search (SRC-1..3, SRC-5) ──
  const openSearch = (text?: string) => {
    if (focusStore.active) focusStore.exit();
    if (!search.active) savedSel.current = sel;
    setPanel(null);
    setOpenId(null);
    // Rows checked in the list aren't among the results: don't let them take the keys.
    setChecked(new Map());
    search.open(text);
    return true;
  };
  /** Esc: back to the view search was opened from, cursor where it was. */
  const closeSearch = () => {
    search.close();
    setChecked(new Map());
    if (savedSel.current) setSel(savedSel.current);
    savedSel.current = null;
    return true;
  };
  useCommand("search.open", () => openSearch(), !modal);
  // ⌘F with no conversation open (the open one's find bar handles it first): mail search, as /.
  // Not over a composer (Edit › Find… while writing a new message): search would take the
  // keys from the draft, and Esc would then close the draft before the search.
  useCommand("thread.find", () => openSearch(), !modal && !composer, { fallback: true });
  // ── M5 AI-7: ask your inbox. Without a key the feature stays hidden (AI-1): the key only says how to set it up. ──
  useCommand("ai.ask", () => {
    if (!aiStatus?.configured) {
      showToast({ key: "ai-ask", text: aiStatus?.provider === "anthropic" ? "Add a Claude API key to ask your inbox" : "Add an OpenRouter key to ask your inbox", ttl: 3000, action: { label: "AI settings", run: () => openAiSettings("key") } });
      return true;
    }
    setAsking(true);
    return true;
  }, !modal);
  /** A source of an answer: open it like a search result (the answer comes back with ⇧A). */
  const openFromAsk = (threadId: string) => {
    setAsking(false);
    // Close a search the panel was opened over, so the source does not count as a search
    // result (recent searches) and Esc returns to the view, not to stale results.
    if (search.active) closeSearch();
    setPanel(null);
    setChecked(new Map());
    setOpenId(threadId);
    clearReturnedBadge([threadId]);
  };
  // Opening a result remembers the query (recent searches).
  useEffect(() => {
    if (openId && search.session?.text.trim()) addRecentSearch(search.session.text);
  }, [openId, search.session]);
  // READ-6 mailto unsubscribe (src/features/thread/ThreadView.tsx) and mailto: /
  // peregrine://compose links (nativeBridge): open the composer on a draft. An open composer is
  // never replaced (any web page can open a mailto: link): the new draft waits in Drafts.
  useEffect(() => {
    const on = (e: Event) => {
      const draft = (e as CustomEvent<DraftState>).detail;
      if (!draft) return;
      const late = lateShown.get();
      if (composerOpen.current || late) {
        showToast({
          text: `“${draft.subject || "New message"}” is in Drafts`,
          detail: late ? "Answer the held send first, then open it." : "Finish or close the open draft, then open it.",
          action: { label: "Open", run: () => resumeRef.current(draft) },
          ttl: 8000,
        });
        if (!late) document.querySelector<HTMLElement>(".composer [contenteditable], .composer input")?.focus();
        return;
      }
      setComposer({ key: ++keySeq.current, kind: "new", reopen: draft, openedAt: performance.now() });
    };
    window.addEventListener("pg:open-draft", on);
    return () => window.removeEventListener("pg:open-draft", on);
  }, []);
  // Native macOS intents (src/app/nativeBridge.ts): a notification click or peregrine://open
  // opens a conversation; peregrine://search searches.
  const openFromAskRef = useRef(openFromAsk);
  openFromAskRef.current = openFromAsk;
  const openSearchRef = useRef(openSearch);
  openSearchRef.current = openSearch;
  useEffect(() => {
    const open = (e: Event) => {
      const id = (e as CustomEvent<{ threadId?: string }>).detail?.threadId;
      if (id) openFromAskRef.current(id);
    };
    const find = (e: Event) => {
      const q = (e as CustomEvent<{ q?: string }>).detail?.q;
      if (q) openSearchRef.current(q);
    };
    window.addEventListener(OPEN_THREAD_EVENT, open);
    window.addEventListener(SEARCH_EVENT, find);
    return () => {
      window.removeEventListener(OPEN_THREAD_EVENT, open);
      window.removeEventListener(SEARCH_EVENT, find);
    };
  }, []);
  // A Dock / menu-bar icon / global-hotkey command (New Email, Open Inbox, a count) that a
  // dialog declined: close the dialogs that hold nothing unsaved and run it again. Account
  // sign-in, a password prompt and the split editor stay; the command then does nothing.
  const dismissRef = useRef<() => boolean>(() => false);
  dismissRef.current = () => {
    const open = palette || !!sheet || asking || !!picker || !!remindPick || settings !== false;
    if (!open || adding || passwordPrompt || splitEditor !== false) return false;
    setPalette(false);
    setSheet(null);
    setAsking(false);
    setPicker(null);
    setRemindPick(null);
    setSettings(false);
    setAiFocus(null);
    return true;
  };
  useNativeBridge(() => dismissRef.current());
  const composeTo = (to: Participant) => {
    if (lateBlocks()) return true;
    if (composer && !composer.reopen) return openComposer("new");
    setComposer({ key: ++keySeq.current, kind: "new", to: [to], openedAt: performance.now() });
    return true;
  };

  // ── Remind me (H, docs/remind-me.md), Reminders / Scheduled views, splits (SPL-1/4) ──
  /** H: the one Remind picker for the targets, in every context (an inbox or not, one or
   *  many, ⌘A). On one conversation with a reminder it edits it. Mode: the setting
   *  (`remind.defaultMode`, "if no reply") or the reminder's own. */
  const openRemind = () => {
    if (!allRef.current && !targetRows().length) return false;
    const all = allActive();
    pickAll.current = all;
    const def = getSetting("remind.defaultMode") !== "regardless";
    const open = (t: ThreadRow[]) => {
      if (!t.length) return false;
      const one = t.length === 1 && !all ? remindStore.get(t[0].id) : undefined;
      setRemindPick({ rows: t, ifNoReply: one ? one.ifNoReply : def });
      return true;
    };
    if (all) return open(targetRows()) || true;
    return withTargets((t) => void open(t));
  };
  useCommand("snooze.open", openRemind, listKeys);
  // Before 0.2.18 the palette's own "Remind me…": kept as a hidden alias (user keymaps).
  useCommand("remind.open", openRemind, listKeys);
  useCommand("settings.reminders", openSettings("time", "time.remindMode"));
  useCommand("go.snoozed", go("snoozed"), !overlay);
  const goScheduled = () => {
    insightsStore.hide();
    if (focusStore.active) focusStore.exit();
    setOpenId(null);
    setChecked(new Map());
    setPanel("scheduled");
    return true;
  };
  useCommand("go.scheduled", goScheduled, !overlay);
  // Failed / unknown / late-held sends: Scheduled badge + a persistent notice. A click works
  // whatever is open (it is not a key), so it calls the handler, not the gated command.
  const outbox = useOutboxAttention(goScheduled);
  // The sidebar is memoised: its props keep their identity unless what it shows changed.
  const goScheduledRef = useRef(goScheduled);
  goScheduledRef.current = goScheduled;
  const sidebarExtras = useMemo<SidebarExtra[]>(
    () => [
      {
        id: "scheduled",
        title: "Scheduled",
        cmd: "go.scheduled",
        group: "records",
        // Promoted out of More only while a send waits for its time or needs the user; an
        // ordinary send in its undo window is neither.
        present: outbox.scheduled + outbox.needsYou > 0,
        active: panel === "scheduled",
        count: outbox.scheduled + outbox.needsYou,
        danger: outbox.needsYou > 0,
        note: "Sends at the time you picked.",
        onClick: () => goScheduledRef.current(),
      },
    ],
    [outbox.scheduled, outbox.needsYou, panel],
  );
  const sidebarThinkLater = useMemo(
    () => ({ count: thinkLaterStore.count(), parkedUnread: thinkLaterStore.parkedUnread(), parkedUnreadBy: (id: string) => thinkLaterStore.parkedUnreadBy(id) }),
    [tlV], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const sidebarAddAccount = useCallback(() => setAdding(true), []);
  const openSettingsRef = useRef(openSettings);
  openSettingsRef.current = openSettings;
  const sidebarOpenAccounts = useCallback(() => void openSettingsRef.current("accounts")(), []);
  const rail = useRail();
  const railMore = useMemo(() => (rail ? moreCmds(sidebarExtras) : undefined), [rail, sidebarExtras]);
  const splitKeys = !modal && !ownList && !openId && !focusOn && view.kind === "split" && splitsEnabled(splits);
  const switchSplit = (dir: 1 | -1) => {
    const id = splitsEnabled(splits) ? stepSplit(splits, view.kind === "split" ? view.id : null, dir) : null;
    if (!id) return false;
    setView({ kind: "split", id });
    return true;
  };
  useCommand("split.next", () => switchSplit(1), splitKeys);
  useCommand("split.prev", () => switchSplit(-1), splitKeys);
  useCommand("splits.edit", () => {
    setSplitEditor(view.kind === "split" && view.id !== "other" ? view.id : null);
    return true;
  });
  useCommand("splits.new", () => {
    setSplitEditor("new");
    return true;
  });

  const applyRemind = (at: Date) => {
    const p = remindPick;
    if (!p) return;
    const targets = p.rows;
    // One conversation that already has a reminder: only its time and mode change (it keeps
    // its kind: one in the Inbox with the bell stays there; docs/remind-me.md §13).
    const editing = remindEditing();
    setRemindPick(null);
    if (editing) {
      pickAll.current = null;
      lastTriageAt.current = 0;
      noteRemindApplied();
      void editReminder(editing, at, p.ifNoReply);
      if (openId === editing.threadId && focusStore.active && !focusStore.decide(openId, "snoozed")) setOpenId(focusStore.session?.currentId ?? null);
      return;
    }
    const all = pickAll.current;
    pickAll.current = null;
    // In an inbox view (a split, Think later's pile) the conversations leave it now; elsewhere
    // they stay where they are, with the bell (docs/remind-me.md §2.1).
    const leave = isInboxView(view) || isThinkLaterView(view);
    const offPile = targets.some((r) => thinkLaterStore.has(r.id));
    const opts = { leave, offPile };
    if (all) {
      // Everything selected: the loaded rows leave the list now; Rust lists the rest.
      if (leave) snoozeStore.hide(targets.map((t) => t.id));
      lastTriageAt.current = 0;
      endAll();
      allRows(all).then(
        (rs) => {
          // A Remind me that takes the conversations out of the inbox is a decision (the
          // activity ledger's `snoozed`); one that leaves them where they are is not.
          if (leave && rs.length) {
            ledger.record("snoozed", focusStore.active ? "focus" : "list", "bulk", rs.map((r) => r.id));
            noteUserRemoval();
          }
          void remindThreads(rs, at, p.ifNoReply, { ...opts, offPile: rs.some((r) => thinkLaterStore.has(r.id)) });
        },
        (e) => {
          snoozeStore.unhide(targets.map((t) => t.id));
          showToast({ tone: "danger", text: "Couldn’t set the reminder — put back", detail: errMsg(e) });
        },
      );
      return;
    }
    if (!targets.length) return;
    lastTriageAt.current = 0;
    noteRemindApplied();
    if (!leave) {
      setAllSel(null);
      setChecked(new Map());
      // Focus decides the conversation (it leaves the walk), so the ledger counts it too.
      if (focusStore.active && openId && targets.some((t) => t.id === openId)) ledger.record("snoozed", "focus", targets.length > 1 ? "bulk" : currentVia(), targets.map((t) => t.id));
      void remindThreads(targets, at, p.ifNoReply, opts);
      if (openId && focusStore.active && targets.some((t) => t.id === openId)) {
        if (!focusStore.decide(openId, "snoozed")) setOpenId(focusStore.session?.currentId ?? null);
      }
      return;
    }
    // Move the cursor past the rows that left the way triage does (NAV-2).
    const before = rows.loadedRows().map((r) => r.id);
    const removed = new Set(targets.map((t) => t.id));
    const cursor = openId ?? rows.get(sel.index)?.id ?? null;
    const next = selectionAfterRemoval(before, removed, { cursor, selected: new Set(checked.keys()) });
    setAllSel(null);
    ledger.record("snoozed", focusStore.active ? "focus" : openId ? "thread" : "list", targets.length > 1 ? "bulk" : currentVia(), targets.map((t) => t.id));
    noteUserRemoval();
    void remindThreads(targets, at, p.ifNoReply, opts);
    const after = new ProjectedRows(cache, triage.overlay, view);
    const idx = next.cursor ? after.indexOf(next.cursor) : -1;
    setSel(idx >= 0 ? { index: idx, id: next.cursor } : { index: Math.max(0, Math.min(sel.index, (after.total ?? 1) - 1)), id: null });
    setChecked(new Map());
    if (openId && removed.has(openId)) {
      if (focusStore.active) {
        if (!focusStore.decide(openId, "snoozed")) setOpenId(focusStore.session?.currentId ?? null);
      }
      else setOpenId(idx >= 0 ? next.cursor : null);
    }
  };

  // Triage (ACT-1, ACT-3, ACT-4)
  useCommand("triage.archive", () => actOn((t, o) => a().archive(t, o)), listKeys);
  useCommand("triage.trash", () => actOn((t, o) => a().trash(t, o)), listKeys);
  useCommand("triage.unread", () => {
    // U on the previewed conversation: it stays unread (no mark-read when its time comes).
    dwell.cancel();
    return actOn((t, o) => a().toggleUnread(t, o));
  }, listKeys);
  useCommand("triage.star", () => actOn((t, o) => a().toggleStar(t, o)), listKeys);
  useCommand("triage.spam", () => actOn((t, o) => a().spam(t, o)), listKeys);
  useCommand("triage.move", () => {
    const all = allActive();
    pickAll.current = all;
    if (all?.summary) {
      setPicker(targetRows());
      return true;
    }
    return withTargets((t) => t.length && setPicker(t));
  }, listKeys);
  // Z also works on focus's end card: it goes back to the last decision.
  // Z in Reminders (its own list keys) too: a time changed or a reminder removed there comes back.
  useCommand("triage.undo", undo, keysOk || (!modal && snoozedView && !openId));
  // ACT-6 mute is one implementation (features/thread/mute.ts): optimistic marker, Z undo with
  // the archive, rollback on failure. These handlers only pick the rows.
  const unmute = (t: ThreadRow[]) => {
    void setMuted(t, false).then(
      () => showToast({ text: t.length === 1 ? "Unmuted · replies come to the inbox again" : `Unmuted ${t.length} conversations`, ttl: 2500 }),
      (e) => showToast({ tone: "danger", text: "Couldn’t unmute", detail: errMsg(e) }),
    );
  };
  // ACT-6 (with ACT-4): M on the open conversation, the cursor row, the selection or, after ⌘A,
  // every row of the view, and archives them. Already all muted: unmute them.
  const mute = (t: ThreadRow[]) => {
    if (!t.length) return;
    if (allMuted(t)) {
      unmute(t);
      return;
    }
    const text = t.length === 1 ? "Muted · later replies skip the inbox" : `Muted ${t.length} · later replies skip the inbox`;
    // Quiet: a view or account where archive does not apply still gets the mute, on its own
    // (no "Can’t do that here"); Z then unmutes only. actRef: the latest doAct, as the
    // select-all path runs after the refs load.
    const archive = actRef.current((x, o) => a().archive(x, o), t, { text, quiet: true, credit: "muted" });
    if (!archive) ledger.record("muted", focusStore.active ? "focus" : openId ? "thread" : "list", t.length > 1 ? "bulk" : currentVia(), t.map((r) => r.id));
    const archived = archive ? lastTriageAt.current : 0;
    rememberMute(t, archived, archive);
    if (!archive) {
      // Nothing was archived: the mute alone, undone by Z on its own.
      showToast({ key: "undo", text, keys: ["Z"], keysLabel: "to undo", action: { label: "Undo", run: () => void undo() } });
    }
    const mine = lastMute();
    void setMuted(t, true).catch((e) => {
      // Not muted after all: Z must not "unmute" it, and the archive goes back while it is
      // still the newest action (an older one stays; it is an ordinary archive now).
      const newest = lastMute() === mine;
      if (newest) forgetMute(archive);
      else if (archive) takeMuteOf(archive);
      const putBack = !!archive && newest && archived === lastTriageAt.current;
      if (putBack) triage.undo();
      showToast({ key: newest ? "undo" : undefined, tone: "danger", text: putBack ? "Couldn’t mute — put back" : "Couldn’t mute", detail: errMsg(e) });
    });
  };
  useCommand("thread.mute", () => withTargets(mute), listKeys);
  useCommand("thread.unmute", () => withTargets((all) => {
    const t = all.filter((r) => muteStore.isMuted(r.accountId, r.id));
    if (!t.length) {
      showToast({ text: "Not muted", ttl: 1500 });
      return;
    }
    unmute(t);
  }), listKeys);
  // ── Think later (docs/focus-mode.md §5) ──
  /** The view leaves parked conversations out (Rust does it for one account's inbox too). */
  const inboxLike = isInboxView(view) || (view.kind === "mailbox" && mailboxes.some((m) => m.id === view.id && m.role === "inbox"));
  /** Rows leaving the list on screen (parked from an inbox view): the cursor moves past them as
   *  for a snooze (NAV-2); an open one gives way to the next (focus: the walk's next). */
  const leaveList = (targets: ThreadRow[], decision: "thinking" | "inbox") => {
    const before = rows.loadedRows().map((r) => r.id);
    const removed = new Set(targets.map((t) => t.id));
    const cursor = openId ?? rows.get(sel.index)?.id ?? null;
    const next = selectionAfterRemoval(before, removed, { cursor, selected: new Set(checked.keys()) });
    const after = new ProjectedRows(cache, triage.overlay, view);
    const idx = next.cursor ? after.indexOf(next.cursor) : -1;
    setSel(idx >= 0 ? { index: idx, id: next.cursor } : { index: Math.max(0, Math.min(sel.index, (after.total ?? 1) - 1)), id: null });
    setChecked(new Map());
    if (openId && removed.has(openId)) {
      if (focusStore.active) focusStore.decide(openId, decision);
      else setOpenId(idx >= 0 ? next.cursor : null);
    }
  };
  /** T: park (or, in Think later, back to the Inbox). The rows leave an inbox view or the pile
   *  at once; elsewhere (a label, Starred) they stay listed and a focus walk moves on. */
  const thinkLaterToggle = (t: ThreadRow[], all: boolean) => {
    if (!t.length) return;
    if (all) endAll();
    if (isThinkLaterView(view)) {
      const ids = t.map((r) => r.id).filter((id) => thinkLaterStore.has(id));
      if (!ids.length) return;
      void unparkThreads(ids);
      leaveList(t.filter((r) => ids.includes(r.id)), "inbox");
      return;
    }
    if (!inboxLike) {
      showToast({ key: "think-later", text: "Think later is for conversations in the Inbox", detail: "Open the Inbox (G I) or one of its splits.", ttl: 3000 });
      return;
    }
    void parkThreads(t, null, undefined, () => setThinkPick(t));
    ledger.record("thinking", focusStore.active ? "focus" : openId ? "thread" : "list", t.length > 1 ? "bulk" : currentVia(), t.map((r) => r.id));
    noteUserRemoval();
    leaveList(t, "thinking");
  };
  useCommand("thinkLater.toggle", () => {
    const all = !!allActive();
    return withTargets((t) => thinkLaterToggle(t, all));
  }, listKeys);
  useCommand("thinkLater.until", () => {
    if (!allRef.current && !targetRows().length) return false;
    if (!inboxLike && !isThinkLaterView(view)) {
      showToast({ key: "think-later", text: "Think later is for conversations in the Inbox", detail: "Open the Inbox (G I) or one of its splits.", ttl: 3000 });
      return true;
    }
    return withTargets((t) => t.length && setThinkPick(t));
  }, listKeys);
  const applyThinkPick = (at: Date | null, label?: string) => {
    const t = thinkPick ?? [];
    setThinkPick(null);
    if (!t.length) return;
    void parkThreads(t, at, label);
    ledger.record("thinking", focusStore.active ? "focus" : openId ? "thread" : "list", t.length > 1 ? "bulk" : currentVia(), t.map((r) => r.id));
    noteUserRemoval();
    if (inboxLike) leaveList(t, "thinking");
  };
  useCommand("go.thinkLater", go("thinklater"), !overlay);

  // The pile changed (a park, an un-park, Rust's answer, a conversation coming back): the inbox
  // views and the pile view requery (Rust leaves parked ones out; an undo brings one back).
  const pileView = inboxLike || isThinkLaterView(view);
  useEffect(() => {
    if (!pileView || !tlV) return;
    const t = setTimeout(() => {
      noteViewChange(null);
      void cache.refresh();
    }, 30);
    return () => clearTimeout(t);
  }, [tlV, pileView]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Focus mode (docs/focus-mode.md §4) ──
  const settingValues = useSettings().values;
  // Motion follows the level (and reduced motion).
  useEffect(() => applyMotion(), [settingValues["delight.level"]]);
  // §10: a view taken to zero by the user's own decision gets its zero state; the inbox
  // crossing a milestone downward gets one quiet toast.
  const [zeroFor, setZeroFor] = useState<string | null>(null);
  const listTotal = rows.total;
  useEffect(() => {
    if (listTotal === null || focusOn || search.active || panel) return;
    const recent = userRemoval.current.view === vkey && Date.now() - userRemoval.current.at < 8000;
    if (listTotal === 0 && recent && zeroFor !== vkey) {
      setZeroFor(vkey);
      // "Caught up" is the inbox at zero (§6), not any small split or label emptied.
      ledger.addDaily({ zeros: 1, caughtUp: isWholeInbox(baseView) });
    } else if (listTotal > 0 && zeroFor === vkey) setZeroFor(null);
    if (baseView.kind === "role" && baseView.role === "inbox" && delightLevel() === "full") {
      const hit = milestones.observe(listTotal, { day: localDay(), now: Date.now(), userAction: recent, composing: !!composer });
      if (hit !== null) {
        const sm = summaryNow();
        const low = sm?.days.filter((d) => d.day < sm.today && d.inboxLow !== null && d.inboxLow <= listTotal).pop();
        showToast({ key: "milestone", text: dcopy.milestone(hit, low ? shortDay(low.day) : null), ttl: 2500 });
      }
    }
  }, [listTotal, vkey]); // eslint-disable-line react-hooks/exhaustive-deps
  const focusOrder: FocusOrder = settingValues["focus.order"] ?? "smart";
  const startFocus = () => {
    const mbRole = baseView.kind === "mailbox" ? (mailboxes.find((m) => m.id === baseView.id)?.role ?? null) : null;
    if (search.active || panel || !focusable(baseView) || (mbRole !== null && mbRole !== "inbox")) {
      showToast({ key: "focus", text: "Focus works on Inbox, a split, a mailbox or Think later", ttl: 3000 });
      return true;
    }
    setChecked(new Map());
    setAllSel(null);
    setOpenId(null);
    focusStore.start(baseView, focusOrder);
    return true;
  };
  const exitFocus = () => {
    const s = focusStore.session;
    const last = s?.currentId ?? openId;
    // §9.3: leaving early after 5 or more decisions: a summary toast (the checkpoint and the end
    // card were the summary already).
    if (s && s.phase !== "checkpoint" && s.phase !== "ended" && s.decided.size >= 5 && delightLevel() !== "off") {
      const sv = dsaved(sessionRows(), getSetting("delight.baseline") ?? "mouse");
      const nextMonth = s.order === "smart" ? s.walk.sections.find((x) => x.id.startsWith("m:") && s.sectionLeft(x.id) > 0) : undefined;
      showToast({
        key: "focus-summary",
        text: `Focus: ${dcopy.escToast(s.decided.size, dreward(sv), s.startTotal, s.left())}`,
        detail: nextMonth ? dcopy.nextTime(nextMonth.label) : undefined,
        ttl: 6000,
      });
    }
    focusStore.exit();
    setOpenId(null);
    // The list comes back on the conversation that was on screen, when it is listed.
    const i = last ? rows.indexOf(last) : -1;
    if (i >= 0) setSel({ index: i, id: last });
    return true;
  };
  useCommand("focus.toggle", () => {
    insightsStore.hide();
    return focusStore.active ? exitFocus() : startFocus();
  }, !overlay && !composer);
  // Insights (docs/insights.md §1): G Y opens it over the current view (list, thread, split,
  // search, Think later, Snoozed, Scheduled, Drafts, the sidebar, Focus's end card) and leaves
  // it again. Inert inside a Focus walk (a conversation on screen), in the composer and under
  // every dialog. The view under it stays as it was (selection, scroll), so leaving needs no
  // request.
  const insightsOn = settingValues["insights.enabled"] !== false;
  useEffect(() => keymap.setAvailability("go.insights", () => getSetting("insights.enabled") !== false), []);
  useCommand("go.insights", () => {
    insightsStore.toggle();
    return true;
  }, insightsOn && !overlay && !composer && !(focusOn && !!openId));
  useEffect(() => {
    if (!insightsOpen) return;
    // Opened from the palette, Your week or Settings: those close.
    setPalette(false);
    setSettings(false);
    setSheet(null);
  }, [insightsOpen]);
  useEffect(() => {
    if (!insightsOn) insightsStore.hide();
  }, [insightsOn]);
  // Whatever opens a conversation or a panel (a notification, a menu item, a click) leaves
  // Insights for it: one place, not per command.
  useEffect(() => {
    if (openId !== null || panel !== null) insightsStore.hide();
  }, [openId, panel]);
  // Insights' "Make a split" on a sender: Edit splits with a From rule for that address.
  useEffect(() => {
    const onNew = (e: Event) => {
      const from = (e as CustomEvent<{ from?: string }>).detail?.from;
      if (from) setSplitEditor(`${NEW_FROM}${from}`);
    };
    window.addEventListener("pg:new-split-from", onNew);
    return () => window.removeEventListener("pg:new-split-from", onNew);
  }, []);
  // Esc leaves focus (layers opened on top, the composer, a summary card, the find bar, close
  // first: their handlers are newer).
  useCommand("nav.back", exitFocus, focusOn && !modal);
  // ↵ / Space on the end card: go through the skipped ones again. While lining up: nothing (the
  // list behind is hidden). In a conversation: declined (↵ is Reply all there).
  useCommand("thread.open", () => {
    if (openId) return false;
    // The checkpoint (§9.1): the skipped ones of this week first, else on into the backlog.
    if (focusStore.session?.phase === "checkpoint") {
      if (!focusStore.revisitSkipped()) focusStore.continueAfterCheckpoint();
      return true;
    }
    focusStore.revisitSkipped();
    return true;
  }, focusOn && !modal);
  // ] / [ (§4.4): the next / previous section of the walk (not on the end or checkpoint card).
  const walking = focusOn && (focus?.phase === "walking" || focus?.phase === "fetching");
  useCommand("focus.nextSection", () => focusStore.nextSection(), walking && !modal && !composer);
  useCommand("focus.prevSection", () => focusStore.prevSection(), walking && !modal && !composer);
  // Your week (§11.3): the palette's "Show your week", the Today line, the end card.
  useCommand("progress.open", () => {
    if (delightLevel() === "off") return false;
    openPopover("week");
    return true;
  }, !modal || delightPop !== null);
  // The walk's conversation is the open one.
  const focusCurrent = focus?.currentId ?? null;
  useEffect(() => {
    if (!focusOn) return;
    setOpenId(focusCurrent);
    if (focusCurrent) clearReturnedBadge([focusCurrent]);
  }, [focusOn, focusCurrent]);
  useEffect(() => {
    if (focusOn && focusCurrent && !openId) setOpenId(focusCurrent);
  }, [focusOn, focusCurrent, openId]);
  // Warm the next conversations of the walk (J and every decision open from the cache).
  // The other orders' resume points too (a click on Newest / Smart paints from the cache).
  const focusAhead = focus ? [...focus.ahead(3), ...focus.otherHeads()].join(",") : "";
  useEffect(() => {
    if (focusCurrent) warmAround([focusCurrent, ...focusAhead.split(",").filter(Boolean)]);
  }, [focusCurrent, focusAhead]);
  // The bar's order toggle is for this session only: G F always opens on the order chosen in
  // Settings (Smart by default), so a click on Newest never decides where tomorrow starts.
  const setFocusOrder = (o: FocusOrder) => focusStore.reorder(o);

  // ── Reading pane: follow the cursor (paneFollow.ts), regions, mark-read dwell ──
  // The cursor's conversation in the list region. Rows checked: the pane shows the selection
  // card and keeps what it had. A server-only search row is never downloaded on a cursor move.
  const cursorRow = rows.get(sel.index);
  const listTarget = !pane || openId || checked.size ? undefined : snoozedView ? snzCursor : cursorRow && !cursorRow.server ? cursorRow.id : null;
  const followSettling = search.active && !openId && sel.id === null;
  useLayoutEffect(() => {
    if (!pane) {
      follower.reset();
      setFollowId(null);
      return;
    }
    if (openId) {
      follower.set(openId);
      return;
    }
    if (listTarget === undefined) return;
    const repeat = moveRepeat.current;
    moveRepeat.current = false;
    follower.request(listTarget, followMode({ repeat, settling: followSettling && listTarget !== null }));
  }, [pane, openId, listTarget, followSettling, follower]);
  // A key that acts on the pane's conversation (reply, chips, message keys, ⇧S, ⌘F, ↵) first
  // applies a switch still waiting (a held J just released, settling search results), so it
  // never acts on a stale pane. Moving keys keep the wait.
  useEffect(() => {
    const MOVES = new Set(["nav.down", "nav.up", "select.extendDown", "select.extendUp"]);
    const on = (e: KeyboardEvent) => {
      if (!follower.pending || e.repeat) return;
      const chord = chordFromEvent(e);
      if (!chord || keymap.commandsFor(chord).some((id) => MOVES.has(id))) return;
      flushSync(() => void follower.flush());
    };
    window.addEventListener("keydown", on, true);
    return () => window.removeEventListener("keydown", on, true);
  }, [follower]);
  // Moving into the pane (↵ / O / Space, a click in the pane or its message, ↵ in Reminders, a
  // notification) opens the conversation already on screen: ThreadView reports no new onShown,
  // so it is marked read here, once. J / K inside the pane mark through onShown as in Single
  // (rows skipped past with a held J are never marked). Leaving a conversation ends its showing.
  const prevOpen = useRef(openId);
  useEffect(() => {
    const was = prevOpen.current;
    prevOpen.current = openId;
    if (!openId) markedOpen.current = null;
    else if (pane && !was && markReadOnOpen) {
      dwell.cancel();
      markOpenRead(openId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openId, pane]);
  // The dwell belongs to the conversation on screen in the list region, with nothing over it.
  useEffect(() => {
    if (!pane || openId || modal || !paneId || dwell.current !== paneId) dwell.cancel();
  }, [pane, openId, modal, paneId, dwell]);
  useEffect(() => () => dwell.cancel(), [dwell]);
  // Bench (dev builds): the pane's switches (ui.pane_hold_j), and keydown → the region switch
  // committed (ui.pane_focus_enter: ↵ only changes a class, the conversation is not remounted).
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const w = window as unknown as { __pgPaneSwitches?: () => number };
    w.__pgPaneSwitches = () => follower.switches;
    return () => {
      delete w.__pgPaneSwitches;
    };
  }, [follower]);
  const paneRegionKey = pane ? (openId ? "pane" : "list") : null;
  useLayoutEffect(() => {
    if (!import.meta.env.DEV || paneRegionKey !== "pane") return;
    const t0 = window.__pgLastKeyAt;
    if (t0 === undefined) return;
    const w = window as unknown as { __pgPaneFocus?: number[] };
    const a = (w.__pgPaneFocus ??= []);
    a.push(performance.now() - t0);
    if (a.length > 500) a.shift();
  }, [paneRegionKey]);

  // Does the pane fit? A ResizeObserver on the main area (the sidebar is 236 or 78 px wide, so
  // not a media query). The list column's width is written straight to a CSS variable: a window
  // resize never re-renders the shell.
  const paneWantRef = useRef(paneListWant);
  paneWantRef.current = paneListWant;
  const mainWidth = useRef(0);
  useLayoutEffect(() => {
    const el = mainRef.current;
    if (!el) return;
    const apply = () => {
      const w = el.clientWidth;
      mainWidth.current = w;
      const lw = clampListWidth(paneWantRef.current, w);
      el.style.setProperty("--pane-list-w", `${lw}px`);
      syncDividerAria(el, lw);
      setPaneFit((was) => paneFits(w, was));
    };
    apply();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(apply);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useLayoutEffect(() => {
    mainRef.current?.style.setProperty("--pane-list-w", `${clampListWidth(paneListWant, mainWidth.current || 1e6)}px`);
  }, [paneListWant, pane]);
  const paneFitRef = useRef(paneFit);
  paneFitRef.current = paneFit;

  // ⌘⇧\, the palette and View › Reading Pane. The setting is the user's: a window too narrow
  // still turns it on, and says when it shows.
  useEffect(() => {
    keymap.retitle("layout.toggleReadingPane", paneSetting ? "Turn reading pane off" : "Turn reading pane on");
  }, [paneSetting]);
  useCommand("layout.toggleReadingPane", () => {
    const on = !readingPaneNow();
    void toggleReadingPane().then((r) => {
      if (!r.ok) showToast({ key: "pane", tone: "danger", text: "Couldn’t save the layout", detail: r.reason });
    });
    if (on && !paneFitRef.current) showToast({ key: "pane", text: "The reading pane shows when the window is wider", ttl: 3000 });
    return true;
  }, !modal && !focusOn);
  /** A click in the pane makes it the keyboard's region; one in the list column, the list's. */
  const paneRegion = (e: { target: EventTarget | null }) => {
    if (!pane || openId || !paneId || checked.size) return;
    const t = e.target as Element;
    if (t.closest("a[href], input, textarea, select, [contenteditable=true], .composer")) return;
    setOpenId(paneId);
  };
  const listRegion = () => {
    if (pane && openId) setOpenId(null);
  };
  // A click inside a message body never reaches the pane (the frame is its own document): the
  // frame's focus hand-back (MailFrame installFrameFocus) says so with pg:frame-picked instead.
  const paneRef = useRef<HTMLElement>(null);
  const paneRegionRef = useRef(paneRegion);
  paneRegionRef.current = paneRegion;
  useEffect(() => {
    const el = paneRef.current;
    if (!el) return;
    const on = (e: Event) => paneRegionRef.current({ target: e.target });
    el.addEventListener("pg:frame-picked", on);
    return () => el.removeEventListener("pg:frame-picked", on);
  }, [pane]);

  useCommand("select.toggle", () => {
    toggleCheck(sel.index);
    return true;
  }, listKeys && !openId);
  useCommand("select.extendDown", () => extend(1), listKeys && !openId);
  useCommand("select.extendUp", () => extend(-1), listKeys && !openId);
  useCommand("select.all", selectAll, listKeys && !openId);

  // Compose (CMP-1)
  // C needs no row: it works in Snoozed and Scheduled too (their own list keys are J/K/Enter/H/⌫).
  useCommand("compose.new", () => openComposer("new"), !modal && !lateUp);
  useCommand("compose.reply", () => {
    const id = replyTarget();
    return id ? openComposer("reply", id, replyMsgFor(id)) : false;
  }, listKeys);
  useCommand("compose.replyAll", () => (openId ? openComposer("replyAll", openId, replyMsgFor(openId)) : false), listKeys);
  useCommand("compose.forward", () => {
    const id = replyTarget();
    return id ? openComposer("forward", id, replyMsgFor(id)) : false;
  }, listKeys);

  const pickMove = (dest: Mailbox, labelOnly: boolean) => {
    const all = pickAll.current;
    pickAll.current = null;
    if (all?.summary && picker) {
      setPicker(null);
      // Everything selected: the destination's account only (a label belongs to one account).
      actOnAll(all, (t, o) => (labelOnly ? a().changeLabels(t, o, [dest], []) : a().moveTo(t, o, dest)), {}, dest.accountId);
      return;
    }
    const targets = (picker ?? []).filter((r) => r.accountId === dest.accountId);
    setPicker(null);
    act((t, o) => (labelOnly ? a().changeLabels(t, o, [dest], []) : a().moveTo(t, o, dest)), targets);
  };

  const selectedCount = allSel ? Math.max(0, allSel.total - allSel.excluded.size) : checked.size;
  // Q4: warm the cursor's thread and the next ones in the direction of travel (and one
  // behind), at once and on every move, so Enter and J paint from the cache (READ-5).
  // Server-only search rows are left alone (they download when opened, as on hover).
  const localId = (i: number) => {
    const r = rows.get(i);
    return r && !r.server ? r.id : undefined;
  };
  const ahead = (k: number) => localId(sel.index + k * travel.current);
  const [ahead1, ahead2, ahead3, behind] = [ahead(1), ahead(2), ahead(3), ahead(-1)];
  const cursorId = openId ?? (rows.get(sel.index)?.server ? undefined : (sel.id ?? localId(sel.index)));
  // While search results are being replaced keystroke by keystroke (cursor not yet moved by
  // key: sel.id is null after each result set), warm only the top hit once results go quiet;
  // the full directional warm resumes on the first J/K/Enter.
  const searchSettling = search.active && !openId && sel.id === null;
  useEffect(() => {
    if (searchSettling) {
      const t = setTimeout(() => warmAround([cursorId]), SEARCH_WARM_QUIET_MS);
      return () => clearTimeout(t);
    }
    warmAround([cursorId, ahead1, ahead2, ahead3, behind]);
  }, [cursorId, ahead1, ahead2, ahead3, behind, searchSettling]);
  const neighbours = useMemo(() => [ahead1, behind], [ahead1, behind]);
  // The open thread's projected row (overlay included): its star / unread state is what the
  // conversation shows (S, U, mark-read-on-open, Z and rollbacks follow at once).
  const openRow = useMemo(
    () => (openId ? (rows.get(sel.index)?.id === openId ? rows.get(sel.index) : rows.get(rows.indexOf(openId))) : undefined),
    [rows, openId, sel.index],
  );
  const paneRow = useMemo(
    () => (paneId ? (rows.get(sel.index)?.id === paneId ? rows.get(sel.index) : rows.get(rows.indexOf(paneId))) : undefined),
    [rows, paneId, sel.index],
  );
  /** The list's title and counts are on screen (Single with nothing open, or the pane layout). */
  const listShown = !openId || pane;

  const title = panel === "scheduled" ? "Scheduled" : viewTitle(view, mailboxes);
  const aiCategories = useSettings().values["ai.categories"];
  const splitNames = useMemo(
    () => ({
      mailbox: (id: string) => mailboxes.find((m) => m.id === id)?.name ?? id,
      account: (id: string) => accountsArr.find((a) => a.id === id)?.email ?? id,
      aiCategory: (id: string) => aiCategories.find((c) => c.id === id)?.name ?? id,
    }),
    [mailboxes, accountsArr, aiCategories],
  );
  const vAccount = viewAccount(view, mailboxes, accountsArr);
  // P2: badges move with the keypress (pending patches folded in, never counted twice).
  const mbCarry = useRef<PatchCarry>(null);
  const splCarry = useRef<PatchCarry>(null);
  const sidebarMailboxes = useMemo(
    () => adjustMailboxes(mailboxes, (mbCarry.current ??= new PatchCarry()).take(triage.overlay, mailboxesAsOf)),
    [mailboxes, mailboxesAsOf, ov, triage], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const tabSplits = useMemo(
    () => (splits ? adjustSplits(splits, (splCarry.current ??= new PatchCarry()).take(triage.overlay, splitsAsOf())) : splits),
    [splits, ov, triage], // eslint-disable-line react-hooks/exhaustive-deps
  );

  return (
    <div className={`shell${focusOn ? " shell--focus" : ""}`}>
      <Sidebar
        view={baseView}
        onView={setView}
        extras={sidebarExtras}
        accounts={accountsArr}
        mailboxes={sidebarMailboxes}
        onAddAccount={sidebarAddAccount}
        onOpenAccounts={sidebarOpenAccounts}
        // ⌘B / ⌘\ do nothing in focus mode: the sidebar is hidden there.
        keysEnabled={!modal && !focusOn}
        thinkLater={sidebarThinkLater}
      />
      <main
        ref={mainRef}
        className={`main${pane ? " main--pane" : ""}`}
        data-pane-region={pane ? (openId ? "pane" : "list") : undefined}
        style={pane ? { ["--row-h" as string]: `${ROW_H_PANE}px` } : undefined}
      >
        {focus && (
          <FocusBar
            s={focus}
            title={focus.view.kind === "split" ? (splits?.find((x) => x.id === (focus.view as { id: string }).id)?.name ?? "Inbox") : viewTitle(focus.view, mailboxes)}
            order={focus.order}
            onOrder={setFocusOrder}
          />
        )}
        <div className="main-listcol" onPointerDown={pane ? listRegion : undefined}>
        <div className={`main-bar${listShown && search.active ? " main-bar--search" : ""}`} data-tauri-drag-region hidden={focusOn}>
          {listShown && search.active && (
            <SearchBar mode={search} mailboxes={mailboxes} accounts={accountsArr} onSubmit={() => setSel({ index: 0, id: rows.get(0)?.id ?? null })} />
          )}
          {/* Beside the reading pane the selection card says it (the bar is the search field's). */}
          {listShown && search.active && checked.size > 0 && !pane && (
            <span className="main-sub main-selected" data-tip="Actions apply to the selection. Esc clears it.">
              {plural(selectedCount, "conversation")} selected
              <kbd>Esc</kbd>
            </span>
          )}
          {listShown && !search.active && (
            <div className="main-title" data-tauri-drag-region>
              <h1 data-tauri-drag-region>{title}</h1>
              {vAccount && (
                <span className="main-sub" data-tauri-drag-region>
                  <span className="acc-dot" style={{ ["--acc" as string]: accountColor(vAccount.color) }} />
                  {vAccount.email}
                </span>
              )}
              {checked.size > 0 ? (
                <span className="main-sub main-selected" data-tip="Actions apply to the selection. Esc clears it.">
                  {plural(selectedCount, "conversation")} selected
                  <kbd>Esc</kbd>
                </span>
              ) : (
                !panel &&
                (snoozedView
                  ? // Reminders lists both kinds (the role view holds only the ones that left the inbox).
                    remindStore.list().length > 0 && (
                      <span className="main-sub" data-tauri-drag-region>
                        {plural(remindStore.list().length, "reminder")}
                      </span>
                    )
                  : rows.total !== null &&
                    rows.total > 0 && (
                      <span className="main-sub" data-tauri-drag-region>
                        {plural(rows.total, "conversation")}
                      </span>
                    ))
              )}
              {!panel && checked.size === 0 && (isInboxView(baseView) || baseView.kind === "split") && <InboxChip view={baseView} version={version} />}
            </div>
          )}
          <span className="main-bar-spacer" data-tauri-drag-region />
          <SyncSummary
            accounts={accountsArr}
            inSidebar={!focusOn && !rail}
            onReauth={reauthAccount}
            onCancelReauth={() => void cancelReauth({ cancel: () => api.oauthCancel() })}
            onOpenAccounts={() => {
              setPalette(false);
              setSettings("accounts");
            }}
          />
          <button className="main-k" onClick={() => setPalette(true)} data-tip="Command palette" data-cmd="palette.open" aria-label="Command palette">
            <kbd>⌘</kbd>
            <kbd>K</kbd>
          </button>
        </div>

        <div className="main-body" hidden={(!!openId && !pane) || focusOn}>
          {panel === "scheduled" ? (
            <ScheduledView accounts={accounts} now={now} active={!modal && !openId && !composer} onEdit={reopenScheduled} />
          ) : snoozedView ? (
            <SnoozedView
              accounts={accounts}
              mine={myEmails}
              now={now}
              active={!modal && !openId && !composer}
              openId={openId}
              following={snoozedFollow}
              onOrder={(ids) => {
                snoozedOrder.current = ids;
              }}
              onCursor={setSnzCursor}
              onOpen={(id) => {
                prefetchThread(id);
                setOpenId(id);
              }}
            />
          ) : (
          <div className={`main-col${view.kind === "split" && splitsEnabled(splits) ? " main-col--split" : ""}`}>
            {view.kind === "split" && splitsEnabled(splits) && (
              <SplitTabs splits={tabSplits ?? splits} active={view.id} onSelect={(id) => setView({ kind: "split", id })} onEdit={() => keymap.run("splits.edit")} names={splitNames} />
            )}
            <ThreadList
              cache={rows}
              checked={checked}
              onToggleCheck={onToggleCheck}
              onAction={rowAction}
              version={version}
              viewKey={vkey}
              active={!openId || pane}
              selectedIndex={sel.index}
              onOpen={pane ? previewAt : openAt}
              onOpenFocus={pane ? openAt : undefined}
              rowHeight={pane ? ROW_H_PANE : ROW_H}
              accounts={accounts}
              mine={myEmails}
              now={now}
              empty={
                zeroFor === vkey && !search.active ? (
                  <ZeroState
                    kind={isThinkLaterView(view) ? "pile" : view.kind === "split" ? "split" : view.kind === "mailbox" ? "account" : "inbox"}
                    name={view.kind === "split" ? (splits?.find((x) => x.id === (view as { id: string }).id)?.name ?? undefined) : view.kind === "mailbox" ? title : undefined}
                    hour={new Date().getHours()}
                    next={
                      view.kind === "split" && splitsEnabled(splits)
                        ? (() => {
                            const o = (tabSplits ?? splits)?.find((x) => x.id !== (view as { id: string }).id && x.total > 0);
                            return o ? { name: o.name, count: o.total, onGo: () => setView({ kind: "split", id: o.id }) } : null;
                          })()
                        : null
                    }
                  />
                ) : search.active ? (
                  <SearchEmpty session={search.session} />
                ) : view.kind === "split" && splitsEnabled(splits) ? (
                  <SplitEmpty splits={splits} current={view.id} syncing={syncing} onGo={(id) => setView({ kind: "split", id })} />
                ) : (
                  <EmptyView view={view} syncing={syncing} />
                )
              }
              onRetry={() => void cache.refresh()}
            />
          </div>
          )}
        </div>
        </div>

        {pane && (
          <section
            ref={paneRef}
            className="pane"
            aria-label="Reading pane"
            data-pane-id={paneId ?? ""}
            onPointerDown={paneRegion}
          >
            {checked.size > 0 && !openId ? (
              <PaneSelection count={selectedCount} all={!!allSel} title={title} />
            ) : !openId && cursorRow?.server && !snoozedView ? (
              <PaneServerRow row={cursorRow} mine={myEmails} />
            ) : paneId ? (
              <ThreadView
                threadId={paneId}
                backLabel={search.active ? "Search" : title}
                neighbours={neighbours}
                accounts={accounts}
                mine={myEmails}
                now={now}
                onBack={() => setOpenId(null)}
                rowStarred={paneRow?.starred}
                rowUnread={paneRow?.unread}
                onShown={onThreadShown}
                keyScope={modal ? "none" : openId ? "full" : "preview"}
                onReplyTarget={onReplyTarget}
              />
            ) : (
              <PaneEmpty loading={!snoozedView && rows.total === null} />
            )}
          </section>
        )}
        {pane && <PaneDivider mainRef={mainRef} width={paneListWant} />}

        {openId && !pane && (
          <ThreadView
            threadId={openId}
            backLabel={focusOn ? "Leave focus" : search.active ? "Search" : title}
            neighbours={neighbours}
            accounts={accounts}
            mine={myEmails}
            now={now}
            onBack={focusOn ? exitFocus : () => setOpenId(null)}
            rowStarred={openRow?.starred}
            rowUnread={openRow?.unread}
            onShown={onThreadShown}
            keyScope={modal ? "none" : "full"}
            onReplyTarget={onReplyTarget}
          />
        )}
        {focus && !openId && (focus.phase === "ended" ? (
          <FocusEnd s={focus} pileCount={thinkLaterStore.count()} inPile={isThinkLaterView(focus.view)} title={focus.view.kind === "split" ? (splits?.find((x) => x.id === (focus.view as { id: string }).id)?.name ?? "Inbox") : viewTitle(focus.view, mailboxes)} />
        ) : focus.phase === "checkpoint" ? (
          <FocusCheckpoint s={focus} />
        ) : (
          <FocusLoading />
        ))}
        {focus && openId && !composer && <FocusKeys inPile={isThinkLaterView(focus.view)} />}

        {insightsMounted && <InsightsView open={insightsOpen} active={insightsOpen && !overlay} />}
        {composer && (
          <Composer
            key={composer.key}
            init={composer}
            detail={composer.threadId ? peekThread(composer.threadId) : undefined}
            mine={myEmails}
            accounts={accounts}
            onClose={onComposerClose}
            onSend={onSend}
          />
        )}
      </main>

      <ChordHint sidebar={!focusOn} alsoShow={railMore} />
      {delightPop === "week" && <WeekPopover />}
      {delightPop === "how" && <HowWeCount />}
      {remindPick &&
        (() => {
          const one = remindEditing();
          const n = pickAll.current ? Math.max(0, pickAll.current.total - pickAll.current.excluded.size) : remindPick.rows.length;
          return (
            <WhenPicker
              title={remindTitle(n, !!one)}
              titleTip={REMIND_TITLE_TIP}
              verb="Remind"
              mode={{ ifNoReply: remindPick.ifNoReply, set: setRemindMode }}
              current={one?.due ?? null}
              validate={remindValidator()}
              onRemove={
                one
                  ? () => {
                      setRemindPick(null);
                      void removeReminders([one.threadId]);
                    }
                  : undefined
              }
              onKeep={
                one
                  ? () => {
                      setRemindPick(null);
                      void editReminder(one, new Date(one.due * 1000), remindPick.ifNoReply);
                    }
                  : undefined
              }
              onPick={applyRemind}
              onClose={() => {
                pickAll.current = null;
                setRemindPick(null);
              }}
            />
          );
        })()}
      {thinkPick && (
        <WhenPicker
          title={thinkPick.length === 1 ? "Think later until" : `Think later: ${thinkPick.length.toLocaleString()} conversations until`}
          verb="Bring back"
          headerNote="sooner if someone replies"
          current={thinkPick.length === 1 ? (thinkLaterStore.get(thinkPick[0].id)?.resurfaceAt ?? null) : null}
          options={
            thinkPick.some((r) => thinkLaterStore.get(r.id)?.resurfaceAt)
              ? [{ id: "notime", label: "No time", tip: "Keep it on the pile with no time", onSelect: () => applyThinkPick(null) }]
              : []
          }
          onPick={(at, label) => applyThinkPick(at, label)}
          onClose={() => setThinkPick(null)}
        />
      )}
      {splitEditor !== false && (
        <SplitEditor
          accounts={accountsArr}
          mailboxes={mailboxes}
          initial={splitEditor}
          onClose={() => setSplitEditor(false)}
          onChanged={() => {
            // Split membership changed without a mail:changed: cached split pages are stale.
            noteViewChange(null, true);
            void reloadSplits().then(() => cache.refresh());
          }}
        />
      )}
      {settings !== false && (
        <SettingsPanel
          section={sectionId(settings)}
          jump={settingsJump}
          aiFocus={aiFocus}
          onClose={() => {
            setSettings(false);
            setAiFocus(null);
            setSettingsJump(null);
          }}
          onAddAccount={() => {
            setSettings(false);
            setAiFocus(null);
            setSettingsJump(null);
            setAdding(true);
          }}
        />
      )}
      <LatePrompt onEdit={reopenScheduled} composerOpen={!!composer} />
      <ToastHost top={!!composer} />
      <SyncIndicator accounts={accountsArr} />
      {asking && <AiAsk accounts={accountsArr} onClose={() => setAsking(false)} onOpenThread={openFromAsk} />}
      <AiHost keysActive={!modal} />
      {palette && (
        <Palette
          mailboxes={mailboxes}
          accounts={accountsArr}
          actions={{
            navigate: setView,
            composeTo: (p) => void composeTo(p),
            search: (q) => void openSearch(q),
            reauth: (id) => {
              const a = accountsArr.find((x) => x.id === id);
              if (a) reauthAccount(a);
            },
            openSetting: (section, row) => void openSettings(section, row)(),
          }}
          onClose={() => setPalette(false)}
        />
      )}
      {sheet && <ShortcutSheet live={sheet} onClose={() => setSheet(null)} onOpenSettings={() => requestAnimationFrame(() => keymap.run("settings.shortcuts"))} />}
      {picker && (
        <MovePicker
          mailboxes={mailboxes}
          accounts={accounts}
          accountIds={
            pickAll.current?.resolved
              ? pickAll.current.resolved.accounts.filter((x) => x.count > 0).map((x) => x.accountId)
              : [...new Set(picker.map((r) => r.accountId))]
          }
          currentMailboxId={view.kind === "mailbox" ? view.id : null}
          count={pickAll.current ? Math.max(0, pickAll.current.total - pickAll.current.excluded.size) : picker.length}
          onPick={pickMove}
          onClose={() => {
            pickAll.current = null;
            setPicker(null);
          }}
        />
      )}
      {adding && (
        <div className="modal-scrim" onMouseDown={(e) => e.target === e.currentTarget && setAdding(false)}>
          <div className="modal" role="dialog" aria-label="Add account">
            <div className="modal-head">
              <h2>Add account</h2>
              <button className="modal-close" onClick={() => setAdding(false)} data-tip="Close" data-keys="escape" aria-label="Close">
                <kbd>Esc</kbd>
              </button>
            </div>
            <AddAccount accounts={accountsArr} onAdded={() => void reloadAccounts()} />
          </div>
        </div>
      )}
      <PasswordPrompt accounts={accountsArr} />
    </div>
  );
}

function SyncSummary({
  accounts,
  inSidebar,
  onReauth,
  onCancelReauth,
  onOpenAccounts,
}: {
  accounts: AccountLive[];
  /** The expanded sidebar is on screen: its attention slot is the one home for a sign-in or a
   *  sync error (and for everything offline), so this notice does not repeat it. */
  inSidebar: boolean;
  onReauth: (a: AccountLive) => void;
  onCancelReauth: () => void;
  onOpenAccounts: () => void;
}) {
  // ACC-5: the warning is the way in: one account needing sign-in → sign in now; else
  // Settings › Accounts.
  const action = summaryAction(accounts);
  const reauth = useReauth(action?.kind === "reauth" ? action.account.id : "");
  // Syncing and pending changes are the sync indicator's (bottom right); this is for what needs
  // the user: sign-in, errors, offline.
  const bad = inSidebar ? [] : accounts.filter((a) => a.state === "needs-auth" || a.state === "error");
  const offline = accounts.filter((a) => a.state === "offline");
  const allOffline = offline.length > 0 && offline.length === accounts.length;
  // The same short name as the sidebar ("larkhill.co"); the address is in the tooltip.
  const short = (a: AccountLive) => accountShortName(a, accounts);
  let text = "";
  let cls = "";
  if (bad.length) {
    text = bad.length === 1 ? `${short(bad[0])} needs attention` : `${bad.length} accounts need attention`;
    cls = "is-warn";
  } else if (offline.length && !(inSidebar && allOffline)) {
    text = offline.length === 1 && accounts.length > 1 ? `${short(offline[0])} offline` : "Offline";
    cls = "is-muted";
  }
  if (!text) return null;
  const title = accounts.map((a) => `${a.email}: ${a.state}`).join("\n");
  if (action && bad.length) {
    const one = action.kind === "reauth" ? accounts.find((a) => a.id === action.account.id) : undefined;
    const waiting = reauth?.phase === "waiting";
    return (
      <button
        className={`sync-summary ${cls}`}
        data-tip={`${title}\n\n${one ? (waiting ? "Click to stop waiting for the browser sign-in" : `Click to sign in to ${one.email} again`) : "Click to open Settings › Accounts"}`}
        onClick={() => (one ? (waiting ? onCancelReauth() : onReauth(one)) : onOpenAccounts())}
      >
        <span className="sync-summary-dot" />
        {one && waiting
          ? "Waiting for browser… · Cancel"
          : one && one.provider === "imap"
            ? `${short(one)} needs its password · Enter password`
            : one
              ? `${short(one)} needs sign-in · Sign in again`
              : text}
      </button>
    );
  }
  return (
    <span className={`sync-summary ${cls}`} role="status" data-tip={title}>
      <span className="sync-summary-dot" />
      {text}
    </span>
  );
}

const EMPTY: Partial<Record<Role, [string, string]>> = {
  inbox: ["Inbox zero.", "Nothing is waiting on you. New mail appears here on its own."],
  starred: ["Nothing starred.", "Starred conversations collect here."],
  sent: ["Nothing sent yet.", ""],
  drafts: ["No drafts.", ""],
  all: ["No mail yet.", ""],
  trash: ["Trash is empty.", ""],
  spam: ["No spam.", "The filters are doing their job."],
  snoozed: ["No reminders.", ""],
};

function EmptyView({ view, syncing }: { view: View; syncing: boolean }) {
  const [t, b] = view.kind === "role" ? (EMPTY[view.role] ?? ["Empty.", ""]) : ["This mailbox is empty.", ""];
  return (
    <div className={`empty${view.kind === "role" && view.role === "inbox" ? " empty--zero" : ""}`}>
      <p className="empty-title">{t}</p>
      {syncing ? <p className="empty-body">Still syncing — mail will appear as it arrives.</p> : b && <p className="empty-body">{b}</p>}
      <ShortcutsHint className="empty-hint" />
    </div>
  );
}

function ChordHint({ sidebar, alsoShow }: { sidebar: boolean; alsoShow?: ReadonlySet<string> }) {
  const [seq, setSeq] = useState<string | null>(null);
  useEffect(() => keymap.onPendingChange(setSeq), []);
  useEffect(() => {
    if (!seq) return;
    const t = setTimeout(() => setSeq(null), keymap.sequenceTimeout);
    return () => clearTimeout(t);
  }, [seq]);
  if (!seq) return null;
  const opts = seq === "g" ? chordOptions(sidebar, alsoShow) : null;
  return (
    <div className="chord-hint" role="status">
      <kbd>{seq.toUpperCase()}</kbd>
      {opts ? (
        <span className="chord-hint-opts">
          {opts.map((o) => (
            <span key={o.key + o.title}>
              <kbd>{o.key}</kbd> {o.title}
            </span>
          ))}
        </span>
      ) : (
        <span>…</span>
      )}
    </div>
  );
}
