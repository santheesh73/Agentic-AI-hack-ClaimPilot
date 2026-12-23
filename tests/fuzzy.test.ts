// Audit F-016: the fast window search must decide exactly what the exhaustive one did, only sooner.
import { describe, it, expect, beforeAll } from "vitest";
import fc from "fast-check";
import { readFileSync } from "node:fs";
import { distance } from "fastest-levenshtein";
import { closestWindow } from "../lib/agent/fuzzy";
import { matchQuote } from "../lib/agent/verify";
import { parsePdf } from "../lib/ingest/pdf";

const T = 0.92;
/** The original implementation, kept as the reference. */
function exhaustive(quote: string, page: string) {
  const words = page.split(" ");
  const n = quote.split(" ").length;
  let score = 0;
  let window = "";
  for (let len = Math.max(1, Math.floor(n * 0.85)); len <= Math.ceil(n * 1.15); len++) {
    for (let i = 0; i + len <= words.length; i++) {
      const w = words.slice(i, i + len).join(" ");
      const s = 1 - distance(quote, w) / Math.max(quote.length, w.length);
      if (s > score) [score, window] = [s, w];
    }
  }
  return { score, window };
}

let pages: string[];
beforeAll(async () => {
  pages = (await parsePdf(readFileSync("samples/policy.pdf"))).map((p) => p.text_norm).filter((t) => t.length > 200);
});

describe("closestWindow", () => {
  it("agrees with the exhaustive search on real policy text with 0-12% of characters edited", () => {
    let accepted = 0;
    let rejected = 0;
    fc.assert(
      fc.property(fc.nat(), fc.nat(), fc.integer({ min: 6, max: 25 }), fc.double({ min: 0, max: 0.12, noNaN: true }), fc.infiniteStream(fc.nat()), (p, at, len, rate, rnd) => {
        const words = pages[p % pages.length].split(" ");
        const from = at % Math.max(1, words.length - len);
        const chars = [...words.slice(from, from + len).join(" ")];
        for (let k = Math.round(chars.length * rate); k > 0; k--) {
          const i = rnd.next().value! % chars.length;
          const kind = rnd.next().value! % 3;
          if (kind === 0) chars[i] = "abcdefgh§é".charAt(rnd.next().value! % 10);
          else if (kind === 1) chars.splice(i, 1);
          else chars.splice(i, 0, "x");
        }
        const quote = chars.join("");
        const page = pages[p % pages.length];
        const slow = exhaustive(quote, page);
        const fast = closestWindow(quote, page, T);
        if (slow.score >= T) {
          accepted++;
          expect(fast).toEqual(slow);
        } else {
          rejected++;
          expect(fast.score).toBeLessThan(T);
          expect(fast.score).toBeLessThanOrEqual(slow.score + 1e-12);
        }
      }),
      { numRuns: 150 }
    );
    expect(accepted).toBeGreaterThan(5); // both outcomes really were exercised
    expect(rejected).toBeGreaterThan(5);
  }, 60_000); // the reference implementation is slow, more so under coverage on a busy CI machine

  it("rejects a 60-word quote that isn't on a dense 50,000-character page in quickly", () => {
    const page = pages.join(" ").repeat(10).slice(0, 50_000);
    const quote = Array.from({ length: 60 }, (_, i) => ["hospital", "insurer", "claim", "treatment", "policy"][i % 5]).join(" ");
    const start = performance.now();
    expect(matchQuote(quote, page).ok).toBe(false);
    expect(performance.now() - start).toBeLessThan(2000); // was about 6.5 s
  });

  it("handles a page shorter than the quote, and an empty page", () => {
    expect(closestWindow("one two three four five six seven", "one two", T).score).toBeLessThan(T);
    expect(matchQuote("one two three four five six seven", "").ok).toBe(false);
  });
});
