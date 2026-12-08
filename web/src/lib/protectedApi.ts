// Paths that require an operator session or bearer token. Backtest and paper-trading routes are protected here,
// in addition to any per-handler check. Login, logout, status and health stay open.
const PROTECTED: RegExp[] = [
  /^\/api\/backtest(\/|$)/,
  /^\/api\/paper-opportunities(\/|$)/,
  /^\/api\/paper-trades(\/|$)/,
  /^\/api\/paper-trading(\/|$)/,
  /^\/api\/recommendations\/[^/]+\/paper-trade(\/|$)/,
  /^\/api\/bot(\/|$)/,
  /^\/api\/notifications(\/|$)/,
  /^\/api\/market\/stream(\/|$)/,
  // Calls Upstox with the stored credential, so it is operator-only.
  /^\/api\/intraday-chart(\/|$)/,
  /^\/api\/daily-chart(\/|$)/,
  // Trading evidence, recommendation and performance data (including CSV exports) is operator-only.
  /^\/api\/strategy\/evidence(\/|$)/,
  /^\/api\/recommendations(\/|$)/,
  /^\/api\/performance(\/|$)/,
  // Auth health runs upstream probes with the stored credential, so it is operator-only too.
  /^\/api\/auth\/health(\/|$)/,
];

export function isProtectedApiPath(pathname: string): boolean {
  return PROTECTED.some((re) => re.test(pathname));
}
