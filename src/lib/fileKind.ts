// What an attachment is, for its icon, tooltip and (later) search (docs/attachments.md §3.3).
// One table shared by the conversation's chips and the composer's.

export type FileKind = "pdf" | "sheet" | "doc" | "slides" | "image" | "archive" | "other";

const BY_EXT: Record<string, FileKind> = {
  pdf: "pdf",
  xls: "sheet", xlsx: "sheet", xlsm: "sheet", csv: "sheet", tsv: "sheet", numbers: "sheet", ods: "sheet",
  doc: "doc", docx: "doc", rtf: "doc", txt: "doc", md: "doc", pages: "doc", odt: "doc",
  ppt: "slides", pptx: "slides", key: "slides", odp: "slides",
  png: "image", jpg: "image", jpeg: "image", gif: "image", heic: "image", heif: "image", webp: "image", tif: "image", tiff: "image", bmp: "image", svg: "image",
  zip: "archive", rar: "archive", "7z": "archive", gz: "archive", tgz: "archive", tar: "archive", bz2: "archive",
};

const LABEL: Record<FileKind, string> = {
  pdf: "PDF",
  sheet: "Spreadsheet",
  doc: "Document",
  slides: "Presentation",
  image: "Image",
  archive: "Archive",
  other: "File",
};

export function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i > 0 && i < name.length - 1 ? name.slice(i + 1).toLowerCase() : "";
}

/** By extension first (mail often says application/octet-stream), then by content type. */
export function fileKind(name: string, contentType = ""): FileKind {
  const k = BY_EXT[extOf(name)];
  if (k) return k;
  const ct = contentType.toLowerCase();
  if (ct === "application/pdf") return "pdf";
  if (ct.startsWith("image/")) return "image";
  if (/spreadsheet|excel|csv/.test(ct)) return "sheet";
  if (/presentation|powerpoint/.test(ct)) return "slides";
  if (/word|opendocument\.text|rtf|^text\//.test(ct)) return "doc";
  if (/zip|compressed|x-tar|gzip|x-7z/.test(ct)) return "archive";
  return "other";
}

/** "PDF", "Spreadsheet"… — never a raw MIME type. A known extension names itself ("XLSX"). */
export function kindLabel(name: string, contentType = ""): string {
  const k = fileKind(name, contentType);
  const ext = extOf(name);
  if (k === "pdf" || k === "other") return k === "other" && ext ? ext.toUpperCase() : LABEL[k];
  return ext ? `${LABEL[k]} (${ext.toUpperCase()})` : LABEL[k];
}

/**
 * Middle truncation that always keeps the end: `Invoice_2026_11_Him…ro_A.pdf`. `max` counts
 * characters; the last `tail` characters before the extension and the extension stay.
 */
export function middleTruncate(name: string, max = 30, tail = 8): string {
  if (name.length <= max) return name;
  const ext = extOf(name);
  const dot = ext ? `.${ext}` : "";
  const stem = name.slice(0, name.length - dot.length);
  const end = stem.slice(-tail) + dot;
  const head = Math.max(1, max - end.length - 1);
  return `${stem.slice(0, head)}…${end}`;
}

/** Tooltip text: `Invoice_2026_11_HimalAgro_A.pdf · PDF · 240 KB`. */
export function fileTip(name: string, contentType: string, sizeText: string): string {
  return [name, kindLabel(name, contentType), sizeText].filter(Boolean).join(" · ");
}

/** The per-message limit, in bytes (the backend's MAX_ATTACHMENT_BYTES; 25 MB as providers count). */
export const ATTACH_LIMIT = 25_000_000;
/** From this total the composer shows "18.2 MB of 25 MB". */
export const ATTACH_WARN = 15_000_000;

/** "18.2 MB" in decimal megabytes, as the limit is stated. */
export function mb(n: number): string {
  const v = n / 1_000_000;
  return `${v >= 10 ? Math.round(v) : Math.round(v * 10) / 10} MB`;
}
