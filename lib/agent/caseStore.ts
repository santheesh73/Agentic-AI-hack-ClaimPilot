import "server-only";
import { supabaseAdmin } from "../db";
import { logEvent } from "../models";
import type { Check, RejectionFacts, Verdict } from "./schemas";

export const STATES = [
  "INTAKE",
  "EXTRACT",
  "RETRIEVE",
  "ASSESS",
  "AWAITING_USER",
  "DECIDE",
  "DONT_APPEAL",
  "ROUTE",
  "DRAFT",
  "VERIFY",
  "REDTEAM",
  "AWAITING_APPROVAL",
  "APPROVED",
  "ERROR",
] as const;
export type CaseState = (typeof STATES)[number];

export const PAUSE_STATES: CaseState[] = ["AWAITING_USER", "AWAITING_APPROVAL"];
export const TERMINAL_STATES: CaseState[] = ["DONT_APPEAL", "APPROVED", "ERROR"];

export type CaseRow = {
  id: string;
  state: CaseState;
  insurer: string | null;
  claim_amount_inr: number | null;
  facts: RejectionFacts | null;
  queries: string[] | null;
  candidate_page_ids: string[] | null;
  rubric: Check[] | null;
  missing_facts: Array<{ key: string; question: string; options?: string[] }> | null;
  answers: Record<string, string> | null;
  verdict: Verdict | null;
  route: { step: string; addressee: string; reason: string } | null;
  redraft_count: number;
  redteam_done: boolean;
  dont_appeal_reason: string | null;
  complaint_sent_on: string | null;
  sim_offset_days: number;
  error: string | null;
};

export async function getCase(caseId: string): Promise<CaseRow> {
  const db = supabaseAdmin();
  const { data, error } = await db.from("cases").select("*").eq("id", caseId).single();
  if (error) throw error;
  return data as CaseRow;
}

export async function updateCase(caseId: string, patch: Record<string, unknown>) {
  const db = supabaseAdmin();
  const { error } = await db
    .from("cases")
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq("id", caseId);
  if (error) throw error;
}

export async function setError(caseId: string, message: string, detail?: string) {
  await updateCase(caseId, { state: "ERROR", error: message });
  await logEvent({ caseId, step: "ERROR", summary: message, output: detail ? { error: detail } : null });
}

export class InvalidStateError extends Error {
  constructor(public state: CaseState, public expected: CaseState = "AWAITING_USER") {
    super(`Case is in state ${state}, not ${expected}.`);
  }
}

/** The extracted facts, or a clear error (never a null dereference) if the case got here without them. */
export function requireFacts(c: CaseRow): RejectionFacts {
  if (!c.facts) throw new Error(`Case has no extracted facts in state ${c.state}.`);
  return c.facts;
}

export function requireRoute(c: CaseRow): NonNullable<CaseRow["route"]> {
  if (!c.route) throw new Error(`Case has no escalation route in state ${c.state}.`);
  return c.route;
}

/** The claim amount the user entered, or else the one stated in the insurer's letter. Gates the Ombudsman cap. */
export function claimAmount(c: Pick<CaseRow, "claim_amount_inr" | "facts">): number | null {
  return c.claim_amount_inr ?? c.facts?.claim_amount_inr ?? null;
}

/** The full text of the case's rejection letter (all pages). */
export async function loadRejectionText(caseId: string): Promise<string> {
  const db = supabaseAdmin();
  const { data: rejectionDoc } = await db
    .from("documents")
    .select("id")
    .eq("case_id", caseId)
    .eq("kind", "rejection")
    .limit(1)
    .single();

  const { data: pages } = await db
    .from("pages")
    .select("text")
    .eq("document_id", rejectionDoc!.id)
    .order("page_no");

  return (pages ?? []).map((p) => p.text).join("\n\n");
}

export async function loadEvidenceAndPages(caseId: string) {
  const db = supabaseAdmin();
  const { data: evidence } = await db.from("evidence").select("*").eq("case_id", caseId);
  const pageIds = [...new Set((evidence ?? []).map((e) => e.page_id))];
  const { data: pages } = await db
    .from("pages")
    .select("id, page_no, text_norm")
    .in("id", pageIds.length ? pageIds : ["00000000-0000-0000-0000-000000000000"]);
  return { evidence: evidence ?? [], pages: pages ?? [] };
}

/** The user's answers, each prefixed with the question it answers, so the model reads "Was it an accident? — Yes", not a bare key. */
export function answersWithQuestions(c: Pick<CaseRow, "answers" | "missing_facts">): Record<string, string> {
  const questions = new Map((c.missing_facts ?? []).map((mf) => [mf.key, mf.question]));
  return Object.fromEntries(
    Object.entries(c.answers ?? {}).map(([key, value]) => [key, questions.has(key) ? `${questions.get(key)} — ${value}` : value])
  );
}
