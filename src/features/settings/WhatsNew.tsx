// Settings → What's New: every release in CHANGELOG.md that this build contains, newest first
// (an "Unreleased" section or a version newer than the build is left out). The version you are on
// is marked "You're on this version"; it and anything newer start open, older ones fold. A find
// box filters the bullets. Text is rendered from parsed runs, never as HTML.

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { inTauri } from "../../lib/api";
import { useSettings } from "./store";
import { Group, Row, SaveNote, Toggle, useSettingWriter } from "./ui";
import { markVersionSeen, sameVersion } from "./updateNote";
import { releases, shippedReleases, type Bullet, type Inline, type Release } from "./changelog";

/** Versions listed before "Show older versions". */
const PAGE = 8;

async function openExternal(url: string) {
  if (!/^https?:/i.test(url)) return;
  if (inTauri) {
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    await openUrl(url).catch(() => {});
  } else window.open(url, "_blank", "noopener,noreferrer");
}

export function Runs({ inl }: { inl: Inline[] }): ReactNode {
  return inl.map((x, i) => {
    switch (x.k) {
      case "text":
        return x.text;
      case "code":
        return <code key={i}>{x.text}</code>;
      case "bold":
        return (
          <strong key={i}>
            <Runs inl={x.children} />
          </strong>
        );
      case "link":
        // A button, not <a href>: no click of any kind (middle, ⌘, drag) can navigate the app's
        // only webview away; it always opens in the browser.
        return (
          <button key={i} type="button" className="wn-link" data-tip={x.href} onClick={() => void openExternal(x.href)}>
            <Runs inl={x.children} />
          </button>
        );
      case "ref":
        return (
          <span key={i} className="wn-ref" data-tip={`Pull request ${x.text}`}>
            {x.text}
          </span>
        );
    }
  });
}

export function Bullets({ items }: { items: Bullet[] }) {
  // Notes (paragraphs) sit between runs of bullets, in file order.
  const blocks: Bullet[][] = [];
  for (const b of items) {
    const run = blocks[blocks.length - 1];
    if (!b.para && run && !run[0].para) run.push(b);
    else blocks.push([b]);
  }
  return blocks.map((run, k) =>
    run[0].para ? (
      <p key={k} className="wn-note">
        <Runs inl={run[0].inl} />
      </p>
    ) : (
      <ul key={k} className="wn-list">
        {run.map((b, i) => (
          <li key={i}>
            <Runs inl={b.inl} />
            {b.children.length > 0 && <Bullets items={b.children} />}
          </li>
        ))}
      </ul>
    ),
  );
}

/** The release with only the bullets that match `q` (null when none do). */
function filtered(r: Release, q: string): Release | null {
  if (!q) return r;
  const hit = (b: Bullet) => b.plain.toLowerCase().includes(q);
  const titleHit = r.title.toLowerCase().includes(q);
  const groups = r.groups.map((g) => ({ ...g, items: g.items.filter(hit) })).filter((g) => g.items.length > 0);
  if (titleHit) return r;
  return groups.length ? { ...r, intro: [], groups } : null;
}

export function WhatsNew() {
  const { values } = useSettings();
  const w = useSettingWriter();
  const all = useMemo(() => shippedReleases(releases(), __APP_VERSION__), []);
  const currentIdx = all.findIndex((r) => sameVersion(r.version, __APP_VERSION__));
  // Open at first: this version and anything newer (or the newest, when this build isn't listed).
  const [open, setOpen] = useState<Set<number>>(() => new Set(Array.from({ length: Math.max(currentIdx, 0) + 1 }, (_, i) => i)));
  const [more, setMore] = useState(false);
  const [q, setQ] = useState("");
  const query = q.trim().toLowerCase();

  // Seeing the page is seeing what's new: no toast for this version later.
  useEffect(() => markVersionSeen(), []);

  const shown = all.map((r, i) => ({ r: filtered(r, query), i })).filter((x): x is { r: Release; i: number } => x.r !== null);
  const limit = query || more ? shown.length : Math.max(PAGE, currentIdx + 1);
  const visible = shown.slice(0, limit);
  const hidden = shown.length - visible.length;
  const toggle = (i: number) =>
    setOpen((s) => {
      const n = new Set(s);
      if (n.has(i)) n.delete(i);
      else n.add(i);
      return n;
    });

  return (
    <div className="wn">
      <Group title="After an update" id="set-whatsnew" aside={<SaveNote state={w.state} />}>
        <Row title="Show what’s new after updates" help="The first launch of a new version shows a quiet “Updated to …” note with a link here. Once per version.">
          <Toggle label="Show what’s new after updates" checked={values["app.showWhatsNew"]} onChange={(v) => void w.write("app.showWhatsNew", v)} />
        </Row>
      </Group>
      <div className="set-keys-bar wn-bar">
        <input className="set-field set-keys-search" placeholder="Find a change" aria-label="Find a change" value={q} onChange={(e) => setQ(e.target.value)} spellCheck={false} />
        <span className="set-spacer" />
        <span className="set-help wn-count">
          {all.length} {all.length === 1 ? "version" : "versions"}
        </span>
      </div>
      {all.length === 0 && <p className="set-help">No changelog in this build.</p>}
      {all.length > 0 && shown.length === 0 && (
        <div className="set-empty">
          <p>No change matches “{q.trim()}”.</p>
          <button className="set-btn set-btn--quiet" onClick={() => setQ("")}>
            Clear search
          </button>
        </div>
      )}
      <ol className="wn-releases">
        {visible.map(({ r, i }) => {
          const current = i === currentIdx;
          const isOpen = !!query || open.has(i);
          return (
            <li key={i} className={`wn-rel${current ? " is-current" : ""}${isOpen ? " is-open" : ""}`} data-version={r.version ?? r.title}>
              <button className="wn-head" aria-expanded={isOpen} onClick={() => toggle(i)} disabled={!!query}>
                <span className="wn-chev" aria-hidden="true">
                  ›
                </span>
                <span className="wn-version">{r.title}</span>
                {r.date && <span className="wn-date">{r.date}</span>}
                {current && <span className="set-pill set-pill--accent wn-here">You’re on this version</span>}
              </button>
              {isOpen && (
                <div className="wn-body">
                  {r.intro.map((p, k) => (
                    <p key={k} className="wn-intro">
                      <Runs inl={p} />
                    </p>
                  ))}
                  {r.groups.map((g, k) => (
                    <section key={k} className="wn-group">
                      {g.title && <h4>{g.title}</h4>}
                      <Bullets items={g.items} />
                    </section>
                  ))}
                </div>
              )}
            </li>
          );
        })}
      </ol>
      {hidden > 0 && (
        <button className="set-btn set-btn--quiet set-add" onClick={() => setMore(true)}>
          Show {hidden} older {hidden === 1 ? "version" : "versions"}
        </button>
      )}
    </div>
  );
}
