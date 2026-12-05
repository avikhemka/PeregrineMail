// Settings primitives (§3, §8.1): list and segmented keys, filtering, the fold's memory and
// "changed" dot, the row's ✓ and inline error, and the inline confirm's Esc.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import "./sections";
import { __resetFolds, isFoldOpen, setFoldOpen } from "./folds";
import { DEFAULTS, type SettingsValues } from "./schema";
import { __resetSettingsStore, seedSettings } from "./store";
import { Confirm, draftKey, filterOptions, Fold, listStep, Row, segStep, Switch } from "./ui";

const seed = (values: Partial<SettingsValues>) => seedSettings({ values: { ...DEFAULTS, ...values }, defaults: { ...DEFAULTS }, path: "", warnings: [] });

describe("list and segmented keys", () => {
  it("↓/↑ move within the list, ↵ picks, Esc and Tab close", () => {
    expect(listStep("ArrowDown", 0, 3)).toEqual({ kind: "move", active: 1 });
    expect(listStep("ArrowDown", 2, 3)).toEqual({ kind: "move", active: 2 });
    expect(listStep("ArrowUp", 0, 3)).toEqual({ kind: "move", active: 0 });
    expect(listStep("End", 0, 3)).toEqual({ kind: "move", active: 2 });
    expect(listStep("Enter", 1, 3)).toEqual({ kind: "pick" });
    expect(listStep("Enter", 0, 0)).toBeNull();
    expect(listStep("Escape", 1, 3)).toEqual({ kind: "close" });
    expect(listStep("Tab", 1, 3)).toEqual({ kind: "close" });
    expect(listStep("a", 1, 3)).toBeNull();
  });

  it("←/→ step a segmented control, clamped at the ends", () => {
    expect(segStep(["a", "b", "c"], "a", "ArrowRight")).toBe("b");
    expect(segStep(["a", "b", "c"], "c", "ArrowRight")).toBe("c");
    expect(segStep(["a", "b", "c"], "b", "ArrowLeft")).toBe("a");
    expect(segStep(["a", "b"], "a", "ArrowDown")).toBeNull();
  });

  it("a long select filters by every typed word", () => {
    const opts = ["Asia/Kathmandu", "Asia/Kolkata", "Europe/London", "America/New York"].map((v) => ({ value: v, label: v }));
    expect(filterOptions(opts, "asia k").map((o) => o.value)).toEqual(["Asia/Kathmandu", "Asia/Kolkata"]);
    expect(filterOptions(opts, "new york").map((o) => o.value)).toEqual(["America/New York"]);
    expect(filterOptions(opts, "")).toHaveLength(4);
  });
});

describe("Fold", () => {
  beforeEach(() => {
    __resetSettingsStore();
    __resetFolds();
  });

  it("starts closed with its rows unmounted; a dot when a row inside differs from its default", () => {
    seed({});
    const body = vi.fn(() => <span>inside</span>);
    let html = renderToStaticMarkup(<Fold id="reading.exceptions" label="Exceptions">{body}</Fold>);
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("set-fold-dot");
    expect(body).not.toHaveBeenCalled();
    seed({ "reading.imageBlockSenders": ["a@b.test"] });
    html = renderToStaticMarkup(<Fold id="reading.exceptions" label="Exceptions">{body}</Fold>);
    expect(html).toContain('class="set-fold-dot"');
    expect(html).toContain('data-tip="Changed inside"');
  });

  it("remembers that it is open, and then shows its rows (no dot while open)", () => {
    seed({ "reading.imageBlockSenders": ["a@b.test"] });
    setFoldOpen("reading.exceptions", true);
    expect(isFoldOpen("reading.exceptions")).toBe(true);
    const html = renderToStaticMarkup(<Fold id="reading.exceptions" label="Exceptions">{() => <span>inside</span>}</Fold>);
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain("inside");
    expect(html).not.toContain("set-fold-dot");
  });
});

describe("Row", () => {
  it("label and tip come from the registry; the tip sits on the label, never in title=", () => {
    const html = renderToStaticMarkup(
      <Row id="compose.undoSend">
        <Switch label="x" checked={false} onChange={() => {}} />
      </Row>,
    );
    expect(html).toContain('data-setting-id="compose.undoSend"');
    expect(html).toContain('data-tip="Holds each send this long so you can take it back."');
    expect(html).toContain(">Undo send<");
    expect(html).not.toContain("title=");
  });

  it("✓ after a commit; the reason under the row after a failure", () => {
    expect(renderToStaticMarkup(<Row id="compose.undoSend" state={{ kind: "ok", n: 1 }} />)).toContain('class="set-tick"');
    const bad = renderToStaticMarkup(<Row id="compose.undoSend" state={{ kind: "error", reason: "Between 0 and 30 seconds.", n: 1 }} />);
    expect(bad).toContain('role="alert"');
    expect(bad).toContain("Between 0 and 30 seconds.");
    expect(bad).toContain("set-row is-bad");
  });
});

describe("draft fields", () => {
  it("↵ commits; the first Esc after an edit puts the stored value back; Esc with no edit is the panel's", () => {
    expect(draftKey("Enter", "7", "10")).toBe("commit");
    expect(draftKey("Escape", "7", "10")).toBe("revert");
    expect(draftKey("Escape", "10", "10")).toBeNull();
    expect(draftKey("a", "7", "10")).toBeNull();
  });
});

describe("Confirm", () => {
  it("one sentence, Cancel and the danger action; Esc cancels", () => {
    const onCancel = vi.fn();
    const el = Confirm({ text: "Remove a@b.test?", action: "Remove", onConfirm: () => {}, onCancel }) as ReactElement<{ onKeyDown: (e: unknown) => void }>;
    const html = renderToStaticMarkup(el);
    expect(html).toContain("Remove a@b.test?");
    expect(html).toContain(">Cancel<");
    expect(html).toContain("set-btn--danger");
    el.props.onKeyDown({ key: "Escape", nativeEvent: { isComposing: false }, preventDefault() {}, stopPropagation() {} });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});
