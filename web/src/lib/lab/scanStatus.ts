// When the Strategy Lab last scanned live bars. Held in memory: the /opportunities page reads it in the same server process
// that runs the paper cycle, so a restart shows "not yet" until the next scan.
let lastScanAt: string | null = null;

export function recordLabScan(now: Date): void {
  lastScanAt = now.toISOString();
}

export function lastLabScan(): string | null {
  return lastScanAt;
}
