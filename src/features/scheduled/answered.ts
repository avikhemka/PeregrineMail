// When the late-send prompt (SND-5) was last answered. ⌘↵ is its Send now and also Scheduled's
// Send now and the composer's Send: a second press right after the prompt closed (a double press,
// a key on its way) must not send the cursor row in Scheduled or a half-written draft.

/** ⌘↵ elsewhere rests this long after the prompt was answered. */
export const LATE_ANSWER_REST_MS = 700;

let answeredAt = -Infinity;

export function noteLateAnswer(): void {
  answeredAt = performance.now();
}

/** True while ⌘↵ should still be taken as part of answering the prompt. `at`: when the key was
 *  pressed (performance.now() clock); a press made before or just after the answer counts even
 *  when a busy main thread handles it later. */
export function justAnsweredLate(at: number = performance.now()): boolean {
  return at - answeredAt < LATE_ANSWER_REST_MS;
}
