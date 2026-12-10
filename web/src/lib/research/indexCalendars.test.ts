import { test } from "node:test";
import assert from "node:assert/strict";
import { finniftyExpiry, finniftyLot, midcpExpiry, midcpLot, sensexExpiry, sensexLot } from "../../../scripts/research/options-runner-new-indices.ts";

// The user-specified 2022–2024 calendars for the new-index runner. Dates in the gaps must be uncovered (undefined), not guessed.
test("FINNIFTY lot: 40 to 2024-07-30, 25 from 2024-08-06, uncovered in between", () => {
  assert.equal(finniftyLot("2024-07-30"), 40);
  assert.equal(finniftyLot("2024-08-01"), undefined);
  assert.equal(finniftyLot("2024-08-06"), 25);
});

test("MIDCPNIFTY lot: 75 to 2024-07-29, 50 from 2024-08-05, uncovered in between", () => {
  assert.equal(midcpLot("2024-07-29"), 75);
  assert.equal(midcpLot("2024-08-01"), undefined);
  assert.equal(midcpLot("2024-08-05"), 50);
});

test("SENSEX lot: 10 from 2023-05-15, nothing before", () => {
  assert.equal(sensexLot("2023-05-14"), undefined);
  assert.equal(sensexLot("2023-05-15"), 10);
});

test("FINNIFTY expiry: weekly Tuesday in 2024 (Monday 2024-03-04 maps to Tuesday 2024-03-05)", () => {
  assert.equal(finniftyExpiry("2024-03-04"), "2024-03-05");
});

test("MIDCPNIFTY expiry: weekly Wednesday before 2023-08-16 (Monday 2023-08-14 maps to Wednesday 2023-08-16)", () => {
  assert.equal(midcpExpiry("2023-08-14"), "2023-08-16");
});

test("SENSEX expiry: weekly Friday (Thursday 2023-06-01 maps to Friday 2023-06-02)", () => {
  assert.equal(sensexExpiry("2023-06-01"), "2023-06-02");
});
