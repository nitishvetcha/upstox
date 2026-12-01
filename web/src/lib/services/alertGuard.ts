// Pure pre-send guard for pick alerts. No I/O: the caller supplies the clock and the live premium.
export const MAX_SIGNAL_AGE_MS = 3 * 60 * 1000;

export type AlertGuardResult = { ok: true } | { ok: false; code: "STALE_SIGNAL" | "ALREADY_MOVED"; detail: string };

export interface AlertGuardInput {
  signalAtMs: number;            // when the quote behind the pick was observed
  nowMs: number;
  direction: "LONG_CALL" | "LONG_PUT" | string;
  target1: number;
  stop: number;
  liveLtp: number | null;        // current premium; null = not supplied, so the T1/stop check is skipped
}

export function evaluateAlertGuard(input: AlertGuardInput): AlertGuardResult {
  const ageMs = input.nowMs - input.signalAtMs;
  if (ageMs > MAX_SIGNAL_AGE_MS) {
    return { ok: false, code: "STALE_SIGNAL", detail: `signal is ${Math.round(ageMs / 1000)}s old (limit 180s)` };
  }
  if (input.liveLtp !== null && Number.isFinite(input.liveLtp) && input.liveLtp > 0) {
    // Long premium: target is above entry, stop is below.
    if (input.liveLtp >= input.target1) {
      return { ok: false, code: "ALREADY_MOVED", detail: `live ${input.liveLtp} has already reached Target 1 ${input.target1}` };
    }
    if (input.liveLtp <= input.stop) {
      return { ok: false, code: "ALREADY_MOVED", detail: `live ${input.liveLtp} has already reached Stop ${input.stop}` };
    }
  }
  return { ok: true };
}
