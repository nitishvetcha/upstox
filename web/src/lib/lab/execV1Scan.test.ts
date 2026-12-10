import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execV1RejectionCode, execV1ScanOn, execV1ScanText, labScanSnapshot, recordExecV1Scan, restoreLabScanSnapshot } from "./scanStatus.ts";
import { parseLabScanSnapshot } from "./scanSnapshot.ts";

const at = new Date("2026-12-10T05:00:00.000Z"); // 10:30 IST

describe("Exec-V1 scan tally", () => {
  beforeEach(() => { restoreLabScanSnapshot({ at: "2000-01-01T00:00:00.000Z", readiness: [], dailyContext: [], spreadBlocks: null, execV1: null }); });

  it("accumulates cycles for one IST day and keeps evaluated = passed + refused", () => {
    recordExecV1Scan("2026-12-10", at, { evaluated: 5, passed: 1, reasons: { SPREAD_WIDE: 3, NO_QUOTE: 1 } });
    recordExecV1Scan("2026-12-10", at, { evaluated: 4, passed: 0, reasons: { SPREAD_WIDE: 4 } });
    const day = execV1ScanOn("2026-12-10")!;
    assert.equal(day.cycles, 2);
    assert.equal(day.evaluated, 9);
    assert.equal(day.passed, 1);
    assert.deepEqual(day.reasons, { SPREAD_WIDE: 7, NO_QUOTE: 1 });
    assert.equal(day.evaluated - day.passed, 8);
  });

  it("starts over on a new IST day, and reads null for a day with no cycle", () => {
    recordExecV1Scan("2026-12-10", at, { evaluated: 2, passed: 0, reasons: { NO_QUOTE: 2 } });
    recordExecV1Scan("2026-12-11", at, { evaluated: 1, passed: 1, reasons: {} });
    assert.equal(execV1ScanOn("2026-12-11")!.evaluated, 1);
    assert.equal(execV1ScanOn("2026-12-11")!.cycles, 1);
    assert.equal(execV1ScanOn("2026-12-10"), null);
  });

  it("survives the lab scan snapshot round trip and the stored-data check", () => {
    recordExecV1Scan("2026-12-10", at, { evaluated: 3, passed: 2, reasons: { GRADE_C: 1 } });
    const stored = JSON.parse(JSON.stringify({ ...labScanSnapshot(), at: "2026-12-10T05:01:00.000Z" }));
    const parsed = parseLabScanSnapshot(stored)!;
    assert.deepEqual(parsed.execV1?.reasons, { GRADE_C: 1 });
    assert.equal(parseLabScanSnapshot({ at: "2026-12-10T05:01:00.000Z", readiness: [], execV1: "junk" })?.execV1, null);
  });

  it("maps engine rejection text to stable codes", () => {
    assert.equal(execV1RejectionCode("Wide spread (3.1%)"), "SPREAD_WIDE");
    assert.equal(execV1RejectionCode("Invalid or missing bid/ask spread"), "NO_QUOTE");
    assert.equal(execV1RejectionCode("Delta 0.92 outside [0.1, 0.8]"), "DELTA_OUT_OF_RANGE");
    assert.equal(execV1RejectionCode("R:R 1.2 below 1.5"), "RR_BELOW_MIN");
    assert.equal(execV1RejectionCode("Low OI (40)"), "LIQUIDITY_LOW");
    assert.equal(execV1RejectionCode("0-DTE Afternoon Theta Guard: ..."), "ZERO_DTE_RULE");
    assert.equal(execV1RejectionCode("Something new"), "OTHER");
  });

  it("writes the one-line status for the readiness page", () => {
    assert.equal(
      execV1ScanText({ day: "2026-12-10", cycles: 2, evaluated: 9, passed: 1, reasons: { SPREAD_WIDE: 7, NO_QUOTE: 1 }, at: "x" }, at),
      "Exec-V1 scan today: 2 cycles · 9 candidates evaluated · 1 passed · 8 refused · top reasons: spread wide 7, no quote 1.",
    );
    assert.match(execV1ScanText(null, at), /no option collector cycle/);
  });
});
