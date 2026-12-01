// Relative time for list rows and message headers. Pure; `now` is injectable.
//
// Rules (chosen so a row's label doesn't go stale within a day, which means
// no ticking timers are needed — only a rollover at midnight):
//   < 1 min ago            "now"
//   today                  "9:41 AM"   (locale clock time)
//   yesterday              "Yesterday"
//   2..6 days ago          "Tue"
//   this calendar year     "Mar 4"
//   older                  "Mar 4, 2023"
//   future beyond 1 min    date as above (clock skew safety)

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(locale: string | undefined, opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = `${locale ?? ""}|${JSON.stringify(opts)}`;
  let f = fmtCache.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat(locale, opts);
    fmtCache.set(key, f);
  }
  return f;
}

/** Local midnight `daysAgo` days before `now` (DST-safe). */
export function startOfDay(now: Date, daysAgo = 0): number {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo).getTime();
}

export function formatRelative(tsSec: number, now: Date = new Date(), locale?: string): string {
  const t = tsSec * 1000;
  const diff = now.getTime() - t;
  if (diff > -60_000 && diff < 60_000) return "now";
  const d = new Date(t);
  const today = startOfDay(now);
  if (diff > 0) {
    if (t >= today) return fmt(locale, { hour: "numeric", minute: "2-digit" }).format(d);
    if (t >= startOfDay(now, 1)) return "Yesterday";
    if (t >= startOfDay(now, 6)) return fmt(locale, { weekday: "short" }).format(d);
  }
  if (d.getFullYear() === now.getFullYear()) {
    return fmt(locale, { month: "short", day: "numeric" }).format(d);
  }
  return fmt(locale, { month: "short", day: "numeric", year: "numeric" }).format(d);
}

/** Full timestamp for message headers and tooltips. */
export function formatFull(tsSec: number, locale?: string): string {
  return fmt(locale, {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(tsSec * 1000));
}

/** Milliseconds until the next local midnight (for the one day-rollover re-render). */
export function msUntilMidnight(now: Date = new Date()): number {
  return startOfDay(now, -1) - now.getTime();
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}
