// Every delight string (docs/delight-and-focus.md §13): numbers first, plain second person,
// short; no exclamation marks, no emoji, no praise; estimates say "~". Tests assert these.

const n = (x: number) => Math.max(0, Math.floor(x)).toLocaleString("en-US");

/** "~3 min", "~1 h 40 min", "under a minute" (rounded down). */
export function duration(secs: number): string {
  const min = Math.floor(secs / 60);
  if (min < 1) return "under a minute";
  if (min < 60) return `~${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `~${h} h ${m} min` : `~${h} h`;
}

export const copy = {
  // Focus bar
  sectionLeft: (label: string, left: number) => `${label} · ${n(left)} left`,
  sectionTip: (id: string, label: string, monthFull: string | null): string => {
    if (id === "needs") return "A person wrote to you and is waiting on your answer (last 14 days). Longest wait first.";
    if (id === "today") return "Arrived today. People first, then automated mail grouped by sender.";
    if (id === "week") return "Arrived in the last 7 days. People first, then automated mail grouped by sender.";
    if (id === "back") return "Came back from Think later, earliest first.";
    if (id === "pile") return "Still on the Think later pile, oldest first.";
    return `Older mail from ${monthFull ?? label}. Still waiting on you first, then people, then automated mail grouped by sender.`;
  },
  smartTip: "What needs you first, then today’s and this week’s mail, then the backlog month by month.",
  partialTip: "Sender details aren’t available for this label, so Smart is sorting by date here.",
  railTip: (label: string, left: number, total: number) => `${label}: ${n(left)} left of ${n(total)}`,
  counter: (cleared: number, mins: number) => `${n(cleared)} cleared · ${n(mins)} min`,
  paceClear: (mins: number) => `~${Math.max(1, Math.floor(mins))} min to clear`,
  paceHour: (perHour: number) => `~${n(perHour)} an hour`,

  // Message slot
  nobodyWaiting: "Nobody is waiting on you.",
  nextSection: (label: string, left: number) => `Next: ${label} · ${n(left)}`,
  sectionHandled: (label: string, total: number) => (total === 1 ? `${label}: handled.` : `${label}: all ${n(total)} handled.`),
  monthCleared: (month: string, total: number) => `${month}: cleared. ${n(total)} conversations.`,
  clearBackTo: (day: number, monthShort: string) => `Clear back to ${day} ${monthShort}.`,
  inboxUnder: (x: number) => `Inbox under ${n(x)}.`,
  decidedToday: (x: number) => `${n(x)} decided today.`,
  batchDone: (size: number, label: string) => `All ${n(size)} from ${label} decided.`,

  // Checkpoint and end
  caughtUp: "You’re caught up on this week.",
  keepGoing: (label: string, left: number) => `Keep going: ${label} · ${n(left)}`,
  stopHere: "Stop here",
  goSkipped: (k: number) => `Go through the ${n(k)} you skipped`,
  inboxZero: "Inbox zero.",
  splitClear: (name: string) => `${name}: clear.`,
  pileEmpty: "Think later: empty.",
  allDecided: "All decided.",
  nothingHere: "Nothing to decide here.",
  everythingButSkipped: "That’s everything but the ones you skipped.",
  boughtBack: (secs: number) => `${duration(secs)} bought back`,
  clicksSaved: (c: number) => `${n(c)} clicks you didn’t make`,
  inboxDelta: (from: number, to: number) => `Inbox ${n(from)} → ${n(to)}`,
  lowestSince: (day: string) => `lowest since ${day}`,
  sinceStart: (from: number, fromDay: string, to: number) => `${n(from)} on ${fromDay} → ${n(to)} today`,
  projection: (minsPerDay: number, span: string) => `At this week’s pace: about ${n(minsPerDay)} min a day for ${span}.`,
  backlogGone: (total: number, since: string, saved: string, clicks: number) =>
    `Backlog gone. ${n(total)} conversations since ${since}, one decision at a time. ${saved} and ${n(clicks)} clicks you didn’t spend.`,
  escToast: (decided: number, saved: string | null, left: number) => `${n(decided)} decided${saved ? ` · ${saved} bought back` : ""} · ${n(left)} left`,
  nextTime: (label: string) => `Next time: ${label}.`,

  // Everyday
  milestone: (x: number, since: string | null) => `Inbox under ${n(x)}. ${since ? `Lowest since ${since}.` : "Lowest since you started using Peregrine."}`,
  zeroMorning: "Inbox zero. The rest of the morning is yours.",
  zeroAfternoon: "Inbox zero. The afternoon is yours.",
  zeroEvening: "Inbox zero. That’s the day handled.",
  zeroPile: "Nothing left to think about.",
  todayHandled: (handled: number, saved: string | null) => `Today: ${n(handled)} handled${saved ? ` · ${saved} bought back` : ""}`,
  nextSplit: (name: string, k: number) => `Next: ${name} · ${n(k)}`,

  // Sidebar, chip, week
  todayLine: (handled: number, saved: string | null) => `${n(handled)} handled${saved ? ` · ${saved} back` : ""}`,
  todayTip: "What you got through today. Click for your week.",
  needYou: (k: number) => `${n(k)} need you`,
  newToday: (k: number) => `${n(k)} new today`,
  chipTip: "Start Focus: people waiting on you first",
  weekBought: (saved: string) => `${saved} bought back`,
  caughtUpDays: (k: number) => `Caught up ${k} of the last 7 days`,

  // How we count
  howWeCount:
    "Compared with doing the same thing with the mouse in a typical web mail client, such as Gmail or Outlook on the web: pointing, clicking and waiting for the next screen, using a standard model of how long those take. Only what you did from the keyboard is counted. Thinking and writing time aren’t. It’s an estimate, and it never leaves this Mac.",
  howWeCountShortcuts:
    "Compared with keyboard shortcuts in a typical web mail client: only the wait for the next screen is counted, half a second per decision made from the keyboard. Thinking and writing time aren’t. It’s an estimate, and it never leaves this Mac.",
  measured: (ms: number) => `On this Mac, your next conversation opens in ${Math.round(ms)} ms.`,
};

/** The zero-state line for the local hour (deterministic). */
export function zeroLine(hour: number): string {
  if (hour < 12) return copy.zeroMorning;
  if (hour < 17) return copy.zeroAfternoon;
  return copy.zeroEvening;
}

/** "2 Dec" for a 'YYYY-MM-DD' day. */
export function shortDay(day: string): string {
  const [, m, d] = day.split("-").map(Number);
  return `${d} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][m - 1]}`;
}
