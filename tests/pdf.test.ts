// Audit F-017 (Indic text), F-018 (decompression bombs, page and size limits).
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { extractText } from "unpdf";
import { isLikelyImageOnly, parsePdf, PdfLimitError } from "../lib/ingest/pdf";

/** A minimal valid PDF whose pages share one content stream. */
function makePdf(content: Buffer, { pages = 1, compress = true } = {}): Uint8Array {
  const body = compress ? deflateSync(content, { level: 9 }) : content;
  const kids = Array.from({ length: pages }, (_, i) => `${5 + i} 0 R`).join(" ");
  const objects: Buffer[] = [
    Buffer.from("<</Type/Catalog/Pages 2 0 R>>"),
    Buffer.from(`<</Type/Pages/Kids[${kids}]/Count ${pages}>>`),
    Buffer.from("<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>"),
    Buffer.concat([Buffer.from(`<</Length ${body.length}${compress ? "/Filter/FlateDecode" : ""}>>stream\n`), body, Buffer.from("\nendstream")]),
    ...Array.from({ length: pages }, () => Buffer.from("<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F1 3 0 R>>>>/Contents 4 0 R>>")),
  ];
  const parts = [Buffer.from("%PDF-1.4\n")];
  const offsets: number[] = [];
  let at = parts[0].length;
  objects.forEach((o, i) => {
    const obj = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), o, Buffer.from("\nendobj\n")]);
    offsets.push(at);
    at += obj.length;
    parts.push(obj);
  });
  const xref = offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
  parts.push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${xref}trailer<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${at}\n%%EOF`));
  return new Uint8Array(Buffer.concat(parts));
}
const textPage = Buffer.from("BT /F1 12 Tf 72 700 Td (Clause 4.1 waiting period applies here) Tj ET");
const limitCode = (p: Promise<unknown>) => p.then(() => "ok", (e) => (e instanceof PdfLimitError ? e.code : `other: ${e}`));

describe("parsePdf", () => {
  it("extracts exactly the same text as unpdf's own extractText on the sample policy", async () => {
    const file = readFileSync("samples/policy.pdf");
    const { text } = await extractText(new Uint8Array(file), { mergePages: false });
    expect((await parsePdf(file)).map((p) => p.text)).toEqual(text);
  });

  it("does not consume the caller's buffer, so the same bytes can still be stored", async () => {
    const bytes = makePdf(textPage);
    const before = bytes.length;
    await parsePdf(bytes.buffer as ArrayBuffer);
    expect(bytes.length).toBe(before);
    expect((await parsePdf(bytes))[0].text).toContain("waiting period");
  });

  it("rejects a decompression bomb quickly, before parsing it", async () => {
    const bomb = makePdf(Buffer.alloc(120 * 1024 * 1024, 0x20));
    expect(bomb.length).toBeLessThan(1024 * 1024);
    const start = Date.now();
    expect(await limitCode(parsePdf(bomb))).toBe("pdf_too_complex");
    expect(Date.now() - start).toBeLessThan(3000);
  });

  it("rejects many medium streams whose total is too large", async () => {
    expect(await limitCode(parsePdf(makePdf(Buffer.alloc(4096, 0x20)), { maxTotalBytes: 1000 }))).toBe("pdf_too_complex");
  });

  it("enforces the page, per-page character and time limits", async () => {
    expect(await limitCode(parsePdf(makePdf(textPage, { pages: 4 }), { maxPages: 3 }))).toBe("too_many_pages");
    expect(await limitCode(parsePdf(makePdf(textPage, { pages: 3 }), { maxPages: 3 }))).toBe("ok");
    expect(await limitCode(parsePdf(makePdf(textPage, { compress: false }), { maxCharsPerPage: 10 }))).toBe("pdf_too_complex");
    expect(await limitCode(parsePdf(makePdf(textPage), { maxMs: -1 }))).toBe("pdf_too_complex");
  });

  it("a Hindi PDF yields text without NUL characters, which Postgres would reject", async () => {
    const pages = await parsePdf(readFileSync("tests/fixtures/hindi.pdf"));
    const text = pages.map((p) => p.text + p.text_norm).join("");
    expect(text).toMatch(/[\u0900-\u097F]/);
    expect(text).not.toContain("\u0000");
  });

  it("recognises a PDF with no text as image-only", async () => {
    expect(isLikelyImageOnly(await parsePdf(makePdf(Buffer.from("0 0 10 10 re f"))))).toBe(true);
    expect(isLikelyImageOnly(await parsePdf(makePdf(textPage)))).toBe(false);
  });
});
