// Thread view states for READ-3/4/6 and CMP-11 helpers (server-rendered, no DOM needed).
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { FileRef, MessageView } from "../../lib/api";
import { Attachments, listedFiles, RemoteImages, UnsubscribeButton } from "./ReadingParts";
import { describeUnsubscribe } from "./readingApi";
import { matchTrigger, snippetHtml } from "./snippets";

const msg = (over: Partial<MessageView> = {}): MessageView => ({
  id: "m1",
  accountId: "a",
  from: [{ name: "Lumen", email: "digest@lumen.example" }],
  to: [],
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
const noop = async () => {};
const remote = (m: MessageView, sender: string | null = "digest@lumen.example") =>
  renderToStaticMarkup(<RemoteImages m={m} sender={sender} onLoadOnce={noop} onAllowSender={noop} />);

describe("READ-3 remote images", () => {
  it("renders nothing without remote content", () => {
    expect(remote(msg())).toBe("");
  });
  it("blocked: banner with load-once and always-from-sender", () => {
    const html = remote(msg({ hasRemoteContent: true }));
    expect(html).toContain("Remote images are blocked");
    expect(html).toContain("Load images");
    expect(html).toContain("Always from digest@lumen.example");
    expect(html).toContain("⇧I");
  });
  it("blocked, own message: no allow-sender action", () => {
    expect(remote(msg({ hasRemoteContent: true }), null)).not.toContain("Always from");
  });
  it("loaded once: note and tracker count, no banner", () => {
    const html = remote(msg({ hasRemoteContent: true, remoteLoaded: true, remoteReason: "message", trackersBlocked: 2 }));
    expect(html).not.toContain("Remote images are blocked");
    expect(html).toContain("Images loaded for this message");
    expect(html).toContain("2 trackers blocked");
  });
  it("loaded by sender rule: offers Stop", () => {
    const html = remote(msg({ hasRemoteContent: true, remoteLoaded: true, remoteReason: "sender" }));
    expect(html).toContain("always load from this sender");
    expect(html).toContain(">Stop<");
  });
});

describe("READ-4 attachments", () => {
  const f = (id: string, contentId: string | null = null): FileRef => ({ id, filename: `${id}.pdf`, size: 2048, contentType: "application/pdf", contentId });
  it("lists files with open, Quick Look and Save affordances", () => {
    const html = renderToStaticMarkup(<Attachments files={[f("a"), f("b")]} onToast={() => {}} />);
    expect(html.match(/class="file"/g)?.length).toBe(2);
    expect(html).toContain('data-file-id="a"');
    expect(html).toContain("Quick Look (Space)");
    expect(html).toContain("Save to…");
    expect(html).toContain("2 KB");
  });
  it("hides inline images shown in the body", () => {
    const m = msg({ files: [f("a", "logo@x"), f("b", "unused@x"), f("c")], bodyHtml: '<img data-pg-cid="logo@x">' });
    expect(listedFiles(m).map((x) => x.id)).toEqual(["b", "c"]);
  });
});

describe("READ-6 unsubscribe", () => {
  it("describes each method", () => {
    expect(describeUnsubscribe({ method: "one-click", target: "https://l.example/u" }).detail).toContain("l.example");
    expect(describeUnsubscribe({ method: "mailto", target: "leave@l.example", subject: "unsubscribe" }).confirm).toBe("Write email");
    expect(describeUnsubscribe({ method: "url", target: "https://l.example/prefs" }).confirm).toBe("Open page");
  });
  it("button carries the shortcut in its tooltip", () => {
    const html = renderToStaticMarkup(<UnsubscribeButton u={{ method: "one-click", target: "https://l.example/u" }} onClick={() => {}} />);
    expect(html).toContain("Unsubscribe");
    expect(html).toContain("⇧U");
  });
});

describe("CMP-11 snippets", () => {
  const list = [{ id: "1", name: "Thanks", trigger: "ty", body: "Thanks!\nSam" }];
  it("matches a trigger at a word start", () => {
    expect(matchTrigger("hello ;ty", list)?.length).toBe(3);
    expect(matchTrigger(";TY", list)?.snippet.id).toBe("1");
    expect(matchTrigger("a;ty", list)).toBeNull();
    expect(matchTrigger("hello ;tyx", list)).toBeNull();
    expect(matchTrigger("hello ;", list)).toBeNull();
  });
  it("escapes the body and keeps line breaks", () => {
    expect(snippetHtml("<b>x</b>\nnext")).toBe("&lt;b&gt;x&lt;/b&gt;<br>next");
  });
});
