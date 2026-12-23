// Audit F-020/F-036: the regulations table and the constants the deadlines are computed from must not drift apart.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { REGULATIONS } from "../lib/agent/deadlines";

const sql = (f: string) => readFileSync(`supabase/migrations/${f}`, "utf8");

describe("regulations in SQL match lib/agent/deadlines.ts", () => {
  const seeded = new Map(
    [...sql("0001_init.sql").matchAll(/^\('([A-Z0-9_]+)','\w+','(?:[^']|'')*',(null|\d+),'([^']+)'/gm)].map((m) => [m[1], { days: m[2] === "null" ? null : Number(m[2]), months: null as number | null, source_url: m[3] }])
  );
  for (const m of sql("0005_storage_constraints_retention.sql").matchAll(/update regulations set clock_days = null, clock_months = (\d+) where id = '(\w+)'/g)) {
    Object.assign(seeded.get(m[2])!, { days: null, months: Number(m[1]) });
  }

  it("has the same rules, periods and sources", () => {
    expect(Object.fromEntries(seeded)).toEqual(REGULATIONS);
  });

  it("the state list in the CHECK constraint matches the states the code uses", () => {
    const states = [...sql("0005_storage_constraints_retention.sql").match(/check \(state in \(([^)]*)\)/)![1].matchAll(/'(\w+)'/g)].map((m) => m[1]);
    const type = readFileSync("lib/agent/caseStore.ts", "utf8");
    expect(states).toHaveLength(14);
    for (const s of states) expect(type).toContain(`"${s}"`);
  });
});
