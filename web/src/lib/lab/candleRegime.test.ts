import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { candleRegimeReject, CANDLE_VIX_MAX, REGIME_LABEL, zeroRegimeCounts } from "./candleRegime.ts";
import { recordRegimeEvent, regimeCountsOn } from "./regimeLog.ts";
import { regimeLine, whyNoSetupLines } from "./present.ts";

const at = (h: number, m: number) => h * 60 + m;

describe("5m candle regime gates", () => {
  it("rejects VIX above 18 and passes VIX of exactly 18", () => {
    assert.equal(candleRegimeReject({ minute: at(10, 0), vix: CANDLE_VIX_MAX + 0.01, isExpiryDay: false }), "vix_gate");
    assert.equal(candleRegimeReject({ minute: at(10, 0), vix: CANDLE_VIX_MAX, isExpiryDay: false }), null);
  });

  it("fails open when VIX is unavailable", () => {
    assert.equal(candleRegimeReject({ minute: at(10, 0), vix: null, isExpiryDay: false }), null);
  });

  it("blocks the midday window 11:00 to 12:30 IST, with 12:30 itself allowed", () => {
    assert.equal(candleRegimeReject({ minute: at(10, 59), vix: null, isExpiryDay: false }), null);
    assert.equal(candleRegimeReject({ minute: at(11, 0), vix: null, isExpiryDay: false }), "midday_chop");
    assert.equal(candleRegimeReject({ minute: at(12, 29), vix: null, isExpiryDay: false }), "midday_chop");
    assert.equal(candleRegimeReject({ minute: at(12, 30), vix: null, isExpiryDay: false }), null);
  });

  it("blocks morning entries on the index's expiry day only", () => {
    assert.equal(candleRegimeReject({ minute: at(9, 30), vix: null, isExpiryDay: true }), "expiry_day_block");
    assert.equal(candleRegimeReject({ minute: at(10, 59), vix: null, isExpiryDay: true }), "expiry_day_block");
    assert.equal(candleRegimeReject({ minute: at(13, 0), vix: null, isExpiryDay: true }), null);
    assert.equal(candleRegimeReject({ minute: at(9, 30), vix: null, isExpiryDay: false }), null);
  });

  it("first matching gate wins: expiry morning over VIX, midday over VIX", () => {
    assert.equal(candleRegimeReject({ minute: at(9, 30), vix: 25, isExpiryDay: true }), "expiry_day_block");
    assert.equal(candleRegimeReject({ minute: at(11, 30), vix: 25, isExpiryDay: false }), "midday_chop");
  });

  it("every code has a label and a zero count", () => {
    assert.deepEqual(Object.keys(zeroRegimeCounts()).sort(), Object.keys(REGIME_LABEL).sort());
    assert.ok(Object.values(zeroRegimeCounts()).every((n) => n === 0));
  });
});

describe("regime log", () => {
  const dir = path.join(process.cwd(), ".test-data", "candle-regime-log");
  const file = path.join(dir, `${process.pid}-${Date.now()}.jsonl`);

  it("counts each unique signal once per day, and survives a reopen", () => {
    fs.mkdirSync(dir, { recursive: true });
    recordRegimeEvent("2026-10-05", "NIFTY|lab-candle-5m|t1", "midday_chop", file);
    recordRegimeEvent("2026-10-05", "NIFTY|lab-candle-5m|t1", "midday_chop", file);   // same signal re-scanned
    recordRegimeEvent("2026-10-05", "NIFTY|lab-candle-5m|t2", "vix_gate", file);
    recordRegimeEvent("2026-10-06", "NIFTY|lab-candle-5m|t3", "vix_gate", file);     // another day
    const day = regimeCountsOn("2026-10-05", file);
    assert.equal(day.midday_chop, 1);
    assert.equal(day.vix_gate, 1);
    assert.equal(regimeCountsOn("2026-10-06", file).vix_gate, 1);
    assert.equal(regimeCountsOn("2026-10-07", file).vix_gate, 0);
    fs.rmSync(file, { force: true });
  });

  it("missing file reads as zero counts", () => {
    assert.deepEqual(regimeCountsOn("2026-10-05", path.join(dir, "does-not-exist.jsonl")), zeroRegimeCounts());
  });
});

describe("regime line on the Strategy Lab card", () => {
  it("is absent when nothing was rejected or passed open", () => {
    assert.equal(regimeLine(zeroRegimeCounts()), null);
    assert.equal(regimeLine(undefined), null);
  });

  it("names each non-zero code with its count", () => {
    const text = regimeLine({ ...zeroRegimeCounts(), vix_gate: 2, midday_chop: 5 });
    assert.equal(text, "5M CANDLE regime today: VIX above 18 2 · midday 11:00–12:30 5");
  });

  it("appears in the why-no-setup lines only when the candle lane is in view", () => {
    const counts = { ...zeroRegimeCounts(), expiry_day_block: 1 };
    assert.ok(whyNoSetupLines([], null, ["lab-candle-5m"], counts).some((l) => l.includes("expiry-day morning 1")));
    assert.ok(!whyNoSetupLines([], null, ["lab-options-runner"], counts).some((l) => l.includes("regime today")));
  });
});
