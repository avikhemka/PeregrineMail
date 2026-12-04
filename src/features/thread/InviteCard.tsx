// READ-7: read-only calendar invitation card, shown above a message body. There are no RSVP
// controls; the only action is opening the video link (https, known meeting hosts, chosen in
// Rust) in the browser.

import type { InviteView } from "../../lib/api";
import { badgeOf, formatWhen, guestSummary, linkHost, personLabel, statusWord, type FormatOpts } from "./invite";

type P = { size?: number };
const svg = (size: number, children: React.ReactNode) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {children}
  </svg>
);
const IconRepeat = ({ size = 13 }: P) => svg(size, <><path d="M3 7V6a2 2 0 0 1 2-2h7l-2-2M13 9v1a2 2 0 0 1-2 2H4l2 2" /></>);
const IconPin = ({ size = 13 }: P) => svg(size, <><path d="M8 14s4.5-4.2 4.5-7.5a4.5 4.5 0 0 0-9 0C3.5 9.8 8 14 8 14z" /><circle cx="8" cy="6.5" r="1.6" /></>);
const IconVideo = ({ size = 13 }: P) => svg(size, <><rect x="1.5" y="4" width="9" height="8" rx="1.5" /><path d="m10.5 7 4-2.5v7l-4-2.5" /></>);
const IconPerson = ({ size = 13 }: P) => svg(size, <><circle cx="8" cy="5.5" r="2.5" /><path d="M3 14c.6-2.6 2.6-4 5-4s4.4 1.4 5 4" /></>);

export function InviteCard({ inv, onOpenLink, fmt }: { inv: InviteView; onOpenLink: (url: string) => void; fmt?: FormatOpts }) {
  const when = formatWhen(inv, fmt);
  const badge = badgeOf(inv);
  const org = inv.organizer;
  const more = inv.attendeeTotal - inv.attendees.length;
  return (
    <section className={`invite${inv.cancelled ? " invite--cancelled" : ""}`} aria-label="Calendar invitation">
      <div className="invite-tile" aria-hidden="true">
        <span className="invite-tile-month">{when?.tile.month ?? "—"}</span>
        <span className="invite-tile-day">{when?.tile.day ?? "?"}</span>
      </div>
      <div className="invite-main">
        <div className="invite-top">
          <span className={`invite-badge invite-badge--${badge.tone}`}>{badge.text}</span>
          <h3 className="invite-title selectable">{inv.summary || "(untitled event)"}</h3>
        </div>
        {when && (
          <p className="invite-when selectable">
            <span>{when.day}</span>
            {when.time && <span className="invite-time">{when.time}</span>}
            {when.source && <span className="invite-src" data-tip="In the invitation’s time zone">{when.source}</span>}
          </p>
        )}
        {inv.recurrence && (
          <p className="invite-row">
            <IconRepeat />
            <span>{inv.recurrence}</span>
          </p>
        )}
        {inv.location && (
          <p className="invite-row selectable">
            <IconPin />
            <span className="invite-loc">{inv.location}</span>
          </p>
        )}
        {inv.videoUrl && (
          <p className="invite-row">
            <IconVideo />
            <button
              className="invite-join"
              data-tip={`Open ${inv.videoUrl} in your browser`}
              onClick={() => onOpenLink(inv.videoUrl!)}
            >
              Join on {linkHost(inv.videoUrl) || "the web"}
            </button>
          </p>
        )}
        {org && (
          <p className="invite-row selectable">
            <IconPerson />
            <span>
              Organized by {personLabel(org)}
              {org.name && org.email && <span className="invite-addr"> {org.email}</span>}
            </span>
          </p>
        )}
        {inv.attendeeTotal > 0 && (
          <details className="invite-guests">
            <summary data-tip="Show the guest list">{guestSummary(inv)}</summary>
            <ul>
              {inv.attendees.map((a, i) => (
                <li key={`${a.email ?? ""}-${i}`} className="selectable">
                  <span className="invite-guest-name">{personLabel(a)}</span>
                  {a.name && a.email && <span className="invite-addr">{a.email}</span>}
                  {a.role === "opt-participant" && <span className="invite-addr">optional</span>}
                  <span className={`invite-guest-status invite-guest-status--${a.status ?? "needs-action"}`}>{statusWord(a.status)}</span>
                </li>
              ))}
              {more > 0 && <li className="invite-more">and {more} more</li>}
            </ul>
          </details>
        )}
        <p className="invite-note">Shown from the invitation. Reply from your calendar.</p>
      </div>
    </section>
  );
}
