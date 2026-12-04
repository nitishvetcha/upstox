// lab-candle-5m collector (pure, dependencies injected). Finds fresh opening-range breakouts on index 5-minute candles
// and records one lab opportunity per index, direction and IST session. Only LIVE, completed candles count.
import type { Candle, Snapshot, UnderlyingId } from "../types.ts";
import type { PaperOpportunity } from "../services/paperOpportunityStore.ts";
import { createPaperOpportunity } from "../services/paperOpportunityMonitor.ts";
import { midSpreadPct } from "../services/executionFilters.ts";
import { istDate } from "./bars.ts";
import { scanCandle5m } from "./candle5m.ts";
import { atmRow, buildLabAnalysis } from "./premium.ts";

export const LAB_LIVE_INDEXES: UnderlyingId[] = ["nifty", "banknifty"];
export const LAB_STRATEGY_VERSION = "lab-candle-5m/v1 (2026-12-04)";
const FIVE_MINUTES_MS = 5 * 60_000;
// A signal bar must have closed within this window. Covers the cycle cadence and a little slack, nothing older.
export const LAB_SIGNAL_MAX_AGE_MS = 6 * 60_000;

export interface LabCollectDeps {
  now(): Date;
  candles5m(index: UnderlyingId): Promise<Candle[]>; // completed 5-minute candles, oldest first
  snapshot(index: UnderlyingId): Promise<Snapshot>;
  provenanceOk(snapshot: Snapshot): boolean;
  existing(): Pick<PaperOpportunity, "strategyProfile" | "underlying" | "direction" | "createdAt">[];
  save(opportunity: PaperOpportunity): void;
}

export interface LabCollectResult {
  created: string[];
  errors: string[];
}

export async function collectLabOpportunities(deps: LabCollectDeps): Promise<LabCollectResult> {
  const now = deps.now();
  const created: string[] = [];
  const errors: string[] = [];
  const known = deps.existing();

  for (const index of LAB_LIVE_INDEXES) {
    try {
      const bars = await deps.candles5m(index);
      if (!bars.length) continue;
      // The session is the IST date of the newest completed bar.
      const day = istDate(bars[bars.length - 1]!.timestamp);
      const session = bars.filter((c) => istDate(c.timestamp) === day);
      const fresh = scanCandle5m(session).filter((s) => {
        const age = now.getTime() - (Date.parse(s.signalTime) + FIVE_MINUTES_MS);
        return age >= 0 && age <= LAB_SIGNAL_MAX_AGE_MS;
      });
      if (!fresh.length) continue;

      const snapshot = await deps.snapshot(index);
      if (!deps.provenanceOk(snapshot)) {
        errors.push(`${index}: provenance not LIVE, lab signals skipped`);
        continue;
      }
      const underlying = index.toUpperCase();

      for (const signal of fresh) {
        const direction = signal.direction === "LONG" ? "BULLISH" : "BEARISH";
        // One lab opportunity per index, direction and session: the scanner fires at most once per direction per session.
        const duplicate = known.some(
          (o) => o.strategyProfile === signal.profile && o.underlying === underlying && o.direction === direction && istDate(o.createdAt) === signal.date,
        );
        if (duplicate) continue;

        const row = atmRow(snapshot.chain, snapshot.spot);
        if (!row) continue;
        const optionType = signal.direction === "LONG" ? "CE" : "PE";
        const analysis = buildLabAnalysis(snapshot, { direction: signal.direction, strike: row.strike, optionType }, now);
        const plan = analysis.plan;
        if (!plan) {
          errors.push(`${index} ${row.strike} ${optionType}: ${analysis.blockers[0] ?? "no plan"}`);
          continue;
        }
        const quote = optionType === "CE" ? row.call : row.put;
        const spread = midSpreadPct(quote.bid, quote.ask);
        const opportunity = createPaperOpportunity({
          instrumentType: "OPTION",
          underlying,
          symbol: null,
          instrumentKey: quote.instrumentKey ?? null,
          optionType,
          strike: row.strike,
          expiry: snapshot.expiry,
          strategyType: plan.strategy,
          direction,
          entry: plan.entry,
          stop: plan.stop,
          target1: plan.target1,
          target2: plan.target2,
          spotAtEntry: snapshot.spot,
          iv: quote.iv,
          delta: quote.delta,
          oi: quote.oi,
          volume: quote.volume,
          spread: spread === null ? null : Math.round(spread * 10_000) / 100,
          // Lab signals carry no score or grade: the breakout is the only evidence recorded.
          score: 0,
          confidence: 0,
          grade: "UNGRADED",
          signalAgreement: 0,
          regime: direction,
          eventRisk: null,
          reasons: [`${signal.kind} ${signal.direction} on the 5-minute bar at ${signal.signalTime}`],
          reasonCodes: [],
          strategyVersion: LAB_STRATEGY_VERSION,
          source: "LIVE",
          provenance: "LIVE_COLLECTOR",
          strategyProfile: signal.profile,
        });
        deps.save(opportunity);
        known.push(opportunity);
        created.push(opportunity.id);
      }
    } catch (err) {
      // One index failing never stops the other index or the cycle.
      errors.push(`${index}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { created, errors };
}
