// Weekly long-term recommendations: a 2-stage funnel over the liquid universe, one scan at a time, persisted per week.
// Never runs inside the 60-second PAPER_CYCLE loop. Pure selection logic is separated from the injected I/O.
import type { DailyBar } from "../stockV2/swingV1.ts";
import { evaluateLongTerm, atr14, sma, type LongTermResult, type Verdict } from "./longTermEvaluator.ts";
import type { FundamentalsBundle } from "./longTermFundamentals.ts";
import type { QuarterlyFundamentals } from "./longTermQuarterly.ts";

export const STAGE1_LIMIT = 25;          // candidates that receive the (throttled) fundamentals call
export const TOP_N = 5;                  // picks kept in a scan
export const FUNDAMENTALS_THROTTLE_MS = 1_200; // ~50 calls/min, far below Upstox's 500/min limit
export const MIN_LIQUIDITY_INR = 5e7;    // average traded value over 20 sessions, ₹5 crore
export const MAX_ATR_PCT = 5;            // Stage 1 volatility ceiling, percent of price

export interface ScanCandidate {
  symbol: string;
  name: string;
  isin: string;
  instrumentKey: string;
  bars: DailyBar[]; // oldest first
}

export interface LongTermSnapshot {
  weekKey: string;                 // IST date of the Monday of the scan's week
  generatedAt: string;
  status: "COMPLETE" | "UNAVAILABLE";
  trigger: "SCHEDULED" | "MANUAL";
  screened: number;                // universe members with enough history
  stage1Passed: number;
  evaluated: number;
  partialCount: number;            // evaluated with at least one missing input
  picks: LongTermResult[];
  digestWeek: string | null;       // the week whose Telegram digest was sent
}

// ── Stage 1: cheap, candle-only pre-filter ───────────────────────────────────

export function stage1(candidates: ScanCandidate[]): { passed: ScanCandidate[]; screened: number } {
  const rows: { c: ScanCandidate; closeToHigh: number }[] = [];
  let screened = 0;
  for (const c of candidates) {
    const bars = c.bars;
    if (bars.length < 200) continue;
    screened++;
    const ltp = bars[bars.length - 1]!.close;
    const s50 = sma(bars, 50);
    const s200 = sma(bars, 200);
    const atr = atr14(bars);
    const last20 = bars.slice(-20);
    const avgValue = last20.reduce((t, b) => t + b.close * b.volume, 0) / last20.length;
    const high52 = Math.max(...bars.slice(-252).map((b) => b.high));
    if (s50 == null || s200 == null || atr == null) continue;
    if (avgValue < MIN_LIQUIDITY_INR) continue;
    if (!(ltp > s200 && s50 > s200)) continue;            // uptrend only
    if ((atr / ltp) * 100 > MAX_ATR_PCT) continue;         // volatility ceiling
    rows.push({ c, closeToHigh: ltp / high52 });
  }
  rows.sort((a, b) => b.closeToHigh - a.closeToHigh || a.c.symbol.localeCompare(b.c.symbol));
  return { passed: rows.slice(0, STAGE1_LIMIT).map((r) => r.c), screened };
}

// ── Ranking: only qualifying verdicts, core first ────────────────────────────

const VERDICT_RANK: Partial<Record<Verdict, number>> = { CORE_ACCUMULATE: 0, ACCUMULATE_ON_DIPS: 1 };

export function rankPicks(results: LongTermResult[]): LongTermResult[] {
  return results
    .filter((r) => VERDICT_RANK[r.verdict] !== undefined)
    .sort((a, b) => VERDICT_RANK[a.verdict]! - VERDICT_RANK[b.verdict]! || b.score - a.score || a.symbol.localeCompare(b.symbol))
    .slice(0, TOP_N);
}

// ── Week key: the IST date of the Monday on or before `now` ──────────────────

export function weekKeyOf(now: Date): string {
  const ist = new Date(now.getTime() + 330 * 60_000);
  const back = (ist.getUTCDay() + 6) % 7; // Monday = 0
  return new Date(ist.getTime() - back * 86_400_000).toISOString().slice(0, 10);
}

// The weekly scan is due only if the latest complete snapshot is from an earlier week.
export function weeklyScanDue(latest: LongTermSnapshot | null, weekKey: string): boolean {
  return !(latest && latest.weekKey === weekKey && latest.status === "COMPLETE");
}

// ── Stage 2 + orchestration (I/O injected) ───────────────────────────────────

export interface ScanDeps {
  candidates: () => Promise<ScanCandidate[]>;
  fundamentals: (isin: string) => Promise<FundamentalsBundle>;
  quarterly?: (isin: string) => QuarterlyFundamentals | null; // optional: a missing quarterly record falls back to the served multiples
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  capital: number;
}

export async function runLongTermScan(deps: ScanDeps, trigger: LongTermSnapshot["trigger"]): Promise<LongTermSnapshot> {
  const now = deps.now();
  const universe = await deps.candidates();
  const { passed, screened } = stage1(universe);
  const results: LongTermResult[] = [];
  for (let i = 0; i < passed.length; i++) {
    const c = passed[i]!;
    if (i > 0) await deps.sleep(FUNDAMENTALS_THROTTLE_MS);
    const f = await deps.fundamentals(c.isin).catch(() => null);
    results.push(evaluateLongTerm({
      symbol: c.symbol,
      capital: deps.capital,
      now,
      ltp: null,
      fundamentals: f,
      candles: c.bars,
      quarterly: deps.quarterly?.(c.isin) ?? null,
    }));
  }
  return {
    weekKey: weekKeyOf(now),
    generatedAt: now.toISOString(),
    status: "COMPLETE",
    trigger,
    screened,
    stage1Passed: passed.length,
    evaluated: results.length,
    partialCount: results.filter((r) => r.dataQuality.partial).length,
    picks: rankPicks(results),
    digestWeek: null,
  };
}

// ── Persistence with fail-closed cold-start hydration, and a single-flight lock ─

export type LoadResult = { ok: true; snapshot: LongTermSnapshot | null } | { ok: false };
export interface StoreDeps {
  load: () => Promise<LoadResult>;
  save: (s: LongTermSnapshot) => Promise<boolean>;
}

const state: { latest: LongTermSnapshot | null; hydrated: boolean; inFlight: Promise<LongTermSnapshot> | null } = {
  latest: null,
  hydrated: false,
  inFlight: null,
};

// Hydrates once per process. If the store cannot be read, nothing is cached as "empty" and the scan refuses to run,
// so a cold start can never overwrite last week's picks with an empty result.
export async function hydrate(store: StoreDeps): Promise<boolean> {
  if (state.hydrated) return true;
  const r = await store.load();
  if (!r.ok) return false;
  state.latest = r.snapshot;
  state.hydrated = true;
  return true;
}

export async function latestSnapshot(store: StoreDeps): Promise<{ available: boolean; snapshot: LongTermSnapshot | null }> {
  const ok = await hydrate(store);
  return { available: ok, snapshot: ok ? state.latest : null };
}

// Single-flight: a second call while a scan runs returns the same promise.
export function refreshScan(deps: ScanDeps, store: StoreDeps, trigger: LongTermSnapshot["trigger"]): Promise<LongTermSnapshot> {
  if (state.inFlight) return state.inFlight;
  state.inFlight = (async () => {
    try {
      if (!(await hydrate(store))) {
        return { weekKey: weekKeyOf(deps.now()), generatedAt: deps.now().toISOString(), status: "UNAVAILABLE", trigger, screened: 0, stage1Passed: 0, evaluated: 0, partialCount: 0, picks: [], digestWeek: null } as LongTermSnapshot;
      }
      const snap = await runLongTermScan(deps, trigger);
      state.latest = snap;
      await store.save(snap);
      return snap;
    } finally {
      state.inFlight = null;
    }
  })();
  return state.inFlight;
}

export function isScanRunning(): boolean {
  return state.inFlight !== null;
}

// ── Weekly Telegram digest: once per week, only when there are picks ─────────

export function digestText(snap: LongTermSnapshot): string {
  const lines = snap.picks.map((p, i) =>
    `${i + 1}. <b>${p.symbol}</b> · ${p.verdict.replace(/_/g, " ")} · score ${p.score} · ${p.horizon.label}`,
  );
  return [
    `📚 <b>Weekly long-term picks · week of ${snap.weekKey}</b>`,
    `<i>Research only. Not a trading instruction.</i>`,
    ``,
    ...lines,
  ].join("\n");
}

export async function maybeSendDigest(
  snap: LongTermSnapshot,
  store: StoreDeps,
  send: (text: string) => Promise<{ success: boolean }>,
): Promise<boolean> {
  if (snap.status !== "COMPLETE" || snap.picks.length === 0 || snap.digestWeek === snap.weekKey) return false;
  const res = await send(digestText(snap));
  if (!res.success) return false;
  const marked = { ...snap, digestWeek: snap.weekKey };
  state.latest = marked;
  await store.save(marked);
  return true;
}

export function resetLongTermState(): void {
  state.latest = null;
  state.hydrated = false;
  state.inFlight = null;
}
