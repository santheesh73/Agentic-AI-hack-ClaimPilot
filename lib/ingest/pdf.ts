import { promisify } from "node:util";
import { inflate } from "node:zlib";
import { getDocumentProxy } from "unpdf";
import { normalize, stripControlChars } from "./normalize";

export type ParsedPage = { page_no: number; text: string; text_norm: string };

export type PdfLimits = { maxPages: number; maxCharsPerPage: number; maxStreamBytes: number; maxTotalBytes: number; maxMs: number };

// Far above any real policy wording (a dense page is about 10k characters), low enough that one upload can't exhaust a serverless function.
export const PDF_LIMITS: PdfLimits = {
  maxPages: 200,
  maxCharsPerPage: 100_000,
  maxStreamBytes: 50 * 1024 * 1024,
  maxTotalBytes: 200 * 1024 * 1024,
  maxMs: 20_000,
};

/** The file is a readable PDF but bigger than we are willing to process. */
export class PdfLimitError extends Error {
  constructor(public code: "too_many_pages" | "pdf_too_complex", message: string) {
    super(message);
  }
}

/** True when a text-based PDF has no extractable text at all (likely scanned/image-only). */
export function isLikelyImageOnly(pages: ParsedPage[]): boolean {
  const totalChars = pages.reduce((n, p) => n + p.text.trim().length, 0);
  return totalChars < 20 * Math.max(pages.length, 1);
}

const inflateAsync = promisify(inflate);
const tooComplex = () => new PdfLimitError("pdf_too_complex", "This PDF is too large or complex to process once decompressed.");

/**
 * Rejects decompression bombs before the PDF parser sees the file: a few hundred KB of deflate data can expand to
 * hundreds of MB (audit F-018). Every zlib stream is inflated with a hard output cap. Streams wrapped in another filter
 * aren't recognised here; for those the time and character limits in parsePdf are the backstop.
 */
async function assertInflatesWithinLimits(bytes: Uint8Array, limits: PdfLimits): Promise<void> {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let total = 0;
  for (let at = buf.indexOf("stream"); at !== -1; at = buf.indexOf("stream", at + 6)) {
    if (at >= 3 && buf.toString("latin1", at - 3, at) === "end") continue;
    let start = at + 6;
    if (buf[start] === 0x0d) start++;
    if (buf[start] === 0x0a) start++;
    const isZlib = start + 1 < buf.length && (buf[start] & 0x0f) === 8 && ((buf[start] << 8) | buf[start + 1]) % 31 === 0;
    if (!isZlib) continue;
    try {
      total += (await inflateAsync(buf.subarray(start), { maxOutputLength: limits.maxStreamBytes })).length;
    } catch (err) {
      if ((err as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") throw tooComplex();
      continue; // not really a zlib stream, or a damaged one: the parser decides what to do with it
    }
    if (total > limits.maxTotalBytes) throw tooComplex();
  }
}

export async function parsePdf(buffer: ArrayBuffer | Uint8Array, overrides: Partial<PdfLimits> = {}): Promise<ParsedPage[]> {
  const limits = { ...PDF_LIMITS, ...overrides };
  const deadline = Date.now() + limits.maxMs;
  // unpdf rejects a Node Buffer even though it is `instanceof Uint8Array`, and pdf.js may detach the memory it is
  // given, so always hand it its own plain Uint8Array copy.
  const bytes = buffer instanceof Uint8Array ? new Uint8Array(buffer) : new Uint8Array(buffer.slice(0));
  await assertInflatesWithinLimits(bytes, limits);

  const doc = await getDocumentProxy(bytes);
  try {
    // Checked before any page is read.
    if (doc.numPages > limits.maxPages) {
      throw new PdfLimitError("too_many_pages", `PDF must not exceed ${limits.maxPages} pages.`);
    }
    const pages: ParsedPage[] = [];
    for (let page_no = 1; page_no <= doc.numPages; page_no++) {
      if (Date.now() > deadline) throw tooComplex();
      const page = await doc.getPage(page_no);
      const { items } = await page.getTextContent();
      const text = items.map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : "") : "")).join("");
      if (text.length > limits.maxCharsPerPage) throw tooComplex();
      page.cleanup();
      pages.push({ page_no, text: stripControlChars(text), text_norm: normalize(text) });
    }
    return pages;
  } finally {
    await doc.loadingTask.destroy();
  }
}
