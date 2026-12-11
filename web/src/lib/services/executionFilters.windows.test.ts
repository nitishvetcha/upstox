// exec-v1.2 entry windows: each boundary one minute either side, and the expiry-day cutoff.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EXEC_V1_2_FILTER_VERSION, COLLECTOR_FILTER_VERSION, laneEntryWindow } from "./executionFilters.ts";

const DAY = "2026-12-14"; // Monday, a trading day
const EXPIRY_TODAY = DAY;
const EXPIRY_LATER = "2026-12-24";
const ist = (hhmm: string, day = DAY) => new Date(`${day}T${hhmm}:00+05:30`);
const window = (lane: string, hhmm: string, expiry: string | null = EXPIRY_LATER, version = EXEC_V1_2_FILTER_VERSION) =>
  laneEntryWindow({ lane, expiry, now: ist(hhmm), filterVersion: version })?.reason ?? null;

describe("exec-v1.2 scan window and last entry, exec lane", () => {
  it("opens the scan at 09:45, not a minute before", () => {
    assert.equal(window("exec-v1", "09:44"), "OUTSIDE_SCAN_WINDOW");
    assert.equal(window("exec-v1", "09:45"), null);
  });
  it("takes entries up to 14:14 and refuses from 14:15 (last entry)", () => {
    assert.equal(window("exec-v1", "14:14"), null);
    assert.equal(window("exec-v1", "14:15"), "PAST_LAST_ENTRY");
  });
  it("closes the scan at 14:45", () => {
    assert.equal(window("exec-v1", "14:44"), "PAST_LAST_ENTRY");
    assert.equal(window("exec-v1", "14:45"), "OUTSIDE_SCAN_WINDOW");
  });
});

describe("exec-v1.2 scan window and last entry, lab/v3 option runner", () => {
  it("starts at 13:30 and stays closed a minute before", () => {
    assert.equal(window("lab-options-runner", "13:29"), "OUTSIDE_SCAN_WINDOW");
    assert.equal(window("lab-options-runner", "13:30"), null);
  });
  it("takes entries up to 14:39 and refuses from 14:40", () => {
    assert.equal(window("lab-options-runner", "14:39"), null);
    assert.equal(window("lab-options-runner", "14:40"), "PAST_LAST_ENTRY");
  });
  it("scans to 15:09 and is closed from 15:10", () => {
    assert.equal(window("lab-options-runner", "15:09"), "PAST_LAST_ENTRY");
    assert.equal(window("lab-options-runner", "15:10"), "OUTSIDE_SCAN_WINDOW");
  });
});

describe("exec-v1.2 scan window and last entry, 5m candle lane (last entry kept at 13:30)", () => {
  it("opens at 09:15 and is closed a minute before", () => {
    assert.equal(window("lab-candle-5m", "09:14"), "OUTSIDE_SCAN_WINDOW");
    assert.equal(window("lab-candle-5m", "09:15"), null);
  });
  it("takes entries up to 13:29 and is closed from 13:30", () => {
    assert.equal(window("lab-candle-5m", "13:29"), null);
    assert.equal(window("lab-candle-5m", "13:30"), "OUTSIDE_SCAN_WINDOW");
  });
});

describe("exec-v1.2 expiry-day override", () => {
  it("refuses new entries from 11:30 IST on the contract's expiry day, and allows 11:29", () => {
    assert.equal(window("exec-v1", "11:29", EXPIRY_TODAY), null);
    assert.equal(window("exec-v1", "11:30", EXPIRY_TODAY), "EXPIRY_LAST_ENTRY_CUTOFF");
  });
  it("applies the same cutoff to the option runner and the candle lane on expiry day", () => {
    assert.equal(window("lab-options-runner", "11:30", EXPIRY_TODAY), "EXPIRY_LAST_ENTRY_CUTOFF");
    assert.equal(window("lab-candle-5m", "11:30", EXPIRY_TODAY), "EXPIRY_LAST_ENTRY_CUTOFF");
  });
  it("does not apply on a day that is not the expiry day", () => {
    assert.equal(window("exec-v1", "11:30", EXPIRY_LATER), null);
  });
  it("is checked before the scan window, so the reason names the expiry", () => {
    assert.equal(window("exec-v1", "14:50", EXPIRY_TODAY), "EXPIRY_LAST_ENTRY_CUTOFF");
  });
});

describe("the window is a no-op outside exec-v1.2", () => {
  it("returns no window for exec-v1.1 at any boundary, including the expiry cutoff", () => {
    assert.equal(window("exec-v1", "09:44", EXPIRY_LATER, COLLECTOR_FILTER_VERSION), null);
    assert.equal(window("exec-v1", "14:50", EXPIRY_TODAY, COLLECTOR_FILTER_VERSION), null);
  });
  it("leaves lanes it does not govern unchanged", () => {
    assert.equal(window("lab-scalp-2m", "09:00"), null);
    assert.equal(window("lab-stocks-intraday", "15:12"), null);
  });
});
