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
  /** The bar's session counter; minutes only once there is one ("14 cleared", "47 cleared · 12 min"). */
  counter: (cleared: number, mins: number) => (mins >= 1 ? `${n(cleared)} cleared · ${n(mins)} min` : `${n(cleared)} cleared`),
  plainSectionTip: (order: "newest" | "oldest") => (order === "newest" ? "Grouped by when it arrived. Newest first." : "Grouped by when it arrived. Oldest first."),
  paceClear: (mins: number) => `~${Math.max(1, Math.floor(mins))} min to clear`,
  paceHour: (perHour: number) => `~${n(perHour)} an hour`,

  // Message slot
  nobodyWaiting: "Nobody is waiting on you.",
  nextSection: (label: string, left: number) => `Next: ${label} · ${n(left)}`,
  sectionHandled: (label: string, total: number) => (total === 1 ? `${label}: handled.` : `${label}: all ${n(total)} handled.`),
  monthCleared: (month: string, total: number) => `${month}: cleared. ${n(total)} ${total === 1 ? "conversation" : "conversations"}.`,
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
  stillLeft: (k: number) => `${n(k)} left.`,
  goLeft: (k: number) => (k === 1 ? "Go to the one left" : `Go through the ${n(k)} left`),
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
  /** Esc after 5+ decisions: what was decided, the reward (time from a minute up, else clicks),
   *  and what is left; with no reward to name, the view's count going down. */
  escToast: (decided: number, reward: string | null, from: number, left: number) =>
    reward ? `${n(decided)} decided · ${reward} · ${n(left)} left` : `${n(decided)} decided · ${n(from)} → ${n(left)} left`,
  peopleAnswered: (k: number) => (k === 1 ? "1 person no longer waiting on you" : `${n(k)} people no longer waiting on you`),
  weekSoFar: (saved: string) => `${saved} bought back this week`,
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
  needYou: (k: number) => (k === 1 ? "1 needs you" : `${n(k)} need you`),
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

/** The reward for some decisions, at the scale it reads well (§7): time bought back from a
 *  minute up; under a minute, the clicks you didn't make (honest and larger); null when the
 *  baseline counts neither. */
export function reward(sv: { secs: number; clicks: number } | null): string | null {
  if (!sv) return null;
  if (sv.secs >= 60) return copy.boughtBack(sv.secs);
  if (sv.clicks > 0) return copy.clicksSaved(sv.clicks);
  return null;
}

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

// ── Insights (docs/insights.md §8): the same rules (numbers first, no "!", no emoji, no praise).
const pl = (k: number, one: string, many = `${one}s`) => `${n(k)} ${k === 1 ? one : many}`;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** "Tue 3 Dec" for a 'YYYY-MM-DD' day. */
export function weekdayDay(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  return `${WEEKDAYS[new Date(y, m - 1, d).getDay()]} ${d} ${MONTHS[m - 1]}`;
}

/** "Mar 2025" for a 'YYYY-MM-DD' day. */
export function monthYear(day: string): string {
  const [y, m] = day.split("-").map(Number);
  return `${MONTHS[m - 1]} ${y}`;
}

/** "2 Dec 2026". */
export function longDay(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  return `${d} ${MONTHS[m - 1]} ${y}`;
}

/** An hour of the day as "10 am" / "3 pm" / "12 pm" / "12 am". */
export function hourName(h: number): string {
  const x = ((h % 24) + 24) % 24;
  const t = x % 12 === 0 ? 12 : x % 12;
  return `${t} ${x < 12 ? "am" : "pm"}`;
}

/** A typical reply time, always approximate (the median is interpolated inside a bucket) and
 *  rounded down (docs/insights.md §0.2): to 5 minutes under an hour, to the hour under a day,
 *  else to half a day. */
export function replyTime(secs: number): string {
  const min = secs / 60;
  if (min < 60) return `~${Math.max(5, Math.floor(min / 5) * 5)} min`;
  const h = secs / 3600;
  if (h < 24) return `~${Math.max(1, Math.floor(h))} h`;
  const half = Math.max(1, Math.floor((h / 24) * 2) / 2);
  return `~${half % 1 ? half.toFixed(1) : half} ${half === 1 ? "day" : "days"}`;
}

export const insights = {
  title: "Insights",
  since: (day: string) => `Since ${longDay(day)} · Everything here is counted on this Mac`,
  sinceNoStart: "Everything here is counted on this Mac",
  reading: (month: string) => `Reading your mail history, back to ${month}`,
  recap: (handled: number, saved: string | null, from: number | null, to: number | null) =>
    [`${n(handled)} handled`, saved ? `${saved} back` : null, from !== null && to !== null ? `Inbox ${n(from)} → ${n(to)}` : null].filter(Boolean).join(" · "),
  counting: "Counting…",
  footer: "Counted on this Mac from your mail and what you do in Peregrine. Nothing is sent anywhere unless you ask for an AI write-up, and then only the numbers shown.",
  levelOff: "Progress counting is off. Turn it on in Settings › Reading.",
  ranges: { week: "7 days", month: "30 days", year: "12 months", all: "All" } as Record<string, string>,

  // Card 1
  timeLabel: "Time bought back",
  boughtBack: "bought back",
  decisionsMain: (k: number) => pl(k, "decision"),
  clicksDecisions: (clicks: number | null, decisions: number) => (clicks === null ? pl(decisions, "decision") : `${n(clicks)} clicks you didn’t make · ${pl(decisions, "decision")}`),
  keyShare: (pct: number) => `${Math.round(pct)}% from the keyboard`,
  months: (thisMonth: string, lastMonth: string) => `This month ${thisMonth} · last month ${lastMonth}`,
  workingDays: (k: number) => (k === 1 ? "About 1 working day" : `About ${n(k)} working days`),
  inboxEquivalence: (day: string, inbox: number) => `Since ${day} you’ve made more decisions than your inbox held that day (${n(inbox)}).`,
  tip: (verb: string, k: number) => `You ${verb.replace("{n}", pl(k, "conversation"))} with the mouse.`,
  tipKey: "does it from the keyboard.",
  tipGotIt: "Got it",
  emptyTime: "Nothing to count yet.",
  emptyTimeBody: "Decide a few conversations from the keyboard: E, H, T. Peregrine counts the clicks and seconds you didn’t spend.",
  copyImage: "Copy image",
  copiedImage: "Copied an image of your time bought back",
  copiedText: "Copied",
  shareFoot: "Estimated against a mouse-driven web mail client · counted on this Mac",

  // Card 2
  yearLabel: "Your year",
  handledYear: (k: number, active: number) => `${n(k)} handled in the last year · active on ${pl(active, "day")}`,
  mailYear: (recv: number, sent: number) => `${n(recv)} received and ${n(sent)} sent in the last year`,
  activeOf: (k: number, of: number) => `Active ${k} of the last ${of} days`,
  caughtUpOf: (k: number, of: number) => `Caught up ${k} of the last ${of}`,
  zeroDays: (k: number) => (k === 1 ? "Inbox zero on 1 day" : `Inbox zero on ${n(k)} days`),
  beforePeregrine: "Before counting began",
  notRead: "Not read yet",
  readHandled: (day: string, decided: number, replied: number, focusMin: number, caughtUp: boolean) =>
    [weekdayDay(day), `${n(decided)} decided`, `${n(replied)} replied`, focusMin > 0 ? `Focus ${n(focusMin)} min` : null, caughtUp ? "caught up" : null].filter(Boolean).join(" · "),
  readMail: (day: string, recv: number, sent: number) => `${weekdayDay(day)} · ${n(recv)} received · ${n(sent)} sent`,
  readBefore: (day: string) => `${weekdayDay(day)} · before counting began`,
  readNotRead: (day: string) => `${weekdayDay(day)} · not read yet`,
  emptyYear: "Each day you use Peregrine fills a square.",
  less: "Less",
  more: "More",
  legendZero: "inbox zero",
  legendCaught: "caught up",
  modeHandled: "Handled",
  modeMail: "Mail",

  // Card 3
  inboxLabel: "Your inbox, going down",
  inboxZeroLabel: "Inbox zero days",
  sinceDay: (day: string) => `since ${shortDay(day)}`,
  lowest: (k: number, day: string) => `lowest ${n(k)} · ${shortDay(day)}`,
  inOut: (arrive: number, people: number, decided: number) => `${n(arrive)} arrive a day (${n(people)} from people) · ${n(decided)} decided a day`,
  ahead: "You’re ahead of your mail.",
  waiting: (k: number) => (k === 1 ? "1 person is waiting on you." : `${n(k)} people are waiting on you.`),
  nobodyWaiting: "Nobody is waiting on you.",
  startFocus: "Start Focus",
  backlogGone: (day: string) => `Backlog gone · ${shortDay(day)}`,
  zeroDaysMain: (k: number) => pl(k, "day"),
  sampledOnly: "Your inbox count is sampled while Peregrine is open. The line starts tomorrow.",
  sampledOnlyZero: "Your inbox count is sampled while Peregrine is open. Days at zero show here from tomorrow.",

  // Card 4
  repliesLabel: "Replies",
  typicalReply: "typical reply",
  withinDay: (pct: number) => `${Math.round(pct)}% within a day`,
  beforeAfter: (day: string, before: string, after: string) => `Before ${day} ${before} · last 4 weeks ${after}`,
  emptyReplies: "Reply times appear after you’ve answered a few people.",
  wordsWritten: (k: number) => `${n(k)} words`,
  wordsTail: "written in Peregrine",
  pages: (k: number) => `about ${pl(k, "page")}`,
  books: (k: number) => `about ${pl(k, "book")}`,
  emptyWords: "Every word you send from Peregrine counts here.",

  // Card 5
  doneLabel: "Done for you",
  chips: (sent: number, words: number) => `${n(sent)} ${sent === 1 ? "reply" : "replies"} started from a chip · ${n(words)} of its words you kept`,
  caught: (total: number, parts: string[]) => `Peregrine caught ${n(total)} ${total === 1 ? "thing" : "things"} before ${total === 1 ? "it" : "they"} went out${parts.length ? `: ${parts.join(", ")}` : ""}.`,
  flagged: (k: number) => `It flagged ${n(k)} new ${k === 1 ? "promise" : "promises"} in what you sent.`,
  caughtFact: (k: number) => `${n(k)} ${k === 1 ? "fact" : "facts"} corrected to match the thread`,
  caughtUnsupported: (k: number) => `${n(k)} ${k === 1 ? "detail" : "details"} that weren’t in the thread`,
  caughtPromise: (k: number) => `${n(k)} new ${k === 1 ? "promise" : "promises"} flagged`,
  caughtStyle: (k: number) => `${n(k)} phrasing ${k === 1 ? "fix" : "fixes"}`,
  summaries: (k: number, msgs: number) => `${n(k)} ${k === 1 ? "summary" : "summaries"} shown, covering ${pl(msgs, "message")}`,

  // Card 6
  profileLabel: "Your mail, and how you handle it",
  recvSend: (recv: number, sent: number) => `You receive about ${n(recv)} messages a day and send ${n(sent)}.`,
  senders: (k: number, pct: number) => `${n(k)} ${k === 1 ? "sender brings" : "senders bring"} ${Math.round(pct)}% of it.`,
  attachments: (pct: number) => `${Math.round(pct)}% comes with attachments.`,
  writeHour: (h: number) => `You write most between ${hourName(h)} and ${hourName(h + 1)}.`,
  howYouHandle: "How you handle it",
  soFar: "So far",
  chapter: (k: number, day: string) => `Chapter ${k} · ${monthYear(day)}`,
  nextChapter: (k: number) => `Next chapter at ${n(k)} decisions`,
  emptyProfile: "Your profile needs two weeks of mail.",
  emptyTraits: (k: number) => `How you handle mail appears after 300 decisions (you’re at ${n(k)}).`,
  whoFills: "Who fills your inbox",
  whoYouWrite: "Who you write to",
  person: "person",
  automated: "automated",
  replied: (k: number, median: string | null) => `${pl(k, "reply", "replies")}${median ? ` · usually within ${median}` : ""}`,
  capped: "From your most recent 60,000 messages",
  makeSplit: "Make a split",
  aiButton: "Write it up with AI…",
  aiWhat: "What gets sent",
  aiBy: (model: string, day: string) => `Written by ${model} from these numbers · ${shortDay(day)}`,
  aiRemove: "Remove",
  aiSend: "Send",
  aiCancel: "Cancel",
  aiCost: (provider: string, cost: string) => `To ${provider}. Estimated cost ${cost}.`,
  aiRejected: "The write-up used a number that isn’t yours, so it wasn’t kept.",
  aiFailed: "The write-up didn’t come back. Nothing was changed.",

  // Card 7
  recordsLabel: "Records",
  recMostHandled: "Most handled in a day",
  recLongestFocus: "Longest day in Focus",
  recBestRun: "Best run",
  recLowestInbox: "Lowest inbox",
  recFirstZero: "First inbox zero",
  recBacklogGone: "Backlog gone",
  recFastestWeek: "Fastest reply week",
  weekOf: (day: string) => `week of ${day}`,
  recMilestone: (k: number) => `${n(k)}${k % 100 === 11 || k % 100 === 12 || k % 100 === 13 ? "th" : (["th", "st", "nd", "rd"][k % 10] ?? "th")} decision`,
  next: (k: number, left: number) => `Next: ${n(k)} decisions · ${n(left)} to go`,
  newMark: "new",
  days: (k: number) => pl(k, "day"),
  minutes: (k: number) => `${n(k)} min`,

  // How we count (per card)
  howYear: "Decisions and replies per day, counted on this Mac. Mail is what you received and sent. Shades are quartiles of your own active days.",
  howInbox: "Your unified inbox, sampled at most once a minute while Peregrine runs. Backlog = last received more than 7 days ago. Waiting on you uses the same rule as Focus.",
  howReplies: "A reply is your message answering a person’s message in the same conversation. Follow-ups and replies to automated mail aren’t counted. Times are grouped into ranges, so the typical time is approximate. “Before” is the 90 days before Peregrine started counting on this Mac (it counts replies sent from any app). Words are your own part of what you sent from Peregrine; 250 words to a page, 90,000 to a book.",
  howDone: "Counted when a reply is actually sent. Kept words are the chip’s words still in what you sent. Caught means the checker’s change was still there when you sent; a rewrite counts only when what you sent is closer to it than to the draft. Flagged promises are counted apart: they went out as written. Not counted as time bought back: writing and reading time have no honest local measure.",
  howProfile: [
    "Messages a day: what arrived over the last 90 days, divided by the days with mail, from 14 days of mail. Card 3 uses the same rule over its range.",
    "Senders: the fewest senders that bring half of what you received in 90 days (at most 20), shown from 30%.",
    "Attachments: the share of received messages with a file, shown from 40%.",
    "Writing hour: the hour you send most in, from 30 sent messages.",
    "How you handle it: from 300 decisions in the last 90 days, the three strongest of your own numbers.",
    "Computed from your mail on this Mac. Names are shown here only and are never saved.",
  ],
  howRecords: "Your own bests since Peregrine started counting. Reply weeks are calendar weeks from then. They don’t reset.",
  allInsights: "All insights",
  openInsights: "Open Insights",
};
