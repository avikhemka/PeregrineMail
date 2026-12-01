import { describe, expect, it } from "vitest";
import { Keymap, M1_COMMANDS, M2_COMMANDS, M4_COMMANDS, M5_COMMANDS, M6_COMMANDS } from "../../lib/keys";
import { allConflicts, applyOverrides, bindReplacing, bindingProblem, findConflicts, knownOverrides, resetCommand, withKeys } from "./keymapEdit";
import { DEFAULTS, normalizeAddress, normalizeDomain, validateSetting } from "./schema";
import { resolveTheme } from "./theme";

function km() {
  const k = new Keymap();
  for (const c of [...M1_COMMANDS, ...M2_COMMANDS, ...M4_COMMANDS, ...M5_COMMANDS, ...M6_COMMANDS]) k.define(c);
  return k;
}

describe("keymap rebinding (SET-4)", () => {
  it("lists every command with its default keys, normalised", () => {
    const defs = km().definitions();
    expect(defs.find((d) => d.id === "settings.open")?.keys).toEqual(["mod+,"]);
    expect(defs.find((d) => d.id === "composer.from")?.keys).toEqual(["mod+shift+f"]);
    expect(defs.find((d) => d.id === "splits.edit")?.keys).toEqual([]);
  });

  it("applies overrides to the live keymap and resets to defaults", () => {
    const k = km();
    let ran = "";
    k.on("triage.archive", () => void (ran = "archive"));
    k.on("nav.down", () => void (ran = "down"));
    applyOverrides(k, { "triage.archive": ["y"] });
    expect(k.keysFor("triage.archive")).toEqual(["y"]);
    expect(k.handle({ key: "y" })).toBe(true);
    expect(ran).toBe("archive");
    expect(k.handle({ key: "e" })).toBe(false); // old key freed
    // Sequences work as bindings too.
    applyOverrides(k, { "nav.down": ["g j"] });
    expect(k.keysFor("triage.archive")).toEqual(["e"]); // not in overrides → default again
    expect(k.handle({ key: "g" }, 0)).toBe(true);
    expect(k.handle({ key: "j" }, 100)).toBe(true);
    expect(ran).toBe("down");
    applyOverrides(k, {});
    expect(k.keysFor("nav.down")).toEqual(["j", "down"]);
  });

  it("keeps overrides minimal", () => {
    const defs = km().definitions();
    let o = withKeys(defs, {}, "triage.archive", ["Y"]);
    expect(o).toEqual({ "triage.archive": ["y"] });
    o = withKeys(defs, o, "triage.archive", ["e"]);
    expect(o).toEqual({});
    expect(withKeys(defs, {}, "triage.star", [])).toEqual({ "triage.star": [] }); // unbound
    expect(resetCommand(defs, { "triage.star": [] }, "triage.star")).toEqual({});
  });

  it("drops overrides for commands this build doesn't know", () => {
    const defs = km().definitions();
    expect(knownOverrides(defs, { "triage.archive": ["y"], "gone.command": ["q"] })).toEqual({ "triage.archive": ["y"] });
  });
});

describe("conflict detection", () => {
  const defs = km().definitions();

  it("finds the same shortcut on another command", () => {
    const c = findConflicts(defs, {}, "triage.archive", "mod+k");
    expect(c).toEqual([{ kind: "same", id: "palette.open", title: "Command palette", seq: "mod+k" }]);
    expect(findConflicts(defs, {}, "triage.archive", "Shift+Cmd+L").map((x) => x.id)).toEqual(["composer.sendLater"]);
  });

  it("finds sequence prefixes both ways", () => {
    const c = findConflicts(defs, {}, "triage.archive", "g");
    expect(c.every((x) => x.kind === "prefix")).toBe(true);
    expect(c.map((x) => x.id)).toContain("go.inbox");
    expect(findConflicts(defs, {}, "triage.archive", "e i")).toEqual([{ kind: "prefix", id: "triage.archive", title: "Mark done", seq: "e" }].filter((x) => x.id !== "triage.archive"));
    expect(findConflicts(defs, {}, "triage.star", "e i").map((x) => x.id)).toEqual(["triage.archive"]);
  });

  it("allows shares that exist by design and across contexts", () => {
    // Enter: open conversation, then reply all inside one.
    expect(findConflicts(defs, {}, "compose.replyAll", "enter")).toEqual([]);
    // ⌫ unsnoozes in Snoozed and cancels in Scheduled.
    expect(findConflicts(defs, {}, "snooze.cancel", "backspace")).toEqual([]);
    // Composer-only vs Scheduled-only commands may share (⌘↵ is Send now in Scheduled); Send
    // in the same composer still clashes.
    expect(findConflicts(defs, {}, "composer.followUp", "mod+enter").map((x) => x.id)).toEqual(["composer.send"]);
    // But composer vs a global command is a clash.
    expect(findConflicts(defs, {}, "composer.followUp", "mod+k").map((x) => x.id)).toEqual(["palette.open"]);
  });

  it("sees overrides, and the defaults have no clashes", () => {
    expect(allConflicts(defs, {}).size).toBe(0);
    const o = { "triage.star": ["e"] };
    expect(findConflicts(defs, o, "triage.unread", "e").map((x) => x.id).sort()).toEqual(["triage.archive", "triage.star"]);
    expect([...allConflicts(defs, o).keys()].sort()).toEqual(["triage.archive", "triage.star"]);
  });

  it("“use here instead” moves the key", () => {
    let o = bindReplacing(defs, {}, "triage.archive", "mod+k");
    expect(o["palette.open"]).toEqual([]);
    expect(o["triage.archive"]).toEqual(["e", "mod+k"]);
    // Replacing one key of a command keeps its position.
    o = bindReplacing(defs, {}, "nav.down", "n", "j");
    expect(o["nav.down"]).toEqual(["n", "down"]);
    // A prefix clash removes the clashing sequences from the others.
    o = bindReplacing(defs, {}, "triage.archive", "g");
    expect(o["go.inbox"]).toEqual([]);
    expect(allConflicts(defs, o).size).toBe(0);
  });

  it("refuses unusable shortcuts", () => {
    expect(bindingProblem("triage.archive", "mod+q")).toMatch(/quits/);
    expect(bindingProblem("composer.send", "s")).toMatch(/Composer shortcuts need/);
    expect(bindingProblem("composer.send", "mod+s")).toBeNull();
    expect(bindingProblem("triage.archive", "a b c d")).toMatch(/three/);
    expect(bindingProblem("triage.archive", "escape")).toMatch(/Esc/);
    expect(bindingProblem("triage.archive", "y")).toBeNull();
  });
});

describe("settings form validation", () => {
  it("checks ranges", () => {
    expect(validateSetting("undoSendSeconds", 0)).toEqual({ ok: true, value: 0 });
    expect(validateSetting("undoSendSeconds", "15")).toEqual({ ok: true, value: 15 });
    expect(validateSetting("undoSendSeconds", 31).ok).toBe(false);
    expect(validateSetting("undoSendSeconds", 2.5).ok).toBe(false);
    expect(validateSetting("sendLateThresholdMinutes", 0).ok).toBe(false);
    expect(validateSetting("sendLateThresholdMinutes", 1440)).toEqual({ ok: true, value: 1440 });
    expect(validateSetting("sendLateThresholdMinutes", "")).toMatchObject({ ok: false, reason: "Use a whole number of minutes." });
  });

  it("normalises domains and addresses", () => {
    expect(normalizeDomain(" @Example.COM. ")).toBe("example.com");
    expect(normalizeDomain("localhost")).toBeNull();
    expect(normalizeDomain("bad_domain.com")).toBeNull();
    expect(normalizeDomain("-a.com")).toBeNull();
    expect(normalizeAddress("News@Shop.Example")).toBe("news@shop.example");
    expect(normalizeAddress("shop.example")).toBeNull();
    expect(validateSetting("internalDomains", ["A.com", "a.com", "@b.org"])).toEqual({ ok: true, value: ["a.com", "b.org"] });
    expect(validateSetting("internalDomains", ["not a domain"])).toMatchObject({ ok: false });
    expect(validateSetting("reading.imageAllowSenders", ["x@y.com", "y.com"])).toMatchObject({ ok: false, reason: "“y.com” isn’t a valid email address." });
  });

  it("checks enums, flags and shapes", () => {
    expect(validateSetting("appearance.theme", "dark").ok).toBe(true);
    expect(validateSetting("appearance.theme", "sepia").ok).toBe(false);
    expect(validateSetting("reading.remoteImages", "allow").ok).toBe(true);
    expect(validateSetting("reading.remoteImages", "always").ok).toBe(false);
    expect(validateSetting("notify.enabled", "yes").ok).toBe(false);
    expect(validateSetting("app.launchAtLogin", true)).toEqual({ ok: true, value: true });
    expect(validateSetting("app.launchAtLogin", "yes").ok).toBe(false);
    expect(validateSetting("compose.defaultIdentityId", "  ")).toEqual({ ok: true, value: null });
    expect(validateSetting("keys.bindings", { "nav.down": ["Shift+J"] })).toEqual({ ok: true, value: { "nav.down": ["shift+j"] } });
    expect(validateSetting("keys.bindings", { "nav.down": "j" }).ok).toBe(false);
    expect(validateSetting("keys.bindings", { "bad id": ["j"] }).ok).toBe(false);
    expect(validateSetting("compose.snippets", [{ id: "1", name: "Hi", trigger: "hi", body: "Hello" }]).ok).toBe(true);
    expect(validateSetting("compose.snippets", [{ id: "1" }]).ok).toBe(false);
  });

  it("every default is valid", () => {
    for (const [k, v] of Object.entries(DEFAULTS)) expect(validateSetting(k as keyof typeof DEFAULTS, v)).toEqual({ ok: true, value: v });
  });
});

describe("theme (SET-3)", () => {
  it("follows the system unless chosen", () => {
    expect(resolveTheme("system", true)).toBe("dark");
    expect(resolveTheme("system", false)).toBe("light");
    expect(resolveTheme("light", true)).toBe("light");
    expect(resolveTheme("dark", false)).toBe("dark");
  });
});
