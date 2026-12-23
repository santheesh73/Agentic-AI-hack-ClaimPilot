import "server-only";
import { supabaseAdmin } from "../db";
import { logEvent } from "../models";
import { claimAmount, getCase, setError, InvalidStateError, PAUSE_STATES, type CaseState } from "./caseStore";
import { simNow } from "./deadlines";
import { runAssess } from "./states/assess";
import { runDecide, runDontAppeal } from "./states/decide";
import { runDraft, runRedteam, runRoute, runVerify } from "./states/draft";
import { runExtract, runIntake } from "./states/intake";
import { runRetrieve } from "./states/retrieve";
import { isTransientError } from "./transient";
import { scheduleFollowupTool } from "./tools/scheduleFollowupTool";

// The orchestrator: locking, limits and dispatch. Each state's work lives in ./states/*.
export { answersWithQuestions, InvalidStateError, type CaseRow, type CaseState } from "./caseStore";
export { decideVerdict, needsUserInput } from "./verdict";
export { locateQuote } from "./states/assess";
export { clauseRefs } from "./states/retrieve";

const MAX_STEPS = 20;

async function stepCount(caseId: string): Promise<number> {
  const db = supabaseAdmin();
  const { count, error } = await db
    .from("agent_events")
    .select("id", { count: "exact", head: true })
    .eq("case_id", caseId)
    .is("tool", null);
  if (error) throw error;
  return count ?? 0;
}

/** Default per-case token cap, so a fresh deployment is protected even if
 * MAX_TOKENS_PER_CASE is never set (audit F-007). The live eval's heaviest
 * case used about 13k tokens, so this leaves ample headroom. */
export const DEFAULT_MAX_TOKENS_PER_CASE = 60_000;

/** Per-case token cap: MAX_TOKENS_PER_CASE if a positive integer, null
 * (disabled) if explicitly "0", otherwise the default. Read directly rather
 * than via getEnv() so the rest of the env stays optional here. */
export function tokenBudget(): number | null {
  const raw = process.env.MAX_TOKENS_PER_CASE?.trim();
  if (raw === "0") return null;
  const n = Number(raw);
  return raw && Number.isInteger(n) && n > 0 ? n : DEFAULT_MAX_TOKENS_PER_CASE;
}

async function tokensUsed(caseId: string): Promise<number> {
  const { data, error } = await supabaseAdmin()
    .from("agent_events")
    .select("tokens_in, tokens_out")
    .eq("case_id", caseId);
  if (error) throw error;
  return (data ?? []).reduce((n, e) => n + (e.tokens_in ?? 0) + (e.tokens_out ?? 0), 0);
}

// Longer than the worst-case step with our own retries (3 attempts x 30 s timeout + backoff), so a slow
// step can't outlive its lease and be entered twice. Routes have maxDuration 60, so a killed step releases within the lease.
const STEP_LOCK_LEASE_MS = 90_000;

/** Atomically claims the step lock: succeeds only if no lease is held, or the
 * previous lease has expired. Prevents a double-click or two open tabs from
 * running the same state transition concurrently. */
async function claimStepLock(caseId: string): Promise<boolean> {
  const db = supabaseAdmin();
  const now = new Date();
  const leaseUntil = new Date(now.getTime() + STEP_LOCK_LEASE_MS).toISOString();
  const { data, error } = await db
    .from("cases")
    .update({ step_lock_until: leaseUntil })
    .eq("id", caseId)
    .or(`step_lock_until.is.null,step_lock_until.lt.${now.toISOString()}`)
    .select("id");
  if (error) throw error;
  return (data ?? []).length > 0;
}

async function releaseStepLock(caseId: string): Promise<void> {
  const db = supabaseAdmin();
  await db.from("cases").update({ step_lock_until: null }).eq("id", caseId);
}

export class StepLockedError extends Error {
  constructor(public state: CaseState) {
    super("Another /step call is already in progress for this case.");
  }
}

/** The step failed for a reason unrelated to the case (quota, outage, timeout). The case keeps its state, so the same step can simply be run again. */
export class TransientStepError extends Error {
  constructor(public state: CaseState, cause: unknown) {
    super(errorMessage(cause), { cause });
  }
}

/** Runs exactly one state transition for the case and persists the result.
 * Throws StepLockedError (callers should surface this as 409) if a step is
 * already in progress for this case, and TransientStepError (503) if the model
 * provider or network failed and the step can be retried as is. */
export async function runStep(caseId: string): Promise<{ state: CaseState; error?: string }> {
  const claimed = await claimStepLock(caseId);
  if (!claimed) {
    const current = await getCase(caseId);
    throw new StepLockedError(current.state);
  }

  try {
    return await runStepLocked(caseId);
  } finally {
    await releaseStepLock(caseId);
  }
}

/** Supabase/PostgREST errors are plain objects, not Error instances, so
 * String(err) would store "[object Object]" on the case. */
export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === "object" && typeof (err as { message?: unknown }).message === "string") {
    const { message, details } = err as { message: string; details?: unknown };
    return typeof details === "string" && details ? `${message} (${details})` : message;
  }
  if (err && typeof err === "object") {
    try {
      return JSON.stringify(err);
    } catch {
      return "Unknown error";
    }
  }
  return String(err);
}

async function runStepLocked(caseId: string): Promise<{ state: CaseState; error?: string }> {
  const c = await getCase(caseId);

  const alreadyDone = c.state === "DONT_APPEAL" && c.dont_appeal_reason != null;
  if (PAUSE_STATES.includes(c.state) || c.state === "APPROVED" || c.state === "ERROR" || alreadyDone) {
    return { state: c.state, error: c.error ?? undefined };
  }

  const steps = await stepCount(caseId);
  if (steps >= MAX_STEPS) {
    await setError(caseId, "Step limit reached (20 steps).");
    return { state: "ERROR", error: "Step limit reached" };
  }

  const budget = tokenBudget();
  if (budget != null) {
    const used = await tokensUsed(caseId);
    if (used >= budget) {
      const message = `Token budget exceeded (${used} of ${budget} tokens used for this case).`;
      await setError(caseId, message);
      return { state: "ERROR", error: message };
    }
  }

  try {
    switch (c.state) {
      case "INTAKE":
        return await runIntake(c);
      case "EXTRACT":
        return await runExtract(c);
      case "RETRIEVE":
        return await runRetrieve(c);
      case "ASSESS":
        return await runAssess(c);
      case "DECIDE":
        return await runDecide(c);
      case "DONT_APPEAL":
        return await runDontAppeal(c);
      case "ROUTE":
        return await runRoute(c);
      case "DRAFT":
        return await runDraft(c);
      case "VERIFY":
        return await runVerify(c);
      case "REDTEAM":
        return await runRedteam(c);
      default:
        return { state: c.state };
    }
  } catch (err) {
    const raw = errorMessage(err);
    console.error(`[agent] step ${c.state} failed for case ${caseId}`, err);
    if (isTransientError(err, raw)) {
      // tool is set so this doesn't count towards MAX_STEPS (see stepCount).
      await logEvent({ caseId, step: c.state, tool: "step_retry", summary: "The AI service was unavailable, so this step was not completed. It can be run again." });
      throw new TransientStepError(c.state, err);
    }
    // The raw message (provider/database internals) stays in the server-side event record; the user gets a plain one.
    const message = `This case could not be completed because the ${c.state} step failed. Please start a new case.`;
    await setError(caseId, message, raw);
    return { state: "ERROR", error: message };
  }
}

/**
 * POST /answer handler support: records answers and resumes at ASSESS.
 * Only valid while the case is AWAITING_USER. The transition is a
 * conditional update, so a terminal case (APPROVED, DONT_APPEAL, ERROR) or a
 * case that hasn't been assessed yet can never be pushed back into ASSESS.
 */
export async function recordAnswers(caseId: string, answers: Record<string, string>) {
  const c = await getCase(caseId);
  if (c.state !== "AWAITING_USER") throw new InvalidStateError(c.state);
  const merged = { ...(c.answers ?? {}), ...answers };
  const db = supabaseAdmin();
  const { data, error } = await db
    .from("cases")
    .update({ state: "ASSESS", answers: merged, updated_at: new Date().toISOString() })
    .eq("id", caseId)
    .eq("state", "AWAITING_USER")
    .select("id");
  if (error) throw error;
  if (!data || data.length === 0) throw new InvalidStateError((await getCase(caseId)).state);
  await logEvent({ caseId, step: "AWAITING_USER", summary: "User answered missing-fact questions; resuming assessment." });
}

/** POST /approve handler support. */
export async function approveCase(caseId: string) {
  const c = await getCase(caseId);
  const sentOn = simNow(c.sim_offset_days);
  const db = supabaseAdmin();
  // Claim the transition atomically: of two concurrent approvals only one wins, so follow-ups are scheduled once.
  const { data: claimed, error: claimError } = await db
    .from("cases")
    .update({ state: "APPROVED", complaint_sent_on: sentOn, updated_at: new Date().toISOString() })
    .eq("id", caseId)
    .eq("state", "AWAITING_APPROVAL")
    .select("id");
  if (claimError) throw claimError;
  if (!claimed || claimed.length === 0) throw new InvalidStateError((await getCase(caseId)).state, "AWAITING_APPROVAL");
  const { data: latestDraft } = await db
    .from("drafts")
    .select("id")
    .eq("case_id", caseId)
    .order("version", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (latestDraft) {
    await db.from("drafts").update({ approved_at: new Date().toISOString() }).eq("id", latestDraft.id);
  }
  await scheduleFollowupTool(caseId, sentOn, claimAmount(c));
  await logEvent({ caseId, step: "APPROVED", summary: `Complaint approved and sent on ${sentOn}.` });
}
