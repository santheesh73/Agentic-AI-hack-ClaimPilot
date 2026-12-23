/**
 * Classifies failures that say nothing about the case itself (API quota, provider or network outage), so
 * the state machine can leave the case where it is and let the same step be retried, and the eval harness can
 * exclude them from accuracy.
 */
export function infraErrorOf(message: string | null | undefined): "quota" | "provider_unavailable" | undefined {
  if (!message) return undefined;
  if (/exceeded your current quota|RESOURCE_EXHAUSTED|rate.?limit|\b429\b/i.test(message)) return "quota";
  if (/\b(500|502|503|504)\b|overloaded|UNAVAILABLE|high demand|try again later|fetch failed|ECONNRESET|ETIMEDOUT/i.test(message)) return "provider_unavailable";
  return undefined;
}

/** True when retrying the same step later could succeed: 429/5xx, a timeout, or a network failure. */
export function isTransientError(err: unknown, message: string): boolean {
  if (err && typeof err === "object") {
    const { statusCode, name } = err as { statusCode?: unknown; name?: unknown };
    // A definite HTTP status decides on its own: a 400/401 whose text mentions "429" is still permanent.
    if (typeof statusCode === "number") return statusCode === 429 || statusCode >= 500;
    if (name === "TimeoutError" || name === "AbortError") return true;
  }
  return infraErrorOf(message) !== undefined;
}
