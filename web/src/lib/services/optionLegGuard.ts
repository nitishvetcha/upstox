// Per-leg verification guard (Issue 2 / B3–B7).
// Every leg of a proposed options recommendation must (a) sit inside the verified ATM ±N candidate window, and
// (b) have its own contract quote LIVE and independently price-consistent. Otherwise the recommendation is blocked
// with a reason for each rejected leg. Pure: reads the snapshot, changes nothing.
//
// Fail closed: a snapshot without the live chain's price verification (mock or fixture data) rejects every leg.
import type { Analysis, OptionRow, Snapshot } from "../types.ts";
import { candidateWindow, CANDIDATE_MAX_STRIKES_ATM } from "./optionCandidateWindow.ts";
import { evaluateOptionsOpportunity } from "../engine/opportunityEngine.ts";
import { analyze } from "../engine/strategy.ts";
import { isIndexId } from "./instrumentRegistry.ts";

export interface PlanLeg {
  side: "BUY" | "SELL";
  type: "CE" | "PE";
  strike: number;
}

export interface LegVerdict extends PlanLeg {
  instrumentKey: string | null;
  ok: boolean;
  reason: string | null;
}

export interface LegGuardResult {
  applicable: boolean;
  atmStrike: number | null;
  maxStrikesAtm: number;
  windowStrikes: number[];
  verdicts: LegVerdict[];
  blockers: string[];   // one NO_VALID_OPTION line per rejected leg; empty when every leg passes
}

export function checkPlanLegs(s: Snapshot, legs: PlanLeg[]): LegGuardResult {
  if (!s.optionPriceVerification || !s.chain.length) {
    const reason = "option price verification is missing from the snapshot";
    const verdicts: LegVerdict[] = legs.map((leg) => ({ ...leg, instrumentKey: null, ok: false, reason }));
    return {
      applicable: true, atmStrike: null, maxStrikesAtm: CANDIDATE_MAX_STRIKES_ATM, windowStrikes: [], verdicts,
      blockers: verdicts.map((v) => `NO_VALID_OPTION: ${v.side} ${v.type} ${v.strike} leg rejected — ${reason}`),
    };
  }
  const win = candidateWindow(s.chain, s.spot, CANDIDATE_MAX_STRIKES_ATM);
  const verdicts: LegVerdict[] = legs.map((leg) => {
    const row: OptionRow | undefined = s.chain.find((r) => r.strike === leg.strike);
    const q = row ? (leg.type === "CE" ? row.call : row.put) : null;
    let reason: string | null = null;
    if (!row) reason = `strike ${leg.strike} is not in the option chain`;
    else if (!win.strikeSet.has(leg.strike)) reason = `strike ${leg.strike} is outside the verified ATM ±${CANDIDATE_MAX_STRIKES_ATM} window (ATM ${win.atmStrike})`;
    else if (!q?.instrumentKey) reason = "canonical instrument key is missing";
    else if (q.contractPriceQuality !== "CONTRACT_PRICE_LIVE") reason = `contract quote is ${q.contractPriceQuality ?? "UNVERIFIED"}`;
    else if (q.ltpConsistent !== true) reason = "independent LTP check did not confirm the chain price";
    else if (!q.lastTradeTime && q.depthVouched !== true) reason = "no exchange last-trade time and no vouching order book";
    return { ...leg, instrumentKey: q?.instrumentKey ?? null, ok: reason === null, reason };
  });
  const blockers = verdicts
    .filter((v) => !v.ok)
    .map((v) => `NO_VALID_OPTION: ${v.side} ${v.type} ${v.strike} leg rejected — ${v.reason}`);
  return { applicable: true, atmStrike: win.atmStrike, maxStrikesAtm: CANDIDATE_MAX_STRIKES_ATM, windowStrikes: win.strikes, verdicts, blockers };
}

// Fail-closed filter for an options result: keeps only contracts whose every leg passes the guard.
// Single-leg contracts are one BUY leg; spreads and condors use their own legs.
export function verifiedOptionItems<T extends { strike: number; optionType: "CE" | "PE"; legs?: { side: "BUY" | "SELL"; type: "CE" | "PE"; strike: number }[] }>(
  s: Snapshot,
  items: T[],
): T[] {
  return items.filter((c) => {
    const legs: PlanLeg[] = c.legs?.length
      ? c.legs.map((l) => ({ side: l.side, type: l.type, strike: l.strike }))
      : [{ side: "BUY", type: c.optionType, strike: c.strike }];
    return checkPlanLegs(s, legs).blockers.length === 0;
  });
}

// Every options consumer (hero, /opportunities, API routes) evaluates through this, so unverified chains never surface.
export function evaluateVerifiedOptions(s: Snapshot, label: string, now?: Date, forceEvaluationType?: "CE" | "PE") {
  const r = evaluateOptionsOpportunity(s, label, now, forceEvaluationType);
  const items = verifiedOptionItems(s, r.topOpportunities);
  if (items.length === 0 || !isIndexId(s.index)) return { ...r, topOpportunities: items };
  const analysis = analyze(s, now);
  return { ...r, topOpportunities: items.map((c) => ({ ...c, execV1Block: execV1Block(analysis, c.optionType) })) };
}

// Why Exec-V1's own final check (the frozen strategy that opens its paper trades) would refuse this contract now, or null.
// Without it the scanner can say BUY on a setup the strategy itself will not take.
export function execV1Block(a: Pick<Analysis, "status" | "plan" | "blockers" | "bias">, optionType: "CE" | "PE"): string | null {
  if (a.status !== "TRADE" || !a.plan || a.plan.rejected) {
    return `Exec-V1's final check says no: ${a.blockers[0] ?? a.plan?.rejected ?? "no trade plan"}`;
  }
  if (a.bias === (optionType === "CE" ? "BEARISH" : "BULLISH")) return `Exec-V1's final check points the other way (${a.bias.toLowerCase()})`;
  return null;
}
