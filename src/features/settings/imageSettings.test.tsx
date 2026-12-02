// READ-3 Settings → Reading → Remote images, and the browser mock's decision (same order as
// RemotePolicy::reason in Rust): people you know by default, block list over everything.
import { beforeEach, describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { MessageView, ThreadDetail } from "../../lib/api";
import { IMAGE_POLICY_OPTIONS, ImageSettings, SPOOF_NOTE, trustSummary } from "./ImageSettings";
import { settingsMock } from "./mockSettings";
import { DEFAULTS, validateSetting, type SettingsValues } from "./schema";
import { __resetSettingsStore, seedSettings } from "./store";
import { installReadingMock } from "../thread/mockReading";

const seed = (values: Partial<SettingsValues>) => seedSettings({ values: { ...DEFAULTS, ...values }, defaults: { ...DEFAULTS }, path: "", warnings: [] });
const info = { domains: ["msinp.com", "msi.com.np"], frequentCount: 37, ready: true };

describe("READ-3 settings", () => {
  beforeEach(() => __resetSettingsStore());

  it("defaults to people you know, with three choices in this order", () => {
    expect(DEFAULTS["reading.remoteImages"]).toBe("trusted");
    expect(DEFAULTS["reading.trustFrequentMin"]).toBe(2);
    expect(IMAGE_POLICY_OPTIONS.map((o) => o.title)).toEqual(["Load for people you know (recommended)", "Block all", "Load all"]);
  });

  it("validates the new keys like the Rust registry", () => {
    expect(validateSetting("reading.remoteImages", "trusted").ok).toBe(true);
    expect(validateSetting("reading.trustFrequentMin", 10)).toEqual({ ok: true, value: 10 });
    expect(validateSetting("reading.trustFrequentMin", 0).ok).toBe(false);
    expect(validateSetting("reading.trustFrequentMin", 11).ok).toBe(false);
    expect(validateSetting("reading.trustOrganization", "yes").ok).toBe(false);
    expect(validateSetting("reading.imageBlockSenders", ["A@B.test"])).toEqual({ ok: true, value: ["a@b.test"] });
    expect(validateSetting("reading.imageBlockSenders", ["b.test"]).ok).toBe(false);
  });

  it("trusted: shows the detected domains, the frequent count and the spoofing line", () => {
    seed({});
    const html = renderToStaticMarkup(<ImageSettings info={info} />);
    expect(html).toContain("msinp.com, msi.com.np");
    expect(html).toContain("at least 2 times. 37 people right now.");
    expect(html).toContain("Your organisation");
    expect(html).toContain("People you email often");
    expect(html).toContain(SPOOF_NOTE.replace(/’/g, "’"));
    expect(html.match(/<input type="radio"[^>]*checked=""[^>]*>/)?.[0]).toContain(`value="trusted"`);
    expect(html).toContain("Never load images from");
  });

  it("block / allow: the trust rules are hidden", () => {
    seed({ "reading.remoteImages": "block" });
    const html = renderToStaticMarkup(<ImageSettings info={info} />);
    expect(html).not.toContain("People you email often");
    expect(html.match(/<input type="radio"[^>]*checked=""[^>]*>/)?.[0]).toContain(`value="block"`);
  });

  it("summaries before the count is ready and without an organisation domain", () => {
    expect(trustSummary(null, 2).org).toBe("Looking at your accounts…");
    expect(trustSummary({ domains: [], frequentCount: 0, ready: false }, 1)).toEqual({
      org: "No organisation domain found (public providers such as gmail.com don’t count).",
      frequent: "People you’ve sent mail to at least once. Counting your sent mail…",
    });
    expect(trustSummary({ domains: ["a.test"], frequentCount: 1, ready: true }, 3).frequent).toBe("People you’ve sent mail to at least 3 times. 1 person right now.");
  });
});

describe("READ-3 mock decision", () => {
  const handlers = new Map<string, (a: Record<string, unknown>) => Promise<unknown>>();
  const m = (id: string, email: string): MessageView => ({
    id,
    accountId: "a",
    from: [{ name: null, email }],
    to: [],
    cc: [],
    date: 0,
    unread: true,
    starred: false,
    draft: false,
    snippet: "",
    bodyHtml: `<p><img src="https://cdn.example.test/${id}.png" width="300"></p>`,
    hasRemoteContent: true,
    files: [],
  });
  const detail: ThreadDetail = {
    id: "t1",
    accountId: "a",
    subject: "s",
    messages: [m("m1", "ram@mail.northwind.dev"), m("m2", "digest@lumen.example"), m("m3", "ram@gmail.com")],
  };
  installReadingMock({
    register: (cmd, h) => handlers.set(cmd, h),
    emit: () => {},
    threadDetail: () => detail,
    latency: async () => {},
    accountEmails: () => ["sam@northwind.dev", "sam@gmail.com"],
  });
  const get = async (loadRemote: string[] = []) => (await handlers.get("thread_get")!({ threadId: "t1", options: { loadRemote } })) as ThreadDetail;
  const reasons = (d: ThreadDetail) => d.messages.map((x) => x.remoteReason ?? null);

  beforeEach(() => {
    for (const k of ["reading.remoteImages", "reading.imageAllowSenders", "reading.imageBlockSenders", "reading.trustOrganization"] as const) settingsMock.set(k, DEFAULTS[k] as never);
  });

  it("people you know: your organisation (subdomain) loads, strangers and public providers do not", async () => {
    expect(reasons(await get())).toEqual(["org", null, null]);
    settingsMock.set("reading.trustOrganization", false);
    expect(reasons(await get())[0]).not.toBe("org");
  });

  it("never overrides org and Load all; Load images once still works; always clears never", async () => {
    await handlers.get("image_block_sender")!({ email: "Ram@Mail.Northwind.dev", block: true });
    let d = await get();
    expect(d.messages[0].remoteLoaded).toBe(false);
    expect(d.messages[0].remoteSenderBlocked).toBe(true);
    settingsMock.set("reading.remoteImages", "allow");
    expect(reasons(await get())).toEqual([null, "global", "global"]);
    expect(reasons(await get(["m1"]))[0]).toBe("message");
    await handlers.get("image_allow_sender")!({ email: "ram@mail.northwind.dev", allow: true });
    expect(settingsMock.value("reading.imageBlockSenders")).toEqual([]);
    d = await get();
    expect(d.messages[0].remoteReason).toBe("sender");
  });

  it("block all: only the allow list and Load images", async () => {
    settingsMock.set("reading.remoteImages", "block");
    expect(reasons(await get())).toEqual([null, null, null]);
  });

  it("image_trust_info lists the organisation domains without public providers", async () => {
    const i = (await handlers.get("image_trust_info")!({})) as { domains: string[]; ready: boolean };
    expect(i.domains).toContain("northwind.dev");
    expect(i.domains).not.toContain("gmail.com");
    expect(i.ready).toBe(true);
  });
});
