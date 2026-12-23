import { NextRequest, NextResponse } from "next/server";
import { getOwnedCase } from "@/lib/ownership";
import { runStep, StepLockedError, TransientStepError } from "@/lib/agent/machine";
import { supabaseAdmin, PUBLIC_EVENT_COLUMNS } from "@/lib/db";
import { notFoundResponse, errorResponse, assertSameOrigin } from "@/lib/validation";
import { enforceRequestLimits } from "@/lib/rateLimit";

export const maxDuration = 60;

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    assertSameOrigin(req);
    const { id } = await params;
    const caseRow = await getOwnedCase(id);
    if (!caseRow) return notFoundResponse();
    await enforceRequestLimits(req, caseRow.owner_id, "step");

    const db = supabaseAdmin();
    const { data: before } = await db
      .from("agent_events")
      .select("id")
      .eq("case_id", id)
      .order("id", { ascending: false })
      .limit(1)
      .maybeSingle();
    const lastIdBefore = before?.id ?? 0;

    let result;
    try {
      result = await runStep(id);
    } catch (err) {
      if (err instanceof StepLockedError) {
        return NextResponse.json(
          { error: { code: "step_in_progress", message: err.message }, state: err.state },
          { status: 409 }
        );
      }
      if (err instanceof TransientStepError) {
        return NextResponse.json(
          {
            error: { code: "service_busy", message: "The AI service is busy or unreachable. Your case is saved: wait a moment, then press Run to continue." },
            state: err.state,
          },
          { status: 503, headers: { "Retry-After": "30" } }
        );
      }
      throw err;
    }

    const { data: newEvents } = await db
      .from("agent_events")
      .select(PUBLIC_EVENT_COLUMNS)
      .eq("case_id", id)
      .gt("id", lastIdBefore)
      .order("id", { ascending: true });

    return NextResponse.json({ state: result.state, error: result.error ?? null, events: newEvents ?? [] });
  } catch (err) {
    return errorResponse(err);
  }
}
