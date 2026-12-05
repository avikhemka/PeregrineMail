// Settings → General → macOS: the global New Email shortcut and the default mail app.
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { DefaultMailAppView, NewEmailHotkeyView, appName, hotkeyLabel, recordStep } from "./NativeSettings";
import { DEFAULTS, validateHotkey, validateSetting } from "./schema";

const key = (k: string, code: string, m: { meta?: boolean; ctrl?: boolean; alt?: boolean; shift?: boolean } = {}) => ({
  key: k,
  code,
  metaKey: !!m.meta,
  ctrlKey: !!m.ctrl,
  altKey: !!m.alt,
  shiftKey: !!m.shift,
});

describe("global New Email shortcut", () => {
  it("is off by default and validates like the backend", () => {
    expect(DEFAULTS["app.newEmailHotkey"]).toBeNull();
    expect(validateSetting("app.newEmailHotkey", null)).toEqual({ ok: true, value: null });
    expect(validateHotkey("Alt+Mod+N")).toEqual({ ok: true, value: "mod+alt+n" });
    expect(validateHotkey("ctrl+alt+space")).toEqual({ ok: true, value: "ctrl+alt+space" });
    for (const bad of ["n", "shift+n", "g i", "mod+q", "mod+w", "hyper+n", "mod+enter", 3]) expect(validateHotkey(bad).ok, String(bad)).toBe(false);
    // One modifier is never enough system-wide (⌘N/⌘S/⌘⇧N in other apps, ⌥N types ñ, ⌃N moves the caret).
    for (const bad of ["mod+n", "mod+s", "mod+t", "mod+shift+n", "alt+n", "alt+shift+n", "ctrl+n", "ctrl+shift+space"])
      expect(validateHotkey(bad).ok, bad).toBe(false);
  });

  it("records a chord, ignores bare modifiers, cancels on Esc and refuses typing keys", () => {
    expect(recordStep(key("∂", "KeyN", { meta: true, alt: true }))).toEqual({ kind: "set", chord: "mod+alt+n" });
    expect(recordStep(key("Meta", "MetaLeft", { meta: true }))).toEqual({ kind: "ignore" });
    expect(recordStep(key("Escape", "Escape"))).toEqual({ kind: "cancel" });
    expect(recordStep(key("n", "KeyN")).kind).toBe("reject");
    expect(recordStep(key("N", "KeyN", { shift: true })).kind).toBe("reject");
    expect(recordStep(key("q", "KeyQ", { meta: true })).kind).toBe("reject");
    expect(recordStep(key("n", "KeyN", { meta: true })).kind).toBe("reject");
    expect(recordStep(key("n", "KeyN", { ctrl: true, alt: true }))).toEqual({ kind: "set", chord: "ctrl+alt+n" });
  });

  it("shows the current shortcut and the right buttons", () => {
    expect(hotkeyLabel(null)).toBe("Off");
    expect(hotkeyLabel("ctrl+alt+n")).toBe("⌃⌥N");
    const off = renderToStaticMarkup(<NewEmailHotkeyView value={null} recording={false} state={{ kind: "idle" }} onRecord={() => {}} onClear={() => {}} />);
    expect(off).toContain(">Off<");
    expect(off).toContain(">Record<");
    expect(off).not.toContain("More for New email from anywhere");
    const on = renderToStaticMarkup(<NewEmailHotkeyView value="mod+alt+n" recording={false} state={{ kind: "idle" }} onRecord={() => {}} onClear={() => {}} />);
    expect(on).toContain("⌘⌥N");
    expect(on).toContain(">Change<");
    // Turn off sits in the row's ⋯ menu.
    expect(on).toContain('aria-label="More for New email from anywhere"');
    const rec = renderToStaticMarkup(<NewEmailHotkeyView value="mod+alt+n" recording state={{ kind: "idle" }} onRecord={() => {}} onClear={() => {}} />);
    expect(rec).toContain("Press keys…");
    expect(rec).toContain("Cancel");
  });
});

describe("default mail app", () => {
  it("offers Make default only when Peregrine is not the default", () => {
    const other = renderToStaticMarkup(<DefaultMailAppView status={{ isDefault: false, current: "com.apple.mail", canSet: true }} busy={false} error={null} onMakeDefault={() => {}} />);
    expect(other).toContain(">Mail<");
    expect(other).not.toContain("Now Mail");
    expect(other).toContain("mailto: links open in Mail now.");
    expect(other).toMatch(/<button[^>]*>Make default<\/button>/);
    expect(other).not.toMatch(/disabled/);
    const mine = renderToStaticMarkup(<DefaultMailAppView status={{ isDefault: true, current: "com.peregrine.app", canSet: true }} busy={false} error={null} onMakeDefault={() => {}} />);
    expect(mine).toContain(">Peregrine ✓<");
    expect(mine).not.toContain("Make default");
    // A dev build (not the installed bundle) cannot be the default.
    const dev = renderToStaticMarkup(<DefaultMailAppView status={{ isDefault: false, current: null, canSet: false }} busy={false} error={null} onMakeDefault={() => {}} />);
    expect(dev).toMatch(/<button[^>]*disabled=""[^>]*>Make default/);
    const loading = renderToStaticMarkup(<DefaultMailAppView status={null} busy={false} error={null} onMakeDefault={() => {}} />);
    expect(loading).toMatch(/<button[^>]*disabled=""[^>]*>Make default/);
  });

  it("names well-known mail apps", () => {
    expect(appName("com.apple.mail")).toBe("Mail");
    expect(appName("com.example.thing")).toBe("com.example.thing");
  });
});
