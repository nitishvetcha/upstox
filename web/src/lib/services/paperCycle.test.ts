import assert from "node:assert/strict";
import { test } from "node:test";
import { _resetPaperCycleForTesting, countIntradayOpen, runPaperCycle, type PaperCycleDeps } from "./paperCycle.ts";
import { SWING_PAPER_STRATEGY_KEY } from "./swingPaperEodRunner.ts";
import type { PaperTrade } from "../paperTypes.ts";
import type { PaperValidationPersistenceResult } from "./paperValidationPersistence.ts";

// Fixed instant: Thursday 16:00 IST. An active window after the session, so the swing stage is skipped.
const NOW = new Date("2026-12-03T10:30:00.000Z");

const restored = (): PaperValidationPersistenceResult => ({ enabled: true, status: "RESTORED", restoredTrades: 0, restoredOpportunities: 0 });
const failedRestore = (reason: string): PaperValidationPersistenceResult => ({
  enabled: true,
  status: "FAILED",
  restoredTrades: 0,
  restoredOpportunities: 0,
  reason,
});

// Every dependency records its call, so a test can assert which stages ran and in what order.
function makeDeps(overrides: Partial<PaperCycleDeps> = {}) {
  const calls: string[] = [];
  const deps: PaperCycleDeps = {
    restore: async () => {
      calls.push("restore");
      return restored();
    },
    openPositions: () => 0,
    collect: async () => {
      calls.push("collect");
      return Response.json({ createdOpenableOpportunityIds: [] });
    },
    monitor: async () => {
      calls.push("monitor");
      return Response.json({ evaluated: 0 });
    },
    open: async (id) => {
      calls.push(`open:${id}`);
    },
    evaluateOptions: async () => {
      calls.push("evaluate");
      return { evaluated: 0, errors: [] };
    },
    sweepDeadlines: () => {
      calls.push("sweep");
      return { closed: 0, errors: [] };
    },
    evaluateSwing: async () => {
      calls.push("swingEvaluate");
    },
    swingEod: async () => {
      calls.push("swingEod");
      return { status: "COMPLETED" };
    },
    syncLinked: () => {
      calls.push("sync");
      return 0;
    },
    reconcileOptions: () => {
      calls.push("reconcile");
      return 0;
    },
    checkpoint: async () => {
      calls.push("checkpoint");
      return true;
    },
    persistenceIssue: () => null,
    record: async (_id, status) => {
      calls.push(`record:${status}`);
    },
    ...overrides,
  };
  return { deps, calls };
}

test("a failing lab stage is recorded and never stops exec-v1 opening", async () => {
  const { deps, calls } = makeDeps({
    collect: async () => {
      calls.push("collect");
      return Response.json({ createdOpenableOpportunityIds: ["exec-1"] });
    },
    labCollect: async () => {
      calls.push("labCollect");
      throw new Error("provider down");
    },
  });
  const outcome = await runPaperCycle(NOW, deps);
  assert.equal(outcome.kind, "DONE");
  assert.ok(calls.includes("open:exec-1"));
  assert.equal(outcome.kind === "DONE" ? outcome.status : null, "PARTIAL");
});

test("lab opportunities open in the same stage as exec-v1 opportunities with separate counts", async () => {
  const { deps, calls } = makeDeps({
    collect: async () => Response.json({ createdOpenableOpportunityIds: ["exec-1"] }),
    labCollect: async () => ({ created: ["lab-1", "lab-2"], errors: [] }),
    open: async (id) => {
      calls.push(`open:${id}`);
      if (id === "lab-2") throw new Error("lab open failed");
    },
  });
  const outcome = await runPaperCycle(NOW, deps);
  assert.ok(calls.includes("open:exec-1") && calls.includes("open:lab-1") && calls.includes("open:lab-2"));
  assert.equal(outcome.kind, "DONE");
  if (outcome.kind !== "DONE") return;
  const openStage = (outcome.body.stages as Record<string, { detail?: { attempted: number; failed: string[]; labAttempted: number; labFailed: string[] } }>).open;
  assert.equal(openStage?.detail?.attempted, 1);
  assert.deepEqual(openStage?.detail?.failed, []);
  assert.equal(openStage?.detail?.labAttempted, 2);
  assert.deepEqual(openStage?.detail?.labFailed, ["lab-2"]);
});

test("a failed restore blocks every mutating stage and the checkpoint", async () => {
  const { deps, calls } = makeDeps({
    restore: async () => {
      calls.push("restore");
      return failedRestore("connection refused");
    },
  });
  const outcome = await runPaperCycle(NOW, deps);
  assert.equal(outcome.kind, "BLOCKED");
  assert.deepEqual(calls, ["restore", "record:ERROR"]);
});

test("sync and reconcile still run, and the checkpoint follows them, when an earlier stage throws", async () => {
  const { deps, calls } = makeDeps({
    collect: async () => {
      calls.push("collect");
      throw new Error("collector unavailable");
    },
  });
  const outcome = await runPaperCycle(NOW, deps);
  assert.equal(outcome.kind, "DONE");
  if (outcome.kind !== "DONE") return;
  assert.equal(outcome.status, "PARTIAL");
  assert.deepEqual(outcome.body.failedStages, ["collect"]);
  assert.deepEqual(
    calls.filter((c) => ["sweep", "sync", "reconcile", "checkpoint"].includes(c)),
    ["sweep", "sync", "reconcile", "checkpoint"],
  );
  assert.equal(calls.some((c) => c.startsWith("open:")), false);
});

test("a sweep that throws still lets sync and reconcile run before the checkpoint", async () => {
  const { deps, calls } = makeDeps({
    sweepDeadlines: () => {
      throw new Error("ledger read failed");
    },
  });
  const outcome = await runPaperCycle(NOW, deps);
  assert.equal(outcome.kind, "DONE");
  assert.deepEqual(
    calls.filter((c) => ["evaluate", "sync", "reconcile", "checkpoint"].includes(c)),
    ["evaluate", "sync", "reconcile", "checkpoint"],
  );
});

test("one failing open does not stop the other opportunities from opening", async () => {
  const { deps, calls } = makeDeps({
    collect: async () => {
      calls.push("collect");
      return Response.json({ createdOpenableOpportunityIds: ["a", "b"] });
    },
    open: async (id) => {
      calls.push(`open:${id}`);
      if (id === "a") throw new Error("market data timeout");
    },
  });
  const outcome = await runPaperCycle(NOW, deps);
  assert.equal(outcome.kind, "DONE");
  assert.ok(calls.includes("open:a") && calls.includes("open:b"));
  if (outcome.kind === "DONE") assert.deepEqual(outcome.body.failedStages, ["open"]);
});

test("a cycle whose cloud checkpoint skips unchanged state still reports DONE and skippedUnchanged detail", async () => {
  const { deps } = makeDeps({ checkpoint: async () => ({ ok: true, skippedUnchanged: true, prunedOpportunities: 4 }) });
  const outcome = await runPaperCycle(NOW, deps);
  assert.equal(outcome.kind, "DONE");
  if (outcome.kind !== "DONE") return;
  const cp = (outcome.body.stages as Record<string, { ok: boolean; detail?: { skippedUnchanged?: boolean; prunedOpportunities?: number } }>).checkpoint;
  assert.equal(cp?.ok, true);
  assert.equal(cp?.detail?.skippedUnchanged, true);
  assert.equal(cp?.detail?.prunedOpportunities, 4);
});

test("a cycle whose cloud checkpoint fails is reported as CHECKPOINT_FAILED", async () => {
  const { deps, calls } = makeDeps({ checkpoint: async () => false, persistenceIssue: () => "CONNECTION_FAILED" });
  const outcome = await runPaperCycle(NOW, deps);
  assert.equal(outcome.kind, "CHECKPOINT_FAILED");
  assert.equal(calls.at(-1), "record:ERROR");
});

test("a cycle started while another is running is refused with CONFLICT", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { deps } = makeDeps({
    restore: async () => {
      await gate;
      return restored();
    },
  });
  const first = runPaperCycle(NOW, deps);
  const second = await runPaperCycle(NOW, makeDeps().deps);
  assert.equal(second.kind, "CONFLICT");
  release();
  assert.equal((await first).kind, "DONE");
  // Once the first cycle has finished, the next request runs normally.
  assert.equal((await runPaperCycle(NOW, makeDeps().deps)).kind, "DONE");
});

test("a weekend cycle with no open intraday position makes no stage call and no write", async () => {
  // Saturday and Sunday, 16:00 IST.
  for (const iso of ["2026-12-05T10:30:00.000Z", "2026-12-06T10:30:00.000Z"]) {
    const { deps, calls } = makeDeps();
    assert.equal((await runPaperCycle(new Date(iso), deps)).kind, "SKIPPED_CLOSED_MARKET");
    assert.deepEqual(calls, []);
  }
});

test("the weekday closed window is 00:05 to 08:49 IST: 00:04 and 08:50 run the cycle", async () => {
  const cases: [string, boolean][] = [
    ["2026-12-02T18:34:00.000Z", false], // Thursday 00:04 IST
    ["2026-12-02T18:35:00.000Z", true], // Thursday 00:05 IST
    ["2026-12-03T03:19:00.000Z", true], // Thursday 08:49 IST
    ["2026-12-03T03:20:00.000Z", false], // Thursday 08:50 IST
  ];
  for (const [iso, closed] of cases) {
    const { deps, calls } = makeDeps();
    const outcome = await runPaperCycle(new Date(iso), deps);
    assert.equal(outcome.kind === "SKIPPED_CLOSED_MARKET", closed, iso);
    if (closed) assert.deepEqual(calls, []);
  }
});

test("an open intraday position keeps a weekend cycle running", async () => {
  const { deps, calls } = makeDeps({ openPositions: () => 1 });
  assert.equal((await runPaperCycle(new Date("2026-12-05T10:30:00.000Z"), deps)).kind, "DONE");
  assert.equal(calls[0], "restore");
});

test("only open intraday trades count: swing positions and closed trades do not", () => {
  const trade = (over: Partial<PaperTrade>) =>
    ({ status: "OPEN", instrumentType: "OPTION", strategy: "exec-v1", ...over }) as PaperTrade;
  assert.equal(countIntradayOpen([trade({})]), 1);
  assert.equal(countIntradayOpen([trade({ instrumentType: "STOCK", strategy: SWING_PAPER_STRATEGY_KEY })]), 0);
  assert.equal(countIntradayOpen([trade({ status: "CLOSED" })]), 0);
});

test("an idle active cycle is recorded once per 30 minutes; a cycle that changed state is always recorded", async () => {
  _resetPaperCycleForTesting();
  const t0 = Date.parse("2026-12-03T10:30:00.000Z");
  const idle = makeDeps({ checkpoint: async () => ({ ok: true, skippedUnchanged: true }) });
  await runPaperCycle(new Date(t0), idle.deps);
  await runPaperCycle(new Date(t0 + 5 * 60_000), idle.deps);
  await runPaperCycle(new Date(t0 + 31 * 60_000), idle.deps);
  assert.equal(idle.calls.filter((c) => c.startsWith("record:")).length, 2);

  const changed = makeDeps({ checkpoint: async () => ({ ok: true, skippedUnchanged: false }) });
  await runPaperCycle(new Date(t0 + 32 * 60_000), changed.deps);
  assert.equal(changed.calls.filter((c) => c.startsWith("record:")).length, 1);
});
