// Group "ai-search-palette": ⌘K, ⌘J, ⇧S, ⇧A, /, ⌘,, ?, the palette-only commands (AI settings,
// Settings: …), and the component-local keys of the AI bar, Ask, the palette, the search field,
// the shortcut sheet and Settings (inventory.json: testGroup "ai-search-palette"), plus rebinding.
//
// Every command is pressed in every context the inventory lists for it: "works" contexts assert
// the effect on screen, "inert" contexts assert that nothing a shortcut could change did change
// (and that no toast appeared). Several cases build up state first (open a thread, let the AI
// status load late, open and close modals, move between conversations) so a handler that
// registered in the wrong order would lose.

import { test, assert } from "../lib/harness.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── local helpers ───────────────────────────────────────────────────────

/** What any shortcut in this group could change (search value is left out: fields take typed keys). */
const sig = (s) => ({
  title: s.title,
  thread: s.thread?.id ?? null,
  dialogs: s.dialogs,
  summary: s.summary,
  aiBar: s.aiBar,
  composer: s.composer?.title ?? null,
  settings: s.settingsSection,
  searchOpen: !!s.search,
  checked: checked(s),
  split: s.split,
});

/** Press `key` and prove nothing changed: no view, dialog, card or bar change, and no new toast. */
async function inert(app, key, what, pick = sig) {
  const before = await app.state();
  await app.unchanged(() => app.press(key), pick, `${key} in ${what}`);
  const after = await app.state();
  const fresh = after.toasts.filter((t) => !before.toasts.includes(t));
  assert.deepEqual(fresh, [], `${key} in ${what} showed a toast`);
  return after;
}

/** Every AI request the mock "sent" ({action, threadId?, messageId?}), oldest first. */
const aiLog = (app) => app.eval(() => [...(window.__peregrineMock?.aiLog ?? [])]);

/** Rows checked with X (the shared probe's selectedCount misses "2 conversations selected"). */
const checked = (s) => s.rows.filter((r) => r.checked).length;
const has = (s, d) => s.dialogs.includes(d);
const only = (s, d) => s.dialogs.length === 1 && s.dialogs[0] === d;
const PAL = "Command palette";
const SHEET = "Keyboard shortcuts";
const SETTINGS = "Settings";
const ASK = "Ask your inbox";

/** DOM reads the shared probe does not cover. */
const dom = {
  palActive: (app) =>
    app.eval(() => {
      const opts = [...document.querySelectorAll(".pal-list [role=option]")];
      return { index: opts.findIndex((o) => o.getAttribute("aria-selected") === "true"), count: opts.length, title: document.querySelector(".pal-list [role=option][aria-selected=true] .pal-title")?.textContent ?? null };
    }),
  palInput: (app) => app.eval(() => document.querySelector(".pal-input")?.value ?? null),
  askPhase: (app) => app.eval(() => /ai-ask--(\w+)/.exec(document.querySelector(".ai-ask")?.className ?? "")?.[1] ?? null),
  askInput: (app) => app.eval(() => document.querySelector(".ai-ask-input")?.value ?? null),
  body: (app) => app.eval(() => document.querySelector("section.composer .ed-body")?.innerText.replace(/\s+/g, " ").trim() ?? null),
  firstPara: (app) => app.eval(() => document.querySelector("section.composer .ed-body > div:not([data-peregrine-signature]):not([data-peregrine-quote])")?.textContent ?? null),
  aiInput: (app) => app.eval(() => document.activeElement?.classList.contains("ai-input") ?? false),
  sheetScroll: (app) => app.eval(() => document.querySelector(".sks-body")?.scrollTop ?? null),
  sheetFilter: (app) => app.eval(() => document.querySelector(".sks-filter")?.value ?? null),
  sheetDim: (app, id) => app.eval((i) => document.querySelector(`.sks-row[data-cmd="${i}"]`)?.classList.contains("is-dim") ?? null, id),
  sbPop: (app) => app.eval(() => ({ open: !!document.querySelector(".sb-pop:not(.sb-pop--hint)"), active: document.querySelector(".sb-input")?.getAttribute("aria-activedescendant") ?? null })),
};

/** In a composer body: the key is typed as `ch` and nothing else happens. */
async function typesIntoBody(app, key, ch, what) {
  const before = await dom.body(app);
  await inert(app, key, what);
  const after = await dom.body(app);
  assert.equal(after.split(ch).length, before.split(ch).length + 1, `${ch} typed into the body (before: ${JSON.stringify(before)}, after: ${JSON.stringify(after)})`);
}

/** ⌘K, wait for the palette with focus in its input. */
async function openPalette(app) {
  await app.press("mod+k");
  return app.until((s) => has(s, PAL) && s.focus?.cls?.includes("pal-input"), "palette open, focus in its input");
}

/** Open the palette, type `query`, move to the row titled `title` with ↓, run it with ↵. */
async function paletteRun(app, query, title) {
  await openPalette(app);
  await app.type(query);
  for (let i = 0; i < 30; i++) {
    const a = await dom.palActive(app);
    if (a.title === title) break;
    await app.press("down");
  }
  const a = await dom.palActive(app);
  assert.equal(a.title, title, `palette row "${title}" for "${query}"`);
  await app.press("enter");
  return app.until((s) => !has(s, PAL), "palette closed after ↵");
}

async function closeAll(app) {
  for (let i = 0; i < 4; i++) {
    const s = await app.state();
    if (!s.dialogs.length) break;
    await app.press("escape");
    await sleep(80);
  }
  await app.blur();
}

/** Compose a message and schedule it (⌘⇧L ↵), so Scheduled has a row. */
async function scheduleOne(app) {
  await app.press("c");
  await app.until((s) => s.composer?.focused, "composer open");
  await app.type("bob@example.com");
  await app.press("enter");
  await app.page.click("section.composer .ed-body > div:first-child");
  await app.type("Body text");
  await app.press("mod+shift+l");
  await app.until((s) => has(s, "Send later"), "send-later picker");
  await app.press("enter");
  await app.until((s) => !s.composer && s.toasts.some((t) => /Scheduled for/.test(t)), "scheduled");
}

/** Contexts from inventory.json, each set up the way the owner would get there. */
const CTX = {
  list: async (app) => app.until((s) => s.rows.length && !s.thread && !s.dialogs.length, "list"),
  thread: async (app) => app.openThread(),
  search: async (app) => {
    const word = (await app.state()).rows[0].subject.split(/\W+/).find((w) => w.length > 3);
    await app.press("/");
    await app.until((s) => s.search?.focused, "search field focused");
    await app.type(word);
    await app.press("enter");
    return app.until((s) => s.search && !s.search.focused && s.rows.length, `results for "${word}", focus out of the field`);
  },
  selection: async (app) => {
    await app.press("x", "shift+j");
    return app.until((s) => checked(s) >= 2, "two rows checked");
  },
  split: async (app) => app.until((s) => s.split && s.rows.length, "a split tab active"),
  snoozed: async (app) => {
    await app.press("h");
    await app.until((s) => has(s, "Remind me"), "snooze picker");
    await app.press("enter");
    await app.until((s) => !s.dialogs.length && s.toasts.some((t) => /^Reminder .* · if no reply$/.test(t)), "reminder set on one");
    await app.press("g h");
    return app.until((s) => s.title === "Reminders" && s.snoozed >= 1, "Snoozed view with a row");
  },
  scheduled: async (app) => {
    await scheduleOne(app);
    await app.press("g o");
    return app.until((s) => s.title === "Scheduled" && s.scheduled, "Scheduled panel with a row");
  },
  /** New message, focus in the body. */
  composer: async (app) => {
    await app.press("c");
    await app.until((s) => s.composer?.focused, "composer open");
    await app.page.click("section.composer .ed-body > div:first-child");
    return app.until((s) => s.focus?.label === "Message", "focus in the body");
  },
  /** Reply in an open conversation, focus in the body. */
  reply: async (app) => {
    await app.openThread();
    await app.press("r");
    await app.until((s) => s.composer?.focused, "reply composer open");
    await app.page.click("section.composer .ed-body > div:first-child");
    return app.until((s) => s.focus?.label === "Message" && s.thread, "focus in the reply body");
  },
  typing: async (app) => {
    await app.press("/");
    return app.until((s) => s.search?.focused, "search field focused");
  },
  palette: async (app) => openPalette(app),
  sheet: async (app) => {
    await app.press("?");
    return app.until((s) => has(s, SHEET), "shortcut sheet open");
  },
  settings: async (app) => {
    await app.press("mod+,");
    return app.until((s) => has(s, SETTINGS) && s.settingsSection === "Accounts", "Settings open on Accounts");
  },
  "move-picker": async (app) => {
    await app.press("l");
    return app.until((s) => has(s, "Move or label"), "move picker open");
  },
  "when-picker": async (app) => {
    await app.press("h");
    return app.until((s) => has(s, "Remind me"), "snooze picker open");
  },
  "ai-ask": async (app) => {
    await app.press("shift+a");
    return app.until((s) => has(s, ASK) && s.focus?.cls?.includes("ai-ask-input"), "Ask open");
  },
  "split-editor": async (app) => {
    await paletteRun(app, "edit splits", "Edit splits…");
    return app.until((s) => has(s, "Edit splits"), "split editor open");
  },
};

/** For contexts that need knobs. */
const CTX_QUERY = { split: { splits: null } };

/** Composer body with a selected sentence, AI bar opened on it (edit mode). */
/** The AI card and the body, read from the page. */
const ai = {
  field: (app) => app.eval(() => { const t = document.querySelector(".ai-bar textarea.ai-input"); return t ? { value: t.value, focused: document.activeElement === t, disabled: t.disabled, placeholder: t.placeholder } : null; }),
  status: (app) => app.eval(() => document.querySelector(".ai-bar .ai-status-line")?.textContent.replace(/\s+/g, " ").trim() ?? null),
  scope: (app) => app.eval(() => document.querySelector(".ai-bar .ai-scope")?.textContent.replace(/\s+/g, " ").trim() ?? null),
  seg: (app) => app.eval(() => [...document.querySelectorAll(".ai-bar .ai-seg-btn")].map((b) => b.textContent.replace(/\s+/g, " ").trim() + (b.classList.contains("is-on") ? "*" : "")).join(" | ")),
  primary: (app) => app.eval(() => document.querySelector(".ai-bar .ai-btn--go")?.textContent.replace(/\s+/g, " ").trim() ?? null),
  chips: (app) => app.eval(() => [...document.querySelectorAll(".ai-bar .ai-chip")].map((b) => ({ text: b.textContent, focused: document.activeElement === b }))),
  tones: (app) => app.eval(() => { const m = document.querySelector(".ai-tone-menu"); return m ? { active: [...m.querySelectorAll(".ai-tone")].findIndex((o) => o.classList.contains("is-active")) } : null; }),
  bodyHtml: (app) => app.eval(() => document.querySelector("section.composer .ed-body").innerHTML),
  region: (app) => app.eval(() => [...document.querySelectorAll("section.composer [data-pg-ai-region]")].map((e) => e.innerText).join("")),
  /** The text the card's scope highlight covers (CSS Custom Highlight; nothing in the DOM). */
  highlight: (app) => app.eval(() => { const h = globalThis.CSS?.highlights?.get("pg-ai-scope"); return h ? [...h].map((r) => r.toString()).join("") : null; }),
  /** The document selection: its text and exact boundary points. */
  selection: (app) =>
    app.eval(() => {
      const s = getSelection();
      if (!s.rangeCount) return null;
      const r = s.getRangeAt(0);
      const path = (n) => { const out = []; for (let x = n; x && !x.classList?.contains("ed-body"); x = x.parentNode) out.unshift([...(x.parentNode?.childNodes ?? [])].indexOf(x)); return out.join("/"); };
      return { text: r.toString(), start: `${path(r.startContainer)}:${r.startOffset}`, end: `${path(r.endContainer)}:${r.endOffset}` };
    }),
  quick: (app) => app.eval(() => { const q = document.querySelector(".ai-quick"); return q ? { buttons: [...q.querySelectorAll("button")].map((b) => b.textContent.replace(/\s+/g, " ").trim()), rect: q.getBoundingClientRect().toJSON() } : null; }),
};

/** New message with these paragraphs typed into the body (focus in the body). */
async function writeBody(app, paras) {
  await CTX.composer(app);
  for (const [i, p] of paras.entries()) {
    if (i) await app.press("enter");
    await app.type(p);
  }
}

/** One more paragraph at the end of the user's own text. */
async function writeMore(app, text) {
  await app.eval(() => {
    const b = document.querySelector("section.composer .ed-body");
    b.focus();
    const own = [...b.children].filter((c) => !c.matches("[data-peregrine-signature], [data-peregrine-quote]"));
    const r = document.createRange();
    r.selectNodeContents(own[own.length - 1] ?? b);
    r.collapse(false);
    getSelection().removeAllRanges();
    getSelection().addRange(r);
  });
  await app.press("enter");
  await app.type(text);
}

/** Select the first occurrence of `needle` in the body (focus in the body), like a user would. */
async function selectInBody(app, needle) {
  await app.eval((n) => {
    const body = document.querySelector("section.composer .ed-body");
    body.focus();
    const w = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    for (let t = w.nextNode(); t; t = w.nextNode()) {
      const i = t.data.indexOf(n);
      if (i >= 0) {
        const r = document.createRange();
        r.setStart(t, i);
        r.setEnd(t, i + n.length);
        getSelection().removeAllRanges();
        getSelection().addRange(r);
        return true;
      }
    }
    throw new Error(`not in the body: ${n}`);
  }, needle);
  await app.settle(60);
}

/** Composer body empty, AI card opened for a draft. */
async function draftBar(app) {
  await CTX.composer(app);
  await app.press("mod+j");
  await app.until((s) => s.aiBar === "prompt:draft", "AI card for a draft");
  assert.ok(await dom.aiInput(app), "focus in the AI instruction field");
}

/** Draft card → instruction → ↵ → written in place (a result). */
async function insertDraft(app, open = true) {
  if (open) await draftBar(app);
  await app.type("thank them for the update");
  await app.press("enter");
  await app.until((s) => s.aiBar === "streaming:draft", "drafting");
  return app.until((s) => s.aiBar === "result:draft", "draft written", 10000);
}

// ════════════════════════════════════════════════════════════════════════
// palette.open (⌘K)
// ════════════════════════════════════════════════════════════════════════

for (const ctx of ["list", "thread", "search", "selection", "snoozed", "scheduled"]) {
  test(`⌘K opens the palette in ${ctx}; Esc closes it back to ${ctx}`, { covers: [`palette.open@${ctx}`] }, async (app) => {
    const before = await CTX[ctx](app);
    await openPalette(app);
    let s = await app.state();
    assert.ok(only(s, PAL), `only the palette is open (dialogs: ${JSON.stringify(s.dialogs)})`);
    assert.equal(await dom.palInput(app), "", "the input starts empty");
    // ⌘K again: focus is in the input, so it does nothing (one palette, still open).
    await app.press("mod+k");
    s = await app.state();
    assert.ok(only(s, PAL), "⌘K inside the palette leaves one palette open");
    await app.press("escape");
    s = await app.until((x) => !has(x, PAL), "palette closed");
    assert.equal(s.title, before.title, "same view behind");
    assert.equal(s.thread?.id ?? null, before.thread?.id ?? null, "same conversation behind");
    assert.equal(checked(s), checked(before), "selection kept");
  });
}

test("⌘K does nothing over the shortcut sheet (the sheet owns the keyboard); after Esc ⌘K opens the palette", { covers: ["palette.open@sheet"] }, async (app) => {
  // By design (ShortcutSheet.tsx, commit f2681e5): no shortcut reaches the views behind the sheet.
  await CTX.sheet(app);
  const filter = await dom.sheetFilter(app);
  const s = await inert(app, "mod+k", "the shortcut sheet");
  assert.deepEqual(s.dialogs, [SHEET], "only the sheet is open");
  assert.equal(await dom.sheetFilter(app), filter, "the filter box is unchanged");
  await app.press("escape");
  await app.until((x) => x.dialogs.length === 0, "sheet closed");
  await openPalette(app);
});

test("⌘K does nothing while typing in the search field", { covers: ["palette.open@typing"] }, async (app) => {
  await CTX.typing(app);
  await inert(app, "mod+k", "the search field");
  assert.ok((await app.state()).search.focused, "focus stays in the field");
});

test("⌘K in the composer body does not open the palette", { covers: ["palette.open@composer"] }, async (app) => {
  await CTX.composer(app);
  await app.press("mod+k");
  await sleep(300);
  const s = await app.state();
  assert.ok(!has(s, PAL), `palette opened over the composer (dialogs: ${JSON.stringify(s.dialogs)})`);
  assert.ok(s.composer, "composer still open");
});

/** ⌘K over Settings: the palette takes over (Settings closes; one dialog, never two stacked). */
async function paletteReplacesSettings(app, what) {
  const before = await app.state();
  await app.press("mod+k");
  const s = await app.until((x) => has(x, PAL), `palette over ${what}`, 1500).catch((e) => e.state);
  assert.deepEqual(s.dialogs, [PAL], `⌘K over ${what}: expected only the palette (dialogs: ${JSON.stringify(s.dialogs)})`);
  assert.equal(s.title, before.title, "same view behind");
  await app.press("escape");
  const after = await app.until((x) => x.dialogs.length === 0, "palette closed");
  assert.equal(after.title, before.title, "Esc returns to the same view");
}

test("⌘K over Settings opens the palette in its place (the section list does not take ⌘K as K)", { covers: ["palette.open@settings"] }, async (app) => {
  // Focus sits on a section button: the list's J/K handler must not take ⌘K as K.
  await CTX.settings(app);
  const section = (await app.state()).settingsSection;
  await paletteReplacesSettings(app, "Settings");
  await app.press("mod+,");
  const s = await app.until((x) => has(x, SETTINGS), "settings again");
  assert.equal(s.settingsSection, section, "the section list did not move");
});

test("⌘K over Settings after a click moved focus off the section list opens the palette in its place", { covers: ["palette.open@settings"] }, async (app) => {
  await CTX.settings(app);
  await app.click(".set-sheet .set-title"); // plain text: focus leaves the section buttons
  await paletteReplacesSettings(app, "Settings (focus off the section list)");
});

test("⌘J does nothing over Settings (the section list does not take it as J)", { covers: [] }, async (app) => {
  await CTX.settings(app);
  await inert(app, "mod+j", "Settings");
});

test("⌘K still opens the palette after a thread, late AI status, Settings, the sheet and J/K moves (order)", { covers: ["palette.open@thread"], query: { aistatusdelay: "1200" } }, async (app) => {
  await app.openThread();
  await app.press("j", "j", "k");
  await sleep(1300); // AI status lands under the open conversation
  await app.press("mod+,");
  await app.until((s) => has(s, SETTINGS), "settings");
  await app.press("mod+,");
  await app.until((s) => !has(s, SETTINGS), "settings closed");
  await app.press("?");
  await app.until((s) => has(s, SHEET), "sheet");
  await app.press("escape");
  await app.until((s) => !has(s, SHEET), "sheet closed");
  const tid = (await app.state()).thread.id;
  await openPalette(app);
  await app.press("escape");
  const s = await app.until((x) => !x.dialogs.length, "closed");
  assert.equal(s.thread?.id, tid, "Esc closed the palette, not the conversation");
});

// ════════════════════════════════════════════════════════════════════════
// Palette-only commands: AI settings, Settings: …
// ════════════════════════════════════════════════════════════════════════

const PALETTE_SETTINGS = [
  ["ai.settings", "ai settings", "AI settings", "AI"],
  ["settings.accounts", "settings accounts", "Settings: Accounts", "Accounts"],
  ["settings.compose", "settings compose", "Settings: Compose", "Compose"],
  ["settings.identities", "settings signatures", "Settings: Signatures", "Compose"],
  ["settings.reading", "settings reading", "Settings: Reading", "Reading"],
  ["settings.notifications", "settings notifications", "Settings: Notifications", "Notifications"],
  ["settings.time", "settings time", "Settings: Time", "Time"],
  ["settings.reminders", "settings reminders", "Settings: Reminders", "Time"],
  ["settings.shortcuts", "keyboard shortcuts", "Settings: Keyboard shortcuts", "Shortcuts"],
  ["settings.general", "settings general", "Settings: General", "General"],
  ["settings.appearance", "appearance", "Settings: Appearance (light / dark)", "General"],
  ["settings.whatsNew", "what's new", "What's new in Peregrine", "What’s New"],
];
for (const [id, query, title, section] of PALETTE_SETTINGS) {
  test(`Palette "${title}" opens Settings on ${section}`, { covers: [`${id}@palette`] }, async (app) => {
    await paletteRun(app, query, title);
    const s = await app.until((x) => has(x, SETTINGS) && x.settingsSection === section, `Settings on ${section}`);
    assert.ok(only(s, SETTINGS), `only Settings is open (dialogs: ${JSON.stringify(s.dialogs)})`);
  });
}

test("Palette AI settings opens Settings → AI after a thread, late AI status, J/K and a modal (order)", { covers: ["ai.settings@palette"], query: { aistatusdelay: "1000" } }, async (app) => {
  await app.openThread();
  await sleep(1100);
  await app.press("j", "k", "j");
  await app.press("shift+a");
  await app.until((s) => has(s, ASK), "ask");
  await app.press("escape");
  await app.until((s) => !has(s, ASK), "ask closed");
  await paletteRun(app, "ai settings", "AI settings");
  const s = await app.until((x) => has(x, SETTINGS) && x.settingsSection === "AI", "Settings → AI");
  assert.ok(only(s, SETTINGS), `one Settings sheet, no separate AI panel (dialogs: ${JSON.stringify(s.dialogs)})`);
});

test("Sheet: 'Change shortcuts in Settings' opens Settings on Shortcuts", { covers: ["settings.shortcuts@sheet"] }, async (app) => {
  await CTX.sheet(app);
  await app.click(".sks-foot .sks-link");
  const s = await app.until((x) => has(x, SETTINGS) && x.settingsSection === "Shortcuts", "Settings → Shortcuts");
  assert.ok(!has(s, SHEET), "the sheet closed");
});

// ════════════════════════════════════════════════════════════════════════
// ai.compose (⌘J) and the AI bar's keys
// ════════════════════════════════════════════════════════════════════════

test("⌘J in an empty new-message body opens the card for a draft, focus in its field", { covers: ["ai.compose@composer"] }, async (app) => {
  await draftBar(app);
  assert.equal(await ai.scope(app), "New email");
  assert.match((await ai.field(app)).placeholder, /Write an email that/);
  assert.equal((await ai.chips(app)).length, 0, "no chips before there is text to edit");
});

test("⌘J with a selection: the scope is that selection; the body and the user's range are untouched; Esc gives the selection back", { covers: ["ai.compose@composer", "aiBar.escape@ai-bar"] }, async (app) => {
  await writeBody(app, ["First sentence here.", "The middle sentence is this one. And a last one."]);
  await selectInBody(app, "The middle sentence is this one.");
  const before = await ai.bodyHtml(app);
  const sel = await ai.selection(app);
  await app.press("mod+j");
  await app.until((s) => s.aiBar === "prompt:selection", "card on the selection");
  assert.match(await ai.scope(app), /^Selection · 6 words$/);
  assert.equal(await ai.bodyHtml(app), before, "⌘J changed nothing in the body");
  assert.equal(await ai.highlight(app), "The middle sentence is this one.", "the selection is shown (highlight), exactly");
  assert.equal((await ai.chips(app)).length, 4, "Shorten · Lengthen · Fix grammar · Tone");
  assert.ok((await ai.field(app)).focused, "focus in the field");
  await app.press("escape");
  await app.until((s) => s.aiBar === null, "closed");
  assert.deepEqual(await ai.selection(app), sel, "the same selection is back, same text, same range");
  assert.equal(await ai.bodyHtml(app), before);
});

test("Reply with a signature and a quote: select a middle sentence, ⌘J keeps exactly that selection (never the signature or the quote)", { covers: ["ai.compose@composer"] }, async (app) => {
  await CTX.reply(app);
  await app.type("Thanks for this. I can do Thursday at ten. Let me know.");
  await selectInBody(app, "I can do Thursday at ten.");
  const sel = await ai.selection(app);
  const before = await ai.bodyHtml(app);
  await app.press("mod+j");
  await app.until((s) => s.aiBar === "prompt:selection", "card on the selection");
  assert.equal(await ai.highlight(app), "I can do Thursday at ten.", "the scope is the selection, not the whole composer");
  assert.equal(await ai.bodyHtml(app), before, "nothing selected or rewritten");
  await app.press("escape");
  await app.until((s) => s.aiBar === null, "closed");
  assert.deepEqual(await ai.selection(app), sel, "selection unchanged");
});

test("⌘J in a reply (inside a conversation, after J/K moves) opens the draft card", { covers: ["ai.compose@composer"] }, async (app) => {
  await app.openThread();
  await app.press("j", "j", "k");
  await app.until((s) => s.thread, "conversation");
  await app.press("r");
  await app.until((s) => s.composer?.focused, "reply open");
  await app.page.click("section.composer .ed-body > div:first-child");
  await app.press("mod+j");
  await app.until((s) => s.aiBar === "prompt:draft", "AI card for a reply draft");
  assert.equal(await ai.scope(app), "Reply");
  assert.match((await ai.field(app)).placeholder, /Write a reply that/);
});

test("⌘J with text and no selection: Whole email · N words; ⌘I switches to Insert at cursor and back", { covers: ["ai.compose@composer", "aiBar.insertToggle@ai-bar"] }, async (app) => {
  await writeBody(app, ["Hi Bob,", "The total is $4,000."]);
  await app.press("mod+j");
  await app.until((s) => s.aiBar === "prompt:email", "whole email");
  assert.match(await ai.seg(app), /^Whole email · 6 words\*/);
  assert.match((await ai.field(app)).placeholder, /Change this email/);
  await app.press("mod+i");
  await app.until((s) => s.aiBar === "prompt:draft", "⌘I: insert at cursor (a draft)");
  assert.match(await ai.seg(app), /Insert at cursor\*$/);
  assert.equal((await ai.chips(app)).length, 0, "no chips when inserting");
  assert.ok((await ai.field(app)).focused, "focus stays in the field");
  await app.press("mod+i");
  await app.until((s) => s.aiBar === "prompt:email", "⌘I again: whole email");
});

test("⌘J again closes the AI card and puts focus back in the body", { covers: ["ai.compose@ai-bar", "aiBar.toggle@ai-bar"] }, async (app) => {
  await draftBar(app);
  await app.press("mod+j");
  let s = await app.until((x) => x.aiBar === null, "card closed");
  assert.equal(s.focus?.label, "Message", "focus back in the body");
  await app.press("mod+j");
  s = await app.until((x) => x.aiBar === "prompt:draft", "⌘J reopens it");
  await app.press("mod+j");
  await app.until((x) => x.aiBar === null, "closed again");
});

test("⌘J is ignored while a round streams", { covers: ["aiBar.toggle@ai-bar"] }, async (app) => {
  await draftBar(app);
  await app.type("say hello");
  await app.press("enter");
  await app.until((s) => s.aiBar === "streaming:draft", "streaming");
  await app.press("mod+j");
  const s = await app.state();
  assert.ok(s.aiBar === "streaming:draft" || s.aiBar === "result:draft", `⌘J did not close the card mid-stream (aiBar: ${s.aiBar})`);
});

for (const ctx of ["list", "thread"]) {
  test(`⌘J does nothing in ${ctx}`, { covers: [`ai.compose@${ctx}`] }, async (app) => {
    await CTX[ctx](app);
    await inert(app, "mod+j", ctx);
  });
}

test("⌘J does nothing with no AI key (list and composer)", { covers: ["ai.compose@no-ai-key"], query: { ai: null } }, async (app) => {
  await inert(app, "mod+j", "the list without a key");
  await CTX.composer(app);
  await inert(app, "mod+j", "the composer without a key");
});

test("Draft: ↵ writes in place (Written · N words); ↵ on the empty field keeps it", { covers: ["aiBar.draftEnter@ai-bar", "aiBar.result@ai-bar"] }, async (app) => {
  await draftBar(app);
  await app.press("enter");
  await sleep(200);
  assert.equal((await app.state()).aiBar, "prompt:draft", "↵ with an empty field does not start");
  await app.type("thank them for the update");
  await app.press("enter");
  await app.until((s) => s.aiBar === "streaming:draft", "streaming");
  assert.equal(await app.eval(() => document.querySelector("section.composer .ed-body").getAttribute("contenteditable")), "false", "the body is locked while it streams");
  await app.until((s) => s.aiBar === "result:draft", "result", 10000);
  assert.match(await ai.status(app), /^Written · \d+ words$/);
  const f = await ai.field(app);
  assert.ok(f.focused && f.value === "" && /Refine/.test(f.placeholder), "the field is empty and focused for a refinement");
  const text = await dom.body(app);
  assert.ok(text.length > 20, "the draft is in the body");
  await app.press("enter");
  const s = await app.until((x) => x.aiBar === null && x.toasts.some((t) => /Kept AI text/.test(t)), "↵ kept it");
  assert.equal(s.focus?.label, "Message", "focus back in the body");
  assert.equal(await dom.body(app), text, "the draft stays");
  assert.equal(await app.eval(() => document.querySelectorAll("section.composer [data-pg-ai-region]").length), 0, "no region left in the body");
});

test("Refine loop: a draft, then 'mention Friday', then ⌘Z ⌘Z back to the empty body with the first instruction; ⇧⌘Z redoes", { covers: ["aiBar.result@ai-bar", "aiBar.undo@ai-bar"] }, async (app) => {
  await draftBar(app);
  const original = await ai.bodyHtml(app);
  await insertDraft(app, false);
  const r1 = await ai.region(app);
  await app.type("mention Friday");
  assert.match(await ai.primary(app), /Refine/);
  await app.press("enter");
  await waitDom(app, () => /Round 2 ·/.test(document.querySelector(".ai-status-line")?.textContent ?? ""), "Round 2 status", 10000);
  const r2 = await ai.region(app);
  assert.ok(/friday/i.test(r2) && r2 !== r1, "round 2 refined the draft");
  await app.press("mod+z");
  await waitDom(app, () => /Written ·/.test(document.querySelector(".ai-status-line")?.textContent ?? ""), "back to round 1");
  assert.equal(await ai.region(app), r1, "⌘Z: round 1's text");
  await app.press("mod+shift+z");
  await waitDom(app, () => /Round 2 ·/.test(document.querySelector(".ai-status-line")?.textContent ?? ""), "⇧⌘Z: round 2 again");
  assert.equal(await ai.region(app), r2);
  await app.press("mod+z", "mod+z");
  const s = await app.until((x) => x.aiBar === "prompt:draft", "back to the prompt");
  assert.equal((await ai.field(app)).value, "thank them for the update", "the first instruction is back in the field");
  await app.press("escape");
  await app.until((x) => x.aiBar === null, "closed");
  assert.equal(await ai.bodyHtml(app), original, "the body is exactly what it was");
  assert.ok(s.composer);
});

test("Whole email: refine twice then undo twice returns the original body byte for byte (formatting included)", { covers: ["aiBar.undo@ai-bar", "aiBar.draftEnter@ai-bar"] }, async (app) => {
  await writeBody(app, ["Hi Bob,", "The total is $4,000. Please pay $4,000 by Friday."]);
  // Some formatting the plain-text round trip would drop: Undo must bring it back.
  await selectInBody(app, "Bob");
  await app.press("mod+b");
  await app.eval(() => getSelection().collapseToEnd());
  const original = await ai.bodyHtml(app);
  await app.press("mod+j");
  await app.until((s) => s.aiBar === "prompt:email", "whole email");
  assert.match(await ai.status(app), /Formatting in this part will be simplified/);
  await app.type("change $4,000 to $4,200 everywhere");
  await app.press("enter");
  await app.until((s) => s.aiBar === "result:email", "round 1", 10000);
  const t1 = await ai.region(app);
  assert.ok(!t1.includes("$4,000") && t1.split("$4,200").length === 3, `every occurrence changed (${t1})`);
  await app.type("change Friday to Monday");
  await app.press("enter");
  await waitDom(app, () => /Round 2 ·/.test(document.querySelector(".ai-status-line")?.textContent ?? ""), "round 2", 10000);
  assert.match(await ai.region(app), /Monday/);
  await app.press("mod+z");
  await waitDom(app, () => /Round 1 ·/.test(document.querySelector(".ai-status-line")?.textContent ?? ""), "round 1 again");
  await app.press("mod+z");
  await app.until((s) => s.aiBar === "prompt:email", "back to the prompt");
  await app.press("escape");
  await app.until((s) => s.aiBar === null, "closed");
  assert.equal(await ai.bodyHtml(app), original, "byte for byte");
});

test("Whole-email edit in a reply leaves the signature and the quoted history exactly as they were", { covers: ["aiBar.draftEnter@ai-bar"] }, async (app) => {
  await CTX.reply(app);
  await app.type("We owe $4,000. The $4,000 is due Friday.");
  const tail = () => app.eval(() => { const b = document.querySelector("section.composer .ed-body"); return [...b.querySelectorAll("[data-peregrine-signature], [data-peregrine-quote]")].map((e) => e.outerHTML).join("|"); });
  const before = await tail();
  assert.ok(before.includes("data-peregrine-quote"), "the reply has a quote");
  await app.press("mod+j");
  await app.until((s) => s.aiBar === "prompt:email", "whole email");
  await app.type("change $4,000 to $4,200 everywhere");
  await app.press("enter");
  await app.until((s) => s.aiBar === "result:email", "result", 10000);
  assert.equal(await tail(), before, "signature and quote untouched");
  assert.match(await dom.body(app), /We owe \$4,200\. The \$4,200 is due Friday\./);
  await app.press("enter");
  await app.until((s) => s.aiBar === null, "kept");
  assert.equal(await tail(), before);
});

test("A selection inside the quoted history is refused; nothing changes", { covers: ["ai.compose@composer"] }, async (app) => {
  await CTX.reply(app);
  const before = await ai.bodyHtml(app);
  await app.eval(() => {
    const q = document.querySelector("section.composer [data-peregrine-quote] blockquote");
    const r = document.createRange();
    r.selectNodeContents(q);
    getSelection().removeAllRanges();
    getSelection().addRange(r);
  });
  await app.press("mod+j");
  await app.until((s) => s.aiBar === "error:selection", "refused");
  assert.match(await app.eval(() => document.querySelector(".ai-bar .ai-err")?.textContent ?? ""), /Quoted text can.t be edited/);
  await app.press("enter");
  assert.equal((await app.state()).aiBar, "error:selection", "↵ has no next step here");
  await app.press("escape");
  await app.until((s) => s.aiBar === null, "closed");
  assert.equal(await ai.bodyHtml(app), before);
});

test("Manual edits: inside the region they are part of the next round; outside it they survive Undo and Discard all", { covers: ["aiBar.undo@ai-bar", "aiBar.result@ai-bar"] }, async (app) => {
  await writeBody(app, ["Keep this line.", "Pay $4,000 now."]);
  await selectInBody(app, "Pay $4,000 now.");
  await app.press("mod+j");
  await app.until((s) => s.aiBar === "prompt:selection", "selection");
  await app.type("change now to today");
  await app.press("enter");
  await app.until((s) => s.aiBar === "result:selection", "round 1", 10000);
  assert.equal(await ai.region(app), "Pay $4,000 today.");
  // A hand edit inside the region, then a round that only works if it saw it.
  await app.eval(() => {
    const w = document.querySelector("section.composer [data-pg-ai-region]");
    const r = document.createRange();
    r.selectNodeContents(w);
    r.collapse(false);
    getSelection().removeAllRanges();
    getSelection().addRange(r);
  });
  await app.type(" XYZZY");
  assert.equal((await app.state()).aiBar, "result:selection", "the card stays while you edit the body");
  await app.press("mod+j");
  assert.ok((await ai.field(app)).focused, "⌘J from the body goes back to the field");
  await app.type("change XYZZY to PLUGH");
  await app.press("enter");
  await waitDom(app, () => /Round 2 ·/.test(document.querySelector(".ai-status-line")?.textContent ?? ""), "round 2", 10000);
  assert.match(await ai.region(app), /PLUGH/, "the hand edit was in the round's text");
  // A hand edit outside the region.
  await selectInBody(app, "Keep this line.");
  await app.eval(() => getSelection().collapseToEnd());
  await app.type(" Outside.");
  await app.press("mod+j");
  await app.press("mod+z");
  await waitDom(app, () => /Round 1 ·/.test(document.querySelector(".ai-status-line")?.textContent ?? ""), "undone to round 1");
  assert.match(await dom.body(app), /Keep this line\. Outside\./, "outside edit survives Undo");
  await app.press("mod+alt+z");
  const s = await app.until((x) => x.aiBar === null && x.toasts.some((t) => /AI changes discarded/.test(t)), "discarded");
  assert.match(await dom.body(app), /Keep this line\. Outside\. Pay \$4,000 now\./, "outside edit survives Discard all; the region is back to the original");
  assert.equal(s.focus?.label, "Message");
});

test("⌘↵ never sends from the card (prompt, streaming, error); in a result it keeps, and the next ⌘↵ sends", { covers: ["aiBar.result@ai-bar"] }, async (app) => {
  await CTX.reply(app);
  await app.type("Sounds good.");
  await app.press("mod+j");
  await app.until((s) => s.aiBar === "prompt:email", "prompt");
  await app.press("mod+enter");
  assert.ok((await app.state()).composer, "⌘↵ in the prompt (empty field) did not send");
  await app.eval(() => window.__peregrineMock.aiFailNext("rate-limited"));
  await app.type("make it warmer");
  await app.press("enter");
  await app.until((s) => s.aiBar === "error:email", "error", 10000);
  await app.press("mod+enter");
  assert.ok((await app.state()).composer, "⌘↵ in an error did not send");
  await app.press("enter");
  await app.until((s) => s.aiBar === "streaming:email", "retrying");
  await app.press("mod+enter");
  assert.ok((await app.state()).composer, "⌘↵ while streaming did not send");
  await app.until((s) => s.aiBar === "result:email", "result", 10000);
  await app.press("mod+enter");
  let s = await app.until((x) => x.aiBar === null, "⌘↵ kept the result");
  assert.ok(s.composer && s.focus?.label === "Message", "composer open, focus in the body");
  await app.press("mod+enter");
  s = await app.until((x) => !x.composer, "the next ⌘↵ sends");
});

test("Send is refused while a selection edit streams; the body never carries live markup", { covers: ["aiBar.chips@ai-bar"] }, async (app) => {
  await CTX.reply(app);
  await app.type("We could maybe perhaps meet sometime on Friday if that works for you.");
  await selectInBody(app, "We could maybe perhaps meet sometime on Friday if that works for you.");
  await app.press("mod+j");
  await app.until((s) => s.aiBar === "prompt:selection", "selection");
  await app.press("mod+1");
  await app.until((s) => s.aiBar === "streaming:selection", "streaming");
  await app.page.click("section.composer .cmp-send");
  const s = await app.state();
  assert.ok(s.composer, "not sent");
  assert.match(await app.eval(() => document.querySelector("section.composer")?.textContent ?? ""), /AI is still writing/);
});

const CHIP_KEYS = [
  ["mod+1", "Shorten", "We could maybe perhaps meet sometime on Friday if that works for you."],
  ["mod+2", "Lengthen", "We could meet on Friday."],
  ["mod+3", "Fix grammar", "i think teh meeting is on friday."],
];
for (const [key, label, text] of CHIP_KEYS) {
  test(`Chips: ${key} runs ${label} on the selection, in place (Round 1 · a → b words)`, { covers: ["aiBar.chips@ai-bar"] }, async (app) => {
    await writeBody(app, [text]);
    await selectInBody(app, text);
    await app.press("mod+j");
    await app.until((s) => s.aiBar === "prompt:selection", "selection");
    await app.press(key);
    await app.until((s) => s.aiBar === "streaming:selection", "rewriting");
    await app.until((s) => s.aiBar === "result:selection", "result", 10000);
    const st = await ai.status(app);
    assert.match(st, /^Round 1 · \d+ → \d+ words$/);
    const [a, b] = st.match(/\d+ → \d+/)[0].split(" → ").map(Number);
    if (label === "Shorten") assert.ok(b < a, `shorter (${st})`);
    if (label === "Lengthen") assert.ok(b > a, `longer (${st})`);
    assert.notEqual(await ai.region(app), text, "the region was rewritten in place");
  });
}

test("Shorten keeps getting shorter; a text too short to shorten says so and stays unchanged", { covers: ["aiBar.chips@ai-bar", "aiBar.result@ai-bar"] }, async (app) => {
  const text = "Thanks so much for the detailed update on the shipment, we can definitely take delivery on Friday morning.";
  await writeBody(app, [text]);
  await selectInBody(app, text);
  await app.press("mod+j");
  await app.until((s) => s.aiBar === "prompt:selection", "selection");
  let last = 18;
  for (let i = 1; i <= 2; i++) {
    await app.press("mod+1");
    await waitDom(app, (n) => new RegExp(`Round ${n} ·`).test(document.querySelector(".ai-status-line")?.textContent ?? ""), `round ${i}`, 10000, i);
    const n = (await ai.region(app)).trim().split(/\s+/).length;
    assert.ok(n < last, `round ${i} is shorter (${n} < ${last})`);
    last = n;
  }
  // Keep, then shorten a one-word text: the retry fails too, nothing is inserted.
  await app.press("enter");
  await app.until((s) => s.aiBar === null, "kept");
  await writeMore(app, "Thanks!");
  await selectInBody(app, "Thanks!");
  await app.press("mod+j");
  await app.press("mod+1");
  await app.until((s) => s.aiBar === "streaming:selection", "shortening");
  // Not an error card: a notice where the user is, with the chips and the field still working.
  await app.until((s) => s.aiBar === "prompt:selection", "couldn't shorten: back in the prompt", 10000);
  assert.match(await ai.status(app), /Couldn.t shorten this further/);
  assert.match(await dom.body(app), /Thanks!/, "the text is unchanged");
  assert.equal((await ai.chips(app)).length, 4, "the chips are there");
  // The loop goes on: a typed instruction + ↵ runs.
  await app.type("replace Thanks with Cheers");
  await app.press("enter");
  await app.until((s) => s.aiBar === "result:selection", "a new instruction after 'couldn't shorten'", 10000);
  assert.equal(await ai.region(app), "Cheers!");
});

test("Typing safety: digits and letters (1–4, R, Z, I) type into the field in the prompt and in a result; nothing runs", { covers: ["aiBar.typing@ai-bar"] }, async (app) => {
  await writeBody(app, ["Pay $4,000 now."]);
  await selectInBody(app, "Pay $4,000 now.");
  await app.press("mod+j");
  await app.until((s) => s.aiBar === "prompt:selection", "selection");
  const before = await ai.bodyHtml(app);
  await app.type("1234 rziRZI");
  await sleep(150);
  assert.equal((await app.state()).aiBar, "prompt:selection", "no op ran");
  assert.equal((await ai.field(app)).value, "1234 rziRZI");
  assert.equal(await ai.bodyHtml(app), before);
  await app.press("mod+a", "backspace");
  await app.type("change now to today");
  await app.press("enter");
  await app.until((s) => s.aiBar === "result:selection", "result", 10000);
  const region = await ai.region(app);
  await app.type("4z1r");
  await sleep(150);
  assert.equal((await app.state()).aiBar, "result:selection", "still the result");
  assert.equal((await ai.field(app)).value, "4z1r");
  assert.equal(await ai.region(app), region, "nothing was undone or retried");
});

test("Chip row: Tab from the field, ←/→ move, ↵ runs; a printable key goes back to the field and types; ⇧Tab returns", { covers: ["aiBar.chipRow@ai-bar"] }, async (app) => {
  await writeBody(app, ["We could maybe perhaps meet sometime on Friday if that works for you."]);
  await selectInBody(app, "We could maybe perhaps meet sometime on Friday if that works for you.");
  await app.press("mod+j");
  await app.until((s) => s.aiBar === "prompt:selection", "selection");
  await app.press("tab");
  const focused = async () => (await ai.chips(app)).findIndex((c) => c.focused);
  assert.equal(await focused(), 0, "Tab: Shorten");
  await app.press("right", "right");
  assert.equal(await focused(), 2, "→ →: Fix grammar");
  await app.press("left");
  assert.equal(await focused(), 1, "←: Lengthen");
  await app.press("shift+tab");
  assert.ok((await ai.field(app)).focused, "⇧Tab: back to the field");
  await app.press("tab");
  await app.press("k");
  assert.ok((await ai.field(app)).focused && (await ai.field(app)).value === "k", "a letter on a chip types into the field");
  await app.press("backspace", "tab", "enter");
  await app.until((s) => s.aiBar === "streaming:selection", "↵ ran the focused chip (Lengthen)");
  await app.until((s) => s.aiBar === "result:selection", "result", 10000);
  const st = await ai.status(app);
  const [a, b] = st.match(/\d+ → \d+/)[0].split(" → ").map(Number);
  assert.ok(b > a, `lengthened (${st})`);
});

test("Tones: ⌘4 opens the menu; ⌘1 Friendly, ↓↵ Formal; Custom… (⌘7) prefills 'Make it sound '; a typed tone + ↵; Esc closes the menu, then the card", { covers: ["aiBar.tones@ai-bar", "aiBar.chips@ai-bar", "aiBar.escape@ai-bar"] }, async (app) => {
  await writeBody(app, ["We can meet on Friday."]);
  await selectInBody(app, "We can meet on Friday.");
  await app.press("mod+j");
  await app.until((s) => s.aiBar === "prompt:selection", "selection");
  await app.press("mod+4");
  assert.equal((await ai.tones(app))?.active, 0, "menu open, Friendly highlighted");
  assert.ok((await ai.field(app)).focused, "the caret stays in the field");
  await app.press("mod+1");
  await app.until((s) => s.aiBar === "result:selection", "friendly", 10000);
  assert.match(await ai.region(app), /Hope you're doing well/);
  await app.press("mod+4");
  await app.press("down");
  assert.equal((await ai.tones(app)).active, 1);
  await app.press("enter");
  await waitDom(app, () => /Round 2 ·/.test(document.querySelector(".ai-status-line")?.textContent ?? ""), "formal", 10000);
  assert.match(await ai.region(app), /I would like to follow up/);
  await app.press("mod+4");
  await app.press("mod+7");
  assert.equal(await ai.tones(app), null, "Custom… closed the menu");
  assert.equal((await ai.field(app)).value, "Make it sound ", "and started the instruction");
  await app.press("mod+a", "backspace", "mod+4");
  await app.type("pirate 2");
  assert.ok(await ai.tones(app), "typing (a digit too) keeps the menu and types");
  assert.equal((await ai.field(app)).value, "pirate 2");
  await app.press("escape");
  assert.equal(await ai.tones(app), null, "Esc closed the menu");
  assert.equal((await app.state()).aiBar, "result:selection", "the card stays");
  await app.press("escape");
  await app.until((s) => s.aiBar === null && s.toasts.some((t) => /Kept AI text/.test(t)), "Esc in a result keeps and closes");
});

test("Tone menu: a held ⌘4 (auto-repeat) opens it and never picks; \"5th-grade level\" types (the 5 is no pick); an IME ↵ never starts a round", { covers: ["aiBar.tones@ai-bar", "aiBar.chips@ai-bar"] }, async (app) => {
  await writeBody(app, ["We can meet on Friday."]);
  await selectInBody(app, "We can meet on Friday.");
  await app.press("mod+j");
  await app.until((s) => s.aiBar === "prompt:selection", "selection");
  await app.press("mod+4");
  assert.equal((await ai.tones(app))?.active, 0, "menu open");
  for (let i = 0; i < 3; i++)
    await app.eval(() => {
      const t = document.activeElement ?? document.body;
      t.dispatchEvent(new KeyboardEvent("keydown", { key: "4", code: "Digit4", metaKey: true, repeat: true, bubbles: true, cancelable: true }));
    });
  await sleep(150);
  assert.equal((await app.state()).aiBar, "prompt:selection", "the repeats picked no tone");
  assert.ok(await ai.tones(app), "the menu is still open");
  await app.type("5th-grade level");
  await sleep(100);
  assert.equal((await app.state()).aiBar, "prompt:selection", "the 5 typed, no tone picked");
  assert.equal((await ai.field(app)).value, "5th-grade level");
  // An input method's commit Enter (WebKit: keyCode 229) is the field's.
  await app.eval(() => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true, cancelable: true })));
  await sleep(150);
  assert.equal((await app.state()).aiBar, "prompt:selection", "the IME Enter started nothing");
  await app.press("enter");
  await app.until((s) => s.aiBar === "result:selection", "↵ used the typed tone", 10000);
});

test("Result: ↵ with text refines, ⌘R retries the round (no new step), ⌥⌘Z discards all", { covers: ["aiBar.result@ai-bar", "aiBar.undo@ai-bar"] }, async (app) => {
  await writeBody(app, ["Pay $4,000 now."]);
  const original = await ai.bodyHtml(app);
  await selectInBody(app, "Pay $4,000 now.");
  await app.press("mod+j");
  await app.type("change now to today");
  await app.press("enter");
  await app.until((s) => s.aiBar === "result:selection", "round 1", 10000);
  await app.type("change today to tomorrow");
  await app.press("enter");
  await waitDom(app, () => /Round 2 ·/.test(document.querySelector(".ai-status-line")?.textContent ?? ""), "round 2", 10000);
  await app.press("mod+r");
  await app.until((s) => s.aiBar === "streaming:selection", "⌘R retried");
  await waitDom(app, () => /Round 2 ·/.test(document.querySelector(".ai-status-line")?.textContent ?? ""), "still round 2 after the retry", 10000);
  assert.equal(await ai.region(app), "Pay $4,000 tomorrow.");
  await app.press("mod+alt+z");
  await app.until((s) => s.aiBar === null && s.toasts.some((t) => /AI changes discarded/.test(t)), "discarded");
  assert.equal(await ai.bodyHtml(app), original, "the text from before round 1, exactly");
});

test("Esc: streaming stops (the region and the instruction come back, previous phase); a result keeps and closes; Esc in the body closes the card first, the composer stays", { covers: ["aiBar.escape@ai-bar"] }, async (app) => {
  await writeBody(app, ["Pay $4,000 now."]);
  const original = await ai.bodyHtml(app);
  await selectInBody(app, "Pay $4,000 now.");
  await app.press("mod+j");
  await app.type("change now to today");
  await app.press("enter");
  await app.until((s) => s.aiBar === "streaming:selection", "streaming");
  await app.press("escape");
  await app.until((s) => s.aiBar === "prompt:selection", "back to the prompt");
  assert.equal((await ai.field(app)).value, "change now to today", "the instruction is back");
  assert.match(await dom.body(app), /^Pay \$4,000 now\. /, "the text is back");
  await app.press("enter");
  await app.until((s) => s.aiBar === "result:selection", "round 1", 10000);
  await app.type("change today to tomorrow");
  await app.press("enter");
  await app.until((s) => s.aiBar === "streaming:selection", "streaming round 2");
  await app.press("escape");
  await app.until((s) => s.aiBar === "result:selection", "stopping round 2 goes back to round 1's result");
  assert.equal(await ai.region(app), "Pay $4,000 today.");
  // Focus in the body: Esc keeps and closes the card; the next Esc is the composer's.
  await app.page.click("section.composer .ed-body > div:first-child");
  await app.press("escape");
  const s = await app.until((x) => x.aiBar === null, "Esc from the body closed the card");
  assert.ok(s.composer, "the composer stays");
  assert.notEqual(await ai.bodyHtml(app), original);
});

test("AI card error: ↵ runs the card's next step (retry succeeds)", { covers: ["aiBar.errorEnter@ai-bar"] }, async (app) => {
  await draftBar(app);
  await app.eval(() => window.__peregrineMock.aiFailNext("rate-limited"));
  await app.type("say thanks");
  await app.press("enter");
  await app.until((s) => s.aiBar === "error:draft", "error card", 10000);
  assert.equal((await ai.field(app)).value, "say thanks", "the instruction stays");
  await app.press("enter");
  await app.until((s) => s.aiBar === "streaming:draft" || s.aiBar === "result:draft", "↵ retried");
  await app.until((s) => s.aiBar === "result:draft", "written after retry", 10000);
});

test("⌘Z in the body: right after a round it undoes the round; after Keep it undoes the kept text in one step", { covers: ["aiBar.bodyUndo@composer"] }, async (app) => {
  await insertDraft(app);
  await app.press("enter"); // keep: focus back in the body
  await app.until((s) => s.aiBar === null && s.focus?.label === "Message", "kept, focus in body");
  assert.ok((await dom.body(app)).length > 0, "draft in the body");
  await app.press("mod+z");
  await app.until((s) => s.toasts.some((t) => /AI text undone/.test(t)), "toast 'AI text undone'");
  assert.equal((await dom.firstPara(app)).trim(), "", "the whole draft is gone in one ⌘Z");
});

/** The body's top-level structure: each child as {tag, text}, with bare text nodes as "#text",
 *  and whether the signature is a direct child of the body. */
const bodyShape = (app) =>
  app.eval(() => {
    const b = document.querySelector("section.composer .ed-body");
    const kids = [...b.childNodes].filter((n) => n.nodeType === 1 || n.textContent.trim());
    return {
      lines: kids.filter((n) => !(n.nodeType === 1 && n.matches("[data-peregrine-signature], [data-peregrine-quote]"))).map((n) => (n.nodeType === 3 ? `#text:${n.textContent}` : n.textContent)),
      sigTopLevel: [...b.children].some((n) => n.matches("[data-peregrine-signature]")),
      sigNested: !!b.querySelector(":scope > :not([data-peregrine-signature]) [data-peregrine-signature]"),
    };
  });

for (const how of ["undo-after-keep", "discard-all"]) {
  test(`Typing after ${how === "discard-all" ? "⌥⌘Z (Discard all)" : "⌘Z of a kept result"}: the caret is at the end of the restored text, inside its line; Enter never nests the lines or the signature`, { covers: ["aiBar.bodyUndo@composer", "aiBar.undo@ai-bar"] }, async (app) => {
    await writeBody(app, ["Hello Ana there", "second line of text"]);
    await app.press("mod+j");
    await app.until((s) => s.aiBar === "prompt:email", "whole email");
    await app.type("shorter");
    await app.press("enter");
    await app.until((s) => s.aiBar === "result:email", "rewritten", 10000);
    if (how === "discard-all") {
      await app.press("mod+alt+z");
      await app.until((s) => s.aiBar === null && s.toasts.some((t) => /AI changes discarded/.test(t)), "discarded");
    } else {
      await app.press("mod+enter");
      await app.until((s) => s.aiBar === null && s.toasts.some((t) => /Kept AI text/.test(t)), "kept");
      await app.press("mod+z");
      await app.until((s) => s.toasts.some((t) => /AI text undone/.test(t)), "AI text undone");
    }
    const caret = await app.eval(() => {
      const r = getSelection().getRangeAt(0);
      return { onRoot: r.startContainer.classList?.contains("ed-body") ?? false, inBody: !!document.querySelector("section.composer .ed-body").contains(r.startContainer) };
    });
    assert.deepEqual(caret, { onRoot: false, inBody: true }, "the caret is inside a line, not on the body itself");
    await app.type("XYZ");
    await app.press("enter");
    await app.type("Q");
    const shape = await bodyShape(app);
    assert.deepEqual(shape.lines, ["Hello Ana there", "second line of textXYZ", "Q"], `typing went on at the end of the text: ${JSON.stringify(shape)}`);
    assert.equal(shape.sigTopLevel, true, "the signature is still its own block");
    assert.equal(shape.sigNested, false, "the signature never ends up inside a typed line");
  });
}

test("⌘Z in the body after a result, when something else changed since (⌘B elsewhere, a typed word), is the editor's own undo; the round stays", { covers: ["aiBar.bodyUndo@composer", "aiBar.result@ai-bar"] }, async (app) => {
  await writeBody(app, ["Keep this line.", "We could maybe perhaps meet sometime on Friday if that works for you."]);
  await selectInBody(app, "We could maybe perhaps meet sometime on Friday if that works for you.");
  await waitQuick(app);
  await app.press("mod+1");
  await app.until((s) => s.aiBar === "result:selection", "shortened", 10000);
  const region = await ai.region(app);
  // ⌘B on the other line, then ⌘Z in the body: the bold goes, the round stays.
  await selectInBody(app, "Keep this");
  await app.press("mod+b");
  await waitDom(app, () => /<(b|strong)\b[^>]*>Keep this<\/(b|strong)>/.test(document.querySelector("section.composer .ed-body").innerHTML), "bold");
  await app.press("mod+z");
  await waitDom(app, () => !/<(b|strong)\b/.test(document.querySelector("section.composer .ed-body").innerHTML), "⌘Z undid the bold");
  assert.equal((await app.state()).aiBar, "result:selection", "the round was not undone");
  assert.equal(await ai.region(app), region, "the region still holds the round's text");
  // Typed text outside the region: ⌘Z takes it out, the round stays.
  await selectInBody(app, "Keep this line.");
  await app.eval(() => getSelection().collapseToEnd());
  await app.type(" oops");
  await app.press("mod+z");
  await waitDom(app, () => !/oops/.test(document.querySelector("section.composer .ed-body").textContent), "⌘Z undid the typing");
  assert.equal((await app.state()).aiBar, "result:selection", "the round still stands");
  assert.equal(await ai.region(app), region);
  // Nothing else changed now: ⌘Z in the body undoes the round (prompt again, text back).
  await app.press("mod+z");
  await app.until((s) => s.aiBar === "prompt:selection", "⌘Z undid the round");
  assert.match(await dom.body(app), /We could maybe perhaps meet sometime on Friday/);
});

test("Quick bar: a selection in the body shows Shorten · Lengthen · Fix grammar · Tone · Ask AI under it; ⌘1 shortens exactly that selection", { covers: ["aiBar.quickBar@composer"] }, async (app) => {
  await writeBody(app, ["Keep this.", "We could maybe perhaps meet sometime on Friday if that works for you."]);
  await selectInBody(app, "We could maybe perhaps meet sometime on Friday if that works for you.");
  const q = await waitQuick(app);
  assert.deepEqual(q.buttons, ["Shorten", "Lengthen", "Fix grammar", "Tone ▸", "Ask AI…"]);
  const sel = await app.eval(() => getSelection().getRangeAt(0).getBoundingClientRect().toJSON());
  assert.ok(q.rect.top >= sel.bottom - 1 || q.rect.bottom <= sel.top + 1, "under (or above) the selection, not over it");
  assert.equal((await app.state()).focus?.label, "Message", "focus stays in the body");
  await app.press("mod+1");
  await app.until((s) => s.aiBar === "result:selection", "shortened", 10000);
  assert.match(await dom.body(app), /^Keep this\. /, "the other paragraph is untouched");
  assert.ok((await ai.region(app)).split(/\s+/).length < 13, "the selection got shorter");
});

test("Quick bar: Esc hides it (the composer stays); typing replaces the selection and hides it; never in the signature or quote; Ask AI opens the card", { covers: ["aiBar.quickBar@composer"] }, async (app) => {
  await CTX.reply(app);
  await app.type("Pay $4,000 now.");
  await selectInBody(app, "$4,000");
  await waitQuick(app);
  await app.press("escape");
  await waitDom(app, () => !document.querySelector(".ai-quick"), "Esc hid it");
  assert.ok((await app.state()).composer, "Esc did not close the composer");
  await selectInBody(app, "now");
  await waitQuick(app);
  await app.type("today");
  await waitDom(app, () => !document.querySelector(".ai-quick"), "typing hid it");
  assert.match(await dom.body(app), /^Pay \$4,000 today\./, "typing replaced the selection as normal");
  await app.eval(() => {
    const q = document.querySelector("section.composer [data-peregrine-quote] blockquote");
    const r = document.createRange();
    r.selectNodeContents(q);
    getSelection().removeAllRanges();
    getSelection().addRange(r);
  });
  await sleep(150);
  assert.equal(await app.eval(() => !!document.querySelector(".ai-quick")), false, "no quick bar in the quoted history");
  await selectInBody(app, "$4,000");
  await waitQuick(app);
  await app.page.click(".ai-quick .ai-quick-btn--ask");
  await app.until((s) => s.aiBar === "prompt:selection", "Ask AI opened the card on that selection");
  assert.equal(await ai.highlight(app), "$4,000");
});

/** Select from the start of `from` to the end of `to` (each the first occurrence, in text
 *  nodes that may differ: across paragraphs or formatting), like a drag would. */
async function selectAcross(app, from, to) {
  await app.eval(([a, b]) => {
    const body = document.querySelector("section.composer .ed-body");
    body.focus();
    const find = (n, after) => {
      const w = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
      for (let t = w.nextNode(); t; t = w.nextNode()) {
        if (after && !(after.node === t || after.node.compareDocumentPosition(t) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
        const i = t.data.indexOf(n);
        if (i >= 0) return { node: t, i };
      }
      throw new Error(`not in the body: ${n}`);
    };
    const s = find(a);
    const e = find(b, s);
    const r = document.createRange();
    r.setStart(s.node, s.i);
    r.setEnd(e.node, e.i + b.length);
    getSelection().removeAllRanges();
    getSelection().addRange(r);
  }, [from, to]);
  await app.settle(60);
}

const count = (hay, needle) => hay.split(needle).length - 1;

test("A selection across two paragraphs is rewritten once (nothing left behind or doubled); undo and Esc give the body back byte for byte", { covers: ["aiBar.draftEnter@ai-bar", "aiBar.undo@ai-bar"] }, async (app) => {
  await writeBody(app, ["Alpha one two.", "Beta three four.", "Gamma five."]);
  const original = await ai.bodyHtml(app);
  await selectAcross(app, "one two.", "Beta three");
  await app.press("mod+j");
  await app.until((s) => s.aiBar === "prompt:selection", "selection");
  assert.equal(await ai.scope(app), "Selection · 4 words");
  await app.type("replace one with ONE");
  await app.press("enter");
  await app.until((s) => s.aiBar === "result:selection", "round 1", 10000);
  const body = await dom.body(app);
  assert.equal(count(body, "Beta three"), 1, `the second paragraph's part is not left behind (${body})`);
  assert.match(body, /^Alpha ONE two\. ?Beta three four\. Gamma five\./);
  assert.match(await ai.region(app), /ONE two\.\s*Beta three/);
  // A second round on the merged region, then undo both.
  await app.type("replace Beta with BETA");
  await app.press("enter");
  await waitDom(app, () => /Round 2 ·/.test(document.querySelector(".ai-status-line")?.textContent ?? ""), "round 2", 10000);
  assert.equal(count(await dom.body(app), "BETA three"), 1);
  await app.press("mod+z");
  await waitDom(app, () => /Round 1 ·/.test(document.querySelector(".ai-status-line")?.textContent ?? ""), "round 1 again");
  await app.press("mod+z");
  await app.until((s) => s.aiBar === "prompt:selection", "back to the prompt");
  assert.equal(count(await dom.body(app), "Beta three"), 1, "undo does not add the paragraph a second time");
  await app.press("escape");
  await app.until((s) => s.aiBar === null, "closed");
  assert.equal(await ai.bodyHtml(app), original, "byte for byte");
  // ⌘1 on the same kind of selection, then Esc while it streams: the body is back too.
  await selectAcross(app, "one two.", "Beta three");
  await app.press("mod+j");
  await app.press("mod+1");
  await app.until((s) => s.aiBar === "streaming:selection", "streaming");
  await app.press("escape");
  await app.until((s) => s.aiBar === "prompt:selection", "stopped");
  await app.press("escape");
  await app.until((s) => s.aiBar === null, "closed");
  assert.equal(await ai.bodyHtml(app), original, "stop restores it byte for byte");
});

test("A selection across the edge of bold text: the old text is replaced, not kept next to the new; Discard all restores the formatting", { covers: ["aiBar.draftEnter@ai-bar", "aiBar.undo@ai-bar"] }, async (app) => {
  await writeBody(app, ["Alpha bold words then plain tail here."]);
  await selectInBody(app, "bold words");
  await app.press("mod+b");
  await app.eval(() => getSelection().collapseToEnd());
  const original = await ai.bodyHtml(app);
  assert.match(original, /<(b|strong)>bold words<\/(b|strong)>/);
  await selectAcross(app, "words", "plain tail");
  await app.press("mod+j");
  await app.until((s) => s.aiBar === "prompt:selection", "selection");
  await app.type("replace plain with fancy");
  await app.press("enter");
  await app.until((s) => s.aiBar === "result:selection", "round 1", 10000);
  const body = await dom.body(app);
  assert.match(body, /^Alpha bold words then fancy tail here\. /, "rewritten in place");
  assert.equal(count(body, "tail"), 1, `nothing left over (${body})`);
  await app.press("mod+alt+z");
  await app.until((s) => s.aiBar === null && s.toasts.some((t) => /AI changes discarded/.test(t)), "discarded");
  assert.equal(await ai.bodyHtml(app), original, "byte for byte, bold included");
});

test("Enter inside a result splits the region (WebKit clones its span): the next round rewrites both parts once; undo restores each step", { covers: ["aiBar.result@ai-bar", "aiBar.undo@ai-bar"] }, async (app) => {
  await writeBody(app, ["Hello there.", "We could meet on Friday if that works for you."]);
  const original = await ai.bodyHtml(app);
  await selectInBody(app, "We could meet on Friday if that works for you.");
  await app.press("mod+j");
  await app.type("replace Friday with Monday");
  await app.press("enter");
  await app.until((s) => s.aiBar === "result:selection", "round 1", 10000);
  // Click into the region after "Monday" and press Enter: the paragraph (and the region) splits.
  await app.eval(() => {
    const w = document.querySelector("section.composer [data-pg-ai-region]");
    const t = [...w.childNodes].find((n) => n.nodeType === 3 && n.data.includes("Monday"));
    const r = document.createRange();
    r.setStart(t, t.data.indexOf("Monday") + "Monday".length);
    r.collapse(true);
    document.querySelector("section.composer .ed-body").focus();
    getSelection().removeAllRanges();
    getSelection().addRange(r);
  });
  await app.press("enter");
  const split = await ai.bodyHtml(app);
  assert.ok(count(split, "data-pg-ai-region") >= 1);
  await app.press("mod+j");
  assert.ok((await ai.field(app)).focused);
  await app.type("replace Monday with Tuesday");
  await app.press("enter");
  await waitDom(app, () => /Round 2 ·/.test(document.querySelector(".ai-status-line")?.textContent ?? ""), "round 2", 10000);
  const body = await dom.body(app);
  assert.equal(count(body, "if that works for you"), 1, `nothing doubled (${body})`);
  assert.match(body, /We could meet on Tuesday/);
  await app.press("mod+z");
  await waitDom(app, () => /Round 1 ·/.test(document.querySelector(".ai-status-line")?.textContent ?? ""), "round 1 again");
  const back = await dom.body(app);
  assert.equal(count(back, "if that works for you"), 1, `undo does not double it either (${back})`);
  assert.match(back, /We could meet on Monday/);
  await app.press("mod+z");
  await app.until((s) => s.aiBar === "prompt:selection", "back to the prompt");
  await app.press("escape");
  await app.until((s) => s.aiBar === null, "closed");
  assert.equal(await ai.bodyHtml(app), original, "the body from before round 1, byte for byte");
});

test("Error: a new instruction typed after a failed round runs (↵ is not stuck on the old retry); an unchanged field retries", { covers: ["aiBar.errorEnter@ai-bar"] }, async (app) => {
  await writeBody(app, ["Pay $4,000 now."]);
  await selectInBody(app, "Pay $4,000 now.");
  await app.press("mod+j");
  await app.until((s) => s.aiBar === "prompt:selection", "selection");
  await app.eval(() => window.__peregrineMock.aiFailNext("rate-limited"));
  await app.press("mod+3");
  await app.until((s) => s.aiBar === "error:selection", "error", 10000);
  await app.type("replace now with today");
  await app.press("enter");
  await app.until((s) => s.aiBar === "result:selection", "the typed instruction ran", 10000);
  assert.equal(await ai.region(app), "Pay $4,000 today.", "not the failed chip");
  await app.eval(() => window.__peregrineMock.aiFailNext("rate-limited"));
  await app.type("replace today with tomorrow");
  await app.press("enter");
  await app.until((s) => s.aiBar === "error:selection", "error in a refine", 10000);
  assert.equal(await ai.region(app), "Pay $4,000 today.", "the result is back while the error shows");
  await app.press("enter");
  await app.until((s) => s.aiBar === "streaming:selection" || s.aiBar === "result:selection", "unchanged field: ↵ retried", 10000);
  await waitDom(app, () => /Round 2 ·/.test(document.querySelector(".ai-status-line")?.textContent ?? ""), "round 2", 10000);
  assert.equal(await ai.region(app), "Pay $4,000 tomorrow.");
});

test("A refine that changes nothing says so in the result (no round added)", { covers: ["aiBar.result@ai-bar"] }, async (app) => {
  await writeBody(app, ["The total is 100 dollars."]);
  await app.press("mod+j");
  await app.until((s) => s.aiBar === "prompt:email", "whole email");
  await app.type("replace 100 with 4,200");
  await app.press("enter");
  await app.until((s) => s.aiBar === "result:email", "round 1", 10000);
  await app.type("replace zebra with lion");
  await app.press("enter");
  await app.until((s) => s.aiBar === "streaming:email", "refining");
  await app.until((s) => s.aiBar === "result:email", "back in the result", 10000);
  assert.match(await ai.status(app), /No changes\. Try a more specific instruction\./);
  assert.equal((await ai.field(app)).value, "replace zebra with lion", "the instruction stays to edit");
  await app.type("!");
  assert.match(await ai.status(app), /^Round 1 ·/, "typing clears the notice; still round 1");
});

test("⌘R then Esc while the retry streams: the result it was retrying stays (nothing lost); a failed retry keeps it too", { covers: ["aiBar.result@ai-bar"] }, async (app) => {
  await insertDraft(app);
  const r1 = await ai.region(app);
  assert.ok(r1.trim().length > 0);
  await app.press("mod+r");
  await app.until((s) => s.aiBar === "streaming:draft", "retrying");
  await app.press("escape");
  await app.until((s) => s.aiBar === "result:draft", "stopped: back in the result");
  assert.equal(await ai.region(app), r1, "the written draft is still there");
  assert.match(await ai.status(app), /^Written ·/);
  await app.eval(() => window.__peregrineMock.aiFailNext("rate-limited"));
  await app.press("mod+r");
  await app.until((s) => s.aiBar === "error:draft", "the retry failed", 10000);
  assert.equal(await ai.region(app), r1, "still there");
  await app.press("escape");
  await app.until((s) => s.aiBar === null, "closed (kept)");
  assert.ok((await dom.body(app)).startsWith(r1.replace(/\s+/g, " ").trim()), "the kept text is the draft");
});

test("Switching From while an AI round streams is refused (it would rewrite the body under the stream)", { covers: ["aiBar.draftEnter@ai-bar"] }, async (app) => {
  // A body long enough that the round is still streaming when From is clicked. Typed key by key
  // it took 10 s here and over 20 s on CI (the case timed out mid-typing): one insertText puts
  // the same text in (a real input event; the typing itself is covered elsewhere).
  await writeBody(app, ["Item 0 costs 100 dollars."]);
  await app.page.keyboard.insertText(Array.from({ length: 29 }, (_, i) => ` Item ${i + 1} costs 100 dollars.`).join(""));
  await waitDom(app, () => /Item 29 costs 100 dollars\./.test(document.querySelector("section.composer .ed-body")?.textContent ?? ""), "the whole body is in");
  await app.press("mod+j");
  await app.until((s) => s.aiBar === "prompt:email", "whole email");
  await app.type("replace 100 with 4,200");
  const from0 = await app.eval(() => document.querySelector("section.composer .from-btn .from-email")?.textContent);
  await app.press("enter");
  await app.until((s) => s.aiBar === "streaming:email", "streaming");
  await app.page.click("section.composer .from-btn");
  await app.press("down", "enter");
  assert.match(await app.eval(() => document.querySelector("section.composer")?.textContent ?? ""), /AI is still writing/);
  assert.equal(await app.eval(() => document.querySelector("section.composer .from-btn .from-email")?.textContent), from0, "From did not change");
  await app.until((s) => s.aiBar === "result:email", "the round finished undisturbed", 10000);
  assert.ok(!(await ai.region(app)).includes("100 dollars"), "every occurrence rewritten");
});

test("⌘J scrolls the selection into view above the card; the quick bar follows a scroll or hides", { covers: ["ai.compose@composer", "aiBar.quickBar@composer"] }, async (app) => {
  await app.page.setViewportSize({ width: 1280, height: 700 });
  await CTX.composer(app);
  await app.eval(() => {
    const b = document.querySelector("section.composer .ed-body");
    b.innerHTML = Array.from({ length: 40 }, (_, i) => `<div>Line ${i + 1} has some words in it.</div>`).join("");
    b.dispatchEvent(new Event("input", { bubbles: true }));
  });
  // The selection, or (once focus is in the card's field) the scope the card shows.
  const visible = () =>
    app.eval(() => {
      const h = globalThis.CSS?.highlights?.get("pg-ai-scope");
      const range = h ? [...h][0] : getSelection().getRangeAt(0);
      const r = range.getBoundingClientRect();
      const v = document.querySelector("section.composer .ed-wrap").getBoundingClientRect();
      return r.top >= v.top - 1 && r.bottom <= v.bottom + 1;
    });
  await app.eval(() => {
    const w = document.querySelector("section.composer .ed-wrap");
    w.scrollTop = w.scrollHeight;
  });
  await selectInBody(app, "Line 40 has");
  assert.ok(await visible(), "the last line is on screen before ⌘J");
  await app.press("mod+j");
  await app.until((s) => s.aiBar === "prompt:selection", "selection");
  await app.settle(30);
  assert.ok(await visible(), "the selection is still on screen with the card open");
  await app.press("escape");
  await app.until((s) => s.aiBar === null, "closed");
  // Quick bar: select line 3, scroll the body; the bar never floats over other lines.
  await app.eval(() => (document.querySelector("section.composer .ed-wrap").scrollTop = 0));
  await selectInBody(app, "Line 3 has some");
  await waitQuick(app);
  await app.eval(() => (document.querySelector("section.composer .ed-wrap").scrollTop = 120));
  await app.settle(80);
  const q = await ai.quick(app);
  const sel = await app.eval(() => getSelection().getRangeAt(0).getBoundingClientRect().toJSON());
  if (q) assert.ok(q.rect.top >= sel.bottom - 1 || q.rect.bottom <= sel.top + 1, `the bar moved with the selection (${JSON.stringify(q.rect)} vs ${JSON.stringify(sel)})`);
  await app.eval(() => (document.querySelector("section.composer .ed-wrap").scrollTop = 600));
  await waitDom(app, () => !document.querySelector(".ai-quick"), "scrolled out of view: hidden");
});

test("Tone menu with text already in the field: ↵ picks the highlighted tone and the text goes along as an instruction", { covers: ["aiBar.tones@ai-bar"] }, async (app) => {
  await writeBody(app, ["We can meet on Friday."]);
  await selectInBody(app, "We can meet on Friday.");
  await app.press("mod+j");
  await app.until((s) => s.aiBar === "prompt:selection", "selection");
  await app.type("keep the dates");
  await app.press("mod+4");
  assert.equal((await ai.tones(app))?.active, 0);
  await app.press("enter");
  await app.until((s) => s.aiBar === "result:selection", "toned", 10000);
  assert.match(await ai.region(app), /Hope you're doing well/, "Friendly was applied, not a tone called 'keep the dates'");
});

test("Narrow window: the quick bar fits (Ask AI… reachable); the tone menu does not push the field out of the card", { covers: ["aiBar.quickBar@composer", "aiBar.tones@ai-bar"] }, async (app) => {
  await app.page.setViewportSize({ width: 420, height: 760 });
  await writeBody(app, ["We could maybe perhaps meet sometime on Friday if that works for you."]);
  await selectInBody(app, "meet sometime");
  const q = await waitQuick(app);
  const vw = await app.eval(() => innerWidth);
  assert.ok(q.rect.left >= 0 && q.rect.right <= vw, `inside the window (${JSON.stringify(q.rect)})`);
  const ask = await app.eval(() => { const b = document.querySelector(".ai-quick .ai-quick-btn--ask").getBoundingClientRect(); const q = document.querySelector(".ai-quick").getBoundingClientRect(); return b.left >= q.left - 1 && b.right <= q.right + 1 && b.width > 20; });
  assert.ok(ask, "Ask AI… is fully visible");
  await app.page.click(".ai-quick .ai-quick-btn--ask");
  await app.until((s) => s.aiBar === "prompt:selection", "card");
  const field0 = await app.eval(() => document.querySelector(".ai-bar textarea.ai-input").getBoundingClientRect().toJSON());
  await app.press("mod+4");
  assert.ok(await ai.tones(app), "menu open");
  const r = await app.eval(() => ({ f: document.querySelector(".ai-bar textarea.ai-input").getBoundingClientRect().toJSON(), c: document.querySelector(".ai-bar").getBoundingClientRect().toJSON(), m: document.querySelector(".ai-tone-menu").getBoundingClientRect().toJSON() }));
  assert.equal(Math.round(r.f.top), Math.round(field0.top), "the field did not move");
  assert.ok(r.f.top >= r.c.top && r.f.bottom <= r.c.bottom + 1, "the field is inside the card");
  assert.ok(r.m.bottom <= r.c.top + 1 && r.m.top >= 0, `the menu is above the card, on screen (${JSON.stringify(r.m)})`);
  await app.type("calm");
  assert.equal((await ai.field(app)).value, "calm");
});

/** Poll a page-side predicate. */
async function waitDom(app, fn, what, timeout = 4000, arg) {
  const t0 = Date.now();
  while (!(await app.eval(fn, arg).catch(() => false))) {
    if (Date.now() - t0 > timeout) throw new Error(`Timed out waiting for: ${what}`);
    await sleep(25);
  }
}

async function waitQuick(app) {
  await waitDom(app, () => { const q = document.querySelector(".ai-quick"); return !!q && q.style.visibility === "visible"; }, "the quick bar");
  return ai.quick(app);
}

/** The instruction box: its text, size and the line under it. */
const aiBox = (app) =>
  app.eval(() => {
    const t = document.querySelector(".ai-bar textarea.ai-input");
    if (!t) return null;
    const line = parseFloat(getComputedStyle(t).lineHeight) || 20;
    return {
      value: t.value,
      focused: document.activeElement === t,
      clientHeight: t.clientHeight,
      scrollHeight: t.scrollHeight,
      lines: Math.round((t.clientHeight - 8) / line),
      clipped: t.scrollWidth > t.clientWidth + 1,
      styleLine: document.querySelector(".ai-bar .ai-style-line")?.textContent.replace(/\s+/g, " ").trim() ?? null,
      switches: document.querySelectorAll(".ai-bar input[type=checkbox]").length,
    };
  });

test("Draft: long instructions wrap and the box grows; ⇧↵ is a new line; past 6 lines it scrolls; ↵ writes", { covers: ["aiBar.draftNewline@ai-bar", "aiBar.draftEnter@ai-bar"] }, async (app) => {
  await draftBar(app);
  let b = await aiBox(app);
  assert.equal(b.lines, 1, "one line when empty");
  assert.equal(b.switches, 0, "no 'Use my writing style' switch in the card");
  assert.match(b.styleLine ?? "", /Using your writing style/, `the card says the draft uses your style (${b.styleLine})`);
  const long = "Thank them for the detailed update on the shipment, confirm we can take delivery on Friday morning, and ask whether the customs paperwork has been filed";
  await app.type(long);
  b = await aiBox(app);
  assert.equal(b.value, long);
  assert.ok(b.lines >= 2, `long text wraps over several lines (${b.lines})`);
  assert.ok(b.scrollHeight <= b.clientHeight + 1 && !b.clipped, `everything typed is visible (${b.scrollHeight} vs ${b.clientHeight})`);
  await app.press("shift+enter");
  await app.type("Keep it short.");
  b = await aiBox(app);
  assert.equal((await app.state()).aiBar, "prompt:draft", "⇧↵ did not start the draft");
  assert.ok(b.value.endsWith("\nKeep it short."), "⇧↵ made a new line");
  for (let i = 0; i < 6; i++) {
    await app.press("shift+enter");
    await app.type(`Line ${i}`);
  }
  b = await aiBox(app);
  assert.equal(b.lines, 6, `the box stops growing at 6 lines (${b.lines})`);
  assert.ok(b.scrollHeight > b.clientHeight, "and scrolls past that");
  await app.press("enter");
  await app.until((s) => s.aiBar === "streaming:draft", "↵ writes");
  await app.until((s) => s.aiBar === "result:draft", "written", 10000);
});

test("Draft: Esc with instructions typed closes the card; the composer stays; ⌘J brings the instruction back", { covers: ["aiBar.escape@ai-bar"] }, async (app) => {
  await draftBar(app);
  await app.type("a two line instruction");
  await app.press("shift+enter");
  await app.type("second line");
  await app.press("escape");
  const s = await app.until((x) => x.aiBar === null, "Esc closed the card");
  assert.ok(s.composer, "composer still open");
  assert.equal(s.focus?.label, "Message", "focus back in the body");
  await app.press("mod+j");
  await app.until((x) => x.aiBar === "prompt:draft", "reopened");
  assert.equal((await ai.field(app)).value, "a two line instruction\nsecond line", "the typed instruction was remembered");
});

/** Tab from the instruction box to the style line's link (Settings → AI / Set up…). */
async function tabToStyleLink(app) {
  for (let i = 0; i < 4; i++) {
    if (await app.eval(() => document.activeElement?.classList.contains("ai-link"))) return;
    await app.press("tab");
  }
  assert.ok(await app.eval(() => document.activeElement?.classList.contains("ai-link")), "Tab reaches the style line's link");
}

test("AI card: Enter on 'Set up your writing style' opens Settings, not the draft", { covers: ["aiBar.draftEnter@ai-bar"] }, async (app) => {
  await draftBar(app);
  const b = await aiBox(app);
  assert.match(b.styleLine ?? "", /Set up your writing style/, `no profile yet (${b.styleLine})`);
  await app.type("say thanks");
  await tabToStyleLink(app);
  await app.press("enter");
  await app.until((s) => s.dialogs.includes("Settings"), "Enter on the link opens Settings");
  const s = await app.state();
  assert.notEqual(s.aiBar, "streaming:draft", "the draft did not start");
  assert.notEqual(s.aiBar, "result:draft", "nothing was written");
});

test("AI card: the instruction box re-fits when the window narrows (nothing clipped)", { covers: ["aiBar.draftNewline@ai-bar"] }, async (app) => {
  await draftBar(app);
  await app.type("Thank them for the detailed update on the shipment, confirm we can take delivery on Friday morning, and ask whether the customs paperwork has been filed already");
  let b = await aiBox(app);
  assert.ok(b.scrollHeight <= b.clientHeight + 1, "all visible at 1440");
  await app.page.setViewportSize({ width: 700, height: 900 });
  await app.settle(150);
  b = await aiBox(app);
  assert.ok(b.lines > 2, `more lines when narrower (${b.lines})`);
  assert.ok(b.scrollHeight <= b.clientHeight + 1, `still all visible at 700 (${b.scrollHeight} vs ${b.clientHeight})`);
});

/** How much of the composer is in view: the body's visible height and where Send sits. */
const composerRoom = (app) =>
  app.eval(() => {
    const c = document.querySelector("section.composer");
    const w = c.querySelector(".ed-wrap").getBoundingClientRect();
    const bar = c.querySelector(".ai-bar").getBoundingClientRect();
    const send = c.querySelector(".cmp-send").getBoundingClientRect();
    const cr = c.getBoundingClientRect();
    const t = c.querySelector(".ai-bar textarea");
    const go = c.querySelector(".ai-bar .ai-btn--go")?.getBoundingClientRect();
    const tr = t?.getBoundingClientRect();
    const inView = (r) => !!r && r.width > 0 && r.right <= innerWidth + 0.5 && r.left >= -0.5 && r.bottom <= innerHeight + 0.5;
    return {
      bodyVisible: Math.max(0, Math.min(w.bottom, bar.top, cr.bottom, innerHeight) - Math.max(w.top, cr.top, 0)),
      sendInView: send.bottom <= innerHeight && send.bottom <= cr.bottom + 0.5 && inView(send),
      barInside: bar.bottom <= cr.bottom + 0.5,
      fieldInView: inView(tr) && tr.width >= 60,
      goInView: inView(go),
      hScroll: document.documentElement.scrollWidth > innerWidth + 1,
      shaved: t ? (t.clientHeight - 8) % 20 : 0,
    };
  });

test("AI card in a short window (720×480) with a long Cc: the body, the field, its button and Send stay in view", { covers: ["aiBar.draftNewline@ai-bar"], query: { bigcc: "130" } }, async (app) => {
  await app.page.setViewportSize({ width: 720, height: 480 });
  await app.openThread();
  await app.press("enter");
  await app.until((s) => s.composer?.title === "Reply all", "Reply all composer");
  await app.page.click("section.composer .ed-body > div:first-child");
  await app.press("mod+j");
  await app.until((s) => s.aiBar === "prompt:draft", "AI card");
  for (let i = 0; i < 8; i++) {
    await app.type(`Instruction line ${i} with a few words`);
    await app.press("shift+enter");
  }
  let r = await composerRoom(app);
  assert.ok(r.sendInView && r.barInside && r.fieldInView && r.goInView, `Send, field and button in view (${JSON.stringify(r)})`);
  assert.ok(r.bodyVisible >= 40, `the body keeps some room (${r.bodyVisible}px)`);
  assert.equal(r.shaved, 0, "the box shows whole lines");
  const b = await aiBox(app);
  assert.ok(b.scrollHeight > b.clientHeight, "the instructions scroll instead");
  await app.page.focus('section.composer input[aria-label="Cc"]');
  await app.settle(150);
  r = await composerRoom(app);
  assert.ok(r.sendInView && r.barInside, `with Cc open: Send and the card still inside (${JSON.stringify(r)})`);
  assert.ok(r.bodyVisible >= 16, `with Cc open: the body still shows (${r.bodyVisible}px)`);
  await app.page.focus(".ai-bar textarea");
  await app.settle(150);
  r = await composerRoom(app);
  assert.ok(r.sendInView && r.barInside && r.bodyVisible >= 40, `Cc folded again (${JSON.stringify(r)})`);
  assert.ok(await app.eval(() => !document.querySelector(".ed-tools")?.offsetParent), "the formatting toolbar steps aside in a short window while the card is up");
  await app.press("escape");
  await app.until((s) => s.aiBar === null, "card closed");
  assert.ok(await app.eval(() => !!document.querySelector(".ed-tools")?.offsetParent), "and is back once it closes");
});

test("AI card at 400px wide, in a result: field, button, chips row and Send all in view, no sideways scroll", { covers: ["aiBar.result@ai-bar"] }, async (app) => {
  await app.page.setViewportSize({ width: 400, height: 760 });
  await writeBody(app, ["We could maybe perhaps meet sometime on Friday if that works for you."]);
  await selectInBody(app, "We could maybe perhaps meet sometime on Friday if that works for you.");
  await app.press("mod+j");
  await app.until((s) => s.aiBar === "prompt:selection", "selection");
  let r = await composerRoom(app);
  assert.ok(r.fieldInView && r.goInView && r.sendInView && !r.hScroll, `prompt at 400px (${JSON.stringify(r)})`);
  await app.press("mod+1");
  await app.until((s) => s.aiBar === "result:selection", "result", 10000);
  r = await composerRoom(app);
  assert.ok(r.fieldInView && r.goInView && r.sendInView && !r.hScroll, `result at 400px (${JSON.stringify(r)})`);
  assert.ok(await app.eval(() => { const c = document.querySelector(".ai-chips").getBoundingClientRect(); return c.width > 0 && c.right <= innerWidth + 0.5; }), "the chip row fits (it scrolls inside itself)");
});

test("AI card follows Settings → AI 'Write in my style'; the old per-bar switch's off migrates once", { covers: ["ai.compose@composer"], init: () => localStorage.setItem("pg.ai.useVoice", "0") }, async (app) => {
  await draftBar(app);
  const b = await aiBox(app);
  assert.match(b.styleLine ?? "", /Writing style off/, `migrated off (${b.styleLine})`);
  assert.equal(await app.eval(() => localStorage.getItem("pg.ai.useVoice")), null, "the old key is gone");
  await tabToStyleLink(app);
  await app.press("enter");
  await app.until((s) => s.dialogs.includes("Settings"), "Enter on the link opens Settings");
  await waitDom(app, () => !!document.querySelector('input[aria-label="Write in my style"]'), "the Write in my style switch");
  assert.equal(await app.eval(() => document.querySelector('input[aria-label="Write in my style"]').checked), false, "shown off");
  await app.eval(() => document.querySelector('input[aria-label="Write in my style"]').click());
  await waitDom(app, () => document.querySelector('input[aria-label="Write in my style"]').checked, "on again");
});

test("AI bar error with no default model: ↵ opens Settings → AI (one dialog, cursor in the model search); Esc twice closes it, the composer stays", { covers: ["aiBar.errorEnter@ai-bar", "ai.settings@ai-card"], query: { ai: "key" } }, async (app) => {
  await CTX.composer(app);
  await app.press("mod+j");
  await app.until((s) => s.aiBar === "error:draft", "no-model error at once");
  await app.press("enter");
  let s = await app.until((x) => only(x, SETTINGS) && x.settingsSection === "AI", "Settings → AI, no other dialog");
  s = await app.until((x) => /^Search .* models$/.test(x.focus?.label ?? ""), "cursor in the model search");
  await app.press("escape");
  await app.until((x) => only(x, SETTINGS) && !x.focus?.editable, "first Esc leaves the field");
  await app.press("escape");
  s = await app.until((x) => !x.dialogs.length, "second Esc closes Settings");
  assert.ok(s.composer, "the composer is still open");
});

/** After Settings → AI closed over a conversation `opened` from the cursor row (`row`, taken
 *  before it opened): Esc to the list and check the row was not starred / marked unread behind
 *  Settings (the hidden list shows no flags while the conversation is open). */
async function rowUntouched(app, row) {
  await app.press("escape");
  const s = await app.until((x) => !x.thread && x.cursor?.id === row.id, "back on the row in the list");
  assert.equal(s.cursor.unread, false, "U did not mark it unread behind Settings");
  assert.equal(s.cursor.starred, row.starred, "S did not star it behind Settings");
  assert.equal(s.cursor.muted, row.muted, "M did not mute it behind Settings");
}

/** Settings → AI opened from a card, with focus taken off its field: list keys must do nothing. */
async function listKeysInertOverAiSettings(app, threadId) {
  await app.blur();
  // openFlags: the open conversation's unread / star / mute, so S or U acting on it shows.
  const pick = (x) => ({ thread: x.thread?.id ?? null, flags: x.openFlags, dialogs: x.dialogs, section: x.settingsSection, rows: x.rows.map((r) => r.id).slice(0, 6), composer: x.composer?.title ?? null });
  for (const k of ["j", "k", "e", "#", "s", "u", "c", "r"]) await app.unchanged(() => app.press(k), pick, `${k} behind Settings → AI`, 200);
  const s = await app.state();
  assert.equal(s.thread?.id ?? null, threadId);
}

test("Summary card 'Choose a model': Settings → AI with the cursor in the model search; J/E/#/S do nothing behind it; Esc goes back to the conversation", { covers: ["ai.settings@ai-card"], query: { ai: "key", reject: "0" } }, async (app) => {
  const row = (await app.state()).cursor;
  const t = await app.openThread();
  await app.press("shift+s");
  await app.until((x) => x.summary === "error", "no-model card");
  await app.click("section.ai-sum [data-ai-next]");
  await app.until((x) => only(x, SETTINGS) && x.settingsSection === "AI", "Settings → AI, no standalone AI panel");
  await app.until((x) => /^Search .* models$/.test(x.focus?.label ?? ""), "cursor in the model search");
  await listKeysInertOverAiSettings(app, t.thread.id);
  await app.press("escape");
  const s = await app.until((x) => !x.dialogs.length, "Esc closes Settings");
  assert.equal(s.thread?.id, t.thread.id, "back to the same conversation");
  if ((await app.state()).summary) await app.press("escape");
  await rowUntouched(app, row);
});

test("Summary card 'AI settings' (key refused): Settings → AI with the cursor on Replace… (↵ opens the key field); list keys do nothing behind it", { covers: ["ai.settings@ai-card"], query: { aierror: "invalid-key", reject: "0" } }, async (app) => {
  const row = (await app.state()).cursor;
  const t = await app.openThread();
  await app.press("shift+s");
  await app.until((x) => x.summary === "error", "key-refused card", 10_000);
  await app.click("section.ai-sum [data-ai-next]");
  await app.until((x) => only(x, SETTINGS) && x.settingsSection === "AI", "Settings → AI");
  await app.settle(100);
  assert.match(await app.eval(() => document.activeElement?.textContent ?? ""), /Replace/, "cursor on Replace…");
  await app.press("enter");
  await app.settle(100);
  assert.equal(await app.eval(() => document.activeElement?.getAttribute("type")), "password", "↵ opens the key field with the cursor in it");
  await listKeysInertOverAiSettings(app, t.thread.id);
  await app.press("escape");
  await app.until((x) => !x.dialogs.length, "Esc closes Settings");
  if ((await app.state()).summary) await app.press("escape");
  await rowUntouched(app, row);
});

test("⇧A toast 'AI settings' clicked over Settings: Settings switches to AI (never a second panel under it); Esc closes", { covers: ["ai.settings@ai-card"], query: { ai: null } }, async (app) => {
  await app.press("shift+a");
  await app.until((x) => x.toasts.some((t) => /ask your inbox/i.test(t)), "toast with an AI settings action");
  await app.press("mod+,");
  await app.until((x) => only(x, SETTINGS) && x.settingsSection === "Accounts", "Settings on Accounts");
  await app.click(".toasts .toast-action");
  let s = await app.until((x) => only(x, SETTINGS) && x.settingsSection === "AI", "Settings → AI in place");
  await app.until((x) => x.focus?.editable, "cursor in the key field");
  await app.press("escape", "escape");
  s = await app.until((x) => !x.dialogs.length, "closed");
  assert.equal(s.title, "Inbox");
});

// ════════════════════════════════════════════════════════════════════════
// ai.summarize (⇧S)
// ════════════════════════════════════════════════════════════════════════

test("⇧S in the list: toast 'Open a conversation to summarise it', no card", { covers: ["ai.summarize@list"] }, async (app) => {
  await app.press("shift+s");
  const s = await app.until((x) => x.toasts.some((t) => /Open a conversation to summarise/.test(t)), "toast");
  assert.equal(s.summary, null);
  assert.equal(s.thread, null);
});

test("⇧S in a conversation streams a summary; ⇧S on the card keeps it (no new request); ↻ asks again", { covers: ["ai.summarize@thread", "ai.summarize@ai-summary"] }, async (app) => {
  await app.openThread();
  await app.press("shift+s");
  await app.until((s) => s.summary, "card");
  await app.until((s) => s.summary === "done", "done", 10000);
  assert.equal((await aiLog(app)).filter((r) => r.action === "summarize").length, 1);
  await app.press("shift+s");
  let s = await app.until((x) => x.summary === "done", "the card stays");
  await sleep(300);
  s = await app.state();
  assert.equal(s.summary, "done", "⇧S on a current summary does not re-ask");
  assert.ok(!s.toasts.some((t) => /Open a conversation/.test(t)));
  assert.equal((await aiLog(app)).filter((r) => r.action === "summarize").length, 1, "no second request");
  await app.click('section.ai-sum button[aria-label="Summarise again"]');
  s = await app.until((x) => x.summary === "loading", "↻ re-asks (loading)", 3000);
  s = await app.until((x) => x.summary === "done", "done again", 10000);
  assert.equal((await aiLog(app)).filter((r) => r.action === "summarize").length, 2);
});

test("Stored summary: leaving and opening the conversation again shows it with no request; Esc then leaves the conversation", { covers: ["ai.summarize@thread", "nav.back@thread"] }, async (app) => {
  let s = await app.openThread();
  const tid = s.thread.id;
  await app.press("shift+s");
  await app.until((x) => x.summary === "done", "summary written", 10000);
  const sent = (await aiLog(app)).length;
  // Away (J to the next conversation, K back) and back: the card is there, nothing sent.
  await app.press("j");
  await app.until((x) => x.thread && x.thread.id !== tid, "next conversation");
  await app.press("k");
  s = await app.until((x) => x.thread?.id === tid && x.summary === "done", "back: the stored summary shows");
  // Out to the list and in again.
  await app.press("escape");
  await app.until((x) => !x.thread, "list");
  await app.press("enter");
  s = await app.until((x) => x.thread?.id === tid && x.summary === "done", "reopened: the stored summary shows");
  assert.equal((await aiLog(app)).length, sent, "showing a stored summary sends nothing");
  assert.ok(await app.eval(() => /from earlier/.test(document.querySelector("section.ai-sum")?.textContent ?? "")), "marked as written earlier");
  // ⇧S shows it, never re-spends.
  await app.press("shift+s");
  await sleep(300);
  assert.equal((await app.state()).summary, "done");
  assert.equal((await aiLog(app)).length, sent, "⇧S on a stored current summary sends nothing");
  // A card that opened by itself does not hold Esc: after ⇧S it does (closes first).
  await app.press("escape");
  s = await app.until((x) => !x.summary, "Esc closes the summoned card first");
  assert.equal(s.thread?.id, tid);
  await app.press("escape");
  await app.until((x) => !x.thread, "then the conversation");
  // Reopened once more: shown, and this time Esc goes straight back to the list.
  await app.press("enter");
  await app.until((x) => x.thread?.id === tid && x.summary === "done", "shown again");
  await app.press("escape");
  s = await app.until((x) => !x.thread, "Esc leaves the conversation (the card did not open on request)");
  assert.equal((await aiLog(app)).length, sent);
});

test("Leaving a conversation while its summary is being written: it finishes, is kept, and shows on return with no second request", { covers: ["ai.summarize@thread"] }, async (app) => {
  let s = await app.openThread();
  const tid = s.thread.id;
  await app.press("shift+s");
  await app.until((x) => x.summary === "loading", "writing", 3000);
  // Move on before it is done.
  await app.press("j");
  await app.until((x) => x.thread && x.thread.id !== tid, "next conversation");
  await sleep(2500); // the stream ends meanwhile, with its card gone
  await app.press("k");
  s = await app.until((x) => x.thread?.id === tid && x.summary === "done", "back: the summary is there", 10000);
  assert.equal((await aiLog(app)).filter((r) => r.action === "summarize").length, 1, "paid for once");
  // Out to the list, front caches cleared (as after a restart): the stored one shows.
  await app.press("escape");
  await app.press("escape");
  await app.until((x) => !x.thread, "list");
  await app.eval(() => window.__peregrineMock.resetAiFront());
  await app.press("enter");
  await app.until((x) => x.thread?.id === tid && x.summary === "done", "stored and shown");
  await app.press("shift+s");
  await sleep(300);
  assert.equal((await aiLog(app)).filter((r) => r.action === "summarize").length, 1, "⇧S does not ask again");
});

test("Stored summary after new mail: shown 'Before the latest message · Update'; Update asks again", { covers: ["ai.summarize@thread"] }, async (app) => {
  let s = await app.openThread();
  const tid = s.thread.id;
  await app.press("shift+s");
  await app.until((x) => x.summary === "done", "summary written", 10000);
  await app.press("escape");
  await app.press("escape");
  await app.until((x) => !x.thread, "list");
  await app.eval((id) => window.__peregrineMock.reply(id), tid);
  await sleep(300);
  const sent = (await aiLog(app)).length;
  s = await app.state();
  const row = s.rows.findIndex((r) => r.id === tid);
  assert.ok(row >= 0, "the conversation is still listed");
  await app.page.click(`.tl [role=option][data-thread-id="${tid}"]`);
  await app.until((x) => x.thread?.id === tid, "open");
  await app.until((x) => x.summary === "done", "the older summary shows");
  const meta = await app.eval(() => document.querySelector("section.ai-sum .ai-sum-stale")?.textContent ?? null);
  assert.match(meta ?? "", /Before the latest message · Update/);
  assert.equal((await aiLog(app)).length, sent, "nothing sent on open");
  await app.click("section.ai-sum .ai-sum-stale");
  await app.until((x) => x.summary === "loading", "Update asks again", 3000);
  await app.until((x) => x.summary === "done", "updated", 10000);
  assert.equal((await aiLog(app)).length, sent + 1);
});

// "Action for you" (owner request, 4 Dec 2026): every full summary ends with a verdict for the
// owner, shown as the card's footer row (label, badge, detail), never as a line of text.
const actionRow = (app) =>
  app.eval(() => {
    const card = document.querySelector("section.ai-sum");
    const row = card?.querySelector(".ai-sum-action");
    return {
      row: !!row,
      action: row?.getAttribute("data-action") ?? null,
      badge: row?.querySelector(".ai-sum-badge")?.textContent ?? null,
      badgeClass: row?.querySelector(".ai-sum-badge")?.className ?? null,
      label: row?.querySelector(".ai-sum-action-label")?.textContent ?? null,
      detail: row?.querySelector(".ai-sum-action-detail")?.textContent ?? null,
      bodyHasLine: /Action for you:/.test(card?.querySelector(".ai-sum-body")?.textContent?.replace(row?.textContent ?? "", "") ?? ""),
      badgeColor: row ? getComputedStyle(row.querySelector(".ai-sum-badge")).color : null,
    };
  });

test("⇧S: the summary ends with 'Action for you' as a footer row — Yes, Waiting on you, None, markdown, and none at all", { covers: ["ai.summarize@thread"], timeout: 60_000 }, async (app) => {
  const forms = [
    ["yes", "yes", "Yes", /asks: “can you confirm the plan for/],
    ["waiting", "waiting", "Waiting on you", /waited on your decision/],
    ["none", "none", "None", /^FYI; .+ owns the follow-up\.$/],
    ["markdown", "yes", "Yes", /^.+: “send the signed copy”$/],
  ];
  let s = await app.openThread();
  const colors = {};
  for (const [form, action, badge, detail] of forms) {
    await app.eval((f) => window.__peregrineMock.aiSummaryAction(f), form);
    if (s.summary === "done") await app.click('section.ai-sum button[aria-label="Summarise again"]');
    else await app.press("shift+s");
    await app.until((x) => x.summary === "loading", `${form}: writing`, 3000);
    s = await app.until((x) => x.summary === "done", `${form}: done`, 10000);
    const r = await actionRow(app);
    assert.equal(r.row, true, `${form}: footer row`);
    assert.equal(r.label, "Action for you");
    assert.equal(r.action, action, form);
    assert.equal(r.badge, badge, form);
    assert.match(r.badgeClass, new RegExp(`ai-sum-badge--${action}`));
    assert.match(r.detail ?? "", detail, `${form}: detail ${JSON.stringify(r.detail)}`);
    assert.equal(r.bodyHasLine, false, `${form}: the line is not in the summary text`);
    colors[action] = r.badgeColor;
  }
  // The three badges look different (accent, amber, muted).
  await app.eval((f) => window.__peregrineMock.aiSummaryAction(f), "waiting");
  await app.click('section.ai-sum button[aria-label="Summarise again"]');
  await app.until((x) => x.summary === "done", "waiting again", 10000);
  colors.waiting = (await actionRow(app)).badgeColor;
  assert.equal(new Set([colors.yes, colors.waiting, colors.none]).size, 3, JSON.stringify(colors));
  // The model left the line out: no row, the summary as written.
  await app.eval(() => window.__peregrineMock.aiSummaryAction("missing"));
  await app.click('section.ai-sum button[aria-label="Summarise again"]');
  await app.until((x) => x.summary === "done", "missing: done", 10000);
  assert.equal((await actionRow(app)).row, false, "no line, no row");
  // Kept: out and back in (front caches cleared, as after a restart) shows the stored action.
  await app.eval(() => window.__peregrineMock.aiSummaryAction("waiting"));
  await app.click('section.ai-sum button[aria-label="Summarise again"]');
  await app.until((x) => x.summary === "done", "waiting: done", 10000);
  const sent = (await aiLog(app)).length;
  const tid = (await app.state()).thread.id;
  await app.press("escape");
  await app.press("escape");
  await app.until((x) => !x.thread, "list");
  await app.eval(() => window.__peregrineMock.resetAiFront());
  await app.press("enter");
  await app.until((x) => x.thread?.id === tid && x.summary === "done", "stored and shown");
  const r = await actionRow(app);
  assert.equal(r.action, "waiting", "the stored action shows on reopen");
  assert.equal((await aiLog(app)).length, sent, "nothing sent");
  await app.eval(() => window.__peregrineMock.aiSummaryAction(null));
});

test("A summary stored before 'Action for you' shows as before (no row) and is not asked again", { covers: ["ai.summarize@thread"] }, async (app) => {
  const s0 = await app.state();
  const tid = s0.rows[2].id;
  await app.eval((id) => window.__peregrineMock.storeLegacySummary(id, "Bob and Ana agreed the plan.\n- Next step: send the contract."), tid);
  await app.page.click(`.tl [role=option][data-thread-id="${tid}"]`);
  let s = await app.until((x) => x.thread?.id === tid && x.summary === "done", "the legacy summary shows");
  const r = await actionRow(app);
  assert.equal(r.row, false, "no action row for a summary stored before it");
  assert.ok(await app.eval(() => /agreed the plan/.test(document.querySelector("section.ai-sum")?.textContent ?? "")));
  assert.equal(await app.eval(() => !!document.querySelector("section.ai-sum .ai-sum-stale")), false, "not marked for an update");
  // ⇧S on it shows it: no new request (never re-spent automatically).
  await app.press("shift+s");
  await sleep(400);
  s = await app.state();
  assert.equal(s.summary, "done");
  assert.equal((await aiLog(app)).filter((x) => x.action === "summarize").length, 0, "nothing asked");
});

test("Automatic one-line summaries: rows that need the owner show a quiet marker; the card's footer shows the verdict", { covers: ["ai.summarize@thread"], query: { autosum: "1" } }, async (app) => {
  const read = () =>
    app.eval(() =>
      [...document.querySelectorAll(".tl [role=option]")].map((el) => ({
        id: el.getAttribute("data-thread-id"),
        line: !!el.querySelector(".row-snippet--ai"),
        act: el.querySelector(".row-ai-act")?.getAttribute("data-action") ?? null,
        text: el.querySelector(".row-ai-act")?.textContent ?? null,
      })),
    );
  let rows = [];
  for (let i = 0; i < 40; i++) {
    rows = await read();
    if (rows.filter((r) => r.line).length >= 2) break;
    await sleep(150);
  }
  const lined = rows.filter((r) => r.line);
  assert.ok(lined.length >= 2, `one-line summaries on screen: ${JSON.stringify(rows.slice(0, 12))}`);
  assert.ok(rows.every((r) => !r.act || r.line), "a marker only with a line");
  // Each verdict on a row of its own (yes, waiting, none, stored before it).
  const forms = ["yes", "waiting", "none", "legacy"];
  const pick = Object.fromEntries(lined.slice(0, 4).map((r, i) => [r.id, forms[i]]));
  if (lined.length < 4) Object.assign(pick, { [lined[0].id]: "yes", [lined[1].id]: "waiting" });
  await app.eval((m) => window.__peregrineMock.aiAutoActions(m), pick);
  const want = (id) => ({ yes: "yes", waiting: "waiting" })[pick[id]] ?? null;
  for (let i = 0; i < 40; i++) {
    rows = await read();
    if (Object.keys(pick).every((id) => rows.find((r) => r.id === id)?.act === want(id))) break;
    await sleep(100);
  }
  for (const id of Object.keys(pick)) assert.equal(rows.find((r) => r.id === id)?.act, want(id), `${id} (${pick[id]})`);
  const yes = rows.find((r) => r.act === "yes");
  const waiting = rows.find((r) => r.act === "waiting");
  assert.equal(yes.text, "needs your reply");
  assert.equal(waiting.text, "waiting on you");
  for (const id of Object.keys(pick).filter((x) => !want(x))) assert.ok(rows.find((r) => r.id === id)?.line, `${pick[id]}: the line, no marker`);
  // The marker is subtle: smaller than the line, no background.
  const st = await app.eval((id) => {
    const el = document.querySelector(`.tl [role=option][data-thread-id="${id}"] .row-ai-act`);
    const cs = getComputedStyle(el);
    return { bg: cs.backgroundColor, size: parseFloat(cs.fontSize), line: parseFloat(getComputedStyle(el.parentElement).fontSize) };
  }, yes.id);
  assert.ok(st.size <= st.line && /rgba\(0, 0, 0, 0\)|transparent/.test(st.bg), JSON.stringify(st));
  // Yes and Waiting differ by more than hue: weight and a filled / hollow dot.
  const look = await app.eval(
    (ids) =>
      ids.map((id) => {
        const el = document.querySelector(`.tl [role=option][data-thread-id="${id}"] .row-ai-act`);
        return { weight: getComputedStyle(el).fontWeight, dot: getComputedStyle(el, "::before").content };
      }),
    [yes.id, waiting.id],
  );
  assert.notEqual(look[0].weight, look[1].weight, JSON.stringify(look));
  assert.notEqual(look[0].dot, look[1].dot, JSON.stringify(look));
  // A full-length line (as a real one-liner can be): the sentence is cut, the marker stays in view.
  await app.eval((id) => window.__peregrineMock.aiAutoActions({ [id]: "yes" }, [id]), yes.id);
  let box = null;
  for (let i = 0; i < 40; i++) {
    box = await app.eval((id) => {
      const row = document.querySelector(`.tl [role=option][data-thread-id="${id}"]`);
      const line = row?.querySelector(".row-snippet--ai");
      const act = row?.querySelector(".row-ai-act");
      if (!line || !act) return null;
      const l2 = row.querySelector(".row-line2").getBoundingClientRect();
      const a = act.getBoundingClientRect();
      return { long: line.textContent.length > 120, cut: line.scrollWidth > line.clientWidth, inside: a.width > 0 && a.left >= l2.left - 1 && a.right <= l2.right + 1, aw: a.width };
    }, yes.id);
    if (box?.long) break;
    await sleep(100);
  }
  assert.ok(box?.long, `long line shown: ${JSON.stringify(box)}`);
  assert.ok(box.cut, `the sentence is cut to fit: ${JSON.stringify(box)}`);
  assert.ok(box.inside, `the marker is within the row: ${JSON.stringify(box)}`);
  // Opening the conversation: the automatic summary card carries the verdict too (no detail).
  // (Prefetched details read the verdicts from before they were set: forget them first.)
  await app.eval(() => window.__peregrineMock.resetAiFront());
  await app.page.click(`.tl [role=option][data-thread-id="${yes.id}"]`);
  await app.until((x) => x.thread?.id === yes.id && x.summary === "done", "automatic summary card");
  const r = await actionRow(app);
  assert.equal(r.action, "yes");
  assert.equal(r.detail, null);
  assert.equal((await aiLog(app)).length, 0, "nothing sent");
});

test("⇧S after J/K through conversations, palette and Settings opened and closed (order)", { covers: ["ai.summarize@thread"] }, async (app) => {
  await app.openThread();
  await app.press("j", "j", "k", "j");
  await openPalette(app);
  await app.press("escape");
  await app.until((s) => !has(s, PAL), "palette closed");
  await app.press("mod+,");
  await app.until((s) => has(s, SETTINGS), "settings");
  await app.press("escape");
  await app.until((s) => !has(s, SETTINGS), "settings closed");
  await app.press("?");
  await app.until((s) => has(s, SHEET), "sheet");
  await app.press("?");
  await app.until((s) => !has(s, SHEET), "sheet closed");
  const tid = (await app.state()).thread.id;
  await app.press("shift+s");
  const s = await app.until((x) => x.summary || x.toasts.some((t) => /Open a conversation/.test(t)), "⇧S did something");
  assert.ok(s.summary, `summary card, not a toast (toasts: ${JSON.stringify(s.toasts)})`);
  assert.equal(s.thread.id, tid);
});

test("⇧S with the AI status landing late, after J/K moves and a list round-trip (order)", { covers: ["ai.summarize@thread", "ai.summarize@list"], query: { aistatusdelay: "1500" } }, async (app) => {
  // Before the status loads ⇧S does nothing at all.
  await inert(app, "shift+s", "the list before the AI status loads");
  await app.openThread();
  await app.press("j", "k", "j");
  await sleep(1700);
  await app.press("escape");
  await app.until((s) => !s.thread, "list");
  await app.press("shift+s");
  await app.until((s) => s.toasts.some((t) => /Open a conversation/.test(t)), "list toast after status");
  await app.press("enter");
  await app.until((s) => s.thread, "open");
  await app.until((s) => !s.toasts.some((t) => /Open a conversation/.test(t)), "toast gone", 5000);
  await app.press("shift+s");
  const s = await app.until((x) => x.summary || x.toasts.length, "⇧S did something");
  assert.ok(s.summary && !s.toasts.some((t) => /Open a conversation/.test(t)), `summary, not the list toast (toasts: ${JSON.stringify(s.toasts)})`);
});

test("⇧S while typing in the search field types S, no summary or toast", { covers: ["ai.summarize@typing"] }, async (app) => {
  await CTX.typing(app);
  await inert(app, "shift+s", "the search field");
  assert.equal((await app.state()).search.value, "S", "S went into the field");
});

test("⇧S in a reply body types S; no summary card", { covers: ["ai.summarize@composer"] }, async (app) => {
  await CTX.reply(app);
  await typesIntoBody(app, "shift+s", "S", "the reply body");
});

test("⇧S with no AI key does nothing in the list or a conversation", { covers: ["ai.summarize@no-ai-key"], query: { ai: null } }, async (app) => {
  await inert(app, "shift+s", "the list without a key");
  await app.openThread();
  await inert(app, "shift+s", "a conversation without a key");
});

test("⇧S over the shortcut sheet does nothing (list and conversation)", { covers: ["ai.summarize@sheet"] }, async (app) => {
  await CTX.sheet(app);
  await inert(app, "shift+s", "the sheet over the list", (s) => ({ ...sig(s) }));
  await app.press("escape");
  await app.until((s) => !has(s, SHEET), "closed");
  await app.openThread();
  await CTX.sheet(app);
  await inert(app, "shift+s", "the sheet over a conversation");
});

test("⇧S over Settings does nothing (no toast over the list)", { covers: ["ai.summarize@settings"] }, async (app) => {
  await CTX.settings(app);
  await inert(app, "shift+s", "Settings over the list");
});

test("⇧S over Settings does nothing (no summary behind, over a conversation)", { covers: ["ai.summarize@settings"] }, async (app) => {
  await app.openThread();
  await CTX.settings(app);
  await inert(app, "shift+s", "Settings over a conversation");
});

test("⇧S in the palette types into its input", { covers: ["ai.summarize@palette"] }, async (app) => {
  await app.openThread();
  await CTX.palette(app);
  await inert(app, "shift+s", "the palette");
  assert.equal(await dom.palInput(app), "S");
});

// ════════════════════════════════════════════════════════════════════════
// ai.translate (⇧T) — ?langs=1 puts a Nepali (top) and a Hindi conversation in the Inbox
// ════════════════════════════════════════════════════════════════════════

const LANGS = { langs: "1" };
const trLine = (app) =>
  app.eval(() => {
    const el = document.querySelector(".ai-tr");
    return el ? { state: el.getAttribute("data-state"), text: [...el.children].map((c) => c.textContent.trim()).filter(Boolean).join(" ") } : null;
  });
const translatedBodies = (app) => app.eval(() => [...document.querySelectorAll("article.tv [data-translated]")].map((e) => e.textContent.replace(/\s+/g, " ").trim()));
/** Poll an async DOM check (app.until takes the shared state probe only). */
async function waitFor(app, check, what, timeout = 4000) {
  const t0 = Date.now();
  for (;;) {
    try {
      if (await check()) return;
    } catch {
      /* not yet */
    }
    if (Date.now() - t0 > timeout) throw new Error(`Timed out after ${timeout} ms waiting for: ${what} (line ${JSON.stringify(await trLine(app))})`);
    await sleep(25);
  }
}

/** inert() plus the translate line and translated bodies (not in the shared probe). */
async function inertTr(app, key, what) {
  const snap = async () => ({ line: await trLine(app), bodies: (await translatedBodies(app)).length });
  const before = await snap();
  const after = await inert(app, key, what);
  await sleep(150);
  assert.deepEqual(await snap(), before, `${key} in ${what} changed the translation`);
  return after;
}
const translates = async (app) => (await aiLog(app)).filter((r) => r.action === "translate");

test("⇧T translates a Nepali conversation in place, toggles the original, and reopens translated with no request", { covers: ["ai.translate@thread"], query: LANGS }, async (app) => {
  let s = await app.openThread();
  const tid = s.thread.id;
  assert.match(tid, /^lang-nepali-/, "the Nepali fixture is on top");
  await waitFor(app, async () => (await trLine(app))?.state === "offer", "translate offered");
  let line = await trLine(app);
  assert.match(line.text, /Written in Nepali · Translate to English/);
  assert.equal((await translates(app)).length, 0, "detection sends nothing");
  await app.press("shift+t");
  await waitFor(app, async () => (await trLine(app))?.state === "translated", "translated", 10000);
  line = await trLine(app);
  assert.match(line.text, /Translated from Nepali · Show original/);
  const bodies = await translatedBodies(app);
  assert.ok(bodies.some((b) => /room number 3/.test(b)), `the newest Nepali message shows in English: ${JSON.stringify(bodies)}`);
  const sent = await translates(app);
  assert.equal(sent.length, 2, `one request per Nepali message, none for the English reply: ${JSON.stringify(sent)}`);
  assert.ok(sent.every((r) => !/:m1$/.test(r.messageId)), "the English message is not sent");
  // ⇧T: originals; again: translations. No requests.
  await app.press("shift+t");
  await waitFor(app, async () => (await translatedBodies(app)).length === 0 && /Show translation/.test((await trLine(app))?.text ?? ""), "originals");
  await app.press("shift+t");
  await waitFor(app, async () => (await translatedBodies(app)).length > 0 && (await trLine(app))?.state === "translated", "translations again");
  assert.equal((await translates(app)).length, 2);
  // Leave and come back: translated at once, nothing sent.
  await app.press("escape");
  await app.until((x) => !x.thread, "list");
  await app.press("enter");
  await app.until((x) => x.thread?.id === tid, "reopened");
  await waitFor(app, async () => (await trLine(app))?.state === "translated" && (await translatedBodies(app)).length > 0, "reopened translated");
  assert.equal((await translates(app)).length, 2, "the stored translation is shown with no request");
});

test("⇧T: Hindi is offered too; an English conversation gets no line, and ⇧T still translates it on request", { covers: ["ai.translate@thread"], query: LANGS }, async (app) => {
  await app.press("j");
  let s = await app.openThread();
  assert.match(s.thread.id, /^lang-hindi-/);
  await waitFor(app, async () => /Written in Hindi/.test((await trLine(app))?.text ?? ""), "Hindi offered");
  await app.press("escape");
  await app.until((x) => !x.thread, "list");
  await app.press("j");
  s = await app.openThread();
  assert.ok(!/^lang-/.test(s.thread.id), "an English conversation");
  await sleep(300);
  assert.equal(await trLine(app), null, "no translate line for English mail (nothing offered on a guess)");
  assert.equal((await translates(app)).length, 0);
  // Romanised or code-mixed mail is detected as English: ⇧T translates what is on screen anyway.
  await app.press("shift+t");
  await waitFor(app, async () => (await trLine(app))?.state === "translated", "translated on request", 10000);
  const line = await trLine(app);
  assert.match(line.text, /Translated into English · Show original/);
  const sent = await translates(app);
  assert.ok(sent.length >= 1 && sent.every((r) => r.threadId === s.thread.id), JSON.stringify(sent));
  assert.equal((await translatedBodies(app)).length, sent.length, "one translated body per request");
  // ⇧T toggles from here, with no request.
  await app.press("shift+t");
  await waitFor(app, async () => (await translatedBodies(app)).length === 0, "originals");
  assert.equal((await translates(app)).length, sent.length);
});

test("Translate again redoes a stored translation (one request per message)", { covers: ["ai.translate@thread"], query: LANGS }, async (app) => {
  await app.openThread();
  await waitFor(app, async () => (await trLine(app))?.state === "offer", "offered");
  await app.press("shift+t");
  await waitFor(app, async () => (await trLine(app))?.state === "translated", "translated", 10000);
  const n = (await translates(app)).length;
  assert.ok(/Translate again/.test((await trLine(app)).text));
  await app.click(".ai-tr .ai-tr-again");
  await waitFor(app, async () => (await translates(app)).length === n * 2, "asked again", 5000);
  await waitFor(app, async () => (await trLine(app))?.state === "translated", "translated again", 10000);
});

test("An incomplete translation is shown with a note and not stored: reopening offers it again", { covers: ["ai.translate@thread"], query: { ...LANGS, trcut: "1" } }, async (app) => {
  let s = await app.openThread();
  const tid = s.thread.id;
  await waitFor(app, async () => (await trLine(app))?.state === "offer", "offered");
  await app.press("shift+t");
  await waitFor(app, async () => (await trLine(app))?.state === "translated", "translated", 10000);
  assert.match((await trLine(app)).text, /Only partly translated from Nepali/);
  assert.ok(await app.eval(() => !!document.querySelector("article.tv [data-incomplete] .ai-tr-partial")), "the note under the text");
  const n = (await translates(app)).length;
  await app.press("escape");
  await app.until((x) => !x.thread, "list");
  // A new session's view of the stored state (front caches cleared): nothing was kept.
  await app.eval(() => window.__peregrineMock.resetAiFront());
  await app.press("enter");
  await app.until((x) => x.thread?.id === tid, "reopened");
  await waitFor(app, async () => (await trLine(app))?.state === "offer", "offered again (not stored)");
  assert.equal((await translates(app)).length, n);
});

test("⇧T in the list does nothing", { covers: ["ai.translate@list"], query: LANGS }, async (app) => {
  await inert(app, "shift+t", "the list");
  assert.equal((await translates(app)).length, 0);
});

test("⇧T while typing in the search field types T", { covers: ["ai.translate@typing"], query: LANGS }, async (app) => {
  await CTX.typing(app);
  await inert(app, "shift+t", "the search field");
  assert.equal((await app.state()).search.value, "T");
});

test("⇧T in a reply body types T; nothing is translated", { covers: ["ai.translate@composer"], query: LANGS }, async (app) => {
  await CTX.reply(app);
  await typesIntoBody(app, "shift+t", "T", "the reply body");
  assert.equal((await translates(app)).length, 0);
});

test("⇧T with no AI key: no line, nothing happens", { covers: ["ai.translate@no-ai-key"], query: { ...LANGS, ai: null } }, async (app) => {
  await app.openThread();
  await sleep(300);
  assert.equal(await trLine(app), null);
  await inertTr(app, "shift+t", "a Nepali conversation without a key");
});

test("⇧T over the shortcut sheet does nothing", { covers: ["ai.translate@sheet"], query: LANGS }, async (app) => {
  await app.openThread();
  await waitFor(app, async () => (await trLine(app))?.state === "offer", "offered");
  await CTX.sheet(app);
  await inertTr(app, "shift+t", "the sheet over a Nepali conversation");
  assert.equal((await translates(app)).length, 0);
});

test("⇧T over Settings does nothing", { covers: ["ai.translate@settings"], query: LANGS }, async (app) => {
  await app.openThread();
  await waitFor(app, async () => (await trLine(app))?.state === "offer", "offered");
  await CTX.settings(app);
  await inertTr(app, "shift+t", "Settings over a Nepali conversation");
  assert.equal((await translates(app)).length, 0);
});

test("⇧T in the palette types into its input; the palette's Translate conversation translates", { covers: ["ai.translate@palette"], query: LANGS }, async (app) => {
  await app.openThread();
  await waitFor(app, async () => (await trLine(app))?.state === "offer", "offered");
  await CTX.palette(app);
  await inertTr(app, "shift+t", "the palette");
  assert.equal(await dom.palInput(app), "T");
  await app.press("mod+a", "backspace");
  await app.type("translate conv");
  await waitFor(app, async () => (await dom.palActive(app)).title === "Translate conversation", "palette entry");
  await app.press("enter");
  await waitFor(app, async () => (await trLine(app))?.state === "translated", "translated from the palette", 10000);
  assert.equal((await translates(app)).length, 2);
});

// ════════════════════════════════════════════════════════════════════════
// ai.ask (⇧A) and Ask's keys
// ════════════════════════════════════════════════════════════════════════

for (const ctx of ["list", "thread", "search"]) {
  test(`⇧A opens Ask your inbox in ${ctx}, focus in the question; Esc returns`, { covers: [`ai.ask@${ctx}`] }, async (app) => {
    const before = await CTX[ctx](app);
    await app.press("shift+a");
    let s = await app.until((x) => has(x, ASK) && x.focus?.cls?.includes("ai-ask-input"), "Ask open, focus in question");
    assert.ok(only(s, ASK));
    assert.equal(s.thread?.id ?? null, before.thread?.id ?? null, "opened over what was there");
    assert.equal(await dom.askInput(app), "", "question empty (⇧A was not typed into it)");
    await app.press("escape");
    s = await app.until((x) => !has(x, ASK), "closed");
    assert.equal(s.thread?.id ?? null, before.thread?.id ?? null);
    assert.equal(!!s.search, !!before.search, "search still active");
  });
}

test("⇧A with the AI status loading late, after J/K in a conversation and Settings (order)", { covers: ["ai.ask@thread"], query: { aistatusdelay: "1200" } }, async (app) => {
  await app.openThread();
  await app.press("j", "k");
  await app.press("mod+,");
  await app.until((s) => has(s, SETTINGS), "settings");
  await sleep(1300);
  await app.press("mod+,");
  await app.until((s) => !has(s, SETTINGS), "closed");
  await app.press("shift+a");
  const s = await app.until((x) => has(x, ASK) || x.toasts.length, "⇧A did something");
  assert.ok(has(s, ASK), `Ask opened (toasts: ${JSON.stringify(s.toasts)})`);
});

test("⇧A with no AI key: a toast pointing to AI settings, no dialog", { covers: ["ai.ask@no-ai-key"], query: { ai: null } }, async (app) => {
  await app.press("shift+a");
  const s = await app.until((x) => x.toasts.some((t) => /Add an OpenRouter key to ask your inbox/.test(t)), "toast");
  assert.ok(!has(s, ASK));
});

for (const ctx of ["typing", "palette", "sheet", "settings", "move-picker", "when-picker", "split-editor"]) {
  test(`⇧A does nothing in ${ctx}`, { covers: [`ai.ask@${ctx}`] }, async (app) => {
    await CTX[ctx](app);
    await inert(app, "shift+a", ctx);
  });
}

test("⇧A in the composer types A", { covers: ["ai.ask@composer"] }, async (app) => {
  await CTX.composer(app);
  await typesIntoBody(app, "shift+a", "A", "the composer");
});

test("⇧A inside Ask types A into the question", { covers: ["ai.ask@ai-ask"] }, async (app) => {
  await CTX["ai-ask"](app);
  await inert(app, "shift+a", "Ask");
  assert.equal(await dom.askInput(app), "A");
});

test("Ask: ⇧↵ does not ask, ↵ asks and streams an answer", { covers: ["ask.enter@ai-ask"] }, async (app) => {
  await CTX["ai-ask"](app);
  await app.press("enter");
  await sleep(150);
  assert.equal(await dom.askPhase(app), "prompt", "↵ with no question does nothing");
  await app.type("when is the offsite?");
  await app.press("shift+enter");
  await sleep(300);
  assert.equal(await dom.askPhase(app), "prompt", "⇧↵ did not ask");
  await app.press("enter");
  const t0 = Date.now();
  let phase;
  while (Date.now() - t0 < 10000) {
    phase = await dom.askPhase(app);
    if (phase === "done") break;
    await sleep(50);
  }
  assert.equal(phase, "done", "↵ asked and the answer finished");
});

// ════════════════════════════════════════════════════════════════════════
// search.open (/) and the search field's keys
// ════════════════════════════════════════════════════════════════════════

for (const ctx of ["list", "thread", "selection", "snoozed", "scheduled", "search"]) {
  test(`/ in ${ctx} focuses the search field; a conversation closes; the selection clears`, { covers: [`search.open@${ctx}`] }, async (app) => {
    await CTX[ctx](app);
    await app.press("/");
    const s = await app.until((x) => x.search?.focused, "search field focused");
    assert.equal(s.thread, null, "no conversation open");
    assert.equal(checked(s), 0, "no rows checked");
    assert.equal(s.search.value.includes("/"), false, "/ was not typed into the field");
  });
}

test("/ with a split tab active focuses the search field", { covers: ["search.open@split"], query: CTX_QUERY.split }, async (app) => {
  await CTX.split(app);
  await app.press("/");
  await app.until((x) => x.search?.focused, "search field focused");
});

test("/ while typing in the search field types /", { covers: ["search.open@typing"] }, async (app) => {
  await CTX.typing(app);
  await inert(app, "/", "the search field");
  assert.equal((await app.state()).search.value, "/");
});

test("/ in the composer body types /", { covers: ["search.open@composer"] }, async (app) => {
  await CTX.composer(app);
  await typesIntoBody(app, "/", "/", "the composer");
});

for (const ctx of ["palette", "sheet", "settings", "move-picker", "when-picker", "ai-ask", "split-editor"]) {
  test(`/ does nothing in ${ctx}`, { covers: [`search.open@${ctx}`] }, async (app) => {
    await CTX[ctx](app);
    await inert(app, "/", ctx);
  });
}

test("Search field: ↓/↑ move through suggestions, Tab accepts", { covers: ["searchField.suggest@typing"] }, async (app) => {
  await CTX.typing(app);
  await app.type("is");
  let p = await dom.sbPop(app);
  assert.ok(p.open, "operator suggestions open (is:unread, is:starred)");
  assert.equal(p.active, null, "none active yet");
  await app.press("down");
  p = await dom.sbPop(app);
  assert.equal(p.active, "sb-opt-0");
  await app.press("down");
  assert.equal((await dom.sbPop(app)).active, "sb-opt-1");
  await app.press("up", "up");
  assert.equal((await dom.sbPop(app)).active, null, "↑ back to none");
  assert.equal((await app.state()).search.value, "is", "arrows typed nothing");
  await app.press("tab");
  const s = await app.state();
  assert.match(s.search.value, /^is:\w+/, `Tab completed the first suggestion (${s.search.value})`);
  assert.ok(s.search.focused, "focus stays in the field");
});

test("Search field: → accepts the active suggestion at the end of the text", { covers: ["searchField.suggest@typing"] }, async (app) => {
  await CTX.typing(app);
  await app.type("is");
  await app.press("down", "down", "right");
  const s = await app.state();
  assert.match(s.search.value, /^is:starred/, `→ accepted (${s.search.value})`);
});

test("Search field: ↵ runs the search and moves focus to the results", { covers: ["searchField.enter@typing", "search.open@search"] }, async (app) => {
  const s = await CTX.search(app);
  assert.equal(s.title, null, "results replaced the view title");
  // J moves in the results now that focus left the field.
  const first = s.cursor?.id;
  await app.press("j");
  await app.until((x) => x.cursor && x.cursor.id !== first, "J moves in the results");
});

test("Search field: ⌘↵ also searches the server", { covers: ["searchField.enter@typing"] }, async (app) => {
  await CTX.typing(app);
  const word = (await app.state()).rows[0]?.subject?.split(/\W+/).find((w) => w.length > 3) ?? "report";
  await app.type(word);
  await app.press("mod+enter");
  await app.until((s) => s.search && !s.search.focused, "focus left the field");
  const server = await app.eval(() => new Promise((r) => setTimeout(() => r(document.querySelector(".sb-server")?.textContent ?? null), 600)));
  assert.ok(server && !/Search server/.test(server), `a server search ran (sb-server: ${server})`);
});

test("Search field: first Esc dismisses suggestions, the next leaves search", { covers: ["searchField.escape@typing"] }, async (app) => {
  await CTX.typing(app);
  await app.type("is");
  assert.ok((await dom.sbPop(app)).open, "suggestions open");
  await app.press("escape");
  let s = await app.state();
  assert.ok(!(await dom.sbPop(app)).open, "suggestions dismissed");
  assert.ok(s.search?.focused, "still in the field");
  await app.press("escape");
  s = await app.until((x) => !x.search && x.title === "Inbox", "search left, back to Inbox");
});

// ════════════════════════════════════════════════════════════════════════
// settings.open (⌘,) and Settings' own keys
// ════════════════════════════════════════════════════════════════════════

for (const ctx of ["list", "thread", "search"]) {
  test(`⌘, opens Settings on Accounts in ${ctx}; ⌘, again closes`, { covers: [`settings.open@${ctx}`, "settings.open@settings"] }, async (app) => {
    const before = await CTX[ctx](app);
    await app.press("mod+,");
    let s = await app.until((x) => has(x, SETTINGS) && x.settingsSection === "Accounts", "Settings on Accounts");
    assert.ok(only(s, SETTINGS));
    await app.press("mod+,");
    s = await app.until((x) => !has(x, SETTINGS), "closed");
    assert.equal(s.thread?.id ?? null, before.thread?.id ?? null, "same conversation behind");
    assert.equal(!!s.search, !!before.search);
  });
}

test("⌘, reopens on the section last visited; works after J/K and a palette round-trip", { covers: ["settings.open@settings", "settings.open@list"] }, async (app) => {
  await app.press("j", "j");
  await openPalette(app);
  await app.press("escape");
  await CTX.settings(app);
  await app.press("mod+8");
  await app.until((s) => s.settingsSection === "General", "General");
  await app.press("mod+,");
  await app.until((s) => !has(s, SETTINGS), "closed");
  await app.press("mod+,");
  await app.until((s) => has(s, SETTINGS) && s.settingsSection === "General", "reopened on General");
});

test("⌘, over the shortcut sheet opens Settings (the sheet advertises it)", { covers: ["settings.open@sheet"] }, async (app) => {
  await CTX.sheet(app);
  await app.press("mod+,");
  // The sheet closes, then Settings opens on the next frame (as the footer link does).
  const s = await app.until((x) => has(x, SETTINGS), "⌘, opened Settings", 1500).catch((e) => e.state);
  assert.ok(has(s, SETTINGS) && !has(s, SHEET), `expected Settings instead of the sheet; dialogs: ${JSON.stringify(s.dialogs)}`);
  assert.equal(s.settingsSection, "Shortcuts", "Settings opens on Shortcuts, like the footer link");
});

test("⌘, does nothing while typing in the search field", { covers: ["settings.open@typing"] }, async (app) => {
  await CTX.typing(app);
  await inert(app, "mod+,", "the search field");
});

test("⌘, does nothing in the composer body", { covers: ["settings.open@composer"] }, async (app) => {
  await CTX.composer(app);
  await inert(app, "mod+,", "the composer");
});

test("Settings: ⌘1…⌘9 jump to each section; ⌘0 does nothing", { covers: ["settings.sectionKeys@settings"] }, async (app) => {
  await CTX.settings(app);
  const want = ["Accounts", "Compose", "Reading", "Notifications", "Time", "Shortcuts", "AI", "General", "What’s New"];
  for (const [i, name] of want.entries()) {
    await app.press(`mod+${i + 1}`);
    await app.until((s) => s.settingsSection === name, `⌘${i + 1} → ${name}`);
  }
  await app.unchanged(() => app.press("mod+0"), (s) => ({ section: s.settingsSection, dialogs: s.dialogs }), "⌘0 in Settings");
  assert.ok(has(await app.state(), SETTINGS), "Settings still open");
});

test("Settings: J / K / ↓ / ↑ move between sections with focus in the list", { covers: ["settings.navKeys@settings"] }, async (app) => {
  await CTX.settings(app);
  const steps = [
    ["j", "Compose"],
    ["j", "Reading"],
    ["k", "Compose"],
    ["down", "Reading"],
    ["up", "Compose"],
    ["k", "Accounts"],
    ["k", "What’s New"], // wraps to the last section
    ["k", "General"],
    ["j", "What’s New"],
    ["j", "Accounts"],
  ];
  for (const [k, name] of steps) {
    await app.press(k);
    await app.until((s) => s.settingsSection === name, `${k} → ${name}`);
  }
  const s = await app.state();
  assert.equal(s.title, "Inbox", "J/K did not move anything behind Settings");
  assert.equal(s.thread, null);
});

const rowOfFocus = (app) => app.eval(() => document.activeElement?.closest("[data-setting-id]")?.getAttribute("data-setting-id") ?? null);

test("Settings search: ⌘F and / focus it; ↵ on a result in a fold opens the fold and lands on the row; Esc clears, leaves the field, then closes", { covers: ["settings.search@settings"] }, async (app) => {
  await CTX.settings(app);
  await app.press("mod+f");
  await app.until((s) => s.focus?.label === "Search settings", "⌘F: the cursor in Search settings");
  await app.type("never load");
  await app.page.waitForSelector(".set-result.is-active", { timeout: 4000 });
  assert.match(await app.eval(() => document.querySelector(".set-result.is-active")?.textContent ?? ""), /Reading\s*›\s*Never load from/);
  await app.press("enter");
  await app.until((s) => s.settingsSection === "Reading", "↵ went to Reading");
  await app.page.waitForFunction(() => document.activeElement?.closest("[data-setting-id]")?.getAttribute("data-setting-id") === "reading.imagesBlock", null, { timeout: 4000 });
  assert.equal(await app.eval(() => document.querySelector('.set-fold-wrap.is-open [data-setting-id="reading.imagesBlock"]') !== null), true, "the Exceptions fold opened");
  // / outside a field focuses the search too.
  await app.blur();
  await app.press("/");
  await app.until((s) => s.focus?.label === "Search settings", "/: the cursor in Search settings");
  await app.type("qqzzx");
  await app.page.waitForSelector(".set-noresult", { timeout: 4000 });
  await app.press("escape");
  await app.page.waitForFunction(() => document.querySelector(".set-search")?.value === "", null, { timeout: 4000 });
  let s = await app.state();
  assert.equal(s.focus?.label, "Search settings", "the first Esc clears the search and keeps the cursor there");
  await app.press("escape");
  s = await app.until((x) => !x.focus?.editable, "the second Esc leaves the field");
  assert.ok(has(s, SETTINGS), "Settings still open");
  await app.press("escape");
  await app.until((x) => !has(x, SETTINGS), "the third Esc closes Settings");
});

test("Settings folds: Space opens and closes one; it is still open when Settings opens again", { covers: ["settings.fold@settings"] }, async (app) => {
  await CTX.settings(app);
  await app.press("mod+5");
  await app.until((s) => s.settingsSection === "Time", "Time");
  const fold = '.set-fold[aria-expanded]';
  const inside = '[data-setting-id="time.try"]';
  const open = () => app.eval((f) => document.querySelector(f)?.getAttribute("aria-expanded"), fold);
  await app.eval((f) => document.querySelector(f)?.focus(), fold);
  await app.press("space");
  await app.page.waitForSelector(inside, { timeout: 4000 });
  assert.equal(await open(), "true");
  await app.press("space");
  await app.page.waitForSelector(inside, { state: "detached", timeout: 4000 });
  await app.press("enter");
  await app.page.waitForSelector(inside, { timeout: 4000 });
  await app.press("escape");
  await app.until((s) => !has(s, SETTINGS), "Esc closes Settings");
  await app.press("mod+,");
  await app.until((s) => has(s, SETTINGS) && s.settingsSection === "Time", "back on Time");
  await app.page.waitForSelector(inside, { timeout: 4000 });
  assert.equal(await open(), "true", "the fold remembered it was open");
});

test("Settings content keys: → enters the section, ↓/↑ go row to row, ← back to the list; J / K in a field stay in the field", { covers: ["settings.contentKeys@settings"] }, async (app) => {
  await CTX.settings(app);
  await app.press("mod+8");
  await app.until((s) => s.settingsSection === "General", "General");
  await app.press("right");
  await app.page.waitForFunction(() => document.activeElement?.closest("[data-setting-id]")?.getAttribute("data-setting-id") === "general.theme", null, { timeout: 4000 });
  await app.press("down");
  assert.equal(await rowOfFocus(app), "general.sidebar");
  await app.press("down");
  assert.equal(await rowOfFocus(app), "general.readingPane");
  await app.press("down");
  assert.equal(await rowOfFocus(app), "general.openAtLogin");
  await app.press("up", "up");
  assert.equal(await rowOfFocus(app), "general.sidebar");
  await app.press("left");
  assert.equal(await app.eval(() => document.activeElement?.classList.contains("set-nav-item") && document.activeElement.textContent?.includes("General")), true, "← is back on General in the list");
  // ↵ from the list goes in too.
  await app.press("enter");
  await app.page.waitForFunction(() => document.activeElement?.closest("[data-setting-id]")?.getAttribute("data-setting-id") === "general.theme", null, { timeout: 4000 });
  // In a text field J / K are letters.
  await app.press("mod+6");
  await app.until((s) => s.settingsSection === "Shortcuts", "Shortcuts");
  await app.page.focus(".set-keys-search");
  await app.type("jk");
  assert.equal(await app.eval(() => document.querySelector(".set-keys-search")?.value), "jk");
  assert.equal((await app.state()).settingsSection, "Shortcuts", "the section did not move");
});

/** The id of the last row ↓ can reach in the open section (a row with a control). */
const lastRow = (app) =>
  app.eval(() => {
    const rows = [...document.querySelectorAll(".set-body .set-row:not(.set-row--empty):not(.set-row--skel), .set-body .set-key-row")].filter((r) => r.getClientRects().length && (r.tagName === "BUTTON" || r.querySelector("button:not(:disabled), input:not(:disabled), textarea, [tabindex='0']")));
    return rows.at(-1)?.closest("[data-setting-id]")?.getAttribute("data-setting-id") ?? null;
  });

/** From the first row, ↓ until the cursor stops moving; returns every row it visited. */
async function walkDown(app) {
  // From the section list (WebKit does not focus a clicked button, so put the cursor there).
  await app.eval(() => document.querySelector(".set-nav-item.is-active")?.focus());
  await app.press("right");
  await app.page.waitForFunction(() => !!document.activeElement?.closest(".set-body"), null, { timeout: 4000 });
  const seen = [await rowOfFocus(app)];
  for (let i = 0; i < 60; i++) {
    await app.press("down");
    const r = await rowOfFocus(app);
    const at = await app.eval(() => document.activeElement?.outerHTML.slice(0, 120));
    if (seen.at(-1) === r && seen.lastAt === at) break;
    seen.lastAt = at;
    if (seen.at(-1) !== r) seen.push(r);
  }
  return seen;
}

test("Settings content keys: ↓ goes through every row, fields included (Time with its words open, Compose, Accounts with an account open)", { covers: ["settings.contentKeys@settings"] }, async (app) => {
  await CTX.settings(app);
  // Time, with Time words open.
  await app.press("mod+5");
  await app.until((s) => s.settingsSection === "Time", "Time");
  if ((await app.eval(() => document.querySelector('.set-fold[aria-expanded="false"]') !== null))) await app.click('.set-fold[aria-expanded="false"]');
  await app.page.waitForSelector('[data-setting-id="time.parts"]', { timeout: 4000 });
  let seen = await walkDown(app);
  for (const id of ["time.workHours", "time.try", "time.parts", "time.later", "time.dateOrder", "time.weekend", "time.remindMode", "time.remindAuto"]) assert.ok(seen.includes(id), `Time: ↓ reached ${id} (${seen.join(", ")})`);
  assert.equal(seen.at(-1), await lastRow(app), "Time: ↓ reached the last row");
  // Compose: past Undo send to Send and mark done, Snippets and the late-send row.
  await app.press("mod+2");
  await app.until((s) => s.settingsSection === "Compose", "Compose");
  await app.page.waitForSelector('[data-setting-id="compose.undoSend"]', { timeout: 4000 });
  seen = await walkDown(app);
  for (const id of ["compose.undoSend", "compose.sendAndMarkDone", "compose.snippets", "compose.lateSends"]) assert.ok(seen.includes(id), `Compose: ↓ reached ${id} (${seen.join(", ")})`);
  assert.equal(seen.at(-1), await lastRow(app), "Compose: ↓ reached the last row");
  // Accounts with an account open: past its name fields to the rest of the section.
  await app.press("mod+1");
  await app.until((s) => s.settingsSection === "Accounts", "Accounts");
  if ((await app.eval(() => document.querySelector('.set-acct-btn[aria-expanded="false"]') !== null))) await app.click('.set-acct-btn[aria-expanded="false"]');
  await app.page.waitForSelector(".set-acct.is-open input", { timeout: 4000 });
  seen = await walkDown(app);
  for (const id of ["accounts.add", "accounts.offline", "accounts.domains"]) assert.ok(seen.includes(id), `Accounts: ↓ reached ${id} (${seen.join(", ")})`);
  assert.ok(seen.some((id) => id?.startsWith("accounts.name:")), "Accounts: ↓ went through an address's name field");
  assert.equal(seen.at(-1), await lastRow(app), "Accounts: ↓ reached the last row");
});

test("Settings fields: Esc puts an edited value back (nothing saved); the next Esc leaves the field and keeps the row, so ↓ goes on", { covers: ["settings.contentKeys@settings"] }, async (app) => {
  await CTX.settings(app);
  await app.press("mod+2");
  await app.until((s) => s.settingsSection === "Compose", "Compose");
  const field = '[data-setting-id="compose.undoSend"] input';
  await app.page.waitForSelector(field, { timeout: 4000 });
  const before = await app.eval((f) => document.querySelector(f)?.value, field);
  await app.page.focus(field);
  await app.press("mod+a");
  await app.type("7");
  await app.press("escape");
  assert.equal(await app.eval((f) => document.querySelector(f)?.value, field), before, "the first Esc put the stored value back");
  let s = await app.state();
  assert.ok(only(s, SETTINGS), "Settings still open");
  assert.equal(await app.eval((f) => document.activeElement === document.querySelector(f), field), true, "still in the field");
  await app.press("escape");
  await app.page.waitForFunction(() => document.activeElement?.matches(".set-row"), null, { timeout: 4000 });
  assert.equal(await rowOfFocus(app), "compose.undoSend", "the cursor stayed on the row");
  await app.settle(150);
  assert.equal(await app.eval((f) => document.querySelector(f)?.value, field), before, "nothing was saved");
  assert.equal(await app.eval(() => document.querySelector('[data-setting-id="compose.undoSend"] .set-tick')), null, "no ✓");
  await app.press("down");
  assert.equal(await rowOfFocus(app), "compose.sendAndMarkDone", "↓ goes on from the row");
  await app.press("escape");
  await app.until((x) => !has(x, SETTINGS), "Esc off a field closes Settings");
});

test("Settings: a search result for a row that is not shown lands on the row it sits under", { covers: ["settings.search@settings"] }, async (app) => {
  await CTX.settings(app);
  await app.press("mod+5");
  await app.until((s) => s.settingsSection === "Time", "Time");
  // Remind automatically off: Weekdays only is not on screen.
  if ((await app.eval(() => document.querySelector('[data-setting-id="time.remindWeekdays"]') !== null))) {
    await app.click('[data-setting-id="time.remindAuto"] [data-v="off"]');
    await app.page.waitForSelector('[data-setting-id="time.remindWeekdays"]', { state: "detached", timeout: 4000 });
  }
  await app.press("mod+f");
  await app.type("weekdays only");
  await app.page.waitForSelector(".set-result.is-active", { timeout: 4000 });
  assert.match(await app.eval(() => document.querySelector(".set-result.is-active")?.textContent ?? ""), /Time\s*›\s*Weekdays only/);
  await app.press("enter");
  await app.page.waitForFunction(() => document.activeElement?.closest("[data-setting-id]")?.getAttribute("data-setting-id") === "time.remindAuto", null, { timeout: 4000 });
  await app.page.waitForSelector('[data-setting-id="time.remindAuto"].is-flash', { timeout: 4000 });
  // A section is a result of its own; the nav shows no section while the search has text.
  await app.press("mod+f");
  await app.type("reading");
  await app.page.waitForSelector(".set-result.is-active", { timeout: 4000 });
  assert.equal(await app.eval(() => document.querySelector(".set-nav-item.is-active")), null, "no section highlighted while searching");
  assert.equal((await app.eval(() => document.querySelector(".set-result.is-active")?.textContent ?? "")).trim(), "Reading");
  await app.press("enter");
  await app.until((s) => s.settingsSection === "Reading", "↵ on the section result went to Reading");
  await app.page.waitForFunction(() => document.activeElement?.classList.contains("set-nav-item") && document.activeElement.textContent?.includes("Reading"), null, { timeout: 4000 });
});

test("Palette 'Settings: Undo send' opens Settings on that row: Compose, the row flashing, its field focused", { covers: ["settings.deepLink@palette"] }, async (app) => {
  await openPalette(app);
  await app.type("undo send");
  await app.page.waitForFunction(() => [...document.querySelectorAll("[role=dialog] [role=option]")].some((o) => /Settings: Undo send/.test(o.textContent ?? "")), null, { timeout: 4000 });
  for (let i = 0; i < 12 && (await dom.palActive(app)).title !== "Settings: Undo send"; i++) await app.press("down");
  assert.equal((await dom.palActive(app)).title, "Settings: Undo send");
  await app.press("enter");
  await app.until((s) => only(s, SETTINGS) && s.settingsSection === "Compose", "Settings on Compose");
  await app.page.waitForSelector('[data-setting-id="compose.undoSend"].is-flash', { timeout: 4000 });
  await app.page.waitForFunction(() => document.activeElement?.closest("[data-setting-id]")?.getAttribute("data-setting-id") === "compose.undoSend", null, { timeout: 4000 });
  assert.equal(await app.eval(() => document.activeElement?.getAttribute("aria-label")), "Undo send seconds");
});

// ── What’s New and the one-time note after an update ──────────────────────

const WHATS_NEW = "What’s New";
/** Seed the mock settings once (a reload keeps what the app wrote since). */
const seedSettings = (values) => {
  if (!localStorage.getItem("pg.mock.settings")) localStorage.setItem("pg.mock.settings", JSON.stringify({ values }));
};
const updateToasts = (s) => s.toasts.filter((t) => /^Updated to /.test(t));
/** The What’s New page: versions listed, which is marked current, which are open. */
const whatsNewPage = (app) =>
  app.eval(() => {
    const rels = [...document.querySelectorAll(".wn-rel")];
    return {
      versions: rels.map((r) => r.querySelector(".wn-version")?.textContent ?? ""),
      current: rels.filter((r) => r.classList.contains("is-current")).map((r) => ({ version: r.querySelector(".wn-version")?.textContent, pill: r.querySelector(".wn-here")?.textContent ?? null, open: !!r.querySelector(".wn-body li") })),
    };
  });

test("Update note: after a version change the 'Updated to' toast shows once; What’s new opens Settings → What’s New with this version marked", { covers: ["settings.whatsNew@update-note"], init: seedSettings, initArg: { "app.lastSeenVersion": "0.0.1" } }, async (app) => {
  const s = await app.until((x) => updateToasts(x).length === 1, "the update toast");
  const v = updateToasts(s)[0].replace(/^Updated to /, "");
  assert.match(v, /^\d+\.\d+/, "toast names the running version");
  await app.click(".toast-action");
  await app.until((x) => only(x, SETTINGS) && x.settingsSection === WHATS_NEW && updateToasts(x).length === 0, "Settings on What’s New, the toast gone");
  const page = await whatsNewPage(app);
  assert.ok(page.versions.length > 1, `versions listed (${page.versions.join(", ")})`);
  assert.ok(!page.versions.some((t) => /unreleased/i.test(t)), `no Unreleased section in the app (${page.versions[0]})`);
  assert.equal(page.versions[0], v, "nothing newer than the running version is listed, and it comes first");
  assert.equal(page.current.length, 1, "exactly one version marked current");
  assert.equal(page.current[0].version, v, "the running version is the marked one");
  assert.equal(page.current[0].pill, "You’re on this version");
  assert.ok(page.current[0].open, "the current version starts open");
  // Seen: a reload brings no toast back.
  await app.page.reload();
  await app.page.waitForSelector(".tl [role=option][data-thread-id]", { timeout: 15_000 });
  await sleep(600);
  assert.deepEqual(updateToasts(await app.state()), [], "no second update toast for the same version");
});

test("Update note: launched in the background, the toast waits until Peregrine is in front, and only then counts as seen", { covers: ["settings.whatsNew@update-note"], init: (values) => {
  if (!localStorage.getItem("pg.mock.settings")) localStorage.setItem("pg.mock.settings", JSON.stringify({ values }));
  // The window starts behind another app: no focus until the test brings it forward.
  window.__pgInFront = false;
  Document.prototype.hasFocus = function () { return window.__pgInFront !== false; };
}, initArg: { "app.lastSeenVersion": "0.0.1" } }, async (app) => {
  await app.page.waitForSelector(".tl [role=option][data-thread-id]", { timeout: 15_000 });
  await sleep(800);
  assert.deepEqual(updateToasts(await app.state()), [], "no toast while Peregrine is behind another app");
  const stored = () => app.eval(() => JSON.parse(localStorage.getItem("pg.mock.settings") ?? "{}").values?.["app.lastSeenVersion"] ?? null);
  assert.equal(await stored(), "0.0.1", "not marked seen while unseen");
  await app.eval(() => { window.__pgInFront = true; window.dispatchEvent(new Event("focus")); });
  const s = await app.until((x) => updateToasts(x).length === 1, "the update toast once in front");
  const v = updateToasts(s)[0].replace(/^Updated to /, "");
  await app.page.waitForFunction((want) => JSON.parse(localStorage.getItem("pg.mock.settings") ?? "{}").values?.["app.lastSeenVersion"] === want, v, { timeout: 4000 });
});

test("Update note: never on a first run, nor with 'Show what’s new after updates' off", { covers: ["settings.whatsNew@update-note"] }, async (app) => {
  await sleep(600);
  assert.deepEqual(updateToasts(await app.state()), [], "first run: no toast");
  // Off, then a version change: still none.
  await app.eval(() => localStorage.setItem("pg.mock.settings", JSON.stringify({ values: { "app.lastSeenVersion": "0.0.1", "app.showWhatsNew": false } })));
  await app.page.reload();
  await app.page.waitForSelector(".tl [role=option][data-thread-id]", { timeout: 15_000 });
  await sleep(600);
  assert.deepEqual(updateToasts(await app.state()), [], "setting off: no toast");
});

test("What’s New from the keyboard: ⌘, then K reaches it; the page lists versions, folds a version with ↵ and finds a change", { covers: ["settings.navKeys@settings", "settings.whatsNew@palette"] }, async (app) => {
  await CTX.settings(app);
  await app.press("k");
  await app.until((s) => s.settingsSection === WHATS_NEW, "K wraps to What’s New");
  const page = await whatsNewPage(app);
  assert.ok(page.versions.length > 1, "versions listed");
  assert.equal(page.current.length, 1, "one version marked current");
  // ↵ on a version header folds it and opens it again.
  const expanded = () => app.eval(() => document.querySelector(".wn-rel .wn-head")?.getAttribute("aria-expanded"));
  assert.equal(await expanded(), "true", "the newest version starts open");
  await app.eval(() => document.querySelector(".wn-rel .wn-head")?.focus());
  await app.press("enter");
  await app.page.waitForFunction(() => document.querySelector(".wn-rel .wn-head")?.getAttribute("aria-expanded") === "false", null, { timeout: 4000 });
  await app.press("enter");
  await app.page.waitForFunction(() => document.querySelector(".wn-rel .wn-head")?.getAttribute("aria-expanded") === "true", null, { timeout: 4000 });
  // The find box filters the changes.
  await app.click(".wn-bar .set-keys-search");
  await app.type("palette");
  await app.page.waitForFunction(() => [...document.querySelectorAll(".wn-group > .wn-list > li")].every((l) => /palette/i.test(l.textContent ?? "")), null, { timeout: 4000 });
  const found = await app.eval(() => document.querySelectorAll(".wn-group > .wn-list > li").length);
  assert.ok(found > 0, "find shows matching changes");
  await app.press("escape");
  await app.until((s) => s.focus?.label !== "Find a change", "Esc leaves the field");
  assert.equal((await app.state()).settingsSection, WHATS_NEW, "Settings still open");
});

test("Settings → AI, Model for each job: ↵ picks from the search, ↓/↑ move, Esc closes only the list; then Esc closes Settings", { covers: ["settings.jobModelMenu@settings"] }, async (app) => {
  await CTX.settings(app);
  await app.press("mod+7");
  await app.until((s) => s.settingsSection === "AI", "AI");
  // Per job is folded: open it.
  await app.click('.set-fold[data-setting-id="ai.jobs"]');
  const row = ".ai-jobs > li:nth-child(3)"; // Summaries
  const shown = () => app.eval((r) => document.querySelector(`${r} .ai-job-model`)?.textContent ?? null, row);
  // The model list loads with the section (names and prices come from it).
  await app.page.waitForFunction((r) => document.querySelector(`${r} .ai-job-model`)?.textContent === "Default" && document.querySelector(`${r} .ai-job-pick`)?.getAttribute("data-tip") === "Default: Claude Haiku 4.5", row, { timeout: 4000 });
  await app.click(`${row} .ai-job-pick`);
  await app.until((s) => /^Search .* models for Summaries$/.test(s.focus?.label ?? ""), "cursor in the row's model search");
  await app.type("gemini flash");
  await app.press("enter");
  await app.page.waitForFunction((r) => document.querySelector(`${r} .ai-job-model`)?.textContent === "Gemini 2.5 Flash", row, { timeout: 4000 });
  let s = await app.until((x) => x.focus?.cls?.includes("ai-job-pick"), "focus back on the row");
  assert.ok(only(s, SETTINGS), "↵ picked; Settings still the only dialog");
  // Esc closes the list only.
  await app.press("enter");
  await app.page.waitForSelector(`${row} .ai-job-pop`);
  await app.press("escape");
  await app.page.waitForSelector(`${row} .ai-job-pop`, { state: "detached" });
  s = await app.state();
  assert.ok(only(s, SETTINGS), "Esc closed the list, not Settings");
  assert.equal(await shown(), "Gemini 2.5 Flash", "Esc picked nothing");
  // The list opens with the cursor on the current model: ↵ straight away keeps it.
  const activeOpt = () => app.eval((r) => document.querySelector(`${r} .ai-job-opt.is-active`)?.textContent ?? null, row);
  await app.press("enter");
  await app.page.waitForSelector(`${row} .ai-job-pop`);
  assert.equal(await activeOpt(), "Gemini 2.5 Flash$0.30 in · $2.50 out", "cursor starts on the current model");
  await app.press("enter");
  await app.page.waitForSelector(`${row} .ai-job-pop`, { state: "detached" });
  assert.equal(await shown(), "Gemini 2.5 Flash", "↵ on open kept the model (not back to Default)");
  await app.until((x) => x.focus?.cls?.includes("ai-job-pick"), "focus back on the row");
  // Clicking the row's button again closes its list.
  await app.click(`${row} .ai-job-pick`);
  await app.page.waitForSelector(`${row} .ai-job-pop`);
  await app.click(`${row} .ai-job-pick`);
  await app.page.waitForSelector(`${row} .ai-job-pop`, { state: "detached" });
  // ↓/↑ move: Default is first, the current model next; ↑ to Default, ↵ picks it.
  await app.press("enter");
  await app.page.waitForSelector(`${row} .ai-job-pop`);
  await app.press("down");
  assert.notEqual(await activeOpt(), "Gemini 2.5 Flash$0.30 in · $2.50 out", "↓ moved past the current model");
  await app.press("up");
  assert.equal(await activeOpt(), "Gemini 2.5 Flash$0.30 in · $2.50 out", "↑ back");
  await app.press("up", "enter");
  await app.page.waitForFunction((r) => document.querySelector(`${r} .ai-job-model`)?.textContent === "Default" && document.querySelector(`${r} .ai-job-pick`)?.getAttribute("data-tip") === "Default: Claude Haiku 4.5", row, { timeout: 4000 });
  await app.until((x) => x.focus?.cls?.includes("ai-job-pick"), "focus back on the row");
  await app.press("escape");
  s = await app.until((x) => !x.dialogs.length, "Esc then closes Settings");
  assert.equal(s.title, "Inbox");
});

test("Settings: recording a shortcut, Esc with nothing typed cancels (Settings stays open)", { covers: ["settings.recordShortcut@settings"] }, async (app) => {
  await CTX.settings(app);
  await app.press("mod+6");
  await app.until((s) => s.settingsSection === "Shortcuts", "Shortcuts");
  const row = '.set-key-row:has(.set-key-title[data-tip="triage.star"])';
  await app.click(`${row} .set-key-btn`);
  await app.page.waitForSelector(`${row}.is-recording`);
  await app.press("escape");
  await app.page.waitForSelector(`${row}:not(.is-recording)`);
  const s = await app.state();
  assert.ok(has(s, SETTINGS), "Esc cancelled the recording, not Settings");
  assert.equal(await app.eval((r) => document.querySelector(r)?.classList.contains("is-changed"), row), false, "nothing changed");
});

test("Settings: ⌘1 can be recorded as a shortcut (the section keys do not take it while recording)", { covers: ["settings.recordShortcut@settings", "settings.sectionKeys@settings"] }, async (app) => {
  await CTX.settings(app);
  await app.press("mod+6");
  await app.until((s) => s.settingsSection === "Shortcuts", "Shortcuts");
  const row = '.set-key-row:has(.set-key-title[data-tip="ai.settings"])';
  await app.click(`${row} .set-key-add`);
  await app.page.waitForSelector(`${row}.is-recording`);
  await app.press("mod+1");
  await sleep(700);
  const s = await app.state();
  assert.equal(s.settingsSection, "Shortcuts", `⌘1 while recording switched Settings to ${s.settingsSection} (the recording is lost)`);
  await app.page.waitForSelector(`${row}.is-changed`, { timeout: 3000 });
});

test("Settings: while recording, every key is captured (Q J recorded; J does not move the section)", { covers: ["settings.recordShortcut@settings"] }, async (app) => {
  const rows = (await app.state()).rows.map((r) => r.id);
  await CTX.settings(app);
  await app.press("mod+6");
  await app.until((s) => s.settingsSection === "Shortcuts", "Shortcuts");
  const row = '.set-key-row:has(.set-key-title[data-tip="ai.settings"])';
  await app.click(`${row} .set-key-add`);
  await app.page.waitForSelector(`${row}.is-recording`);
  await app.press("q j");
  await app.page.waitForSelector(`${row}.is-changed`, { timeout: 4000 });
  const s = await app.state();
  assert.equal(s.settingsSection, "Shortcuts", "J was recorded, not handled by the section list");
  assert.match(await app.eval((r) => document.querySelector(r)?.textContent ?? "", row), /Q\s*J/, "Q J recorded as a sequence");
  await app.press("escape");
  await app.until((x) => !has(x, SETTINGS), "closed");
  await app.blur();
  assert.deepEqual((await app.state()).rows.map((r) => r.id), rows, "nothing archived behind");
  // And the new binding works: Q J opens Settings → AI.
  await app.press("q j");
  await app.until((x) => has(x, SETTINGS) && x.settingsSection === "AI", "Q J runs AI settings");
});

// ════════════════════════════════════════════════════════════════════════
// help.shortcuts (?) and the sheet's keys
// ════════════════════════════════════════════════════════════════════════

for (const ctx of ["list", "thread", "search", "snoozed", "scheduled"]) {
  test(`? opens the shortcut sheet in ${ctx}; ? again closes it`, { covers: [`help.shortcuts@${ctx}`, "help.shortcuts@sheet"] }, async (app) => {
    const before = await CTX[ctx](app);
    await app.press("?");
    let s = await app.until((x) => has(x, SHEET), "sheet open");
    assert.ok(only(s, SHEET));
    assert.equal(await dom.sheetFilter(app), "", "? was not typed into the filter");
    if (ctx === "list") {
      assert.equal(await dom.sheetDim(app, "nav.down"), false, "J is live in the list");
      assert.equal(await dom.sheetDim(app, "ai.compose"), true, "⌘J is dimmed in the list");
    }
    if (ctx === "thread") assert.equal(await dom.sheetDim(app, "ai.compose"), true, "⌘J is dimmed in a conversation");
    await app.press("?");
    s = await app.until((x) => !has(x, SHEET), "? closed it");
    assert.equal(s.thread?.id ?? null, before.thread?.id ?? null);
    assert.equal(s.title, before.title);
  });
}

for (const ctx of ["typing", "palette", "settings", "move-picker", "when-picker", "ai-ask"]) {
  test(`? does nothing in ${ctx}`, { covers: [`help.shortcuts@${ctx}`] }, async (app) => {
    await CTX[ctx](app);
    await inert(app, "?", ctx);
  });
}

test("? in the composer body types ?", { covers: ["help.shortcuts@composer"] }, async (app) => {
  await CTX.composer(app);
  await typesIntoBody(app, "?", "?", "the composer");
});

test("Sheet: Esc closes; arrows and pages scroll; nothing reaches the list", { covers: ["sheet.keys@sheet"] }, async (app) => {
  const s0 = await app.state();
  await CTX.sheet(app);
  assert.equal(await dom.sheetScroll(app), 0);
  await app.press("down");
  const a = await dom.sheetScroll(app);
  assert.ok(a > 0, `↓ scrolled (${a})`);
  await app.press("pagedown");
  const b = await dom.sheetScroll(app);
  assert.ok(b > a, `PageDown scrolled further (${b})`);
  await app.press("up");
  assert.ok((await dom.sheetScroll(app)) < b, "↑ scrolled back");
  await app.press("pageup", "pageup");
  assert.equal(await dom.sheetScroll(app), 0, "PageUp to the top");
  await app.press("escape");
  const s = await app.until((x) => !has(x, SHEET), "Esc closed");
  assert.equal(s.cursor.id, s0.cursor.id, "the arrows did not move the list cursor");
});

test("Sheet: letters filter (not shortcuts), ⌫ erases, ? types once the filter has text", { covers: ["sheet.keys@sheet"] }, async (app) => {
  const rows = (await app.state()).rows.map((r) => ({ id: r.id, starred: r.starred }));
  await CTX.sheet(app);
  await app.press("e", "s", "a");
  assert.equal(await dom.sheetFilter(app), "esa");
  await app.press("backspace");
  assert.equal(await dom.sheetFilter(app), "es");
  await app.press("?");
  assert.equal(await dom.sheetFilter(app), "es?", "? with text in the filter types");
  assert.ok(has(await app.state(), SHEET), "still open");
  // Click into the sheet body (focus leaves the filter): typing still goes to the filter.
  await app.page.click(".sks-title");
  await app.press("a");
  assert.equal(await dom.sheetFilter(app), "es?a", "typed into the filter from elsewhere in the sheet");
  await app.press("escape");
  await app.until((x) => !has(x, SHEET), "closed");
  assert.deepEqual((await app.state()).rows.map((r) => ({ id: r.id, starred: r.starred })), rows, "E/S never archived or starred");
});

test("Sheet: with focus off the filter, Backspace erases and ? closes when empty", { covers: ["sheet.keys@sheet"] }, async (app) => {
  await CTX.sheet(app);
  await app.page.click(".sks-title");
  await app.press("j");
  assert.equal(await dom.sheetFilter(app), "j");
  await app.page.click(".sks-title");
  await app.press("backspace");
  assert.equal(await dom.sheetFilter(app), "");
  await app.page.click(".sks-title");
  await app.press("?");
  await app.until((x) => !has(x, SHEET), "? closed with an empty filter");
});

// ════════════════════════════════════════════════════════════════════════
// The palette's own keys
// ════════════════════════════════════════════════════════════════════════

test("Palette: ↓/↑ and ⌃N/⌃P move (wrapping), PageDown/PageUp jump 8", { covers: ["palette.nav@palette"] }, async (app) => {
  await CTX.palette(app);
  let a = await dom.palActive(app);
  assert.equal(a.index, 0);
  const n = a.count;
  assert.ok(n > 10, `enough rows to page (${n})`);
  const steps = [
    ["down", 1],
    ["ctrl+n", 2],
    ["up", 1],
    ["ctrl+p", 0],
    ["up", n - 1],
    ["down", 0],
    ["pagedown", 8],
    ["pagedown", 16],
    ["pageup", 8],
    ["pageup", 0],
    ["pageup", 0],
  ];
  for (const [k, want] of steps) {
    await app.press(k);
    a = await dom.palActive(app);
    assert.equal(a.index, want, `after ${k}`);
  }
  assert.equal(await dom.palInput(app), "", "⌃N / ⌃P typed nothing");
});

test("Palette: ↵ runs the active command and closes (Go to Starred)", { covers: ["palette.enter@palette"] }, async (app) => {
  await paletteRun(app, "go to starred", "Go to Starred");
  await app.until((s) => s.title === "Starred", "Starred view");
});

test("Palette: ↵ on a typed command after moving with ↓ runs that one, not the first", { covers: ["palette.enter@palette"] }, async (app) => {
  await openPalette(app);
  await app.type("settings");
  await app.press("down");
  const a = await dom.palActive(app);
  assert.ok(a.index === 1 && a.title, "second row active");
  await app.press("enter");
  await app.until((s) => !has(s, PAL), "closed");
  const want = Object.fromEntries([...PALETTE_SETTINGS.map(([, , title, section]) => [title, section]), ["Settings", "Accounts"]])[a.title];
  // The command runs on the frame after the palette closes: wait for its effect, not a fixed time.
  if (want) await app.until((s) => s.settingsSection === want, `ran "${a.title}" (Settings on ${want})`);
  else {
    await sleep(200);
    const s = await app.state();
    assert.ok(s.dialogs.length || s.title, `ran "${a.title}"`);
  }
});

// ════════════════════════════════════════════════════════════════════════
// Rebinding (Settings → Shortcuts)
// ════════════════════════════════════════════════════════════════════════

const STAR = '.set-key-row:has(.set-key-title[data-tip="triage.star"])';

async function shortcutsSection(app) {
  await CTX.settings(app);
  await app.press("mod+6");
  await app.until((s) => s.settingsSection === "Shortcuts", "Shortcuts");
}

async function leaveSettings(app) {
  await app.press("escape");
  await app.until((x) => !has(x, SETTINGS), "settings closed");
  await app.blur();
}

/** Click a chip (or "+"/"Add shortcut") of `row`, press `keys`, wait for it to be saved. */
async function record(app, row, which, keys) {
  await app.click(`${row} ${which}`);
  await app.page.waitForSelector(`${row}.is-recording`);
  await app.press(keys);
  await app.page.waitForSelector(`${row}:not(.is-recording)`, { timeout: 4000 });
}

test("Rebind: Reset brings S back for Star", { covers: ["rebind@settings"] }, async (app) => {
  await shortcutsSection(app);
  await record(app, STAR, ".set-key-btn", "y");
  await app.page.waitForSelector(`${STAR}.is-changed`);
  await app.click(`${STAR} .set-key-reset`);
  await app.page.waitForSelector(`${STAR}:not(.is-changed)`);
  await leaveSettings(app);
  await inert(app, "y", "the list after Reset");
  await app.press("s");
  await app.until((s) => s.rows[0].starred, "S stars again");
});

test("Rebind: a sequence (G X) stars; S no longer does", { covers: ["rebind@settings"] }, async (app) => {
  await shortcutsSection(app);
  await record(app, STAR, ".set-key-btn", "g x");
  await app.page.waitForSelector(`${STAR}.is-changed`);
  await leaveSettings(app);
  await inert(app, "s", "the list (S unbound)");
  await app.press("g x");
  await app.until((s) => s.rows[0].starred, "G X stars");
});

test("Rebind: a modified chord (⌘⇧Y) stars", { covers: ["rebind@settings"] }, async (app) => {
  await shortcutsSection(app);
  await record(app, STAR, ".set-key-btn", "mod+shift+y");
  await app.page.waitForSelector(`${STAR}.is-changed`);
  await leaveSettings(app);
  await app.press("mod+shift+y");
  await app.until((s) => s.rows[0].starred, "⌘⇧Y stars");
});

test("Rebind: Remove leaves Star keyless; S does nothing and the sheet shows no key", { covers: ["rebind@settings"] }, async (app) => {
  await shortcutsSection(app);
  await app.click(`${STAR} .set-key-x`);
  await app.page.waitForSelector(`${STAR} .set-key-add.is-empty`);
  await leaveSettings(app);
  await inert(app, "s", "the list (Star unbound)");
  assert.equal((await app.state()).rows[0].starred, false);
  await app.press("?");
  await app.until((s) => has(s, SHEET), "sheet");
  const none = await app.eval(() => !!document.querySelector('.sks-row[data-cmd="triage.star"] .sks-none'));
  assert.ok(none, "the sheet shows — for Star");
});

test("Rebind ⇧S → ⇧Z: ⇧Z summarises in a conversation, ⇧S no longer does (survives J/K)", { covers: ["rebind@settings", "ai.summarize@thread"] }, async (app) => {
  await shortcutsSection(app);
  const row = '.set-key-row:has(.set-key-title[data-tip="ai.summarize"])';
  await record(app, row, ".set-key-btn", "shift+z");
  await app.page.waitForSelector(`${row}.is-changed`);
  await leaveSettings(app);
  await app.openThread();
  await app.press("j", "k");
  await app.until((s) => s.thread, "conversation");
  await inert(app, "shift+s", "a conversation (⇧S unbound)");
  await app.press("shift+z");
  await app.until((s) => s.summary, "⇧Z summarises");
});

test("Rebind ⌘K → ⌘⇧P: the palette follows; ⌘K does nothing", { covers: ["rebind@settings", "palette.open@list"] }, async (app) => {
  await shortcutsSection(app);
  const row = '.set-key-row:has(.set-key-title[data-tip="palette.open"])';
  await record(app, row, ".set-key-btn", "mod+shift+p");
  await app.page.waitForSelector(`${row}.is-changed`);
  await leaveSettings(app);
  await inert(app, "mod+k", "the list (⌘K unbound)");
  await app.press("mod+shift+p");
  await app.until((s) => has(s, PAL), "⌘⇧P opens the palette");
});

// ── Settings → AI opened from a card: the cursor request is one-shot ─────

test("Settings → AI from a card, then ⌘1 and J down the section list: reaching AI keeps the cursor in the list (the card's field focus is spent)", { covers: ["ai.settings@ai-card", "settings.navKeys@settings", "settings.sectionKeys@settings"], query: { ai: "key" } }, async (app) => {
  await app.openThread();
  await app.press("shift+s");
  await app.until((x) => x.summary === "error", "no-model card");
  await app.click("section.ai-sum [data-ai-next]");
  await app.until((x) => only(x, SETTINGS) && x.settingsSection === "AI" && /^Search .* models$/.test(x.focus?.label ?? ""), "Settings → AI, cursor in the model search");
  await app.press("mod+1");
  await app.until((x) => x.settingsSection === "Accounts", "⌘1: Accounts");
  const navFocused = () => app.eval(() => !!document.activeElement?.classList.contains("set-nav-item"));
  for (let i = 0; i < 6; i++) await app.press("j");
  let s = await app.until((x) => x.settingsSection === "AI", "J ×6: AI");
  await app.settle(100);
  assert.ok(await navFocused(), `focus stays on the section list (focus: ${JSON.stringify(s.focus)})`);
  await app.press("j");
  s = await app.until((x) => x.settingsSection === "General", "one more J: General");
  // The mouse: clicking AI in the list does not pull the cursor into a field either.
  await app.page.click(".set-nav-item:has-text('AI')");
  await app.until((x) => x.settingsSection === "AI", "AI clicked");
  await app.settle(100);
  assert.ok(!(await app.state()).focus?.editable, "no field took the cursor");
  await app.press("escape");
  await app.until((x) => !x.dialogs.length, "Esc closes Settings");
});

// ── Over the Add-account modal: one dialog at a time ─────────────────────

async function addAccountOpen(app) {
  await app.click(".sb-add");
  return app.until((x) => only(x, "Add account"), "Add account open");
}

test("⌘K over Add account: the modal closes and the palette opens in its place (one dialog), in the list and over a conversation", { covers: ["palette.open@add-account"] }, async (app) => {
  for (const inThread of [false, true]) {
    const t = inThread ? await app.openThread() : null;
    await addAccountOpen(app);
    await app.press("mod+k");
    let s = await app.until((x) => only(x, PAL) && x.focus?.editable, "only the palette, cursor in its input");
    // What is typed goes into the visible palette.
    await app.type("inbox");
    assert.equal(await app.eval(() => document.querySelector("[role=dialog] input.pal-input")?.value), "inbox");
    await app.press("escape");
    s = await app.until((x) => !x.dialogs.length, "one Esc closes it: nothing left");
    assert.equal(s.thread?.id ?? null, t?.thread.id ?? null, "the conversation (if any) stays");
  }
});

test("⌘, over Add account: the modal closes and Settings opens on Accounts in its place (one dialog)", { covers: ["settings.open@add-account"] }, async (app) => {
  const t = await app.openThread();
  await addAccountOpen(app);
  await app.press("mod+,");
  let s = await app.until((x) => only(x, SETTINGS) && x.settingsSection === "Accounts", "only Settings, on Accounts");
  await app.press("escape");
  s = await app.until((x) => !x.dialogs.length, "one Esc closes it: nothing left");
  assert.equal(s.thread?.id, t.thread.id, "the conversation stays");
});

test("Over Add account: ? / ⇧A / slash do nothing (no sheet, no Ask, no search under it)", { covers: ["help.shortcuts@add-account", "ai.ask@add-account", "search.open@add-account"] }, async (app) => {
  await addAccountOpen(app);
  const pick = (x) => ({ dialogs: x.dialogs, search: x.search, title: x.title, toasts: x.toasts });
  for (const k of ["?", "shift+a", "/"]) await app.unchanged(() => app.press(k), pick, `${k} behind Add account`, 250);
  await app.press("escape");
  await app.until((x) => !x.dialogs.length, "closed");
});

// ── recommended models (docs/ai-speed-and-cost.md §6) ─────────────────────────

/** Settings has settled (the model list and status loaded, nothing re-rendering): focus the
 *  button and press ↵ on it. */
async function focusAndEnter(app, sel) {
  await app.settle(250);
  await app.eval((x) => document.querySelector(x)?.focus(), sel);
  await app.page.waitForFunction((x) => document.activeElement === document.querySelector(x), sel, { timeout: 2000 });
  await app.press("enter");
}

test("Palette 'Use recommended AI models': the preset goes on with a Z undo toast; Z puts the choices back", { covers: ["ai.useRecommended@palette", "recommendedModels.undo@list"], query: { ai: "claude", aijobs: "demo" } }, async (app) => {
  await paletteRun(app, "recommended", "Use recommended AI models");
  let s = await app.until((x) => x.toasts.some((t) => /Recommended models are on/.test(t)), "toast: on");
  await app.press("z");
  s = await app.until((x) => x.toasts.some((t) => /Your model choices are back/.test(t)), "toast: undone");
  // Z went to this undo only: the conversation list is as it was.
  assert.ok(s.rows.length > 0);
  // Again, then open Settings › AI › Per job: the rows say which recommended model they use.
  await paletteRun(app, "recommended", "Use recommended AI models");
  await app.until((x) => x.toasts.some((t) => /Recommended models are on/.test(t)), "toast: on again");
  await paletteRun(app, "ai settings", "AI settings");
  await app.page.waitForSelector('[data-setting-id="ai.jobs"]');
  await app.page.click('button[data-setting-id="ai.jobs"]');
  await app.page.waitForSelector(".ai-jobs-rec-btn");
  // The model list loads after the fold opens: names replace ids.
  await app.page.waitForFunction(() => [...document.querySelectorAll(".ai-job .ai-job-model")].some((e) => e.textContent === "Recommended · Claude Haiku 5.5"), null, { timeout: 4000 });
  const txt = await app.eval(() => ({
    btn: document.querySelector(".ai-jobs-rec-btn")?.textContent ?? "",
    rows: [...document.querySelectorAll(".ai-job .ai-job-model")].map((e) => e.textContent),
  }));
  assert.equal(txt.btn, "Recommended models are on");
  assert.ok(txt.rows.includes("Recommended · Claude Haiku 5.5"), JSON.stringify(txt.rows));
  assert.ok(txt.rows.includes("Recommended · Claude Sonnet 5.5"), JSON.stringify(txt.rows));
});

test("Settings › AI › Per job: ↵ on 'Use recommended models' turns them on; Z restores the per-job choices", { covers: ["ai.settings@palette", "recommendedModels.undo@settings"], query: { ai: "claude", aijobs: "demo" } }, async (app) => {
  await paletteRun(app, "ai settings", "AI settings");
  await app.page.waitForSelector('[data-setting-id="ai.jobs"]');
  await app.page.click('button[data-setting-id="ai.jobs"]');
  await app.page.waitForSelector(".ai-jobs-rec-btn");
  const rows = () => app.eval(() => [...document.querySelectorAll(".ai-job .ai-job-model")].map((e) => e.textContent));
  await app.page.waitForFunction(() => [...document.querySelectorAll(".ai-job .ai-job-model")].some((e) => e.textContent === "Claude Opus 5.5"), null, { timeout: 4000 });
  const before = await rows();
  assert.ok(before.includes("Claude Opus 5.5"), JSON.stringify(before));
  await focusAndEnter(app, ".ai-jobs-rec-btn");
  await app.until((x) => x.toasts.some((t) => /Recommended models are on/.test(t)), "toast: on");
  await app.page.waitForFunction(() => document.querySelector(".ai-jobs-rec-btn")?.textContent === "Recommended models are on", null, { timeout: 4000 });
  const on = await rows();
  assert.ok(!on.includes("Claude Opus 5.5"), "the choices are cleared");
  assert.ok(on.every((r) => r.startsWith("Recommended · ")), JSON.stringify(on));
  // Z with focus on the (now disabled) button: not a field, so it undoes.
  await app.blur();
  await app.press("z");
  await app.until((x) => x.toasts.some((t) => /Your model choices are back/.test(t)), "toast: undone");
  await app.page.waitForFunction(() => [...document.querySelectorAll(".ai-job .ai-job-model")].some((e) => e.textContent === "Claude Opus 5.5"), null, { timeout: 4000 });
  assert.ok((await app.state()).dialogs.length > 0, "Settings stays open");
});

test("Recommended models' Z: typed into a field it is a letter (nothing undone); after another action Z is the app's undo again", { covers: ["recommendedModels.undo@typing"], query: { ai: "claude", aijobs: "demo" } }, async (app) => {
  await paletteRun(app, "recommended", "Use recommended AI models");
  await app.until((x) => x.toasts.some((t) => /Recommended models are on/.test(t)), "toast: on");
  // In the search field: Z is typed, nothing is undone.
  await app.press("/");
  await app.until((x) => !!x.focus?.editable, "search field focused");
  await app.press("z");
  await app.settle(150);
  let s = await app.state();
  assert.ok(!s.toasts.some((t) => /Your model choices are back/.test(t)), "not undone from a field");
  const typed = await app.eval(() => document.activeElement?.value ?? "");
  assert.equal(typed, "z", "the letter went into the field");
  await app.press("escape");
  await app.blur();
  // A newer undoable action (E: marked done, with its own Z toast): Z now undoes that.
  const before = (await app.state()).rows.length;
  await app.press("e");
  await app.until((x) => x.rows.length === before - 1, "marked done");
  await app.press("z");
  s = await app.until((x) => x.rows.length === before, "Z undid the newer action");
  assert.ok(!s.toasts.some((t) => /Your model choices are back/.test(t)), "the recommended models were not undone");
});

test("Settings › AI › Per job with the preset on: 'Use my default model' turns it off and every row says Default again", { covers: ["ai.settings@palette"], query: { ai: "claude", aipreset: "recommended" } }, async (app) => {
  await paletteRun(app, "ai settings", "AI settings");
  await app.page.waitForSelector('[data-setting-id="ai.jobs"]');
  await app.page.click('button[data-setting-id="ai.jobs"]');
  await app.page.waitForSelector(".ai-jobs-rec-off");
  await app.page.waitForFunction(() => [...document.querySelectorAll(".ai-job .ai-job-model")].every((e) => e.textContent.startsWith("Recommended · ")), null, { timeout: 4000 });
  await focusAndEnter(app, ".ai-jobs-rec-off");
  await app.until((x) => x.toasts.some((t) => /uses your default model/.test(t)), "toast: default model");
  await app.page.waitForFunction(() => [...document.querySelectorAll(".ai-job .ai-job-model")].every((e) => e.textContent === "Default"), null, { timeout: 4000 });
  assert.equal(await app.eval(() => !!document.querySelector(".ai-jobs-rec-off")), false, "the switch is gone with the preset");
  assert.equal(await app.eval(() => document.querySelector(".ai-jobs-rec-btn")?.textContent ?? ""), "Use recommended models");
});
