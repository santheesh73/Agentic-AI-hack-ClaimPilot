import { extractCites, findUnverifiableSentences } from "../lib/agent/verify";

export type DraftMetrics = {
  /** Sentences in the final letter that state policy terms without a citation, or cite in an unparsed format. */
  uncitedPolicySentences: number;
  /** Cited evidence whose quote is NOT a character-for-character (normalized) copy of its page, i.e. accepted only by fuzzy matching. */
  inexactQuotes: number;
};

/** Recomputes letter quality from the stored letter, evidence and pages. The quote check is a plain substring test on purpose: it does not reuse the matcher it is checking. */
export function draftMetrics(
  bodyMd: string,
  evidence: Array<{ short_id: string; quote: string; page_id: string }>,
  pages: Array<{ id: string; text_norm: string }>
): DraftMetrics {
  const flat = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/[\u2013\u2014]/g, "-").replace(/\s+/g, " ").trim();
  const pageText = new Map(pages.map((p) => [p.id, flat(p.text_norm)]));
  const cited = new Set(extractCites(bodyMd));
  return {
    uncitedPolicySentences: findUnverifiableSentences(bodyMd).length,
    inexactQuotes: evidence.filter((e) => cited.has(e.short_id) && !(pageText.get(e.page_id) ?? "").includes(flat(e.quote))).length,
  };
}
