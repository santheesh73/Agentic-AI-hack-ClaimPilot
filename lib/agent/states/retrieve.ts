import { supabaseAdmin } from "../../db";
import { logEvent } from "../../models";
import { writeQueries } from "../tools/writeQueries";
import { searchPolicy } from "../tools/searchPolicy";
import { requireFacts, updateCase, type CaseRow, type CaseState } from "../caseStore";

/** Patterns for the clause identifiers named in an insurer's citation, e.g.
 * "Section 6 (Disclosure), Clause 6.2" -> /6.2/ and /Section 6/;
 * "Excl01 (Pre-Existing Diseases)" -> /Excl01/ (also matches "Excl1"). */
export function clauseRefs(clauseCited: string): RegExp[] {
  const refs: RegExp[] = [];
  for (const m of clauseCited.matchAll(/\bExcl\s*0*(\d{1,2})\b/gi)) {
    refs.push(new RegExp(`\\bExcl\\s*0*${m[1]}\\b`, "i"));
  }
  for (const m of clauseCited.matchAll(/(?<![\d.])(\d{1,2}\.\d{1,2})(?![\d.])/g)) {
    refs.push(new RegExp(`(?<![\\d.])${m[1].replace(".", "\\.")}(?![\\d])`));
  }
  for (const m of clauseCited.matchAll(/\bSection\s+(\d{1,2})\b/gi)) {
    refs.push(new RegExp(`\\bSection\\s+${m[1]}\\b(?!\\.)`, "i"));
  }
  return refs;
}

export async function runRetrieve(c: CaseRow): Promise<{ state: CaseState }> {
  const db = supabaseAdmin();
  const facts = requireFacts(c);
  const queries = await writeQueries(c.id, facts);

  const byId = new Map<string, { id: string; page_no: number; rank: number }>();
  for (const q of queries) {
    const results = await searchPolicy(c.id, q, 6);
    for (const r of results) {
      const existing = byId.get(r.id);
      if (!existing || r.rank > existing.rank) {
        byId.set(r.id, { id: r.id, page_no: r.page_no, rank: r.rank });
      }
    }
  }

  const { data: policyDocs } = await db.from("documents").select("id").eq("case_id", c.id).eq("kind", "policy");
  const policyDocIds = (policyDocs ?? []).map((d) => d.id);
  const { data: allPolicyPages } = await db
    .from("pages")
    .select("id, page_no, text, document_id")
    .in("document_id", policyDocIds.length ? policyDocIds : ["00000000-0000-0000-0000-000000000000"]);

  // Full-text search can miss a clause cited by number ("Clause 6.2",
  // "Excl01"), since websearch_to_tsquery tokenizes those poorly. Always
  // include pages that literally contain the cited clause id, ranked first.
  const refs = clauseRefs(facts.clause_cited ?? "");
  for (const p of allPolicyPages ?? []) {
    if (refs.some((re) => re.test(p.text as string))) {
      byId.set(p.id, { id: p.id, page_no: p.page_no, rank: Number.MAX_SAFE_INTEGER });
    }
  }

  let extrasAdded = 0;
  for (const p of allPolicyPages ?? []) {
    if (extrasAdded >= 4) break;
    if (byId.has(p.id)) continue;
    const head = (p.text as string).slice(0, 300);
    if (/definitions?/i.test(head) || /exclusions?/i.test(head)) {
      byId.set(p.id, { id: p.id, page_no: p.page_no, rank: 0 });
      extrasAdded++;
    }
  }

  const candidatePageIds = [...byId.values()]
    .sort((a, b) => b.rank - a.rank)
    .slice(0, 14)
    .map((p) => p.id);

  await updateCase(c.id, { state: "ASSESS", queries, candidate_page_ids: candidatePageIds });
  await logEvent({
    caseId: c.id,
    step: "RETRIEVE",
    summary: `Searched policy with ${queries.length} queries → ${candidatePageIds.length} pages`,
  });
  return { state: "ASSESS" };
}
