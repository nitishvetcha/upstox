// NSE index expiry calendar used by the option replay: NIFTY weekly Thursday -> Tuesday on 2025-09-01; BANKNIFTY weekly
// Wednesday until 2024-11-13, monthly (last Thursday to 2025-08-31, last Tuesday after) after; holiday and special-session expiries move back a trading day.
import { test } from "node:test";
import assert from "node:assert/strict";
import { expiryOn } from "./optionReplay.ts";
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
