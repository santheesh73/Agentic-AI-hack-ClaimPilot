import { supabaseAdmin } from "../../db";
import { logEvent } from "../../models";
import { answersWithQuestions, loadRejectionText, requireFacts, updateCase, type CaseRow, type CaseState } from "../caseStore";
import { allRelevantExceptionsRuledOut } from "../exceptions";
import type { Assessment, Check } from "../schemas";
import { assessCase, type CandidatePage } from "../tools/assessCase";
import { exceptionReview } from "../tools/exceptionReview";
import { decideVerdict, needsUserInput } from "../verdict";
import { matchQuote } from "../verify";
import { reconcileWaitingPeriod, waitingPeriodExpired } from "../waitingPeriod";
import { exceptionClauseTexts } from "./exceptionClauses";

/** Verifies a ledger quote against the page the model attributed it to and,
 * if it doesn't match there, against the other retrieved pages. Models
 * sometimes copy a quote correctly but label it with a neighbouring page;
 * the quote is still re-checked against real policy text, so this only
 * fixes the page reference, never accepts text that isn't in the policy. */
export function locateQuote(
  quote: string,
  statedPageId: string,
  pages: Array<{ id: string; text_norm: string }>
): { page_id: string; ok: boolean; score: number } {
  const stated = pages.find((p) => p.id === statedPageId);
  const first = stated ? matchQuote(quote, stated.text_norm) : { ok: false, score: 0 };
  if (first.ok) return { page_id: statedPageId, ...first };
  let best: { page_id: string; ok: boolean; score: number } | null = null;
  for (const p of pages) {
    if (p.id === statedPageId) continue;
    const m = matchQuote(quote, p.text_norm);
    if (m.ok && (!best || m.score > best.score)) best = { page_id: p.id, ...m };
  }
  return best ?? { page_id: statedPageId, ...first };
}

/**
 * The other direction of "ask, don't assume": the model sometimes lets an
 * exception override the exclusion (C3 "yes"), or lists "was it an accident?"
 * as a missing fact (C3/C5 "unknown"), although the insurer's own letter says
 * the exception's condition did NOT occur ("not caused by any accident").
 * Only when the waiting period is verifiably still running, no other exclusion
 * applies, the cited clause has an exception, and EVERY relevant exception is
 * ruled out by a verified, explicitly negating quote from the INSURER'S LETTER, code
 * sets C2 to "yes", C3 to "no" and C5 to "yes" and drops the redundant question (eval case
 * T). Never fires when anything is unestablished, when the period expired, or
 * when its dates are unknown, so it cannot turn a winnable appeal into a
 * don't-appeal on the model's say-so.
 */
async function resolveRuledOutExceptions(
  c: CaseRow,
  rubric: Check[],
  wp: Assessment["waiting_period"]
): Promise<{ rubric: Check[]; note: string | null }> {
  const get = (id: Check["id"]) => rubric.find((r) => r.id === id);
  const c3 = get("C3_OVERRIDING_CLAUSE");
  const c5 = get("C5_FACTS_KNOWN");
  if (get("C4_EXPLICIT_EXCLUSION")?.answer === "yes" || waitingPeriodExpired(wp) !== false) return { rubric, note: null };
  const c2 = get("C2_CONDITIONS_HOLD");
  if (c2?.answer === "yes" && c3?.answer === "no" && c5?.answer === "yes") return { rubric, note: null }; // nothing to correct
  // A C3 "yes" is judged on the clause it cites; otherwise on the cited clause (C1-C3).
  const refs = new Set(
    (c3?.answer === "yes" ? c3.evidence_refs : (["C1_CLAUSE_EXISTS", "C2_CONDITIONS_HOLD", "C3_OVERRIDING_CLAUSE"] as const).flatMap((id) => get(id)?.evidence_refs ?? []))
  );
  const clauseTexts = await exceptionClauseTexts(c.id, refs);
  if (!clauseTexts.size) return { rubric, note: null };
  const letter = await loadRejectionText(c.id);
  const review = await exceptionReview(c.id, [...clauseTexts], letter, answersWithQuestions(c), requireFacts(c));
  // Letter only: the insurer's own explicit statement. Never the user's answers (they may establish the exception; eval case R).
  if (!allRelevantExceptionsRuledOut(review.exceptions, [letter])) {
    return { rubric, note: null };
  }
  const note = "Corrected by code: the waiting period was still running and the insurer's letter explicitly rules out every exception that could override it, so no overriding clause applies and nothing is left to ask.";
  return {
    rubric: rubric.map((r) => {
      // The period is code-verified as still running, so the clause's own condition holds (C2): a model that
      // answered "no" because it weighed the exception into C2 is corrected too.
      if (r.id === "C2_CONDITIONS_HOLD" && r.answer !== "yes") return { ...r, answer: "yes" as const, rationale: `${r.rationale} ${note}` };
      if (r.id === "C3_OVERRIDING_CLAUSE" && r.answer !== "no") return { ...r, answer: "no" as const, rationale: `${r.rationale} ${note}` };
      if (r.id === "C5_FACTS_KNOWN" && r.answer !== "yes") return { ...r, answer: "yes" as const, rationale: `${r.rationale} ${note}` };
      return r;
    }),
    note,
  };
}

/**
 * The model should refer to its own ledger ids but sometimes gives a policy page id instead; that means "the evidence
 * on that page". A reference to neither is dropped, so the exception gate falls back to looking at all evidence.
 */
export function resolveEvidenceRefs(
  refs: string[],
  tempToShort: Map<string, string>,
  evidence: Array<{ short_id: string; page_id: string }>
): string[] {
  const known = new Set(evidence.map((e) => e.short_id));
  const out = refs.flatMap((ref) => {
    const short = tempToShort.get(ref);
    if (short) return [short];
    if (known.has(ref)) return [ref];
    return evidence.filter((e) => e.page_id === ref).map((e) => e.short_id);
  });
  return [...new Set(out)];
}

export async function runAssess(c: CaseRow): Promise<{ state: CaseState }> {
  const db = supabaseAdmin();
  const { data: pages } = await db
    .from("pages")
    .select("id, page_no, text, text_norm")
    .in("id", c.candidate_page_ids ?? []);

  const candidatePages: CandidatePage[] = (pages ?? []).map((p) => ({
    id: p.id,
    page_no: p.page_no,
    text: p.text,
  }));
  const rejectionText = await loadRejectionText(c.id);
  const assessment = await assessCase(c.id, requireFacts(c), candidatePages, answersWithQuestions(c), rejectionText);

  const tempToShort = new Map<string, string>();
  assessment.ledger.forEach((l, i) => tempToShort.set(l.temp_id, `E${i + 1}`));

  const evidenceRows = assessment.ledger.map((l) => {
    const short_id = tempToShort.get(l.temp_id)!;
    const { page_id, ok, score } = locateQuote(l.quote, l.page_id, pages ?? []);
    return {
      case_id: c.id,
      short_id,
      claim: l.claim,
      page_id,
      quote: l.quote,
      match_score: score,
      verified: ok,
      source: "assess",
    };
  });

  // A re-assessment (after the user answers missing facts) replaces the
  // previous ledger. Without this, re-inserting E1.. violates the
  // unique (case_id, short_id) constraint and the case lands in ERROR.
  const { error: clearError } = await db.from("evidence").delete().eq("case_id", c.id).eq("source", "assess");
  if (clearError) throw clearError;

  if (evidenceRows.length) {
    const { error } = await db.from("evidence").insert(evidenceRows);
    if (error) throw error;
  }

  const mapped: Check[] = assessment.checks.map((check) => ({
    ...check,
    evidence_refs: resolveEvidenceRefs(check.evidence_refs, tempToShort, evidenceRows),
  }));
  // Date arithmetic is code's job: a model that computes an expired waiting
  // period and still answers "conditions hold" is corrected here.
  const { checks: reconciled, corrected } = reconcileWaitingPeriod(mapped, assessment.waiting_period);
  if (corrected) await logEvent({ caseId: c.id, step: "ASSESS", summary: corrected });
  const { rubric, note: demoted } = await resolveRuledOutExceptions(c, reconciled, assessment.waiting_period);
  if (demoted) await logEvent({ caseId: c.id, step: "ASSESS", summary: demoted });

  const verifiedCount = evidenceRows.filter((e) => e.verified).length;

  const c5 = rubric.find((r) => r.id === "C5_FACTS_KNOWN");
  const answers = c.answers ?? {};
  const unresolvedMissing = demoted ? [] : (assessment.missing_facts ?? []).filter((mf) => !(mf.key in answers));
  // The question is only worth the user's time if the answer could change
  // the outcome: decide the provisional verdict first (audit F-005).
  const needsUser = needsUserInput(decideVerdict(rubric), c5?.answer, unresolvedMissing.length > 0);

  const nextState: CaseState = needsUser ? "AWAITING_USER" : "DECIDE";

  await updateCase(c.id, {
    state: nextState,
    rubric,
    missing_facts: demoted ? [] : assessment.missing_facts,
  });

  const yes = rubric.filter((r) => r.answer === "yes").length;
  const no = rubric.filter((r) => r.answer === "no").length;
  const unknown = rubric.filter((r) => r.answer === "unknown").length;
  await logEvent({
    caseId: c.id,
    step: "ASSESS",
    summary: `Rubric: ${yes} yes, ${no} no, ${unknown} unknown. Evidence: ${verifiedCount}/${evidenceRows.length} verified.`,
  });

  return { state: nextState };
}
