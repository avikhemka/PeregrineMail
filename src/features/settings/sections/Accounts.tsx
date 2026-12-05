// Settings › Accounts: each account with its sync state (click to see its addresses: name, default,
// aliases), Add account, how much mail stays offline (ACC-7), your domains and, folded, From rules
// (recipient domain → address, CMP-4).

import { useEffect, useState } from "react";
import { useAppData, type AccountLive } from "../../../app/data";
import { showToast } from "../../../app/toasts";
import { api, providerLabel, type AccountSummary, type Identity } from "../../../lib/api";
import { accountColor } from "../../../lib/format";
import { isImeKey } from "../../../lib/keys";
import { headerStatus, offlineStatus } from "../../../lib/syncStatus";
import { cancelReauth, reauthDeps, startReauth, useReauthAny } from "../../accounts/reauth";
import { refreshImagePolicy } from "../../thread/threadCache";
import { errorText, settingsApi, type FromRule } from "../api";
import { useFoldOpen } from "../folds";
import { sortIdentities, useIdentityList } from "../identityData";
import { registerSettingsGroup } from "../registry";
import { BODY_WINDOW_CHOICES, normalizeAddress, normalizeDomain, type BodyWindow } from "../schema";
import { shellCallbacks } from "../shell";
import { ChipList, Confirm, Empty, Fold, Row, RowMenu, Select, Skeleton, useSaver, useSetting, type MenuItem } from "../ui";

registerSettingsGroup({
  id: "accounts.list",
  section: "accounts",
  order: 10,
  rows: [
    { id: "accounts.list", label: "Accounts and addresses", tip: "Click an account for its addresses: their names, the default, and aliases.", keywords: ["mailbox", "sign in", "remove account", "sync", "name", "display name", "alias", "send as", "default address", "identity"] },
    { id: "accounts.add", label: "Add account…", keywords: ["new account", "gmail", "outlook", "imap"] },
    { id: "accounts.addAlias", label: "Add address…", tip: "Must already be a send-as alias with your provider.", keywords: ["alias", "send as"], parent: "accounts.list" },
  ],
  render: () => <AccountList />,
});

registerSettingsGroup({
  id: "accounts.mail",
  section: "accounts",
  order: 20,
  rows: [
    { id: "accounts.offline", label: "Keep mail offline", tip: "Older messages still sync; their bodies download when opened.", keywords: ["offline", "disk", "storage", "bodies"], keys: ["sync.bodyWindowDays"], palette: true },
    { id: "accounts.domains", label: "Your domains", tip: "Mail from these counts as your team, for the Team split, images and reminders.", keywords: ["internal domains", "organisation", "organization", "team"], keys: ["internalDomains"], palette: true },
    { id: "accounts.fromRules", label: "From rules", tip: "Mail to these domains starts from the chosen address.", keywords: ["from address", "send from", "rules"], fold: "accounts.advanced" },
  ],
  render: () => <MailRows />,
});

const STATE_TEXT: Record<string, string> = {
  starting: "Starting…",
  syncing: "Syncing",
  idle: "Up to date",
  offline: "Offline",
  "needs-auth": "Sign-in needed",
  error: "Sync error",
  stopped: "Stopped",
};

const PROVIDER_TIP: Record<string, string> = { google: "Google Workspace", microsoft: "Microsoft 365", imap: "IMAP / SMTP" };

/** The sync text on an account's row: the offline download while it runs, else the sync state. */
export function syncText(a: Pick<AccountLive, "state" | "progress" | "bodies">): string {
  const offline = offlineStatus(a.state, a.bodies);
  if (offline && a.bodies) return `Downloading ${a.bodies.have.toLocaleString("en-US")} of ${a.bodies.want.toLocaleString("en-US")}`;
  return headerStatus(a.state, a.progress, STATE_TEXT);
}

function AccountList() {
  const { accounts, reloadAccounts } = useAppData();
  const { list: identities, reload } = useIdentityList();
  const list = accounts ?? [];
  return (
    <div data-setting-id="accounts.list">
      {list.length === 0 && <Empty>No accounts yet</Empty>}
      {list.map((a) => (
        <AccountRow key={a.id} account={a} identities={identities ? sortIdentities(identities.filter((i) => i.accountId === a.id), a.email) : null} reloadAccounts={reloadAccounts} reloadIdentities={reload} />
      ))}
      <Row
        id="accounts.add"
        label={
          <button type="button" className="set-row-btn" onClick={() => shellCallbacks.addAccount()}>
            Add account…
          </button>
        }
      />
    </div>
  );
}

function AccountRow({ account: a, identities, reloadAccounts, reloadIdentities }: { account: AccountLive; identities: Identity[] | null; reloadAccounts: () => Promise<void>; reloadIdentities: () => Promise<void> }) {
  const [open, setOpen] = useFoldOpen(`accounts.account:${a.id}`);
  const [confirm, setConfirm] = useState(false);
  const saver = useSaver();
  const reauthing = useReauthAny();
  const deps = reauthDeps(reloadAccounts, (x) => showToast({ text: `Signed in to ${x.email}`, ttl: 2400 }));
  const reauth = (acc: AccountSummary) => {
    saver.clear();
    void startReauth(acc, deps);
  };
  const remove = () =>
    saver.run(async () => {
      await api.accountRemove(a.id);
      setConfirm(false);
      await reloadAccounts();
      showToast({ text: `Removed ${a.email}`, ttl: 3200 });
    });
  const needs = a.state === "needs-auth";
  const waiting = reauthing?.accountId === a.id && reauthing.phase === "waiting";
  const reauthErr = reauthing?.accountId === a.id && reauthing.phase === "error" ? reauthing.message : null;
  const signInLabel = a.provider === "imap" ? "Update password" : "Sign in again";
  if (confirm)
    return (
      <Confirm
        text={`Remove ${a.email}? Local mail is deleted; nothing changes on the server.`}
        action="Remove"
        busy={saver.state.kind === "saving"}
        onCancel={() => setConfirm(false)}
        onConfirm={() => void remove()}
      />
    );
  const items: MenuItem[] = [...(needs ? [] : [{ label: signInLabel, onSelect: () => reauth(a) }]), { label: "Remove…", danger: true, onSelect: () => setConfirm(true) }];
  return (
    <div className={`set-acct${open ? " is-open" : ""}`}>
      <Row
        id={`accounts.account:${a.id}`}
        className={`is-${a.state}`}
        tip={null}
        state={reauthErr ? { kind: "error", reason: reauthErr, n: 1 } : saver.state}
        label={
          <button type="button" className="set-row-btn set-acct-btn" aria-expanded={open} onClick={() => setOpen(!open)} data-tip="Addresses and names">
            <span className="acc-dot" style={{ ["--acc" as string]: accountColor(a.color) }} />
            <span className="set-acct-email">{a.email}</span>
            <span className={`set-glyph set-glyph--${a.provider}`} data-tip={PROVIDER_TIP[a.provider] ?? providerLabel(a.provider)} aria-label={providerLabel(a.provider)} />
          </button>
        }
        value={<span className={`set-sync set-sync--${a.state}`} data-tip={a.detail ?? undefined}>{syncText(a)}</span>}
        menu={<RowMenu label={`More for ${a.email}`} items={items} warn={needs} />}
      >
        {waiting ? (
          <button type="button" className="set-btn set-btn--quiet" onClick={() => void cancelReauth(deps)} data-tip="Stop waiting for the browser sign-in">
            Cancel
          </button>
        ) : (
          needs && (
            <button type="button" className="set-btn set-btn--danger" onClick={() => reauth(a)} data-tip="Your provider signed Peregrine out; sign in to resume sync.">
              {signInLabel}
            </button>
          )
        )}
        <span className="set-fold-chev set-acct-chev" aria-hidden="true" onClick={() => setOpen(!open)} />
      </Row>
      {open && (
        <div className="set-fold-body">
          {identities === null ? <Skeleton label="Loading addresses" /> : identities.map((i) => <AddressRow key={i.id} ident={i} own={i.email.toLowerCase() === a.email.toLowerCase()} onChanged={reloadIdentities} />)}
          <AddAlias accountId={a.id} onChanged={reloadIdentities} />
        </div>
      )}
    </div>
  );
}

function AddressRow({ ident, own, onChanged }: { ident: Identity; own: boolean; onChanged: () => Promise<void> }) {
  const saver = useSaver();
  const [name, setName] = useState(ident.name);
  const [confirm, setConfirm] = useState(false);
  useEffect(() => setName(ident.name), [ident.name]);
  const run = (fn: () => Promise<unknown>) =>
    saver.run(async () => {
      await fn();
      await onChanged();
    });
  if (confirm) return <Confirm text={`Remove ${ident.email}?`} action="Remove" onCancel={() => setConfirm(false)} onConfirm={() => (setConfirm(false), void run(() => settingsApi.identityDelete(ident.id)))} />;
  const items: MenuItem[] = [...(ident.isDefault ? [] : [{ label: "Make default", onSelect: () => void run(() => settingsApi.identitySetDefault(ident.id)) }]), ...(own ? [] : [{ label: "Remove…", danger: true, onSelect: () => setConfirm(true) }])];
  return (
    <Row
      id={`accounts.name:${ident.id}`}
      label={ident.email}
      tip={null}
      state={saver.state}
      value={
        ident.isDefault ? (
          <span className="set-pill set-pill--accent" data-tip="New mail starts from this address.">
            Default
          </span>
        ) : undefined
      }
      menu={<RowMenu label={`More for ${ident.email}`} items={items} keepSlot />}
    >
      <input
        className="set-field set-field--text"
        value={name}
        placeholder="Name"
        aria-label={`Name for ${ident.email}`}
        data-tip="Shown to recipients as the sender."
        onChange={(e) => setName(e.target.value)}
        onBlur={() => name.trim() !== ident.name && void run(() => settingsApi.identitySave({ id: ident.id, accountId: ident.accountId, name: name.trim() }))}
        onKeyDown={(e) => e.key === "Enter" && !isImeKey(e.nativeEvent) && (e.target as HTMLInputElement).blur()}
      />
    </Row>
  );
}

function AddAlias({ accountId, onChanged }: { accountId: string; onChanged: () => Promise<void> }) {
  const [adding, setAdding] = useState(false);
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const saver = useSaver();
  const done = () => {
    setAdding(false);
    setEmail("");
    setName("");
    saver.clear();
  };
  const submit = async () => {
    const e = normalizeAddress(email);
    if (!e) return saver.fail("Enter an email address, like you@example.com.");
    const ok = await saver.run(async () => {
      await settingsApi.identitySave({ accountId, email: e, name: name.trim() });
      await onChanged();
    });
    if (ok) done();
  };
  if (!adding)
    return (
      <Row
        id="accounts.addAlias"
        state={saver.state}
        label={
          <button type="button" className="set-row-btn" onClick={() => setAdding(true)}>
            Add address…
          </button>
        }
      />
    );
  return (
    <Row id="accounts.addAlias" label="New address" state={saver.state}>
      <form
        className="set-inline"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape" && !isImeKey(e.nativeEvent)) {
            e.preventDefault();
            e.stopPropagation();
            done();
          }
        }}
      >
        <input className="set-field set-field--text" autoFocus placeholder="alias@example.com" aria-label="Alias address" value={email} onChange={(e) => (setEmail(e.target.value), saver.clear())} spellCheck={false} autoCapitalize="off" />
        <input className="set-field set-field--sm" placeholder="Name" aria-label="Alias name" value={name} onChange={(e) => setName(e.target.value)} />
        <button className="set-btn set-btn--go" type="submit" disabled={saver.state.kind === "saving" || !email.trim()}>
          Add
        </button>
      </form>
    </Row>
  );
}

const FROM_RULES_TIP = "Mail to these domains starts from the chosen address.";

/** The From rules list, loaded once for the fold's count and its rows. */
function useFromRules() {
  const [rules, setRules] = useState<FromRule[] | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const load = () =>
    settingsApi.fromRulesList().then(
      (r) => (setRules(r), setLoadErr(null)),
      (e) => {
        setRules((r) => r ?? []);
        setLoadErr(`Couldn’t load rules: ${errorText(e)}`);
      },
    );
  useEffect(() => {
    void load();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return { rules, load, loadErr };
}

function MailRows() {
  const rules = useFromRules();
  const offline = useSetting("sync.bodyWindowDays");
  const domains = useSetting("internalDomains");
  const choices: [BodyWindow, string][] = BODY_WINDOW_CHOICES.some(([c]) => c === offline.value) ? BODY_WINDOW_CHOICES : [...BODY_WINDOW_CHOICES, [offline.value, bodyWindowLabel(offline.value)]];
  return (
    <>
      <Row id="accounts.offline" state={offline.state}>
        <Select<BodyWindow> label="Keep mail offline" value={offline.value} options={choices.map(([value, label]) => ({ value, label }))} onChange={(v) => void offline.set(v)} />
      </Row>
      <Row
        id="accounts.domains"
        state={domains.state}
        below={
          <ChipList
            label="Your domains"
            values={domains.value}
            onChange={(v) => void domains.set(v).then(() => refreshImagePolicy())}
            normalize={normalizeDomain}
            placeholder="example.com"
            invalidText={(s) => `“${s}” isn’t a domain.`}
            empty="None"
          />
        }
      />
      <Fold id="accounts.advanced" label="From rules" tip={FROM_RULES_TIP} count={rules.rules?.length || undefined}>
        {() => <FromRules {...rules} />}
      </Fold>
    </>
  );
}

export function bodyWindowLabel(v: BodyWindow): string {
  const known = BODY_WINDOW_CHOICES.find(([c]) => c === v);
  if (known) return known[1];
  return v === 1 ? "1 day" : `${v} days`;
}

function FromRules({ rules, load, loadErr }: { rules: FromRule[] | null; load: () => Promise<unknown>; loadErr: string | null }) {
  const { list: identities } = useIdentityList();
  const saver = useSaver();
  const [adding, setAdding] = useState(false);
  const [domain, setDomain] = useState("");
  const [ident, setIdent] = useState("");
  useEffect(() => {
    if (loadErr) saver.fail(loadErr);
  }, [loadErr]); // eslint-disable-line react-hooks/exhaustive-deps
  const ids = identities ?? [];
  const label = (id: string) => ids.find((i) => i.id === id)?.email ?? "(removed address)";
  const options = (current?: string) => [...(current && !ids.some((i) => i.id === current) ? [{ value: current, label: label(current) }] : []), ...ids.map((i) => ({ value: i.id, label: i.email }))];
  const run = (fn: () => Promise<unknown>) =>
    saver.run(async () => {
      await fn();
      await load();
    });
  const add = async () => {
    const d = normalizeDomain(domain);
    if (!d) return saver.fail(`“${domain.trim()}” isn’t a domain; try example.com.`);
    const target = ident || ids[0]?.id;
    if (!target) return;
    if (await run(() => settingsApi.fromRuleSet(d, target))) {
      setDomain("");
      setAdding(false);
    }
  };
  return (
    <div data-setting-id="accounts.fromRules">
      {rules === null ? (
        <Skeleton label="Loading rules" />
      ) : (
        <>
          {rules.length === 0 && !adding && <Empty>No rules yet</Empty>}
          {rules.map((r) => (
            <Row
              key={r.domain}
              id={`accounts.fromRule:${r.domain}`}
              label={r.domain}
              tip={null}
              menu={<RowMenu label={`More for ${r.domain}`} items={[{ label: "Remove", danger: true, onSelect: () => void run(() => settingsApi.fromRuleRemove(r.domain)) }]} />}
            >
              <span className="set-arrow" aria-hidden="true">
                →
              </span>
              <Select<string> label={`Address for ${r.domain}`} value={r.identityId} options={options(r.identityId)} onChange={(v) => void run(() => settingsApi.fromRuleSet(r.domain, v))} />
            </Row>
          ))}
        </>
      )}
      {adding ? (
        <Row id="accounts.fromRules" label="New rule" tip={null} state={saver.state}>
          <form
            className="set-inline"
            onSubmit={(e) => {
              e.preventDefault();
              void add();
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape" && !isImeKey(e.nativeEvent)) {
                e.preventDefault();
                e.stopPropagation();
                setAdding(false);
                saver.clear();
              }
            }}
          >
            <input className="set-field set-field--sm" autoFocus placeholder="example.com" aria-label="Recipient domain" value={domain} onChange={(e) => (setDomain(e.target.value), saver.clear())} spellCheck={false} autoCapitalize="off" />
            <span className="set-arrow" aria-hidden="true">
              →
            </span>
            <Select<string> size="sm" label="Send from" value={ident || ids[0]?.id || ""} options={options()} onChange={setIdent} />
            <button className="set-btn set-btn--go" type="submit" disabled={!domain.trim() || !ids.length}>
              Add
            </button>
          </form>
        </Row>
      ) : (
        <Row
          id="accounts.fromRules"
          state={saver.state}
          label={
            <button type="button" className="set-row-btn" onClick={() => setAdding(true)}>
              Add rule…
            </button>
          }
        />
      )}
    </div>
  );
}
