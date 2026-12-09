// When the Strategy Lab last scanned live bars, and what each index and timeframe had to scan with. Held in memory: the
// /opportunities page reads it in the same server process that runs the paper cycle, so a restart shows "not yet" until
// the next scan.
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
