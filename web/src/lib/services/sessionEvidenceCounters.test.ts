// The two session-audit counters added for Monday's live session: skippedUnverified (cycles that made no Upstox
// call because the credential did not verify) and rejectedMissingTradeTime (contracts rejected only because
// Upstox omitted lastTradeTime while depth was fresh).
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "session-evidence-counters-"));
let prev: string | undefined;

before(() => {
  prev = process.env.SESSION_EVIDENCE_DIR;
  process.env.SESSION_EVIDENCE_DIR = dir;
});
after(() => {
  if (prev === undefined) delete process.env.SESSION_EVIDENCE_DIR;
  else process.env.SESSION_EVIDENCE_DIR = prev;
  fs.rmSync(dir, { recursive: true, force: true });
});

const { recordCollectionCycle, recordMonitoringCycle, getSessionRecord, getISTDateString } =
  await import("./sessionEvidenceStore.ts");

const cycle = (over: Record<string, unknown> = {}) => ({
  market: "OPEN", source: "LIVE", generated: 0, accepted: 0, created: 0, duplicates: 0, rejected: 0,
  niftyCount: 0, bankNiftyCount: 0, stockCount: 0, errors: [], ...over,
});

const now = new Date("2026-12-14T05:00:00.000Z"); // 10:30 IST, a Monday
const day = getISTDateString(now);

describe("session audit counters", () => {
  it("accumulates skippedUnverified across cycles instead of repeating API errors", () => {
    recordCollectionCycle(cycle({ skippedUnverified: 1, reason: "AUTH_UNVERIFIED" }), "UNVERIFIED", now);
    recordCollectionCycle(cycle({ skippedUnverified: 1, reason: "AUTH_UNVERIFIED" }), "UNVERIFIED", now);
    const r = getSessionRecord(day)!;
    assert.equal(r.skippedUnverified, 2);
    assert.equal(r.collectionCycles, 2);
    assert.deepEqual(r.sessionErrors, [], "a skipped cycle logs no per-call API errors");
  });

  it("accumulates rejectedMissingTradeTime and leaves it at zero when nothing was rejected for that reason", () => {
    const before = getSessionRecord(day)!.rejectedMissingTradeTime;
    recordCollectionCycle(cycle({ rejected: 3, rejectedMissingTradeTime: 2 }), "CONNECTED", now);
    assert.equal(getSessionRecord(day)!.rejectedMissingTradeTime, before + 2);
    recordCollectionCycle(cycle({ rejected: 1 }), "CONNECTED", now);
    assert.equal(getSessionRecord(day)!.rejectedMissingTradeTime, before + 2, "an absent counter adds nothing");
  });

  it("carries both counters through a monitoring cycle, which does not own them", () => {
    const b = getSessionRecord(day)!;
    recordMonitoringCycle({ checked: 0, updated: 0, closed: 0, errors: [] } as never, "CONNECTED", now);
    const r = getSessionRecord(day)!;
    assert.equal(r.skippedUnverified, b.skippedUnverified);
    assert.equal(r.rejectedMissingTradeTime, b.rejectedMissingTradeTime);
  });
});
