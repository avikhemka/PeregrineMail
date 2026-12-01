// ai:error / command error codes → a calm sentence and the one next step
// (docs/m1-design.md "AI", Errors).

export type AiNext = "settings" | "model" | "retry" | null;

export interface AiErrorView {
  title: string;
  detail: string;
  next: AiNext;
  /** Button label for `next`. */
  nextLabel?: string;
}

const SETTINGS = "Open AI settings";

export function describeAiError(code: string, message = ""): AiErrorView | null {
  switch (code) {
    case "cancelled":
      return null;
    case "no-key":
      return { title: "AI isn’t set up", detail: "Add your OpenRouter key to use AI.", next: "settings", nextLabel: SETTINGS };
    case "invalid-key":
      return { title: "OpenRouter didn’t accept your key", detail: "It may have been revoked or mistyped. Paste a fresh key in AI settings.", next: "settings", nextLabel: SETTINGS };
    case "no-model":
      return { title: "Pick a default model first", detail: "Choose which OpenRouter model writes for you.", next: "model", nextLabel: "Choose a model" };
    case "model-unavailable":
      return { title: "That model isn’t available right now", detail: "OpenRouter couldn’t route to it. Pick another model.", next: "model", nextLabel: "Choose a model" };
    case "ai-disabled":
      return { title: "AI is off for this account", detail: "Turn it on for this account in AI settings.", next: "settings", nextLabel: SETTINGS };
    case "insufficient-credits":
      return { title: "Your OpenRouter credits have run out", detail: "Top up at openrouter.ai, then try again.", next: "retry", nextLabel: "Try again" };
    case "rate-limited":
      return { title: "OpenRouter is rate-limiting requests", detail: "Wait a few seconds, then try again.", next: "retry", nextLabel: "Try again" };
    case "timeout":
      return { title: "The model took too long to answer", detail: "Nothing was changed. Try again, or pick a faster model.", next: "retry", nextLabel: "Try again" };
    case "network":
      return { title: "Couldn’t reach OpenRouter", detail: "Check your connection, then try again.", next: "retry", nextLabel: "Try again" };
    case "provider-error":
    case "bad-response":
      return { title: "The model stopped with an error", detail: message || "Nothing was changed. Try again.", next: "retry", nextLabel: "Try again" };
    case "too-long":
      return { title: "That’s too long for this model", detail: "Select less text, or pick a model with a larger context.", next: "model", nextLabel: "Choose a model" };
    case "empty":
      return { title: "Nothing to work with", detail: message || "Type an instruction first.", next: null };
    case "no-results":
      return { title: "No mail matched", detail: message || "Try other words, a name or a subject.", next: null };
    case "not-found":
      return { title: "This conversation is gone", detail: "It may have been moved or deleted.", next: null };
    case "forbidden":
    case "bad-request":
      return { title: "OpenRouter refused the request", detail: message || "Try another model.", next: "model", nextLabel: "Choose a model" };
    default:
      return { title: "Something went wrong", detail: message || code, next: "retry", nextLabel: "Try again" };
  }
}
