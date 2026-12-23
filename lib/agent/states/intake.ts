import { supabaseAdmin } from "../../db";
import { logEvent } from "../../models";
import { looksLikePromptInjection } from "../prompts";
import { extractRejection } from "../tools/extractRejection";
import { loadRejectionText, setError, updateCase, type CaseRow, type CaseState } from "../caseStore";

export async function runIntake(c: CaseRow): Promise<{ state: CaseState }> {
  const db = supabaseAdmin();
  const { data: docs, error } = await db.from("documents").select("id, kind").eq("case_id", c.id);
  if (error) throw error;

  const hasPolicy = (docs ?? []).some((d) => d.kind === "policy");
  const hasRejection = (docs ?? []).some((d) => d.kind === "rejection");

  if (!hasPolicy || !hasRejection) {
    const missing = [!hasPolicy && "a policy document", !hasRejection && "a rejection letter"]
      .filter(Boolean)
      .join(" and ");
    await setError(c.id, `Missing ${missing}. Upload both to continue.`);
    return { state: "ERROR" };
  }

  for (const d of docs!) {
    const { count } = await db
      .from("pages")
      .select("id", { count: "exact", head: true })
      .eq("document_id", d.id);
    if (!count) {
      await setError(
        c.id,
        "One of the uploaded documents has no extractable text. If it is a scanned/image-only PDF, ClaimPilot cannot process it."
      );
      return { state: "ERROR" };
    }
  }

  await updateCase(c.id, { state: "EXTRACT" });
  await logEvent({ caseId: c.id, step: "INTAKE", summary: "Documents verified: policy + rejection present with extractable text." });
  return { state: "EXTRACT" };
}

/** Scans every uploaded page, policy included, and records in the trace where instruction-like text was found. */
async function reportPromptInjection(caseId: string): Promise<void> {
  const db = supabaseAdmin();
  const [{ data: docs }, { data: pages, error }] = await Promise.all([
    db.from("documents").select("id, kind").eq("case_id", caseId),
    db.from("pages").select("document_id, page_no, text").eq("case_id", caseId),
  ]);
  if (error) throw error;
  const kindOf = new Map((docs ?? []).map((d) => [d.id, d.kind]));
  const flagged = (pages ?? []).filter((p) => looksLikePromptInjection(p.text));
  if (!flagged.length) return;
  const where = flagged.slice(0, 5).map((p) => `${kindOf.get(p.document_id) ?? "document"} p. ${p.page_no}`).join(", ");
  // tool is set so this doesn't use up one of the case's MAX_STEPS.
  await logEvent({ caseId, step: "EXTRACT", tool: "injection_scan", summary: `Ignored instructions found inside a document (${where}${flagged.length > 5 ? ", ..." : ""})` });
}

export async function runExtract(c: CaseRow): Promise<{ state: CaseState }> {
  const rejectionText = await loadRejectionText(c.id);

  await reportPromptInjection(c.id);

  const facts = await extractRejection(c.id, rejectionText);
  await updateCase(c.id, { state: "RETRIEVE", facts });
  await logEvent({
    caseId: c.id,
    step: "EXTRACT",
    summary: `Extracted rejection: ${facts.clause_cited ?? facts.reason_category}, ₹${facts.claim_amount_inr ?? "?"}`,
  });
  return { state: "RETRIEVE" };
}
