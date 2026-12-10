// Strategy Lab scan diagnostics survive a restart: local .data copy and durable copy, with fakes (no network, no database).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DurableIo } from "../services/durableState.ts";
import { _resetLabScanPersistForTesting, hydrateLabScanSnapshot, LAB_SCAN_DURABLE, parseLabScanSnapshot, persistLabScanSnapshot } from "./scanSnapshot.ts";
import { lastLabBarReadiness, lastLabScan, labScanSnapshot, noteSpreadBlock, recordLabBarReadiness, recordLabScan, restoreLabScanSnapshot, spreadBlocksOn } from "./scanStatus.ts";

const row = { index: "NIFTY", timeframe: "5m", lane: "lab-options-runner", bars: 75, firstBar: "09:15", blocker: null, latest: null };

function fakeIo(initial: Record<string, unknown> = {}): DurableIo & { store: Record<string, unknown>; saves: number } {
  const io = {
    store: { ...initial },
    saves: 0,
    enabled: () => true,
    load: async (name: string) => ({ ok: true as const, value: io.store[name] ?? null }),
    save: async (name: string, value: unknown) => {
      io.saves++;
      io.store[name] = JSON.parse(JSON.stringify(value));
      return true;
    },
  };
  return io;
}
const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "lab-scan-")), "lab-scan-status.json");

describe("lab scan snapshot persistence", () => {
  it("writes the last scan locally and durably, and a fresh process restores it", async () => {
    _resetLabScanPersistForTesting();
    recordLabScan(new Date("2026-12-10T09:55:00.000Z"));
    recordLabBarReadiness([row]);
    noteSpreadBlock("2026-12-10");
    const file = tmpFile();
    const io = fakeIo();
    assert.deepEqual(await persistLabScanSnapshot({ nowMs: Date.parse("2026-12-10T09:56:00Z"), marketOpen: true, io, file }), { local: true, durable: true });
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).at, "2026-12-10T09:55:00.000Z");
    assert.equal((io.store[LAB_SCAN_DURABLE] as { readiness: unknown[] }).readiness.length, 1);
    // Unchanged scan: nothing rewritten.
    assert.deepEqual(await persistLabScanSnapshot({ nowMs: Date.parse("2026-12-10T09:57:00Z"), marketOpen: true, io, file }), { local: false, durable: false });

    // Simulated restart: only a stored snapshot newer than memory is restored, so roll memory back first.
    const stored = parseLabScanSnapshot(io.store[LAB_SCAN_DURABLE])!;
    assert.equal(restoreLabScanSnapshot({ ...stored, at: "2026-12-09T09:55:00.000Z" }), false, "older than memory: refused");
    fs.rmSync(file);
    const newer = { ...stored, at: "2026-12-10T09:59:00.000Z", readiness: [{ ...row, bars: 80 }] };
    assert.equal(await hydrateLabScanSnapshot(fakeIo({ [LAB_SCAN_DURABLE]: newer }), file), true);
    assert.equal(lastLabScan(), "2026-12-10T09:59:00.000Z");
    assert.equal(lastLabBarReadiness()[0]!.bars, 80);
    assert.equal(spreadBlocksOn("2026-12-10"), 1);
    assert.equal(spreadBlocksOn("2026-12-11"), 0);
  });

  it("durable copy is throttled to 5 minutes while open, and written at once after the close", async () => {
    _resetLabScanPersistForTesting();
    const file = tmpFile();
    const io = fakeIo();
    recordLabScan(new Date("2026-12-10T10:00:00.000Z"));
    await persistLabScanSnapshot({ nowMs: Date.parse("2026-12-10T10:00:30Z"), marketOpen: true, io, file });
    recordLabScan(new Date("2026-12-10T10:01:00.000Z"));
    const r = await persistLabScanSnapshot({ nowMs: Date.parse("2026-12-10T10:01:30Z"), marketOpen: true, io, file });
    assert.deepEqual(r, { local: true, durable: false });
    const closed = await persistLabScanSnapshot({ nowMs: Date.parse("2026-12-10T10:02:00Z"), marketOpen: false, io, file });
    assert.equal(closed.durable, true);
    assert.equal(io.saves, 2);
  });

  it("a local file wins when newer, and malformed stored data restores nothing", async () => {
    const file = tmpFile();
    const snap = { ...labScanSnapshot(), at: "2026-12-11T04:00:00.000Z" };
    fs.writeFileSync(file, JSON.stringify(snap));
    assert.equal(await hydrateLabScanSnapshot(fakeIo({ [LAB_SCAN_DURABLE]: { at: "not a date", readiness: [] } }), file), true);
    assert.equal(lastLabScan(), "2026-12-11T04:00:00.000Z");
    assert.equal(parseLabScanSnapshot({ at: "2026-12-12T04:00:00Z", readiness: [{ bars: 1 }] }), null);
    assert.equal(parseLabScanSnapshot(null), null);
    fs.writeFileSync(file, "{not json");
    assert.equal(await hydrateLabScanSnapshot(fakeIo(), file), false);
  });
});
