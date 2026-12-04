// Browser-mock fixture for ⌘F (src/lib/mock.ts `?findthread=1`): a long, read conversation on
// top of the first account's Inbox. Only the newest message opens; the rest are collapsed (most
// behind the "N earlier messages" divider). "kestrel" is in collapsed messages only (one split
// across an inline tag), in the newest message's folded quoted text, and in a preheader the
// mail hides (never counted; another copy in the newest message, hidden by a class rule, isn't
// either); "creme" / "cafe" find accented text, "बैठक" Devanagari, "track your pallet" text
// under `mso-hide:all` (shown everywhere but Outlook). The e2e
// suite (reading-and-misc) and the UI bench (ui.find_*) open it.

export interface FindFixtureMessage {
  from: "them" | "me";
  html: string;
}

const FILLER = [
  "We moved the delivery window to Thursday afternoon so the crew can finish the loading dock first.",
  "The insurance certificate came through this morning; I have filed it with the other paperwork.",
  "Can you check whether the second invoice includes the freight surcharge we agreed to drop?",
  "Our accountant wants the signed copy before the end of the month, ideally by the 24th.",
  "I spoke with the landlord and the parking spaces are ours from the first of next month.",
  "Please send the updated floor plan when it is ready; the electrician needs it for the quote.",
  "The samples arrived in good condition, although two of the boxes were stacked the wrong way up.",
  "Let us keep the weekly call at nine, and move it only if the auditors need the slot.",
];

const para = (i: number, n = 3) => Array.from({ length: n }, (_, k) => `<p>${FILLER[(i * 3 + k) % FILLER.length]}</p>`).join("");

/** Index of each special message (tests rely on these). */
export const FIND_FIXTURE_SPECIAL = { kestrelFirst: 0, accents: 3, kestrelSecond: 6, devanagari: 10, kestrelSplit: 12, preheader: 15 } as const;
export const FIND_FIXTURE_COUNT = 24;

export const FIND_FIXTURE: { subject: string; sender: { name: string; email: string }; messages: FindFixtureMessage[] } = {
  subject: "Warehouse move: kestrel nest on the roof",
  sender: { name: "Priya Iyer", email: "priya@harbour-logistics.example" },
  messages: Array.from({ length: FIND_FIXTURE_COUNT }, (_, i): FindFixtureMessage => {
    const from = i % 2 ? "me" : "them";
    let html = `<div dir="ltr"><p>Hi,</p>${para(i)}`;
    if (i === FIND_FIXTURE_SPECIAL.kestrelFirst) html += "<p>The roofer found a Kestrel nest above the loading bay; we cannot start until it is moved.</p>";
    if (i === FIND_FIXTURE_SPECIAL.accents) html += "<p>Lunch after the walkthrough: crème brûlée at the Café on the corner.</p>";
    if (i === FIND_FIXTURE_SPECIAL.kestrelSecond) html += "<p>The wildlife officer will relocate the kestrel on Friday.</p>";
    if (i === FIND_FIXTURE_SPECIAL.devanagari) html += "<p>नमस्ते, भोलि बिहान बैठक छ। कृपया समयमै आउनुहोला।</p>";
    if (i === FIND_FIXTURE_SPECIAL.kestrelSplit) html += "<p>Photos of the <b>Kes</b>trel box are in the shared folder.</p>";
    if (i === FIND_FIXTURE_SPECIAL.preheader) html = `<div style="display:none;max-height:0;overflow:hidden">kestrel preview text</div>${html}`;
    if (i === FIND_FIXTURE_COUNT - 1) {
      // Hidden by the mail's own stylesheet (a mobile-only copy, never counted), and an
      // Outlook-only `mso-hide` that every other renderer shows (counted).
      html +=
        `<style>.mobile-dup{display:none}</style><div class="mobile-dup">Mobile copy: kestrel update</div>` +
        `<div style="mso-hide:all"><p>Track your pallet online.</p></div>`;
    }
    html += `<p>${from === "me" ? "Sam" : "Priya"}</p></div>`;
    if (i === FIND_FIXTURE_COUNT - 1) {
      html +=
        `<div class="pg-quoted"><div>On Tue, Priya Iyer &lt;priya@harbour-logistics.example&gt; wrote:</div>` +
        `<blockquote><p>Good news: the kestrel has moved to the new box by the gate.</p>${para(i + 1, 2)}</blockquote></div>`;
    }
    return { from, html };
  }),
};
