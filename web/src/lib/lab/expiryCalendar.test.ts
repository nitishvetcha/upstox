// NSE index expiry calendar used by the option replay: NIFTY weekly Thursday -> Tuesday on 2025-09-01; BANKNIFTY weekly
// Wednesday until 2024-11-13, monthly (last Thursday to 2025-08-31, last Tuesday after) after; holiday and special-session expiries move back a trading day.
import { test } from "node:test";
import assert from "node:assert/strict";
import { expiryOn, nseMonthlyExpiryOn, runnerExpiryOn } from "./optionReplay.ts";
import { isRegularSession } from "../time.ts";

test("NIFTY expires on Thursday before 2025-09-01 and on Tuesday from 2025-09-01", () => {
  assert.equal(expiryOn("NIFTY", "2025-08-27"), "2025-08-28", "Wed -> the Thursday before the switch");
  assert.equal(expiryOn("NIFTY", "2025-08-29"), "2025-09-02", "Fri before the switch -> the first Tuesday after it");
  assert.equal(expiryOn("NIFTY", "2025-09-01"), "2025-09-02", "Mon on the switch date -> that Tuesday");
});

test("BANKNIFTY weekly is Wednesday through 2024-11-13", () => {
  assert.equal(expiryOn("BANKNIFTY", "2024-11-11"), "2024-11-13", "last weekly expiry");
});

test("BANKNIFTY after 2024-11-13 has no weekly: monthly is the last Thursday, then the last Tuesday from 2025-09-01", () => {
  assert.equal(expiryOn("BANKNIFTY", "2024-11-14"), "2024-11-28", "Thu after the last weekly -> last Thursday of November 2024");
  assert.equal(expiryOn("BANKNIFTY", "2024-11-20"), "2024-11-28", "the Wednesday that was a weekly before");
  assert.equal(expiryOn("BANKNIFTY", "2025-08-01"), "2025-08-28", "last Thursday of August 2025, before the switch");
  assert.equal(expiryOn("BANKNIFTY", "2025-08-29"), "2025-09-30", "after the August expiry -> last Tuesday of September 2025");
  assert.equal(expiryOn("BANKNIFTY", "2025-09-01"), "2025-09-30", "switch date -> last Tuesday of September 2025");
});

test("NSE monthly (stocks and index monthlies): last Thursday, then last Tuesday from 2025-09-01", () => {
  assert.equal(nseMonthlyExpiryOn("2024-03-01"), "2024-03-28", "last Thursday of March 2024");
  assert.equal(nseMonthlyExpiryOn("2024-03-29"), "2024-04-25", "after the March expiry -> last Thursday of April");
  assert.equal(nseMonthlyExpiryOn("2026-12-01"), "2026-12-29", "last Tuesday of December 2026");
});

test("2026 runner calendars: NIFTY weekly Tuesday, SENSEX weekly Thursday, FINNIFTY and MIDCPNIFTY monthly last Tuesday", () => {
  assert.equal(runnerExpiryOn("NIFTY", "2026-12-08"), "2026-12-08");
  assert.equal(runnerExpiryOn("SENSEX", "2026-12-08"), "2026-12-10");
  assert.equal(runnerExpiryOn("SENSEX", "2026-12-11"), "2026-12-17");
  assert.equal(runnerExpiryOn("BANKNIFTY", "2026-12-08"), "2026-12-29");
  assert.equal(runnerExpiryOn("FINNIFTY", "2026-12-08"), "2026-12-29");
  // 2027-01-26 (last Tuesday) is Republic Day: the monthly moves back to Monday 25 Jan.
  assert.equal(runnerExpiryOn("MIDCPNIFTY", "2026-12-30"), "2027-01-25");
});

test("SENSEX, FINNIFTY and MIDCPNIFTY calendars before 2025-09-01 are not modelled: they throw instead of guessing", () => {
  assert.throws(() => runnerExpiryOn("SENSEX", "2025-06-02"), /not modelled/);
  assert.throws(() => runnerExpiryOn("FINNIFTY", "2024-06-03"), /not modelled/);
});

test("an expiry on an NSE holiday moves back to the previous trading day", () => {
  // 2026-03-03 is a Tuesday and an NSE holiday (time.ts): the NIFTY expiry for Monday 2026-03-02 is Monday itself.
  assert.equal(expiryOn("NIFTY", "2026-03-02"), "2026-03-02");
  // 2026-10-20 is a Tuesday holiday: a Monday trade expires on the Monday before.
  assert.equal(expiryOn("NIFTY", "2026-10-19"), "2026-10-19");
});

test("an expiry never lands on a non-trading day", () => {
  for (let k = 0; k < 400; k++) {
    const d = new Date(Date.parse("2025-01-01T00:00:00Z") + k * 86_400_000).toISOString().slice(0, 10);
    for (const idx of ["NIFTY", "BANKNIFTY"] as const) {
      const e = expiryOn(idx, d);
      assert.ok(e >= d, `${idx} ${d} -> ${e} is before the trade date`);
      assert.ok(isRegularSession(e), `${idx} ${d} -> ${e} is not a regular session`);
    }
  }
});
