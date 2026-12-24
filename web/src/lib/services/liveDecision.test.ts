import { it } from "node:test";
import assert from "node:assert/strict";
import { usableScan } from "./liveDecision.ts";

it("a finished scan stands in for a slow one for 2 minutes, never longer", () => {
  const at = Date.parse("2026-12-24T11:00:00+05:30");
  const scan = { setups: [], scannedAt: new Date(at).toISOString() };
  assert.equal(usableScan(scan, at + 120_000), scan);
  assert.equal(usableScan(scan, at + 120_001), null);
  assert.equal(usableScan(undefined, at), null);
});
