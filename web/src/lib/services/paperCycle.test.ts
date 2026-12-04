import assert from "node:assert/strict";
import { test } from "node:test";
import { runPaperCycle, type PaperCycleDeps } from "./paperCycle.ts";
import type { PaperValidationPersistenceResult } from "./paperValidationPersistence.ts";

// Fixed instant, outside market hours, so the swing stage is skipped unless a test says otherwise.
const NOW = new Date("2026-12-03T20:00:00.000Z");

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
