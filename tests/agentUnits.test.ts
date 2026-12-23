import { describe, it, expect, vi, afterEach } from "vitest";
import { Assessment } from "../lib/agent/schemas";
import { resolveEvidenceRefs } from "../lib/agent/states/assess";
import { isTransientError } from "../lib/agent/transient";
import { promptRecord } from "../lib/models";
import { draftMetrics } from "../evals/metrics";

vi.mock("../lib/db", () => ({ supabaseAdmin: () => ({}) }));
afterEach(() => vi.unstubAllEnvs());

describe("isTransientError (F-026)", () => {
  const http = (statusCode: number, message = "x") => isTransientError(Object.assign(new Error(message), { statusCode }), message);
  it("retries 429 and 5xx, never another 4xx, whatever the text says", () => {
    expect([429, 500, 503].map((s) => http(s))).toEqual([true, true, true]);
    expect([400, 401, 403].map((s) => http(s, "see error 429"))).toEqual([false, false, false]);
  });
  it("retries network failures, not logic or database errors", () => {
    expect(isTransientError(new TypeError("fetch failed"), "fetch failed")).toBe(true);
    expect(isTransientError(new Error("No draft exists to check."), "No draft exists to check.")).toBe(false);
    expect(isTransientError({ code: "23505" }, "duplicate key value violates unique constraint")).toBe(false);
  });
});

describe("promptRecord (F-021)", () => {
  it("stores a fingerprint, not the text", () => {
    const rec = promptRecord("sys", "Patient: Asha, diagnosis: X");
    expect(JSON.stringify(rec)).not.toContain("Asha");
    expect(rec).toMatchObject({ prompt_sha256: expect.stringMatching(/^[0-9a-f]{64}$/), prompt_chars: 27 });
    expect(promptRecord("sys", "other").prompt_sha256).not.toBe(rec.prompt_sha256);
  });
  it("keeps the text only when asked to, and never in production", () => {
    vi.stubEnv("LOG_FULL_PROMPTS", "1");
    expect(promptRecord("s", "Asha").prompt).toBe("Asha");
    vi.stubEnv("NODE_ENV", "production");
    expect(promptRecord("s", "Asha").prompt).toBeUndefined();
  });
});

describe("resolveEvidenceRefs", () => {
  const evidence = [{ short_id: "E1", page_id: "pg-1" }, { short_id: "E2", page_id: "pg-1" }, { short_id: "E3", page_id: "pg-2" }];
  const map = new Map([["L1", "E1"], ["L3", "E3"]]);
  it("maps ledger ids, accepts evidence ids, expands a page id and drops unknown refs", () => {
    expect(resolveEvidenceRefs(["L3"], map, evidence)).toEqual(["E3"]);
    expect(resolveEvidenceRefs(["E2", "L1"], map, evidence)).toEqual(["E2", "E1"]);
    expect(resolveEvidenceRefs(["pg-1", "L1", "nope"], map, evidence)).toEqual(["E1", "E2"]);
  });
});

describe("assessment schema (F-032)", () => {
  const ids = ["C1_CLAUSE_EXISTS", "C2_CONDITIONS_HOLD", "C3_OVERRIDING_CLAUSE", "C4_EXPLICIT_EXCLUSION", "C5_FACTS_KNOWN", "C6_DOCS_PRESENT"];
  const checks = (list: string[]) => list.map((id) => ({ id, answer: "yes", rationale: "r", evidence_refs: [] }));
  const issuesOnChecks = (list: string[]) =>
    Assessment.safeParse({ checks: checks(list) }).error?.issues.filter((i) => i.path[0] === "checks") ?? [];
  it("needs each of the six checks exactly once", () => {
    expect(issuesOnChecks(ids)).toEqual([]);
    expect(issuesOnChecks([...ids.slice(0, 5), ids[0]])[0].message).toContain("exactly once");
  });
});

describe("eval draft metrics (F-024)", () => {
  const pages = [{ id: "p", text_norm: "the waiting period is 48 months from the first policy" }];
  const ev = (quote: string) => [{ short_id: "E1", quote, page_id: "p" }];
  it("flags a cited quote that differs from the page, even slightly", () => {
    const body = "The waiting period has ended. [cite:E1]";
    expect(draftMetrics(body, ev("The waiting period is 48  months"), pages).inexactQuotes).toBe(0);
    expect(draftMetrics(body, ev("The waiting period is 49 months"), pages).inexactQuotes).toBe(1);
    expect(draftMetrics("No citation here.", ev("made up"), pages).inexactQuotes).toBe(0);
  });
  it("counts policy claims without a citation", () => {
    expect(draftMetrics("The policy covers all hospital expenses under clause 4.1.", [], pages).uncitedPolicySentences).toBe(1);
  });
});
