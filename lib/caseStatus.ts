const PAUSED_OR_DONE = new Set(["AWAITING_USER", "AWAITING_APPROVAL", "APPROVED", "ERROR"]);

/**
 * Whether the browser's run loop should stop. DONT_APPEAL is not finished until its explanation exists: reaching that
 * state and writing the explanation are two separate steps.
 */
export function isSettled(c: { state: string; dont_appeal_reason?: string | null }): boolean {
  if (c.state === "DONT_APPEAL") return c.dont_appeal_reason != null;
  return PAUSED_OR_DONE.has(c.state);
}
