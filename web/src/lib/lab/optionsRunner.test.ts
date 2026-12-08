// Options runner lab: afternoon entry gates, the overnight hold across 15:15 IST, the expiry-day 15:00 cutoff, the uncapped
// 20% peak trail, and the lab summary. Dates: Mon 7 Dec 2026, Tue 8 Dec, Wed 9 Dec, Thu 10 Dec are trading days.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { LAB_RULES, LAB_PROFILES, labRuleSummary } from "./profiles.ts";
import { runnerStop, runnerTimeExit, scanAfternoonRunner } from "./runner.ts";
import { intradayTimeExit } from "../paperEngine.ts";
import { collectLabOpportunities, type LabCollectDeps } from "./collector.ts";
import { PROFILE_FILTERS } from "./present.ts";
import { mockSnapshotTradeInputs as mockSnapshot } from "../testFixtures/mockSnapshotTradeInputs.ts";
import type { Candle, Snapshot } from "../types.ts";

const RUNNER = LAB_RULES["lab-options-runner"];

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

  it("exits at 15:15 IST on the third trading day after entry, not before", () => {
    // Trading days after Mon 7 Dec: Tue 8, Wed 9, Thu 10 = three.
    assert.equal(runnerTimeExit(entry, expiry, ist("2026-12-10", "15:14"), RUNNER.runner!), null);
    assert.equal(runnerTimeExit(entry, expiry, ist("2026-12-10", "15:15"), RUNNER.runner!), "TIME_EXIT_3D");
  });

  it("closes on expiry day at the 15:00 IST cutoff", () => {
    const expiryDay = "2026-12-08";
    assert.equal(runnerTimeExit(entry, expiryDay, ist("2026-12-08", "14:59"), RUNNER.runner!), null);
    assert.equal(runnerTimeExit(entry, expiryDay, ist("2026-12-08", "15:00"), RUNNER.runner!), "TIME_EXIT_EXPIRY");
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
    assert.ok(runner.length > 0 || result.blocked.some((b) => b.includes("lab-options-runner")), "the runner reaches the normal plan path");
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

describe("lab presentation", () => {
  it("lists the runner as its own profile and filter, with its overnight rules", () => {
    assert.ok((LAB_PROFILES as readonly string[]).includes("lab-options-runner"));
    assert.ok(PROFILE_FILTERS.some((f) => f.value === "lab-options-runner" && f.label === "Option Runner Lab"));
    const summary = labRuleSummary("lab-options-runner");
    assert.match(summary, /no fixed T1/);
    assert.match(summary, /overnight to expiry \(15:00\) or 3 trading days/);
    assert.doesNotMatch(summary, /time exit/, "the runner has no intraday time exit");
  });
});
