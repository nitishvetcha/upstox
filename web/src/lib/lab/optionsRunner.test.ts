// Options runner lab: afternoon entry gates, the overnight hold across 15:15 IST, the expiry-day 14:30 cutoff, the uncapped
// 20% peak trail, and the lab summary. Dates: Mon 7 Dec 2026, Tue 8 Dec, Wed 9 Dec, Thu 10 Dec are trading days.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { LAB_RULES, LAB_PROFILES, labRuleSummary } from "./profiles.ts";
import { emptyRunnerGates, runnerExpiryGate, runnerGapExit, runnerStop, runnerTimeExit, scanAfternoonRunner as scanRunnerWithDaily } from "./runner.ts";
import { intradayTimeExit } from "../paperEngine.ts";
import { collectLabOpportunities, type LabCollectDeps } from "./collector.ts";
import { PROFILE_FILTERS } from "./present.ts";
import { mockSnapshotTradeInputs as mockSnapshot } from "../testFixtures/mockSnapshotTradeInputs.ts";
import type { Candle, Snapshot } from "../types.ts";

const RUNNER = LAB_RULES["lab-options-runner"];
// Permissive prior-session context: the daily gates pass, so the intraday-rule tests below run without them.
const PERMISSIVE_DAILY = { priorHigh: 0, priorLow: 1e9, atr14: 0.01 };
const scanAfternoonRunner = (tape: Candle[], rules: typeof RUNNER) => scanRunnerWithDaily(tape, rules, PERMISSIVE_DAILY);

// IST wall clock to an ISO instant, e.g. ist("2026-12-07", "13:45").
const ist = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00+05:30`);
const istMinutesOf = (d: Date) => { const m = (d.getTime() + 330 * 60_000) % (24 * 3600_000); return Math.floor(m / 60_000); };

// A rising tape that alternates +0.6 and -0.3: RSI settles near 67, the 9/21 EMAs run up, and the last bar (an up bar on
// double volume) closes above every bar before it. `count` must be odd so the last bar is an up bar.
function runnerTape(startIst: string, count: number): Candle[] {
  const start = Date.parse(`${startIst}+05:30`);
  const out: Candle[] = [];
  let close = 100;
  for (let i = 0; i < count; i++) {
    const open = close;
    close = close + (i % 2 === 0 ? 0.6 : -0.3);
    out.push({
      timestamp: new Date(start + i * 5 * 60_000).toISOString(),
      open, high: Math.max(open, close) + 0.1, low: Math.min(open, close) - 0.1, close,
      volume: i === count - 1 ? 200 : 100,
    });
  }
  return out;
}

describe("runner stop: three stages, no upper target", () => {
  const entry = 100;

  it("stays on the initial stop below +30%, moves to entry at +30%", () => {
    assert.equal(runnerStop(entry, 129.9, RUNNER), null, "below +1R the stop is the initial 70");
    assert.equal(runnerStop(entry, 130, RUNNER), 100, "+1R: the stop moves to entry");
    assert.equal(runnerStop(entry, 174.9, RUNNER), 100, "between 1R and 2.5R it stays at entry");
  });

  it("stage 2 at +75%: locks +35% and trails 22% below the peak", () => {
    assert.equal(runnerStop(entry, 175, RUNNER), 136.5, "175 x 0.78 = 136.5, above the 135 lock");
    assert.equal(runnerStop(entry, 200, RUNNER), 156, "200 x 0.78");
    assert.equal(runnerStop(entry, 249.9, RUNNER), 194.92, "still stage 2 just below +150%");
    assert.equal(runnerStop(entry, 175, { ...RUNNER, runner: { ...RUNNER.runner!, stage2TrailPct: 0.5 } }), 135, "the lock binds when the trail is wide");
  });

  it("stage 3 at +150%: floor entry x 2.0, trail 15% below the peak, no ceiling", () => {
    assert.equal(runnerStop(entry, 250, RUNNER), 212.5, "250 x 0.85 = 212.5, above the 200 floor");
    assert.equal(runnerStop(entry, 300, RUNNER), 255, "the trail keeps rising with the peak");
    assert.equal(runnerStop(entry, 250, { ...RUNNER, runner: { ...RUNNER.runner!, stage3TrailPct: 0.9 } }), 200, "the floor binds when the trail is wide");
  });
});

describe("overnight exit", () => {
  // Entered Monday 13:45 IST, on a contract that expires Tuesday 15 Dec, a week after the entry day.
  const entry = ist("2026-12-07", "13:45");
  const expiry = "2026-12-15";

  it("is held overnight: no exit at 15:15 IST on the entry day or the next morning", () => {
    assert.equal(runnerTimeExit(entry, expiry, ist("2026-12-07", "15:20"), RUNNER.runner!), null);
    assert.equal(runnerTimeExit(entry, expiry, ist("2026-12-08", "09:20"), RUNNER.runner!), null);
  });

  it("exits at 15:15 IST on the second trading day after entry, not before", () => {
    // Trading days after Mon 7 Dec: Tue 8, Wed 9 = two (the 2-day cap).
    assert.equal(runnerTimeExit(entry, expiry, ist("2026-12-09", "15:14"), RUNNER.runner!), null);
    assert.equal(runnerTimeExit(entry, expiry, ist("2026-12-09", "15:15"), RUNNER.runner!), "TIME_EXIT_3D");
  });

  it("does not apply the day cap while the stop trails above entry", () => {
    assert.equal(runnerTimeExit(entry, expiry, ist("2026-12-10", "15:20"), RUNNER.runner!, true), null);
  });

  it("closes on expiry day at the 14:30 IST cutoff", () => {
    const expiryDay = "2026-12-08";
    assert.equal(runnerTimeExit(entry, expiryDay, ist("2026-12-08", "14:29"), RUNNER.runner!), null);
    assert.equal(runnerTimeExit(entry, expiryDay, ist("2026-12-08", "14:30"), RUNNER.runner!), "TIME_EXIT_EXPIRY");
  });

  it("leaves a trade past expiry to settlement", () => {
    assert.equal(runnerTimeExit(entry, "2026-12-08", ist("2026-12-09", "10:00"), RUNNER.runner!), null);
  });

  it("the paper engine's intraday square-off does not close a runner at 15:15", () => {
    const trade = { index: "nifty", entryTimestamp: entry.toISOString(), strategyProfile: "lab-options-runner" as const, expiry };
    assert.equal(intradayTimeExit(trade, ist("2026-12-07", "15:20")), null, "no EOD_SQUARE_OFF for the runner");
  });
});

describe("afternoon entry", () => {
  it("fires a LONG trend continuation between 13:30 and 15:10 IST, with a structural stop under the entry", () => {
    const tape = runnerTape("2026-12-07T13:30:00", 19); // 13:30 to 15:00 by the clock, all inside the window
    const signals = scanAfternoonRunner(tape, RUNNER);
    assert.ok(signals.length >= 1, "a continuation fires");
    const long = signals.find((s) => s.direction === "LONG");
    assert.ok(long, "the first qualifying move is a LONG");
    assert.equal(long!.kind, "AFTERNOON_BREAK");
    assert.equal(long!.patternName, "AFTERNOON_TREND_5M");
    assert.ok(long!.stop < long!.entry, "the stop sits under the entry");
    assert.equal(signals.filter((s) => s.direction === "LONG").length, 1, "one long per session");
  });

  it("never fires at or after 15:10 IST", () => {
    // 13:30 to 15:15 by the clock: every bar that reaches 15:10 or later must be ignored.
    const tape = runnerTape("2026-12-07T13:30:00", 37);
    const times = scanAfternoonRunner(tape, RUNNER).map((s) => Date.parse(s.signalTime));
    const cutoff = ist("2026-12-07", "15:10").getTime();
    assert.ok(times.every((t) => t < cutoff), "no signal at or after 15:10");
  });

  it("needs a session range before it fires: a tape that starts after 13:30 and has no range yields nothing", () => {
    // Starting at 15:00 leaves too few afternoon bars to define a consolidation range before 15:10.
    const tape = runnerTape("2026-12-07T15:00:00", 3);
    assert.deepEqual(scanAfternoonRunner(tape, RUNNER), []);
  });
});

describe("strong-close filter", () => {
  it("fires a LONG only when the break closes in the top quarter of the day's range", () => {
    const tape = runnerTape("2026-12-07T13:30:00", 19); // the last bar lands at 15:00, inside the entry window
    assert.ok(scanAfternoonRunner(tape, RUNNER).some((s) => s.direction === "LONG"), "the unmodified tape fires");
    // Same break, but the bar's high is far above its close: the close sits mid-range, so it must not fire.
    const last = tape[tape.length - 1]!;
    const faded = [...tape.slice(0, -1), { ...last, high: last.close + 200 }];
    assert.equal(scanAfternoonRunner(faded, RUNNER).filter((s) => s.direction === "LONG").length, 0, "a mid-range close does not qualify");
    // Each rejected breakout bar is counted once, at the first gate it failed; the inflated high also moves VWAP.
    const gates = emptyRunnerGates();
    scanRunnerWithDaily(faded, RUNNER, PERMISSIVE_DAILY, gates);
    assert.ok(Object.values(gates).reduce((a, b) => a + b, 0) > 0, "rejected breakout bars are counted");
  });
});

describe("daily gates: prior 3-session breakout, daily ATR range, 15m trend", () => {
  const tape = runnerTape("2026-12-07T13:30:00", 19); // a LONG fires on this tape with the permissive context

  it("fires nothing without daily context", () => {
    assert.deepEqual(scanRunnerWithDaily(tape, RUNNER, null), []);
  });

  it("blocks a LONG whose close does not clear the prior 3 sessions' high", () => {
    assert.ok(scanRunnerWithDaily(tape, RUNNER, PERMISSIVE_DAILY).some((s) => s.direction === "LONG"), "control: the tape fires");
    assert.equal(scanRunnerWithDaily(tape, RUNNER, { priorHigh: 1000, priorLow: 0, atr14: 0.01 }).filter((s) => s.direction === "LONG").length, 0);
  });

  it("blocks when today's range is under 1.1x the daily ATR(14)", () => {
    // A daily ATR of 1000 needs a 1,100-point day range, which no tape here reaches.
    assert.equal(scanRunnerWithDaily(tape, RUNNER, { priorHigh: 0, priorLow: 1e9, atr14: 1000 }).length, 0);
  });
});

describe("expiry-day roll at entry", () => {
  // A LONG runner signal on expiry day (2026-12-08) after 14:30 IST, clocked just after its own signal bar.
  function expiryDayRun(nextExpirySnapshot?: (index: string, current: string, now: Date) => Snapshot | null) {
    const tape = runnerTape("2026-12-08T13:30:00", 19);
    const signal = scanAfternoonRunner(tape, RUNNER).find((s) => s.direction === "LONG")!;
    const now = new Date(Date.parse(signal.signalTime) + 6 * 60_000);
    assert.ok(istMinutesOf(now) >= 14 * 60 + 30, `the signal falls after the 14:30 cutoff, got ${istMinutesOf(now)}`);
    const snap = { ...mockSnapshot("nifty", now), expiry: "2026-12-08" } as unknown as Snapshot;
    const saved: { expiry: string | null | undefined; strategyProfile: string | undefined }[] = [];
    const requested: string[] = [];
    const deps: LabCollectDeps = {
      now: () => now,
      candles: async () => tape,
      snapshot: async () => snap,
      provenanceOk: () => true,
      dailyContext: () => PERMISSIVE_DAILY,
      nextExpirySnapshot: async (index, current) => { requested.push(`${index}:${current}`); return nextExpirySnapshot?.(index, current, now) ?? null; },
      existing: () => [],
      save: (o) => { saved.push({ expiry: o.expiry, strategyProfile: o.strategyProfile }); },
    };
    return collectLabOpportunities(deps).then((result) => ({ result, saved, requested }));
  }

  it("trades the next expiry for a runner after 14:30 IST on expiry day, instead of refusing it", async () => {
    const { result, saved, requested } = await expiryDayRun((index, current, now) => {
      assert.equal(current, "2026-12-08");
      return { ...mockSnapshot(index as "nifty", now), expiry: "2026-12-15" } as unknown as Snapshot;
    });
    assert.ok(requested.includes("nifty:2026-12-08"), `the next expiry is requested for the expiry being rolled: ${requested.join(",")}`);
    assert.equal(new Set(requested).size, requested.length, "each index requests its next expiry at most once per cycle");
    assert.ok(!result.blocked.some((b) => b.includes("14:30")), `no 14:30 refusal: ${result.blocked.join(" | ")}`);
    const runner = saved.filter((o) => o.strategyProfile === "lab-options-runner");
    // The rolled contract is planned and recorded: not blocked as an expiry-day entry on the contract it rolled away from.
    assert.ok(runner.length > 0, `a runner opportunity is recorded on the next expiry; blocked: ${result.blocked.join(" | ")}`);
    assert.ok(runner.every((o) => o.expiry === "2026-12-15"), `runner expiry rolled to 2026-12-15: ${JSON.stringify(runner)}`);
  });

  it("blocks with a clear reason when no next-expiry chain is listed", async () => {
    const { result, saved } = await expiryDayRun(undefined);
    assert.ok(
      result.blocked.some((b) => b.includes("lab-options-runner") && b.includes("no next-expiry chain")),
      `blocked when no next expiry: ${result.blocked.join(" | ")}`,
    );
    assert.equal(saved.filter((o) => o.strategyProfile === "lab-options-runner").length, 0);
  });
});

describe("expiry distance gate: monthly-only underlyings need RVOL >= 1.8x beyond 5 trading days", () => {
  it("passes within 5 trading days whatever the volume; beyond, needs RVOL of at least 1.8x and fails closed without volume", () => {
    assert.equal(runnerExpiryGate(5, null), null, "5 trading days out: standard rules");
    assert.match(runnerExpiryGate(6, null) ?? "", /volume unavailable/);
    assert.match(runnerExpiryGate(6, 1.79) ?? "", /got 1\.79x/);
    assert.equal(runnerExpiryGate(6, 1.8), null, "exactly 1.8x passes");
  });

  // A LONG BANKNIFTY runner break on Tue 8 Dec 2026, clocked just after its signal bar, against a chain expiring `expiry`.
  async function bankniftyRun(expiry: string, withVolume: boolean) {
    const raw = runnerTape("2026-12-08T13:30:00", 19); // last bar on 2x volume: RVOL 2.0
    const tape = withVolume ? raw : raw.map((c) => ({ ...c, volume: null }));
    const signal = scanAfternoonRunner(tape, RUNNER).find((s) => s.direction === "LONG")!;
    const now = new Date(Date.parse(signal.signalTime) + 6 * 60_000);
    const snap = { ...mockSnapshot("banknifty", now), expiry } as unknown as Snapshot;
    const saved: string[] = [];
    const deps: LabCollectDeps = {
      now: () => now,
      candles: async (index) => (index === "banknifty" ? tape : []),
      snapshot: async () => snap,
      provenanceOk: () => true,
      dailyContext: () => PERMISSIVE_DAILY,
      existing: () => [],
      save: (o) => { if (o.strategyProfile === "lab-options-runner") saved.push(o.underlying); },
    };
    const result = await collectLabOpportunities(deps);
    const gated = result.blocked.filter((b) => b.includes("lab-options-runner") && b.includes("needs RVOL"));
    const reachedPlan = saved.includes("BANKNIFTY") || result.blocked.some((b) => b.startsWith("banknifty lab-options-runner") && !b.includes("needs RVOL"));
    return { gated, reachedPlan, saved };
  }

  it("scans BANKNIFTY: a break 14 trading days before the 29 Dec monthly expiry passes on RVOL 2.0x", async () => {
    const { gated, reachedPlan } = await bankniftyRun("2026-12-29", true);
    assert.equal(gated.length, 0, gated.join(" | "));
    assert.ok(reachedPlan, "the BANKNIFTY runner signal reaches the plan path");
  });

  it("refuses the same far-dated break when the bars carry no volume", async () => {
    const { gated, saved } = await bankniftyRun("2026-12-29", false);
    assert.equal(gated.length, 1);
    assert.match(gated[0]!, /14 trading days out: needs RVOL >= 1\.8x, volume unavailable/);
    assert.equal(saved.length, 0);
  });

  it("applies the standard rules within 5 trading days of expiry, with or without volume", async () => {
    const { gated, reachedPlan } = await bankniftyRun("2026-12-10", false);
    assert.equal(gated.length, 0, gated.join(" | "));
    assert.ok(reachedPlan);
  });
});

describe("lab presentation", () => {
  it("lists the runner as its own profile and filter, with its overnight rules", () => {
    assert.ok((LAB_PROFILES as readonly string[]).includes("lab-options-runner"));
    assert.ok(PROFILE_FILTERS.some((f) => f.value === "lab-options-runner" && f.label === "Option Runner Lab"));
    const summary = labRuleSummary("lab-options-runner");
    assert.match(summary, /no fixed T1/);
    assert.match(summary, /overnight to expiry \(14:30\) or 2 trading days/);
    assert.match(summary, /gap exit: day 2\+ open 1x ATR against/);
    assert.doesNotMatch(summary, /time exit/, "the runner has no intraday time exit");
  });
});

describe("overnight gap exit", () => {
  // Long entered Mon 7 Dec; prevClose 100, ATR 2 (so 1x ATR = a 2-point adverse gap).
  const pos = { direction: "LONG" as const, entryDay: "2026-12-07", atr: 2, prevClose: 100 };
  it("exits on Day 2+ when the 09:15 snapshot opens 1x ATR against the position", () => {
    assert.equal(runnerGapExit({ ...pos, spot: 97.9 }, ist("2026-12-08", "09:16"), RUNNER.runner!), true);
    assert.equal(runnerGapExit({ ...pos, spot: 98 }, ist("2026-12-08", "09:16"), RUNNER.runner!), true, "exactly 1x ATR counts");
  });
  it("holds on a smaller adverse gap, a favourable gap, or the entry day", () => {
    assert.equal(runnerGapExit({ ...pos, spot: 98.5 }, ist("2026-12-08", "09:16"), RUNNER.runner!), false);
    assert.equal(runnerGapExit({ ...pos, spot: 103 }, ist("2026-12-08", "09:16"), RUNNER.runner!), false);
    assert.equal(runnerGapExit({ ...pos, spot: 97 }, ist("2026-12-07", "09:16"), RUNNER.runner!), false);
  });
  it("only looks inside the 09:15–09:20 window, and for a SHORT the gap is up", () => {
    assert.equal(runnerGapExit({ ...pos, spot: 97 }, ist("2026-12-08", "09:25"), RUNNER.runner!), false);
    assert.equal(runnerGapExit({ ...pos, direction: "SHORT", spot: 103 }, ist("2026-12-08", "09:16"), RUNNER.runner!), true);
  });
  it("is skipped without an ATR or a previous close", () => {
    assert.equal(runnerGapExit({ ...pos, atr: 0, spot: 90 }, ist("2026-12-08", "09:16"), RUNNER.runner!), false);
    assert.equal(runnerGapExit({ ...pos, prevClose: null, spot: 90 }, ist("2026-12-08", "09:16"), RUNNER.runner!), false);
  });
});
