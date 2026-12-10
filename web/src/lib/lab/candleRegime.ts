// Regime and time gates for the 5m Candle Lab (paper research lane, not Exec-V1). Pure: the collector supplies the minute,
// the live India VIX and whether the index's nearest expiry is today.
//
// Gates, checked in this order, first match rejects the signal:
//   expiry_day_block  the index's expiry is today and the signal is before the midday window (09:15–11:00 IST)
//   midday_chop       the signal is in 11:00–12:30 IST (12:30 itself is allowed)
//   vix_gate          India VIX is above CANDLE_VIX_MAX
// VIX fails open: when the quote is unavailable (null) the VIX gate passes, and the pass is logged as vix_unavailable_pass.

export const CANDLE_VIX_MAX = 18;
export const MIDDAY_CHOP_START_MIN = 11 * 60;        // 11:00 IST, inclusive
export const MIDDAY_CHOP_END_MIN = 12 * 60 + 30;     // 12:30 IST, exclusive

export type RegimeReject = "vix_gate" | "midday_chop" | "expiry_day_block";
export type RegimeCode = RegimeReject | "vix_unavailable_pass";
export const REGIME_CODES: readonly RegimeCode[] = ["vix_gate", "midday_chop", "expiry_day_block", "vix_unavailable_pass"];

export const REGIME_LABEL: Record<RegimeCode, string> = {
  vix_gate: `VIX above ${CANDLE_VIX_MAX}`,
  midday_chop: "midday 11:00–12:30",
  expiry_day_block: "expiry-day morning",
  vix_unavailable_pass: "VIX unavailable, passed open",
};

export function candleRegimeReject(input: { minute: number; vix: number | null; isExpiryDay: boolean }): RegimeReject | null {
  if (input.isExpiryDay && input.minute < MIDDAY_CHOP_START_MIN) return "expiry_day_block";
  if (input.minute >= MIDDAY_CHOP_START_MIN && input.minute < MIDDAY_CHOP_END_MIN) return "midday_chop";
  if (input.vix !== null && input.vix > CANDLE_VIX_MAX) return "vix_gate";
  return null;
}

export function zeroRegimeCounts(): Record<RegimeCode, number> {
  return { vix_gate: 0, midday_chop: 0, expiry_day_block: 0, vix_unavailable_pass: 0 };
}
