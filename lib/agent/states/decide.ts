import { logEvent } from "../../models";
import { answersWithQuestions, loadRejectionText, requireFacts, updateCase, type CaseRow, type CaseState } from "../caseStore";
import { EXCEPTION_ANSWER_KEY, EXCEPTION_OPTIONS, firstUnresolvedException, isNotSure } from "../exceptions";
import type { Check } from "../schemas";
import { dontAppealExplanation } from "../tools/dontAppealExplanation";
import { exceptionReview } from "../tools/exceptionReview";
import { decideVerdict } from "../verdict";
import { exceptionClauseTexts } from "./exceptionClauses";

/**
 * Before a case can end as DONT_APPEAL: if the clause text behind the WEAK
 * verdict contains an exception marker and nothing explicitly establishes
 * whether the exception applies, returns the one question to ask instead.
 * Returns null when the case can proceed (no exception clause, or every
 * relevant exception is established by a verifiable quote from the letter or
 * the user's answers). See lib/agent/exceptions.ts.
 */
async function findUnresolvedExceptionQuestion(c: CaseRow): Promise<string | null> {
  const rubric = c.rubric ?? [];
  const answerOf = (id: Check["id"]) => rubric.find((r) => r.id === id);
  // The checks that drove the WEAK verdict: C4 if an explicit exclusion applies, else the cited clause (C1-C3).
  const drivers = answerOf("C4_EXPLICIT_EXCLUSION")?.answer === "yes"
    ? [answerOf("C4_EXPLICIT_EXCLUSION")!]
    : (["C1_CLAUSE_EXISTS", "C2_CONDITIONS_HOLD", "C3_OVERRIDING_CLAUSE"] as const).map(answerOf).filter((x): x is Check => !!x);
  const refs = new Set(drivers.flatMap((d) => d.evidence_refs));

  const clauseTexts = await exceptionClauseTexts(c.id, refs);
  if (!clauseTexts.size) return null; // no exception clause: straight to the verdict, no extra question

  const letter = await loadRejectionText(c.id);
  const answers = answersWithQuestions(c);
  const review = await exceptionReview(c.id, [...clauseTexts], letter, answers, requireFacts(c));
  const unresolved = firstUnresolvedException(review.exceptions, [letter, ...Object.values(c.answers ?? {})]);
  if (!unresolved) return null;
  return review.question?.trim() || `Does this apply to your claim: ${unresolved.condition}?`;
}

export async function runDecide(c: CaseRow): Promise<{ state: CaseState }> {
  let verdict = decideVerdict(c.rubric ?? []);
  if (verdict === "WEAK") {
    const answered = c.answers?.[EXCEPTION_ANSWER_KEY];
    if (isNotSure(answered)) {
      verdict = "ARGUABLE"; // the user can't rule the exception out: never tell them not to appeal
    } else if (answered === undefined) {
      const question = await findUnresolvedExceptionQuestion(c);
      if (question) {
        await updateCase(c.id, {
          state: "AWAITING_USER",
          verdict: null,
          missing_facts: [{ key: EXCEPTION_ANSWER_KEY, question, options: [...EXCEPTION_OPTIONS] }],
        });
        await logEvent({ caseId: c.id, step: "DECIDE", summary: `Exception clause found — asking instead of assuming: ${question}` });
        return { state: "AWAITING_USER" };
      }
    }
  }
  const nextState: CaseState = verdict === "WEAK" ? "DONT_APPEAL" : "ROUTE";
  await updateCase(c.id, { state: nextState, verdict });
  await logEvent({ caseId: c.id, step: "DECIDE", summary: `Verdict: ${verdict}` });
  return { state: nextState };
}

export async function runDontAppeal(c: CaseRow): Promise<{ state: CaseState }> {
  const reason = await dontAppealExplanation(c.id, c.rubric ?? []);
  await updateCase(c.id, { dont_appeal_reason: reason });
  await logEvent({ caseId: c.id, step: "DONT_APPEAL", summary: "Explained why appealing is not advisable." });
  return { state: "DONT_APPEAL" };
}
