// Shared data for Settings › Accounts (addresses, From rules) and Settings › Compose (signatures,
// which address uses which): the identity list, the signature library and the Gmail import
// status, each kept in step with the caches the composer reads.

import { useEffect, useRef, useState } from "react";
import type { Identity } from "../../lib/api";
import { invalidateIdentities, useIdentities } from "../composer/FromSwitcher";
import { refreshImagePolicy } from "../thread/threadCache";
import { settingsApi, type Signature } from "./api";
import { invalidateSignatures, loadSignatures, onSignatures, peekSignatures } from "./signatureCache";
import type { SignatureImportStatus } from "./signatureImport";

export function useIdentityList() {
  const cached = useIdentities();
  const [list, setList] = useState<Identity[] | null>(cached);
  useEffect(() => setList(cached), [cached]);
  // Aliases are part of "your organisation" (READ-3 images): cached renders follow.
  const reload = async () => {
    setList(await invalidateIdentities());
    refreshImagePolicy();
  };
  return { list, reload };
}

/** The signature library, kept in step with the shared cache (the composer's picker reads it). */
export function useSignatureList() {
  const [sigs, setSigs] = useState<Signature[] | null>(peekSignatures);
  useEffect(() => {
    const off = onSignatures(setSigs);
    void loadSignatures().then(setSigs, () => setSigs((l) => l ?? []));
    return off;
  }, []);
  return sigs;
}

/** Identities and signatures together: a change to one can change the other. */
export function useIdentityData() {
  const { list, reload: reloadIdentities } = useIdentityList();
  const sigs = useSignatureList();
  const reload = async () => {
    await Promise.all([reloadIdentities(), invalidateSignatures().catch(() => {})]);
  };
  return { identities: list, signatures: sigs, reload };
}

/** Gmail signature import status per Google account, kept current by `signatures:import`
 *  (automatic imports included). An import that finishes reloads the identities. */
export function useSignatureImports(onFinished: () => Promise<void>) {
  const [byAccount, setByAccount] = useState<Record<string, SignatureImportStatus>>({});
  const finished = useRef(onFinished);
  finished.current = onFinished;
  const put = (s: SignatureImportStatus) => setByAccount((m) => ({ ...m, [s.accountId]: s }));
  const reloadStatus = () =>
    settingsApi.signaturesImportStatus().then(
      (list) => setByAccount(Object.fromEntries(list.map((s) => [s.accountId, s]))),
      () => {},
    );
  useEffect(() => {
    let off: (() => void) | undefined;
    let gone = false;
    void reloadStatus();
    void settingsApi
      .onSignaturesImport((s) => {
        put(s);
        if (s.state !== "running") void finished.current();
      })
      .then((u) => (gone ? u() : (off = u)));
    return () => {
      gone = true;
      off?.();
    };
  }, []);
  /** Import now. Returns the new status (undefined on failure: the error is in the status). */
  const refresh = async (accountId: string, overwrite: boolean): Promise<SignatureImportStatus | undefined> => {
    let s: SignatureImportStatus | undefined;
    try {
      s = await settingsApi.signaturesImport(accountId, overwrite);
      put(s);
    } catch {
      // The status (with its message) arrives as an event too; read it in case it was missed.
      await reloadStatus();
    }
    await finished.current();
    return s;
  };
  return { byAccount, refresh };
}

export type Refresh = (overwrite: boolean) => Promise<SignatureImportStatus | undefined>;

/** Refresh never decides from cached UI state: it imports without overwriting (the core keeps
 *  every signature edited here and reports where Gmail's differs), and only then asks whether to
 *  replace those, re-running with overwrite on "Replace". */
export async function refreshFromGmail(refresh: Refresh, ask: (differs: string[]) => void): Promise<void> {
  const s = await refresh(false);
  if (s && s.gmailDiffers.length > 0) ask(s.gmailDiffers);
}

/** Own address first, then aliases A–Z (making one default doesn't move it). */
export function sortIdentities(list: Identity[], accountEmail: string): Identity[] {
  const own = (i: Identity) => Number(i.email.toLowerCase() === accountEmail.toLowerCase());
  return [...list].sort((x, y) => own(y) - own(x) || x.email.localeCompare(y.email));
}
