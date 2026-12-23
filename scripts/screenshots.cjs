/* eslint-disable @typescript-eslint/no-require-imports -- standalone CommonJS script */
// Takes the README screenshots: a local production build, with the case API answered from the example data
// below, so no database or model is used and nothing shown is a real case.
//   pnpm build && PORT=3401 pnpm start     (any placeholder values for the required env vars)
//   node scripts/screenshots.cjs           (needs Playwright, which is not a dependency of this repo)
const { chromium } = require("playwright");
const BASE = process.env.BASE_URL ?? "http://localhost:3401";
const OUT = require("node:path").join(__dirname, "..", "docs", "screenshots");

const quote = "Once the policy has been continuously renewed without a break for 48 months, this exclusion shall cease to apply.";
const check = (id, answer, rationale, evidence_refs = []) => ({ id, answer, rationale, evidence_refs });
const event = (step, summary, i) => ({ id: i + 1, step, tool: null, model: null, ms: null, summary });
const data = {
  case: {
    id: "example", state: "AWAITING_APPROVAL", verdict: "STRONG", dont_appeal_reason: null, missing_facts: [], answers: {}, error: null, sim_offset_days: 0,
    rubric: [
      check("C1_CLAUSE_EXISTS", "yes", "The policy contains Excl01, Pre-Existing Diseases.", ["E1"]),
      check("C2_CONDITIONS_HOLD", "no", "48 months from 1 Mar 2022 ended on 1 Mar 2026, before the admission on 15 Sep 2026.", ["E1"]),
      check("C3_OVERRIDING_CLAUSE", "yes", "The clause itself stops applying once the waiting period is complete.", ["E1"]),
      check("C4_EXPLICIT_EXCLUSION", "no", "No other exclusion covers this treatment."),
      check("C5_FACTS_KNOWN", "yes", "Policy start and admission dates are both stated."),
      check("C6_DOCS_PRESENT", "yes", "Policy and rejection letter are present."),
    ],
  },
  events: [
    ["INTAKE", "Documents received: policy and rejection letter."],
    ["EXTRACT", "Read the rejection letter: clause cited is Excl01."],
    ["RETRIEVE", "Searched the policy and selected the relevant pages."],
    ["ASSESS", "Answered six checks; 1 of 1 quotes verified."],
    ["DECIDE", "Verdict: STRONG"],
    ["ROUTE", "Route: insurer_gro"],
    ["DRAFT", "Drafted appeal letter v1 (1 citable facts)."],
    ["VERIFY", "Verifier: 1/1 checks passed."],
    ["REDTEAM", "Red-team severity: low."],
  ].map(([step, summary], i) => event(step, summary, i)),
  evidence: [{ id: "e1", short_id: "E1", claim: "The exclusion ends after 48 months of continuous cover", quote, verified: true, match_score: 1, page_id: "p", page_no: 3, source: "assess" }],
  drafts: [{
    id: "d1", version: 1, verification: [{ short_id: "E1", ok: true }],
    body_md: "# Request to reconsider the claim\n\nMy claim was rejected under Excl01, Pre-Existing Diseases.\n\nUnder the policy, this exclusion ceases to apply after 48 months of continuous renewal. [cite:E1]\n\nMy first policy began on 1 March 2022 and I was admitted on 15 September 2026. I request that the claim be reconsidered and settled.",
    redteam: { rebuttal: "The insurer may ask for proof that the policy was renewed without a break. Attach the renewal certificates.", attacked: [], supporting: [], severity: "low" },
  }],
  deadlines: [],
};

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
  await page.route("**/api/cases/example", (r) => r.fulfill({ json: data }));
  for (const [name, path] of [["landing", "/"], ["case", "/cases/example"], ["letter", "/cases/example/letter"]]) {
    await page.goto(BASE + path);
    await page.waitForLoadState("networkidle");
    await page.screenshot({ path: `${OUT}/${name}.png` });
  }
  await browser.close();
})();
