// SET-1: identities (name, signature, default, aliases), From rules (recipient domain →
// identity, CMP-4) and internal domains (Team split, "from my organisation").

import { useEffect, useRef, useState } from "react";
import type { Identity } from "../../lib/api";
import { accountColor } from "../../lib/format";
import type { AccountLive } from "../../app/data";
import { invalidateIdentities, useIdentities } from "../composer/FromSwitcher";
import { errorText, settingsApi, type FromRule } from "./api";
import { normalizeAddress, normalizeDomain } from "./schema";
import { useSettings } from "./store";
import { ChipList, Group, SaveNote, useSaver, useSettingWriter } from "./ui";

function useIdentityList() {
  const cached = useIdentities();
  const [list, setList] = useState<Identity[] | null>(cached);
  useEffect(() => setList(cached), [cached]);
  const reload = async () => setList(await invalidateIdentities());
  return { list, reload };
}

export function Identities({ accounts }: { accounts: AccountLive[] }) {
  const { list, reload } = useIdentityList();
  const [rules, setRules] = useState<FromRule[] | null>(null);
  const [rulesErr, setRulesErr] = useState<string | null>(null);
  const loadRules = () =>
    settingsApi.fromRulesList().then(
      (r) => {
        setRules(r);
        setRulesErr(null);
      },
      (e) => setRulesErr(errorText(e)),
    );
  useEffect(() => {
    void loadRules();
  }, []);

  if (!list)
    return (
      <div className="set-skel" aria-busy="true" aria-label="Loading identities">
        <span />
        <span />
        <span />
      </div>
    );

  return (
    <>
      {accounts.length === 0 && <p className="set-empty">Add an account first — each account brings its own address.</p>}
      {accounts.map((a) => (
        <AccountIdentities key={a.id} account={a} identities={list.filter((i) => i.accountId === a.id)} onChanged={reload} />
      ))}
      <FromRules identities={list} rules={rules} error={rulesErr} reload={loadRules} />
      <InternalDomains />
    </>
  );
}

function AccountIdentities({ account, identities, onChanged }: { account: AccountLive; identities: Identity[]; onChanged: () => Promise<void> }) {
  const [adding, setAdding] = useState(false);
  return (
    <Group
      title={account.email}
      id={`set-ids-${account.id}`}
      aside={
        <span className="set-acc-tag">
          <span className="acc-dot" style={{ ["--acc" as string]: accountColor(account.color) }} />
          {account.provider === "google" ? "Google" : "Microsoft 365"}
        </span>
      }
    >
      <ul className="set-ids">
        {/* Stable order (own address first, then aliases A–Z): making one default doesn't move it. */}
        {[...identities]
          .sort((x, y) => Number(y.email.toLowerCase() === account.email.toLowerCase()) - Number(x.email.toLowerCase() === account.email.toLowerCase()) || x.email.localeCompare(y.email))
          .map((i) => (
          <IdentityCard key={i.id} ident={i} own={i.email.toLowerCase() === account.email.toLowerCase()} onChanged={onChanged} />
        ))}
      </ul>
      {adding ? (
        <AddAlias accountId={account.id} onDone={async (added) => { setAdding(false); if (added) await onChanged(); }} />
      ) : (
        <button className="set-btn set-btn--quiet set-add" onClick={() => setAdding(true)} title="Another address this mailbox can send as (a Gmail “Send mail as” or an Exchange alias)">
          + Add alias
        </button>
      )}
    </Group>
  );
}

function IdentityCard({ ident, own, onChanged }: { ident: Identity; own: boolean; onChanged: () => Promise<void> }) {
  const saver = useSaver();
  const [name, setName] = useState(ident.name);
  const [confirmDel, setConfirmDel] = useState(false);
  const sigRef = useRef<HTMLDivElement>(null);
  const lastSig = useRef(ident.signatureHtml);
  useEffect(() => setName(ident.name), [ident.name]);

  const save = (patch: { name?: string; signatureHtml?: string }) =>
    saver.run(async () => {
      await settingsApi.identitySave({ id: ident.id, accountId: ident.accountId, name: patch.name ?? name, signatureHtml: patch.signatureHtml ?? lastSig.current });
      if (patch.signatureHtml !== undefined) lastSig.current = patch.signatureHtml;
      await onChanged();
    });

  const saveSig = () => {
    const html = sigRef.current?.innerHTML ?? "";
    const clean = html === "<br>" ? "" : html;
    if (clean !== lastSig.current) void save({ signatureHtml: clean });
  };

  const fmt = (cmd: string, arg?: string) => {
    sigRef.current?.focus();
    document.execCommand(cmd, false, arg);
  };

  return (
    <li className="set-id">
      <div className="set-id-head">
        <span className="set-id-email" title={ident.email}>
          {ident.email}
        </span>
        {ident.isDefault ? (
          <span className="set-pill set-pill--accent" title="Used for new mail when no From rule or conversation picks another address">
            Default
          </span>
        ) : (
          <button className="set-hover-act" onClick={() => void saver.run(async () => { await settingsApi.identitySetDefault(ident.id); await onChanged(); })} title="Use this address for new mail by default">
            Make default
          </button>
        )}
        {!own &&
          (confirmDel ? (
            <span className="set-confirm-inline">
              Remove alias?
              <button className="set-btn set-btn--danger set-btn--tiny" onClick={() => void saver.run(async () => { await settingsApi.identityDelete(ident.id); await onChanged(); })}>
                Remove
              </button>
              <button className="set-btn set-btn--quiet set-btn--tiny" onClick={() => setConfirmDel(false)}>
                Keep
              </button>
            </span>
          ) : (
            <button className="set-hover-act set-hover-act--danger" onClick={() => setConfirmDel(true)} title="Remove this alias (its From rules go too)">
              Remove
            </button>
          ))}
        <span className="set-spacer" />
        <SaveNote state={saver.state} />
      </div>
      <label className="set-id-field">
        <span>Name</span>
        <input
          className="set-field"
          value={name}
          placeholder="How recipients see you"
          onChange={(e) => setName(e.target.value)}
          onBlur={() => name.trim() !== ident.name && void save({ name: name.trim() })}
          onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
        />
      </label>
      <div className="set-id-field set-id-field--sig">
        <span id={`sig-${ident.id}`}>Signature</span>
        <div className="set-sig">
          <div className="set-sig-tools" role="toolbar" aria-label="Signature formatting">
            <button onMouseDown={(e) => e.preventDefault()} onClick={() => fmt("bold")} title="Bold (⌘B)" aria-label="Bold">
              <b>B</b>
            </button>
            <button onMouseDown={(e) => e.preventDefault()} onClick={() => fmt("italic")} title="Italic (⌘I)" aria-label="Italic">
              <i>I</i>
            </button>
            <button onMouseDown={(e) => e.preventDefault()} onClick={() => fmt("underline")} title="Underline (⌘U)" aria-label="Underline">
              <u>U</u>
            </button>
            <button
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                const url = window.prompt("Link to", "https://");
                if (url && /^(https?:|mailto:)/i.test(url.trim())) fmt("createLink", url.trim());
              }}
              title="Link"
              aria-label="Link"
            >
              ↗
            </button>
            <button onMouseDown={(e) => e.preventDefault()} onClick={() => fmt("removeFormat")} title="Clear formatting" aria-label="Clear formatting">
              T<sub>×</sub>
            </button>
          </div>
          <div
            ref={sigRef}
            className="set-sig-body"
            contentEditable
            suppressContentEditableWarning
            role="textbox"
            aria-multiline="true"
            aria-labelledby={`sig-${ident.id}`}
            data-placeholder="No signature"
            dangerouslySetInnerHTML={{ __html: ident.signatureHtml }}
            onBlur={saveSig}
            onKeyDown={(e) => {
              if (e.metaKey && ["b", "i", "u"].includes(e.key.toLowerCase())) {
                e.preventDefault();
                fmt({ b: "bold", i: "italic", u: "underline" }[e.key.toLowerCase()]!);
              }
            }}
          />
        </div>
        <p className="set-help">Added to new mail and replies from this address; switching From swaps it.</p>
      </div>
    </li>
  );
}

function AddAlias({ accountId, onDone }: { accountId: string; onDone: (added: boolean) => void }) {
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    const e = normalizeAddress(email);
    if (!e) return setErr("Enter an email address, like you@example.com.");
    setBusy(true);
    try {
      await settingsApi.identitySave({ accountId, email: e, name: name.trim(), signatureHtml: "" });
      onDone(true);
    } catch (x) {
      setErr(errorText(x));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="set-inline-form"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), onDone(false))}
    >
      <input className={`set-field${err ? " is-bad" : ""}`} autoFocus placeholder="alias@example.com" aria-label="Alias address" value={email} onChange={(e) => (setEmail(e.target.value), setErr(null))} spellCheck={false} autoCapitalize="off" />
      <input className="set-field" placeholder="Name (optional)" aria-label="Alias name" value={name} onChange={(e) => setName(e.target.value)} />
      <button className="set-btn set-btn--go" type="submit" disabled={busy || !email.trim()}>
        {busy ? "Adding…" : "Add"}
      </button>
      <button className="set-btn set-btn--quiet" type="button" onClick={() => onDone(false)}>
        Cancel
      </button>
      {err && (
        <p className="set-help is-bad" role="alert">
          {err}
        </p>
      )}
      <p className="set-help">The provider must already allow sending as this address, or sends will be rejected.</p>
    </form>
  );
}

function FromRules({ identities, rules, error, reload }: { identities: Identity[]; rules: FromRule[] | null; error: string | null; reload: () => Promise<void> }) {
  const saver = useSaver();
  const [domain, setDomain] = useState("");
  const [ident, setIdent] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const label = (id: string) => identities.find((i) => i.id === id)?.email ?? "(removed identity)";
  const add = async () => {
    const d = normalizeDomain(domain);
    if (!d) return setErr(`“${domain.trim()}” isn’t a domain — try example.com.`);
    const target = ident || identities[0]?.id;
    if (!target) return;
    const ok = await saver.run(async () => {
      await settingsApi.fromRuleSet(d, target);
      await reload();
    });
    if (ok) {
      setDomain("");
      setErr(null);
    }
  };
  return (
    <Group title="From rules" id="set-rules" aside={<SaveNote state={saver.state} />}>
      <p className="set-help set-help--lead">
        New mail to these domains is sent from the chosen address — but only when <em>every</em> recipient matches. Anyone outside gets your default address.
      </p>
      {error && <p className="set-help is-bad">Couldn’t load rules: {error}</p>}
      {rules === null && !error ? (
        <div className="set-skel" aria-busy="true">
          <span />
        </div>
      ) : (
        <ul className="set-rules">
          {(rules ?? []).length === 0 && <li className="set-rules-empty">No rules — new mail always starts from your default address.</li>}
          {(rules ?? []).map((r) => (
            <li key={r.domain} className="set-rule">
              <span className="set-rule-domain">{r.domain}</span>
              <span className="set-rule-arrow" aria-hidden="true">
                →
              </span>
              <select
                className="set-field set-select"
                aria-label={`Identity for ${r.domain}`}
                value={r.identityId}
                onChange={(e) => void saver.run(async () => { await settingsApi.fromRuleSet(r.domain, e.target.value); await reload(); })}
              >
                {!identities.some((i) => i.id === r.identityId) && <option value={r.identityId}>{label(r.identityId)}</option>}
                {identities.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.email}
                  </option>
                ))}
              </select>
              <button className="set-row-x" onClick={() => void saver.run(async () => { await settingsApi.fromRuleRemove(r.domain); await reload(); })} title={`Remove the rule for ${r.domain}`} aria-label={`Remove the rule for ${r.domain}`}>
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="set-inline-form set-rule-add"
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
      >
        <input className={`set-field${err ? " is-bad" : ""}`} placeholder="example.com" aria-label="Recipient domain" value={domain} onChange={(e) => (setDomain(e.target.value), setErr(null))} spellCheck={false} autoCapitalize="off" />
        <span className="set-rule-arrow" aria-hidden="true">
          →
        </span>
        <select className="set-field set-select" aria-label="Send from" value={ident || identities[0]?.id || ""} onChange={(e) => setIdent(e.target.value)}>
          {identities.map((i) => (
            <option key={i.id} value={i.id}>
              {i.email}
            </option>
          ))}
        </select>
        <button className="set-btn" type="submit" disabled={!domain.trim() || !identities.length}>
          Add rule
        </button>
        {err && (
          <p className="set-help is-bad" role="alert">
            {err}
          </p>
        )}
      </form>
    </Group>
  );
}

function InternalDomains() {
  const { values } = useSettings();
  const w = useSettingWriter();
  return (
    <Group title="Internal domains" id="set-internal" aside={<SaveNote state={w.state} />}>
      <p className="set-help set-help--lead">Your organisation’s domains. Mail from them lands in the Team split and matches “from my organisation” rules. Subdomains count.</p>
      <ChipList
        label="Internal domains"
        values={values.internalDomains}
        onChange={(v) => void w.write("internalDomains", v)}
        normalize={normalizeDomain}
        placeholder="Add a domain — e.g. example.com"
        invalidText={(s) => `“${s}” isn’t a domain.`}
        empty="None — the Team split will stay empty."
      />
    </Group>
  );
}
