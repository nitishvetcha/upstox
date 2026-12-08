// Saved picks: 15:15 IST intraday completion, intraday vs delivery costs, hold badges, header totals, archive/re-open,
// chart choice, and the lab options-runner ladder. Pure logic plus one temp file for the archive round-trip.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { computePositionPnl, holdBadge, holdTypeOf, pickTotals, type PositionPnlSummary } from "./savedPickDisplay.ts";
import { isSessionCompleted } from "./savedPickFilter.ts";
import { chartModeFor, pickLevels, pickMarkers } from "./savedPickChart.ts";
import { loadPicks, setPickArchived, type SavedPick } from "./savedPicks.ts";
import { stockCharges } from "./lab/stocks.ts";
import { roundTripDeliveryCharges } from "./stockV2/risk.ts";
import { createDayCache } from "./dayCache.ts";
import { LAB_RULES } from "./lab/profiles.ts";
import { runnerStop } from "./lab/runner.ts";
import type { PickLiveAnalysis } from "./savedPickAnalytics.ts";

// 2026-12-03 is IST +05:30. 10:00 IST = 04:30Z, 15:10 IST = 09:40Z, 15:15 IST = 09:45Z, 15:20 IST = 09:50Z.
const SAVED = "2026-12-03T04:30:00.000Z";
const T_1510 = new Date("2026-12-03T09:40:00.000Z");
const T_1515 = new Date("2026-12-03T09:45:00.000Z");
const T_1520 = new Date("2026-12-03T09:50:00.000Z");

const stock = (over: Partial<SavedPick> = {}): SavedPick => ({
  id: "p1",
  savedAt: SAVED,
  instrument: "RELIANCE",
  instrumentType: "STOCK",
  direction: "LONG",
  entry: 100,
  stopLoss: 95,
  targets: [110],
  quantity: 10,
  source: "LIVE",
  validation: "NOT_VALIDATED",
  note: "intraday",
  ...over,
});

test("NSE intraday picks complete at 15:15 IST, not 15:30", () => {
  assert.equal(isSessionCompleted(SAVED, T_1510), false, "15:10 IST: still open");
  assert.equal(isSessionCompleted(SAVED, T_1515), true, "15:15 IST: squared off");
  assert.equal(isSessionCompleted(SAVED, T_1520), true);
});

test("intraday stock picks are costed with the intraday schedule; swing holds keep delivery costs", () => {
  const analysis = { hasLivePrice: true, pnlPerUnit: 10, livePrice: 110 } as unknown as PickLiveAnalysis;
  const intraday = computePositionPnl(stock(), analysis, 10);
  assert.equal(intraday.totalGrossPnl, 100);
  assert.equal(intraday.estimatedDeliveryCosts, Math.round(stockCharges("LONG", 100, 110, 10) * 100) / 100);
  assert.equal(intraday.estimatedNetPnl, Math.round((100 - stockCharges("LONG", 100, 110, 10)) * 100) / 100);

  const delivery = roundTripDeliveryCharges("LONG", 100, 110, 10, false).total;
  assert.notEqual(Math.round(delivery * 100) / 100, intraday.estimatedDeliveryCosts, "the two schedules differ");

  const swing = computePositionPnl(stock({ note: "Swing-V1 Mode B (₹10k)" }), analysis, 10);
  assert.equal(swing.estimatedDeliveryCosts, Math.round(delivery * 100) / 100);
});

test("hold badges: intraday countdown, squared off, MCX, swing day, runner day", () => {
  const meta = { daysHeld: 7, maxHoldDays: 15 };
  assert.equal(holdBadge(stock(), T_1510, meta).text, "INTRADAY · closes 15:15 IST (5m)");
  assert.equal(holdBadge(stock(), T_1520, meta).text, "INTRADAY · squared off 15:15 IST");
  assert.equal(holdBadge(stock(), T_1520, meta).closed, true);

  const gold = stock({ instrument: "GOLDM DEC FUT", instrumentType: "OTHER", note: "" });
  assert.equal(holdTypeOf(gold), "MCX");
  assert.equal(holdBadge(gold, new Date("2026-12-03T17:30:00.000Z"), meta).text, "MCX · closes 23:30 IST (30m)");

  assert.equal(holdBadge(stock({ note: "Swing-V1 Mode B (₹10k)" }), T_1510, meta).text, "SWING · day 7 of 15");
  const runner = stock({ note: "Lab Options Runner", entryDate: "2026-12-01" });
  assert.equal(holdTypeOf(runner), "RUNNER");
  assert.match(holdBadge(runner, T_1510, meta).text, /^RUNNER · day \d+ of up to 3d$/);
});

test("header totals: ₹ sums, net where costed, and R = P&L / (|entry − SL| × qty)", () => {
  const rows = [
    { entry: 100, stopLoss: 95, qty: 10, pnl: { qty: 10, totalGrossPnl: 50, estimatedNetPnl: null, estimatedDeliveryCosts: null } as PositionPnlSummary },
    { entry: 100, stopLoss: 105, qty: 10, pnl: { qty: 10, totalGrossPnl: -20, estimatedNetPnl: -25, estimatedDeliveryCosts: 5 } as PositionPnlSummary },
    { entry: null, stopLoss: null, qty: 1, pnl: { qty: 1, totalGrossPnl: 7, estimatedNetPnl: null, estimatedDeliveryCosts: null } as PositionPnlSummary },
  ];
  const t = pickTotals(rows);
  assert.equal(t.gross, 37);
  assert.equal(t.net, -25);
  assert.equal(t.netPriced, 1);
  // Row 1: 50 / 50 = +1.0R. Row 2 uses its net −25 / 50 = −0.5R. Row 3 has no stop, so it adds no R.
  assert.equal(t.totalR, 0.5);
  assert.equal(t.rPriced, 2);
});

test("Archive and Re-open write archivedAt and clear it again", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "saved-picks-archive-"));
  const file = path.join(dir, "picks.json");
  fs.writeFileSync(file, JSON.stringify([stock({ id: "a" })]));
  const at = new Date("2026-12-03T05:00:00.000Z");

  assert.equal(setPickArchived(file, "a", true, at), true);
  assert.equal(loadPicks(file)[0]!.archivedAt, at.toISOString());

  assert.equal(setPickArchived(file, "a", false), true);
  assert.equal(loadPicks(file)[0]!.archivedAt, null);

  assert.equal(setPickArchived(file, "missing", true), false, "an unknown id is reported, not created");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("chart choice: intraday stock = 5m, swing/positional/runner stock = daily, option and MCX = none", () => {
  assert.equal(chartModeFor(stock()), "INTRADAY");
  assert.equal(chartModeFor(stock({ note: "Swing-V1 Mode B" })), "DAILY");
  assert.equal(chartModeFor(stock({ note: "Lab Options Runner" })), "DAILY");
  assert.equal(chartModeFor(stock({ instrumentType: "INDEX_OPTION", instrument: "NIFTY 25800 CE" })), "NONE");
  assert.equal(chartModeFor(stock({ instrument: "GOLDM DEC FUT", instrumentType: "OTHER" })), "NONE");
});

test("levels: Entry, Stop and T1 from the pick; a missing level is left off", () => {
  assert.deepEqual(pickLevels(stock()).map((l) => [l.title, l.price]), [["Entry", 100], ["Stop", 95], ["T1", 110]]);
  assert.deepEqual(pickLevels(stock({ targets: [], stopLoss: null })).map((l) => l.title), ["Entry"]);
});

test("daily markers sit on the 15:30 IST stamp of the entry date; intraday markers on the 5m bar", () => {
  const [daily] = pickMarkers({ savedAt: SAVED, entryDate: "2026-12-02", direction: "LONG" }, "DAILY");
  assert.equal(daily!.time, Math.floor(Date.parse("2026-12-02T15:30:00+05:30") / 1000));
  const [intra] = pickMarkers({ savedAt: "2026-12-03T04:32:40.000Z", direction: "SHORT" }, "INTRADAY");
  assert.equal(intra!.time, Math.floor(Date.parse("2026-12-03T10:00:00+05:30") / 1000), "10:02:40 IST snaps to the 10:00 bar");
  assert.equal(intra!.side, "SHORT");
});

test("day cache: hit on the same IST day, miss on the next, bounded", () => {
  const cache = createDayCache<number[]>(2);
  cache.set("RELIANCE", "2026-12-03", [1]);
  assert.deepEqual(cache.get("RELIANCE", "2026-12-03"), [1]);
  assert.equal(cache.get("RELIANCE", "2026-12-04"), null, "a new IST day refetches");
  cache.set("TCS", "2026-12-03", [2]);
  cache.set("INFY", "2026-12-03", [3]);
  assert.equal(cache.size(), 1, "the cache clears when it reaches its limit");
});

test("lab options runner: trail is 22% at +75% (lock 35%) and 15% at +150% (floor 2.0x)", () => {
  const rules = LAB_RULES["lab-options-runner"];
  assert.equal(rules.trailPct, 0.22, "the profile field matches the live stage-2 trail");
  // Entry 100, premium stop 30% = 1R. +1R (130): stop to entry. +2.5R (175): max(135, 0.78 × peak).
  assert.equal(runnerStop(100, 130, rules), 100);
  assert.equal(runnerStop(100, 176, rules), 137.28);
  // +5R (250): max(200 floor, 0.85 × peak). At peak 300: max(200, 255) = 255.
  assert.equal(runnerStop(100, 300, rules), 255);
  assert.equal(runnerStop(100, 250, rules), 212.5);
});
