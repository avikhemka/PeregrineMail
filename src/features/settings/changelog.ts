// Settings → What's New: CHANGELOG.md, bundled at build time, parsed into releases. Only the
// (lazy) Settings panel imports this, so the changelog text stays out of the startup bundle.
//
// The changelog format (see CHANGELOG.md):
//   ## <version> — <date>
//   ### New | Improved | Fixed | Under the hood   (any title is kept)
//   - a bullet, with `code`, **bold**, [links](https://…) and (#N) PR refs
//     an indented line continues the bullet above; "  - " nests one level.
//   A plain paragraph under a group (after a blank line, or with no bullet above it) is kept
//   in place as a note between the bullets.
// Nothing is rendered as HTML: the parser yields text runs that React escapes.

import changelogText from "../../../CHANGELOG.md?raw";
import { compareVersions, sameVersion } from "./updateNote";

export type Inline =
  | { k: "text"; text: string }
  | { k: "code"; text: string }
  | { k: "bold"; children: Inline[] }
  | { k: "link"; href: string; children: Inline[] }
  | { k: "ref"; text: string };

export interface Bullet {
  inl: Inline[];
  /** Plain text of the bullet and its children (search). */
  plain: string;
  children: Bullet[];
  /** A paragraph between the bullets of a group, not a bullet. */
  para?: true;
}

export interface ChangeGroup {
  title: string;
  items: Bullet[];
}

export interface Release {
  /** The heading as written ("0.2.10", "Unreleased (0.2.11)"). */
  title: string;
  /** The version number in the heading, if any ("0.2.11" for "Unreleased (0.2.11)"). */
  version: string | null;
  date: string | null;
  /** Paragraph lines under the version heading, before its first group. */
  intro: Inline[][];
  groups: ChangeGroup[];
}

const REF = /^\(#\d+(?:\s*,\s*#\d+)*\)/;
const LINK = /^\[([^\]\n]+)\]\(([^()\s]+)\)/;

/** One line of Markdown-ish text → runs. Unclosed markers stay literal text. */
export function parseInline(s: string): Inline[] {
  const out: Inline[] = [];
  let buf = "";
  const flush = () => {
    if (buf) out.push({ k: "text", text: buf });
    buf = "";
  };
  let i = 0;
  while (i < s.length) {
    const rest = s.slice(i);
    if (rest[0] === "`") {
      const end = s.indexOf("`", i + 1);
      if (end > i + 1) {
        flush();
        out.push({ k: "code", text: s.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    } else if (rest.startsWith("**")) {
      const end = s.indexOf("**", i + 2);
      if (end > i + 2) {
        flush();
        out.push({ k: "bold", children: parseInline(s.slice(i + 2, end)) });
        i = end + 2;
        continue;
      }
    } else if (rest[0] === "[") {
      const m = LINK.exec(rest);
      if (m) {
        flush();
        const children = parseInline(m[1]);
        // Only web links become links; anything else (a relative path, javascript:) is its text.
        if (/^https?:\/\//i.test(m[2])) out.push({ k: "link", href: m[2], children });
        else out.push(...children);
        i += m[0].length;
        continue;
      }
    } else if (rest[0] === "(") {
      const m = REF.exec(rest);
      if (m) {
        buf = buf.replace(/\s+$/, "");
        flush();
        out.push({ k: "ref", text: m[0].slice(1, -1).replace(/\s*,\s*/g, ", ") });
        i += m[0].length;
        continue;
      }
    }
    buf += s[i];
    i++;
  }
  flush();
  return out;
}

export function plainText(inl: Inline[]): string {
  return inl.map((x) => (x.k === "bold" || x.k === "link" ? plainText(x.children) : x.text)).join("");
}

/** "## 0.2.10 — 5 Dec 2026", "## Unreleased (0.2.11)", "## [v1.0.0] - 2026-01-02". */
export function parseHeading(text: string): { title: string; version: string | null; date: string | null } {
  const [head, ...rest] = text.trim().split(/\s+[—–-]+\s+/);
  const title = head.replace(/^\[(.*)\]$/, "$1").trim();
  const v = /\bv?(\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.]+)?)\b/.exec(title);
  return { title: title.replace(/^v(?=\d)/, ""), version: v ? v[1] : null, date: rest.join(" — ").trim() || null };
}

/** CHANGELOG.md → releases in file order (the file is newest first). */
export function parseChangelog(md: string): Release[] {
  const out: Release[] = [];
  let rel: Release | null = null;
  let group: ChangeGroup | null = null;
  // The open bullet at each depth (0 = top level), for continuation lines and nesting.
  let open: Bullet[] = [];
  // A blank line since the last text: an unindented line after it starts a new paragraph.
  let blank = false;
  const finishBullet = (b: Bullet) => {
    b.plain = [plainText(b.inl), ...b.children.map((c) => c.plain)].join(" ");
  };
  const closeBullets = () => {
    for (let d = open.length - 1; d >= 0; d--) finishBullet(open[d]);
    open = [];
  };
  for (const raw of md.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.replace(/\s+$/, "");
    const h2 = /^##\s+(.+)$/.exec(line);
    if (h2) {
      blank = false;
      closeBullets();
      rel = { ...parseHeading(h2[1]), intro: [], groups: [] };
      group = null;
      out.push(rel);
      continue;
    }
    if (!rel) continue; // the file's own title and preamble
    const h3 = /^###\s+(.+)$/.exec(line);
    if (h3) {
      blank = false;
      closeBullets();
      group = { title: h3[1].trim(), items: [] };
      rel.groups.push(group);
      continue;
    }
    if (/^#/.test(line)) continue;
    const bullet = /^(\s*)[-*]\s+(.*)$/.exec(line);
    if (bullet) {
      blank = false;
      const depth = bullet[1].length >= 2 && open.length > 0 ? 1 : 0;
      if (!group) {
        group = { title: "", items: [] };
        rel.groups.push(group);
      }
      const b: Bullet = { inl: parseInline(bullet[2]), plain: "", children: [] };
      if (depth === 0) {
        closeBullets();
        group.items.push(b);
        open = [b];
      } else {
        if (open[1]) finishBullet(open[1]);
        open[0].children.push(b);
        open = [open[0], b];
      }
      continue;
    }
    if (!line.trim()) {
      blank = true;
      continue;
    }
    const last = open[open.length - 1];
    const wasBlank = blank;
    blank = false;
    if (last && (/^\s/.test(line) || !wasBlank)) {
      // A wrapped bullet (indented, or a lazy continuation right under it): join with a space.
      last.inl = parseInline(`${rawText(last.inl)} ${line.trim()}`);
      continue;
    }
    closeBullets();
    if (!group) rel.intro.push(parseInline(line.trim()));
    else {
      const prev = group.items[group.items.length - 1];
      if (prev?.para && !wasBlank) prev.inl = parseInline(`${rawText(prev.inl)} ${line.trim()}`);
      else group.items.push({ inl: parseInline(line.trim()), plain: "", children: [], para: true });
      const note = group.items[group.items.length - 1];
      note.plain = plainText(note.inl);
    }
  }
  closeBullets();
  return out;
}

/** Runs back to their source text (re-parsing a wrapped bullet as one line). */
function rawText(inl: Inline[]): string {
  return inl
    .map((x) => {
      switch (x.k) {
        case "text":
          return x.text;
        case "code":
          return `\`${x.text}\``;
        case "bold":
          return `**${rawText(x.children)}**`;
        case "link":
          return `[${rawText(x.children)}](${x.href})`;
        case "ref":
          return ` (${x.text})`;
      }
    })
    .join("");
}

/** The releases this build contains: drops "Unreleased" sections and versions newer than
 *  `current` (the changelog runs ahead of a build made before the next release). */
export function shippedReleases(all: Release[], current: string): Release[] {
  return all.filter((r) => !/^unreleased\b/i.test(r.title) && (!r.version || sameVersion(r.version, current) || compareVersions(r.version, current) < 0));
}

let cached: Release[] | null = null;
/** The bundled changelog, parsed once. */
export function releases(): Release[] {
  return (cached ??= parseChangelog(changelogText));
}
