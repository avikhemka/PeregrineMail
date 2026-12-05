// CMP-1..10: the composer. Opens on the keypress with what we already know
// (recipients and subject from the cached thread), then folds in the
// backend's draft (From + reason, signature, quote) without touching anything
// the user has typed meanwhile. Autosaves every 500 ms of quiet (CMP-7).
//
// Keyboard: Tab walks To → Cc → Bcc → Subject → Body (Tab in the body stays there: Editor.tsx);
// ⌘↵ send; Esc close (the draft is kept); ⌘⇧F From; ⌥⌘S signature for this email; ⌘⇧⌫
// discard (undoable: Shell). Keys typed inside the composer never reach the list shortcuts, a
// held key's repeat runs no composer command, and focus comes back here after a popover or a
// click on the composer's chrome.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { inTauri, type AccountSummary, type Participant, type ThreadDetail } from "../../lib/api";
import { chordFromEvent, displayKeys, isImeKey, keymap } from "../../lib/keys";
import { accountColor } from "../../lib/format";
import { formatBytes } from "../../lib/time";
import { useCommand } from "../../app/keyboard";
import { IconClip, IconClose, IconWarn } from "../../app/icons";
import { FileIcon } from "../thread/FileIcon";
import { preview as quickLook } from "../thread/fileStore";
import { ATTACH_LIMIT, ATTACH_WARN, fileTip, mb, middleTruncate } from "../../lib/fileKind";
import { composeApi, errText, reasonText, warningText, type ComposeKind, type DraftAttachment, type DraftPatch, type DraftState, type Identity } from "./api-compose";
import { createAutosave } from "./autosave";
import { isInlinePart, markDraftClosed, markDraftOpen } from "./recovery";
import { Editor, type EditorHandle } from "./Editor";
import { FromSwitcher, peekIdentities, useIdentities } from "./FromSwitcher";
import { hasOwnText, mergeServerDraft, provisionalFields, switchFrom, type FieldName } from "./model";
import { SignaturePicker } from "./SignaturePicker";
import { signatureIdFor } from "./signature";
import { editorSelection, focusEditorAt, signatureInEditor, swapSignature } from "./signatureSwap";
import { invalidateSignatures, loadSignatures, peekSignatures } from "../settings/signatureCache";
import type { Signature } from "../settings/api";
import { RecipientField, type RecipientFieldHandle } from "./RecipientField";
import { MovesContext, useRecipientMoves } from "./recipientMoves";
import { isValidEmail } from "./recipients";
import "./composer.css";
import { AiComposer, type AiComposerGuard } from "../ai/AiComposer";
import { cleanBody } from "../ai/insert";
import { composerTakesEsc } from "../ai/escOrder";
import { WhenPicker } from "../snooze/WhenPicker";
import { RemindChip } from "../snooze/FollowUp";
import { REMIND_PRESETS, autoRemind, modeText, remindConflictReason, remindConflicts, remindFrom, remindFromDraft, remindOptions, remindToastText, remindValidator, type RemindState } from "../snooze/remind";
import { getSetting, useSettings } from "../settings/store";
import type { RemindOptions } from "../../lib/api";
import { IconClockSmall } from "../snooze/icons";
import { MAX_ATTACH, attachHold, attachTotal, chipOf, holdText, mergeChips, twoStepHold, uploadFiles, type LocalAtt } from "./attachments";
import { closeKind, initialSchedule, sendTime } from "./schedule";
import { justAnsweredLate } from "../scheduled/answered";
import { useChipDraft, type ChipComposeInit, type ChipDraftGuard } from "../chips/chipDraft";
import { ChipStatus } from "../chips/ChipStatus";

declare global {
  interface Window {
    /** Dev: keypress → composer painted (ms). */
    __pgComposerOpen?: number[];
  }
}

export interface ComposeInit {
  kind: ComposeKind;
  threadId?: string;
  /** Reply / forward to this message of the thread (a message header's buttons); unset = the newest. */
  messageId?: string;
  /** Account of the thread (only used to guess From before the draft exists). */
  accountId?: string;
  /** Reopen an existing draft (undo send, failed send). */
  reopen?: DraftState;
  /** performance.now() at the keypress, for the open-latency measurement. */
  openedAt?: number;
  /** New mail only: prefilled recipients (palette "Write to …"). */
  to?: Participant[];
  /** Answer chips: the reply a chip writes (recipients, body; src/features/chips). */
  chip?: ChipComposeInit;
}

export interface SendRequest {
  /** Saves everything and resolves to the draft to send. */
  prepare: () => Promise<DraftState>;
  markDone: boolean;
  threadId: string | null;
  subject: string;
  /** M4 send later (SND-2): unix seconds + its label for the toast. */
  sendAt?: number;
  sendAtLabel?: string;
  /** SNZ-5 "remind me": stored with the send (R12). */
  remind?: RemindOptions;
  /** The send toast's reminder line ("Reminder Mon 7 Dec, 09:00 if no reply."). */
  remindText?: string;
  /** Everything on screen; the backend applies it atomically with the send. */
  patch?: DraftPatch;
  /** Runs once the message leaves the undo window (never when it is undone). */
  onReleased?: () => void;
  /** Runs when the send is undone (or fails) and the draft reopens. */
  onUndone?: () => void;
  /** Answer chips: the chip context the reopened draft gets back (status line, flags, ⌘↵ rule). */
  chip?: ChipComposeInit;
}

/** ⌘⇧⌫ on a draft with content: it is saved, and deleted only once the undo window closes. */
export interface DiscardUndo {
  /** The draft as it was on screen (resolves once saved). */
  draft: Promise<DraftState>;
  /** Delete it for good (the undo window closed). */
  discard: () => void;
}

interface Props {
  init: ComposeInit;
  detail?: ThreadDetail;
  mine: Set<string>;
  accounts: Map<string, AccountSummary>;
  onClose: (how: "kept" | "unscheduled" | "discarded" | "empty", undo?: DiscardUndo) => void;
  onSend: (req: SendRequest) => void;
}

const COMPOSER_COMMANDS = new Set(["composer.send", "composer.sendAlt", "composer.from", "composer.signature", "composer.discard", "nav.back", "ai.compose", "composer.sendLater", "composer.remind", "chips.nextFlag", "composer.attach", "composer.attachments"]);

/** How long a forwarded original may take to download before its chip offers Retry. */
const FETCH_GIVE_UP_MS = 90_000;
const FETCH_POLL_MS = 1500;
/** While waiting for a forward's original, ask the engine again this often. */
const FETCH_REASK_MS = 20_000;
const FWD_QUOTE = '[data-peregrine-quote="forward"]';
/** Bytes of a draft's inline body images. */
const inlineTotal = (list: readonly DraftAttachment[]) => list.filter(isInlinePart).reduce((n, a) => n + (a.size || 0), 0);

export function Composer({ init, detail, mine, accounts, onClose, onSend }: Props) {
  const reopen = init.reopen;
  const settings = useSettings();
  const initial = useMemo(
    () =>
      reopen
        ? { to: reopen.to, cc: reopen.cc, bcc: reopen.bcc, subject: reopen.subject }
        : { ...provisionalFields(init.kind, detail, mine), ...(init.to ? { to: init.to } : {}), ...(init.chip && !init.chip.aiBar ? { to: init.chip.to, cc: init.chip.cc } : {}) },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  const [to, setTo] = useState<Participant[]>(initial.to);
  const [cc, setCc] = useState<Participant[]>(initial.cc);
  const [bcc, setBcc] = useState<Participant[]>(initial.bcc);
  const [subject, setSubject] = useState(initial.subject);
  const [showCopies, setShowCopies] = useState(initial.cc.length > 0 || initial.bcc.length > 0 || init.kind === "new");
  const identities = useIdentities();
  const guessFrom = (): Identity | null => {
    const ids = peekIdentities();
    if (!ids?.length) return null;
    const acc = detail?.accountId ?? init.accountId;
    const accEmail = acc ? accounts.get(acc)?.email : undefined;
    return ids.find((i) => accEmail && i.email === accEmail) ?? ids[0];
  };
  const [from, setFrom] = useState<{ id: Identity | null; reason: string; warning: string | null }>(() =>
    reopen
      ? { id: reopen.from, reason: reasonText(reopen.fromReason), warning: warningText(reopen.fromWarning) }
      : { id: guessFrom(), reason: "", warning: null },
  );
  const [switcher, setSwitcher] = useState(false);
  // ⌥⌘S: the signature of this email only (signature library). `sigPick` is the library id
  // chosen here (null = none); undefined = the From identity's default for this kind of draft.
  const [sigOpen, setSigOpen] = useState(false);
  const [sigPick, setSigPick] = useState<string | null | undefined>(undefined);
  const [library, setLibrary] = useState<Signature[] | null>(peekSignatures);
  // Where focus goes when the picker closes: another field it was opened from, else the body
  // at `sigCaret` (the caret in the body when it opened; the end of the user's text if none).
  const sigReturn = useRef<HTMLElement | null>(null);
  const sigCaret = useRef<Range | null>(null);
  // Pasted images are inline parts in the body, not attachment chips.
  const [atts, setAtts] = useState<LocalAtt[]>(() => (reopen?.attachments ?? []).filter((a) => !isInlinePart(a)).map(chipOf));
  // A forward (docs/attachments.md §3.5): files on earlier messages offered as one chip, and
  // whether the original's body (so its file list) is still downloading.
  const [earlier, setEarlier] = useState(reopen?.earlierFiles ?? null);
  const [sourcePending, setSourcePending] = useState(!!reopen?.sourcePending);
  // The original took too long (the note offers Retry), and whether the quote stayed a preview
  // because it was edited before the original arrived.
  const [pendingGaveUp, setPendingGaveUp] = useState(false);
  const [quotePreview, setQuotePreview] = useState(!!reopen?.quotePreview);
  /** The backend's quote swaps seen (a bump: swap the editor's quote block too). */
  const quoteRev = useRef(reopen?.quoteRev ?? 0);
  // Pasted and forwarded body images count toward the 25 MB like the chips.
  const [inlineBytes, setInlineBytes] = useState(() => inlineTotal(reopen?.attachments ?? []));
  /** The two-step ⌘↵ over failed attachments / a pending original: armed by the first press. */
  const holdArmed = useRef<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(reopen?.saveError ?? null);
  const [save, setSave] = useState<"idle" | "saving" | "saved" | "error">(reopen ? "saved" : "idle");
  const [problem, setProblem] = useState<string | null>(null);
  const [confirmFrom, setConfirmFrom] = useState(false);
  // CMP-8: on a reply ⌘↵ and ⌘⇧↵ are Send and mark done / Send; `compose.sendAndMarkDone`
  // picks which key is which (read when the key is pressed).
  const isReply = init.kind === "reply" || init.kind === "replyAll";
  // M4: send later picker (⌘⇧L) and the Remind picker (⌘⇧H, ⌥⌘R; SNZ-5).
  const [laterOpen, setLaterOpen] = useState(false);
  const [remind, setRemindState] = useState<RemindState | null>(() => remindFromDraft(reopen));
  const [remindOpen, setRemindOpen] = useState(false);
  // The mode the picker sets: the reminder's, else the default (Settings → Reminders).
  const [remindMode, setRemindMode] = useState<boolean>(() => remindFromDraft(reopen)?.ifNoReply ?? getSetting("remind.defaultMode") !== "regardless");
  // E4: a default reminder fills the chip until the owner changes or removes it.
  const remindTouched = useRef(!!reopen);
  const setRemind = (r: RemindState | null) => {
    remindTouched.current = true;
    setRemindState(r);
  };
  // SND-3: a scheduled send opened for editing keeps its time: ⌘↵ re-queues it for then.
  // Clearing it sends now; picking a new time in Send later replaces it.
  const [scheduled, setScheduled] = useState(() => initialSchedule(reopen));
  // E4: default reminders (Settings → Reminders, off by default): pre-filled while the owner
  // has not touched the chip, so it is visible before sending and removed with the same key.
  // "Weekdays only" depends on when it goes, so it is worked out from the send time (Send
  // later, else now) here and again at ⌘↵.
  const autoFor = (recipients: Participant[], sendAt: number): RemindState | null => {
    const auto = getSetting("remind.auto");
    if (auto !== "external") return null;
    return autoRemind(
      { auto, days: getSetting("remind.autoDays"), weekdaysOnly: getSetting("remind.weekdaysOnly"), ifNoReply: getSetting("remind.defaultMode") !== "regardless" },
      recipients,
      getSetting("internalDomains"),
      mine,
      sendAt,
    );
  };
  const scheduledAt = scheduled && scheduled.at > Date.now() / 1000 ? scheduled.at : null;
  useEffect(() => {
    if (remindTouched.current) return;
    if (getSetting("remind.auto") !== "external") return;
    setRemindState(autoFor([...to, ...cc, ...bcc], scheduledAt ?? Math.floor(Date.now() / 1000)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [to, cc, bcc, scheduledAt]);
  const [dragging, setDragging] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  // A chip's recipients are the plan's: the backend's draft never replaces them.
  const touched = useRef(new Set<FieldName>(init.chip && !init.chip.aiBar && !reopen ? (["to", "cc"] as FieldName[]) : []));
  const draftRef = useRef<DraftState | null>(reopen ?? null);
  const editor = useRef<EditorHandle>(null);
  const toRef = useRef<RecipientFieldHandle>(null);
  const ccRef = useRef<RecipientFieldHandle>(null);
  const bccRef = useRef<RecipientFieldHandle>(null);
  // To / Cc / Bcc: each field's change marks the draft edited; chips move between them (drag,
  // ⌥⌘T / ⌥⌘C / ⌥⌘B, the chip menu; recipientMoves.ts).
  const setRcpt = {
    to: (v: Participant[]) => {
      setTo(v);
      edit("to", { to: v });
    },
    cc: (v: Participant[]) => {
      setCc(v);
      edit("cc", { cc: v });
    },
    bcc: (v: Participant[]) => {
      setBcc(v);
      edit("bcc", { bcc: v });
    },
  };
  const moves = useRecipientMoves({ to, cc, bcc }, setRcpt, showCopies, setShowCopies);
  const subjectRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const finished = useRef(false);
  const fromRef = useRef(from);
  fromRef.current = from;

  // Where the owner was working in the composer: the last field with focus, or the body and its
  // caret. Popovers (From, Send later, a picker's input) give focus back here when they close,
  // and so does a click on composer chrome that leaves focus nowhere (WKWebView focuses no
  // button or checkbox on click): with focus on <body> the next letters would run list commands.
  const lastField = useRef<HTMLElement | null>(null);
  const lastCaret = useRef<Range | null>(null);
  const refocus = () => {
    const f = lastField.current;
    const el = editor.current?.el();
    if (f && f !== el && f.isConnected && rootRef.current?.contains(f)) f.focus({ preventScroll: true });
    else if (el) focusEditorAt(el, lastCaret.current);
  };
  // The caret in the body, kept as it moves (WebKit has already dropped the selection when the
  // body's blur fires).
  useEffect(() => {
    const on = () => {
      const el = editor.current?.el();
      const r = el && document.activeElement === el ? editorSelection(el) : null;
      if (r) lastCaret.current = r;
    };
    document.addEventListener("selectionchange", on);
    return () => document.removeEventListener("selectionchange", on);
  }, []);
  // The late-send prompt closed over this composer: back to where the owner was writing.
  useEffect(() => {
    const on = () => {
      if (!finished.current) refocus();
    };
    window.addEventListener("pg:composer-refocus", on);
    return () => window.removeEventListener("pg:composer-refocus", on);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  /** After a click in the composer: if focus ended up nowhere, put it back. */
  const keepFocusIn = () =>
    setTimeout(() => {
      if (finished.current || !rootRef.current?.isConnected) return;
      const a = document.activeElement;
      if (!a || a === document.body || a === document.documentElement) refocus();
    }, 0);

  // Draft creation starts on the keypress, in parallel with the first paint.
  // useState initialisers run once per mount (memos re-run on Fast Refresh and would create a second draft).
  const [draftPromise] = useState<Promise<DraftState>>(() =>
    reopen ? Promise.resolve(reopen) : composeApi.draftCreate({ kind: init.kind, threadId: init.threadId, ...(init.messageId ? { messageId: init.messageId } : {}), ...(init.to ? { to: init.to } : {}) }),
  );

  // M5: AI drafting state (a draft streaming into the body must never be sent or saved).
  const aiGuard = useRef<AiComposerGuard | null>(null);
  // Answer chips: the chip draft streaming in, its blanks, the two-step ⌘↵.
  const chipGuard = useRef<ChipDraftGuard | null>(null);

  /** Adopt the backend's view of From (CMP-3/4/10) unless the user chose one. */
  const adoptServer = useCallback((d: DraftState) => {
    draftRef.current = d;
    setSyncError(d.saveError);
    setInlineBytes(inlineTotal(d.attachments));
    const cur = fromRef.current;
    if (!touched.current.has("from") && !d.fromPinned) {
      // Not while an AI round streams into the body: rewriting the body would cut the stream
      // off; the next save adopts it.
      if (cur.id && cur.id.email !== d.from.email && editor.current && !aiGuard.current?.streaming()) {
        // The backend's rule picked another identity: swap the signature here too.
        const { bodyHtml } = switchFrom(editor.current.getHtml(), d.from, init.kind);
        editor.current.setHtml(bodyHtml);
        setSigPick(undefined);
        // cleanBody: an AI session's region markup never reaches the draft.
        autosave.schedule({ bodyHtml: cleanBody(bodyHtml) });
      }
      setFrom({ id: d.from, reason: reasonText(d.fromReason), warning: warningText(d.fromWarning) });
    } else {
      setFrom((f) => ({ ...f, reason: reasonText(d.fromReason) || f.reason, warning: warningText(d.fromWarning) }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const [autosave] = useState(() =>
      createAutosave<DraftPatch>(
        async (patch) => {
          setSave("saving");
          const d = await draftPromise;
          const next = await composeApi.draftUpdate(d.draftId, patch);
          adoptServer(next);
        },
        { delayMs: 500, onSaved: () => setSave("saved"), onError: () => setSave("error") },
      ),
  );

  // CMP-7: remember this draft is open, so a crash or quit offers it again at launch.
  useEffect(() => {
    let id: string | null = null;
    draftPromise.then((d) => {
      id = d.draftId;
      if (!finished.current) markDraftOpen(d.draftId);
    }, () => {});
    return () => {
      if (id && finished.current) markDraftClosed(id);
    };
  }, [draftPromise]);

  // Fold the created draft into what's on screen.
  useEffect(() => {
    if (reopen) return;
    let live = true;
    draftPromise.then(
      (d) => {
        // Once per composer: StrictMode runs this effect twice in dev, and a body typed (or a
        // chip draft inserted) before the draft existed must get the signature and quote once.
        if (!live) return;
        draftRef.current = d;
        const html = editor.current?.getHtml() ?? "";
        const merged = mergeServerDraft({ to, cc, bcc, subject, bodyHtml: html }, d, touched.current);
        if (!touched.current.has("to")) setTo(merged.to);
        if (!touched.current.has("cc")) setCc(merged.cc);
        if (!touched.current.has("bcc")) setBcc(merged.bcc);
        if (!touched.current.has("subject")) setSubject(merged.subject);
        if (merged.cc.length || merged.bcc.length) setShowCopies(true);
        const ed = editor.current;
        if (ed) {
          if (merged.bodyAppended) ed.el()?.insertAdjacentHTML("beforeend", d.bodyHtml);
          else {
            ed.setHtml(d.bodyHtml);
            if (init.kind === "reply" || init.kind === "replyAll") ed.focus(true);
          }
        }
        adoptServer(d);
        // A forward's attachments: chips appear (merged with anything attached meanwhile).
        if (d.attachments.length) setAtts((list) => mergeChips(d.attachments, list, isInlinePart));
        setEarlier(d.earlierFiles ?? null);
        setSourcePending(!!d.sourcePending);
        setQuotePreview(!!d.quotePreview);
        quoteRev.current = d.quoteRev ?? 0;
        setSave("saved");
        // Anything typed before the draft existed gets saved now.
        if (touched.current.size) {
          autosave.schedule({
            to: touched.current.has("to") ? to : undefined,
            cc: touched.current.has("cc") ? cc : undefined,
            bcc: touched.current.has("bcc") ? bcc : undefined,
            subject: touched.current.has("subject") ? subject : undefined,
            bodyHtml: ed ? cleanBody(ed.getHtml()) : undefined,
          } as DraftPatch);
        }
      },
      (e) => live && setCreateError(errText(e)),
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Open latency (dev) + initial focus.
  useLayoutEffect(() => {
    if (init.kind === "new" || init.kind === "forward") toRef.current?.focus();
    else editor.current?.focus(true);
    if (import.meta.env.DEV && init.openedAt !== undefined) {
      const t0 = init.openedAt;
      requestAnimationFrame(() => {
        const ch = new MessageChannel();
        ch.port1.onmessage = () => {
          const arr = (window.__pgComposerOpen ??= []);
          arr.push(performance.now() - t0);
        };
        ch.port2.postMessage(0);
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const edit = (field: FieldName, patch: DraftPatch) => {
    touched.current.add(field);
    setProblem(null);
    setConfirmFrom(false);
    if (draftRef.current) autosave.schedule(patch);
  };

  const pickFrom = (i: Identity) => {
    setSwitcher(false);
    if (aiGuard.current?.streaming()) {
      // Switching From rewrites the body (the signature): not under a half-written AI text.
      setProblem("The AI is still writing. Wait for it to finish, or press Esc in the AI bar to stop it.");
      return;
    }
    touched.current.add("from");
    const html = editor.current?.getHtml() ?? "";
    const { bodyHtml, patch } = switchFrom(html, i, init.kind);
    editor.current?.setHtml(bodyHtml);
    setSigPick(undefined); // the new address's default signature
    setFrom((f) => ({ id: i, reason: "Chosen by you", warning: f.id?.email === i.email ? f.warning : f.warning }));
    setConfirmFrom(false);
    autosave.schedule({ ...patch, bodyHtml: cleanBody(patch.bodyHtml) });
    void autosave.flush(); // the CMP-10 warning should show right away
    editor.current?.focus();
  };

  // ── signature for this email (⌥⌘S) ──
  // The library is read once, after the composer is on screen (never on the open path).
  useEffect(() => {
    if (peekSignatures()) return;
    const t = setTimeout(() => void loadSignatures().then(setLibrary, () => {}), 400);
    return () => clearTimeout(t);
  }, []);
  const openSig = () => {
    const act = document.activeElement;
    const el = editor.current?.el();
    // Opened from another field (To, Subject, …): focus goes back there. From the body, a
    // button (footer "Signature") or the palette: back to the body, at the caret it had —
    // the selection is still in the body then (WebKit blurs the body on a button click).
    const field =
      act instanceof HTMLElement && act !== el && rootRef.current?.contains(act) && !act.closest(".sig-pop") && act.matches("input, textarea, select, [contenteditable]")
        ? act
        : null;
    sigReturn.current = field;
    sigCaret.current = el && !field ? editorSelection(el) : null;
    setSwitcher(false);
    setLaterOpen(false);
    setSigOpen(true);
    // Shown from the cache at once; refreshed behind it (a background Gmail import may have added one).
    void invalidateSignatures().then(setLibrary, () => setLibrary((l) => l ?? []));
  };
  const closeSig = () => {
    setSigOpen(false);
    const back = sigReturn.current;
    const el = editor.current?.el();
    if (back?.isConnected) back.focus({ preventScroll: true });
    else if (el) focusEditorAt(el, sigCaret.current);
  };
  const pickSig = (s: Signature | null) => {
    const el = editor.current?.el();
    const email = fromRef.current.id?.email ?? "";
    if (el && swapSignature(el, email, s?.html ?? "", sigCaret.current)) edit("body", { bodyHtml: cleanBody(editor.current?.getHtml() ?? "") });
    setSigPick(s?.id ?? null);
    closeSig();
  };
  // The check mark: what is in the body now (right after ⌘Z, and in a reopened draft).
  const sigEl = sigOpen ? editor.current?.el() : null;
  const sigCurrent = sigEl ? signatureInEditor(sigEl, library, [sigPick, from.id ? signatureIdFor(from.id, init.kind) : undefined]) : undefined;

  const fullPatch = (): DraftPatch => {
    // cleanBody: AI caret markers / live wrappers never reach the draft or the wire.
    const p: DraftPatch = { to: toRef.current?.commit() ?? to, cc: ccRef.current?.commit() ?? cc, bcc: bccRef.current?.commit() ?? bcc, subject, bodyHtml: cleanBody(editor.current?.getHtml() ?? "") };
    if (touched.current.has("from") && from.id) p.fromIdentityId = from.id.id;
    return p;
  };

  /** `alt`: the ⌘⇧↵ key (the opposite of ⌘↵ about marking the conversation done). */
  const send = (later?: { at: number; label: string }, alt = false) => {
    if (finished.current) return true;
    if (aiGuard.current?.streaming() || chipGuard.current?.streaming()) {
      setProblem("The AI is still writing. Wait for it to finish, or press Esc in the AI bar to stop it.");
      return true;
    }
    const p = fullPatch();
    const all = [...(p.to ?? []), ...(p.cc ?? []), ...(p.bcc ?? [])];
    if (all.length === 0) {
      setProblem("Add at least one recipient.");
      toRef.current?.focus();
      return true;
    }
    const bad = all.find((r) => !isValidEmail(r.email));
    if (bad) {
      setProblem(`“${bad.email}” isn’t a valid address. Fix or remove it.`);
      return true;
    }
    // Attachments (§3.5 steps 5, 6): wait for uploads and downloads; refuse over the limit;
    // failed files or a still-downloading original: the first press says so, the second sends
    // without them.
    const hold = attachHold(atts, { sourcePending, gaveUp: pendingGaveUp, quotePreview, inlineBytes });
    if (hold) {
      const sig = `${hold.kind}:${hold.kind === "failed" ? hold.names.join("\u0000") : ""}`;
      const twoStep = twoStepHold(hold);
      if (!twoStep || holdArmed.current !== sig) {
        holdArmed.current = twoStep ? sig : null;
        setProblem(holdText(hold, sendKeys.join("")));
        return true;
      }
      holdArmed.current = null;
      if (hold.kind === "failed") {
        // Drop the failed ones; a failed forwarded original is still in the draft: detach it.
        const bad = atts.filter((a) => a.state === "error");
        setAtts((list) => list.filter((a) => a.state !== "error"));
        const known = bad.filter((a) => !a.id.startsWith("tmp-"));
        if (known.length) {
          const before = draftPromise;
          pendingDetach.current = before.then((d) => Promise.all(known.map((a) => composeApi.draftDetach(d.draftId, a.id).catch(() => d)))).then(() => undefined);
        }
      }
    }
    if (createError) {
      setProblem(`This draft couldn’t be created: ${createError}`);
      return true;
    }
    if (from.warning && !confirmFrom) {
      setConfirmFrom(true);
      return true;
    }
    // A chip draft with a blank or a red flag left: the first ⌘↵ (or the first Send later time)
    // says so, the second sends. Most of all for a scheduled send: nobody looks at it again.
    if (chipGuard.current?.holdSend(!!later)) {
      if (later) closeLater();
      return true;
    }
    // SND-3: keep the original schedule unless a new time was picked. A time that has already
    // passed sends now (the undo window still applies).
    const when = sendTime(later, scheduled, Date.now() / 1000);
    // E2: a reminder that is not after the send time: ⌘↵ opens the Remind picker instead.
    const conflict = remindConflictReason(remind, when?.at);
    if (conflict) {
      if (later) setScheduled({ at: later.at, label: later.label });
      setProblem(conflict);
      openRemind();
      return true;
    }
    const sendAt = when?.at ?? Math.floor(Date.now() / 1000);
    // E4: an untouched default reminder is worked out for the real send time (weekdays only).
    const rem = !remindTouched.current && remind ? autoFor(all, sendAt) : remind;
    finished.current = true;
    const chipSent = chipGuard.current?.sent(when ? when.label : null);
    autosave.schedule(p);
    onSend({
      prepare: async () => {
        await pendingDetach.current;
        await autosave.flush();
        const d = draftRef.current ?? (await draftPromise);
        return d;
      },
      markDone: isReply && !!init.threadId && getSetting("compose.sendAndMarkDone") !== alt,
      threadId: init.threadId ?? null,
      subject: p.subject ?? "",
      sendAt: when?.at,
      sendAtLabel: when?.label,
      remind: remindOptions(rem),
      remindText: rem ? remindToastText(rem, sendAt) : undefined,
      patch: p,
      onReleased: chipSent?.released,
      onUndone: chipSent?.undone,
      chip: chipSent?.reopen,
    });
    return true;
  };

  /** ⌘⇧↵ in the Send later picker: true only while that keypress picks (WhenPicker picks
   *  synchronously in its keydown), never for a later mouse pick. */
  const laterAlt = useRef(false);
  const closeLater = () => {
    laterAlt.current = false;
    setLaterOpen(false);
    refocus();
  };
  const toggleLater = () => (laterOpen ? closeLater() : setLaterOpen(true));
  const closeSwitcher = () => {
    setSwitcher(false);
    refocus();
  };
  const toggleSwitcher = () => (switcher ? closeSwitcher() : setSwitcher(true));

  const closeRemind = () => {
    setRemindOpen(false);
    refocus();
  };
  const openRemind = () => {
    setLaterOpen(false);
    setSwitcher(false);
    setSigOpen(false);
    setRemindMode(remind?.ifNoReply ?? getSetting("remind.defaultMode") !== "regardless");
    setRemindOpen(true);
  };
  /** ⌘⇧H / ⌥⌘R: open the picker; again with it open: toggle "if no reply" / "regardless". */
  const remindKey = () => {
    if (!remindOpen) openRemind();
    else toggleRemindMode();
    return true;
  };
  const toggleRemindMode = () => {
    setRemindMode((m) => {
      const next = !m;
      if (remind) setRemind({ ...remind, ifNoReply: next });
      return next;
    });
  };
  const close = () => {
    if (remindOpen) {
      closeRemind();
      return true;
    }
    if (laterOpen) {
      closeLater();
      return true;
    }
    if (sigOpen) {
      closeSig();
      return true;
    }
    if (switcher) {
      closeSwitcher();
      return true;
    }
    if (finished.current) return true;
    finished.current = true;
    aiGuard.current?.stop(); // a half-written AI draft is not saved: the body goes back
    chipGuard.current?.stop();
    const p = fullPatch();
    const typed = touched.current.size > 0 || hasOwnText(p.bodyHtml ?? "");
    if (!typed && !reopen && atts.length === 0) {
      autosave.cancel();
      void draftPromise.then((d) => composeApi.draftDiscard(d.draftId)).catch(() => {});
      chipGuard.current?.closed("empty", null);
      onClose("empty");
      return true;
    }
    autosave.schedule(p);
    void autosave.flush();
    chipGuard.current?.closed(closeKind(scheduled), draftRef.current?.draftId ?? reopen?.draftId ?? null);
    // SND-3: a scheduled send closed without sending is a draft now; say so.
    onClose(closeKind(scheduled));
    return true;
  };

  const discard = () => {
    if (finished.current) return true;
    finished.current = true;
    aiGuard.current?.stop();
    chipGuard.current?.stop();
    chipGuard.current?.closed("discarded", null);
    const drop = () => void draftPromise.then((d) => composeApi.draftDiscard(d.draftId)).catch(() => {});
    const p = fullPatch();
    const worth = touched.current.size > 0 || hasOwnText(p.bodyHtml ?? "") || !!reopen || atts.length > 0;
    if (!worth) {
      autosave.cancel();
      drop();
      onClose("discarded");
      return true;
    }
    // ⌘⇧⌫ is one key from ⌘⌫ (delete to the line start): the draft is saved as it is on screen
    // and only deleted when the undo window closes, so Undo / Z can bring it back.
    autosave.schedule(p);
    const draft = autosave.flush().then(async () => {
      const d = draftRef.current ?? (await draftPromise);
      return {
        ...d,
        to: p.to ?? d.to,
        cc: p.cc ?? d.cc,
        bcc: p.bcc ?? d.bcc,
        subject: p.subject ?? d.subject,
        bodyHtml: p.bodyHtml ?? d.bodyHtml,
        scheduledFor: scheduled?.at,
        remind: remindOptions(remind),
      } satisfies DraftState;
    });
    onClose("discarded", { draft, discard: drop });
    return true;
  };

  // Reached from the window too (focus on <body> after a click in the composer); a held key's
  // repeat never runs it (Keymap.handle and the onKeyDown below act once per press).
  // A ⌘↵ that answered the late-send prompt (or its second press) never sends this draft.
  useCommand("composer.send", () => (justAnsweredLate(keymap.currentPressAt ?? undefined) ? true : send()));
  useCommand("composer.sendAlt", () => (justAnsweredLate(keymap.currentPressAt ?? undefined) ? true : send(undefined, true)));
  useCommand("composer.sendLater", () => {
    toggleLater();
    return true;
  });
  useCommand("composer.remind", remindKey);
  useCommand("composer.from", () => {
    toggleSwitcher();
    return true;
  });
  useCommand("composer.signature", () => {
    if (sigOpen) closeSig();
    else openSig();
    return true;
  });
  useCommand("composer.discard", discard);
  // Esc: with a summary card showing and focus outside the composer, the card closes first.
  // Esc layering: the AI card first (keep and close, or stop a round), then the composer.
  useCommand("nav.back", () => (composerTakesEsc() ? (aiGuard.current?.escape() ?? false) || close() : false));

  // ── attachments (CMP-6) ──
  // Drops and the file picker give paths (draft_attach copies them into the engine's files
  // dir). Pasted files have no path: their bytes go up with draft_attach_bytes.
  const adoptAtts = (d: DraftState, done: string[]) => {
    setAtts((list) => mergeChips(d.attachments, list, isInlinePart, done));
    setEarlier(d.earlierFiles ?? null);
    setSourcePending(!!d.sourcePending);
    setQuotePreview(!!d.quotePreview);
    setInlineBytes(inlineTotal(d.attachments));
    swapQuote(d);
  };
  /** The original arrived and the backend swapped its preview quote for the full one: swap the
   *  editor's quote block (only that block, so typing elsewhere stays) and save. */
  const swapQuote = (d: DraftState) => {
    const rev = d.quoteRev ?? 0;
    if (rev <= quoteRev.current) return;
    quoteRev.current = rev;
    const el = editor.current?.el();
    const cur = el?.querySelector(FWD_QUOTE);
    const tpl = document.createElement("template");
    tpl.innerHTML = d.bodyHtml;
    const next = tpl.content.querySelector(FWD_QUOTE);
    if (!cur || !next) return;
    cur.replaceWith(next);
    autosave.schedule({ bodyHtml: cleanBody(editor.current?.getHtml() ?? "") });
  };
  const pendingDetach = useRef<Promise<void>>(Promise.resolve());
  // Forwarded originals still downloading: ask the backend to adopt them every 1.5 s (local
  // and cheap); after 90 s the chip offers Retry.
  const fetching = (atts.some((a) => a.state === "fetching") || sourcePending) && !pendingGaveUp;
  const fetchSince = useRef<number | null>(null);
  useEffect(() => {
    if (!fetching) {
      fetchSince.current = null;
      return;
    }
    fetchSince.current ??= performance.now();
    let live = true;
    let lastAsk = performance.now();
    const t = setInterval(() => {
      // Ask the engine again now and then: a request sent before its foreground worker was up
      // is dropped (engine-protocol §3.2).
      const ask = performance.now() - lastAsk > FETCH_REASK_MS;
      if (ask) lastAsk = performance.now();
      // Save typing first, so the backend judges the quote as it is now (see swapQuote).
      void autosave
        .flush()
        .then(() => draftPromise)
        .then((d) => composeApi.draftRefreshFiles(d.draftId, ask))
        .then((d) => {
          if (!live) return;
          draftRef.current = d;
          adoptAtts(d, []);
          const giveUp = (window as { __pgFetchGiveUpMs?: number }).__pgFetchGiveUpMs ?? FETCH_GIVE_UP_MS;
          if (fetchSince.current !== null && performance.now() - fetchSince.current > giveUp) {
            setAtts((list) => list.map((a) => (a.state === "fetching" ? { ...a, state: "error", error: "Couldn’t download — Retry" } : a)));
            if (d.sourcePending) setPendingGaveUp(true);
          }
        }, () => {});
    }, FETCH_POLL_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetching, draftPromise]);
  /** A failed forwarded original: ask the engine again. */
  const retryAtt = (a: LocalAtt) => {
    setAtts((list) => list.map((x) => (x.id === a.id ? { ...x, state: "fetching", error: undefined } : x)));
    fetchSince.current = performance.now();
    void draftPromise.then((d) => composeApi.draftRefreshFiles(d.draftId, true)).then((d) => {
      draftRef.current = d;
      adoptAtts(d, []);
    }, () => {});
  };
  /** The original never arrived: ask again and wait another round. */
  const retryPending = () => {
    setPendingGaveUp(false);
    holdArmed.current = null;
    setProblem(null);
    fetchSince.current = performance.now();
    void draftPromise.then((d) => composeApi.draftRefreshFiles(d.draftId, true)).then((d) => {
      draftRef.current = d;
      adoptAtts(d, []);
    }, () => {});
  };
  /** "+ N from earlier messages". */
  const addEarlier = () => {
    const was = earlier;
    setEarlier(null);
    touched.current.add("body");
    void draftPromise.then((d) => composeApi.draftAddThreadFiles(d.draftId)).then(
      (d) => {
        draftRef.current = d;
        adoptAtts(d, []);
        requestAnimationFrame(() => focusChip(0));
      },
      (e) => {
        setEarlier(was);
        setProblem(`Couldn’t add the files: ${errText(e)}`);
      },
    );
  };
  const attachPaths = useCallback((paths: string[], sizes: number[] = []) => {
    if (!paths.length) return;
    const temps = paths.map((path, i) => ({
      id: `tmp-${Math.random().toString(36).slice(2)}`,
      filename: path.split(/[\\/]/).pop() ?? path,
      size: sizes[i] ?? 0,
      contentType: "",
      path,
      contentId: null,
      state: "uploading" as const,
    }));
    setAtts((a) => [...a, ...temps]);
    touched.current.add("body");
    const ids = temps.map((t) => t.id);
    draftPromise
      .then((d) => composeApi.draftAttach(d.draftId, paths))
      .then(
        (d) => {
          draftRef.current = d;
          adoptAtts(d, ids);
        },
        (e) => setAtts((a) => a.map((x) => (ids.includes(x.id) ? { ...x, state: "error", error: errText(e) } : x))),
      );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftPromise]);
  /** Pasted / dropped files (no path in the webview): their bytes go up one by one. */
  const attachFiles = (files: File[]) => {
    if (files.some((f) => f.size <= MAX_ATTACH)) touched.current.add("body");
    void uploadFiles(
      files,
      {
        draft: draftPromise,
        attachBytes: composeApi.draftAttachBytes,
        add: (chip) => setAtts((a) => [...a, chip]),
        done: (d, id) => {
          draftRef.current = d;
          adoptAtts(d, [id]);
        },
        failed: (id, error) => setAtts((a) => a.map((x) => (x.id === id ? { ...x, state: "error", error } : x))),
      },
      errText,
    );
  };
  /** Paperclip: the system Open dialog in the app, the hidden file input in a browser. */
  const pickFiles = () => {
    if (!inTauri) {
      fileInput.current?.click();
      return;
    }
    composeApi.attachPickFiles().then(
      (paths) => attachPaths(paths),
      (e) => setProblem(`Couldn’t open the file picker: ${errText(e)}`),
    );
  };
  const removeAtt = (a: LocalAtt) => {
    setAtts((list) => list.filter((x) => x.id !== a.id));
    setProblem(null);
    holdArmed.current = null;
    if (a.state === "ready" || ((a.state === "fetching" || a.state === "error") && !a.id.startsWith("tmp-"))) {
      void draftPromise
        .then((d) => composeApi.draftDetach(d.draftId, a.id))
        .then((d) => (draftRef.current = d))
        .catch(() => {});
    }
  };

  // ── attachment chips' keys (§3.6) ──
  const chipEls = () => [...(rootRef.current?.querySelectorAll<HTMLElement>(".cmp-atts .cmp-att-main") ?? [])];
  const focusChip = (i: number): boolean => {
    const els = chipEls();
    const el = els[Math.max(0, Math.min(i, els.length - 1))];
    if (!el) return false;
    el.focus({ preventScroll: true });
    el.scrollIntoView({ block: "nearest" });
    return true;
  };
  const backToBody = () => {
    const el = editor.current?.el();
    if (el) focusEditorAt(el, lastCaret.current);
  };
  /** Quick Look over the draft's attachments, at `a`. */
  const previewAtt = (a: LocalAtt) => {
    const ready = atts.filter((x) => x.state === "ready" && x.path);
    const i = ready.findIndex((x) => x.id === a.id);
    const d = draftRef.current;
    if (i < 0 || !d) return;
    void quickLook(
      ready.map((x) => ({ kind: "draft" as const, draftId: d.draftId, attachmentId: x.id })),
      i,
      (k) => ready.find((x) => k.endsWith(`/${x.id}`))?.filename,
    );
  };
  const chipKey = (e: React.KeyboardEvent, a: LocalAtt, i: number) => {
    if (e.metaKey || e.ctrlKey || e.altKey || isImeKey(e.nativeEvent)) return;
    const k = e.key;
    let handled = true;
    if (k === "ArrowRight") focusChip(i + 1);
    else if (k === "ArrowLeft") focusChip(i - 1);
    else if (k === " ") {
      if (!e.nativeEvent.repeat) {
        if (a.state === "error" && !a.id.startsWith("tmp-")) retryAtt(a);
        else previewAtt(a);
      }
    } else if (k === "Backspace" || k === "Delete") {
      if (!e.nativeEvent.repeat) {
        const n = chipEls().length;
        removeAtt(a);
        requestAnimationFrame(() => (n > 1 ? focusChip(Math.min(i, n - 2)) : backToBody()));
      }
    } else if (k === "Escape") backToBody();
    else if (k === "Enter" && a.state === "error" && !a.id.startsWith("tmp-")) retryAtt(a);
    else handled = false;
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  };
  useCommand("composer.attach", () => {
    pickFiles();
    return true;
  });
  useCommand("composer.attachments", () => focusChip(0));

  // Tauri delivers dropped files as paths (the webview's own drop handler sees no File objects).
  useEffect(() => {
    if (!inTauri) return;
    let un: (() => void) | undefined;
    let dead = false;
    void import("@tauri-apps/api/webview").then(({ getCurrentWebview }) =>
      getCurrentWebview()
        .onDragDropEvent((e) => {
          if (e.payload.type === "over" || e.payload.type === "enter") setDragging(true);
          else if (e.payload.type === "leave") setDragging(false);
          else if (e.payload.type === "drop") {
            setDragging(false);
            attachPaths(e.payload.paths);
          }
        })
        .then((u) => (dead ? u() : (un = u))),
    );
    return () => {
      dead = true;
      un?.();
    };
  }, [attachPaths]);

  const onDrag = (e: DragEvent) => {
    if (![...e.dataTransfer.types].includes("Files")) return;
    e.preventDefault();
    if (e.type === "dragleave") {
      if (!rootRef.current?.contains(e.relatedTarget as Node)) setDragging(false);
    } else setDragging(true);
  };

  // Answer chips: insert / stream the chip's reply, its status line and keys (after the
  // composer's own first focus, so the caret lands in the draft).
  const chipView = useChipDraft(
    init.chip,
    init.kind,
    init.threadId,
    {
      editor,
      draftId: () => draftPromise.then((d) => d.draftId),
      recipients: () => ({ to: to.map((p) => p.email), cc: cc.map((p) => p.email) }),
      fromName: () => fromRef.current.id?.name,
      onBodyChange: (html) => edit("body", { bodyHtml: html }),
    },
    chipGuard,
  );
  // `0 Other…`: Reply all with the AI bar open and focused, exactly today's ⌘J.
  // Once the backend's draft is in (its arrival puts focus back in the body).
  useEffect(() => {
    if (!init.chip?.aiBar) return;
    let live = true;
    void draftPromise.then(
      () => requestAnimationFrame(() => live && !finished.current && keymap.run("ai.compose")),
      () => {},
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // SND-3: the kept schedule still lies ahead (a passed one sends now; see sendTime).
  const keeps = !!sendTime(undefined, scheduled, Date.now() / 1000);
  const title = init.kind === "new" ? "New message" : init.kind === "forward" ? "Forward" : init.kind === "replyAll" ? "Reply all" : "Reply";
  const fromAcc = from.id ? accounts.get(from.id.accountId) : undefined;
  const fileInput = useRef<HTMLInputElement>(null);
  // Tab never leaves the body (Editor.tsx: it would reach Send). ⌥Tab from the body goes to the
  // footer's other controls instead — Later, the scheduled time's ×, follow-up, Signature,
  // Attach — then each attachment's Remove. Tab / ⇧Tab step through them (never either Send
  // half: they have ⌘↵ / ⌘⇧↵), and past either end go back to the body at its caret. Driven here, not by the
  // browser's Tab order (WKWebView skips buttons on Tab by default).
  const footerStops = () =>
    [...(rootRef.current?.querySelectorAll<HTMLElement>(".cmp-foot button:not(.cmp-send, .cmp-send-alt), .cmp-foot select, .cmp-foot input[type=checkbox], .cmp-atts .cmp-att-main") ?? [])].filter(
      (el) => !el.closest(".when, .sig-pop, .from-pop, .ai-bar") && !(el as HTMLButtonElement).disabled,
    );
  const footerKey = (e: React.KeyboardEvent): boolean => {
    if (e.key !== "Tab" || e.metaKey || e.ctrlKey || isImeKey(e.nativeEvent)) return false;
    const t = e.target as HTMLElement;
    const stops = footerStops();
    const body = editor.current?.el();
    if (body && t === body) {
      if (!e.altKey || e.shiftKey || !stops.length) return false;
      stops[0].focus({ preventScroll: true });
      return true;
    }
    const i = stops.indexOf(t);
    if (i < 0) return false;
    const n = i + (e.shiftKey ? -1 : 1);
    if (n >= 0 && n < stops.length) stops[n].focus({ preventScroll: true });
    else if (body) focusEditorAt(body, lastCaret.current);
    return true;
  };

  const bodyFont = { family: settings.values["compose.font"], size: settings.values["compose.fontSize"] };
  const sendKeys = displayKeys(keymap.keysFor("composer.send")[0] ?? "mod+enter");
  const altKeys = displayKeys(keymap.keysFor("composer.sendAlt")[0] ?? "mod+shift+enter");
  // CMP-8: what each half of the Send button does on this draft (both just send on new mail).
  const undoSec = settings.values.undoSendSeconds;
  const undoTip = undoSec > 0 ? `Send — you can undo for ${undoSec} second${undoSec === 1 ? "" : "s"}` : "Send";
  const primaryDone = isReply && !!init.threadId && settings.values["compose.sendAndMarkDone"];
  const verbNow = keeps ? "Schedule" : "Send";
  const fromKeys = displayKeys(keymap.keysFor("composer.from")[0] ?? "mod+shift+f");

  return (
    <section
      ref={rootRef}
      className={`composer${dragging ? " is-dragging" : ""}`}
      aria-label={title}
      onFocus={(e) => {
        const t = e.target as HTMLElement;
        if (t.matches("input:not([type=checkbox]), textarea, [contenteditable]") && !t.closest(".from-pop, .sig-pop, .when, .ed-link, .ai-bar")) lastField.current = t;
      }}
      onMouseDown={(e) => {
        // Composer buttons and checkboxes keep focus (and the caret) where the owner was typing.
        const t = e.target as Element;
        if (t.closest(".from-pop, .sig-pop, .when, .ed-link, .ai-bar")) return;
        if (t.closest(".cmp-head button, .cf-from button, .cmp-atts button, .cmp-foot button")) e.preventDefault();
      }}
      onClick={(e) => {
        // The AI bar runs its own focus.
        if (!(e.target as Element).closest(".ai-bar")) keepFocusIn();
      }}
      onKeyDown={(e) => {
        if (!e.defaultPrevented && footerKey(e)) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        // An input method's Enter / Esc only confirm or cancel its candidate (isImeKey): never
        // a composer command (Esc would close the AI card or the composer mid-composition).
        const chord = isImeKey(e.nativeEvent) ? null : chordFromEvent(e.nativeEvent);
        const ids = chord ? keymap.commandsFor(chord).filter((id) => COMPOSER_COMMANDS.has(id)) : [];
        if (ids.length && !e.defaultPrevented) {
          e.preventDefault();
          // A held key's auto-repeat never runs a composer command: it would confirm the
          // wrong-From warning (CMP-10) unread, or send / discard twice.
          if (!e.nativeEvent.repeat) for (const id of ids) if (keymap.run(id)) break;
        }
        // The composer is its own keyboard scope: list shortcuts never fire from here.
        e.stopPropagation();
      }}
      onDragEnter={onDrag}
      onDragOver={onDrag}
      onDragLeave={onDrag}
      onDrop={(e) => {
        if (!e.dataTransfer.files.length) return;
        e.preventDefault();
        setDragging(false);
        attachFiles([...e.dataTransfer.files]);
      }}
    >
      <header className="cmp-head">
        <span className="cmp-title">{title}</span>
        {init.kind !== "new" && detail && <span className="cmp-context" data-tip={detail.subject}>{detail.subject}</span>}
        <span className="cmp-spacer" />
        <span className={`cmp-save cmp-save--${save}`} data-tip={syncError ? `Saved on this Mac. The server copy failed: ${syncError}` : "Drafts save automatically and sync to the server’s Drafts folder"}>
          {createError ? "Couldn’t create draft" : save === "saving" ? "Saving…" : save === "error" ? "Not saved — will retry" : syncError ? "Saved here · not synced yet" : save === "saved" ? "Saved" : ""}
        </span>
        <button className="cmp-x" onClick={close} data-tip="Close and keep the draft" data-keys="escape" aria-label="Close">
          <kbd>Esc</kbd>
        </button>
      </header>

      <div className="cf-row cf-from">
        <span className="cf-label">From</span>
        <button
          className="from-btn"
          onClick={toggleSwitcher}
          data-tip="Change the From address"
          data-cmd="composer.from"
          aria-haspopup="listbox"
          aria-expanded={switcher}
        >
          {from.id ? (
            <>
              <span className="acc-dot" style={{ ["--acc" as string]: accountColor(fromAcc?.color) }} />
              <span className="from-name">{from.id.name}</span>
              <span className="from-email">{from.id.email}</span>
            </>
          ) : (
            <span className="from-email">Choosing an address…</span>
          )}
          <span className="from-keys">{fromKeys.map((k) => <kbd key={k}>{k}</kbd>)}</span>
        </button>
        {from.reason && <span className="from-reason" data-tip="Why this address was picked">{from.reason}</span>}
        {switcher && (
          <FromSwitcher identities={identities} current={from.id} accounts={accounts} onPick={pickFrom} onClose={(how) => (how === "escape" ? closeSwitcher() : setSwitcher(false))} />
        )}
      </div>
      {from.warning && (
        <div className={`from-warning${confirmFrom ? " is-confirm" : ""}`} role="note">
          <IconWarn size={14} />
          <span>
            {from.warning}
            {confirmFrom && (
              <strong>
                {" "}Press {sendKeys.join("")} again to send from {from.id?.email}.
              </strong>
            )}
          </span>
        </div>
      )}

      <MovesContext.Provider value={moves}>
        <RecipientField
          ref={toRef}
          label="To"
          field="to"
          value={to}
          exclude={[...cc, ...bcc]}
          onChange={setRcpt.to}
          trailing={
            !showCopies && (
              <button className="cf-copies" tabIndex={-1} onClick={() => { setShowCopies(true); setTimeout(() => ccRef.current?.focus()); }} data-tip="Add Cc and Bcc">
                Cc Bcc
              </button>
            )
          }
        />
        {showCopies && (
          <>
            <RecipientField ref={ccRef} label="Cc" field="cc" value={cc} exclude={[...to, ...bcc]} onChange={setRcpt.cc} />
            <RecipientField ref={bccRef} label="Bcc" field="bcc" value={bcc} exclude={[...to, ...cc]} onChange={setRcpt.bcc} />
          </>
        )}
      </MovesContext.Provider>
      <div className="cf-row">
        <label className="cf-label" htmlFor="cmp-subject">Subject</label>
        <input
          id="cmp-subject"
          ref={subjectRef}
          className="cf-input cf-subject"
          value={subject}
          spellCheck
          onChange={(e) => {
            setSubject(e.target.value);
            edit("subject", { subject: e.target.value });
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.metaKey) {
              e.preventDefault();
              editor.current?.focus();
            }
          }}
        />
      </div>

      <Editor
        ref={editor}
        font={bodyFont}
        initialHtml={reopen?.bodyHtml ?? ""}
        placeholder={init.kind === "new" ? "Write your message…" : "Write your reply…"}
        onInput={() => edit("body", { bodyHtml: cleanBody(editor.current?.getHtml() ?? "") })}
        onFiles={attachFiles}
      />

      {/* M5: ⌘J draft / edit with AI (src/features/ai) */}
      <AiComposer
        editor={editor}
        accountId={from.id?.accountId ?? detail?.accountId ?? init.accountId}
        fromName={from.id?.name}
        threadId={init.threadId}
        draftId={() => draftRef.current?.draftId}
        recipients={() => [...to, ...cc].map((p) => p.email)}
        isReply={init.kind === "reply" || init.kind === "replyAll"}
        onBodyChange={(html) => edit("body", { bodyHtml: html })}
        guard={aiGuard}
      />

      {(atts.length > 0 || earlier || sourcePending) && (
        <div className="cmp-atts-wrap">
          <ul className="cmp-atts" aria-label="Attachments">
            {atts.map((a, i) => {
              const size = a.size ? formatBytes(a.size) : "";
              const status = a.state === "uploading" ? "Attaching…" : a.state === "fetching" ? "Downloading…" : a.state === "error" ? (a.error ?? "Couldn’t attach") : size;
              return (
                <li key={a.id} className={`cmp-att cmp-att--${a.state}`}>
                  <button
                    className="cmp-att-main"
                    data-att-id={a.id}
                    onClick={() => (a.state === "error" && !a.id.startsWith("tmp-") ? retryAtt(a) : previewAtt(a))}
                    onKeyDown={(e) => chipKey(e, a, i)}
                    data-tip={a.state === "error" ? `${a.filename}: ${a.error ?? "couldn’t attach"}` : `${fileTip(a.filename, a.contentType, size)}\nSpace: Quick Look · ⌫: remove`}
                    aria-label={`${a.filename}${status ? `, ${status}` : ""}`}
                  >
                    {a.state === "uploading" || a.state === "fetching" ? <span className="file-spinner" aria-hidden="true" /> : <FileIcon name={a.filename} contentType={a.contentType} size={14} />}
                    <span className="cmp-att-name">{middleTruncate(a.filename, 28)}</span>
                    <span className="cmp-att-size">{status}</span>
                  </button>
                  <button className="cmp-att-x" tabIndex={-1} onClick={() => removeAtt(a)} data-tip="Remove attachment" aria-label={`Remove ${a.filename}`}>
                    <IconClose size={10} />
                  </button>
                </li>
              );
            })}
            {earlier && (
              <li className="cmp-att cmp-att--earlier">
                <button
                  className="cmp-att-main"
                  onClick={addEarlier}
                  onKeyDown={(e) => {
                    if ((e.key === "Enter" || e.key === " ") && !e.metaKey && !e.ctrlKey && !isImeKey(e.nativeEvent)) {
                      e.preventDefault();
                      e.stopPropagation();
                      if (!e.nativeEvent.repeat) addEarlier();
                    } else if (e.key === "ArrowLeft") {
                      e.preventDefault();
                      e.stopPropagation();
                      focusChip(atts.length - 1);
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      e.stopPropagation();
                      backToBody();
                    }
                  }}
                  data-tip={`${earlier.names.join("\n")}\n${mb(earlier.size)} — add to this forward`}
                >
                  <span className="cmp-att-plus" aria-hidden="true">+</span>
                  <span className="cmp-att-name">
                    {earlier.count} from earlier message{earlier.count === 1 ? "" : "s"}
                  </span>
                </button>
              </li>
            )}
          </ul>
          {(() => {
            const total = attachTotal(atts, inlineBytes);
            if (sourcePending && pendingGaveUp)
              return (
                <p className="cmp-atts-note cmp-atts-note--over" role="alert">
                  Couldn’t download the original message, so its attachments aren’t here.{" "}
                  <button type="button" className="cmp-atts-retry" onClick={retryPending} data-tip="Ask for the original message again">
                    Retry
                  </button>
                </p>
              );
            if (sourcePending) return <p className="cmp-atts-note">Downloading the original message… its attachments will appear here.</p>;
            if (total > ATTACH_LIMIT) return <p className="cmp-atts-note cmp-atts-note--over" role="alert">These attachments total {mb(total)}. The limit is 25 MB, so remove some to send.</p>;
            if (total >= ATTACH_WARN) return <p className="cmp-atts-note">{mb(total)} of 25 MB</p>;
            return null;
          })()}
        </div>
      )}

      <ChipStatus view={chipView} />

      <footer className="cmp-foot">
        <span className={`cmp-send-split${isReply && init.threadId ? " has-alt" : ""}`}>
          <button
            className="cmp-send"
            onClick={() => send()}
            data-tip={`${keeps ? `Schedule for ${scheduled!.label}` : undoTip}${primaryDone ? ", and mark the conversation done" : ""}`}
            data-cmd="composer.send"
          >
            {primaryDone ? `${verbNow} & done` : verbNow} <span className="cmp-send-keys">{sendKeys.map((k) => <kbd key={k}>{k}</kbd>)}</span>
          </button>
          {isReply && init.threadId && (
            <button
              className="cmp-send-alt"
              onClick={() => send(undefined, true)}
              data-tip={primaryDone ? `${verbNow} without marking the conversation done` : `${verbNow} and mark the conversation done`}
              data-cmd="composer.sendAlt"
            >
              {primaryDone ? `${verbNow} only` : `${verbNow} & done`} <span className="cmp-send-keys">{altKeys.map((k) => <kbd key={k}>{k}</kbd>)}</span>
            </button>
          )}
        </span>
        <button
          className={`cmp-later${laterOpen ? " is-open" : ""}`}
          onClick={toggleLater}
          data-tip="Send later"
          data-cmd="composer.sendLater"
          aria-haspopup="dialog"
          aria-expanded={laterOpen}
        >
          <IconClockSmall size={13} /> Later
        </button>
        {scheduled && (
          <span className="cmp-scheduled" data-tip={keeps ? "Sending puts it back in Scheduled for this time. Clear it to send now." : "That time has passed: it sends now."}>
            <IconClockSmall size={12} /> {keeps ? `Scheduled for ${scheduled.label}` : `Was due ${scheduled.label}`}
            <button className="cmp-scheduled-x" onClick={() => setScheduled(null)} aria-label="Clear the scheduled time (send now)" data-tip="Clear: send now">
              <IconClose size={9} />
            </button>
          </span>
        )}
        <RemindChip
          remind={remind}
          sendAt={keeps ? scheduled!.at : undefined}
          conflict={remindConflicts(remind, keeps ? scheduled!.at : undefined)}
          open={remindOpen}
          onOpen={() => (remindOpen ? closeRemind() : openRemind())}
          onRemove={() => {
            setRemind(null);
            keepFocusIn();
          }}
        />
        <button
          className={`cmp-sig${sigOpen ? " is-open" : ""}`}
          onClick={() => (sigOpen ? closeSig() : openSig())}
          data-tip="Change the signature of this email"
          data-cmd="composer.signature"
          aria-haspopup="listbox"
          aria-expanded={sigOpen}
        >
          Signature
        </button>
        {problem && <span className="cmp-problem" role="alert">{problem}</span>}
        {remindOpen && (
          <WhenPicker
            inline
            title="Remind me"
            verb="Remind"
            headerNote={`${modeText(remindMode)}${keeps ? " · after it sends" : ""}`}
            current={remind ? (remind.at ?? (keeps ? scheduled!.at : Math.floor(Date.now() / 1000)) + (remind.afterSendSecs ?? 0)) : null}
            presetInputs={REMIND_PRESETS}
            base={keeps ? new Date(scheduled!.at * 1000) : undefined}
            validate={remindValidator(keeps ? scheduled!.at : undefined)}
            onKey={(e) => {
              const c = chordFromEvent(e.nativeEvent);
              const ks = keymap.keysFor("composer.remind");
              if (c && ks.includes(c)) {
                toggleRemindMode();
                return true;
              }
              return false;
            }}
            options={[
              { id: "ifNoReply", label: "If no reply", tip: "Only if nobody replies first — switch:", cmd: "composer.remind", pressed: remindMode, onSelect: () => remindMode || toggleRemindMode() },
              { id: "regardless", label: "Regardless", tip: "At that time, replies or not — switch:", cmd: "composer.remind", pressed: !remindMode, onSelect: () => remindMode && toggleRemindMode() },
              ...(remind ? [{ id: "remove", label: "Remove reminder", onSelect: () => { setRemind(null); closeRemind(); } }] : []),
            ]}
            onClose={closeRemind}
            onPick={(at, _label, input, result) => {
              const base = keeps ? new Date(scheduled!.at * 1000) : new Date();
              const r = result ? remindFrom(input, result, base, remindMode) : { at: Math.floor(at.getTime() / 1000), ifNoReply: remindMode };
              setRemind(r);
              setProblem(null);
              closeRemind();
            }}
          />
        )}
        {laterOpen && (
          <WhenPicker
            inline
            title="Send later"
            verb="Schedule"
            onClose={closeLater}
            onKey={(e) => {
              // ⌘⇧↵ confirms with the other send (mark done or not); ↵ / ⌘↵ with ⌘↵'s.
              laterAlt.current = e.key === "Enter" && e.shiftKey && (e.metaKey || e.ctrlKey);
              // Only for this keypress: a rejected time (shake) then a click must not inherit it.
              if (laterAlt.current) queueMicrotask(() => (laterAlt.current = false));
              return false;
            }}
            onPick={(at, label) => {
              setLaterOpen(false);
              const alt = laterAlt.current;
              laterAlt.current = false;
              send({ at: Math.floor(at.getTime() / 1000), label }, alt);
              if (!finished.current) refocus();
            }}
          />
        )}
        <span className="cmp-spacer" />
        <button className="cmp-icon" onClick={pickFiles} data-tip="Attach files — or drop them here, or paste" data-cmd="composer.attach" aria-label="Attach files">
          <IconClip size={15} />
        </button>
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            attachFiles([...(e.target.files ?? [])]);
            e.target.value = "";
          }}
        />
        <button className="cmp-discard" onClick={discard} data-tip="Discard draft" data-cmd="composer.discard">
          Discard
        </button>
      </footer>

      {sigOpen && <SignaturePicker signatures={library} current={sigCurrent} onPick={pickSig} onClose={closeSig} onBlur={() => setSigOpen(false)} />}

      {dragging && (
        <div className="cmp-drop" aria-hidden="true">
          <IconClip size={18} />
          <span>Drop to attach</span>
        </div>
      )}
    </section>
  );
}
