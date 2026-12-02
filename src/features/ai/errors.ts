// ai:error / command error codes → a calm sentence and the one next step
// (docs/m1-design.md "AI", Errors). Both providers use the same codes; only the
// wording names the active one.

import type { AiProvider } from "../../lib/api";
import { activeProvider } from "./settingsForm";
import { peekAiStatus } from "./store";

export type AiNext = "settings" | "model" | "retry" | null;

export interface AiErrorView {
  title: string;
  detail: string;
  next: AiNext;
  /** Button label for `next`. */
  nextLabel?: string;
}

const SETTINGS = "Open AI settings";

export function describeAiError(code: string, message = "", provider?: AiProvider): AiErrorView | null {
  const p = provider ?? activeProvider(peekAiStatus());
  const claude = p === "anthropic";
  const svc = claude ? "the Claude API" : "OpenRouter";
  const Svc = claude ? "The Claude API" : "OpenRouter";
  const keyName = claude ? "Claude API key" : "OpenRouter key";
  switch (code) {
    case "cancelled":
      return null;
    case "no-key":
      return { title: "AI isn’t set up", detail: `Add your ${keyName} to use AI.`, next: "settings", nextLabel: SETTINGS };
    case "invalid-key":
      return { title: `${Svc} didn’t accept your key`, detail: claude ? "Check the key in AI settings: it may have been revoked or mistyped. Paste a fresh one from the Claude Console." : "It may have been revoked or mistyped. Paste a fresh key in AI settings.", next: "settings", nextLabel: SETTINGS };
    case "no-model":
      return { title: "Pick a default model first", detail: `Choose which ${claude ? "Claude" : "OpenRouter"} model writes for you.`, next: "model", nextLabel: "Choose a model" };
    case "model-unavailable":
      return { title: "That model isn’t available right now", detail: claude ? message || "The Claude API doesn’t know that model. Pick another one." : "OpenRouter couldn’t route to it. Pick another model.", next: "model", nextLabel: "Choose a model" };
    case "ai-disabled":
      return { title: "AI is off for this account", detail: "Turn it on for this account in AI settings.", next: "settings", nextLabel: SETTINGS };
    case "insufficient-credits":
      return claude
        ? { title: "Your Anthropic credits have run out", detail: "Add credits in the Claude Console, then try again.", next: "retry", nextLabel: "Try again" }
        : { title: "Your OpenRouter credits have run out", detail: "Top up at openrouter.ai, then try again.", next: "retry", nextLabel: "Try again" };
    case "rate-limited":
      return { title: `${Svc} is rate-limiting requests`, detail: message || "Wait a few seconds, then try again.", next: "retry", nextLabel: "Try again" };
    case "timeout":
      return { title: "The model took too long to answer", detail: "Nothing was changed. Try again, or pick a faster model.", next: "retry", nextLabel: "Try again" };
    case "network":
      return { title: `Couldn’t reach ${svc}`, detail: "Check your connection, then try again.", next: "retry", nextLabel: "Try again" };
    case "refused":
      return { title: "Claude declined this request", detail: message || "Nothing was changed. Rephrase it, or pick another model.", next: "model", nextLabel: "Choose a model" };
    case "provider-error":
    case "bad-response":
      return { title: "The model stopped with an error", detail: message || "Nothing was changed. Try again.", next: "retry", nextLabel: "Try again" };
    case "too-long":
      return { title: "That’s too long for this model", detail: "Select less text, or pick a model with a larger context.", next: "model", nextLabel: "Choose a model" };
    case "empty":
      return { title: "Nothing to work with", detail: message || "Type an instruction first.", next: null };
    case "no-samples":
      return { title: "Not enough sent mail yet", detail: message || "Write your style notes yourself, or try again once more of your sent mail has synced.", next: null };
    case "no-results":
      return { title: "No mail matched", detail: message || "Try other words, a name or a subject.", next: null };
    case "not-found":
      return { title: "This conversation is gone", detail: "It may have been moved or deleted.", next: null };
    case "forbidden":
    case "bad-request":
      return { title: `${Svc} refused the request`, detail: message || "Try another model.", next: "model", nextLabel: "Choose a model" };
    default:
      return { title: "Something went wrong", detail: message || code, next: "retry", nextLabel: "Try again" };
  }
}
