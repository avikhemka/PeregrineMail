// §8.3: the key strip's button for a command gets a 140 ms accent tint when its key acts
// (classList inside requestAnimationFrame, never React state; colour only, so it stays under
// reduced motion).

const acks = new Map<string, ReturnType<typeof setTimeout>>();

export function ackKey(cmd: string): void {
  if (typeof requestAnimationFrame !== "function" || typeof document === "undefined") return;
  requestAnimationFrame(() => {
    const b = document.querySelector<HTMLElement>(`.fx-key[data-command="${cmd}"]`);
    if (!b) return;
    b.classList.add("is-ack");
    clearTimeout(acks.get(cmd));
    acks.set(
      cmd,
      setTimeout(() => b.classList.remove("is-ack"), 140),
    );
  });
}
