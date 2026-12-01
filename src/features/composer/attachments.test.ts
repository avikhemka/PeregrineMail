// CMP-6: attach by paste. Pasted small images go inline; other files (and big images) become
// attachments uploaded by their bytes; files over 25 MB show an error chip and never upload.
import { describe, expect, it, vi } from "vitest";
import type { DraftState } from "./api-compose";
import { INLINE_IMAGE_MAX, MAX_ATTACH, splitPaste, uploadFiles, type LocalAtt } from "./attachments";

/** A File whose `size` is what we say, without allocating it. */
const file = (name: string, type: string, size: number): File => {
  const f = new File(["x"], name, { type });
  Object.defineProperty(f, "size", { value: size });
  return f;
};

const draft = (attachments: DraftState["attachments"] = []): DraftState =>
  ({ draftId: "d1", attachments }) as unknown as DraftState;

function harness(attachBytes: (id: string, name: string, f: Blob) => Promise<DraftState>) {
  const chips: LocalAtt[] = [];
  const done: [DraftState, string][] = [];
  const failed: [string, string][] = [];
  const deps = {
    draft: Promise.resolve(draft()),
    attachBytes: vi.fn(attachBytes),
    add: (c: LocalAtt) => chips.push(c),
    done: (d: DraftState, id: string) => done.push([d, id]),
    failed: (id: string, m: string) => failed.push([id, m]),
  };
  return { deps, chips, done, failed };
}

describe("CMP-6 paste", () => {
  it("small images go inline, files and big images attach", () => {
    const small = file("shot.png", "image/png", 200_000);
    const big = file("photo.jpg", "image/jpeg", INLINE_IMAGE_MAX);
    const pdf = file("deck.pdf", "application/pdf", 50_000);
    const { inline, attach } = splitPaste([small, big, pdf]);
    expect(inline).toEqual([small]);
    expect(attach).toEqual([big, pdf]);
  });

  it("a pasted non-image file is uploaded by its bytes and becomes a chip", async () => {
    const pdf = file("deck.pdf", "application/pdf", 50_000);
    const att = { id: "f1", filename: "deck.pdf", size: 50_000, contentType: "application/pdf", path: "/files/f1/deck.pdf", contentId: null };
    const h = harness(async () => draft([att]));
    await uploadFiles([pdf], h.deps, String);
    expect(h.deps.attachBytes).toHaveBeenCalledWith("d1", "deck.pdf", pdf);
    expect(h.chips).toMatchObject([{ filename: "deck.pdf", state: "uploading" }]);
    expect(h.done).toHaveLength(1);
    expect(h.done[0][0].attachments).toEqual([att]);
    expect(h.done[0][1]).toBe(h.chips[0].id);
  });

  it("an image of 4 MB or more is attached, not inlined", async () => {
    const big = file("photo.jpg", "image/jpeg", 5_000_000);
    const h = harness(async () => draft());
    await uploadFiles(splitPaste([big]).attach, h.deps, String);
    expect(h.deps.attachBytes).toHaveBeenCalledOnce();
  });

  it("a file over 25 MB shows an error chip and is never sent", async () => {
    const huge = file("video.mov", "video/quicktime", MAX_ATTACH + 1);
    const h = harness(async () => draft());
    await uploadFiles([huge], h.deps, String);
    expect(h.deps.attachBytes).not.toHaveBeenCalled();
    expect(h.chips).toMatchObject([{ filename: "video.mov", state: "error", error: "Over the 25 MB limit" }]);
  });

  it("a refused upload turns its chip into an error", async () => {
    const h = harness(async () => {
      throw { message: "attachments would total 26 MB; the limit is 25 MB" };
    });
    await uploadFiles([file("a.zip", "application/zip", 10)], h.deps, (e) => (e as { message: string }).message);
    expect(h.failed).toEqual([[h.chips[0].id, "attachments would total 26 MB; the limit is 25 MB"]]);
  });

  it("an unnamed pasted file gets a name", async () => {
    const h = harness(async () => draft());
    await uploadFiles([file("", "application/octet-stream", 3)], h.deps, String);
    expect(h.deps.attachBytes.mock.calls[0][1]).toBe("Pasted file");
  });
});
