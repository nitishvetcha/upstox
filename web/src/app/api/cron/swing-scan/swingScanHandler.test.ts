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

  it("EOD scan alerts the pick but never writes it to Saved Picks, on the first run or a re-run", async () => {
    const now = new Date("2026-11-30T10:10:00.000Z"); // 15:40 IST
    const scanResult = {
      status: "PICK" as const,
      scannedAt: now.toISOString(),
      signalDate: "2026-11-30",
      universeCount: 52,
      qualifiedCount: 3,
      pick: {
        symbol: "BEL",
        setupType: "BREAKOUT" as const,
        signalDate: "2026-11-30",
        referenceEntry: 300,
        qty: 33,
        capitalAllocated: 9900,
        score: 80,
        stopLoss: 286.5,
        stopPct: 4.5,
        target: 337.5,
        breakevenTrigger: 322.5,
        maxExitDate: "2026-12-21",
        rsVsNiftyPct: 1.2,
        volumeRatio: 1.5,
      },
    };
    const alerts: string[] = [];
    const req = new Request("http://localhost/api/cron/swing-scan", { method: "POST", headers: { "x-scheduler-token": "test-scheduler-token" } });
    const deps = (at: Date) => ({
      token: "test-scheduler-token",
      now: at,
      scanFn: async () => {
        saveTodaySwingScan(scanResult);
        return scanResult;
      },
      notifyFn: async (pick: { symbol: string }) => {
        alerts.push(pick.symbol);
        return { ok: true };
      },
    });
    const res1 = await handleSwingScan(req, deps(now));
    assert.equal(res1.status, 200);
    const json1 = await res1.json();
    assert.equal(json1.alertSent, true);
    assert.equal("savedPick" in json1, false, "the scan response carries no saved-pick record");

    const again = await handleSwingScan(req, deps(new Date("2026-11-30T10:15:00.000Z")));
    assert.equal((await again.json()).status, "ALREADY_RAN_TODAY", "a second run on the same IST date does not scan or alert");
    assert.deepEqual(alerts, ["BEL"], "one alert per IST date");
    assert.equal(loadPicks(picksFile).length, 0, "nothing is written to saved_picks");

    // GET /api/swing/today reports no saved pick for today's signal.
    const todayRes = await getTodaySwing();
    assert.equal(todayRes.status, 200);
    const todayJson = await todayRes.json();
    assert.equal(todayJson.savedPick ?? null, null);
  });
});
