// When the Strategy Lab last scanned live bars, and what each index and timeframe had to scan with. Held in memory: the
// /opportunities page reads it in the same server process that runs the paper cycle, so a restart shows "not yet" until
// the next scan.
let lastScanAt: string | null = null;

export interface LabBarReadiness {
  index: string;        // "NIFTY" or "BANKNIFTY"
  timeframe: string;    // "5m" or "2m"
  bars: number;         // completed session bars the scanner had
  firstBar: string | null; // IST clock of the first session bar, e.g. "09:15"
  blocker: string | null;  // why this lane could not scan fully, null when it had its bars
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
