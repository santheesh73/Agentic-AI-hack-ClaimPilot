# Status of the audit findings

`AUDIT_REPORT.md` is the original report, unchanged: it describes the code as it was before any of these fixes. Its evidence logs and reproduction scripts are on the branch `claude/trusting-feynman-m7ekcj`, under `audit/`.

| Finding | Status |
| --- | --- |
| F-001 to F-009 (Critical/High) | Fixed |
| F-010 layered retries, F-011 lease, F-012 races | Fixed |
| F-013 prompt injection | Fixed: every page of both documents is scanned and reported in the trace, document text can't close or forge its `<document>` wrapper, and all prompts carry the untrusted-data rule. Detection is a phrase list, so it can miss a novel attack |
| F-014 security headers | Fixed, now including a Content-Security-Policy. It allows inline scripts, which Next.js needs without per-request nonces |
| F-015 IST dates | Fixed |
| F-016 verifier speed | Fixed: windows that cannot match are skipped. Same decision as the exhaustive search in a randomized comparison test |
| F-017 Indic PDFs | NUL characters fixed. Conjuncts dropped by the PDF parser remain a limitation |
| F-018 decompression bomb | Fixed for zlib streams, which are capped before parsing. Other encodings are bounded only by the page, character and time limits |
| F-019 answer limits | Fixed |
| F-020 storage bucket | Fixed in migration 0005 (private bucket). Applied to the live project |
| F-021 stored prompts | Fixed: only a hash and size are stored, and model input/output is no longer sent to the browser. Migration 0005 adds a function that clears old records and 0006 restricts it to the server; nothing runs it automatically |
| F-022, F-023 accessibility, mobile layout | Fixed. axe reports no violations and there is no sideways scroll at 375 px on the landing, case and letter pages |
| F-024 eval blind spots | New runs also record uncited policy sentences and inexact quotes. The published runs predate this |
| F-025, F-033 test gaps, coverage | Fixed: CI fails if coverage drops below the thresholds in `vitest.config.ts` |
| F-026 transient failures | Fixed: an outage or rate limit leaves the case where it was, and Run continues it |
| F-027 to F-031 | Fixed |
| F-032 rubric schema | Fixed: each check exactly once. C6 is informational and doesn't affect the verdict |
| F-034 hygiene | Fixed: `machine.ts` split into `lib/agent/states/`, unused code and dependencies removed |
| F-035 startup env check | Fixed |
| F-036 regulations table, constraints | Fixed in migration 0005, plus a test that the SQL and the code agree. Applied to the live project |
| F-037, F-038, F-039 | Fixed, except the author's own section in `docs/AI_DISCLOSURE.md` |
| F-043 escalation rules vs official sources | **Open.** Needs a person to check IRDAI and Ombudsman sources |
| F-040, F-041, F-042, F-044, F-045 | Informational, no action needed |
