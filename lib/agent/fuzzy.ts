import { distance as levenshtein } from "fastest-levenshtein";

const BUCKETS = 64;
/** a-z, 0-9 and space get their own bucket; everything else shares the rest (sharing only makes the bound looser, never wrong). */
function bucket(code: number): number {
  if (code >= 97 && code <= 122) return code - 97;
  if (code >= 48 && code <= 57) return code - 48 + 26;
  if (code === 32) return 36;
  return 37 + (code % 27);
}

/**
 * Finds the run of words in `page` closest to `quote` by normalized Levenshtein similarity, over windows of 85-115% of
 * the quote's word count.
 *
 * Computing the edit distance for every window took seconds on a dense page (audit F-016), so each window is first
 * given a cheap upper bound from its character counts: two strings whose character counts differ by k are at least
 * k edits apart. Windows that can't reach `threshold`, or can't beat the best found so far, are skipped. The bound never
 * underestimates, so whenever some window reaches `threshold` the result is exactly that of the full search. When none does, the
 * score is that of the most promising window, for display only.
 */
export function closestWindow(quote: string, page: string, threshold: number): { score: number; window: string } {
  const starts = [0];
  for (let i = page.indexOf(" "); i !== -1; i = page.indexOf(" ", i + 1)) starts.push(i + 1);
  const wordCount = starts.length;
  const endOf = (word: number) => (word + 1 < wordCount ? starts[word + 1] - 1 : page.length);

  const quoteWords = quote.split(" ").length;
  const minLen = Math.max(1, Math.floor(quoteWords * 0.85));
  const maxLen = Math.ceil(quoteWords * 1.15);

  const quoteCounts = new Int32Array(BUCKETS);
  for (let i = 0; i < quote.length; i++) quoteCounts[bucket(quote.charCodeAt(i))]++;

  let best = 0;
  let bestWindow = "";
  let promisingBound = -1;
  let promising = "";
  const diff = new Int32Array(BUCKETS); // window counts minus quote counts

  for (let len = minLen; len <= maxLen && len <= wordCount; len++) {
    for (let b = 0; b < BUCKETS; b++) diff[b] = -quoteCounts[b];
    let from = 0;
    let to = 0;
    for (let first = 0; first + len <= wordCount; first++) {
      const start = starts[first];
      const end = endOf(first + len - 1);
      while (to < end) diff[bucket(page.charCodeAt(to++))]++;
      while (from < start) diff[bucket(page.charCodeAt(from++))]--;

      let surplus = 0;
      let missing = 0;
      for (let b = 0; b < BUCKETS; b++) {
        if (diff[b] > 0) surplus += diff[b];
        else missing -= diff[b];
      }
      const longest = Math.max(quote.length, end - start);
      const bound = 1 - Math.max(surplus, missing) / longest;
      if (bound > promisingBound) {
        promisingBound = bound;
        promising = page.slice(start, end);
      }
      if (bound < threshold || bound <= best) continue;

      const window = page.slice(start, end);
      const score = 1 - levenshtein(quote, window) / longest;
      if (score > best) {
        best = score;
        bestWindow = window;
        if (best >= 1) return { score: best, window: bestWindow };
      }
    }
  }
  if (best >= threshold || !promising) return { score: best, window: bestWindow };
  const score = 1 - levenshtein(quote, promising) / Math.max(quote.length, promising.length);
  return score > best ? { score, window: promising } : { score: best, window: bestWindow };
}
