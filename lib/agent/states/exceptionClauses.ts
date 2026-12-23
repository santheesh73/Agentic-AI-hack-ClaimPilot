import { supabaseAdmin } from "../../db";
import { loadEvidenceAndPages } from "../caseStore";
import { clauseTextFor, findExceptionMarkers } from "../exceptions";

/** The whole clause text (with next-page continuation) behind the given evidence refs that contains an exception marker. */
export async function exceptionClauseTexts(caseId: string, refs: Set<string>): Promise<Set<string>> {
  const db = supabaseAdmin();
  const { evidence } = await loadEvidenceAndPages(caseId);
  const verified = evidence.filter((e) => e.verified);
  const behind = verified.filter((e) => refs.has(e.short_id));
  const evidenceBehind = behind.length ? behind : verified; // no refs recorded: be conservative, look at all

  const clauseTexts = new Set<string>();
  const pageIds = [...new Set(evidenceBehind.map((e) => e.page_id))];
  if (!pageIds.length) return clauseTexts;
  const { data: pages } = await db.from("pages").select("id, document_id, page_no, text").in("id", pageIds);
  for (const e of evidenceBehind) {
    const page = (pages ?? []).find((p) => p.id === e.page_id);
    if (!page) continue;
    const { data: next } = await db
      .from("pages")
      .select("text")
      .eq("document_id", page.document_id)
      .eq("page_no", page.page_no + 1)
      .maybeSingle();
    const text = clauseTextFor(page.text as string, e.quote, (next?.text as string | undefined) ?? undefined);
    if (findExceptionMarkers(text).length) clauseTexts.add(text);
  }
  return clauseTexts;
}
