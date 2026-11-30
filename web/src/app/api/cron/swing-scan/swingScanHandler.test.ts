import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "swing-scan-save-"));
const picksFile = path.join(tmpDir, "picks.json");
const swingFile = path.join(tmpDir, "swing-today.json");
process.env.SAVED_PICKS_FILE = picksFile;
process.env.SWING_TODAY_PATH = swingFile;

const { handleSwingScan } = await import("./swingScanHandler.ts");
const { GET: getTodaySwing } = await import("../../swing/today/route.ts");
const { saveTodaySwingScan } = await import("../../../../lib/stockV2/swingLiveScanner.ts");
const { loadPicks } = await import("../../../../lib/savedPicks.ts");

describe("Swing-V1 ₹10k Saved Picks Integration", () => {
  beforeEach(() => {
    try { fs.unlinkSync(picksFile); } catch {}
    try { fs.unlinkSync(swingFile); } catch {}
  });

  it("auto-saves qualifying ₹10k swing pick with savedAt and avoids duplicates on re-run", async () => {
    const now = new Date("2026-11-30T10:10:00.000Z"); // 15:40 IST
    const scanResult = {
      status: "PICK" as const,
      scannedAt: now.toISOString(),
      signalDate: "2026-11-30",
      universeCount: 52,
      qualifiedCount: 1,
      pick: {
        symbol: "BEL",
        setupType: "BREAKOUT" as const,
        signalDate: "2026-11-30",
        referenceEntry: 310,
        qty: 32,
        capitalAllocated: 9920,
        stopLoss: 298,
        stopPct: 3.87,
        target: 340,
        breakevenTrigger: 328,
        maxExitDate: "2026-12-21",
        rsVsNiftyPct: 5.4,
        volumeRatio: 1.8,
        score: 4.1,
      },
    };

    const req = new Request("http://localhost/api/cron/swing-scan", {
      method: "POST",
      headers: { "x-scheduler-token": "test-scheduler-token" },
    });

    const res1 = await handleSwingScan(req, {
      token: "test-scheduler-token",
      now,
      scanFn: async () => {
        saveTodaySwingScan(scanResult);
        return scanResult;
      },
      notifyFn: async () => ({ ok: true }),
    });
    assert.equal(res1.status, 200);
    const json1 = await res1.json();
    assert.ok(json1.savedPick);
    assert.equal(json1.savedPick.alreadySaved, false);
    assert.equal(json1.savedPick.savedAt, now.toISOString());

    const stored = loadPicks(picksFile);
    assert.equal(stored.length, 1);
    assert.equal(stored[0].instrument, "BEL");
    assert.equal(stored[0].savedAt, now.toISOString());

    // Re-running on same day does not create a duplicate
    const res2 = await handleSwingScan(req, {
      token: "test-scheduler-token",
      now: new Date("2026-11-30T10:15:00.000Z"),
      scanFn: async () => scanResult,
      notifyFn: async () => ({ ok: true }),
    });
    const json2 = await res2.json();
    assert.equal(json2.savedPick.alreadySaved, true);
    assert.equal(loadPicks(picksFile).length, 1);

    // GET /api/swing/today surfaces the savedPick metadata and savedAt time
    const todayRes = await getTodaySwing();
    assert.equal(todayRes.status, 200);
    const todayJson = await todayRes.json();
    assert.equal(todayJson.savedPick?.id, stored[0].id);
    assert.equal(todayJson.savedPick?.savedAt, now.toISOString());
    assert.match(todayJson.savedPick?.statusLabel ?? "", /NOT VALIDATED/);
  });
});
