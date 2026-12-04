// M6 Settings (PRD §5.11 SET-1..5): one sheet over the app, sections on the left, ⌘1–⌘9 and
// ⌘0 (the tenth) to jump (What’s New, the eleventh, has no ⌘ key), Esc to close. Every control writes through at once (no Save button); a quiet
// "Saved" confirms, and a backend refusal rolls the control back with the reason.

import { DefaultMailApp, NewEmailHotkey } from "./NativeSettings";
import { SchedulingSettings } from "./Scheduling";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, providerLabel, type AccountSummary } from "../../lib/api";
import { accountColor } from "../../lib/format";
import { isImeKey, keymap } from "../../lib/keys";
import { useAppData, type AccountLive } from "../../app/data";
import { headerStatus, offlineStatus } from "../../lib/syncStatus";
import { useCommand } from "../../app/keyboard";
import { showToast } from "../../app/toasts";
import { AiSettings } from "../ai/AiSettings";
import { BODY_FONTS, BODY_LINE_HEIGHT, BODY_SIZES, fontStack } from "../composer/bodyFormat";
import type { SettingsFocus } from "../ai/store";
import { useSplits } from "../splits/useSplits";
import { cancelReauth, reauthDeps, startReauth, useReauthAny } from "../accounts/reauth";
import { errorText, settingsApi } from "./api";
import { Identities } from "./Identities";
import { OfflineWindow } from "./OfflineWindow";
import { Shortcuts } from "./Shortcuts";
import { ImageSettings } from "./ImageSettings";
import { WhatsNew } from "./WhatsNew";
import { type Snippet, type Theme } from "./schema";
import { dismissWarnings, useSettings } from "./store";
import { Group, Row, SaveNote, Toggle, useSettingWriter } from "./ui";
import "./settings.css";

export type SectionId = "accounts" | "identities" | "sending" | "reading" | "notifications" | "appearance" | "shortcuts" | "splits" | "ai" | "general" | "whatsnew";

const SECTIONS: { id: SectionId; title: string; lede: string }[] = [
  { id: "accounts", title: "Accounts", lede: "The mailboxes Peregrine syncs, and how much stays offline. Tokens live in your Keychain." },
  { id: "identities", title: "Identities", lede: "Who you send as: names, signatures, aliases, and which address new mail starts from." },
  { id: "sending", title: "Sending", lede: "A moment to take a send back, what happens to sends the Mac slept through, how typed times are read, and reminders." },
  { id: "reading", title: "Reading", lede: "Remote images can tell senders when and where you opened their mail." },
  { id: "notifications", title: "Notifications", lede: "Only the splits you choose can interrupt you." },
  { id: "appearance", title: "Appearance", lede: "Peregrine follows macOS unless you pick a side." },
  { id: "shortcuts", title: "Shortcuts", lede: "Every command, its keys, and yours." },
  { id: "splits", title: "Splits", lede: "The tabs your inbox is divided into." },
  { id: "ai", title: "AI", lede: "" },
  { id: "general", title: "General", lede: "How Peregrine starts, and how it fits into macOS." },
  // Last: ⌘1–⌘0 keep jumping to the ten sections above; this one has no ⌘ key.
  { id: "whatsnew", title: "What’s New", lede: "Every version of Peregrine, newest first." },
];

/** ⌘1…⌘9, then ⌘0 for the tenth section. */
const navKey = (i: number) => (i < 9 ? String(i + 1) : i === 9 ? "0" : "");

/** Where Settings → AI puts the cursor when an AI card or link opened it (`n` changes per request). */
export interface AiFocus {
  focus?: SettingsFocus;
  accountId?: string;
  n: number;
}

export function SettingsPanel({ section, aiFocus, onClose, onAddAccount }: { section?: SectionId; aiFocus?: AiFocus | null; onClose: () => void; onAddAccount: () => void }) {
  const [cur, setCurRaw] = useState<SectionId>(section ?? "accounts");
  // An AI card's focus request is one-shot: it applies to the AI section it opened, and is spent
  // as soon as the owner picks a section themselves (nav click, ⌘digit, J/K). Otherwise walking
  // back onto AI would remount it and pull the cursor out of the section list into a field.
  const [spent, setSpent] = useState<number | null>(null);
  const focusReq = aiFocus && aiFocus.n !== spent ? aiFocus : null;
  const focusRef = useRef(focusReq);
  focusRef.current = focusReq;
  const setCur = (id: SectionId) => {
    if (focusRef.current) setSpent(focusRef.current.n);
    setCurRaw(id);
  };
  const setCurRef = useRef(setCur);
  setCurRef.current = setCur;
  const { accounts } = useAppData();
  const { path, warnings, loaded } = useSettings();
  const sheet = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const navRefs = useRef<(HTMLButtonElement | null)[]>([]);

  useEffect(() => {
    if (section) setCurRaw(section);
    // A new AI-card request re-opens AI even when `section` was already "ai".
  }, [section, aiFocus?.n]);
  useEffect(() => {
    body.current?.scrollTo({ top: 0 });
  }, [cur]);
  useEffect(() => {
    // An AI card's "AI settings" / "Choose a model": the section focused its field already.
    if (focusReq?.focus && cur === "ai") return;
    navRefs.current[SECTIONS.findIndex((s) => s.id === cur)]?.focus({ preventScroll: true });
    // Only on open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Esc: leave a text field first, then close.
  useCommand("nav.back", () => {
    const a = document.activeElement as HTMLElement | null;
    if (a && sheet.current?.contains(a) && (a.tagName === "INPUT" || a.tagName === "TEXTAREA" || a.tagName === "SELECT" || a.isContentEditable)) {
      a.blur();
      return true;
    }
    onClose();
    return true;
  });
  useCommand("settings.open", () => {
    onClose();
    return true;
  });

  // ⌘1…⌘9, ⌘0 jump to a section.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // The Shortcuts recorder owns every key while it records (⌘1 must be bindable).
      if (sheet.current?.querySelector(".set-key-row.is-recording")) return;
      if (e.metaKey && !e.shiftKey && !e.altKey && !e.ctrlKey && /^Digit[0-9]$/.test(e.code)) {
        const d = Number(e.code.slice(5));
        const i = d === 0 ? 9 : d - 1;
        const s = SECTIONS[i];
        if (s) {
          e.preventDefault();
          e.stopPropagation();
          setCurRef.current(s.id);
          navRefs.current[i]?.focus({ preventScroll: true });
        }
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const meta = SECTIONS.find((s) => s.id === cur)!;

  return (
    <div className="set-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="set-sheet" role="dialog" aria-label="Settings" ref={sheet}>
        <nav className="set-nav" aria-label="Settings sections">
          <h2 className="set-title">Settings</h2>
          <ul
            onKeyDown={(e) => {
              // ⌘K / ⌘J are not K / J: chords go on to the keymap.
              if (e.metaKey || e.ctrlKey || e.altKey) return;
              const i = SECTIONS.findIndex((s) => s.id === cur);
              const step = e.key === "ArrowDown" || e.key === "j" ? 1 : e.key === "ArrowUp" || e.key === "k" ? -1 : 0;
              if (!step) return;
              e.preventDefault();
              e.stopPropagation();
              const n = (i + step + SECTIONS.length) % SECTIONS.length;
              setCur(SECTIONS[n].id);
              navRefs.current[n]?.focus();
            }}
          >
            {SECTIONS.map((s, i) => (
              <li key={s.id}>
                <button
                  ref={(el) => {
                    navRefs.current[i] = el;
                  }}
                  className={`set-nav-item${cur === s.id ? " is-active" : ""}`}
                  aria-current={cur === s.id ? "page" : undefined}
                  onClick={() => setCur(s.id)}
                  data-tip={navKey(i) ? s.title : undefined}
                  data-keys={navKey(i) ? `mod+${navKey(i)}` : undefined}
                >
                  <span>{s.title}</span>
                  {navKey(i) && <kbd className="set-nav-kbd">⌘{navKey(i)}</kbd>}
                </button>
              </li>
            ))}
          </ul>
          <div className="set-file">
            <span className="set-file-name" data-tip={path || "settings.json"}>
              settings.json
            </span>
            <p>Every change is saved to a readable file you can back up or share. Secrets stay in the Keychain.</p>
            <button
              className="set-btn set-btn--quiet set-btn--tiny"
              onClick={() => void settingsApi.revealFile().catch((e) => showToast({ text: "Couldn’t show the file", detail: errorText(e), tone: "danger" }))}
              data-tip={path || undefined}
            >
              Show in Finder
            </button>
            <p className="set-version" data-tip={__APP_COMMIT__ ? `Built from commit ${__APP_COMMIT__}` : undefined}>
              Peregrine {__APP_VERSION__}
              {__APP_COMMIT__ && <span> · {__APP_COMMIT__}</span>}
            </p>
          </div>
        </nav>
        <div className="set-main">
          <header className="set-head">
            <h2>{meta.title}</h2>
            <button className="modal-close set-close" onClick={onClose} data-tip="Close settings" data-keys="escape" aria-label="Close settings">
              <kbd>Esc</kbd>
            </button>
          </header>
          <div className="set-body scroll" ref={body}>
            {warnings.length > 0 && (
              <div className="set-banner" role="status">
                <div>
                  <strong>Some settings in settings.json were ignored</strong>
                  <ul>
                    {warnings.map((w, i) => (
                      <li key={i}>{w}</li>
                    ))}
                  </ul>
                  <p>The rest was applied, and the file now shows the values in use.</p>
                </div>
                <button className="set-btn set-btn--quiet set-btn--tiny" onClick={dismissWarnings}>
                  Dismiss
                </button>
              </div>
            )}
            {meta.lede && <p className="set-lede">{meta.lede}</p>}
            {!loaded ? (
              <div className="set-skel" aria-busy="true" aria-label="Loading settings">
                <span />
                <span />
                <span />
              </div>
            ) : (
              <Section id={cur} accounts={accounts ?? []} aiFocus={section === "ai" ? focusReq : null} onAddAccount={onAddAccount} onClose={onClose} />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function Section({ id, accounts, aiFocus, onAddAccount, onClose }: { id: SectionId; accounts: AccountLive[]; aiFocus?: AiFocus | null; onAddAccount: () => void; onClose: () => void }): ReactNode {
  switch (id) {
    case "accounts":
      return <Accounts accounts={accounts} onAddAccount={onAddAccount} />;
    case "identities":
      return <Identities accounts={accounts} />;
    case "sending":
      return <Sending />;
    case "reading":
      return <Reading />;
    case "notifications":
      return <Notifications />;
    case "appearance":
      return <Appearance />;
    case "shortcuts":
      return <Shortcuts />;
    case "splits":
      return <Splits onClose={onClose} />;
    case "ai":
      // Keyed by the request: a second "Choose a model" focuses the field again.
      return <AiSettings key={aiFocus?.n ?? 0} accounts={accounts} focus={aiFocus?.focus} focusAccount={aiFocus?.accountId} />;
    case "general":
      return <General />;
    case "whatsnew":
      return <WhatsNew />;
  }
}

// ── General ───────────────────────────────────────────────────────────

function General() {
  const { values } = useSettings();
  const w = useSettingWriter();
  const hk = useSettingWriter();
  return (
    <>
      <Group title="Startup" id="set-general" aside={<SaveNote state={w.state} />}>
        <Row
          title="Open at login"
          help="Peregrine starts when you log in to your Mac, without opening its window: mail syncs and scheduled sends go out in the background. Open it from the menu bar or the Dock. You can also turn this off in System Settings › General › Login Items."
        >
          <Toggle label="Open at login" checked={values["app.launchAtLogin"]} onChange={(v) => void w.write("app.launchAtLogin", v)} />
        </Row>
      </Group>
      <Group title="macOS" id="set-general-mac">
        <NewEmailHotkey
          value={values["app.newEmailHotkey"]}
          state={hk.state}
          write={(v) => hk.write("app.newEmailHotkey", v)}
          fail={(reason) => void hk.run(async () => ({ ok: false as const, reason }))}
        />
        <DefaultMailApp />
      </Group>
    </>
  );
}

// ── Accounts ──────────────────────────────────────────────────────────

const STATE_TEXT: Record<string, string> = {
  starting: "Starting…",
  syncing: "Syncing",
  idle: "Up to date",
  offline: "Offline",
  "needs-auth": "Needs sign-in",
  error: "Sync error",
  stopped: "Stopped",
};

function Accounts({ accounts, onAddAccount }: { accounts: AccountLive[]; onAddAccount: () => void }) {
  const { reloadAccounts } = useAppData();
  const [confirm, setConfirm] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<{ id: string; text: string } | null>(null);

  // ACC-5: re-auth of this account (login hint + same-mailbox check in the backend); state is
  // shared with the sidebar and the title-bar warning.
  const reauthing = useReauthAny();
  const deps = reauthDeps(reloadAccounts, (x) => showToast({ text: `Signed in to ${x.email}`, ttl: 2400 }));
  const reauth = (a: AccountSummary) => {
    setErr(null);
    void startReauth(a, deps);
  };
  const remove = async (a: AccountSummary) => {
    setBusy(a.id);
    try {
      await api.accountRemove(a.id);
      setConfirm(null);
      await reloadAccounts();
      showToast({ text: `Removed ${a.email}`, detail: "Its local mail, drafts, scheduled sends, attachments and Keychain items are gone; the server is untouched.", ttl: 3200 });
    } catch (e) {
      setErr({ id: a.id, text: errorText(e) });
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      {accounts.length === 0 ? (
        <div className="set-empty">
          <p>No accounts yet.</p>
          <button className="set-btn set-btn--go" onClick={onAddAccount}>
            Add an account
          </button>
        </div>
      ) : (
        <ul className="set-accounts">
          {accounts.map((a) => {
            // Header sync is the state; the offline body download is a quiet line of its own.
            const state = headerStatus(a.state, a.progress, STATE_TEXT);
            const offline = offlineStatus(a.state, a.bodies);
            return (
              <li key={a.id} className={`set-account is-${a.state}`}>
                <div className="set-account-line">
                  <span className="acc-dot set-account-dot" style={{ ["--acc" as string]: accountColor(a.color) }} />
                  <span className="set-account-id">
                    <span className="set-account-email" data-tip={a.email}>
                      {a.email}
                    </span>
                    <span className="set-account-meta">
                      {a.displayName} · {providerLabel(a.provider)}
                    </span>
                    {offline && a.bodies && (
                      <span
                        className="set-account-meta set-account-offline"
                        data-tip={`Keeping message bodies on this Mac for offline reading and search: ${a.bodies.have.toLocaleString("en-US")} of ${a.bodies.want.toLocaleString("en-US")}`}
                      >
                        {offline}
                      </span>
                    )}
                  </span>
                  <span className={`set-state set-state--${a.state}`} data-tip={a.detail ?? state}>
                    <span className="set-state-dot" aria-hidden="true" />
                    {state}
                  </span>
                  <span className="set-account-acts">
                    {reauthing?.accountId === a.id && reauthing.phase === "waiting" ? (
                      <>
                        <span className="set-help">Waiting for browser…</span>
                        <button className="set-btn set-btn--quiet set-btn--tiny" onClick={() => void cancelReauth(deps)} data-tip="Stop waiting for the browser sign-in">
                          Cancel
                        </button>
                      </>
                    ) : (
                      <button
                        className={a.state === "needs-auth" ? "set-btn set-btn--go set-btn--tiny" : "set-hover-act"}
                        disabled={busy === a.id}
                        onClick={() => reauth(a)}
                        data-tip={
                          a.provider === "imap"
                            ? `Asks for the password of ${a.email}, checks it with the server and replaces the one in the Keychain`
                            : `Opens the provider’s sign-in for ${a.email} in your browser and replaces the stored token`
                        }
                      >
                        {a.provider === "imap" ? "Update password" : "Sign in again"}
                      </button>
                    )}
                    <button className="set-hover-act set-hover-act--danger" onClick={() => setConfirm(a.id)} data-tip="Remove this account from Peregrine">
                      Remove…
                    </button>
                  </span>
                </div>
                {a.state === "needs-auth" && (
                  <p className="set-help set-account-note">
                    {a.provider === "imap" ? "Sync is paused: the server refused the password." : "Sync is paused until you sign in again."}
                  </p>
                )}
                {(err?.id === a.id || (reauthing?.accountId === a.id && reauthing.phase === "error")) && (
                  <p className="set-help is-bad" role="alert">
                    {err?.id === a.id ? err.text : reauthing?.phase === "error" ? reauthing.message : ""}
                  </p>
                )}
                {confirm === a.id && (
                  <div className="set-danger" role="alertdialog" aria-label={`Remove ${a.email}`}>
                    <p>
                      <strong>Remove {a.email}?</strong> Peregrine stops syncing it and deletes its local mail cache and Keychain tokens. Your mail on the
                      server is not touched. Its drafts, scheduled sends, snoozes, follow-ups, identities and downloaded attachments in Peregrine
                      are deleted too.
                    </p>
                    <div className="set-danger-acts">
                      <button className="set-btn set-btn--danger" autoFocus disabled={busy === a.id} onClick={() => void remove(a)}>
                        {busy === a.id ? "Removing…" : "Remove account"}
                      </button>
                      <button className="set-btn set-btn--quiet" onClick={() => setConfirm(null)}>
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {accounts.length > 0 && (
        <button className="set-btn set-btn--quiet set-add" onClick={onAddAccount}>
          + Add account
        </button>
      )}
      <OfflineWindow />
    </>
  );
}

// ── Sending ───────────────────────────────────────────────────────────

const LATE_PRESETS: [number, string][] = [
  [15, "15 min"],
  [60, "1 hour"],
  [180, "3 hours"],
  [1440, "1 day"],
];

function fmtMinutes(m: number): string {
  if (m % 1440 === 0) return m === 1440 ? "1 day" : `${m / 1440} days`;
  if (m % 60 === 0) return m === 60 ? "1 hour" : `${m / 60} hours`;
  return `${m} min`;
}

function Sending() {
  const { values } = useSettings();
  const undo = useSettingWriter();
  const late = useSettingWriter();
  const done = useSettingWriter();
  const [undoDraft, setUndoDraft] = useState<number | null>(null);
  const [lateText, setLateText] = useState(String(values.sendLateThresholdMinutes));
  useEffect(() => setLateText(String(values.sendLateThresholdMinutes)), [values.sendLateThresholdMinutes]);
  const u = undoDraft ?? values.undoSendSeconds;

  return (
    <>
      <Group title="Undo send" id="set-undo" aside={<SaveNote state={undo.state} />}>
        <Row title="Wait before sending" help={u === 0 ? "Sends go at once — there is nothing to undo." : `Every send waits ${u} seconds. Press Z or Undo on the toast to take it back and reopen the draft.`} htmlFor="set-undo-range">
          <div className="set-range">
            <input
              id="set-undo-range"
              type="range"
              min={0}
              max={30}
              step={1}
              value={u}
              aria-valuetext={`${u} seconds`}
              onChange={(e) => setUndoDraft(Number(e.target.value))}
              onPointerUp={() => undoDraft !== null && void undo.write("undoSendSeconds", undoDraft).then(() => setUndoDraft(null))}
              onKeyUp={() => undoDraft !== null && void undo.write("undoSendSeconds", undoDraft).then(() => setUndoDraft(null))}
              onBlur={() => undoDraft !== null && void undo.write("undoSendSeconds", undoDraft).then(() => setUndoDraft(null))}
              style={{ ["--fill" as string]: `${(u / 30) * 100}%` }}
            />
            <output className="set-range-val" htmlFor="set-undo-range">
              {u === 0 ? "Off" : `${u} s`}
            </output>
          </div>
        </Row>
      </Group>
      <Group title="Late scheduled sends" id="set-late" aside={<SaveNote state={late.state} />}>
        <Row
          title="Ask me first if a send is more than"
          help={`If the Mac was off at the scheduled time, a send up to ${fmtMinutes(values.sendLateThresholdMinutes)} late goes out on wake. Later than that, it waits in Scheduled for you to decide.`}
          htmlFor="set-late-min"
        >
          <div className="set-late">
            <div className="set-seg" role="radiogroup" aria-label="Presets">
              {LATE_PRESETS.map(([m, label]) => (
                <button key={m} role="radio" aria-checked={values.sendLateThresholdMinutes === m} className={values.sendLateThresholdMinutes === m ? "is-on" : undefined} onClick={() => void late.write("sendLateThresholdMinutes", m)}>
                  {label}
                </button>
              ))}
            </div>
            <label className="set-num">
              <input
                id="set-late-min"
                className={`set-field${late.state.kind === "error" ? " is-bad" : ""}`}
                inputMode="numeric"
                value={lateText}
                onChange={(e) => {
                  setLateText(e.target.value.replace(/[^0-9]/g, ""));
                  late.clear();
                }}
                onBlur={() => lateText !== String(values.sendLateThresholdMinutes) && void late.write("sendLateThresholdMinutes", Number(lateText))}
                onKeyDown={(e) => e.key === "Enter" && !isImeKey(e.nativeEvent) && (e.target as HTMLInputElement).blur()}
                aria-describedby="set-late-unit"
              />
              <span id="set-late-unit">min</span>
            </label>
          </div>
        </Row>
      </Group>
      <Group title="Replies" id="set-done" aside={<SaveNote state={done.state} />}>
        <Row title="Send and mark done" help="Replies start with “mark done” ticked, so sending also clears the conversation from your inbox. You can untick it per reply.">
          <Toggle label="Send and mark done" checked={values["compose.sendAndMarkDone"]} onChange={(v) => void done.write("compose.sendAndMarkDone", v)} />
        </Row>
      </Group>
      <MessageFont />
      <SchedulingSettings />
      <Snippets />
    </>
  );
}

/** The font and size recipients see, and the composer shows (body_format.rs puts it on the
 *  mail). The signature keeps its own styling. */
function MessageFont() {
  const { values } = useSettings();
  const w = useSettingWriter();
  const family = values["compose.font"];
  const size = values["compose.fontSize"];
  return (
    <Group title="Message font" id="set-font" aside={<SaveNote state={w.state} />}>
      <Row title="Font" help="What recipients see in Gmail, Outlook and Apple Mail, and what the composer shows. Your signature keeps its own styling.">
        <div className="set-seg set-fonts" role="radiogroup" aria-label="Message font">
          {BODY_FONTS.map((f) => (
            <button key={f.id} role="radio" aria-checked={family === f.id} className={family === f.id ? "is-on" : undefined} style={{ fontFamily: f.stack }} onClick={() => void w.write("compose.font", f.id)}>
              {f.label}
            </button>
          ))}
        </div>
      </Row>
      <Row title="Size" htmlFor="set-font-size">
        <select id="set-font-size" className="set-field set-select" value={size} onChange={(e) => void w.write("compose.fontSize", Number(e.target.value))}>
          {BODY_SIZES.map((n) => (
            <option key={n} value={n}>
              {n} px{n === 14 ? " (default)" : ""}
            </option>
          ))}
        </select>
      </Row>
      <p className="set-font-sample" style={{ fontFamily: fontStack(family), fontSize: `${size}px`, lineHeight: BODY_LINE_HEIGHT }} aria-label="Sample">
        Hello Ana,
        <br />
        <br />
        Thanks for the notes. One line per Enter, one blank line between paragraphs.
      </p>
    </Group>
  );
}

/** CMP-11: `;trigger` in the composer inserts the text (read by src/features/thread/snippets.ts). */
function Snippets() {
  const { values } = useSettings();
  const w = useSettingWriter();
  const list = values["compose.snippets"];
  const [draft, setDraft] = useState<Snippet | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const save = (next: Snippet[]) => w.write("compose.snippets", next);
  const commit = () => {
    if (!draft) return;
    const trigger = draft.trigger.trim().replace(/^;+/, "").toLowerCase();
    if (!draft.name.trim() || !trigger || !draft.body.trim()) return setErr("Give it a name, a trigger and some text.");
    if (!/^[a-z0-9_-]{1,32}$/.test(trigger)) return setErr("Triggers are one word: letters, digits, - or _.");
    if (list.some((x) => x.id !== draft.id && x.trigger.toLowerCase() === trigger)) return setErr(`;${trigger} is already used.`);
    const item = { ...draft, name: draft.name.trim(), trigger };
    void save(list.some((x) => x.id === item.id) ? list.map((x) => (x.id === item.id ? item : x)) : [...list, item]);
    setDraft(null);
    setErr(null);
  };
  return (
    <Group title="Snippets" id="set-snippets" aside={<SaveNote state={w.state} />}>
      <p className="set-help set-help--lead">
        Type <kbd>;</kbd> and a trigger in the composer, then Space, to insert the text.
      </p>
      <ul className="set-snips">
        {list.length === 0 && !draft && <li className="set-rules-empty">No snippets yet.</li>}
        {list.map((x) =>
          draft?.id === x.id ? null : (
            <li key={x.id} className="set-snip">
              <button className="set-snip-main" onClick={() => setDraft({ ...x })} data-tip="Edit">
                <span className="set-snip-trigger">;{x.trigger}</span>
                <span className="set-snip-name">{x.name}</span>
                <span className="set-snip-body">{x.body}</span>
              </button>
              <button className="set-row-x" onClick={() => void save(list.filter((y) => y.id !== x.id))} data-tip={`Delete ;${x.trigger}`} aria-label={`Delete snippet ${x.name}`}>
                ×
              </button>
            </li>
          ),
        )}
      </ul>
      {draft ? (
        <form
          className="set-snip-form"
          onSubmit={(e) => {
            e.preventDefault();
            commit();
          }}
        >
          <input className="set-field" autoFocus placeholder="Name" aria-label="Snippet name" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
          <input className="set-field" placeholder="trigger" aria-label="Trigger word" value={draft.trigger} spellCheck={false} autoCapitalize="off" onChange={(e) => setDraft({ ...draft, trigger: e.target.value })} />
          <textarea className="set-field set-textarea" placeholder="Text to insert" aria-label="Snippet text" rows={4} value={draft.body} onChange={(e) => setDraft({ ...draft, body: e.target.value })} />
          {err && (
            <p className="set-help is-bad" role="alert">
              {err}
            </p>
          )}
          <div className="set-danger-acts">
            <button className="set-btn set-btn--go" type="submit">
              Save snippet
            </button>
            <button className="set-btn set-btn--quiet" type="button" onClick={() => (setDraft(null), setErr(null))}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <button className="set-btn set-btn--quiet set-add" onClick={() => setDraft({ id: `snip-${Date.now().toString(36)}`, name: "", trigger: "", body: "" })}>
          + New snippet
        </button>
      )}
    </Group>
  );
}

// ── Reading ───────────────────────────────────────────────────────────

function Reading() {
  const { values } = useSettings();
  const markRead = useSettingWriter();
  return (
    <>
      <Group title="Opening mail" id="set-open" aside={<SaveNote state={markRead.state} />}>
        <Row title="Mark as read when opened" help="Opening a conversation marks it read. U marks it unread again.">
          <Toggle label="Mark as read when opened" checked={values["reading.markReadOnOpen"]} onChange={(v) => void markRead.write("reading.markReadOnOpen", v)} />
        </Row>
      </Group>
      <ImageSettings />
    </>
  );
}

// ── Notifications (NAV-7) ─────────────────────────────────────────────

function Notifications() {
  const { values } = useSettings();
  const { splits } = useSplits();
  const on = useSettingWriter();
  const which = useSettingWriter();
  const chosen = values["notify.splits"].map((s) => s.toLowerCase());
  const all = chosen.includes("inbox");
  const picks = useMemo(() => (splits ?? []).map((s) => ({ id: s.id, name: s.id === "other" ? "Other" : s.name, unread: s.unread })), [splits]);
  const isOn = (p: { id: string; name: string }) => all || chosen.includes(p.id.toLowerCase()) || chosen.includes(p.name.toLowerCase());
  const toggle = (p: { id: string; name: string }, v: boolean) => {
    const keep = values["notify.splits"].filter((s) => s.toLowerCase() !== p.id.toLowerCase() && s.toLowerCase() !== p.name.toLowerCase() && s.toLowerCase() !== "inbox");
    const base = all ? picks.map((x) => x.id).filter((id) => id !== p.id) : keep;
    void which.write("notify.splits", v ? [...base, p.id] : base);
  };
  const enabled = values["notify.enabled"];
  return (
    <>
      <Group title="New mail" id="set-notif" aside={<SaveNote state={on.state} />}>
        <Row title="Show notifications" help="A macOS notification for each new conversation in a chosen split. Muted conversations never notify. The Dock badge counts unread conversations in the chosen splits, and is hidden while notifications are off.">
          <Toggle label="Show notifications" checked={enabled} onChange={(v) => void on.write("notify.enabled", v)} />
        </Row>
      </Group>
      <Group title="Notify for" id="set-notif-splits" aside={<SaveNote state={which.state} />}>
        <div className={`set-checks${enabled ? "" : " is-off"}`} aria-disabled={!enabled}>
          {splits === null ? (
            <div className="set-skel" aria-busy="true">
              <span />
              <span />
            </div>
          ) : (
            <>
              <label className="set-check set-check--all">
                <input type="checkbox" disabled={!enabled} checked={all} onChange={(e) => void which.write("notify.splits", e.target.checked ? ["inbox"] : [])} />
                <span>Everything in the inbox</span>
              </label>
              {picks.map((p) => (
                <label key={p.id} className="set-check">
                  <input type="checkbox" disabled={!enabled || all} checked={isOn(p)} onChange={(e) => toggle(p, e.target.checked)} />
                  <span>{p.name}</span>
                  {p.unread > 0 && <span className="set-check-meta">{p.unread.toLocaleString()} unread</span>}
                </label>
              ))}
              {!all && chosen.length === 0 && <p className="set-help">Nothing is chosen, so nothing will notify and the Dock shows no badge.</p>}
            </>
          )}
        </div>
      </Group>
    </>
  );
}

// ── Appearance (SET-3) ────────────────────────────────────────────────

function Appearance() {
  const { values } = useSettings();
  const w = useSettingWriter();
  const opts: { v: Theme; title: string }[] = [
    { v: "system", title: "Match macOS" },
    { v: "light", title: "Light" },
    { v: "dark", title: "Dark" },
  ];
  return (
    <Group title="Theme" id="set-theme" aside={<SaveNote state={w.state} />}>
      <div className="set-themes" role="radiogroup" aria-label="Theme">
        {opts.map((o) => (
          <label key={o.v} className={`set-theme${values["appearance.theme"] === o.v ? " is-on" : ""}`}>
            <input type="radio" name="set-theme" checked={values["appearance.theme"] === o.v} onChange={() => void w.write("appearance.theme", o.v)} />
            {o.v === "system" ? (
              <span className="set-swatch set-swatch--split" aria-hidden="true">
                <Swatch v="light" />
                <Swatch v="dark" />
              </span>
            ) : (
              <Swatch v={o.v} />
            )}
            <span className="set-theme-title">{o.title}</span>
          </label>
        ))}
      </div>
      <p className="set-help">Mail bodies keep their own light design; in dark mode they sit on a dimmed card.</p>
    </Group>
  );
}

function Swatch({ v }: { v: "light" | "dark" }) {
  return (
    <span className={`set-swatch set-swatch--${v}`} aria-hidden="true">
      <span className="set-swatch-side" />
      <span className="set-swatch-sheet">
        <i />
        <i />
        <i />
      </span>
    </span>
  );
}

// ── Splits ────────────────────────────────────────────────────────────

function Splits({ onClose }: { onClose: () => void }) {
  const { splits } = useSplits();
  const open = (cmd: "splits.edit" | "splits.new") => {
    onClose();
    setTimeout(() => keymap.run(cmd), 0);
  };
  return (
    <>
      {splits === null ? (
        <div className="set-skel" aria-busy="true">
          <span />
          <span />
        </div>
      ) : (
        <ol className="set-splits">
          {splits.map((s, i) => (
            <li key={s.id}>
              <span className="set-splits-n">{i + 1}</span>
              <span className="set-splits-name">{s.id === "other" ? "Other" : s.name}</span>
              {s.error && (
                <span className="set-pill set-pill--warn" data-tip={s.error}>
                  Rule error
                </span>
              )}
              <span className="set-check-meta">{s.id === "other" ? "everything else" : s.unread ? `${s.unread.toLocaleString()} unread` : "all read"}</span>
            </li>
          ))}
        </ol>
      )}
      <div className="set-actions">
        <button className="set-btn set-btn--go" onClick={() => open("splits.edit")}>
          Open split editor
        </button>
        <button className="set-btn set-btn--quiet" onClick={() => open("splits.new")}>
          New split…
        </button>
      </div>
      <p className="set-help">A conversation lands in the first split it matches. Internal domains (under Identities) define “from my organisation”.</p>
    </>
  );
}
