// Compose bridge: the canonical types and commands live in src/lib/api.ts
// (docs/m1-design.md "Compose"). This module re-exports what the composer
// uses and adds the UI-side wording for From reasons and warnings.

import { api, type CmdError, type FromReason, type FromWarning, type Identity } from "../../lib/api";

export type {
  DraftAttachment,
  DraftKind as ComposeKind,
  DraftPatch,
  DraftState,
  FromReason,
  FromWarning,
  Identity,
  OutboxState,
  OutboxUpdateEvent,
  SendResult,
} from "../../lib/api";

export const composeApi = {
  identitiesList: api.identitiesList,
  draftCreate: api.draftCreate,
  draftGet: api.draftGet,
  draftsList: api.draftsList,
  draftResume: api.draftResume,
  outboxRetry: api.outboxRetry,
  draftUpdate: api.draftUpdate,
  draftAttach: api.draftAttach,
  draftAttachBytes: api.draftAttachBytes,
  attachPickFiles: api.attachPickFiles,
  draftDetach: api.draftDetach,
  draftRefreshFiles: api.draftRefreshFiles,
  draftAddThreadFiles: api.draftAddThreadFiles,
  draftSend: api.draftSend,
  sendUndo: api.sendUndo,
  outboxList: api.outboxList,
  draftDiscard: api.draftDiscard,
  contactsSearch: api.contactsSearch,
  onOutboxUpdate: api.onOutboxUpdate,
};

/** Bridge timestamps are unix seconds; accept ms too. */
export function releaseAtMs(t: number): number {
  return t > 1e12 ? t : t * 1000;
}

export function errText(e: unknown): string {
  if (e && typeof e === "object" && "message" in e) return String((e as CmdError).message);
  return String(e);
}

const list = (xs: unknown, n = 2): string => {
  const a = Array.isArray(xs) ? xs.map(String) : [];
  return a.length > n ? `${a.slice(0, n).join(", ")} +${a.length - n}` : a.join(", ");
};

/** identity::Reason → the short hint next to From (CMP-3/4). */
export function reasonText(r: FromReason | null | undefined): string {
  if (!r) return "";
  switch (r.kind) {
    case "addressedTo":
      return `This conversation was sent to ${String(r.matched ?? "this address")}`;
    case "sentFrom":
      return "You’ve been sending from this address here";
    case "threadAccount":
      return "The account this conversation is in";
    case "domainRule":
      return `Every recipient is at ${list(r.domains)}`;
    case "externalRecipients":
      return `Default address — ${list(r.external)} ${Array.isArray(r.external) && r.external.length === 1 ? "is" : "are"} outside your rules`;
    case "conflictingRules":
      return "Default address — recipients match different rules";
    case "ruleIdentityMissing":
      return `Default address — ${String(r.identityEmail ?? "the rule’s address")} isn’t set up`;
    case "manual":
      return "Chosen by you";
    case "noRecipients":
    case "defaultIdentity":
    case "firstIdentity":
      return "Default address";
    default:
      return "";
  }
}

/** CMP-10: a calm, specific sentence. */
export function warningText(w: FromWarning | null | undefined): string | null {
  if (!w) return null;
  return `This conversation has been using ${w.threadEmail}. Replying from ${w.chosenEmail} may start a separate thread for some recipients.`;
}

export const identityKey = (i: Pick<Identity, "accountId" | "email">) => `${i.accountId}\u0000${i.email.toLowerCase()}`;
