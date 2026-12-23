import { supabaseAdmin } from "../../db";
import { logEvent } from "../../models";
import { loadEvidenceAndPages, requireFacts, requireRoute, setError, updateCase, type CaseRow, type CaseState } from "../caseStore";
import { chooseRouteTool } from "../tools/chooseRouteTool";
import { draftAppeal, type EvidenceForDraft } from "../tools/draftAppeal";
import { redteamReview } from "../tools/redteamReview";
import { verifyCitationsTool } from "../tools/verifyCitationsTool";
import { extractCites, matchQuote, stripUnverified } from "../verify";

const MAX_REDRAFTS = 2;

/** The newest draft version, or null before the first one. */
async function latestDraft(caseId: string) {
  const { data, error } = await supabaseAdmin()
    .from("drafts")
    .select("*")
    .eq("case_id", caseId)
    .order("version", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data;
}

async function requireDraft(caseId: string) {
  const draft = await latestDraft(caseId);
  if (!draft) throw new Error("No draft exists to check.");
  return draft;
}

export async function runRoute(c: CaseRow): Promise<{ state: CaseState }> {
  const { deadlines, ...route } = await chooseRouteTool(c.id, requireFacts(c));
  await updateCase(c.id, { state: "DRAFT", route, deadlines });
  await logEvent({ caseId: c.id, step: "ROUTE", summary: `Route: ${route.step} — ${route.reason}` });
  return { state: "DRAFT" };
}

export async function runDraft(c: CaseRow): Promise<{ state: CaseState }> {
  const db = supabaseAdmin();
  const { evidence, pages } = await loadEvidenceAndPages(c.id);
  const pageById = new Map(pages.map((p) => [p.id, p]));
  const verifiedEvidence = evidence.filter((e) => e.verified);

  // Every policy claim in the letter must carry a verified citation. With no
  // verified evidence at all, any letter would either cite nothing (passing
  // verification vacuously) or assert policy content uncited, so stop here.
  if (verifiedEvidence.length === 0) {
    const message =
      "No policy text could be verified for this case, so no appeal letter was drafted. Check that the right policy document was uploaded.";
    await setError(c.id, message);
    return { state: "ERROR" };
  }

  const evidenceForDraft: EvidenceForDraft[] = verifiedEvidence.map((e) => ({
    short_id: e.short_id,
    claim: e.claim,
    quote: e.quote,
    page_no: pageById.get(e.page_id)?.page_no ?? 0,
  }));

  const previous = await latestDraft(c.id);
  const rebuttal = previous?.redteam ?? null;

  const output = await draftAppeal(c.id, requireFacts(c), requireRoute(c), evidenceForDraft, c.answers ?? {}, rebuttal);

  const version = (previous?.version ?? 0) + 1;
  const { error } = await db.from("drafts").insert({
    case_id: c.id,
    version,
    route_step: requireRoute(c).step,
    body_md: `# ${output.subject}\n\n${output.body_md}`,
  });
  if (error) throw error;

  await updateCase(c.id, { state: "VERIFY" });
  await logEvent({ caseId: c.id, step: "DRAFT", summary: `Drafted appeal letter v${version} (${evidenceForDraft.length} citable facts).` });
  return { state: "VERIFY" };
}

export async function runVerify(c: CaseRow): Promise<{ state: CaseState }> {
  const db = supabaseAdmin();
  const draft = await requireDraft(c.id);

  const { evidence, pages } = await loadEvidenceAndPages(c.id);
  const evidenceById = Object.fromEntries(evidence.map((e) => [e.short_id, e]));
  const pagesById = Object.fromEntries(pages.map((p) => [p.id, p]));

  const results = verifyCitationsTool(draft.body_md, evidenceById, pagesById);
  const allOk = results.every((r) => r.ok);
  const failedIds = results.filter((r) => !r.ok).map((r) => r.short_id);

  if (allOk) {
    await db
      .from("drafts")
      .update({ verification: results, verified_at: new Date().toISOString() })
      .eq("id", draft.id);
    const nextState: CaseState = c.redteam_done ? "AWAITING_APPROVAL" : "REDTEAM";
    await updateCase(c.id, { state: nextState });
    await logEvent({
      caseId: c.id,
      step: "VERIFY",
      summary: `Verifier: ${results.length}/${results.length} checks passed.`,
    });
    return { state: nextState };
  }

  if (c.redraft_count < MAX_REDRAFTS) {
    await db.from("drafts").update({ verification: results }).eq("id", draft.id);
    await updateCase(c.id, { state: "DRAFT", redraft_count: c.redraft_count + 1 });
    await logEvent({
      caseId: c.id,
      step: "VERIFY",
      summary: `Verifier: ${results.length - failedIds.length}/${results.length} checks passed; redrafting.`,
    });
    return { state: "DRAFT" };
  }

  // Redraft budget spent: remove everything verification could not vouch
  // for -- sentences citing a failed id, and sentences with an unparsed
  // citation format or an uncited policy claim (short_id "UNCITED").
  const cleaned = stripUnverified(draft.body_md, results);
  // If nothing verifiable survives, there is no letter to approve: an empty
  // or uncited "appeal" must not reach AWAITING_APPROVAL.
  if (extractCites(cleaned).length === 0) {
    await db.from("drafts").update({ verification: results.map((r) => (r.ok ? r : { ...r, stripped: true })) }).eq("id", draft.id);
    const message =
      "Could not produce an appeal letter whose policy statements could all be verified against the policy text, even after redrafting.";
    await setError(c.id, message);
    return { state: "ERROR" };
  }
  // Stripped citations stay recorded as failed (not silently flipped to ok),
  // so "citations verified" counts reflect what the model actually produced.
  const cleanedResults = results.map((r) => (r.ok ? r : { ...r, stripped: true }));
  await db
    .from("drafts")
    .update({ body_md: cleaned, verification: cleanedResults, verified_at: new Date().toISOString() })
    .eq("id", draft.id);
  const nextState: CaseState = c.redteam_done ? "AWAITING_APPROVAL" : "REDTEAM";
  await updateCase(c.id, { state: nextState });
  await logEvent({
    caseId: c.id,
    step: "VERIFY",
    summary: `Verifier: stripped ${failedIds.length} unverifiable sentence(s) after ${MAX_REDRAFTS} redrafts.`,
  });
  return { state: nextState };
}

export async function runRedteam(c: CaseRow): Promise<{ state: CaseState }> {
  const db = supabaseAdmin();
  const draft = await requireDraft(c.id);

  const { evidence } = await loadEvidenceAndPages(c.id);
  const evidenceList = evidence
    .filter((e) => e.verified)
    .map((e) => `${e.short_id} — ${e.claim} — "${e.quote}"`)
    .join("\n");

  const { data: candidatePagesRaw } = await db
    .from("pages")
    .select("id, page_no, text, text_norm")
    .in("id", c.candidate_page_ids ?? []);
  const candidatePages = (candidatePagesRaw ?? []).map((p) => ({ id: p.id, page_no: p.page_no, text: p.text }));

  const redteam = await redteamReview(c.id, draft.body_md, evidenceList, candidatePages);

  // Checked against every page the reviewer was shown, not only pages the ledger already cites.
  const pageById = new Map((candidatePagesRaw ?? []).map((p) => [p.id, p]));
  const filteredSupporting = redteam.supporting.filter((s) => {
    const page = pageById.get(s.page_id);
    if (!page) return false;
    return matchQuote(s.quote, page.text_norm).ok;
  });
  const cleanedRedteam = { ...redteam, supporting: filteredSupporting };

  await db.from("drafts").update({ redteam: cleanedRedteam }).eq("id", draft.id);
  await updateCase(c.id, { redteam_done: true });

  const needsRedraft = redteam.severity === "medium" || redteam.severity === "high";
  const nextState: CaseState = needsRedraft ? "DRAFT" : "AWAITING_APPROVAL";
  await updateCase(c.id, { state: nextState });
  await logEvent({
    caseId: c.id,
    step: "REDTEAM",
    summary: `Red-team severity: ${redteam.severity}.${needsRedraft ? " Redrafting to address it." : ""}`,
  });
  return { state: nextState };
}
