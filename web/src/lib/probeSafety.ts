// Fixed text for a failed upstream probe. Raw upstream errors can echo request details or response bodies, so they
// are never returned to a client. The failure itself is still visible as FAIL.
export const PROBE_FAILURE_DETAIL = "upstream request failed";

export function safeProbeFailure(): string {
  return PROBE_FAILURE_DETAIL;
}
