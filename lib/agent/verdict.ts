import type { Check, Verdict } from "./schemas";

/**
 * Whether the case should pause for AWAITING_USER rather than proceed to
 * DECIDE. Only when there are unanswered missing-fact questions AND an answer
 * could still change the outcome:
 *  - provisional verdict ARGUABLE: always ask (the design's rule);
 *  - provisional verdict WEAK and C5 != yes: ask, because a wrong "don't
 *    appeal" costs the user a valid claim, while asking costs one question;
 *  - provisional verdict STRONG: never ask -- the appeal goes ahead anyway.
 */
export function needsUserInput(
  provisionalVerdict: Verdict,
  c5Answer: Check["answer"] | undefined,
  hasUnresolvedMissingFacts: boolean
): boolean {
  if (!hasUnresolvedMissingFacts) return false;
  if (provisionalVerdict === "ARGUABLE") return true;
  if (provisionalVerdict === "WEAK") return c5Answer !== "yes";
  return false;
}

export function decideVerdict(rubric: Check[]): Verdict {
  const get = (id: Check["id"]) => rubric.find((r) => r.id === id);
  const c1 = get("C1_CLAUSE_EXISTS");
  const c2 = get("C2_CONDITIONS_HOLD");
  const c3 = get("C3_OVERRIDING_CLAUSE");
  const c4 = get("C4_EXPLICIT_EXCLUSION");

  // The cited clause genuinely exists, its conditions hold, and nothing overrides it
  // -- the rejection is correctly applied -- or some other clause explicitly excludes it.
  if ((c1?.answer === "yes" && c2?.answer === "yes" && c3?.answer === "no") || c4?.answer === "yes") {
    return "WEAK";
  }
  if (c1?.answer === "no" || c2?.answer === "no" || c3?.answer === "yes") return "STRONG";
  return "ARGUABLE";
}
