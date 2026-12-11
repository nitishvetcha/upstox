// Lane boundaries at the minute: entries stop at the cutoff, expiry days cut off at 11:30, no lane trades on a non-trading day.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { laneStatus, LANE_CONFIG, whenToCheck } from "./lanes.ts";
import { EXEC_V1_2_SQUARE_OFF_MIN, EXPIRY_FORCE_EXIT_MIN, EXPIRY_LAST_ENTRY_MIN, LANE_V12_WINDOWS } from "../services/executionFilters.ts";
import { SQUARE_OFF_MIN } from "../lab/bars.ts";
import { ENTRY_CUTOFF_MIN } from "../lab/candle5m.ts";

const TRADING_DAY = "2026-12-11"; // Friday
const EXPIRY = "2026-12-11";
const NOT_EXPIRY = "2026-12-18";
const at = (hhmm: string, ymd = TRADING_DAY) => new Date(`${ymd}T${hhmm}:00+05:30`);

describe("exec-v1.2 config matches the engine", () => {
  it("expiry cutoff, expiry force-exit and square-off agree with the exported engine constants", () => {
    assert.equal(LANE_CONFIG["exec-v1.2"].expiryLastEntry, EXPIRY_LAST_ENTRY_MIN);
    assert.equal(LANE_CONFIG["exec-v1.2"].expiryForceExit, EXPIRY_FORCE_EXIT_MIN);
    assert.equal(LANE_CONFIG["exec-v1.2"].squareOff, EXEC_V1_2_SQUARE_OFF_MIN);
  });
});

// Scan windows and last entries are read from LANE_V12_WINDOWS, so they cannot drift from the engine.
describe("config is read from the engine table", () => {
  it("scan window and last entry come from LANE_V12_WINDOWS for every lane", () => {
    assert.equal(LANE_CONFIG["exec-v1.2"].scanStart, LANE_V12_WINDOWS["exec-v1"].scanStart);
    assert.equal(LANE_CONFIG["exec-v1.2"].lastEntry, LANE_V12_WINDOWS["exec-v1"].lastEntry);
    assert.equal(LANE_CONFIG["lab/v3"].scanEnd, LANE_V12_WINDOWS["lab-options-runner"].scanEnd);
    assert.equal(LANE_CONFIG["5m-candle"].scanStart, LANE_V12_WINDOWS["lab-candle-5m"].scanStart);
  });
});

describe("lab lane drift guards", () => {
  it("lab/v3 and 5m-candle square-off agree with lab/bars SQUARE_OFF_MIN", () => {
    assert.equal(LANE_CONFIG["lab/v3"].squareOff, SQUARE_OFF_MIN);
    assert.equal(LANE_CONFIG["5m-candle"].squareOff, SQUARE_OFF_MIN);
  });
  it("5m-candle last entry agrees with candle5m ENTRY_CUTOFF_MIN", () => {
    assert.equal(LANE_CONFIG["5m-candle"].lastEntry, ENTRY_CUTOFF_MIN);
  });
});

describe("exec-v1.2 last entry 14:15", () => {
  it("14:14 is LAST_ENTRY_IN with 60s to the cutoff", () => {
    const s = laneStatus("exec-v1.2", at("14:14"), NOT_EXPIRY);
    assert.equal(s.state, "LAST_ENTRY_IN");
    assert.equal(s.msUntilLastEntry, 60_000);
  });
  it("14:14:59.999 is still before the cutoff", () => {
    const d = new Date(at("14:14").getTime() + 59_999);
    assert.equal(laneStatus("exec-v1.2", d, NOT_EXPIRY).state, "LAST_ENTRY_IN");
  });
  it("14:15 is CLOSED (cutoff is exclusive)", () => {
    const s = laneStatus("exec-v1.2", at("14:15"), NOT_EXPIRY);
    assert.equal(s.state, "CLOSED");
    assert.equal(s.msUntilLastEntry, 0);
  });
  it("14:16 is CLOSED", () => {
    assert.equal(laneStatus("exec-v1.2", at("14:16"), NOT_EXPIRY).state, "CLOSED");
  });
  it("13:59 is OPEN, outside the 15-minute lead", () => {
    assert.equal(laneStatus("exec-v1.2", at("13:59"), NOT_EXPIRY).state, "OPEN");
  });
  it("09:44 is CLOSED before the scan window and reports the next scan", () => {
    const s = laneStatus("exec-v1.2", at("09:44"), NOT_EXPIRY);
    assert.equal(s.state, "CLOSED");
    assert.equal(s.nextScanAt, at("09:45").toISOString());
  });
  it("09:45 is OPEN and has no next scan", () => {
    const s = laneStatus("exec-v1.2", at("09:45"), NOT_EXPIRY);
    assert.equal(s.state, "OPEN");
    assert.equal(s.nextScanAt, null);
  });
});

describe("exec-v1.2 expiry day 11:30", () => {
  it("11:29 is EXPIRY_OVERRIDE with 60s to the expiry cutoff", () => {
    const s = laneStatus("exec-v1.2", at("11:29"), EXPIRY);
    assert.equal(s.state, "EXPIRY_OVERRIDE");
    assert.equal(s.msUntilLastEntry, 60_000);
  });
  it("11:30 is CLOSED", () => {
    assert.equal(laneStatus("exec-v1.2", at("11:30"), EXPIRY).state, "CLOSED");
  });
  it("11:31 is CLOSED", () => {
    assert.equal(laneStatus("exec-v1.2", at("11:31"), EXPIRY).state, "CLOSED");
  });
  it("11:29 on a non-expiry contract is not overridden", () => {
    assert.equal(laneStatus("exec-v1.2", at("11:29"), NOT_EXPIRY).state, "OPEN");
  });
  it("a null expiry is treated as not expiring", () => {
    assert.equal(laneStatus("exec-v1.2", at("11:29"), null).state, "OPEN");
  });
});

describe("square-off and closed days", () => {
  it("msUntilClose reaches 0 at the 15:10 square-off", () => {
    assert.equal(laneStatus("exec-v1.2", at("15:10"), NOT_EXPIRY).msUntilClose, 0);
    assert.equal(laneStatus("exec-v1.2", at("15:09"), NOT_EXPIRY).msUntilClose, 60_000);
  });
  it("a holiday is CLOSED even inside the window", () => {
    assert.equal(laneStatus("exec-v1.2", at("10:00", "2026-01-15"), NOT_EXPIRY).state, "CLOSED");
  });
});

describe("timezone", () => {
  it("an instant given in UTC is read as IST: 08:44Z is 14:14 IST", () => {
    const s = laneStatus("exec-v1.2", new Date("2026-12-11T08:44:00Z"), NOT_EXPIRY);
    assert.equal(s.state, "LAST_ENTRY_IN");
    assert.equal(s.msUntilLastEntry, 60_000);
  });
});

describe("lab lanes", () => {
  it("lab/v3 is CLOSED before its 13:30 scan start and OPEN at 13:30 with no next scan", () => {
    assert.equal(laneStatus("lab/v3", at("13:29"), NOT_EXPIRY).state, "CLOSED");
    assert.equal(laneStatus("lab/v3", at("13:30"), NOT_EXPIRY).state, "OPEN");
  });
  it("5m-candle stops entries at 13:30", () => {
    assert.equal(laneStatus("5m-candle", at("13:29"), NOT_EXPIRY).state, "LAST_ENTRY_IN");
    assert.equal(laneStatus("5m-candle", at("13:30"), NOT_EXPIRY).state, "CLOSED");
  });
});

describe("whenToCheck", () => {
  it("is generated from the config", () => {
    assert.equal(whenToCheck("exec-v1.2"), "Best entries 09:45–14:15 IST; expiry day until 11:30");
    assert.equal(whenToCheck("lab/v3"), "Best entries 13:30–14:40 IST; expiry day until 11:30");
    assert.equal(whenToCheck("5m-candle"), "Best entries 09:15–13:30 IST; expiry day until 11:30");
  });
});
