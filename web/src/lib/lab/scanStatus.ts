// When the Strategy Lab last scanned live bars, and what each index and timeframe had to scan with. Held in memory: the
// /opportunities page reads it in the same server process that runs the paper cycle. scanSnapshot.ts copies it to .data/
// and the durable store, and restores it at boot, so a restart keeps the last session's diagnostics.
let lastScanAt: string | null = null;

// What the last completed bar showed in the scan: the outcome and the conditions it was judged on.
export interface LabLatestCheck {
  barTime: string;            // IST clock of the completed bar's start, e.g. "10:35"
  outcome: string;            // "no breakout", "ORB_5M_BREAKOUT signal", or "<pattern> blocked: <reason>"
  volRatio: number | null;    // the bar's volume over the scanner's average
  rsi: number | null;
  trend: string | null;       // "EMA9>EMA21" or "EMA9<EMA21"
  gates?: Record<string, number>; // per-gate rejection counts (candle 5m and options runner): bars that failed at each gate
}

export interface LabBarReadiness {
  index: string;        // "NIFTY" or "BANKNIFTY"
  timeframe: string;    // "5m" or "2m"
  lane?: string;        // lab profile id: candle and runner both run on 5m bars, so each keeps its own row
  bars: number;         // completed session bars the scanner had
  firstBar: string | null; // IST clock of the first session bar, e.g. "09:15"
  blocker: string | null;  // why this lane could not scan fully, null when it had its bars
  latest: LabLatestCheck | null; // null until a completed bar was scanned in this process
}

let readiness: LabBarReadiness[] = [];

export function recordLabScan(now: Date): void {
  lastScanAt = now.toISOString();
}

export function lastLabScan(): string | null {
  return lastScanAt;
}

export function recordLabBarReadiness(rows: LabBarReadiness[]): void {
  readiness = rows;
}

export function lastLabBarReadiness(): LabBarReadiness[] {
  return readiness;
}

// The Stocks Intraday lane's last cycle: what it scanned and which gate rejected each stock, or why it did not scan.
export interface StockLaneScan {
  at: string;                       // ISO time of the cycle
  scanned: number;                  // stocks whose newest completed bar was scored
  candidates: number;               // setups that passed every gate
  gates: Record<string, number> | null; // per-gate rejections in this cycle (stocks.ts StockGates); null when no scan ran
  blocked: string | null;           // why the cycle did not scan (rate limit, open-position cap, NIFTY bars missing)
}
let stockLaneScan: StockLaneScan | null = null;
export function recordStockLaneScan(s: StockLaneScan): void {
  stockLaneScan = s;
}
export function lastStockLaneScan(): StockLaneScan | null {
  return stockLaneScan;
}

// Daily context per index (dailyContext.ts): what the last attempt for the IST day produced.
export interface DailyContextRow {
  index: string;             // "NIFTY", "BANKNIFTY", ...
  date: string | null;       // IST date the attempt belongs to
  state: "LOADED" | "EMPTY" | "FAILED" | "NOT_FETCHED";
  bars: number;              // daily bars received
  atr14: number | null;
  prev3DayHigh: number | null;
  prev3DayLow: number | null;
  error: string | null;      // why it is EMPTY or FAILED
  attemptedAt: string | null;
}

export const DAILY_CONTEXT_INDEXES = ["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "SENSEX"] as const;
let dailyContextRows: DailyContextRow[] = [];

export function recordDailyContextRows(rows: DailyContextRow[]): void {
  dailyContextRows = rows;
}

export function lastDailyContextRows(): DailyContextRow[] {
  return dailyContextRows;
}

// One line for the opportunities page: each index's daily context state, in the order the lab scans them.
export function dailyContextText(rows: DailyContextRow[]): string {
  const parts = DAILY_CONTEXT_INDEXES.map((name) => {
    const row = rows.find((r) => r.index === name);
    if (!row || row.state === "NOT_FETCHED") return `${name} not fetched yet`;
    if (row.state === "LOADED") return `${name} loaded (${row.bars} bars, ATR14 ${row.atr14?.toFixed(1)})`;
    return `${name} ${row.state.toLowerCase()}${row.error ? `: ${row.error}` : ""}`;
  });
  return `Daily context: ${parts.join(" · ")}`;
}

// Signals the spread gate refused, per IST day: the plan blocker in the collector. For the post-market digest.
let spreadBlocks: { day: string; count: number } | null = null;
export function noteSpreadBlock(day: string): void {
  spreadBlocks = spreadBlocks?.day === day ? { day, count: spreadBlocks.count + 1 } : { day, count: 1 };
}
export function spreadBlocksOn(day: string): number {
  return spreadBlocks?.day === day ? spreadBlocks.count : 0;
}

// Exec-V1 option collector, per IST day: how many candidates each cycle evaluated, how many passed every gate, and why
// the rest were refused. A candidate is either passed or counted in exactly one reason.
export interface ExecV1ScanDay {
  day: string;                       // IST date, e.g. "2026-12-10"
  cycles: number;                    // collector cycles that evaluated candidates today
  evaluated: number;
  passed: number;
  reasons: Record<string, number>;   // rejection code -> candidates refused
  at: string;                        // ISO time of the latest cycle
}
let execV1Day: ExecV1ScanDay | null = null;
export function recordExecV1Scan(day: string, at: Date, cycle: { evaluated: number; passed: number; reasons: Record<string, number> }): void {
  const base = execV1Day?.day === day ? execV1Day : { day, cycles: 0, evaluated: 0, passed: 0, reasons: {} as Record<string, number> };
  const reasons = { ...base.reasons };
  for (const [code, n] of Object.entries(cycle.reasons)) reasons[code] = (reasons[code] ?? 0) + n;
  execV1Day = { day, cycles: base.cycles + 1, evaluated: base.evaluated + cycle.evaluated, passed: base.passed + cycle.passed, reasons, at: at.toISOString() };
}
export function execV1ScanOn(day: string): ExecV1ScanDay | null {
  return execV1Day?.day === day ? execV1Day : null;
}
// Maps a free-text engine rejection (opportunityEngine rej()) to a stable code the readiness page can count.
export function execV1RejectionCode(reason: string): string {
  if (/Wide spread|Invalid or missing bid\/ask/.test(reason)) return /Invalid or missing/.test(reason) ? "NO_QUOTE" : "SPREAD_WIDE";
  if (/Low OI|Low volume/.test(reason)) return "LIQUIDITY_LOW";
  if (/Delta|R:R/.test(reason)) return /R:R/.test(reason) ? "RR_BELOW_MIN" : "DELTA_OUT_OF_RANGE";
  if (/IVP|IV percentile/i.test(reason)) return "IVP_CAP";
  if (/Theta Guard|0-DTE/.test(reason)) return "ZERO_DTE_RULE";
  if (/Stale|MISMATCH|unavailable|Missing canonical|unverified/i.test(reason)) return "PRICE_UNVERIFIED";
  return "OTHER";
}

// Everything above in one value, for persistence (scanSnapshot.ts).
export interface LabScanSnapshot {
  at: string | null;
  readiness: LabBarReadiness[];
  dailyContext: DailyContextRow[];
  spreadBlocks: { day: string; count: number } | null;
  execV1: ExecV1ScanDay | null;
}
export function labScanSnapshot(): LabScanSnapshot {
  return { at: lastScanAt, readiness, dailyContext: dailyContextRows, spreadBlocks, execV1: execV1Day };
}
// Restores a stored snapshot only when it is newer than what this process already scanned.
export function restoreLabScanSnapshot(s: LabScanSnapshot): boolean {
  if (!s.at || (lastScanAt !== null && Date.parse(lastScanAt) >= Date.parse(s.at))) return false;
  lastScanAt = s.at;
  readiness = s.readiness;
  dailyContextRows = s.dailyContext;
  spreadBlocks = s.spreadBlocks;
  execV1Day = s.execV1;
  return true;
}

// One line for /readiness: today's Exec-V1 option scan. A quiet day still reads as scanning when cycles ran with no pass.
export function execV1ScanText(scan: ExecV1ScanDay | null | undefined, now: Date): string {
  const today = new Date(now.getTime() + 5.5 * 3600e3).toISOString().slice(0, 10);
  if (!scan || scan.day !== today) return "Exec-V1 scan today: no option collector cycle has evaluated a candidate yet.";
  const failed = scan.evaluated - scan.passed;
  const top = Object.entries(scan.reasons).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).slice(0, 3)
    .map(([code, n]) => `${code.replace(/_/g, " ").toLowerCase()} ${n}`);
  return `Exec-V1 scan today: ${scan.cycles} cycles · ${scan.evaluated} candidates evaluated · ${scan.passed} passed · ${failed} refused${top.length ? ` · top reasons: ${top.join(", ")}` : ""}.`;
}
