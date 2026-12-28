// Test-only, loaded with `node --import` by the npm test script and the pregate runner. Any on-disk store that would
// default into .data is pointed at .test-data, so a test run never writes the local .data folder. A value already set wins.
const isolated: Record<string, string> = {
  OPERATOR_SESSION_FILE: ".test-data/operator-sessions.json",
  OPERATOR_PIN_FILE: ".test-data/operator-pin.json",
  HISTORICAL_DATA_DIR: ".test-data/historical-bars",
  SIGNAL_AUDIT_DIR: ".test-data/signal-audit",
  MONITOR_LOG_DIR: ".test-data/monitor-logs",
  COLLECTION_LOG_DIR: ".test-data/collection-logs",
  TRACKED_PICKS_DIR: ".test-data/tracked-picks",
  HEARTBEAT_DIR: ".test-data/heartbeat",
  PAPER_OPPORTUNITY_DIR: ".test-data/paper-opportunities",
  LAB_PREMIUM_DIR: ".test-data/lab-premium",
};
for (const [name, dir] of Object.entries(isolated)) process.env[name] ??= dir;
// The verdict tests exercise Exec-V1's BUY path; live it is off by default (actionVerdict.ts), and a test covers that.
process.env.EXEC_V1_REAL_MONEY ??= "on";
