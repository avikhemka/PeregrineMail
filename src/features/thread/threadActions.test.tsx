// Conversation buttons: each runs the same keymap command as its key, tooltips show the key.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { MessageView } from "../../lib/api";
import { keymap } from "../../lib/keys";
import { manyOn, MessageReplyButtons, othersOn, ReplyBar, replyKinds, startReply, ThreadActionBar } from "./ThreadActions";

const msg = (over: Partial<MessageView> = {}): MessageView => ({
  id: "m1",
  accountId: "a",
  from: [{ name: "Uma", email: "uma@x.test" }],
  to: [{ name: "Me", email: "me@x.test" }],
  cc: [],
  date: 0,
  unread: false,
  starred: false,
  draft: false,
  snippet: "",
  bodyHtml: "<p>hi</p>",
  hasRemoteContent: false,
  files: [],
  ...over,
});
const mine = new Set(["me@x.test"]);
const many = msg({ cc: [{ name: "Ana", email: "ana@x.test" }, { name: null, email: "ME@x.test" }] });

/** Every <button> element in a rendered tree (function components called through). */
function buttons(node: ReactNode): ReactElement<{ onClick: (e: unknown) => void; "data-command"?: string; "data-reply"?: string }>[] {
  const out: ReactElement<{ onClick: (e: unknown) => void }>[] = [];
  const walk = (n: ReactNode) => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!isValidElement(n)) return;
    if (typeof n.type === "function") return walk((n.type as (p: unknown) => ReactNode)(n.props));
    if (n.type === "button") out.push(n as ReactElement<{ onClick: (e: unknown) => void }>);
    walk((n.props as { children?: ReactNode }).children);
  };
  walk(node);
  return out as never;
}
const click = () => ({ detail: 1, stopPropagation() {}, currentTarget: { blur() {} } });

let ran: string[] = [];
let detach: (() => void)[] = [];
let events: unknown[] = [];
const ids = ["triage.archive", "snooze.open", "triage.move", "triage.star", "triage.trash", "compose.reply", "compose.replyAll", "compose.forward"];
beforeEach(() => {
  ran = [];
  events = [];
  detach = ids.map((id) => keymap.on(id, () => void ran.push(id)));
  const w = new EventTarget();
  w.addEventListener("pg:compose", (e) => events.push((e as CustomEvent).detail));
  (globalThis as { window?: unknown }).window = w;
});
afterEach(() => {
  detach.forEach((d) => d());
  delete (globalThis as { window?: unknown }).window;
});

describe("who is on a message", () => {
  it("counts distinct people other than me", () => {
    expect(othersOn(msg(), mine).map((p) => p.email)).toEqual(["uma@x.test"]);
    expect(othersOn(many, mine).map((p) => p.email)).toEqual(["uma@x.test", "ana@x.test"]);
    expect(manyOn(msg(), mine)).toBe(false);
    expect(manyOn(many, mine)).toBe(true);
  });
  it("Reply all leads (and only shows) when several people are on it", () => {
    expect(replyKinds(msg(), mine)).toEqual(["reply", "forward"]);
    expect(replyKinds(many, mine)).toEqual(["replyAll", "reply", "forward"]);
  });
});

describe("header triage row", () => {
  it("renders Done, Remind me, Move, Star, Trash with their commands in the tooltips (the keys follow remaps)", () => {
    const html = renderToStaticMarkup(<ThreadActionBar starred={false} />);
    for (const [t, id] of [["Mark done", "triage.archive"], ["Remind me", "snooze.open"], ["Move or label", "triage.move"], ["Star", "triage.star"], ["Trash", "triage.trash"]])
      expect(html).toContain(`data-tip="${t}" data-cmd="${id}"`);
    expect(html).not.toContain("title=");
    expect(html).toContain('aria-pressed="false"');
    const on = renderToStaticMarkup(<ThreadActionBar starred />);
    expect(on).toContain('data-tip="Unstar" data-cmd="triage.star"');
    expect(on).toContain("tv-act--on");
  });
  it("each button runs its key's command", () => {
    for (const b of buttons(<ThreadActionBar starred={false} />)) b.props.onClick(click());
    expect(ran).toEqual(["triage.archive", "snooze.open", "triage.move", "triage.star", "triage.trash"]);
  });
});

describe("reply buttons", () => {
  it("the reply bar leads with Reply all when several people are on it", () => {
    const html = renderToStaticMarkup(<ReplyBar m={many} threadId="t1" mine={mine} />);
    expect(html.indexOf("Reply all")).toBeLessThan(html.indexOf(">Reply<"));
    expect(html).toMatch(/tv-reply tv-reply--primary" data-reply="replyAll"/);
    expect(html).toContain("<kbd>↵</kbd>");
    expect(html).toContain("<kbd>R</kbd>");
    expect(html).toContain("<kbd>F</kbd>");
    const one = renderToStaticMarkup(<ReplyBar m={msg()} threadId="t1" mine={mine} />);
    expect(one).not.toContain("Reply all");
    expect(one).toMatch(/tv-reply tv-reply--primary" data-reply="reply"/);
  });
  it("on the newest message they run R / Enter / F", () => {
    for (const b of buttons(<ReplyBar m={many} threadId="t1" mine={mine} />)) b.props.onClick(click());
    for (const b of buttons(<MessageReplyButtons m={many} threadId="t1" latest mine={mine} />)) b.props.onClick(click());
    expect(ran).toEqual(["compose.replyAll", "compose.reply", "compose.forward", "compose.replyAll", "compose.reply", "compose.forward"]);
    expect(events).toEqual([]);
  });
  it("on an older message they open the composer on that message", () => {
    const html = renderToStaticMarkup(<MessageReplyButtons m={many} threadId="t1" latest={false} mine={mine} />);
    expect(html).toContain('data-tip="Reply all to this message"');
    expect(html).not.toContain("data-cmd");
    for (const b of buttons(<MessageReplyButtons m={many} threadId="t1" latest={false} mine={mine} />)) b.props.onClick(click());
    expect(ran).toEqual([]);
    expect(events).toEqual([
      { kind: "replyAll", threadId: "t1", messageId: "m1" },
      { kind: "reply", threadId: "t1", messageId: "m1" },
      { kind: "forward", threadId: "t1", messageId: "m1" },
    ]);
    startReply("reply", "t2", "m9", false);
    expect(events[events.length - 1]).toEqual({ kind: "reply", threadId: "t2", messageId: "m9" });
  });
  it("the reply bar, while the keys act on another (current) message: no keys shown, answers the newest", () => {
    const html = renderToStaticMarkup(<ReplyBar m={many} threadId="t1" mine={mine} target={false} />);
    expect(html).not.toContain("data-cmd");
    expect(html).not.toContain("<kbd>");
    for (const b of buttons(<ReplyBar m={many} threadId="t1" mine={mine} target={false} />)) b.props.onClick(click());
    expect(ran).toEqual([]);
    expect(events.map((e) => (e as { messageId: string }).messageId)).toEqual(["m1", "m1", "m1"]);
  });
});

describe("Space opens from a list", () => {
  it("is a second key for thread.open, tried before Quick Look (and paging after it)", async () => {
    await import("./readingCommands");
    expect(keymap.keysFor("thread.open")).toEqual(["enter", "space", "o"]);
    expect(keymap.commandsFor("space")).toEqual(["thread.open", "attachment.quicklook", "thread.pageDown"]);
    // O opens from a list; in a conversation thread.open declines and O toggles the message.
    expect(keymap.commandsFor("o")).toEqual(["thread.open", "thread.toggleMessage"]);
    // In a conversation the list's thread.open declines, so Space reaches Quick Look.
    const order: string[] = [];
    const a = keymap.on("thread.open", () => (order.push("open"), false));
    const b = keymap.on("attachment.quicklook", () => void order.push("quicklook"));
    try {
      expect(keymap.handle({ key: " " })).toBe(true);
      expect(order).toEqual(["open", "quicklook"]);
    } finally {
      a();
      b();
    }
  });
});
